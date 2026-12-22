/**
 * Live new mail for an account on a custom IMAP server.
 *
 * A Forward Email account hears about new mail over its WebSocket. An IMAP
 * account has none, so the mail engine keeps a connection parked on the
 * inbox (IMAP IDLE, src-tauri/src/mail/watch.rs) and sends "mail:changed"
 * when the server says the folder changed. The event carries no mail: this
 * module reads the top of the inbox through the usual commands, tells the
 * rest of the app the inbox changed, and announces what is new.
 */

import { isActiveAccount } from '../utils/account-scope';
import { accountForMailHandle } from './imap-engine';
import { mailEngineIsExtension, terminalEngine } from './engine-bridge';
import { onExtensionEvent } from './engine-extension';
import { startEngineWakeWatch } from './engine-wake';
import { ImapBackend } from './imap';
import { getMailBackend } from './index';
import type { ServerRecord } from './types';

/**
 * Fired on the window when a watched folder changed.
 * detail: { account, flagsOnly, folder } with folder absent for the inbox.
 */
export const INBOX_CHANGED_EVENT = 'mail:inbox-changed';

/** How far down the inbox to look for mail that arrived since the last look. */
const NEWEST = 15;
/**
 * Events closer together than this are looked at once. A delivery often
 * comes as several (EXISTS, RECENT, a flag change), and a move or a bulk
 * flag change made in the app comes back as one event per message.
 */
const QUIET_MS = 750;
/**
 * How often to ask about the other folders. The server only speaks up about
 * the inbox, so mail its filters file elsewhere is found by asking.
 */
const OTHER_FOLDERS_EVERY_MS = 5 * 60 * 1000;
/**
 * How much earlier than the last look a message in another folder may say it
 * arrived and still count as new. The arrival time is the server's clock, so
 * this covers a server clock that runs behind ours.
 */
const ARRIVAL_SLACK_MS = 10 * 60 * 1000;

type Announce = (data: Record<string, unknown>, opts: { otherAccount: boolean }) => unknown;

interface Seen {
  /**
   * The folder's UIDVALIDITY, from the message ids. A new one restarts the
   * count. Empty when the inbox was: there was no message to read it from.
   */
  uidValidity: string;
  uid: number;
}

const seen = new Map<string, Seen>();
/** Where each other folder stood at the last look, by account then folder path. */
const marks = new Map<string, Map<string, { uidValidity: number; uidNext: number }>>();
/** When the other folders were last looked at, by account. */
const lookedAt = new Map<string, number>();
const otherFolderTimers = new Map<string, ReturnType<typeof setInterval>>();
const chains = new Map<string, Promise<void>>();
/** Events waiting for the quiet window to end, by account. */
const pending = new Map<
  string,
  { flagsOnly: boolean; timer: ReturnType<typeof setTimeout>; done: Promise<void> }
>();
let quietMs = QUIET_MS;
let listening: Promise<void> | null = null;
let announce: Announce | null = null;

const key = (account: string) => account.toLowerCase();

/** `imap-<uidvalidity>-<uid>-<folder>` */
const validityOf = (row: ServerRecord): string => String(row?.id ?? '').split('-')[1] || '';

/** Null when the server cannot be asked now. */
async function newest(account: string): Promise<ServerRecord[] | null> {
  const backend = getMailBackend(account);
  if (!(backend instanceof ImapBackend) || !backend.isReady()) return null;
  const page = await backend.listMessages({ folder: 'INBOX', page: 1, limit: NEWEST });
  return page.rows || [];
}

/**
 * Look at the top of the inbox and announce what arrived since the last
 * look. The first look only records where the inbox stands: mail that was
 * already there when the app started is not news.
 */
