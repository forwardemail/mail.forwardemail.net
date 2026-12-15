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
import { getProfileInitials } from '../svelte/mailbox/utils/avatar-helpers.js';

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
 * Two letters for an account. Its profile name when it has one, read the way
 * the Profile page reads it ("Alex Kim" -> "AK"). Otherwise the address before
 * the @: a letter from each of its first two words ("alex.kim@" -> "AK"), or
 * its first two letters ("shaun@" -> "SH"). The domain never contributes: on
 * a one-word address it read as someone's surname.
 */
export function accountInitials(email: string, profileName = ''): string {
  const fromName = getProfileInitials(profileName);
  if (fromName) return fromName;
  const local = (email || '').split('@')[0] || '';
  const letters = local.match(/[\p{L}\p{N}]/gu) ?? [];
  const parts = local.split(/[._+-]+/).filter((part) => /[\p{L}\p{N}]/u.test(part));
  const initials =
    parts.length >= 2
      ? `${parts[0].match(/[\p{L}\p{N}]/u)![0]}${parts[1].match(/[\p{L}\p{N}]/u)![0]}`
      : letters.slice(0, 2).join('');
  return initials.toUpperCase() || '?';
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
