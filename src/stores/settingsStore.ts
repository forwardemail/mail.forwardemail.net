import { writable, get, derived } from 'svelte/store';
import type { Writable, Readable } from 'svelte/store';
import { Remote } from '../utils/remote';
import { Local } from '../utils/storage';
import { i18n } from '../utils/i18n';
import { isDemoBlockedError } from '../utils/demo-mode';
import { db, handleDatabaseError } from '../utils/db';
import { validateLabelKeyword, validateLabelName } from '../utils/label-validation.ts';
import {
  SETTING_SCOPES,
  getSettingDefinition,
  normalizeLayoutMode,
  resolveLocalKey,
  resolveOverrideKey,
  getSyncedPreferences,
  MAX_SYNCED_PREFERENCE_LENGTH,
  parseLocalValue,
  serializeLocalValue,
  normalizeRemoteValue,
} from './settingsRegistry';
import type { MessageFormat, SettingDefinition } from './settingsRegistry';
import type { Label, PgpKey } from '../types';
import {
  readPgpKeys,
  readPgpPassphrases,
  writePgpKeys,
  writePgpPassphrases,
} from '../utils/pgp-local';
import { warn } from '../utils/logger.ts';
import { canonicalizeLabelKeyword } from '../utils/labels.js';
import { getAuthHeader, getAuthHeaderForAccount } from '../utils/auth';
import { capabilitiesFor } from '../backends/capabilities';
import {
  DEFAULT_REMOTE_SETTINGS,
  describeLabelError,
  labelsArrayToMap,
  canonicalizeLabels,
  extractSettingsFromAccount,
  buildAccountUpdatePayload,
  parseOverrideValue,
  buildRemoteSettingChange,
  mergePreferences,
} from './settings-helpers';
import type {
  RemoteSettings,
  SettingsChanges,
  AccountResponse,
  Preferences,
  PreferenceChanges,
} from './settings-helpers';
// Re-export the public setting types that moved into settings-helpers so
// existing importers keep working.
export type { RemoteSettings } from './settings-helpers';

// Surface a toast via the existing fe:mail-service-toast bridge wired
// in main.ts. Used by label sync paths so failures aren't silently
// swallowed (root cause of "labels disappear on rebuild" reports —
// optimistic update succeeds locally, server save fails, and the user
// has no signal that nothing was persisted).
function dispatchLabelToast(message: string, type: 'error' | 'warning' | 'success' = 'error') {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('fe:mail-service-toast', { detail: { message, type } }));
}

// Label errors in the app's language (see describeLabelError).
const labelErrorText = (actionKey: string, err: unknown) =>
  describeLabelError(i18n.t(`ui.messages.labelErrors.${actionKey}`), err, (key, params) =>
    i18n.t(key, params),
  );

export interface SyncSettings {
  pageSize: number;
  maxHeaders: number;
  scope: string;
  bodyLimit: number;
}

export interface LabelCreateInput {
  keyword?: string;
  name?: string;
  color?: string;
  hidden?: boolean;
  source?: string;
}

export interface LabelResult {
  success: boolean;
  blocked?: boolean;
  error?: string;
  status?: number;
  label?: Label;
}

interface SettingsContext {
  account?: string;
  remote?: RemoteSettings;
}

interface OverrideOptions {
  account?: string;
  value?: unknown;
}

const ACCOUNT_CACHE_TTL = 15000;

interface AccountCacheEntry {
  promise: Promise<unknown> | null;
  fetchAt: number;
  result: unknown;
}

const accountFetchCache = new Map<string, AccountCacheEntry>();

export async function fetchAccountData({
  force = false,
  account: requestedAccount,
}: { force?: boolean; account?: string } = {}): Promise<unknown> {
  // Bail early if no credentials are available (e.g. on the login page).
  // Settings.svelte is always mounted and its onMount calls fetchSettings()
  // which calls this function — without this guard it would make an API call
  // with no auth header and produce console errors.
  if (!getAuthHeader({ allowApiKey: true })) {
    throw new Error('No credentials available');
  }

  const account = requestedAccount || Local.get('email') || 'default';
  // A caller that names its account gets that account's answer even if the
  // user switches while the request is in flight.
  const authHeader = requestedAccount ? getAuthHeaderForAccount(requestedAccount) : '';
  if (requestedAccount && !authHeader) {
    throw new Error('No credentials available');
  }
  const now = Date.now();
  const entry = accountFetchCache.get(account);

  if (!force && entry?.result) {
    if (now - entry.fetchAt < ACCOUNT_CACHE_TTL) {
      return entry.result;
    }
  }
  if (entry?.promise) {
    return entry.promise;
  }

  const promise = Remote.request('Account', {}, authHeader ? { authHeader } : {});
  accountFetchCache.set(account, { promise, fetchAt: 0, result: entry?.result ?? null });
  try {
    const result = await promise;
    accountFetchCache.set(account, { promise: null, fetchAt: Date.now(), result });
    return result;
  } catch (err) {
    // On failure, clear the promise but preserve any previous cached result
    if (accountFetchCache.get(account)?.promise === promise) {
      accountFetchCache.set(account, {
        promise: null,
        fetchAt: entry?.fetchAt ?? 0,
        result: entry?.result ?? null,
      });
    }
    throw err;
  }
}

// Remote settings store (per-alias, synced with API)
export const remoteSettings: Writable<RemoteSettings> = writable(
  structuredClone(DEFAULT_REMOTE_SETTINGS),
);

// Settings loading state
export const settingsLoading: Writable<boolean> = writable(false);
export const settingsError: Writable<string | null> = writable(null);
export const settingsSynced: Writable<boolean> = writable(false);
const profileNameKey = (account?: string): string =>
  `profile_name_${(account || Local.get('email') || 'default').toLowerCase()}`;
const profileImageKey = (account?: string): string =>
  `profile_image_${(account || Local.get('email') || 'default').toLowerCase()}`;
export const profileName: Writable<string> = writable(Local.get(profileNameKey()) || '');
export const profileImage: Writable<string> = writable(Local.get(profileImageKey()) || '');

// Labels store (from settings.labels in /v1/account response)
export const settingsLabels: Writable<Label[]> = writable([]);

