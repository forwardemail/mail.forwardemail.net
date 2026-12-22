import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { installEnvironment, type ImageMode } from './environment';
import { installDevHooks } from './dev';
import { MailEngine, findEngine, installEngine, keyForStorage, terminalEngine } from './engine';
import { tr } from './i18n';
import { redirectConsole } from './logging';
import { installFocus } from './focus';
import { installHints } from './hints';
import { createSystemNotifier } from './notifications';
import { getPageMarkup, injectStyles } from './page';
import { seal, unseal } from './storage';
import { checkForTerminalUpdate, isStandaloneBinary } from './update';
// @ts-expect-error -- a plain JS module without type declarations
import { writeStash } from '../utils/db-recovery.js';

export interface StartOptions {
  version: string;
  dataDir: string;
  demo?: boolean;
  /** The key hint bar on the bottom row (hints.ts). */
  hints?: boolean;
  /** Desktop notifications (notifications.ts), where the system has them. */
  notifications?: boolean;
  /** How a message's pictures are drawn (environment.ts). */
  images?: ImageMode;
}

// Leaving the alternate screen this way also puts back the cursor that
// entering it saved, so the shell's prompt returns where it was.
const MAIN_SCREEN = '\x1b[?1049l';

/**
 * Runs the app on the alternate screen, as vim and less do: the wheel
 * scrolls the app rather than the shell's scrollback, and quitting brings
 * the shell's screen back as it was.
 *
 * The page's body is made the fullscreen element, which TermDOM draws on
 * the alternate screen by moving the cursor to each cell. Its inline mode
 * draws by writing new lines instead, and a terminal that keeps lines
 * scrolled off the alternate screen (iTerm2 does by default) filled its
 * scrollback with old frames on every resize. The body, not the root
 * element, because TermDOM left the sign-in page blank with the root
 * fullscreen. The hint bar and the scroll bars sit outside the body and
 * are still drawn.
 *
 * TermDOM leaves the alternate screen at exit without putting the cursor
 * back; the app does that before anything else is printed (the update
 * notice).
 */
async function useAlternateScreen(win: Window, attach: () => Promise<void>) {
  // Only once the alternate screen is up: leaving it before then (Ctrl+C
  // during start-up) would put the cursor back to where none was saved.
  let entered = false;
  process.prependListener('exit', () => {
    if (!entered) return;
    try {
      fs.writeSync(1, MAIN_SCREEN);
    } catch {
      // The terminal is gone.
    }
  });
  // TermDOM draws its first frame before anything can be made fullscreen,
  // and draws it under the shell's prompt, scrolling the shell's lines up to
  // make room. The page has no height for that frame, so the frame is
  // empty.
  const root = win.document.documentElement;
  root.style.setProperty('height', '0', 'important');
  await attach();
  const fullscreen = win.document.body.requestFullscreen();
  root.style.removeProperty('height');
  await fullscreen;
  entered = true;
  // The page fills the screen and never scrolls as a whole: its boxes
  // scroll inside it. On the alternate screen TermDOM still moves the whole
  // screen to bring a caret below it into view (a paste into a long draft),
  // leaving rows of nothing at the bottom. That is undone after the frame.
  const pin = () =>
    setTimeout(() => {
      if (win.scrollY !== 0) win.scrollTo(0, 0);
    }, 0);
  for (const type of ['keydown', 'input', 'focusin', 'paste'])
    win.addEventListener(type, pin, true);
}

// Handed from an instance to the one that replaces it (see restart()).
const RESUME_VARIABLE = 'FORWARDEMAIL_RESUME';
const ORIGIN = 'https://mail.forwardemail.net';

interface Resume {
  url: string;
  session: string | null;
  /** What the session file is sealed with (storage.ts), for this one start. */
  key?: string;
}

// The entry of the session file that holds the rows below.
const ROWS_ENTRY = 'forwardemail-terminal-rows';

/** Database rows that no server has, by table. */
type LocalRows = Record<string, Array<Record<string, unknown>>>;

interface Unsaved {
  rows(): Promise<LocalRows>;
  sendHeld(): Promise<void>;
}

/** What only this process has (app-entry.ts), once the app is loaded. */
const unsaved = () => (globalThis as { __forwardemailUnsaved?: Unsaved }).__forwardemailUnsaved;

