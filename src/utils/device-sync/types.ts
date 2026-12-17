/**
 * Shared types for QR device pairing.
 *
 * A bundle is everything that moves from webmail or the desktop app to a phone
 * when the user scans a pairing code: one entry for each account chosen. It is plain JSON so a newer sender can
 * add fields without breaking an older scanner, and every bucket is optional
 * because the sending side lets the user uncheck any of them.
 *
 * What is deliberately absent: the six ACCOUNT-scope settings (the server
 * already syncs those), the message cache, and the App Lock vault. A vault is
 * bound to the device that created it; the receiving device sets up its own.
 */

/** Which app produced the bundle, shown on the confirmation screen. */
export type DeviceSyncSource = {
  app: 'web' | 'desktop' | 'mobile';
  os: string;
  name?: string;
};

/** One armored private key as stored in `pgp_keys_{email}`. */
export type PgpKeyEntry = { name: string; value: string };

/**
 * The sign-in of one account. A Forward Email account carries its alias
 * password or API key. An account on another provider (`kind: 'imap'`)
 * carries its server settings, password included, as they are kept on the
 * account record (src/backends/imap-account.ts). An account that signs in
 * through its provider's page (OAuth) is never put in a bundle: its token is
 * issued to one device and some providers replace it on every use.
 */
export type DeviceSyncAccount = {
  email: string;
  aliasAuth?: string | null;
  apiKey?: string | null;
  kind?: 'imap';
  imap?: unknown;
  smtp?: unknown;
  caldav?: unknown;
  carddav?: unknown;
  dav?: unknown;
};

/**
 * `passphrases` is keyed by the key's `name`, not by index or fingerprint -
 * that is the shape Settings.svelte and mailService.ts already persist, and
 * renaming a key on import has to move its passphrase with it.
 */
export type DeviceSyncPgp = {
  keys: PgpKeyEntry[];
  passphrases: Record<string, string>;
};

export type SavedSearchEntry = { name: string; value: unknown };

/** Everything a bundle carries for one account. */
export type DeviceSyncEntry = {
  /** The account these keys and settings belong to, sign-in or not. */
  email?: string;
  account?: DeviceSyncAccount | null;
  pgp?: DeviceSyncPgp | null;
  /** Portable registry settings, keyed by setting id and already parsed. */
  settings?: Record<string, unknown> | null;
  /** Portable local values that predate the settings registry (signature, …). */
  extras?: Record<string, string> | null;
  savedSearches?: SavedSearchEntry[] | null;
};

/**
 * Version 1 is one account, its fields at the top level. Version 2 lists any
 * number of accounts under `accounts`. A sender still writes version 1 for a
 * single Forward Email account, so a phone that has not updated yet reads it.
 */
export type DeviceSyncBundle = DeviceSyncEntry & {
  v: number;
  /** Issued at, epoch seconds. */
  iat: number;
  /** Expires at, epoch seconds. Enforced by the scanner. */
  exp: number;
  src: DeviceSyncSource;
  accounts?: DeviceSyncEntry[];
};

/** The three checkboxes on the sending side. */
export type DeviceSyncBuckets = {
  account: boolean;
  pgp: boolean;
  settings: boolean;
};