export const localSettingsVersion: Writable<number> = writable(0);
const bumpLocalSettingsVersion = (): void => {
  localSettingsVersion.update((n) => n + 1);
  schedulePreferencesSave();
};
const getRememberPassphraseLocal = (): boolean => Local.get('remember_passphrase_local') === 'true';

// Derived stores for convenience
export const theme: Readable<unknown> = derived(
  [remoteSettings, localSettingsVersion],
  ([$remote]) => getEffectiveSettingValue('theme', { remote: $remote }),
);
export const layoutMode: Readable<unknown> = derived(
  [remoteSettings, localSettingsVersion],
  ([$remote]) => getEffectiveSettingValue('layout_mode', { remote: $remote }),
);
export const archiveFolder: Readable<string | null> = derived(
  remoteSettings,
  ($s) => $s.mail?.archive_folder || null,
);
export const bodyIndexing: Readable<boolean> = derived(
  [remoteSettings, localSettingsVersion],
  ([$remote]) => Boolean(getEffectiveSettingValue('search_body_indexing', { remote: $remote })),
);
export const prefetchConfig: Readable<{ enabled: boolean; folders: string[]; mode: string }> =
  derived([remoteSettings, localSettingsVersion], ([$remote]) => ({
    enabled: Boolean(getEffectiveSettingValue('prefetch_enabled', { remote: $remote })),
    folders: (getEffectiveSettingValue('prefetch_folders', { remote: $remote }) as string[]) || [],
    mode: 'recent',
  }));
export const aliasDefaults: Readable<Record<string, unknown>> = derived(
  remoteSettings,
  ($s) => $s.aliases?.defaults || {},
);
export const rememberPassphrase: Readable<boolean> = derived(localSettingsVersion, () =>
  getRememberPassphraseLocal(),
);
export const attachmentReminder: Readable<boolean> = derived(
  [remoteSettings, localSettingsVersion],
  ([$remote]) => Boolean(getEffectiveSettingValue('attachment_reminder', { remote: $remote })),
);
export const hideCompletedTodos: Readable<boolean> = derived(
  [remoteSettings, localSettingsVersion],
  ([$remote]) => Boolean(getEffectiveSettingValue('hide_completed_todos', { remote: $remote })),
);
export const startWeekOnSunday: Readable<boolean> = derived(
  [remoteSettings, localSettingsVersion],
  ([$remote]) => Boolean(getEffectiveSettingValue('start_week_on_sunday', { remote: $remote })),
);

const getAccountKey = (account?: string): string => account || Local.get('email') || 'default';

const getLocalSettingValue = (def: SettingDefinition | null, account?: string): unknown => {
  if (!def) return undefined;
  const key = resolveLocalKey(def, account);
  if (!key) return def.defaultValue;
  const raw = Local.get(key);
  if (raw === null || raw === undefined) return def.defaultValue;
  return parseLocalValue(def, raw);
};

const setLocalSettingValue = (
  def: SettingDefinition | null,
  value: unknown,
  account?: string,
): boolean => {
  if (!def) return false;
  const key = resolveLocalKey(def, account);
  if (!key) return false;
  const serialized = serializeLocalValue(def, value);
  if (serialized === null || serialized === undefined) {
    Local.remove(key);
  } else {
    Local.set(key, serialized);
  }
  bumpLocalSettingsVersion();
  return true;
};

const getRemoteSettingValue = (def: SettingDefinition | null, remote?: RemoteSettings): unknown => {
  if (!def?.remotePath) return def?.defaultValue;
  const base = remote || get(remoteSettings);
  const raw = def.remotePath.reduce(
    (acc: unknown, key: string) =>
      acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined,
    base as unknown,
  );
  return normalizeRemoteValue(def, raw);
};

export const isSettingOverrideEnabled = (id: string, account?: string): boolean => {
  const def = getSettingDefinition(id);
  if (!def || def.scope !== SETTING_SCOPES.HYBRID) return false;
  const acct = getAccountKey(account);
  const key = resolveOverrideKey(def, acct);
  if (!key) return Boolean(def.defaultOverride);
  const stored = Local.get(key);
  return parseOverrideValue(stored, Boolean(def.defaultOverride));
};

export const setSettingOverrideEnabled = (
  id: string,
  enabled: boolean,
  { account, value }: OverrideOptions = {},
): boolean => {
  const def = getSettingDefinition(id);
  if (!def || def.scope !== SETTING_SCOPES.HYBRID) return false;
  const acct = getAccountKey(account);
  const key = resolveOverrideKey(def, acct);
  if (!key) return false;
  Local.set(key, enabled ? 'true' : 'false');
  if (enabled && value !== undefined) {
    setLocalSettingValue(def, value, acct);
    return true;
  }
  bumpLocalSettingsVersion();
  return true;
};

export const getEffectiveSettingValue = (
  id: string,
  { account, remote }: SettingsContext = {},
): unknown => {
  const def = getSettingDefinition(id);
  if (!def) return undefined;
  const acct = getAccountKey(account);
  if (def.scope === SETTING_SCOPES.DEVICE) {
    return getLocalSettingValue(def, acct);
  }
  if (def.scope === SETTING_SCOPES.ACCOUNT) {
    // remoteSettings holds the active account's values. For another account
    // (All inboxes) only what this device keeps for it is known.
    if (!remote && !isStillActive(acct)) return getLocalSettingValue(def, acct);
    const remoteValue = getRemoteSettingValue(def, remote);
    if (def.localFallbackOnDefault && def.localKey) {
      const localValue = getLocalSettingValue(def, acct);
      if (localValue !== def.defaultValue && remoteValue === def.defaultValue) {
        return localValue;
      }
    }
    return remoteValue;
  }
  if (def.scope === SETTING_SCOPES.HYBRID) {
    if (isSettingOverrideEnabled(id, acct)) {
      return getLocalSettingValue(def, acct);
    }
    return getRemoteSettingValue(def, remote);
  }
  return def.defaultValue;
};

/** The terminal client (src/cli), which shows messages as plain text by default. */
export const isTerminalClient = (): boolean =>
  (globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean }).__FORWARDEMAIL_TERMINAL__ === true;