async function check(account: string): Promise<void> {
  const rows = await newest(account);
  if (!rows) return;
  if (!rows.length) {
    // Whatever comes into an empty inbox is new.
    if (!seen.has(key(account))) seen.set(key(account), { uidValidity: '', uid: 0 });
    return;
  }
  const uidValidity = validityOf(rows[0]);
  const top = Math.max(...rows.map((row) => Number(row.uid) || 0));
  const before = seen.get(key(account));
  seen.set(key(account), { uidValidity, uid: top });
  if (!before || (before.uidValidity && before.uidValidity !== uidValidity)) return;
  const fresh = rows
    .filter((row) => (Number(row.uid) || 0) > before.uid)
    .sort((a, b) => Number(a.uid) - Number(b.uid));
  if (!fresh.length) return;
  if (!announce) {
    const manager = await import('../utils/notification-manager');
    announce = manager.announceNewMail as Announce;
  }
  for (const message of fresh) {
    await announce(
      { _account: account, mailbox: 'INBOX', message },
      { otherAccount: !isActiveAccount(account) },
    );
  }
}

/**
 * Ask where the folders other than the inbox stand, and announce what
 * arrived in any of them since the last look. As with the inbox, the first
 * look only records where things stand.
 */
export async function checkOtherFolders(account: string): Promise<void> {
  const backend = getMailBackend(account);
  if (!(backend instanceof ImapBackend) || !backend.isReady()) return;
  const now = await backend.otherFolderMarks();
  const before = marks.get(key(account));
  const lastLook = lookedAt.get(key(account)) || 0;
  marks.set(key(account), new Map(now.map((m) => [m.path, m])));
  lookedAt.set(key(account), Date.now());
  if (!before) return;
  for (const mark of now) {
    const was = before.get(mark.path);
    // A folder first seen now, or one the server has reset, has no "since".
    if (!was || was.uidValidity !== mark.uidValidity || mark.uidNext <= was.uidNext) continue;
    backend.noteCountsChanged(mark.serverPath);
    try {
      globalThis.dispatchEvent?.(
        new CustomEvent(INBOX_CHANGED_EVENT, {
          detail: { account, flagsOnly: false, folder: mark.path },
        }),
      );
    } catch {
      // No window to tell.
    }
    const page = await backend.listMessages({ folder: mark.path, page: 1, limit: NEWEST });
    const fresh = (page.rows || [])
      .filter((row) => (Number(row.uid) || 0) >= was.uidNext)
      // A message moved or copied here, by the user in this app or in any
      // other, also gets a new number, but it keeps the time the server first
      // received it. Only mail that reached the server since the last look is
      // news.
      .filter((row) => arrivedSince(row.internal_date, lastLook - ARRIVAL_SLACK_MS))
      .sort((a, b) => Number(a.uid) - Number(b.uid));
    if (!fresh.length) continue;
    if (!announce) {
      const manager = await import('../utils/notification-manager');
      announce = manager.announceNewMail as Announce;
    }
    for (const message of fresh) {
      await announce(
        { _account: account, mailbox: mark.path, message },
        { otherAccount: !isActiveAccount(account) },
      );
    }
  }
}

function arrivedSince(internalDate: unknown, since: number): boolean {
  const at = typeof internalDate === 'string' ? Date.parse(internalDate) : NaN;
  // A server that gives no arrival time is taken at its word that this is new.
  return !Number.isFinite(at) || at >= since;
}

function queueOtherFolders(account: string): Promise<void> {
  const run = (chains.get(key(account)) || Promise.resolve()).then(() =>
    checkOtherFolders(account).catch((err) => {
      console.warn('[imap-watch] could not look at the other folders', err);
    }),
  );
  chains.set(key(account), run);
  return run;
}

/** One look at a time per account; a change during a look queues one more. */
function queueCheck(account: string): Promise<void> {
  const run = (chains.get(key(account)) || Promise.resolve()).then(() =>
    check(account).catch((err) => {
      console.warn('[imap-watch] could not read the inbox after a change', err);
    }),
  );
  chains.set(key(account), run);
  return run;
}

/**
 * Tell the app the inbox changed and, unless only flags changed, look for
 * new mail. A change of flags alone (often the app's own change coming back)
 * still updates the list and the unread count, but cannot bring new mail.
 */
