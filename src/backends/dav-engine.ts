/**
 * Calendars and contacts through the Rust mail engine
 * (src-tauri/src/mail/dav.rs).
 *
 * As with IMAP and SMTP, Rust is told the server once and hands back a
 * handle. Every later call names the handle and an href inside the account's
 * calendar or address book home, never a server.
 */

import { invokeEngine, MailEngineError, onMailEngineReset } from './engine-bridge';
import { davSettingsFor, type DavServer } from './dav-account';

export type DavKind = 'calendar' | 'contacts';

export interface DavFound {
  calendars: boolean;
  contacts: boolean;
  calendarHome: string | null;
  contactsHome: string | null;
}

export interface DavCollection {
  href: string;
  name: string | null;
  color: string | null;
  description: string | null;
  order: number | null;
  syncToken: string | null;
  supportsSync: boolean;
  etag: string | null;
}

export interface DavChanges {
  /** Every resource is listed: anything held that is not listed is gone. */
  full: boolean;
  token: string | null;
  changed: Array<{ href: string; etag: string | null }>;
  deleted: string[];
}

export interface DavFetched {
  href: string;
  etag: string | null;
  data: string | null;
  status: number | null;
}

/** The engine fetches at most this many items in one call. */
export const DAV_MULTIGET_BATCH = 50;

const engineSettings = (server: DavServer) => ({
  url: server.url,
  username: server.username,
  password: server.password,
  allowLocal: Boolean(server.allowLocal),
});

/** Sign in and say what the server has. Nothing is kept. */
export function testDavServer(server: DavServer): Promise<DavFound> {
  return invokeEngine<DavFound>('dav_test', { dav: engineSettings(server) });
}

interface Opened extends DavFound {
  handle: string;
}

const opened = new Map<string, Promise<Opened>>();
onMailEngineReset(() => opened.clear());

function open(account: string): Promise<Opened> {
  const key = account.toLowerCase();
  let pending = opened.get(key);
  if (!pending) {
    const settings = davSettingsFor(account);
    if (!settings) {
      return Promise.reject(
        new MailEngineError('unsupported', 'This account has no calendar or contacts server'),
      );
    }
    pending = invokeEngine<Opened>('dav_open', { dav: engineSettings(settings) });
    opened.set(key, pending);
    pending.catch(() => {
      if (opened.get(key) === pending) opened.delete(key);
    });
  }
  return pending;
}

/** What discovery found for an account, opening it if needed. */
export async function davHomes(account: string): Promise<DavFound> {
  const { handle: _handle, ...found } = await open(account);
  return found;
}

/**
 * Run one command on an account's handle. When Rust no longer knows the
 * handle (the app process restarted under this page) it is opened again and
 * the command tried once more. Every command here is safe to repeat: a
 * create carries If-None-Match and a replace carries the etag it was based on.
 */
async function call<T>(account: string, cmd: string, args: Record<string, unknown>): Promise<T> {
  const key = account.toLowerCase();
  for (let attempt = 0; ; attempt += 1) {
    const pending = open(account);
    try {
      const { handle } = await pending;
      return await invokeEngine<T>(cmd, { ...args, handle });
    } catch (err) {
      const stale = err instanceof MailEngineError && err.kind === 'handle';
      if (!stale || attempt > 0) throw err;
      if (opened.get(key) === pending) opened.delete(key);
    }
  }
}

export const davCollections = (account: string, kind: DavKind) =>
  call<DavCollection[]>(account, 'dav_collections', { kind });

export const davChanges = (account: string, kind: DavKind, href: string, token: string | null) =>
  call<DavChanges>(account, 'dav_changes', { kind, href, token });

export async function davGet(
  account: string,
  kind: DavKind,
  collection: string,
  hrefs: string[],
): Promise<DavFetched[]> {
  const out: DavFetched[] = [];
  for (let i = 0; i < hrefs.length; i += DAV_MULTIGET_BATCH) {
    const batch = hrefs.slice(i, i + DAV_MULTIGET_BATCH);
    out.push(...(await call<DavFetched[]>(account, 'dav_get', { kind, collection, hrefs: batch })));
  }
  return out;
}

/** Create (no etag) or replace one item. Returns the new etag if the server gave one. */
export const davPut = (
  account: string,
  kind: DavKind,
  href: string,
  data: string,
  etag: string | null,
) => call<string | null>(account, 'dav_put', { kind, href, data, etag });

export const davDelete = (account: string, kind: DavKind, href: string, etag: string) =>
  call<void>(account, 'dav_delete', { kind, href, etag });

export const davDeleteCollection = (account: string, kind: DavKind, href: string) =>
  call<void>(account, 'dav_delete_collection', { kind, href });

export const davCreateCalendar = (
  account: string,
  href: string,
  name: string,
  color: string | null,
) => call<void>(account, 'dav_create_calendar', { href, name, color });

export const davSetProperty = (
  account: string,
  kind: DavKind,
  href: string,
  property: 'name' | 'color',
  value: string | null,
) => call<void>(account, 'dav_set_property', { kind, href, property, value });

/** Forget an account's calendar server in the engine, password included. */
export async function closeDavAccount(account: string): Promise<void> {
  const key = account.toLowerCase();
  const pending = opened.get(key);
  if (!pending) return;
  opened.delete(key);
  try {
    const { handle } = await pending;
    await invokeEngine<void>('dav_close', { handle });
  } catch {
    // Nothing to close.
  }
}

/** Forget every calendar server in the engine. For when the app locks. */
export async function closeAllDavAccounts(): Promise<void> {
  await Promise.all([...opened.keys()].map((account) => closeDavAccount(account)));
}
