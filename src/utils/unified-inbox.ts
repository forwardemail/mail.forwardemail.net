/**
 * All inboxes: the INBOX of every included account in one list.
 *
 * The accounts stay as separate as they are everywhere else. Each account's
 * rows are read from its own cache partition and refreshed through its own
 * backend, so an account on a custom server is only ever asked for by its own
 * IMAP engine and nothing here is written anywhere. Every row keeps the
 * account it came from, and opening one hands that account and the message's
 * id to the same code a tapped notification uses, which switches to the
 * account before it opens the message. Read, star, archive, delete, move and
 * reply then run in that account's mailbox as they always have.
 *
 * This file is the logic without the stores: which accounts are included,
 * how one account's rows are put together, how the accounts are merged, and
 * the two calls that leave the list (a page from a backend, a message to
 * open). src/stores/unifiedInbox.ts wires it to the app.
 */
import { normalizeAccount, sameAccount } from './account-scope';
import { normalizeSortDate } from './message-sort';
import {
  buildMessageListParams,
  extractMessageList,
  getMessageKey,
  mapServerMessage,
  mergeHeadPage,
  mergeMessagePages,
  sameFolderPath,
} from '../stores/mailbox-store-helpers';

export const UNIFIED_FOLDER = 'INBOX';
export const UNIFIED_PAGE_SIZE = 50;

export type UnifiedRow = Record<string, unknown> & {
  id?: string | number | null;
  account?: string | null;
  folder?: string | null;
};

/** One account's part of the list. */
export interface UnifiedPart {
  account: string;
  rows: UnifiedRow[];
  /** The account's inbox holds older mail than `rows`. */
  hasMore: boolean;
}

/** The setting's value as a list of lowercased addresses, each once. */
export function normalizeExcluded(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    const email = normalizeAccount(typeof item === 'string' ? item : '');
    if (email) seen.add(email);
  }
  return [...seen];
}

/**
 * The signed-in accounts shown in the list, in the order they are signed in
 * and spelled as they are stored. The setting names the accounts left out,
 * so an account added later is included without anyone choosing it.
 */
export function includedAccounts(
  accounts: ReadonlyArray<{ email?: string | null } | null | undefined> | null | undefined,
  excluded: unknown,
): string[] {
  const out = new Set(normalizeExcluded(excluded));
  const seen = new Set<string>();
  const included: string[] = [];
  for (const account of accounts || []) {
    const email = typeof account?.email === 'string' ? account.email.trim() : '';
    const key = normalizeAccount(email);
    if (!key || seen.has(key) || out.has(key)) continue;
    seen.add(key);
    included.push(email);
  }
  return included;
}

/** The setting's value after `email` is put in or taken out of the list. */
export function withAccountIncluded(excluded: unknown, email: string, included: boolean): string[] {
  const key = normalizeAccount(email);
  const rest = normalizeExcluded(excluded).filter((item) => item !== key);
  return included || !key ? rest : [...rest, key];
}

/** The entry is for people with more than one account signed in. */
export function unifiedAvailable(
  accounts: ReadonlyArray<{ email?: string | null } | null | undefined> | null | undefined,
): boolean {
  return includedAccounts(accounts, []).length > 1;
}

/** The badge: unread mail in the inboxes of the included accounts. */
export function unifiedUnread(
  unread: Record<string, number> | null | undefined,
  included: readonly string[],
): number {
  const counts = new Map<string, number>();
  for (const [email, count] of Object.entries(unread || {})) {
    const value = Number(count);
    if (Number.isFinite(value) && value > 0) counts.set(normalizeAccount(email), Math.floor(value));
  }
  return included.reduce((sum, email) => sum + (counts.get(normalizeAccount(email)) || 0), 0);
}

const dateOf = (row: UnifiedRow): number => normalizeSortDate(row?.dateMs ?? row?.date);

/** A row's identity. Two accounts can both have a message with the id 3. */
export function unifiedRowKey(row: UnifiedRow): string {
  return `${normalizeAccount(row?.account)}\u0000${String(getMessageKey(row) ?? '')}`;
}

/**
 * One account's rows, newest first.
 *
 * `cached` is what its cache holds. `head` is a newer copy of the top of its
 * inbox, when there is one: the page its server just listed, or for the
 * account on screen the list the mailbox is showing. A cached row inside the
 * head's window that the head lacks was deleted or moved away, and goes
 * (mergeHeadPage, as the mailbox's own refresh does). `older` is the pages
 * fetched after the first, in order.
 *
 * Only this account's inbox rows pass: a row stamped with another account, or
 * with no id, is dropped rather than shown under the wrong name.
 */
