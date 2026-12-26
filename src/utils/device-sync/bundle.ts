/**
 * Building a pairing bundle on the sending device and applying one on the
 * receiving device.
 *
 * The import is deliberately split into three steps - read the current state,
 * compute a plan, execute the plan. The confirmation screen shows the plan and
 * the writer executes that same plan, so what the user is asked to approve and
 * what actually lands on disk cannot drift apart.
 */
import { db } from '../db';
import { i18n } from '../i18n';
import { Accounts, Local } from '../storage.js';
import { readPgpKeys, readPgpPassphrases } from '../pgp-local';
import { sameAccount } from '../account-scope';
import { cleanImapSettings } from '../../backends/imap-account';
import { serverLabel } from '../../backends/providers';
import {
  getPortableSettingIds,
  getSettingDefinition,
  parseLocalValue,
  resolveLocalKey,
  serializeLocalValue,
} from '../../stores/settingsRegistry';
import { BUNDLE_VERSION, DEFAULT_TTL_SECONDS, DeviceSyncError } from './seal';
import { mergeTemplates, normalizeTemplates, templatesFor, TEMPLATES_KEY } from '../templates';
import type {
  DeviceSyncAccount,
  DeviceSyncBundle,
  DeviceSyncEntry,
  DeviceSyncPgp,
  DeviceSyncSource,
  PgpKeyEntry,
  SavedSearchEntry,
} from './types';

/**
 * Portable settings that own a dedicated bucket in the bundle and so must not
 * also be folded into the generic `settings` map.
 */
const DEDICATED_BUCKET_IDS = new Set(['pgp_keys', 'pgp_passphrases', 'saved_searches']);

/**
 * Portable device-local values that predate the settings registry.
 *
 * `profile_image_{email}` is deliberately absent: it is stored as a data URL
 * and routinely runs to tens of kilobytes, which would turn a two-frame
 * pairing code into a sixty-frame one for an avatar.
 */
const EXTRA_KEYS: { id: string; localKey: (account: string) => string }[] = [
  { id: 'signature', localKey: (account) => `signature_${account}` },
  { id: 'signature_html', localKey: (account) => `signature_html_${account}` },
  { id: 'signature_enabled', localKey: (account) => `signature_enabled_${account}` },
  // settingsStore lowercases the account for profile keys; match it exactly or
  // the value lands under a key nothing reads.
  { id: 'profile_name', localKey: (account) => `profile_name_${account.toLowerCase()}` },
];

/**
 * A pairing code is a series of pictures, and every kilobyte is another one to
 * scan. Templates past this size stay behind, so that they never keep the
 * accounts and keys from getting across; a file moves them (Settings > Templates).
 */
const MAX_TEMPLATES_IN_CODE = 16_000;

const savedSearchPrefix = (account: string): string => `saved_search_${account}_`;

/** Armor differs only in line endings and trailing space across platforms. */
const normalizeArmor = (value: string): string =>
  String(value || '')
    .replace(/\r\n/g, '\n')
    .trim();

export type CollectBundleOptions = {
  /** The one account to share. Kept for callers that share only one. */
  account?: string;
  /** The accounts to share, in the order they are imported. */
  accounts?: string[];
  include: { account?: boolean; pgp?: boolean; settings?: boolean };
  source: DeviceSyncSource;
  now?: number;
  ttlSeconds?: number;
};

// Reads go through pgp-local.ts, the same parser settingsStore uses. A private
// copy here is the worst place for storage-shape drift: it hands private keys
// to another device.
const readPgp = (account: string): DeviceSyncPgp => ({
  keys: readPgpKeys(account).filter((key) => key?.value),
  passphrases: readPgpPassphrases(account),
});

type StoredAccount = {
  email?: string;
  aliasAuth?: string | null;
  apiKey?: string | null;
  kind?: unknown;
  imap?: { auth?: unknown } & Record<string, unknown>;
  oauth?: unknown;
  smtp?: unknown;
  caldav?: unknown;
  carddav?: unknown;
  dav?: unknown;
};

