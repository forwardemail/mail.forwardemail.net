/**
 * Runs the built terminal client in a real pseudo-terminal and reads its
 * screen through a headless xterm.js, the way a user's terminal would.
 *
 * The pseudo-terminal comes from util-linux `script`, so interactive tests
 * run on Linux; `canRunInteractive` says whether this machine can.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import xterm from '@xterm/headless';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CLI = path.join(root, 'cli', 'dist', 'forwardemail.cjs');

export const canRunInteractive =
  process.platform === 'linux' &&
  spawnSync('script', ['--version'], { encoding: 'utf8' }).stdout.includes('util-linux');

export function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'forwardemail-test-'));
}

export const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

/**
 * Starts `forwardemail <args>` at the given size. Returns helpers to type,
 * read the screen and wait for text, and a stop() that must be awaited.
 * `wrap` takes the client's command line and returns the one to run instead
 * (the client inside tmux).
 */
/** A path where no engine is, for clients that must run without one. */
export const NO_ENGINE = path.join(os.tmpdir(), 'no-such-engine');

export function startTerminal({
  args = [],
  home,
  cols = 120,
  rows = 36,
  env = {},
  shellLines = [],
  keepScrollback = false,
  wrap = (command) => command,
} = {}) {
  const term = new xterm.Terminal({
    cols,
    rows,
    allowProposedApi: true,
    ...(keepScrollback ? { scrollback: 1000 } : {}),
  });
  const command = [process.execPath, CLI, ...args].map(quote).join(' ');
  // The client creates this once it has finished starting (src/cli/app.ts).
  const readyFile = path.join(home ?? os.tmpdir(), `ready-${process.pid}-${Date.now()}`);
  // Lines a shell printed before the client started.
  const printed = shellLines.map((line) => `echo ${quote(line)}; `).join('');
  const child = spawn(
    'script',
    ['-qfec', `stty cols ${cols} rows ${rows}; ${printed}exec ${wrap(command)}`, '/dev/null'],
    {
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        FORWARDEMAIL_HOME: home,
        FORWARDEMAIL_NO_UPDATE_CHECK: '1',
        FORWARDEMAIL_READY_FILE: readyFile,
        // No mail engine unless a test gives one: a source checkout would
        // otherwise use the engine a build left in src-tauri/engine/target
        // (CI builds it first), and its sign-in asks for the address alone.
        FORWARDEMAIL_ENGINE: NO_ENGINE,
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  // Input from the test (keys, clicks, the wheel) is held until the client
  // has finished starting and has stopped redrawing for a moment. Its first
  // screen is up before that, and a key or click sent while it was still
  // starting or redrawing could be dropped: tests failed at random on a slow
  // machine, each then waiting out its timeouts (an hour-long CI run).
  // Answers to the client's own queries are not held (term.onData below).
  const READY_LIMIT_MS = 30_000;
  const QUIET_MS = 300;
  const startedAt = Date.now();
  let lastOutputAt = startedAt;
  const heldInput = [];
  // Ready once the file is there and the screen has been still for a moment,
  // and from then on, even while the client redraws (a blinking caret). A
  // client that reloads (a new process) removes the file until it has
  // started again.
  let settled = false;
  const isReady = () => {
    if (Date.now() - startedAt > READY_LIMIT_MS) return true;
    if (!fs.existsSync(readyFile)) return (settled = false);
    settled ||= Date.now() - lastOutputAt > QUIET_MS;
    return settled;
  };
  // `input` is the bytes to send, or a function that works them out when
  // they are sent (a click finds its text on the screen as it is then).
  const write = (input) => child.stdin.write(typeof input === 'function' ? input() : input);
  const send = (input) => {
    if (heldInput.length || !isReady()) heldInput.push(input);
    else write(input);
  };
  const flush = setInterval(() => {
    if (exited) return clearInterval(flush);
    if (!heldInput.length || !isReady()) return;
    for (const input of heldInput.splice(0)) write(input);
  }, 50);
  let exited = null;
  child.on('exit', (code, signal) => {
    exited = { code, signal };
  });
  // The client can be gone before 'exit' is reported here: stop() kills it,
  // and the terminal may still be answering a query from output it had
  // already received. That write fails with EPIPE on the stream, and with
  // no listener it ends the whole test run as an uncaught exception. Any
  // other error on the pipe is still thrown.
  child.stdin.on('error', (error) => {
    if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') throw error;
  });
  // Resolves once the screen shows all of the client's output: 'close' comes
  // after the last of it, where 'exit' can come before, and xterm parses what
  // it gets on a timer.
  const exit = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      exited ??= { code, signal };
      term.write('', () => resolve(exited));
    });
  });
  // keepScrollback: the client's switch to the alternate screen is dropped,
  // so it draws on a screen that keeps what scrolls off its top, as iTerm2
  // keeps the alternate screen's. scrolledOff() counts those lines.
  // A character or an escape can be split between two chunks, so the text
  // is decoded as one stream and an unfinished escape waits for the next.
  const decoder = new StringDecoder('utf8');
  let held = '';
  // Everything the client wrote, as the terminal received it.
  const received = [];
  child.stdout.on('data', (data) => {
    received.push(data);
    lastOutputAt = Date.now();
  });
  child.stdout.on('data', (data) => {
    if (!keepScrollback) return term.write(data);
    let text = held + decoder.write(data);
    const tail = text.lastIndexOf('\u001b');
    held = tail !== -1 && !/[@-~]/.test(text.slice(tail + 2)) ? text.slice(tail) : '';
    if (held) text = text.slice(0, tail);
    // eslint-disable-next-line no-control-regex -- the escapes that switch screens
    term.write(text.replace(/\u001b\[\?(?:1049|1047|47)[hl]/g, ''));
  });
  // What the client put on the clipboard (OSC 52) and the pointer shapes it
  // asked for (OSC 22), as a terminal would receive them.
  const clipboard = [];
  const pointerShapes = [];
  term.parser.registerOscHandler(52, (data) => {
    clipboard.push(Buffer.from(data.split(';').pop(), 'base64').toString('utf8'));
    return true;
  });
  term.parser.registerOscHandler(22, (data) => {
    pointerShapes.push(data);
    return true;
  });
  // The terminal answers the client's queries (cursor position, colors).
  term.onData((data) => {
    if (!exited) child.stdin.write(data);
  });

  const screen = () => {
    const buffer = term.buffer.active;
    const lines = [];
    for (let i = 0; i < term.rows; i++) {
      lines.push(buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? '');
    }
    return lines.join('\n');
  };

  const waitFor = async (predicate, { timeout = 60_000, label } = {}) => {
    const test = typeof predicate === 'string' ? (text) => text.includes(predicate) : predicate;
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (test(screen())) return screen();
      if (exited) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(
      `Timed out waiting for ${label ?? JSON.stringify(String(predicate))}${exited ? ` (exited ${JSON.stringify(exited)})` : ''}\n--- screen ---\n${screen()}`,
    );
  };

  // A left click on the first cell of the first occurrence of `text`.
  // `onRow` picks the occurrence on that screen row instead.
  const click = (text, onRow) => {
    const lines = screen().split('\n');
    const row =
      onRow === undefined
        ? lines.findIndex((line) => line.includes(text))
        : lines[onRow]?.includes(text)
          ? onRow
          : -1;
    if (row === -1) throw new Error(`"${text}" is not on screen\n${screen()}`);
    const col = lines[row].indexOf(text) + 1;
    const at = (c, r) => `\u001b[<0;${c};${r}M\u001b[<0;${c};${r}m`;
    // Where the text is when the click is sent: the client can still move
    // things while input is held (see send).
    send(() => {
      try {
        const now = locate(text, onRow);
        return at(now.col, now.row);
      } catch {
        return at(col, row + 1);
      }
    });
  };

  // Where `text` is: 1-based column and row of its first cell.
  const locate = (text, onRow) => {
    const lines = screen().split('\n');
    const row =
      onRow === undefined
        ? lines.findIndex((line) => line.includes(text))
        : lines[onRow]?.includes(text)
          ? onRow
          : -1;
    if (row === -1) throw new Error(`"${text}" is not on screen\n${screen()}`);
    return { col: lines[row].indexOf(text) + 1, row: row + 1 };
  };
  // A left click on a cell, by its 1-based column and row.
  const clickAt = (col, row) => send(`\u001b[<0;${col};${row}M\u001b[<0;${col};${row}m`);
  // The pointer moved over a cell, with no button held.
  const hover = (col, row) => send(`\u001b[<35;${col};${row}M`);
  // A left-button drag from one cell to another.
  const drag = async (from, to) => {
    const pause = () => new Promise((resolve) => setTimeout(resolve, 150));
    send(`\u001b[<0;${from.col};${from.row}M`);
    await pause();
    send(`\u001b[<32;${to.col};${to.row}M`);
    await pause();
    send(`\u001b[<0;${to.col};${to.row}m`);
  };

  // The colors of the first cell of the first occurrence of `text`, as
  // 0xRRGGBB numbers, or null for the terminal's default color.
  const colorsAt = (text) => {
    const lines = screen().split('\n');
    const row = lines.findIndex((line) => line.includes(text));
    if (row === -1) throw new Error(`"${text}" is not on screen\n${screen()}`);
    const buffer = term.buffer.active;
    const cell = buffer.getLine(buffer.viewportY + row).getCell(lines[row].indexOf(text));
    return {
      fg: cell.isFgRGB() ? cell.getFgColor() : null,
      bg: cell.isBgRGB() ? cell.getBgColor() : null,
    };
  };

  // The 1-based column and row of every cell drawn in a color near `rgb`
  // (0xRRGGBB), in front or behind: where a picture was drawn in cells.
  const cellsColored = (rgb, tolerance = 24) => {
    const near = (color) =>
      [16, 8, 0].every(
        (shift) => Math.abs(((color >> shift) & 255) - ((rgb >> shift) & 255)) <= tolerance,
      );
    const buffer = term.buffer.active;
    const found = [];
    for (let row = 0; row < term.rows; row++) {
      const line = buffer.getLine(buffer.viewportY + row);
      for (let col = 0; col < term.cols; col++) {
        const cell = line?.getCell(col);
        if (!cell) continue;
        if (
          (cell.isFgRGB() && near(cell.getFgColor())) ||
          (cell.isBgRGB() && near(cell.getBgColor()))
        )
          found.push({ col: col + 1, row: row + 1 });
      }
    }
    return found;
  };

  return {
    screen,
    waitFor,
    exit,
    click,
    clickAt,
    colorsAt,
    cellsColored,
    locate,
    hover,
    drag,
    clipboard,
    pointerShapes,
    // The client's output so far, escape sequences and all.
    output: () => Buffer.concat(received).toString('utf8'),
    // The terminal modes the client turned on (focus reports, mouse, …).
    modes: () => term.modes,
    // 'normal' or 'alternate': which screen buffer the client draws on.
    bufferType: () => term.buffer.active.type,
    // Lines the client's drawing pushed off the top of the screen.
    scrolledOff: () => term.buffer.active.baseY,
    // Turns the mouse wheel over a cell, by its 1-based column and row.
    wheel: (col, row, direction, times = 1) =>
      send(`\u001b[<${direction === 'down' ? 65 : 64};${col};${row}M`.repeat(times)),
    type: (keys) => send(keys),
    // The terminal window is resized: its size changes and the client is
    // told (SIGWINCH), as when the user drags the window's edge.
    resize: (nextCols, nextRows) => {
      const client = execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' })
        .trim()
        .split('\n')[0];
      const tty = fs.readlinkSync(`/proc/${client}/fd/0`);
      term.resize(nextCols, nextRows);
      execFileSync('stty', ['-F', tty, 'cols', String(nextCols), 'rows', String(nextRows)]);
    },
    // There once the client has finished starting.
    readyFile,
    // Resolves once the client has finished starting (see send).
    whenReady: async () => {
      while (!isReady() && !exited) await new Promise((resolve) => setTimeout(resolve, 50));
    },
    async stop() {
      if (!exited) child.kill('SIGKILL');
      await exit;
      term.dispose();
    },
  };
}

