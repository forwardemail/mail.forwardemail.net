/**
 * The mail engine in the terminal client.
 *
 * An account at another provider (Gmail, iCloud, Yahoo, Outlook, a server of
 * your own) is read over IMAP and sends over SMTP, straight from this
 * computer to that provider. Node code here does none of that: the engine is
 * the desktop app's (src-tauri/src/mail), built as a small program of its own
 * (src-tauri/engine). This module finds that program, starts it when the
 * first mail command needs it, and passes commands and answers over its
 * standard input and output in the messages the browser extension's host
 * speaks (src-tauri/src/mail/host.rs): a length, then JSON.
 *
 * A password goes to the engine inside a command, never on its command line
 * or in its environment, and nothing here writes a command to a log.
 *
 * Where the program comes from:
 *   - a standalone executable carries it, and writes it to the data
 *     directory once per version (as it does the notifier programs)
 *   - an npm install downloads it with `forwardemail engine`, checked the way
 *     updates are (update.ts)
 *   - FORWARDEMAIL_ENGINE names one, for development
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { joiner, type Reply } from '../../extension/protocol';
import { tr } from './i18n';
import { isSealed, unseal } from './storage';
import {
  compareVersions,
  detectInstall,
  downloadVerified,
  fetchRelease,
  isStandaloneBinary,
} from './update';

const PROGRAM = process.platform === 'win32' ? 'forwardemail-engine.exe' : 'forwardemail-engine';
/** The engine inside a standalone executable (scripts/build-sea.mjs). */
const ASSET = 'engine/program';
/** The command that gets the engine for a copy that came without it. */
export const INSTALL_COMMAND = 'forwardemail engine';

/** The engine built for this OS and CPU, as named on a release (plus .gz). */
export function engineAssetName(platform = process.platform, arch = process.arch): string {
  const system = platform === 'win32' ? 'win' : platform;
  return `forwardemail-engine-${system}-${arch}${platform === 'win32' ? '.exe' : ''}`;
}

const engineDir = (dataDir: string) => path.join(dataDir, 'engine');

function isProgram(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Writes `program` as dataDir/engine/<version>/forwardemail-engine, whole or not at all. */
function place(dataDir: string, version: string, program: Uint8Array): string {
  const dir = path.join(engineDir(dataDir), version);
  const target = path.join(dir, PROGRAM);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staged = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(staged, program, { mode: 0o755 });
    fs.renameSync(staged, target);
  } catch (error) {
    fs.rmSync(staged, { force: true });
    // Another instance may have put it there first (and on Windows be running it).
    if (!isProgram(target)) throw error;
  }
  // Earlier versions' copies, not a newer one: a window left open across an
  // update writes its own again. One may still be running in another window,
  // which Windows cannot delete: best effort.
  for (const other of installed(dataDir)) {
    if (compareVersions(other, version) >= 0) continue;
    try {
      fs.rmSync(path.join(engineDir(dataDir), other), { recursive: true, force: true });
    } catch {
      // left for a later run
    }
  }
  return target;
}

/** The engine a standalone executable carries, written out on first use. */
function extract(dataDir: string, version: string): string | null {
  const target = path.join(engineDir(dataDir), version, PROGRAM);
  if (isProgram(target)) return target;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sea = require('node:sea') as { getAsset(key: string): ArrayBuffer };
    return place(dataDir, version, new Uint8Array(sea.getAsset(ASSET)));
  } catch {
    return null;
  }
}

/** The versions of the engine in the data directory, newest first. */
function installed(dataDir: string): string[] {
  try {
    return fs
      .readdirSync(engineDir(dataDir))
      .filter((name) => isProgram(path.join(engineDir(dataDir), name, PROGRAM)))
      .sort((a, b) => compareVersions(b, a));
  } catch {
    return [];
  }
}

export interface Found {
  program: string;
  /** From an earlier version of the client: it works, and a newer one is fetched. */
  outdated: boolean;
}