const storedAccount = (account: string): StoredAccount | undefined =>
  (Accounts.getAll() as StoredAccount[]).find((entry) => sameAccount(entry?.email, account));

/** Signed in through the provider's own page: a token, not a password. */
const usesProviderSignIn = (stored?: StoredAccount): boolean =>
  stored?.kind === 'imap' && Boolean(stored.oauth || stored.imap?.auth === 'xoauth2');

/**
 * The other servers of an IMAP account that can go to another device. One
 * signed in to with a provider's token (Google's calendar) stays behind: the
 * token is never sent, and without it the server cannot be opened.
 */
const portableServers = (from: StoredAccount | DeviceSyncAccount) => {
  const out: Partial<Record<'smtp' | 'caldav' | 'carddav' | 'dav', unknown>> = {};
  for (const field of ['smtp', 'caldav', 'carddav', 'dav'] as const) {
    const server = from[field] as { auth?: unknown } | null | undefined;
    if (server && typeof server === 'object' && server.auth !== 'bearer') out[field] = server;
  }
  return out;
};

const readAccount = (account: string): DeviceSyncAccount | null => {
  const stored = storedAccount(account);

  if (stored?.kind === 'imap') {
    // Another provider. Its password is on the account record with the server
    // it belongs to, and goes into the code with that server and nowhere else.
    if (usesProviderSignIn(stored)) return null;
    const imap = cleanImapSettings(stored.imap);
    if (!imap) return null;
    return { email: account, kind: 'imap', imap, ...portableServers(stored) };
  }

  const active = sameAccount(Local.get('email'), account);
  const aliasAuth = stored?.aliasAuth ?? (active ? Local.get('alias_auth') : null);
  const apiKey = stored?.apiKey ?? (active ? Local.get('api_key') : null);

  if (!aliasAuth && !apiKey) return null;
  return { email: account, aliasAuth: aliasAuth || null, apiKey: apiKey || null };
};

export type ShareableAccount = {
  email: string;
  /** The service the account is on, as shown under its address. */
  service: string;
  /** False when the sign-in cannot travel: the account uses its provider's sign-in page. */
  signIn: boolean;
  pgpKeys: number;
};

/** Every account signed in on this device, for the sender's list of checkboxes. */
export function listShareableAccounts(): ShareableAccount[] {
  let stored: StoredAccount[] = [];
  try {
    stored = (Accounts.getAll() as StoredAccount[]) || [];
  } catch {
    stored = [];
  }
  return stored
    .filter((entry) => entry?.email)
    .map((entry) => {
      const email = entry.email as string;
      const host = entry.kind === 'imap' ? String(entry.imap?.host || '') : '';
      return {
        email,
        service: entry.kind === 'imap' ? serverLabel(email, host) : 'Forward Email',
        signIn: !usesProviderSignIn(entry),
        pgpKeys: readPgpKeys(email).filter((key) => key?.value).length,
      };
    });
}

const readSettings = (account: string): Record<string, unknown> => {
  const out: Record<string, unknown> = {};

  for (const id of getPortableSettingIds()) {
    if (DEDICATED_BUCKET_IDS.has(id)) continue;

    const def = getSettingDefinition(id);
    const localKey = resolveLocalKey(def, account);
    if (!localKey) continue;

    // A setting the user never touched reads as null. Carrying its default
    // across would overwrite whatever the receiving device already chose.
    const raw = Local.get(localKey);
    if (raw === null || raw === undefined) continue;
    if (id === TEMPLATES_KEY) {
      // One list for the device. Those kept for another account go only with
      // that account, which the user may have left out of the code.
      const templates = templatesFor(normalizeTemplates(raw), account);
      if (!templates.length || JSON.stringify(templates).length > MAX_TEMPLATES_IN_CODE) continue;
      out[id] = templates;
      continue;
    }

    out[id] = parseLocalValue(def, raw);
  }

  return out;
};

const readExtras = (account: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const extra of EXTRA_KEYS) {
    const raw = Local.get(extra.localKey(account));
    if (raw === null || raw === undefined || raw === '') continue;
    out[extra.id] = raw;
  }
  return out;
};