async function inboxChanged(account: string, flagsOnly: boolean): Promise<void> {
  const backend = getMailBackend(account);
  // Only the inbox changed, so the folder list reads only its counts.
  if (backend instanceof ImapBackend) backend.noteCountsChanged('INBOX');
  try {
    globalThis.dispatchEvent?.(
      new CustomEvent(INBOX_CHANGED_EVENT, { detail: { account, flagsOnly } }),
    );
  } catch {
    // No window to tell.
  }
  if (!flagsOnly) await queueCheck(account);
}

/**
 * The engine said an account's inbox changed. Events within the quiet
 * window are taken together; the promise settles once they have been
 * handled. Exported for tests.
 */
export async function handleMailChanged(payload: unknown): Promise<void> {
  const event = payload as { handle?: unknown; flagsOnly?: unknown } | null;
  const handle = event?.handle;
  if (typeof handle !== 'string') return;
  const account = await accountForMailHandle(handle);
  if (!account) return;
  const flagsOnly = event?.flagsOnly === true;
  const waiting = pending.get(key(account));
  if (waiting) {
    waiting.flagsOnly &&= flagsOnly;
    return waiting.done;
  }
  let release: () => void = () => {};
  const done = new Promise<void>((resolve) => (release = resolve));
  const entry = {
    flagsOnly,
    done,
    timer: setTimeout(() => {
      pending.delete(key(account));
      inboxChanged(account, entry.flagsOnly)
        .catch((err) => console.warn('[imap-watch] could not handle a change', err))
        .finally(release);
    }, quietMs),
  };
  pending.set(key(account), entry);
  return done;
}

function listen(): Promise<void> {
  // In a browser the engine's news comes through the extension.
  if (!listening && mailEngineIsExtension()) {
    onExtensionEvent((event, payload) => {
      if (event === 'mail:changed') void handleMailChanged(payload);
    });
    listening = Promise.resolve();
  }
  // In the terminal it comes from the engine program.
  const terminal = terminalEngine();
  if (!listening && terminal) {
    terminal.listen((event, payload) => {
      if (event === 'mail:changed') void handleMailChanged(payload);
    });
    listening = Promise.resolve();
  }
  if (!listening) {
    listening = import('@tauri-apps/api/event')
      .then(({ listen: on }) =>
        on('mail:changed', (event) => void handleMailChanged(event.payload)),
      )
      .then(() => undefined)
      .catch(() => {
        // Not in the desktop app, so there is no engine to hear from.
        listening = null;
      });
  }
  return listening;
}

/**
 * Start watching an IMAP account's inbox. Safe to call often: the engine
 * keeps one watcher per account, and calling again after the app process
 * restarted starts it again.
 */
export async function ensureInboxWatch(account: string): Promise<void> {
  const backend = getMailBackend(account);
  if (!(backend instanceof ImapBackend) || !backend.isReady()) return;
  await listen();
  // Connections die unseen during sleep or a network change; the engine
  // starts afresh when either happens.
  startEngineWakeWatch();
  await backend.watchInbox();
  if (!seen.has(key(account))) await queueCheck(account);
  if (!otherFolderTimers.has(key(account))) {
    otherFolderTimers.set(
      key(account),
      setInterval(() => void queueOtherFolders(account), OTHER_FOLDERS_EVERY_MS),
    );
    // Not awaited: it is a STATUS for each folder, and opening the inbox
    // does not wait for it.
    void queueOtherFolders(account);
  }
}

/** Test seam. Events are taken one by one unless a quiet window is given. */
export function resetInboxWatchForTests(announcer: Announce | null = null, quiet = 0): void {
  for (const entry of pending.values()) clearTimeout(entry.timer);
  pending.clear();
  quietMs = quiet;
  seen.clear();
  marks.clear();
  lookedAt.clear();
  for (const timer of otherFolderTimers.values()) clearInterval(timer);
  otherFolderTimers.clear();
  chains.clear();
  listening = null;
  announce = announcer;
}