/**
 * How messages are shown (Settings > Appearance > Message format). A choice
 * saved with the earlier "View emails as plain text" switch carries over. The
 * terminal shows plain text until another format is chosen there.
 */
export const getMessageFormat = (context: SettingsContext = {}): MessageFormat => {
  const def = getSettingDefinition('message_format');
  const key = def ? resolveLocalKey(def, getAccountKey(context.account)) : null;
  const saved = key ? Local.get(key) : null;
  if (saved === null || saved === undefined) {
    if (isTerminalClient()) return 'text';
    return getEffectiveSettingValue('view_plain_text', context) === true ? 'text' : 'html';
  }
  return getEffectiveSettingValue('message_format', context) as MessageFormat;
};

/**
 * What the reader shows for one message: the formatted HTML, or plain text.
 * `text` is the sender's own plain-text version; without it, plain text is
 * made from the HTML. textPart is the message's plain-text part ('' when it
 * has none).
 */
export const messageViewFor = (
  format: MessageFormat,
  textPart: string | undefined,
): { plainText: boolean; text?: string } => {
  const hasTextPart = typeof textPart === 'string' && textPart.trim() !== '';
  if (format === 'text')
    return hasTextPart ? { plainText: true, text: textPart } : { plainText: true };
  if (format === 'text-first' && hasTextPart) return { plainText: true, text: textPart };
  return { plainText: false };
};

export const setSettingValue = async (
  id: string,
  value: unknown,
  { account }: { account?: string } = {},
): Promise<boolean> => {
  const def = getSettingDefinition(id);
  if (!def) return false;
  const acct = getAccountKey(account);
  const nextValue = def.normalizeRemote ? def.normalizeRemote(value) : value;
  if (def.scope === SETTING_SCOPES.DEVICE) {
    return setLocalSettingValue(def, nextValue, acct);
  }
  if (def.scope === SETTING_SCOPES.ACCOUNT) {
    if (def.localKey) {
      setLocalSettingValue(def, nextValue, acct);
    }
    return updateSettings(buildRemoteSettingChange(def, nextValue) as SettingsChanges);
  }
  if (def.scope === SETTING_SCOPES.HYBRID) {
    if (isSettingOverrideEnabled(id, acct)) {
      return setLocalSettingValue(def, nextValue, acct);
    }
    return updateSettings(buildRemoteSettingChange(def, nextValue) as SettingsChanges);
  }
  return false;
};

export const effectiveTheme: Readable<unknown> = derived(
  [remoteSettings, localSettingsVersion],
  ([$remote]) => getEffectiveSettingValue('theme', { remote: $remote }),
);
export const effectiveTextSize: Readable<number> = derived(localSettingsVersion, () =>
  Number(getEffectiveSettingValue('text_size')),
);
export const effectiveLayoutMode: Readable<unknown> = derived(
  [remoteSettings, localSettingsVersion],
  ([$remote]) => getEffectiveSettingValue('layout_mode', { remote: $remote }),
);
export const effectiveComposePlainDefault: Readable<boolean> = derived(
  [remoteSettings, localSettingsVersion],
  ([$remote]) => Boolean(getEffectiveSettingValue('compose_plain_default', { remote: $remote })),
);
export const effectiveArchiveFolder: Readable<string> = derived(
  [remoteSettings, localSettingsVersion],
  ([$remote]) => (getEffectiveSettingValue('archive_folder', { remote: $remote }) as string) || '',
);

/**
 * Local-only settings helpers
 * These are device-specific and never synced to the server
 */
export const LocalSettings = {
  // PGP keys stored locally (account-scoped). Reads and writes go through
  // pgp-local.ts, which the QR pairing bundle also uses, so there is a single
  // parser for this storage shape.
  getPgpKeys(): PgpKey[] {
    return readPgpKeys();
  },

  setPgpKeys(keys: PgpKey[]): void {
    writePgpKeys(keys);
  },

  addPgpKey(key: PgpKey): void {
    const keys = this.getPgpKeys();
    keys.push(key);
    this.setPgpKeys(keys);
  },

  removePgpKey(keyName: string): void {
    const keys = this.getPgpKeys().filter((k) => k.name !== keyName);
    this.setPgpKeys(keys);
  },

  // PGP passphrases (device-local, account-scoped, keyed by key name)
  getPgpPassphrases(): Record<string, string> {
    return readPgpPassphrases();
  },

  setPgpPassphrase(keyId: string, passphrase: string): void {
    const passphrases = this.getPgpPassphrases();
    passphrases[keyId] = passphrase;
    writePgpPassphrases(passphrases);
  },

  removePgpPassphrase(keyId: string): void {
    const passphrases = this.getPgpPassphrases();
    delete passphrases[keyId];
    writePgpPassphrases(passphrases);
  },

  // Email signature (device-local, account-scoped). Stored as an HTML/plain
  // pair: `html` drives the rich-text editor, `text` is used in plain-text
  // mode and as the fallback for installs that predate HTML signatures.
  getSignature(account?: string): { enabled: boolean; text: string; html: string } {
    const currentAcct = account || Local.get('email') || 'default';
    const text = Local.get(`signature_${currentAcct}`) || '';
    const html = Local.get(`signature_html_${currentAcct}`) || '';
    const enabled = Local.get(`signature_enabled_${currentAcct}`) === 'true';
    return { enabled, text, html };
  },

  // `account` lets a deferred write land on the account the edit was made
  // under, even if the user switched accounts before it fired.
  setSignature(next: { enabled?: boolean; text?: string; html?: string }, account?: string): void {
    const currentAcct = account || Local.get('email') || 'default';
    if (next.text !== undefined) {
      Local.set(`signature_${currentAcct}`, next.text);
    }
    if (next.html !== undefined) {
      Local.set(`signature_html_${currentAcct}`, next.html);
    }
    if (next.enabled !== undefined) {
      Local.set(`signature_enabled_${currentAcct}`, next.enabled ? 'true' : 'false');
    }
    schedulePreferencesSave();
  },

  // Device-specific remember passphrase
  getRememberPassphraseLocal(): boolean {
    return getRememberPassphraseLocal();
  },

  setRememberPassphraseLocal(value: boolean): void {
    Local.set('remember_passphrase_local', value ? 'true' : 'false');
    bumpLocalSettingsVersion();
  },

  // Cache prefetch enabled (device-specific)
  getCachePrefetchEnabled(): boolean {
    return Local.get('cache_prefetch_enabled') !== 'false';
  },

  setCachePrefetchEnabled(value: boolean): void {
    Local.set('cache_prefetch_enabled', value ? 'true' : 'false');
  },

  // Sync settings (device-specific)
  getSyncSettings(): SyncSettings {
    return {
      pageSize: parseInt(Local.get('sync_page_size') || '15', 10),
      maxHeaders: parseInt(Local.get('sync_max_headers') || '300', 10),
      scope: Local.get('sync_scope') || 'core',
      bodyLimit: parseInt(Local.get('sync_body_limit') || '50', 10),
    };
  },

  setSyncSettings(settings: Partial<SyncSettings>): void {
    if (settings.pageSize !== undefined) Local.set('sync_page_size', String(settings.pageSize));
    if (settings.maxHeaders !== undefined)
      Local.set('sync_max_headers', String(settings.maxHeaders));
    if (settings.scope !== undefined) Local.set('sync_scope', settings.scope);
    if (settings.bodyLimit !== undefined) Local.set('sync_body_limit', String(settings.bodyLimit));
  },
};