type SavedSearchRow = { key: string; value: SavedSearchEntry['value'] };

const readSavedSearches = async (account: string): Promise<SavedSearchEntry[]> => {
  try {
    const prefix = savedSearchPrefix(account);
    const rows = await db.meta.where('key').startsWith(prefix).toArray();
    return rows
      .filter((row: SavedSearchRow) => row?.value)
      .map((row: SavedSearchRow) => ({
        name: String(row.key).slice(prefix.length),
        value: row.value,
      }));
  } catch {
    // Saved searches are a nicety; a cache read failure must not sink the
    // whole pairing code.
    return [];
  }
};

async function collectEntry(
  account: string,
  include: CollectBundleOptions['include'],
): Promise<DeviceSyncEntry> {
  const entry: DeviceSyncEntry = { email: account };

  if (include.account) {
    const credentials = readAccount(account);
    if (credentials) {
      entry.account = credentials;
    } else if (!usesProviderSignIn(storedAccount(account))) {
      // Reached when the App Lock vault is locked: the credential read comes
      // back empty and a bundle that silently omits sign-in would look like it
      // worked right up until the phone could not fetch mail.
      throw new DeviceSyncError(
        'BAD_KEY',
        i18n.t('ui.utils.deviceSync.noCredentials', { account }),
      );
    }
    // An account that uses its provider's sign-in page sends its keys and
    // settings only. The other device signs in on that page itself.
  }

  if (include.pgp) {
    const pgp = readPgp(account);
    if (pgp.keys.length > 0 || Object.keys(pgp.passphrases).length > 0) entry.pgp = pgp;
  }

  if (include.settings) {
    const settings = readSettings(account);
    const extras = readExtras(account);
    const savedSearches = await readSavedSearches(account);
    if (Object.keys(settings).length > 0) entry.settings = settings;
    if (Object.keys(extras).length > 0) entry.extras = extras;
    if (savedSearches.length > 0) entry.savedSearches = savedSearches;
  }

  return entry;
}

export async function collectBundle(options: CollectBundleOptions): Promise<DeviceSyncBundle> {
  const { include, source } = options;
  const accounts = (options.accounts ?? [options.account ?? '']).filter(Boolean);
  if (accounts.length === 0)
    throw new DeviceSyncError('BAD_FORMAT', i18n.t('ui.utils.deviceSync.noAccount'));

  const now = options.now ?? Date.now();
  const iat = Math.floor(now / 1000);
  const head = { iat, exp: iat + (options.ttlSeconds ?? DEFAULT_TTL_SECONDS), src: source };

  const entries: DeviceSyncEntry[] = [];
  for (const account of accounts) entries.push(await collectEntry(account, include));

  // One Forward Email account is written the way version 1 always was, so a
  // phone that has not updated yet still reads it. Anything version 1 cannot
  // say (several accounts, another provider) is version 2.
  if (entries.length === 1 && storedAccount(accounts[0])?.kind !== 'imap') {
    return { v: 1, ...head, ...entries[0] };
  }
  return { v: BUNDLE_VERSION, ...head, accounts: entries };
}

/** The per-account entries of a bundle of either version. */
export function bundleEntries(bundle: DeviceSyncBundle): DeviceSyncEntry[] {
  if (Array.isArray(bundle.accounts)) {
    return bundle.accounts.filter((entry) => entry && typeof entry === 'object');
  }
  return [bundle];
}

/* ------------------------------------------------------------------ import */

export type CurrentState = {
  account: string;
  knownAccount: boolean;
  pgp: DeviceSyncPgp;
  settings: Record<string, string | null>;
  extras: Record<string, string | null>;
  savedSearchNames: Set<string>;
};