export const KEYS = {
  down: '\u001b[B',
  up: '\u001b[A',
  enter: '\r',
  tab: '\t',
  escape: '\u001b',
  ctrlC: '\u0003',
  ctrlN: '\u000e',
};

export function runCli(args, { home, env = {}, input } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    input,
    env: {
      ...process.env,
      FORWARDEMAIL_HOME: home,
      FORWARDEMAIL_NO_UPDATE_CHECK: '1',
      FORWARDEMAIL_ENGINE: NO_ENGINE,
      ...env,
    },
  });
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function pngChunk(type, data) {
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  let crc = 0xffffffff;
  for (const byte of typed) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  const out = Buffer.alloc(typed.length + 8);
  out.writeUInt32BE(data.length, 0);
  typed.copy(out, 4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, typed.length + 4);
  return out;
}

/**
 * A PNG of `width` by `height` pixels, each colored by `color(x, y)` as
 * [r, g, b]. `claim` writes another size in its header than it holds.
 */
export function png(width, height, color, claim = { width, height }) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(claim.width, 0);
  header.writeUInt32BE(claim.height, 4);
  header[8] = 8; // bits per channel
  header[9] = 2; // RGB
  const rows = [];
  for (let y = 0; y < height; y++) {
    rows.push(0);
    for (let x = 0; x < width; x++) rows.push(...color(x, y));
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(Buffer.from(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
