/**
 * Backing up an account to .mbox files, and bringing .mbox and .eml files
 * (from this app, Gmail, Thunderbird, Apple Mail, Proton and others) into
 * it, on the Forward Email API or a custom IMAP server alike.
 *
 * The import works as imapsync does, where it applies to files:
 * - each message is saved byte for byte, with its read, replied, flagged
 *   and draft state and the date it was received (IMAP INTERNALDATE);
 * - a message already in the folder (same Message-ID), or met twice in the
 *   files, is saved once; one marked deleted in the archive is left out;
 * - folders are made as needed, and an archive's names for the special
 *   folders (Sent, Spam, Bin...) go to the account's own;
 * - a failed save is tried again with a growing wait, and waits for the
 *   connection to come back when the device is offline; what still fails is
 *   listed with its reason at the end, and the rest goes on;
 * - a message bigger than the server takes is reported, not sent.
 *
 * The export reads every message from the server, or, offline, what this
 * device has saved, and writes one .mbox per folder (zipped when more than
 * one).
 */
import { getMailBackend } from '../backends';
import type { MailBackend } from '../backends/types';
import { db } from './db';
import { i18n } from './i18n';
import { Remote } from './remote.js';
import { getAuthHeaderForAccount } from './auth';
import { isOnline, onlineStatus } from './network-status.js';
import {
  Spool,
  bytesToBinary,
  mboxEntry,
  readArchives,
  writeZip,
  type ArchivedMessage,
} from './mail-archive';

export interface TransferProgress {
  done: number;
  total: number | null;
  imported: number;
  skipped: number;
  failed: number;
  /** What is being worked on, for the screen: a folder or a file name. */
  current: string;
  waitingForNetwork: boolean;
}

export interface TransferProblem {
  source: string;
  reason: string;
}

export interface TransferResult extends TransferProgress {
  problems: TransferProblem[];
  cancelled: boolean;
}

type ServerFolder = { path: string; special: string | null };

const SPECIAL_NAMES: Record<string, string[]> = {
  inbox: ['inbox'],
  sent: ['sent', 'sent mail', 'sent items', 'sent messages', 'gesendet', 'envoyés'],
  drafts: ['drafts', 'draft', 'entwürfe', 'brouillons'],
  junk: ['junk', 'spam', 'junk e-mail', 'junk email', 'bulk mail'],
  trash: [
    'trash',
    'bin',
    'deleted',
    'deleted items',
    'deleted messages',
    'papierkorb',
    'corbeille',
  ],
  archive: ['archive', 'archives', 'all mail', 'archived'],
};

const specialOf = (row: Record<string, unknown>): string | null => {
  const raw = String(row.special_use ?? row.specialUse ?? row.specialUseFlag ?? '');
  const name = raw.replace(/^\\/, '').toLowerCase();
  if (String(row.path || '').toUpperCase() === 'INBOX') return 'inbox';
  return name in SPECIAL_NAMES ? name : null;
};

/** The account's folder an archive's folder name goes to. */
export function resolveFolder(name: string, folders: ServerFolder[]): string {
  const wanted = name.trim();
  const lower = wanted.toLowerCase();
  const exact = folders.find((f) => f.path.toLowerCase() === lower);
  if (exact) return exact.path;
  // "[Gmail]/Sent Mail" and "INBOX/Sent" are special folders; "Work/Archive" is
  // the user's own.
  const known = lower.replace(/^(\[(gmail|google mail)\]|inbox)\//, '');
  for (const [special, names] of Object.entries(SPECIAL_NAMES)) {
    if (names.includes(known)) {
      const found = folders.find((f) => f.special === special);
      if (found) return found.path;
      if (special === 'inbox') return 'INBOX';
    }
  }
  // A path from another server's separator.
  return wanted.replace(/[\\.]/g, '/').replace(/^\/+|\/+$/g, '') || 'INBOX';
}

const SERVER_MAX_BYTES = {
  // The largest message the Forward Email API takes.
  api: 50 * 1024 * 1024,
  imap: 64 * 1024 * 1024,
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });

const waitForNetwork = (signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (isOnline() || signal?.aborted) return resolve();
    const done = () => {
      stop();
      resolve();
    };
    const stop = onlineStatus.subscribe((online) => {
      if (online) done();
    });
    signal?.addEventListener('abort', done);
  });

const statusOf = (err: unknown): number =>
  Number(
    (err as { status?: number; statusCode?: number })?.status ??
      (err as { statusCode?: number })?.statusCode,
  ) || 0;