export async function readCurrentState(account: string): Promise<CurrentState> {
  const settings: Record<string, string | null> = {};
  for (const id of getPortableSettingIds()) {
    if (DEDICATED_BUCKET_IDS.has(id)) continue;
    const localKey = resolveLocalKey(getSettingDefinition(id), account);
    if (localKey) settings[id] = Local.get(localKey);
  }

  const extras: Record<string, string | null> = {};
  for (const extra of EXTRA_KEYS) extras[extra.id] = Local.get(extra.localKey(account));

  let savedSearchNames = new Set<string>();
  try {
    const prefix = savedSearchPrefix(account);
    const rows = await db.meta.where('key').startsWith(prefix).toArray();
    savedSearchNames = new Set(
      rows.map((row: SavedSearchRow) => String(row.key).slice(prefix.length)),
    );
  } catch {
    savedSearchNames = new Set();
  }

  return {
    account,
    knownAccount: Boolean(storedAccount(account)),
    pgp: readPgp(account),
    settings,
    extras,
    savedSearchNames,
  };
}

export type ImportPlan = {
  account: { email: string; isNew: boolean } | null;
  pgp: {
    added: PgpKeyEntry[];
    /** Incoming keys already held under some name; skipped. */
    duplicates: PgpKeyEntry[];
    renamed: { from: string; to: string }[];
    passphrases: Record<string, string>;
  } | null;
  settings: { id: string; label: string; from: string | null; to: string }[];
  extras: { id: string; localKey: string; to: string }[];
  savedSearches: { added: SavedSearchEntry[]; updated: SavedSearchEntry[] };
};

/**
 * Work out exactly what an import would change. Pure: same bundle plus same
 * current state always yields the same plan, which is what makes the
 * confirmation screen trustworthy and the merge rules testable.
 */
export function planImport(
  bundle: DeviceSyncEntry,
  current: CurrentState,
  include: { account?: boolean; pgp?: boolean; settings?: boolean } = {
    account: true,
    pgp: true,
    settings: true,
  },
): ImportPlan {
  const plan: ImportPlan = {
    account: null,
    pgp: null,
    settings: [],
    extras: [],
    savedSearches: { added: [], updated: [] },
  };

  if (include.account && bundle.account?.email) {
    plan.account = { email: bundle.account.email, isNew: !current.knownAccount };
  }

  if (include.pgp && bundle.pgp) {
    const existingByValue = new Map(
      current.pgp.keys.map((key) => [normalizeArmor(key.value), key] as const),
    );
    const takenNames = new Set(current.pgp.keys.map((key) => key.name));

    const added: PgpKeyEntry[] = [];
    const duplicates: PgpKeyEntry[] = [];
    const renamed: { from: string; to: string }[] = [];
    const passphrases: Record<string, string> = {};

    for (const incoming of bundle.pgp.keys || []) {
      if (!incoming?.value) continue;

      const existing = existingByValue.get(normalizeArmor(incoming.value));
      if (existing) {
        duplicates.push(incoming);
        // The key is already here but its passphrase may not be. Fill the gap;
        // never overwrite a passphrase the receiving device already stored.
        const carried = bundle.pgp.passphrases?.[incoming.name];
        if (carried && !current.pgp.passphrases[existing.name]) {
          passphrases[existing.name] = carried;
        }
        continue;
      }

      // Same name, different key material. Keep both rather than silently
      // dropping one - losing a private key is unrecoverable.
      let name = incoming.name || i18n.t('ui.utils.deviceSync.importedKey');
      if (takenNames.has(name)) {
        const base = i18n.t('ui.utils.deviceSync.importedCopy', { name });
        let candidate = base;
        let counter = 2;
        while (takenNames.has(candidate)) {
          candidate = `${base} ${counter}`;
          counter += 1;
        }
        renamed.push({ from: name, to: candidate });
        name = candidate;
      }

      takenNames.add(name);
      added.push({ name, value: incoming.value });

      // Passphrases are keyed by the key's name, so a rename has to carry the
      // passphrase to the new name or decryption silently stops working.
      const carried = bundle.pgp.passphrases?.[incoming.name];
      if (carried) passphrases[name] = carried;
    }

    plan.pgp = { added, duplicates, renamed, passphrases };
  }

  if (include.settings) {
    for (const [id, value] of Object.entries(bundle.settings || {})) {
      const def = getSettingDefinition(id);
      if (!def?.portable || DEDICATED_BUCKET_IDS.has(id)) continue;

      const from = current.settings[id] ?? null;
      const serialized = serializeLocalValue(
        def,
        id === TEMPLATES_KEY
          ? mergeTemplates(normalizeTemplates(from), normalizeTemplates(value))
          : value,
      );
      if (serialized === null || serialized === undefined) continue;

      if (from === serialized) continue;

      plan.settings.push({ id, label: def.label, from, to: serialized });
    }

    for (const extra of EXTRA_KEYS) {
      const value = bundle.extras?.[extra.id];
      if (value === undefined || value === null) continue;
      if ((current.extras[extra.id] ?? null) === value) continue;
      plan.extras.push({ id: extra.id, localKey: extra.localKey(current.account), to: value });
    }

    for (const entry of bundle.savedSearches || []) {
      if (!entry?.name) continue;
      if (current.savedSearchNames.has(entry.name)) plan.savedSearches.updated.push(entry);
      else plan.savedSearches.added.push(entry);
    }
  }

  return plan;
}