/** `work`, or null when it failed or took longer than `ms`. */
function within<T>(ms: number, work: Promise<T> | undefined): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([Promise.resolve(work ?? null).catch(() => null), limit]).finally(() =>
    clearTimeout(timer),
  );
}

/** Whether the outbox has a message that is lost if the process ends now. */
export async function hasUnsent(): Promise<boolean> {
  const rows = await within(5_000, unsaved()?.rows());
  return Boolean(
    rows?.outbox.some(
      (row) =>
        // (a failed one waits for the user to change it or press Retry)
        ['pending', 'sending', 'scheduled', 'failed'].includes(String(row.status)) &&
        // (one the server has and sends at its time)
        !row.serverScheduled &&
        !row.serverId,
    ),
  );
}

function readResume(dataDir: string): {
  url?: string;
  sessionState?: Record<string, string>;
  rows?: LocalRows;
} {
  const raw = process.env[RESUME_VARIABLE];
  delete process.env[RESUME_VARIABLE];
  if (!raw) return {};
  try {
    const resume = JSON.parse(raw) as Resume;
    const url = new URL(resume.url);
    let sessionState: Record<string, string> | undefined;
    // Only a session file restart() wrote, never another path.
    const session =
      typeof resume.session === 'string' &&
      path.dirname(path.resolve(resume.session)) === path.resolve(dataDir) &&
      /^session-\d+\.json$/.test(path.basename(resume.session))
        ? resume.session
        : null;
    if (session) {
      try {
        const text = fs.readFileSync(session, 'utf8');
        sessionState = JSON.parse(
          resume.key ? unseal(text, Buffer.from(resume.key, 'base64')) : text,
        );
      } finally {
        fs.rmSync(session, { force: true });
      }
    }
    let rows: LocalRows | undefined;
    if (sessionState?.[ROWS_ENTRY]) {
      rows = JSON.parse(sessionState[ROWS_ENTRY]) as LocalRows;
      delete sessionState[ROWS_ENTRY];
    }
    return { url: url.origin === ORIGIN ? url.href : undefined, sessionState, rows };
  } catch {
    return {};
  }
}

// The sign-in screen's "Try Demo" button, pressed for --demo.
function pressWhenReady(document: Document, selector: string, timeout = 30_000) {
  const started = Date.now();
  const timer = setInterval(() => {
    const button = document.querySelector<HTMLElement>(selector);
    if (button) {
      clearInterval(timer);
      button.click();
    } else if (Date.now() - started > timeout) {
      clearInterval(timer);
    }
  }, 100);
  timer.unref?.();
}

/**
 * Boots the webmail inside the terminal: the same index.html body, the same
 * stylesheets plus the terminal theme, and the same main.ts.
 */