/** Where the engine program is, or null when this copy has none yet. */
export function findEngine(
  dataDir: string,
  version: string,
  env: NodeJS.ProcessEnv = process.env,
): Found | null {
  if (env.FORWARDEMAIL_ENGINE) {
    const program = path.resolve(env.FORWARDEMAIL_ENGINE);
    return isProgram(program) ? { program, outdated: false } : null;
  }
  if (isStandaloneBinary()) {
    const program = extract(dataDir, version);
    if (program) return { program, outdated: false };
  }
  const [newest] = installed(dataDir);
  if (newest) {
    return {
      program: path.join(engineDir(dataDir), newest, PROGRAM),
      outdated: compareVersions(newest, version) < 0,
    };
  }
  // A source checkout uses the engine it built (pnpm build:engine).
  if (detectInstall() === 'source') {
    for (const profile of ['release', 'debug']) {
      const program = path.resolve(__dirname, '../../src-tauri/engine/target', profile, PROGRAM);
      if (isProgram(program)) return { program, outdated: false };
    }
  }
  return null;
}

/**
 * Downloads the engine for this system from the release of this version,
 * checks it as an update is checked (the signature of the release's
 * checksums, and the file's checksum), and puts it in the data directory.
 * Returns where it is.
 */
export async function installEngine(options: {
  dataDir: string;
  version: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  publicKey?: string;
}): Promise<string> {
  const { dataDir, version } = options;
  const release = await fetchRelease(`v${version}`, options.fetchImpl, options.signal);
  const name = `${engineAssetName()}.gz`;
  if (!release.assets.some((asset) => asset.name === name)) {
    throw new Error(
      `There is no mail engine for this system (${process.platform} ${process.arch}) in release ${release.tag}.`,
    );
  }
  const program = place(dataDir, version, await downloadVerified(release, name, options));
  // Apple Silicon runs no unsigned program. The release signs it; this only
  // matters for a build that was not.
  if (process.platform === 'darwin') {
    const signed = spawnSync('codesign', ['--verify', program], { stdio: 'ignore' });
    if (signed.status !== 0) spawnSync('codesign', ['--sign', '-', program], { stdio: 'ignore' });
  }
  return program;
}

// ── Talking to the program ──────────────────────────────────────────────────

type Waiting = { resolve: (value: unknown) => void; reject: (error: unknown) => void };
type Listener = (event: string, payload: unknown) => void;