/**
 * What Accounts.add is given for an incoming sign-in, or null when it cannot
 * be used. Another provider's password stays on its `imap` settings: the
 * record gets no alias password, so nothing ever offers it to Forward Email.
 */
function accountCredentials(account: DeviceSyncAccount): Record<string, unknown> | null {
  if (account.kind !== 'imap') {
    if (!account.aliasAuth && !account.apiKey) return null;
    return { aliasAuth: account.aliasAuth, apiKey: account.apiKey };
  }
  const imap = cleanImapSettings(account.imap);
  // A token sign-in is never sent, and one that arrives cannot be used here.
  if (!imap || imap.auth === 'xoauth2' || !imap.password) return null;
  return { kind: 'imap', imap, ...portableServers(account) };
}

export type ApplyResult = {
  plan: ImportPlan;
  activatedAccount: string | null;
};

/**
 * Execute a plan. `activate` switches the stored credentials over to the
 * imported account; the caller still owns any UI navigation that follows.
 */
export async function applyPlan(
  plan: ImportPlan,
  bundle: DeviceSyncEntry,
  options: { account: string; activate?: boolean; staySignedIn?: boolean } = { account: '' },
): Promise<ApplyResult> {
  const account = options.account;
  let activatedAccount: string | null = null;

  // An account already signed in here keeps the sign-in it has. Only its
  // keys and settings are merged below.
  if (plan.account?.isNew && bundle.account) {
    const credentials = accountCredentials(bundle.account);
    if (!credentials) {
      throw new DeviceSyncError('BAD_FORMAT', i18n.t('ui.utils.deviceSync.incompleteSettings'));
    }
    const ok = Accounts.add(bundle.account.email, credentials, options.staySignedIn !== false);
    // Accounts.add refuses while the vault is locked rather than clobbering the
    // encrypted account list. Surfacing that is the difference between "unlock
    // and scan again" and a pairing that looked fine and did nothing.
    if (!ok) {
      throw new DeviceSyncError('BAD_KEY', i18n.t('ui.utils.deviceSync.unlockToSave'));
    }
    if (options.activate) {
      Accounts.setActive(bundle.account.email);
      activatedAccount = bundle.account.email;
    }
  }

  if (plan.pgp && (plan.pgp.added.length > 0 || Object.keys(plan.pgp.passphrases).length > 0)) {
    const current = readPgp(account);
    if (plan.pgp.added.length > 0) {
      Local.set(`pgp_keys_${account}`, JSON.stringify([...current.keys, ...plan.pgp.added]));
    }
    const passphrases = { ...current.passphrases, ...plan.pgp.passphrases };
    if (Object.keys(passphrases).length > 0) {
      Local.set(`pgp_passphrases_${account}`, JSON.stringify(passphrases));
    }
  }

  for (const change of plan.settings) {
    const localKey = resolveLocalKey(getSettingDefinition(change.id), account);
    if (localKey) Local.set(localKey, change.to);
  }

  for (const change of plan.extras) {
    Local.set(change.localKey, change.to);
  }

  const savedSearches = [...plan.savedSearches.added, ...plan.savedSearches.updated];
  if (savedSearches.length > 0) {
    try {
      await Promise.all(
        savedSearches.map((entry) =>
          db.meta.put({
            key: `${savedSearchPrefix(account)}${entry.name}`,
            value: entry.value,
            updatedAt: Date.now(),
          }),
        ),
      );
    } catch {
      // Same reasoning as the read side: saved searches are the least valuable
      // thing in the bundle and must not fail an import that carried keys.
    }
  }

  return { plan, activatedAccount };
}

