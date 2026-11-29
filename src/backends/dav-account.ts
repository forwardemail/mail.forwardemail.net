/**
 * An account's calendar and contacts server (CalDAV and CardDAV).
 *
 * Only an account on a custom IMAP server has one: a Forward Email account
 * keeps its calendars and contacts on Forward Email. The settings, password
 * included, are a field on the account record next to `imap` and `smtp`, so
 * the App Lock vault or the device seal covers them like the others.
 *
 * What the server was found to have is saved with the settings, so the app
 * knows whether to show Calendar and Contacts without asking the server.
 */

import { Accounts } from '../utils/storage';
import { normalizeAccount } from '../utils/account-scope';
import { notifyCapabilitiesChanged } from './capabilities';

export interface DavSettings {
  /** Where discovery starts: https://host[/path]. A bare host is fine. */
  url: string;
  username: string;
  password: string;
  /** The user said this server is on their own network. */
  allowLocal?: boolean;
  /** Found when the settings were saved. */
  calendars: boolean;
  contacts: boolean;
}

/** The part of the settings the engine takes. */
export interface DavServer {
  url: string;
  username: string;
  password: string;
  allowLocal?: boolean;
}

/** Settings as typed into a form, cleaned up, or null when they cannot be used. */
export function cleanDavServer(input: unknown): DavServer | null {
  const raw = (input || {}) as Record<string, unknown>;
  let url = String(raw.url ?? '').trim();
  const username = String(raw.username ?? '').trim();
  const password = typeof raw.password === 'string' ? raw.password : '';
  if (!url || !username || !password) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `https://${url}`;
  // The engine refuses anything else too; this only keeps a bad value off
  // the account record.
  if (!/^https:\/\//i.test(url)) return null;
  return {
    url,
    username,
    password,
    ...(raw.allowLocal === true ? { allowLocal: true } : {}),
  };
}

export function cleanDavSettings(input: unknown): DavSettings | null {
  const server = cleanDavServer(input);
  if (!server) return null;
  const raw = input as Record<string, unknown>;
  const calendars = raw.calendars === true;
  const contacts = raw.contacts === true;
  if (!calendars && !contacts) return null;
  return { ...server, calendars, contacts };
}

/** The saved calendar and contacts server of an account, or null. */
export function davSettingsFor(account?: string | null): DavSettings | null {
  const wanted = normalizeAccount(account);
  if (!wanted) return null;
  let accounts: Array<{ email?: string; kind?: unknown; dav?: unknown }> = [];
  try {
    accounts = Accounts.getAll() || [];
  } catch {
    return null;
  }
  const record = accounts.find((a) => normalizeAccount(a?.email) === wanted);
  // A Forward Email account's calendars are on Forward Email.
  if (!record || record.kind !== 'imap' || !record.dav) return null;
  return cleanDavSettings(record.dav);
}

/** Save an account's calendar and contacts server, or remove it with null. */
export function saveDavSettings(account: string, settings: DavSettings | null): boolean {
  const ok = Accounts.setDav(account, settings);
  // Calendar shows or hides with this.
  if (ok) notifyCapabilitiesChanged();
  return ok;
}
