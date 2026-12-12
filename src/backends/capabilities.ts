/**
 * What an account's server can do, without building its backend.
 *
 * The UI asks this to decide what to show: an account on a custom IMAP server
 * has mail, Calendar only once a calendar (CalDAV) server is saved for it,
 * and Contacts only once a contacts (CardDAV) server is (dav-account.ts).
 * Without them, Calendar, Contacts and Filters would only ever show an error.
 */

import { writable } from 'svelte/store';
import { storedDavServerFor } from './dav-account';
import { imapSettingsFor } from './imap-account';
import type { BackendCapabilities } from './types';

export const FORWARD_EMAIL_CAPABILITIES: Readonly<BackendCapabilities> = Object.freeze({
  calendar: true,
  contacts: true,
  filters: true,
  scheduledSend: true,
  serverPush: true,
  serverSavesSent: true,
  settingsSync: true,
  labels: 'server',
  serverSearch: true,
  serverSort: 'any',
  offlineReplay: 'service-worker',
  quota: true,
  storagePlan: true,
  changesAtOnce: 8,
});

export const IMAP_CAPABILITIES: Readonly<BackendCapabilities> = Object.freeze({
  calendar: false,
  contacts: false,
  filters: false,
  scheduledSend: false,
  serverPush: false,
  serverSavesSent: false,
  settingsSync: false,
  labels: 'keywords',
  serverSearch: false,
  serverSort: 'arrival',
  offlineReplay: 'foreground',
  // Where the server has the QUOTA extension and sets a limit (imap_storage).
  quota: true,
  storagePlan: false,
  changesAtOnce: 200,
});

export function capabilitiesFor(account?: string | null): Readonly<BackendCapabilities> {
  if (!imapSettingsFor(account)) return FORWARD_EMAIL_CAPABILITIES;
  const calendar = Boolean(storedDavServerFor(account, 'calendar'));
  const contacts = Boolean(storedDavServerFor(account, 'contacts'));
  if (!calendar && !contacts) return IMAP_CAPABILITIES;
  return { ...IMAP_CAPABILITIES, calendar, contacts };
}

/**
 * Bumped when an account's servers change on this device (a calendar or
 * contacts server saved or removed), so screens that derive what to show from
 * `capabilitiesFor` read it again without a change of account.
 */
export const capabilitiesVersion = writable(0);

export function notifyCapabilitiesChanged(): void {
  capabilitiesVersion.update((n) => n + 1);
}