/* ------------------------------------------------------- several accounts */

/** One account of a scanned code, with what importing it would do. */
export type AccountImport = {
  email: string;
  entry: DeviceSyncEntry;
  /** new: signs in here. existing: already signed in, keys and settings only. */
  status: 'new' | 'existing' | 'skipped';
  /** Why a skipped account is left out. */
  reason?: string;
  /** The mail server of an account on another provider. */
  server?: string;
  plan: ImportPlan;
};

export type AccountImportResult = { email: string; ok: boolean; added: boolean; error?: string };

const EMPTY_PLAN = (): ImportPlan => ({
  account: null,
  pgp: null,
  settings: [],
  extras: [],
  savedSearches: { added: [], updated: [] },
});

/**
 * Work out what importing every account of a bundle would do, before anything
 * is written. `fallbackAccount` is the account signed in here, for a version 1
 * code that carries keys and settings without naming whose they are.
 */
export async function planBundleImport(
  bundle: DeviceSyncBundle,
  options: { fallbackAccount?: string | null; imapSupported?: boolean } = {},
): Promise<AccountImport[]> {
  const out: AccountImport[] = [];
  const legacy = !Array.isArray(bundle.accounts);

  for (const entry of bundleEntries(bundle)) {
    const email =
      entry.account?.email || entry.email || (legacy ? options.fallbackAccount || '' : '');
    if (!email || out.some((item) => sameAccount(item.email, email))) continue;

    const skip = (reason: string) =>
      out.push({ email, entry, status: 'skipped', reason, plan: EMPTY_PLAN() });

    const current = await readCurrentState(email);
    const imap = entry.account?.kind === 'imap';
    const server = imap ? cleanImapSettings(entry.account?.imap)?.host : undefined;

    if (!current.knownAccount) {
      if (!entry.account) {
        skip(i18n.t('ui.utils.deviceSync.noSignIn'));
        continue;
      }
      if (!accountCredentials(entry.account)) {
        skip(i18n.t('ui.utils.deviceSync.incompleteSignIn'));
        continue;
      }
      if (imap && options.imapSupported === false) {
        skip(i18n.t('ui.utils.deviceSync.noOtherProviders'));
        continue;
      }
    }

    out.push({
      email,
      entry,
      status: current.knownAccount ? 'existing' : 'new',
      ...(server ? { server } : {}),
      plan: planImport(entry, current),
    });
  }

  return out;
}

/**
 * Import every planned account, one after the other. One that fails is
 * reported and the rest still go in. The first account added is made the
 * active one.
 */
export async function applyBundleImport(
  items: AccountImport[],
  options: { staySignedIn?: boolean } = {},
): Promise<{ results: AccountImportResult[]; activatedAccount: string | null }> {
  const results: AccountImportResult[] = [];
  let activatedAccount: string | null = null;

  for (const item of items) {
    if (item.status === 'skipped') {
      results.push({ email: item.email, ok: false, added: false, error: item.reason });
      continue;
    }
    const added = item.status === 'new';
    try {
      const applied = await applyPlan(item.plan, item.entry, {
        account: item.email,
        activate: added && !activatedAccount,
        staySignedIn: options.staySignedIn,
      });
      activatedAccount = activatedAccount || applied.activatedAccount;
      results.push({ email: item.email, ok: true, added });
    } catch (cause) {
      results.push({
        email: item.email,
        ok: false,
        added: false,
        error:
          cause instanceof DeviceSyncError
            ? cause.message
            : i18n.t('ui.utils.deviceSync.accountNotSaved'),
      });
    }
  }

  return { results, activatedAccount };
}