/** Worth trying again: the network, a busy server, a timeout. */
export function isRetryable(err: unknown): boolean {
  const status = statusOf(err);
  if (status === 408 || status === 429 || status >= 500) return true;
  if (status >= 400) return false;
  const kind = String((err as { kind?: string })?.kind || '');
  if (['network', 'timeout', 'unconfirmed', 'busy'].includes(kind)) return true;
  if (['input', 'auth', 'nofolder', 'quota', 'server'].includes(kind)) return false;
  const text = String((err as Error)?.message || err).toLowerCase();
  return /network|failed to fetch|load failed|timed? ?out|offline|econn|socket/.test(text);
}

const reasonOf = (err: unknown): string => {
  const status = statusOf(err);
  const text = String((err as Error)?.message || err || i18n.t('ui.messages.common.unknownError'));
  return status ? `${text} (${status})` : text;
};

/**
 * Runs `work`, trying again on a passing failure: after 1, 2, 4, 8 and 16
 * seconds, and after the connection comes back when the device is offline.
 */
export async function withRetries<T>(
  work: () => Promise<T>,
  {
    signal,
    tries = 6,
    onWaiting,
  }: { signal?: AbortSignal; tries?: number; onWaiting?: (waiting: boolean) => void } = {},
): Promise<T> {
  let wait = 1000;
  for (let attempt = 1; ; attempt++) {
    if (!isOnline()) {
      onWaiting?.(true);
      await waitForNetwork(signal);
      onWaiting?.(false);
    }
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    try {
      return await work();
    } catch (err) {
      // The browser's "offline" can be wrong, so it does not hold the work
      // back; with no answer from the server either, it is right, and the
      // tries are not used up while the connection is away.
      const unreachable =
        typeof navigator !== 'undefined' && navigator.onLine === false && !statusOf(err);
      if ((attempt >= tries && !unreachable) || !isRetryable(err) || signal?.aborted) throw err;
      if (unreachable) {
        attempt -= 1;
        onWaiting?.(true);
      }
      await sleep(wait, signal);
      if (unreachable) onWaiting?.(false);
      wait = Math.min(wait * 2, 30_000);
    }
  }
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * A message as the API takes it: text when its bytes are UTF-8 (nearly all
 * mail), base64 only for an 8-bit charset such as Latin-1, which would not
 * survive as JSON text (base64 is a third larger).
 */
function rawOf(bytes: Uint8Array): { raw: string; raw_encoding?: 'base64' } {
  try {
    return { raw: strictUtf8.decode(bytes) };
  } catch {
    return { raw: btoa(bytesToBinary(bytes)), raw_encoding: 'base64' };
  }
}

async function serverFolders(backend: MailBackend): Promise<ServerFolder[]> {
  const rows = (await backend.listFolders()) as Array<Record<string, unknown>>;
  return rows
    .map((row) => ({ path: String(row.path ?? row.name ?? ''), special: specialOf(row) }))
    .filter((f) => f.path);
}

export interface ImportOptions {
  account: string;
  files: Array<{ name: string; blob: Blob }>;
  /** Everything into this folder, else each into the folder the archive says. */
  folder?: string | null;
  /** Where messages with no folder of their own go (an .eml, an unnamed mbox). */
  fallbackFolder?: string;
  includeDeleted?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: TransferProgress) => void;
}