export async function startApp({
  version,
  dataDir,
  demo = false,
  hints = true,
  notifications = true,
  images = 'auto',
}: StartOptions) {
  const logFile = redirectConsole(dataDir, Boolean(process.env.FORWARDEMAIL_DEBUG));
  // Node's own fetch, before the page's replaces it: the page's also tells
  // the app it is offline or back online, which a GitHub request must not.
  const nodeFetch = globalThis.fetch;
  const resume = readResume(dataDir);
  // The mail engine for accounts at other providers, started when one is
  // used. A storage file sealed for such an account is opened with the key
  // the engine reads from the system's keychain (engine.ts).
  const engine = new MailEngine({
    dataDir,
    find: () => findEngine(dataDir, version)?.program ?? null,
  });
  const fetchEngine = () => installEngine({ dataDir, version, fetchImpl: nodeFetch });
  const storageKey = await keyForStorage(path.join(dataDir, 'local-storage.json'), engine).catch(
    (error) => {
      // The engine still running would keep the process from ending.
      engine.stop();
      throw error;
    },
  );
  // An engine kept from before an update of the client: the one for this
  // version is fetched for the next start.
  if (findEngine(dataDir, version)?.outdated) fetchEngine().catch(() => {});

  let restarting = false;
  // A page load: the app starts over at `url` in a fresh process, keeping
  // localStorage (on disk), sessionStorage, drafts and the outbox (handed over
  // in a file), as a browser tab keeps them across a reload.
  const restart = async (url: string) => {
    if (restarting) return;
    restarting = true;
    const state: Record<string, string> = {};
    for (let i = 0; i < env.sessionStorage.length; i++) {
      const key = env.sessionStorage.key(i);
      if (key !== null) state[key] = env.sessionStorage.getItem(key) ?? '';
    }
    const session = path.join(dataDir, `session-${process.pid}.json`);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    // An account signed in for this session only is in there with its
    // password, so the file is sealed with a key that only the new instance
    // is given, and that instance removes the file once it has read it.
    const key = randomBytes(32);
    await env.term.dispose();
    engine.stop();
    // Nothing is waited for after this: a message sent in the meantime would
    // be sent again by the new instance.
    const rows = await within(5_000, unsaved()?.rows());
    if (rows) state[ROWS_ENTRY] = JSON.stringify(rows);
    fs.writeFileSync(session, seal(JSON.stringify(state), key), { mode: 0o600 });
    env.localStorage.flush();

    const args = (isStandaloneBinary() ? process.argv.slice(2) : process.argv.slice(1)).filter(
      (arg) => arg !== '--demo',
    );
    // The new instance owns the terminal and the account. This one only waits
    // for it, and stands still while it does, as a page that was left: its
    // timers, connections and notifications would otherwise go on beside the
    // new one's.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => {});
    const { status, error } = spawnSync(process.execPath, args, {
      stdio: 'inherit',
      env: {
        ...process.env,
        [RESUME_VARIABLE]: JSON.stringify({ url, session, key: key.toString('base64') }),
      },
    });
    if (error) throw error;
    process.exit(status ?? 0);
  };

  // Quitting ends the process, and the outbox with it: what Undo Send holds
  // goes out first, as when the desktop app quits, and the user is asked about
  // what cannot.
  let quitting = false;
  const quit = async () => {
    if (!quitting && (await hasUnsent())) {
      quitting = true;
      env.window.dispatchEvent(
        new CustomEvent('fe-terminal-notice', { detail: tr('ui.calendar.invite.sending') }),
      );
      await within(10_000, unsaved()?.sendHeld());
      if ((await hasUnsent()) && !env.window.confirm(tr('ui.termimap.quitUnsent'))) {
        quitting = false;
        return;
      }
    }
    await env.term.dispose();
    process.exit(130);
  };

  const env = installEnvironment({
    dataDir,
    logFile,
    html: getPageMarkup(),
    url: resume.url,
    sessionState: resume.sessionState,
    version,
    reload: (url) => void restart(url),
    quit: () => void quit(),
    notifier: notifications ? createSystemNotifier({ dataDir, version }) : null,
    images,
    storageKey,
  });
  injectStyles(env.document, dataDir);
  // A closed terminal window: the next screen write fails with EIO (or
  // EPIPE). Leave quietly, as a hung-up terminal program does, instead of
  // dying on an unhandled stream error.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EIO' || error.code === 'EPIPE') process.exit(0);
      throw error;
    });
  }
  process.on('SIGHUP', () => process.exit(0));
  await useAlternateScreen(env.window as unknown as Window, () => env.term.attach());
  // Plain text by default for reading and writing (stores/settingsRegistry.ts),
  // and no web updater (main.ts): this client updates through update.ts.
  (globalThis as Record<string, unknown>).__FORWARDEMAIL_TERMINAL__ = true;
  // Accounts at other providers reach their servers through this
  // (src/backends/engine-bridge.ts).
  (globalThis as Record<string, unknown>).__forwardemailEngine = terminalEngine({
    engine,
    confirm: (message) =>
      Boolean((env.window as unknown as { confirm(text: string): boolean }).confirm(message)),
    install: fetchEngine,
    storage: env.localStorage,
  });
  // Settings' "Check for Updates" asks this instead of the web updater, which
  // could only reload the same code while announcing the new version.
  (globalThis as Record<string, unknown>).__forwardemailCheckForUpdates = () =>
    checkForTerminalUpdate({
      version,
      stateFile: path.join(dataDir, 'update.json'),
      fetchImpl: nodeFetch,
    });
  installFocus(env.window);
  // The app puts these back when it opens its database.
  if (resume.rows) await writeStash(resume.rows).catch(() => {});
  __forwardemailLoadApp();
  if (hints) installHints(env.window, { columns: () => process.stdout.columns || 80 });
  // (A reload drops --demo, so this is a first start, or a test that starts
  // the demo at a given URL: the demo is entered from the sign-in page.)
  if (demo) pressWhenReady(env.document, '[data-testid="try-demo-btn"]');
  installDevHooks(env);
  return env;
}
