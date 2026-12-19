/**
 * An account's calendar server (CalDAV) and contacts server (CardDAV).
 *
 * Only an account on a custom IMAP server has them: a Forward Email account
 * keeps its calendars and contacts on Forward Email. The two are set apart
 * because they are often on different hosts (Forward Email itself has
 * caldav.forwardemail.net and carddav.forwardemail.net), sometimes with
 * different passwords. Either can be missing; Calendar shows only with a
 * calendar server and Contacts only with a contacts server.
 *
 * The settings are the `caldav` and `carddav` fields of the account record,
 * next to `imap` and `smtp`, so the App Lock vault or the device seal covers
 * them like the others. A server saved without a password uses the incoming
 * mail password, so changing that one does not leave these behind.
 */

import { Accounts } from '../utils/storage';
import { normalizeAccount } from '../utils/account-scope';
import { notifyCapabilitiesChanged } from './capabilities';
import { cleanFingerprint } from './imap-account';

export type DavKind = 'calendar' | 'contacts';

/** What the engine takes to sign in. */
export interface DavServer {
  /** Where discovery starts: https://host[/path]. A bare host is fine. */
  url: string;
  username: string;
  password: string;
  /**
   * The SHA-256 fingerprint of a certificate the user chose to trust for the
   * host `url` names, when the system does not trust it (a home server).
   */
  trustedCert?: string;
  /**
   * 'bearer': signed in through the provider's own page (Google's calendar
   * takes no password from apps). `password` is then an access token, fetched
   * when the server is opened (dav-engine.ts), never saved.
   */
  auth?: 'bearer';
}

/** What is kept on the account record. */
export interface StoredDavServer {
  url: string;
  username: string;
  /** Missing: use the incoming mail password. */
  password?: string;
  /** Missing: the one trusted for incoming mail, when it is the same host. */
  trustedCert?: string;
  /** 'bearer': the provider's sign-in page (oauth.ts), no password. */
  auth?: 'bearer';
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return '';
  }
};

/**
 * The certificate trusted for incoming mail, when the calendar or contacts
 * server is on the same host. A home server most often has one certificate
 * for both, and the user already compared its fingerprint once.
 */
export function mailCertFor(
  url: string,
  imap: { host?: unknown; trustedCert?: unknown } | null | undefined,
): string | undefined {
  const host = hostOf(url);
  const mailHost = String(imap?.host ?? '')
    .trim()
    .toLowerCase();
  if (!host || host !== mailHost) return undefined;
  return cleanFingerprint(imap?.trustedCert) ?? undefined;
}

const FIELD: Record<DavKind, 'caldav' | 'carddav'> = { calendar: 'caldav', contacts: 'carddav' };

function cleanUrl(value: unknown): string | null {
  let url = String(value ?? '').trim();
  if (!url) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `https://${url}`;
  // The engine refuses anything else too; this only keeps a bad value off
  // the account record.
  return /^https:\/\/[^/\s]+/i.test(url) ? url : null;
}

/** Settings as typed into a form, cleaned up, or null when they cannot be used. */
export function cleanDavServer(input: unknown): DavServer | null {
  const raw = (input || {}) as Record<string, unknown>;
  const url = cleanUrl(raw.url);
  const username = String(raw.username ?? '').trim();
  const bearer = raw.auth === 'bearer';
  // (a token stands in for the password, and is fetched when it is needed)
  const password = typeof raw.password === 'string' ? raw.password : '';
  if (!url || !username || (!password && !bearer)) return null;
  const trustedCert = cleanFingerprint(raw.trustedCert);
  return {
    url,
    username,
    password,
    ...(trustedCert ? { trustedCert } : {}),
    ...(bearer ? { auth: 'bearer' as const } : {}),
  };
}

function cleanStored(input: unknown): StoredDavServer | null {
  const raw = (input || {}) as Record<string, unknown>;
  const url = cleanUrl(raw.url);
  const username = String(raw.username ?? '').trim();
  if (!url || !username) return null;
  const trustedCert = cleanFingerprint(raw.trustedCert);
  return {
    url,
    username,
    ...(typeof raw.password === 'string' && raw.password && raw.auth !== 'bearer'
      ? { password: raw.password }
      : {}),
    ...(trustedCert ? { trustedCert } : {}),
    ...(raw.auth === 'bearer' ? { auth: 'bearer' as const } : {}),
  };
}

type AccountRecord = {
  email?: string;
  kind?: unknown;
  imap?: { password?: unknown; host?: unknown; trustedCert?: unknown };
  caldav?: unknown;
  carddav?: unknown;
  /** Before the two were split: one server with what it was found to have. */
  dav?: { calendars?: unknown; contacts?: unknown } & Record<string, unknown>;
};

function recordFor(account?: string | null): AccountRecord | null {
  const wanted = normalizeAccount(account);
  if (!wanted) return null;
  try {
    const accounts = (Accounts.getAll() || []) as AccountRecord[];
    const record = accounts.find((a) => normalizeAccount(a?.email) === wanted);
    // A Forward Email account's calendars and contacts are on Forward Email.
    return record && record.kind === 'imap' ? record : null;
  } catch {
    return null;
  }
}

function storedOn(record: AccountRecord, kind: DavKind): StoredDavServer | null {
  const field = record[FIELD[kind]];
  if (field) return cleanStored(field);
  // A record saved before the split. Only builds made with custom servers
  // switched on ever wrote one.
  const legacy = record.dav;
  if (legacy && legacy[kind === 'calendar' ? 'calendars' : 'contacts'] === true) {
    return cleanStored(legacy);
  }
  return null;
}

/** The saved calendar or contacts server of an account as it was entered, or null. */
export function storedDavServerFor(
  account: string | null | undefined,
  kind: DavKind,
): StoredDavServer | null {
  const record = recordFor(account);
  return record ? storedOn(record, kind) : null;
}

/** The calendar or contacts server of an account, ready to sign in to, or null. */
export function davServerFor(account: string | null | undefined, kind: DavKind): DavServer | null {
  const record = recordFor(account);
  if (!record) return null;
  const stored = storedOn(record, kind);
  if (!stored) return null;
  const mailPassword = typeof record.imap?.password === 'string' ? record.imap.password : '';
  return cleanDavServer({
    ...stored,
    password: stored.auth === 'bearer' ? '' : stored.password || mailPassword,
    trustedCert: stored.trustedCert || mailCertFor(stored.url, record.imap),
  });
}

/**
 * Save an account's calendar or contacts server, or remove it with null.
 * Pass the mail password as `password` or leave it out to follow the
 * incoming mail password.
 */
export function saveDavServer(
  account: string,
  kind: DavKind,
  server: StoredDavServer | null,
): boolean {
  const record = recordFor(account);
  if (!record) return false;
  const cleaned = server ? cleanStored(server) : null;
  if (server && !cleaned) return false;
  if (cleaned?.password && cleaned.password === record.imap?.password) delete cleaned.password;
  // Move a record saved before the split to the two fields first, so saving
  // one does not lose the other.
  if (record.dav) {
    const other: DavKind = kind === 'calendar' ? 'contacts' : 'calendar';
    const kept = storedOn(record, other);
    if (kept && !record[FIELD[other]] && !Accounts.setField(account, FIELD[other], kept)) {
      return false;
    }
    if (!Accounts.setField(account, 'dav', null)) return false;
  }
  const ok = Accounts.setField(account, FIELD[kind], cleaned);
  // Calendar and Contacts show or hide with this.
  if (ok) notifyCapabilitiesChanged();
  return ok;
}