export function accountInboxRows(
  account: string,
  {
    cached = [],
    head = null,
    headComplete = false,
    older = [],
  }: {
    cached?: UnifiedRow[];
    head?: UnifiedRow[] | null;
    headComplete?: boolean;
    older?: UnifiedRow[];
  },
): UnifiedRow[] {
  const own = (rows: UnifiedRow[]) =>
    (rows || []).filter(
      (row) =>
        row?.id != null &&
        row.id !== '' &&
        sameAccount(row.account, account) &&
        sameFolderPath(row.folder, UNIFIED_FOLDER),
    );
  const top = head
    ? mergeHeadPage(own(cached), own(head), { complete: headComplete }).messages
    : own(cached);
  return mergeMessagePages(top, own(older)).sort((a, b) => dateOf(b) - dateOf(a));
}

/**
 * Every included account's rows as one list, newest first.
 *
 * An account that has older mail still to fetch can only vouch for the dates
 * it has loaded: below its oldest row, its mail is missing. So the list stops
 * at the newest such point, and "Load more" fetches past it. Without that an
 * account with a page of mail from today would show another's mail from last
 * year right under it, as if nothing lay between.
 */
export function mergeUnified(parts: readonly UnifiedPart[]): {
  rows: UnifiedRow[];
  hasMore: boolean;
} {
  const seen = new Set<string>();
  const all: UnifiedRow[] = [];
  let cutoff = 0;
  let hasMore = false;
  for (const part of parts) {
    let oldest = Infinity;
    for (const row of part.rows || []) {
      if (!sameAccount(row?.account, part.account)) continue;
      const key = unifiedRowKey(row);
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(row);
      oldest = Math.min(oldest, dateOf(row));
    }
    if (!part.hasMore) continue;
    hasMore = true;
    if (Number.isFinite(oldest)) cutoff = Math.max(cutoff, oldest);
  }
  const rows = all
    .filter((row) => dateOf(row) >= cutoff)
    .sort(
      (a, b) =>
        dateOf(b) - dateOf(a) ||
        normalizeAccount(a.account).localeCompare(normalizeAccount(b.account)) ||
        String(a.id).localeCompare(String(b.id)),
    );
  return { rows, hasMore };
}

/** The part of a mail backend the list reads through. */
export interface UnifiedBackend {
  isReady?: () => boolean;
  requestMessageList: (query: object, opts?: { timeout?: number }) => Promise<unknown>;
}

/**
 * One page of an account's inbox from that account's own backend.
 *
 * `backendFor` is getMailBackend. Null when the account has no backend here
 * (a custom server's account in a browser) or is not signed in to it: the
 * caller keeps the cached rows, and nothing is asked of any other backend.
 * The rows are stamped with the account they were asked for.
 */
export async function fetchInboxPage(
  account: string,
  page: number,
  backendFor: (account: string) => UnifiedBackend | null,
  limit = UNIFIED_PAGE_SIZE,
): Promise<{ rows: UnifiedRow[]; hasMore: boolean } | null> {
  const backend = backendFor(account);
  if (!backend || backend.isReady?.() === false) return null;
  const params = buildMessageListParams({
    folder: UNIFIED_FOLDER,
    page,
    limit,
    query: '',
    unreadOnly: false,
    hasAttachmentsOnly: false,
  });
  const res = await backend.requestMessageList(params, { timeout: 60_000 });
  const list = extractMessageList('main', res);
  const rows = list
    .map((raw) => mapServerMessage(raw, UNIFIED_FOLDER, account, (subject) => subject))
    .filter(Boolean)
    .map((row) => ({ ...row, account })) as UnifiedRow[];
  return { rows, hasMore: list.length >= limit };
}

/** What a tapped notification hands to the app (notification-open.ts). */
export interface UnifiedOpenTarget {
  account: string;
  folder: string;
  messageId: string;
}

/**
 * Open a row: in the account that owns it, never the one on screen. `open`
 * is openNotificationTarget, which switches to the account first. False when
 * the row names no account or message.
 */
export function openUnifiedRow(
  row: UnifiedRow | null | undefined,
  open: (target: UnifiedOpenTarget) => boolean,
): boolean {
  const account = typeof row?.account === 'string' ? row.account.trim() : '';
  const messageId = row?.id == null ? '' : String(row.id);
  if (!account || !messageId) return false;
  return open({ account, folder: String(row?.folder || UNIFIED_FOLDER), messageId });
}