/** Bytes come as `{ $bytes: base64 }` (host.rs); the app wants them as bytes. */
function revive(value: unknown): unknown {
  const bytes = (value as { $bytes?: unknown } | null)?.$bytes;
  if (typeof bytes !== 'string') return value;
  const buffer = Buffer.from(bytes, 'base64');
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

const littleEndian = os.endianness() === 'LE';
const readLength = (data: Buffer, at: number) =>
  littleEndian ? data.readUInt32LE(at) : data.readUInt32BE(at);

/** One message as the engine reads it: its length, then its bytes. */
function frame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const out = Buffer.allocUnsafe(body.length + 4);
  if (littleEndian) out.writeUInt32LE(body.length, 0);
  else out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

export interface EngineOptions {
  /** Where the program is now; asked each time it is started. */
  find: () => string | null;
  /** The data directory: the engine keeps its list of allowed local servers there. */
  dataDir: string;
}

/**
 * The engine program, started on the first command and again after it
 * stopped. Commands and answers are the desktop window's.
 */
export class MailEngine {
  #options: EngineOptions;
  #child: ChildProcess | null = null;
  #waiting = new Map<number, Waiting>();
  #listeners = new Set<Listener>();
  #closed = new Set<() => void>();
  #next = 1;

  constructor(options: EngineOptions) {
    this.#options = options;
    process.once('exit', () => this.stop());
  }

  /** Whether the program is here to be started. */
  get present(): boolean {
    return this.#options.find() !== null;
  }

  #start(): ChildProcess {
    if (this.#child) return this.#child;
    const program = this.#options.find();
    if (!program) throw { kind: 'engine', message: tr('ui.termimap.engineMissing') };
    // Its own errors go nowhere: they could name a server or an address.
    const child = spawn(program, ['--settings', this.#options.dataDir], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    this.#child = child;
    const join = joiner();
    let pending: Buffer = Buffer.alloc(0);
    const settle = (reply: Reply) => {
      if ('event' in reply) {
        for (const listener of this.#listeners) listener(reply.event, reply.payload);
        return;
      }
      if ('part' in reply) {
        const whole = join(reply);
        if (whole !== null) settle(JSON.parse(whole) as Reply);
        return;
      }
      const asked = this.#waiting.get(reply.id);
      if (!asked) return;
      this.#waiting.delete(reply.id);
      if (reply.ok) asked.resolve(revive(reply.result));
      else asked.reject(reply.error);
    };
    child.stdout!.on('data', (chunk: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= 4) {
        const length = readLength(pending, 0);
        if (pending.length < 4 + length) break;
        const body = pending.subarray(4, 4 + length);
        pending = pending.subarray(4 + length);
        try {
          settle(JSON.parse(body.toString('utf8')) as Reply);
        } catch {
          // An answer that cannot be read is dropped; its command times out
          // where the caller set a time limit.
        }
      }
    });
    const gone = () => this.#gone(child);
    child.on('error', gone);
    child.on('exit', gone);
    // A write to an engine that just stopped: `gone` answers for it.
    child.stdin!.on('error', () => {});
    return child;
  }

  /**
   * The program stopped, or was stopped. It forgot its accounts with it:
   * nothing still waited for will come, and the next command starts it and
   * signs in again.
   */
  #gone(child: ChildProcess): void {
    if (this.#child !== child) return;
    this.#child = null;
    const error = { kind: 'engine', message: tr('ui.termimap.engineStopped') };
    for (const asked of this.#waiting.values()) asked.reject(error);
    this.#waiting.clear();
    for (const hook of this.#closed) hook();
  }

  /** Run a mail command. Rejects with `{ kind, message }`, as the engine answers. */
  invoke = (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = this.#next++;
      try {
        const child = this.#start();
        this.#waiting.set(id, { resolve, reject });
        child.stdin!.write(frame({ id, cmd, args }));
      } catch (error) {
        this.#waiting.delete(id);
        const known = (error as { kind?: unknown } | null)?.kind;
        reject(
          typeof known === 'string'
            ? error
            : { kind: 'engine', message: String((error as Error)?.message || error) },
        );
      }
    });

  /** Hear the engine's news ("mail:changed"). Returns how to stop listening. */
  listen = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Called when the engine stopped and forgot its accounts. */
  onClosed = (hook: () => void): void => {
    this.#closed.add(hook);
  };

  stop(): void {
    const child = this.#child;
    if (!child) return;
    this.#gone(child);
    // It ends when its input does; the kill is for one that is stuck.
    child.stdin?.end();
    child.kill();
  }
}

// ── What the app sees ───────────────────────────────────────────────────────

/** The engine as src/backends/engine-bridge.ts finds it on globalThis. */
export interface TerminalEngine {
  readonly present: boolean;
  /** The command a user runs to get the engine, shown where it is missing. */
  readonly installCommand: string;
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
  listen(listener: Listener): () => void;
  onClosed(hook: () => void): void;
  /** Download the engine now (as `forwardemail engine` does). */
  install(): Promise<void>;
  /**
   * Whether what the client saves on this computer is sealed with a key
   * from the system's keychain, turning that on first if it can be.
   */
  sealStorage(): Promise<boolean>;
}

export interface SealedStore {
  /** Whether the storage file is written sealed. */
  readonly sealed: boolean;
  seal(key: Buffer): void;
}

/**
 * The engine for the app, with what only the terminal can do added: asking
 * the user about a server on the local network (the desktop app asks in a
 * dialog of the system's, the engine program has none), and sealing the
 * client's saved data.
 */
export function terminalEngine(options: {
  engine: MailEngine;
  confirm: (message: string) => boolean;
  install: () => Promise<unknown>;
  storage: SealedStore;
}): TerminalEngine {
  const { engine, storage } = options;
  let sealing: Promise<boolean> | null = null;
  return {
    get present() {
      return engine.present;
    },
    installCommand: INSTALL_COMMAND,
    listen: engine.listen,
    onClosed: engine.onClosed,
    async invoke(cmd, args = {}) {
      if (cmd !== 'mail_allow_local') return engine.invoke(cmd, args);
      const server = `${String(args.host)}:${String(args.port)}`;
      if (!options.confirm(tr('ui.termimap.allowLocal', { server }))) return false;
      return engine.invoke('approve_local', { host: args.host, port: args.port });
    },
    async install() {
      await options.install();
    },
    sealStorage() {
      if (storage.sealed) return Promise.resolve(true);
      sealing ??= storageKey(engine, { create: true })
        .then((key) => {
          if (key) storage.seal(key);
          return storage.sealed;
        })
        .catch(() => false)
        .finally(() => {
          sealing = null;
        });
      return sealing;
    },
  };
}

// ── Sealing what the client saves ───────────────────────────────────────────

const KEY_BYTES = 32;
// A keychain can sit on a prompt (a locked keyring, macOS asking before a
// new build reads the item). The client waits this long for it.
const KEYCHAIN_TIMEOUT_MS = 60_000;

/**
 * The key the client's saved data is sealed with, kept in the operating
 * system's credential store (macOS Keychain, Windows Credential Manager, the
 * Secret Service on Linux) by the engine program. Null when there is none
 * and `create` is not set. Throws when the store cannot be reached.
 */
export async function storageKey(
  engine: Pick<MailEngine, 'invoke'>,
  { create = false, timeoutMs = KEYCHAIN_TIMEOUT_MS } = {},
): Promise<Buffer | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the keychain did not answer')), timeoutMs);
  });
  const read = async () => {
    const stored = await engine.invoke('device_key_get');
    const key = typeof stored === 'string' ? Buffer.from(stored, 'base64') : null;
    return key?.length === KEY_BYTES ? key : null;
  };
  const work = async () => {
    const existing = await read();
    if (existing || !create) return existing;
    await engine.invoke('device_key_set', { value: randomBytes(KEY_BYTES).toString('base64') });
    // Read back: sealing with a key the store did not keep would lock the
    // user out at the next start.
    return read();
  };
  try {
    return await Promise.race([work(), limit]);
  } catch (error) {
    throw new Error(String((error as { message?: unknown })?.message || error));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The key a sealed storage file is opened with, or null for a file that is
 * not sealed. A sealed file that cannot be opened is left as it is, and the
 * error says what to do: starting without it would look like being signed
 * out, and the next save would replace it.
 */
export async function keyForStorage(
  file: string,
  engine: Pick<MailEngine, 'invoke' | 'present'>,
): Promise<Buffer | null> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  if (!isSealed(text)) return null;
  const startOver = 'To start over signed out instead, run: forwardemail logout';
  if (!engine.present) {
    throw new Error(
      `Your saved accounts are sealed with a key in this computer's keychain, and the mail engine that reads it is missing. Get it with: ${INSTALL_COMMAND}\n${startOver}`,
    );
  }
  let key: Buffer | null;
  try {
    key = await storageKey(engine);
  } catch (error) {
    throw new Error(
      `Your saved accounts are sealed with a key in this computer's keychain, which could not be read (${(error as Error).message}). Unlock the keychain and start again.\n${startOver}`,
    );
  }
  try {
    if (!key) throw new Error('no key');
    unseal(text, key);
  } catch {
    throw new Error(
      `Your saved accounts are sealed with a key that is no longer in this computer's keychain, so they cannot be opened.\n${startOver}`,
    );
  }
  return key;
}