/** The display name saved for one account, whichever account is active. */
export const getProfileNameFor = (account: string): string =>
  Local.get(profileNameKey(account)) || '';

export const loadProfileName = (account?: string): void => {
  profileName.set(Local.get(profileNameKey(account)) || '');
};

export const setProfileName = (value: string | null, account?: string): void => {
  const next = value == null ? '' : String(value);
  Local.set(profileNameKey(account), next);
  profileName.set(next);
  schedulePreferencesSave();
};

export const loadProfileImage = (account?: string): void => {
  profileImage.set(Local.get(profileImageKey(account)) || '');
};

export const setProfileImage = (value: string | null, account?: string): void => {
  const key = profileImageKey(account);
  const next = value || '';
  if (!next) {
    Local.remove(key);
    profileImage.set('');
    return;
  }
  Local.set(key, next);
  profileImage.set(next);
};

/**
 * Cache settings in IndexedDB for offline access
 */
async function cacheSettings(account: string, settings: RemoteSettings): Promise<void> {
  try {
    await db.settings.put({
      account,
      settings,
      updatedAt: Date.now(),
    });
  } catch (err) {
    warn('[settingsStore] Failed to cache settings:', err);
    // Attempt recovery if this is a database worker error
    const recovery = await handleDatabaseError(err);
    if (recovery.recovered) {
      // Retry the operation after recovery
      try {
        await db.settings.put({
          account,
          settings,
          updatedAt: Date.now(),
        });
      } catch (retryErr) {
        warn('[settingsStore] Retry after recovery failed:', retryErr);
      }
    }
  }
}

/**
 * Load cached settings from IndexedDB
 */
async function loadCachedSettings(account: string): Promise<RemoteSettings | null> {
  try {
    const cached = await db.settings.get(account);
    return cached?.settings || null;
  } catch (err) {
    warn('[settingsStore] Failed to load cached settings:', err);
    // Attempt recovery if this is a database worker error
    await handleDatabaseError(err);
    return null;
  }
}

/**
 * Cache labels in IndexedDB
 */
async function cacheLabels(account: string, labels: Label[]): Promise<void> {
  try {
    await db.settingsLabels.put({
      account,
      labels,
      updatedAt: Date.now(),
    });
  } catch (err) {
    warn('[settingsStore] Failed to cache labels:', err);
    // Attempt recovery if this is a database worker error
    const recovery = await handleDatabaseError(err);
    if (recovery.recovered) {
      // Retry the operation after recovery
      try {
        await db.settingsLabels.put({
          account,
          labels,
          updatedAt: Date.now(),
        });
      } catch (retryErr) {
        warn('[settingsStore] Retry after recovery failed:', retryErr);
      }
    }
  }
}

/**
 * Load cached labels from IndexedDB
 */
async function loadCachedLabels(account: string): Promise<Label[]> {
  try {
    const cached = await db.settingsLabels.get(account);
    return canonicalizeLabels(cached?.labels || []);
  } catch (err) {
    warn('[settingsStore] Failed to load cached labels:', err);
    // Attempt recovery if this is a database worker error
    await handleDatabaseError(err);
    return [];
  }
}

const activeSettingsAccount = (): string => Local.get('email') || 'default';

const isStillActive = (account: string): boolean =>
  activeSettingsAccount().toLowerCase() === account.toLowerCase();

const mergeWithDefaults = (response: RemoteSettings): RemoteSettings => ({
  mail: { ...DEFAULT_REMOTE_SETTINGS.mail, ...response.mail },
  labels: response.labels || DEFAULT_REMOTE_SETTINGS.labels,
  aliases: { ...DEFAULT_REMOTE_SETTINGS.aliases, ...response.aliases },
  ...(response.preferences ? { preferences: response.preferences } : {}),
});

/* ------------------------------------------- settings kept in the account */

// The settings of this device (theme, signature, how mail is read and
// written: see getSyncedPreferences) are also kept in the account, so that
// every device signed in to it has them. Settings > Sync turns that off for
// one device, which then keeps its own.
//
// `preferences` of the cached settings of an account is what the account
// held when this device last compared with it. mergePreferences tells from
// it which side changed.

/** Whether the settings were last saved to the account: false while a save is owed. */
export const preferencesSaved: Writable<boolean> = writable(true);

export const isSettingsSyncOn = (): boolean => getEffectiveSettingValue('settings_sync') === true;

const preferenceStates = (account: string) =>
  getSyncedPreferences(account).flatMap(({ id, localKey, clean }) => {
    const raw = Local.get(localKey);
    // Too long for the account to keep: this one stays on the device
    if (typeof raw === 'string' && raw.length > MAX_SYNCED_PREFERENCE_LENGTH) return [];
    return [{ id, localKey, clean, local: clean(raw) }];
  });

const withPreferenceChanges = (base: Preferences, changes: PreferenceChanges): Preferences => {
  const next = { ...base };
  for (const [id, value] of Object.entries(changes)) {
    if (value === null) delete next[id];
    else next[id] = value;
  }
  return next;
};

