/**
 * What an account's server can do, without building its backend.
 *
 * The UI asks this to decide what to show: an account on a custom IMAP server
 * has mail, and Calendar only when a CalDAV server was saved for it
 * (dav-account.ts). Without one, Calendar, Contacts and Filters would only
 * ever show an error.
 */

import { writable } from 'svelte/store';
import { davSettingsFor } from './dav-account';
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
  const dav = davSettingsFor(account);
  // Contacts over CardDAV is not wired to the Contacts screen yet.
  if (dav?.calendars) return { ...IMAP_CAPABILITIES, calendar: true };
  return IMAP_CAPABILITIES;
}

/**
 * Bumped when an account's servers change on this device (a calendar server
 * saved or removed), so screens that derive what to show from
 * `capabilitiesFor` read it again without a change of account.
 */
export const capabilitiesVersion = writable(0);

export function notifyCapabilitiesChanged(): void {
  capabilitiesVersion.update((n) => n + 1);
}