/** Bring the messages in the files into the account. */
export async function importMail(options: ImportOptions): Promise<TransferResult> {
  const { account, files, signal, onProgress } = options;
  const backend = getMailBackend(account);
  if (!backend) throw new Error(i18n.t('ui.messages.mailTransfer.accountNotReadyRetry'));
  const imap = backend.kind === 'imap';
  const maxBytes = imap ? SERVER_MAX_BYTES.imap : SERVER_MAX_BYTES.api;
  const result: TransferResult = {
    done: 0,
    total: null,
    imported: 0,
    skipped: 0,
    failed: 0,
    current: '',
    waitingForNetwork: false,
    problems: [],
    cancelled: false,
  };
  const report = () => onProgress?.({ ...result });
  const retry = <T>(work: () => Promise<T>) =>
    withRetries(work, {
      signal,
      onWaiting: (waiting) => {
        result.waitingForNetwork = waiting;
        report();
      },
    });

  let folders = await retry(() => serverFolders(backend));
  const made = new Set(folders.map((f) => f.path.toLowerCase()));
  const seen = new Set<string>();
  const fallback = options.fallbackFolder || 'INBOX';

  const ensureFolder = async (path: string) => {
    if (made.has(path.toLowerCase())) return;
    try {
      await retry(() => backend.createFolder(path));
    } catch (err) {
      // Made meanwhile (another device, or a lost answer): fine.
      folders = await retry(() => serverFolders(backend));
      if (!folders.some((f) => f.path.toLowerCase() === path.toLowerCase())) throw err;
    }
    made.add(path.toLowerCase());
  };

  const save = async (message: ArchivedMessage, folder: string) => {
    const flags = message.flags.filter((f) => f !== '\\Recent' && f !== '\\Deleted');
    if (imap) {
      const target = backend as MailBackend & {
        appendMessage: (
          f: string,
          r: Uint8Array,
          fl: string[],
          at: number | null,
        ) => Promise<unknown>;
        hasMessageId?: (f: string, id: string) => Promise<boolean>;
      };
      // Looked for before each try: when the answer to a save is lost, the
      // server may have the message, and it is then counted, not saved again.
      let sent = false;
      return retry(async () => {
        if (message.messageId && (await target.hasMessageId?.(folder, message.messageId))) {
          return sent;
        }
        sent = true;
        await target.appendMessage(folder, message.raw, flags, message.received);
        return true;
      });
    }
    // The server answers `existing` for a message the folder already holds.
    const answer = (await retry(() =>
      Remote.request(
        'MessageCreate',
        {
          folder,
          ...rawOf(message.raw),
          flags,
          ...(message.labels.length ? { labels: message.labels.slice(0, 50) } : {}),
          ...(message.received && message.received > 0
            ? { received_at: new Date(Math.min(message.received, Date.now())).toISOString() }
            : {}),
        },
        {
          method: 'POST',
          // (only `existing` is read back: no copy of the message)
          pathOverride: '/v1/messages?raw=false&nodemailer=false',
          // As this account, whichever is open by the time it is sent.
          ...(getAuthHeaderForAccount(account)
            ? { authHeader: getAuthHeaderForAccount(account) }
            : {}),
        },
      ),
    )) as { existing?: boolean } | null;
    return !answer?.existing;
  };

  for await (const message of readArchives(files)) {
    if (signal?.aborted) {
      result.cancelled = true;
      break;
    }
    result.current = message.source;
    result.done += 1;
    const key = message.messageId
      ? `id:${message.messageId}`
      : `raw:${message.raw.length}:${bytesToBinary(message.raw.subarray(0, 2048))}`;
    try {
      if (message.problem) throw new Error(message.problem);
      if (message.notMail || (message.deleted && !options.includeDeleted)) {
        result.skipped += 1;
        continue;
      }
      if (message.raw.length > maxBytes) {
        throw new Error(
          i18n.t('ui.messages.mailTransfer.tooLarge', {
            size: Math.round(message.raw.length / 1048576),
          }),
        );
      }
      const folder = options.folder || resolveFolder(message.folder || fallback, folders);
      if (seen.has(`${folder}\n${key}`)) {
        result.skipped += 1;
        continue;
      }
      await ensureFolder(folder);
      const saved = await save(message, folder);
      seen.add(`${folder}\n${key}`);
      if (saved) result.imported += 1;
      else result.skipped += 1;
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        result.cancelled = true;
        break;
      }
      result.failed += 1;
      result.problems.push({ source: message.source, reason: reasonOf(err) });
    } finally {
      report();
    }
  }
  result.current = '';
  report();
  return result;
}

export interface ExportOptions {
  account: string;
  /** Folders to back up; all of them when left out. */
  folders?: string[];
  /** Only what this device has saved (works offline). */
  deviceOnly?: boolean;
  /**
   * 'mbox': one .mbox per folder (Thunderbird, Apple Mail, Gmail's Takeout);
   * 'eml': one .eml per message, in a directory per folder.
   */
  format?: 'mbox' | 'eml';
  signal?: AbortSignal;
  onProgress?: (progress: TransferProgress) => void;
}

export interface ExportResult extends TransferResult {
  file: Blob | null;
  fileName: string;
}

const safeName = (path: string) =>
  path
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim() || 'Folder';

const flagsOfRow = (row: Record<string, unknown>): string[] => {
  const flags = new Set<string>(Array.isArray(row.flags) ? (row.flags as string[]) : []);
  if (row.is_unread === false) flags.add('\\Seen');
  if (row.is_unread === true) flags.delete('\\Seen');
  if (row.is_flagged || row.is_starred) flags.add('\\Flagged');
  if (row.is_answered) flags.add('\\Answered');
  return [...flags];
};

