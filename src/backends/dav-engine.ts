/**
 * Calendars and contacts through the Rust mail engine
 * (src-tauri/src/mail/dav.rs).
 *
 * As with IMAP and SMTP, Rust is told the server once and hands back a
 * handle. Every later call names the handle and an href inside the account's
 * calendar or address book home, never a server.
 */

import { i18n } from '../utils/i18n';
import {
  invokeAskingForLocal,
  invokeEngine,
  MailEngineError,
  onMailEngineReset,
} from './engine-bridge';
import { davServerFor, type DavKind, type DavServer } from './dav-account';
import { accessTokenFor, forgetAccessToken } from './oauth';

export type { DavKind } from './dav-account';

export interface DavFound {
  calendars: boolean;
  contacts: boolean;
  calendarHome: string | null;
  contactsHome: string | null;
  /**
   * Set when the server entered sent discovery on to another one and the user
   * chose to use that one: the address to save instead of the one entered.
   */
  url?: string;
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
  /** The server lets this account read the collection and not change it. */
  readOnly?: boolean;
  /** What a calendar takes ("VEVENT", "VTODO"); empty when the server does not say. */
  components?: string[];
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
  ...(server.trustedCert ? { trustedCert: server.trustedCert } : {}),
  ...(server.auth === 'bearer' ? { auth: 'bearer' } : {}),
});

/** The settings to open an account's server with: a fresh token where it signs in with one. */
async function settingsToOpen(account: string, server: DavServer) {
  if (server.auth !== 'bearer') return engineSettings(server);
  return engineSettings({ ...server, password: await accessTokenFor(account, 'dav') });
}

/**
 * Sign in and say what the server has, calendars and address books both, so
 * a server entered for one can be offered for the other. Nothing is kept.
 */
export async function testDavServer(server: DavServer): Promise<DavFound> {
  let current = server;
  for (let round = 0; ; round += 1) {
    try {
      const found = await invokeAskingForLocal<DavFound>('dav_test', {
        dav: engineSettings(current),
      });
      return current === server ? found : { ...found, url: current.url };
    } catch (err) {
      // The password only goes to the server entered. Another one that asks
      // for it is used only if the user agrees, and is then the one saved.
      if (!(err instanceof MailEngineError) || err.kind !== 'moved' || !err.url || round >= 2) {
        throw err;
      }
      const use = await invokeEngine<boolean>('dav_use_moved', {
        from: current.url,
        to: err.url,
      }).catch(() => false);
      if (use !== true) throw err;
      current = { ...current, url: err.url };
    }
  }
}

export interface DavSuggestion {
  /** A provider recognised from the domain's mail server, or DNS records. */
  source: 'provider' | 'dns';
  calendar: string | null;
  contacts: string | null;
}

const httpsUrl = (value: unknown) =>
  typeof value === 'string' && /^https:\/\/[^/\s]+/i.test(value) ? value : null;

/**
 * Look up the calendar and contacts server addresses for an email address.
 * Only DNS is asked (src-tauri/src/mail/autoconfig.rs, find_dav). Resolves
 * with null when nothing is published.
 */
export async function findDavServers(email: string): Promise<DavSuggestion | null> {
  const answer = await invokeEngine<Record<string, unknown> | null>('dav_autoconfig', {
    email: String(email || '').trim(),
  });
  if (!answer) return null;
  const calendar = httpsUrl(answer.caldav);
  const contacts = httpsUrl(answer.carddav);
  if (!calendar && !contacts) return null;
  return { source: answer.source === 'provider' ? 'provider' : 'dns', calendar, contacts };
}

interface Opened extends DavFound {
  handle: string;
}

/** Open handles, one per account and kind: the two may be different servers. */
const opened = new Map<string, Promise<Opened>>();
onMailEngineReset(() => opened.clear());

const handleKey = (account: string, kind: DavKind) => `${account.toLowerCase()}\n${kind}`;

const NONE: Record<DavKind, string> = {
  calendar: 'noCalendarServer',
  contacts: 'noContactsServer',
};