async function savePreferences(
  account: string,
  changes: PreferenceChanges,
  base: Preferences,
): Promise<Preferences> {
  if (!Object.keys(changes).length) return base;
  const authHeader = account === 'default' ? '' : getAuthHeaderForAccount(account);
  try {
    const response = await Remote.request(
      'AccountUpdate',
      buildAccountUpdatePayload({ preferences: changes }),
      authHeader ? { method: 'PUT', authHeader } : { method: 'PUT' },
    );
    // Only what the answer shows the account now holds counts as saved. A
    // server that keeps no preferences (an older one) answers without them:
    // taken as saved, its next answer would read as "removed elsewhere" and
    // clear the settings of this device.
    const held = extractSettingsFromAccount(response as AccountResponse).preferences;
    if (!held) return base;
    const kept: PreferenceChanges = {};
    for (const [id, value] of Object.entries(changes)) {
      if ((held[id] ?? null) === value) kept[id] = value;
    }
    preferencesSaved.set(Object.keys(kept).length === Object.keys(changes).length);
    return Object.keys(kept).length ? withPreferenceChanges(base, kept) : base;
  } catch (err) {
    // Kept on this device, and owed to the account: the next comparison
    // finds the same difference and saves it then.
    if (!isDemoBlockedError(err)) {
      warn('[settingsStore] Failed to save preferences:', err);
      preferencesSaved.set(false);
    }
    return base;
  }
}

/**
 * Compare this device with what the account now holds (`remote`): take what
 * changed there, save what changed here. Returns what the account holds
 * afterwards, to compare with the next time.
 */
async function reconcilePreferences(
  account: string,
  remote: Preferences | undefined,
  base: Preferences | undefined,
): Promise<Preferences | undefined> {
  // (a server that keeps none says nothing about them: nothing to compare)
  if (!remote || !isSettingsSyncOn()) return base;
  const states = preferenceStates(account);
  const { apply, push } = mergePreferences(states, remote, base);
  const applied = Object.entries(apply);
  if (applied.length) {
    for (const [id, value] of applied) {
      const { localKey } = states.find((state) => state.id === id)!;
      if (value === null) Local.remove(localKey);
      else Local.set(localKey, value);
    }
    if ('language' in apply) void i18n.init();
    if ('profile_name' in apply && isStillActive(account)) loadProfileName(account);
    localSettingsVersion.update((n) => n + 1);
    // (a device that had no settings of its own just has them now)
    if (states.some((state) => state.local !== null)) {
      dispatchLabelToast(i18n.t('ui.settings.sync.applied'), 'success');
    }
  }
  return savePreferences(account, push, remote);
}

// A change of a setting on this device is saved to the account a moment
// later, with any others made meanwhile.
let preferencesSaveTimer: ReturnType<typeof setTimeout> | null = null;
let preferencesSaving: Promise<void> = Promise.resolve();
const PREFERENCES_SAVE_DELAY = 800;

function schedulePreferencesSave(): void {
  if (preferencesSaveTimer) clearTimeout(preferencesSaveTimer);
  preferencesSaveTimer = setTimeout(() => {
    preferencesSaveTimer = null;
    const account = activeSettingsAccount();
    preferencesSaving = preferencesSaving.then(() => saveChangedPreferences(account));
  }, PREFERENCES_SAVE_DELAY);
}

async function saveChangedPreferences(account: string): Promise<void> {
  try {
    if (!isSettingsSyncOn() || !capabilitiesFor(account).settingsSync) return;
    const cached = await loadCachedSettings(account);
    // Not compared with the account yet: the first read of its settings does
    // that, and what the account holds comes first then.
    const base = cached?.preferences;
    if (!cached || !base) return;
    const { push } = mergePreferences(preferenceStates(account), base, base);
    const next = await savePreferences(account, push, base);
    if (next === base) return;
    await cacheSettings(account, { ...cached, preferences: next });
    if (isStillActive(account)) {
      remoteSettings.update((current) => ({ ...current, preferences: next }));
    }
  } catch (err) {
    warn('[settingsStore] Failed to save preferences:', err);
  }
}

/**
 * Apply API response to settings store
 * Merges response with defaults to ensure all fields exist
 */
export function applySettings(response: RemoteSettings): RemoteSettings {
  const merged = mergeWithDefaults(response);
  remoteSettings.set(merged);
  return merged;
}

/**
 * Fetch settings from the API via /v1/account endpoint
 * Settings are embedded in the account response under the 'settings' property
 */
// Saves begun and still in flight. A read that started before a save, or
// that ends while one is pending, holds the old values: shown, it put the
// previous theme back until the next reload.
let settingsWriteCount = 0;
let pendingSettingsWrites = 0;
const savedSince = (start: number) => pendingSettingsWrites > 0 || settingsWriteCount !== start;