const receivedOfRow = (row: Record<string, unknown>): number | null => {
  for (const value of [row.internal_date, row.dateMs, row.date]) {
    const ms = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
};

/** Back up the account (or some folders) as .mbox files. */
export async function exportMail(options: ExportOptions): Promise<ExportResult> {
  const { account, signal, onProgress, deviceOnly = false, format = 'mbox' } = options;
  const backend = deviceOnly ? null : getMailBackend(account);
  if (!deviceOnly && !backend) throw new Error(i18n.t('ui.messages.mailTransfer.accountNotReady'));
  const result: ExportResult = {
    done: 0,
    total: null,
    imported: 0,
    skipped: 0,
    failed: 0,
    current: '',
    waitingForNetwork: false,
    problems: [],
    cancelled: false,
    file: null,
    fileName: '',
  };
  const report = () => onProgress?.({ ...result });
  const retry = <T>(work: () => Promise<T>) =>
    withRetries(work, {
      signal,
      onWaiting: (waiting) => {
        result.waitingForNetwork = waiting;
        report();
      },
    });

  let paths = options.folders;
  if (!paths?.length) {
    paths = deviceOnly
      ? (
          (await db.folders.where('account').equals(account).toArray()) as Array<{ path: string }>
        ).map((f) => f.path)
      : (await retry(() => serverFolders(backend!))).map((f) => f.path);
  }

  // (as Blobs, not in the page's memory: see Spool)
  const files: Array<{ name: string; data: Spool }> = [];
  for (const folder of paths) {
    if (signal?.aborted) break;
    result.current = folder;
    const data = new Spool();
    const dir = folder.split('/').map(safeName).join('/');
    let count = 0;
    const keep = (raw: Uint8Array, flags: string[], received: number | null, subject: unknown) => {
      count += 1;
      if (format === 'eml') {
        const title = safeName(String(subject || 'message')).slice(0, 60);
        files.push({
          name: `${dir}/${String(count).padStart(5, '0')} ${title}.eml`,
          data: new Spool().add(raw).done(),
        });
      } else {
        data.add(mboxEntry(raw, { flags, received }));
      }
    };
    if (deviceOnly) {
      const rows = (await db.messages
        .where('[account+folder]')
        .equals([account, folder])
        .toArray()) as Array<Record<string, unknown>>;
      result.total = (result.total || 0) + rows.length;
      for (const row of rows) {
        if (signal?.aborted) break;
        result.done += 1;
        const body = (await db.messageBodies.get([account, String(row.id)])) as
          { raw?: string } | undefined;
        if (body?.raw) {
          keep(
            new TextEncoder().encode(body.raw),
            flagsOfRow(row),
            receivedOfRow(row),
            row.subject,
          );
          result.imported += 1;
        } else {
          result.skipped += 1;
        }
        report();
      }
    } else {
      for (let page = 1; ; page++) {
        if (signal?.aborted) break;
        const answer = await retry(() =>
          backend!.requestMessageList({ folder, page, limit: 50, raw: false, attachments: false }),
        );
        const rows = rowsOf(answer);
        result.total = (result.total || 0) + rows.length;
        for (const row of rows) {
          if (signal?.aborted) break;
          result.done += 1;
          const id = String(row.id ?? '');
          try {
            const raw = await retry(() => sourceOf(backend!, id, folder));
            keep(raw, flagsOfRow(row), receivedOfRow(row), row.subject);
            result.imported += 1;
          } catch (err) {
            result.failed += 1;
            result.problems.push({
              source: `${folder}: ${String(row.subject || id)}`,
              reason: reasonOf(err),
            });
          }
          report();
        }
        if (rows.length < 50) break;
      }
    }
    if (data.size) files.push({ name: `${dir}.mbox`, data: data.done() });
  }
  result.cancelled = Boolean(signal?.aborted);
  const stamp = new Date().toISOString().slice(0, 10);
  const who = safeName(account.replace('@', ' at '));
  if (files.length === 1 && format === 'mbox' && !result.cancelled) {
    result.file = new Blob(files[0].data.blobs, { type: 'application/mbox' });
    result.fileName = `${who} ${files[0].name.replace(/\.mbox$/, '').replace(/\//g, ' - ')} ${stamp}.mbox`;
  } else if (files.length) {
    result.file = writeZip(files);
    result.fileName = `${who} ${stamp}.zip`;
  }
  result.current = '';
  report();
  return result;
}

const rowsOf = (answer: unknown): Array<Record<string, unknown>> => {
  const value = answer as { Result?: unknown; rows?: unknown; items?: unknown } | unknown[];
  const list = Array.isArray(value)
    ? value
    : ((value as { Result?: unknown })?.Result ??
      (value as { rows?: unknown })?.rows ??
      (value as { items?: unknown })?.items);
  return Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [];
};

async function sourceOf(backend: MailBackend, id: string, folder: string): Promise<Uint8Array> {
  if (typeof backend.sourceBytes === 'function') return backend.sourceBytes(id);
  const answer = await backend.requestMessage(id, { folder, raw: true });
  const record = ((answer as { Result?: unknown })?.Result ?? answer) as { raw?: string };
  if (!record?.raw) throw new Error(i18n.t('ui.messages.mailTransfer.noSource'));
  return new TextEncoder().encode(record.raw);
}
