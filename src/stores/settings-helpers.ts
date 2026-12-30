// Pure helpers extracted from settingsStore.ts so they can be unit-tested
// without loading the store's I/O graph (Remote, db, Local, svelte stores).
// These cover the settings <-> /v1/account payload mapping, label map/array
// transforms, and small value parsers. Keep them side-effect-free — anything
// touching Remote/db/Local/stores belongs back in settingsStore.ts.

import type { Label } from '../types';
import { canonicalizeLabelKeyword } from '../utils/labels.js';
import type { SettingDefinition } from './settingsRegistry';

export interface RemoteSettings {
  mail: {
    archive_folder: string | null;
    sent_folder: string | null;
    drafts_folder: string | null;
    trash_folder: string | null;
    junk_folder: string | null;
  };
  labels: Label[];
  aliases: {
    defaults: Record<string, unknown>;
  };
  /**
   * The settings of the mail apps the account keeps for every device (see
   * getSyncedPreferences), each as the string this device stores for it.
   */
  preferences?: Preferences;
  [key: string]: unknown;
}

export type Preferences = Record<string, string>;
/** Preferences to save: a string to keep, null to remove. */
export type PreferenceChanges = Record<string, string | null>;

export interface LabelSettingValue {
  name?: string;
  color?: string;
  hidden?: boolean;
  source?: string;
}

export interface AccountResponse {
  settings?: {
    mail?: {
      archive_folder?: string | null;
      sent_folder?: string | null;
      drafts_folder?: string | null;
      trash_folder?: string | null;
      junk_folder?: string | null;
    };
    aliases?: {
      defaults?: Record<string, unknown>;
    };
    labels?: Label[];
    label_settings?: Record<string, LabelSettingValue>;
    preferences?: Record<string, unknown>;
  };
  label_settings?: Record<string, LabelSettingValue>;
  mail_archive_folder?: string | null;
  mail_sent_folder?: string | null;
  mail_drafts_folder?: string | null;
  mail_trash_folder?: string | null;
  mail_junk_folder?: string | null;
}

export interface SettingsChanges {
  mail?: {
    archive_folder?: string | null;
    sent_folder?: string | null;
    drafts_folder?: string | null;
    trash_folder?: string | null;
    junk_folder?: string | null;
  };
  labels?: Label[];
  aliases?: {
    defaults?: Record<string, unknown>;
  };
  preferences?: PreferenceChanges;
  [key: string]: unknown;
}

// Default remote settings (API-backed, account-scoped)
export const DEFAULT_REMOTE_SETTINGS: RemoteSettings = {
  mail: {
    archive_folder: null,
    sent_folder: null,
    drafts_folder: null,
    trash_folder: null,
    junk_folder: null,
  },
  labels: [],
  aliases: {
    defaults: {},
  },
};

/**
 * Map an API/HTTP error from a label mutation into a user-facing message,
 * disambiguating auth (401), validation (400), and server (5xx) failures.
 */
export function describeLabelError(
  action: string,
  err: unknown,
  // The app's i18n.t (keys under ui.messages.labelErrors); English without it,
  // which keeps this module free of the store graph.
  translate?: (key: string, params?: Record<string, unknown>) => string,
): string {
  const text = (key: string, english: string, params: Record<string, unknown> = {}) =>
    translate ? translate(`ui.messages.labelErrors.${key}`, params) : english;
  const status =
    (err as { status?: number; statusCode?: number })?.status ??
    (err as { status?: number; statusCode?: number })?.statusCode;
  const baseMsg = err instanceof Error ? err.message : text('unknownError', 'Unknown error');
  if (status === 401 || /authorization required/i.test(baseMsg)) {
    return text(
      'signIn',
      `Couldn't ${action}: sign in with your alias password to sync labels across devices.`,
      { action },
    );
  }
  const withReason = () =>
    text('withReason', `Couldn't ${action}: ${baseMsg}`, { action, reason: baseMsg });
  if (status === 400) return withReason();
  if (status && status >= 500) {
    return text('serverError', `Couldn't ${action}: server error (${status}). Try again.`, {
      action,
      status,
    });
  }
  return withReason();
}