export async function fetchSettings(): Promise<RemoteSettings> {
  // Everything below is for the account that was active when the call began.
  // The user can switch while the cache read or the request is pending, and
  // the result must then be cached for this account without being shown on
  // the other one.
  const account = activeSettingsAccount();
  const writesAtStart = settingsWriteCount;

  settingsLoading.set(true);
  settingsError.set(null);

  try {
    // Load cached settings first for immediate UI hydration
    const cached = await loadCachedSettings(account);
    if (cached && isStillActive(account) && !savedSince(writesAtStart)) {
      applySettings(cached);
    }

    // Load cached labels
    const cachedLabels = await loadCachedLabels(account);
    if (cachedLabels.length && isStillActive(account)) {
      settingsLabels.set(cachedLabels);
    }

    // An account on a custom IMAP server has nowhere to keep settings but
    // this device, so the cached copy is the whole truth. With none yet, the
    // defaults replace whatever the previous account left in the stores.
    if (!capabilitiesFor(account).settingsSync) {
      if (isStillActive(account) && !savedSince(writesAtStart)) {
        if (!cached) applySettings({} as RemoteSettings);
        if (!cachedLabels.length) settingsLabels.set([]);
        settingsSynced.set(true);
      }
      return get(remoteSettings);
    }

    // Fetch account data which includes settings
    const response = await fetchAccountData(account === 'default' ? {} : { account });

    const settingsData = extractSettingsFromAccount(response as AccountResponse);
    const merged = mergeWithDefaults(settingsData);
    // A save made meanwhile is newer than this answer: keep it, and its
    // cache, rather than the answer.
    if (savedSince(writesAtStart)) {
      if (isStillActive(account)) settingsSynced.set(true);
      return get(remoteSettings);
    }
    const preferences = await reconcilePreferences(
      account,
      settingsData.preferences,
      cached?.preferences,
    );
    if (preferences) merged.preferences = preferences;
    else delete merged.preferences;
    await cacheSettings(account, merged);
    if (Array.isArray(merged.labels)) {
      await cacheLabels(account, merged.labels);
    }

    if (!isStillActive(account)) {
      return get(remoteSettings);
    }

    applySettings(merged);
    // Also show labels from settings (converted to array)
    if (Array.isArray(merged.labels)) {
      settingsLabels.set(merged.labels);
    }

    settingsSynced.set(true);

    return get(remoteSettings);
  } catch (err: unknown) {
    // Suppress warning for expected no-credentials case (login page)
    const errMsg = err instanceof Error ? err.message : '';
    if (!errMsg.includes('No credentials available')) {
      warn('[settingsStore] Failed to fetch settings:', err);
    }
    const message =
      err instanceof Error ? err.message : i18n.t('ui.messages.settingsStore.failedToFetch');
    settingsError.set(message);

    // Use cached settings if API fails
    const cached = await loadCachedSettings(account);
    if (cached && isStillActive(account) && !savedSince(writesAtStart)) {
      applySettings(cached);
    }

    return get(remoteSettings);
  } finally {
    settingsLoading.set(false);
  }
}

/**
 * Update settings on the server via PUT /v1/account
 * Settings can be sent directly at the top level of the request body
 */
export async function updateSettings(changes: SettingsChanges): Promise<boolean> {
  const account = activeSettingsAccount();
  const authHeader = account === 'default' ? '' : getAuthHeaderForAccount(account);
  const previousSettings = structuredClone(get(remoteSettings));
  const previousLabels = get(settingsLabels);
  settingsWriteCount += 1;
  pendingSettingsWrites += 1;

  // Optimistic update - apply changes to local store
  remoteSettings.update((current) => {
    const updated = structuredClone(current);
    for (const [section, values] of Object.entries(changes)) {
      if (typeof values === 'object' && values !== null && !Array.isArray(values)) {
        (updated as Record<string, unknown>)[section] = {
          ...((updated as Record<string, unknown>)[section] as object),
          ...values,
        };
      } else {
        (updated as Record<string, unknown>)[section] = values;
      }
    }
    return updated;
  });

  if (changes.labels) {
    settingsLabels.set(changes.labels);
  }

  // Snapshot this account's updated values now. By the time the server answers
  // the stores may hold another account's settings.
  const updatedSettings = structuredClone(get(remoteSettings));
  const updatedLabels = get(settingsLabels);

  try {
    // Saved on this device only for an account whose server keeps no settings.
    if (capabilitiesFor(account).settingsSync) {
      // Convert to API payload (nested settings + label_settings map)
      const payload = buildAccountUpdatePayload(changes);
      await Remote.request(
        'AccountUpdate',
        payload,
        authHeader ? { method: 'PUT', authHeader } : { method: 'PUT' },
      );
    }
    await cacheSettings(account, updatedSettings);
    if (changes.labels) {
      await cacheLabels(account, updatedLabels);
    }
    return true;
  } catch (err: unknown) {
    warn('[settingsStore] Failed to update settings:', err);
    // Revert on error, unless the stores now belong to another account
    if (!isStillActive(account)) return false;
    remoteSettings.set(previousSettings);
    if (changes.labels) {
      settingsLabels.set(previousLabels);
    }
    const message =
      err instanceof Error ? err.message : i18n.t('ui.messages.settingsStore.failedToUpdate');
    settingsError.set(message);
    return false;
  } finally {
    pendingSettingsWrites -= 1;
  }
}

/**
 * Update a specific setting value
 */
export async function updateSetting(
  section: string,
  key: string,
  value: unknown,
): Promise<boolean> {
  return updateSettings({
    [section]: {
      [key]: value,
    },
  });
}

/**
 * Convenience methods for common settings
 */
export const settingsActions = {
  async setTheme(theme: string): Promise<boolean> {
    return setSettingValue('theme', theme);
  },

  async setLayoutMode(mode: string): Promise<boolean> {
    const normalized = normalizeLayoutMode(mode);
    return setSettingValue('layout_mode', normalized);
  },

  async setArchiveFolder(folder: string): Promise<boolean> {
    return setSettingValue('archive_folder', folder);
  },

  async setBodyIndexing(enabled: boolean): Promise<boolean> {
    return setSettingValue('search_body_indexing', enabled);
  },

  async setPrefetch(config: { enabled?: boolean; folders?: string[] } = {}): Promise<boolean> {
    const results: boolean[] = [];
    if (config.enabled !== undefined) {
      results.push(await setSettingValue('prefetch_enabled', config.enabled));
    }
    if (config.folders !== undefined) {
      results.push(await setSettingValue('prefetch_folders', config.folders));
    }
    return results.every(Boolean);
  },

  async setAliasDefaults(defaults: Record<string, unknown>): Promise<boolean> {
    return updateSettings({
      aliases: { defaults },
    });
  },

  async setRememberPassphrase(enabled: boolean): Promise<boolean> {
    LocalSettings.setRememberPassphraseLocal(Boolean(enabled));
    return true;
  },

  async setAttachmentReminder(enabled: boolean): Promise<boolean> {
    return setSettingValue('attachment_reminder', enabled);
  },
};

/**
 * Fetch labels from /v1/account (labels are part of settings)
 */
export async function fetchLabels(includeHidden = false, { force = false } = {}): Promise<Label[]> {
  const { labels } = await fetchLabelsWithSource(includeHidden, { force });
  return labels;
}

