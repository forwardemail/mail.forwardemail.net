/**
 * Inbox unread counts for every signed-in account, for the account rail in
 * the layout preview.
 *
 * The account on screen is counted from its live folder list (the caller
 * passes that in). Every other account is read from its cached folder rows,
 * which hold the server's count as of that account's last folder sync. That
 * can lag a little behind the server, which is fine for a badge.
 */
import { db } from './db';

type FolderRow = Record<string, unknown> & { path?: string };

// The same fallbacks buildFolderList (mailboxStore) reads, since cached rows
// are stored as the backend returned them.
const UNREAD_FIELDS = [
  'unread',
  'unread_count',
  'unreadCount',
  'unseen',
  'unseen_count',
  'unseenCount',
] as const;

export function inboxUnreadFrom(rows: FolderRow[] | null | undefined): number {
  const inbox = (rows || []).find((row) => String(row?.path || '').toUpperCase() === 'INBOX');
  if (!inbox) return 0;
  for (const field of UNREAD_FIELDS) {
    const value = Number(inbox[field]);
    if (Number.isFinite(value) && value >= 0) return Math.floor(value);
  }
  return 0;
}

/**
 * Counts for `emails`, read from the folder cache. An account whose cache
 * cannot be read counts as 0 rather than failing the rest.
 */
export async function cachedInboxUnread(emails: string[]): Promise<Record<string, number>> {
  const entries = await Promise.all(
    emails.map(async (email) => {
      try {
        const rows = (await db.folders.where('account').equals(email).toArray()) as FolderRow[];
        return [email, inboxUnreadFrom(rows)] as const;
      } catch {
        return [email, 0] as const;
      }
    }),
  );
  return Object.fromEntries(entries);
}

/**
 * Two letters for an address: "alex.kim@x.com" -> "AK", "team@acme.test" ->
 * "TA". A one-word local part takes its second letter from the domain, so
 * test@example.com and team@acme.test are told apart on the rail.
 */
export function accountInitials(email: string): string {
  const [local = '', domain = ''] = (email || '').split('@');
  const letter = (text: string) => text.match(/[\p{L}\p{N}]/u)?.[0] ?? '';
  const parts = local.split(/[._+-]+/).filter(Boolean);
  const letters =
    parts.length >= 2
      ? `${letter(parts[0])}${letter(parts[1])}`
      : `${letter(local)}${letter(domain) || letter(local.slice(1))}`;
  return letters.toUpperCase() || '?';
}

// Saturated enough for white initials to pass 4.5:1 on each.
const ACCOUNT_COLORS = ['#2563eb', '#0f766e', '#7c3aed', '#b45309', '#be185d', '#0369a1'];

/** A colour that stays with an address across sessions and devices. */
export function accountColor(email: string): string {
  let hash = 0;
  for (const char of (email || '').toLowerCase()) {
    hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  }
  return ACCOUNT_COLORS[hash % ACCOUNT_COLORS.length];
}