/**
 * Collapse labels whose keywords differ only by case into one lowercase entry.
 *
 * The keyword is the IMAP flag that goes on messages, and the server and
 * Thunderbird both lowercase it. Older clients saved definitions like `Work`
 * next to messages flagged `work`, so a merge keeps whichever display name
 * carries the user's casing and the first color it finds.
 */
export function canonicalizeLabels(labels: Label[] = []): Array<Label & { keyword: string }> {
  const byKeyword = new Map<string, Label & { keyword: string }>();
  for (const label of labels || []) {
    const keyword = canonicalizeLabelKeyword(label?.keyword);
    if (!keyword) continue;
    const name = label.name || label.keyword || keyword;
    const existing = byKeyword.get(keyword);
    if (!existing) {
      byKeyword.set(keyword, { ...label, keyword, name });
      continue;
    }
    byKeyword.set(keyword, {
      ...existing,
      name: existing.name === keyword && name !== keyword ? name : existing.name,
      color: existing.color || label.color,
    });
  }
  return [...byKeyword.values()];
}

/**
 * Convert API label_settings map into an array of labels with keyword
 */
export function mapLabelSettingsToArray(
  labelSettings: Record<string, LabelSettingValue> = {},
): Label[] {
  if (!labelSettings || typeof labelSettings !== 'object') return [];
  return canonicalizeLabels(
    Object.entries(labelSettings).map(([keyword, value = {}]) => ({
      keyword,
      name: value.name || keyword,
      color: value.color,
      hidden: Boolean(value.hidden),
      source: value.source || 'custom',
    })) as unknown as Label[],
  );
}

/**
 * Convert label array into API label_settings map. Keys are always lowercase,
 * so the next save also rewrites any mixed-case keys an older client stored.
 */
export function labelsArrayToMap(labels: Label[] = []): Record<string, LabelSettingValue> {
  const map: Record<string, LabelSettingValue> = {};
  canonicalizeLabels(labels).forEach((label) => {
    map[label.keyword] = {
      name: label.name || label.keyword,
      color: label.color,
      hidden: Boolean(label.hidden),
      source: (label as { source?: string }).source || 'custom',
    };
  });
  return map;
}

/**
 * Extract settings fields from /v1/account response.
 * Supports both legacy nested `settings` and new flat alias fields.
 */
export function extractSettingsFromAccount(response: AccountResponse = {}): RemoteSettings {
  const settings = response.settings || {};
  const mail = settings.mail || {};
  const aliases = settings.aliases || {};
  const labelMap = settings.label_settings || response.label_settings;
  const labels = Array.isArray(settings.labels)
    ? canonicalizeLabels(settings.labels)
    : mapLabelSettingsToArray(labelMap);

  return {
    mail: {
      archive_folder: mail.archive_folder ?? response.mail_archive_folder ?? null,
      sent_folder: mail.sent_folder ?? response.mail_sent_folder ?? null,
      drafts_folder: mail.drafts_folder ?? response.mail_drafts_folder ?? null,
      trash_folder: mail.trash_folder ?? response.mail_trash_folder ?? null,
      junk_folder: mail.junk_folder ?? response.mail_junk_folder ?? null,
    },
    labels,
    aliases: {
      defaults: aliases.defaults ?? DEFAULT_REMOTE_SETTINGS.aliases.defaults,
    },
    // (absent from a server that keeps none: an older API, or another one)
    ...(isPreferenceMap(settings.preferences)
      ? { preferences: cleanPreferences(settings.preferences) }
      : {}),
  };
}

const isPreferenceMap = (value: unknown): boolean =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The preferences of an answer of the server: its strings, and nothing else. */
export function cleanPreferences(value: unknown): Preferences {
  const out: Preferences = {};
  if (!isPreferenceMap(value)) return out;
  for (const [id, item] of Object.entries(value as object)) {
    if (typeof item === 'string') out[id] = item;
  }
  return out;
}

