/**
 * Telling the mail engine when its connections are probably dead.
 *
 * After the computer sleeps, or moves to another network, an open IMAP
 * connection can be dead without anything having said so. The next command
 * written into it waits out its whole timeout while the account's other
 * commands queue behind it, and the inbox watcher only notices when its wait
 * runs out. The webview hears about both before the engine does: the
 * browser's "online" event, and a timer that fires late because the
 * computer was asleep. Either one asks the engine to start afresh
 * (`mail_reconnect`, src-tauri/src/mail/mod.rs).
 *
 * A phone adds a third: the app coming back to the front. iOS and Android
 * suspend an app in the background within seconds and close its connections,
 * so the connection parked on the inbox (IMAP IDLE) only lives while the app
 * is open. Coming back, the engine starts afresh at once and the inbox is
 * read, instead of waiting for the next late tick or a command to time out.
 */

import { invokeEngine } from './engine-bridge';
import { isTauriMobile } from '../utils/platform.js';

/** How often the timer looks at the clock. */
const TICK_MS = 15_000;
/** A tick this late means the computer was asleep (or the page was frozen). */
const ASLEEP_AFTER_MS = 45_000;
/** Events closer together than this count once: waking often brings "online" too. */
const QUIET_MS = 5_000;
/**
 * On a phone, how long the app must have been out of sight for its
 * connections to be taken for dead. Shorter than that (a glance at a
 * notification, the app switcher) they are usually still there.
 */
const AWAY_MS = 10_000;

let started = false;
let lastTick = 0;
let lastReconnect = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let onOnline: (() => void) | null = null;
let onVisibility: (() => void) | null = null;
let hiddenAt = 0;

async function reconnect(reason: string): Promise<void> {
  const now = Date.now();
  if (now - lastReconnect < QUIET_MS) return;
  lastReconnect = now;
  try {
    await invokeEngine<void>('mail_reconnect');
  } catch (err) {
    // An older engine without the command, or no engine at all: the
    // connections recover on their own, only more slowly.
    console.warn('[engine-wake] reconnect after', reason, 'failed', err);
  }
}

/**
 * The app came back to the front after `awayMs` out of sight (from the
 * app's lifecycle events, which a phone sends even where the webview's
 * visibilitychange does not). Long enough away, the connections are taken
 * for dead and the engine starts afresh. Resolves true when it did.
 */
export async function engineResumed(awayMs: number): Promise<boolean> {
  if (!started || awayMs < AWAY_MS) return false;
  await reconnect('resume');
  return true;
}

/**
 * Start listening. Safe to call often; only the first call does anything.
 * Called when the first custom-server account starts watching its inbox, so
 * an app with only Forward Email accounts never runs the timer.
 */
export function startEngineWakeWatch(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  lastTick = Date.now();
  timer = setInterval(() => {
    const now = Date.now();
    const late = now - lastTick > ASLEEP_AFTER_MS;
    lastTick = now;
    if (late) void reconnect('sleep');
  }, TICK_MS);
  onOnline = () => void reconnect('online');
  window.addEventListener('online', onOnline);
  if (isTauriMobile && typeof document !== 'undefined') {
    onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        return;
      }
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      // (the tick that follows would see the same gap: it is told the time)
      lastTick = Date.now();
      if (away >= AWAY_MS) void reconnect('resume');
    };
    document.addEventListener('visibilitychange', onVisibility);
  }
}

/** Test seam. */
export function stopEngineWakeWatchForTests(): void {
  if (timer) clearInterval(timer);
  if (onOnline) window.removeEventListener('online', onOnline);
  if (onVisibility) document.removeEventListener('visibilitychange', onVisibility);
  timer = null;
  onOnline = null;
  onVisibility = null;
  hiddenAt = 0;
  started = false;
  lastTick = 0;
  lastReconnect = 0;
}