/**
 * Same fetch as fetchLabels, but also reports whether the list came from the
 * server or from cache.
 *
 * Callers that reconcile against the registry need that distinction: a cached
 * list says nothing about labels the server no longer has, so treating it as
 * authoritative would delete labels during an outage or on an api_key session
 * (whose account response carries no `settings` at all).
 */
export async function fetchLabelsWithSource(
  includeHidden = false,
  { force = false } = {},
): Promise<{ labels: Label[]; authoritative: boolean }> {
  // Like fetchSettings: the list belongs to the account active now, even if
  // the user switches before the answer.
  const account = activeSettingsAccount();
  let labels: Label[] = [];
  const show = (list: Label[]) => {
    labels = list;
    if (isStillActive(account)) settingsLabels.set(list);
  };
  const shown = () => (isStillActive(account) ? get(settingsLabels) : labels);

  try {
    // Load cached labels first
    const cached = await loadCachedLabels(account);
    if (cached.length) show(cached);

    // A custom IMAP server keeps no label list, so the one on this device is
    // the list, empty or not.
    if (!capabilitiesFor(account).settingsSync) {
      show(includeHidden ? cached : cached.filter((l) => !l.hidden));
      return { labels, authoritative: true };
    }

    // Fetch account data which includes settings.labels
    const response = await fetchAccountData(account === 'default' ? { force } : { force, account });
    const responseObj = (response || {}) as AccountResponse;

    // Discriminator for the auth path: alias-auth returns a serialized
    // alias with `settings: { ... }`; user-auth (api_key) returns a User
    // document that has no `settings` field. Without this guard, the
    // user-auth response yields `labels = []`, which then both clears
    // the in-memory store *and* overwrites the IndexedDB cache with
    // empty — silently destroying labels that *were* persisted via a
    // prior alias-auth session. This is the root cause of the
    // "labels disappear after switching accounts" report.
    const isAliasShape = responseObj.settings && typeof responseObj.settings === 'object';
    if (!isAliasShape) {
      warn(
        '[settingsStore] Account response missing `settings` (likely api_key auth) — keeping cached labels intact.',
      );
      return { labels: shown(), authoritative: false };
    }

    const settingsData = extractSettingsFromAccount(responseObj);
    const labelArray = Array.isArray(settingsData.labels) ? settingsData.labels : [];
    // Filter hidden labels client-side if requested
    show(includeHidden ? labelArray : labelArray.filter((l) => !l.hidden));
    await cacheLabels(account, labelArray); // Cache all labels

    return { labels, authoritative: true };
  } catch (err) {
    // Suppress warning for expected no-credentials case (login page)
    const errMsg = err instanceof Error ? err.message : '';
    if (!errMsg.includes('No credentials available')) {
      warn('[settingsStore] Failed to fetch labels:', err);
    }
    // Keep using cached labels
    return { labels: shown(), authoritative: false };
  }
}

/**
 * Create a new label via PUT /v1/account
 */
export async function createLabel(label: LabelCreateInput): Promise<LabelResult> {
  const account = Local.get('email') || 'default';
  const name = (label?.name || '').trim();
  // The keyword is the IMAP flag stored on messages. The server and
  // Thunderbird both lowercase it, so only the display name keeps its casing.
  const keyword = canonicalizeLabelKeyword(label?.keyword || name);
  const keywordCheck = validateLabelKeyword(keyword);
  if (!keywordCheck.ok) {
    return { success: false, error: keywordCheck.error, status: 400 };
  }
  const nameCheck = validateLabelName(name || keyword);
  if (!nameCheck.ok) {
    return { success: false, error: nameCheck.error, status: 400 };
  }

  // Snapshot pre-mutation state so we can revert deterministically on
  // failure (don't depend on fetchLabels for revert — it may itself fail
  // and leave the optimistic value visible).
  let previousLabels = get(settingsLabels) || [];

  try {
    previousLabels = await readLabelList(account);
    // Check if label with same keyword already exists
    if (previousLabels.some((l) => canonicalizeLabelKeyword(l.keyword) === keyword)) {
      return {
        success: false,
        error: 'A label with this keyword already exists',
        status: 409,
      };
    }

    const newLabel = {
      keyword: keywordCheck.value,
      name: name || nameCheck.value!,
      color: label.color,
      hidden: label.hidden || false,
      source: label.source || 'custom',
    } as unknown as Label;

    const updatedLabels = [...previousLabels, newLabel];

    // Optimistic update
    showLabels(account, updatedLabels);

    await saveLabelList(account, updatedLabels, i18n.t('ui.messages.demo.actions.LabelsCreate'));

    // Keep remoteSettings.labels in sync for consumers that rely on it
    if (isStillActive(account)) {
      remoteSettings.update((current) => ({ ...current, labels: updatedLabels }));
    }

    // Update cache
    await cacheLabels(account, updatedLabels);

    return { success: true, label: newLabel };
  } catch (err: unknown) {
    warn('[settingsStore] Failed to create label:', err);
    // Revert optimistic update to pre-mutation state.
    showLabels(account, previousLabels);
    if (isDemoBlockedError(err)) return { success: false, blocked: true };
    const status = (err as { status?: number })?.status;
    dispatchLabelToast(labelErrorText('actionCreate', err));
    const error =
      err instanceof Error ? err.message : i18n.t('ui.messages.mailboxActions.failedToCreateLabel');
    return {
      success: false,
      error,
      status,
    };
  }
}

/**
 * Send the whole label list to the server. An account whose server keeps no
 * settings (a custom IMAP server) has its label names and colours on this
 * device only, where the caller caches them next.
 */
async function saveLabelList(account: string, labels: Label[], demoAction: string): Promise<void> {
  if (!capabilitiesFor(account).settingsSync) return;
  await Remote.request(
    'AccountUpdate',
    { settings: { label_settings: labelsArrayToMap(labels) } },
    { ...authFor(account), method: 'PUT', demoAction },
  );
}

/**
 * The account's label list as the server has it now, hidden labels included.
 * Every change sends the whole list back, so one built from an old or partial
 * copy would delete the labels missing from it. Rejects when the server cannot
 * be asked: then nothing is changed.
 */