export type PreferenceState = {
  id: string;
  /** What this device has: null when the setting was never chosen here. */
  local: string | null;
  /** What this version of the app would store for a value. */
  clean: (raw: unknown) => string | null;
};

/**
 * What a device and its account owe each other, one setting at a time.
 *
 * `base` is what the account held when this device last compared (nothing
 * the first time), which tells a change made here from one made elsewhere:
 * - the account changed since then: its value is taken (`apply`), also over
 *   a change made here meanwhile, so that two devices never trade values
 * - only this device changed: its value is saved to the account (`push`)
 * - the first time, the account's values are taken and the settings it does
 *   not hold yet are saved to it
 *
 * A value another version of the app saved that this one does not know is
 * left in the account as it is, until the setting is changed here.
 */
export function mergePreferences(
  states: PreferenceState[],
  remote: Preferences,
  base: Preferences | undefined,
): { apply: PreferenceChanges; push: PreferenceChanges } {
  const apply: PreferenceChanges = {};
  const push: PreferenceChanges = {};
  const own = (map: Preferences | undefined, id: string): string | null =>
    map && Object.prototype.hasOwnProperty.call(map, id) ? map[id] : null;
  for (const { id, local, clean } of states) {
    const theirs = own(remote, id);
    const known = clean(theirs);
    if (theirs !== own(base, id)) {
      if (known !== local) apply[id] = known;
    } else if (local !== theirs && local !== known) {
      push[id] = local;
    }
  }
  return { apply, push };
}

/**
 * Convert internal settings shape into the flat API payload expected by /v1/account
 */
export function buildAccountUpdatePayload(changes: SettingsChanges = {}): {
  settings?: Record<string, unknown>;
} {
  const payload: { settings: Record<string, unknown> } = { settings: {} };

  if (changes.mail) {
    const mail: Record<string, unknown> = {};
    if (changes.mail.archive_folder !== undefined) {
      mail.archive_folder = changes.mail.archive_folder;
    }
    if (changes.mail.sent_folder !== undefined) {
      mail.sent_folder = changes.mail.sent_folder;
    }
    if (changes.mail.drafts_folder !== undefined) {
      mail.drafts_folder = changes.mail.drafts_folder;
    }
    if (changes.mail.trash_folder !== undefined) {
      mail.trash_folder = changes.mail.trash_folder;
    }
    if (changes.mail.junk_folder !== undefined) {
      mail.junk_folder = changes.mail.junk_folder;
    }
    if (Object.keys(mail).length) {
      payload.settings.mail = mail;
    }
  }

  if (changes.labels !== undefined) {
    payload.settings.label_settings = labelsArrayToMap(changes.labels);
  }

  if (changes.aliases?.defaults !== undefined) {
    payload.settings.aliases = {
      defaults: changes.aliases.defaults,
    };
  }

  if (changes.preferences && Object.keys(changes.preferences).length) {
    payload.settings.preferences = changes.preferences;
  }

  return Object.keys(payload.settings).length ? payload : {};
}

/**
 * Parse a stored override flag ('true'/'1' -> true, 'false'/'0' -> false),
 * returning `fallback` for null/undefined/unrecognized values.
 */
export function parseOverrideValue(raw: unknown, fallback = false): boolean {
  if (raw === null || raw === undefined) return fallback;
  const normalized = String(raw).toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return fallback;
}

/**
 * Build the nested object an /v1/account setting expects from a definition's
 * remotePath, e.g. remotePath ['mail','archive_folder'] + value 'X' ->
 * { mail: { archive_folder: 'X' } }.
 */
export function buildRemoteSettingChange(
  def: SettingDefinition,
  value: unknown,
): Record<string, unknown> {
  if (!def?.remotePath?.length) return {};
  return def.remotePath.reduceRight(
    (acc: unknown, key: string) => ({ [key]: acc }),
    value,
  ) as Record<string, unknown>;
}