function open(account: string, kind: DavKind): Promise<Opened> {
  const key = handleKey(account, kind);
  let pending = opened.get(key);
  if (!pending) {
    const server = davServerFor(account, kind);
    if (!server)
      return Promise.reject(
        new MailEngineError('unsupported', i18n.t(`ui.utils.backends.${NONE[kind]}`)),
      );
    pending = settingsToOpen(account, server).then((dav) =>
      invokeEngine<Opened>('dav_open', { dav, kind }),
    );
    opened.set(key, pending);
    pending.catch(() => {
      if (opened.get(key) === pending) opened.delete(key);
    });
  }
  return pending;
}

/** Where new calendars or address books of an account go, opening it if needed. */
export async function davHome(account: string, kind: DavKind): Promise<string | null> {
  const found = await open(account, kind);
  return kind === 'calendar' ? found.calendarHome : found.contactsHome;
}

/**
 * Run one command on an account's handle for one kind. When Rust no longer
 * knows the handle (the app process restarted under this page) it is opened
 * again and the command tried once more. Every command here is safe to
 * repeat: a create carries If-None-Match and a replace carries the etag it
 * was based on.
 */
async function call<T>(
  account: string,
  kind: DavKind,
  cmd: string,
  args: Record<string, unknown>,
): Promise<T> {
  const key = handleKey(account, kind);
  for (let attempt = 0; ; attempt += 1) {
    const pending = open(account, kind);
    try {
      const { handle } = await pending;
      return await invokeEngine<T>(cmd, { ...args, kind, handle });
    } catch (err) {
      const stale = err instanceof MailEngineError && err.kind === 'handle';
      // A token lasts an hour, the handle longer: refused, it is renewed and
      // the server opened again with the new one.
      const expired =
        err instanceof MailEngineError &&
        err.kind === 'auth' &&
        davServerFor(account, kind)?.auth === 'bearer';
      if ((!stale && !expired) || attempt > 0) throw err;
      if (expired) {
        forgetAccessToken(account, 'dav');
        await closeDavAccount(account, kind).catch(() => {});
      }
      if (opened.get(key) === pending) opened.delete(key);
    }
  }
}

export const davCollections = (account: string, kind: DavKind) =>
  call<DavCollection[]>(account, kind, 'dav_collections', {});

export const davChanges = (account: string, kind: DavKind, href: string, token: string | null) =>
  call<DavChanges>(account, kind, 'dav_changes', { href, token });

export async function davGet(
  account: string,
  kind: DavKind,
  collection: string,
  hrefs: string[],
): Promise<DavFetched[]> {
  const out: DavFetched[] = [];
  for (let i = 0; i < hrefs.length; i += DAV_MULTIGET_BATCH) {
    const batch = hrefs.slice(i, i + DAV_MULTIGET_BATCH);
    out.push(...(await call<DavFetched[]>(account, kind, 'dav_get', { collection, hrefs: batch })));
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
) => call<string | null>(account, kind, 'dav_put', { href, data, etag });

export const davDelete = (account: string, kind: DavKind, href: string, etag: string) =>
  call<void>(account, kind, 'dav_delete', { href, etag });

export const davDeleteCollection = (account: string, kind: DavKind, href: string) =>
  call<void>(account, kind, 'dav_delete_collection', { href });

export const davCreateCalendar = (
  account: string,
  href: string,
  name: string,
  color: string | null,
) => call<void>(account, 'calendar', 'dav_create_calendar', { href, name, color });

export const davCreateAddressBook = (account: string, href: string, name: string) =>
  call<void>(account, 'contacts', 'dav_create_address_book', { href, name });

export const davSetProperty = (
  account: string,
  kind: DavKind,
  href: string,
  property: 'name' | 'color',
  value: string | null,
) => call<void>(account, kind, 'dav_set_property', { href, property, value });

async function closeHandle(key: string): Promise<void> {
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

/**
 * Forget an account's calendar or contacts server in the engine, password
 * included, or both when no kind is given.
 */
export async function closeDavAccount(account: string, kind?: DavKind): Promise<void> {
  const kinds: DavKind[] = kind ? [kind] : ['calendar', 'contacts'];
  await Promise.all(kinds.map((k) => closeHandle(handleKey(account, k))));
}

/** Forget every calendar and contacts server in the engine. For when the app locks. */
export async function closeAllDavAccounts(): Promise<void> {
  await Promise.all([...opened.keys()].map((key) => closeHandle(key)));
}