async function readLabelList(account: string): Promise<Label[]> {
  const known = get(settingsLabels) || [];
  if (!capabilitiesFor(account).settingsSync) return known;
  const response = (await Remote.request('Account', {}, authFor(account))) as AccountResponse;
  // (an api_key session's answer carries no settings, see fetchLabelsWithSource)
  if (!response?.settings || typeof response.settings !== 'object') return known;
  return extractSettingsFromAccount(response).labels || [];
}

/** Binds a request to one account, so it keeps it across a switch. */
const authFor = (account: string): { authHeader?: string } => {
  const authHeader = getAuthHeaderForAccount(account);
  return authHeader ? { authHeader } : {};
};

const showLabels = (account: string, labels: Label[]): void => {
  if (isStillActive(account)) settingsLabels.set(labels);
};

/**
 * Update an existing label via PUT /v1/account
 */
export async function updateLabel(keyword: string, updates: Partial<Label>): Promise<LabelResult> {
  const account = Local.get('email') || 'default';
  let previousLabels = get(settingsLabels) || [];

  try {
    previousLabels = await readLabelList(account);
    const target = canonicalizeLabelKeyword(keyword);
    const labelIndex = previousLabels.findIndex(
      (l) => canonicalizeLabelKeyword(l.keyword) === target,
    );

    if (labelIndex === -1) {
      return {
        success: false,
        error: i18n.t('ui.messages.settingsStore.labelNotFound'),
        status: 404,
      };
    }

    // Prevent renaming to a name that already exists on a different label
    if (updates.name) {
      const trimmedName = updates.name.trim();
      const duplicate = previousLabels.some(
        (l, i) => i !== labelIndex && l.name?.trim() === trimmedName,
      );
      if (duplicate) {
        return {
          success: false,
          error: 'A label with this name already exists',
          status: 409,
        };
      }
    }

    // Create updated labels array
    const updatedLabels = previousLabels.map((l, i) =>
      i === labelIndex ? { ...l, ...updates } : l,
    );

    // Optimistic update
    showLabels(account, updatedLabels);

    await saveLabelList(account, updatedLabels, i18n.t('ui.messages.demo.actions.LabelsUpdate'));

    if (isStillActive(account)) {
      remoteSettings.update((current) => ({ ...current, labels: updatedLabels }));
    }

    // Update cache
    await cacheLabels(account, updatedLabels);

    return { success: true };
  } catch (err: unknown) {
    warn('[settingsStore] Failed to update label:', err);
    // Revert optimistic update.
    showLabels(account, previousLabels);
    if (isDemoBlockedError(err)) return { success: false, blocked: true };
    const status = (err as { status?: number })?.status;
    dispatchLabelToast(labelErrorText('actionUpdate', err));
    const error =
      err instanceof Error ? err.message : i18n.t('ui.messages.mailboxActions.failedToUpdateLabel');
    return {
      success: false,
      error,
      status,
    };
  }
}

/**
 * Delete a label via PUT /v1/account
 */
export async function deleteLabel(keyword: string): Promise<LabelResult> {
  const account = Local.get('email') || 'default';
  let previousLabels = get(settingsLabels) || [];

  try {
    previousLabels = await readLabelList(account);
    // Remove label from array
    const target = canonicalizeLabelKeyword(keyword);
    const updatedLabels = previousLabels.filter(
      (l) => canonicalizeLabelKeyword(l.keyword) !== target,
    );

    if (updatedLabels.length === previousLabels.length) {
      return {
        success: false,
        error: i18n.t('ui.messages.settingsStore.labelNotFound'),
        status: 404,
      };
    }

    // Optimistic update
    showLabels(account, updatedLabels);

    await saveLabelList(account, updatedLabels, i18n.t('ui.utils.demoMode.deleteLabel'));

    if (isStillActive(account)) {
      remoteSettings.update((current) => ({ ...current, labels: updatedLabels }));
    }

    // Update cache
    await cacheLabels(account, updatedLabels);

    return { success: true };
  } catch (err: unknown) {
    warn('[settingsStore] Failed to delete label:', err);
    // Revert optimistic update
    showLabels(account, previousLabels);
    if (isDemoBlockedError(err)) return { success: false, blocked: true };
    const status = (err as { status?: number })?.status;
    dispatchLabelToast(labelErrorText('actionDelete', err));
    const error =
      err instanceof Error ? err.message : i18n.t('ui.messages.mailboxActions.failedToDeleteLabel');
    return {
      success: false,
      error,
      status,
    };
  }
}

/**
 * Sync all settings for the current account
 * Call this on login and account switch
 * Note: fetchSettings now also loads labels from the account response
 */
export async function syncSettings(): Promise<boolean> {
  settingsSynced.set(false);

  try {
    // fetchSettings now handles both settings and labels from /v1/account
    await fetchSettings();
    settingsSynced.set(true);
    return true;
  } catch (err) {
    warn('[settingsStore] Failed to sync settings:', err);
    return false;
  }
}

/**
 * Clear settings for account switch
 */
export function clearSettings(): void {
  remoteSettings.set(structuredClone(DEFAULT_REMOTE_SETTINGS));
  settingsLabels.set([]);
  settingsSynced.set(false);
  settingsError.set(null);
  // Note: accountFetchCache is intentionally preserved across clearSettings()
  // so switching back to a recently-viewed account can reuse cached data.
}

// Export all actions as a single object
export const settingsStore = {
  // Stores
  remoteSettings,
  settingsLabels,
  settingsLoading,
  settingsError,
  settingsSynced,
  localSettingsVersion,

  // Derived stores
  theme,
  layoutMode,
  archiveFolder,
  bodyIndexing,
  prefetchConfig,
  aliasDefaults,
  rememberPassphrase,
  attachmentReminder,
  effectiveTheme,
  effectiveLayoutMode,
  effectiveComposePlainDefault,
  effectiveArchiveFolder,

  // Actions
  actions: {
    fetchSettings,
    updateSettings,
    updateSetting,
    setSettingValue,
    setSettingOverrideEnabled,
    getEffectiveSettingValue,
    fetchLabels,
    createLabel,
    updateLabel,
    deleteLabel,
    syncSettings,
    clearSettings,
    ...settingsActions,
  },

  // Local settings
  local: LocalSettings,
};

export { SETTING_SCOPES, getSettingDefinition };
