import { describe, expect, it } from 'vitest';
import { cleanPreferences, mergePreferences } from '../../src/stores/settings-helpers';
import { getSyncedPreferences } from '../../src/stores/settingsRegistry';

// What a device and its account owe each other (Settings > Sync). `base` is
// what the account held when the device last compared with it.

const same = (raw: unknown) => (typeof raw === 'string' ? raw : null);
const state = (id: string, local: string | null, clean = same) => ({ id, local, clean });

describe('mergePreferences', () => {
  it('a new device takes what the account holds', () => {
    const merged = mergePreferences(
      [state('theme', null), state('signature', null)],
      { theme: 'dark', signature: 'Kind regards' },
      undefined,
    );
    expect(merged).toEqual({ apply: { theme: 'dark', signature: 'Kind regards' }, push: {} });
  });

  it('the first device saves its settings to an account that holds none', () => {
    const merged = mergePreferences([state('theme', 'dark'), state('font', null)], {}, undefined);
    expect(merged).toEqual({ apply: {}, push: { theme: 'dark' } });
  });

  it('the first time, the account comes first and the rest is saved to it', () => {
    const merged = mergePreferences(
      [state('theme', 'light'), state('undo_send_delay', '10')],
      { theme: 'dark' },
      undefined,
    );
    expect(merged).toEqual({ apply: { theme: 'dark' }, push: { undo_send_delay: '10' } });
  });

  it('a change made on this device is saved', () => {
    const merged = mergePreferences(
      [state('theme', 'light')],
      { theme: 'dark' },
      { theme: 'dark' },
    );
    expect(merged).toEqual({ apply: {}, push: { theme: 'light' } });
  });

  it('a change made on another device is taken', () => {
    const merged = mergePreferences(
      [state('theme', 'dark')],
      { theme: 'light' },
      { theme: 'dark' },
    );
    expect(merged).toEqual({ apply: { theme: 'light' }, push: {} });
  });

  it('changed on both: the account is taken, so two devices never trade values', () => {
    const merged = mergePreferences(
      [state('theme', 'system')],
      { theme: 'light' },
      { theme: 'dark' },
    );
    expect(merged).toEqual({ apply: { theme: 'light' }, push: {} });
  });

  it('a setting put back to its default is removed from the account, and from the other devices', () => {
    expect(mergePreferences([state('theme', null)], { theme: 'dark' }, { theme: 'dark' })).toEqual({
      apply: {},
      push: { theme: null },
    });
    expect(mergePreferences([state('theme', 'dark')], {}, { theme: 'dark' })).toEqual({
      apply: { theme: null },
      push: {},
    });
  });

  it('nothing is owed when both hold the same', () => {
    expect(mergePreferences([state('theme', 'dark')], { theme: 'dark' }, undefined)).toEqual({
      apply: {},
      push: {},
    });
    expect(mergePreferences([state('theme', null)], {}, {})).toEqual({ apply: {}, push: {} });
  });

  it('a value of a newer app is not written over by an older one', () => {
    // This version knows light and dark; another device saved "sepia"
    const known = (raw: unknown) =>
      raw === 'light' || raw === 'dark' ? raw : raw == null ? null : 'light';
    const first = mergePreferences(
      [state('theme', 'dark', known)],
      { theme: 'sepia' },
      { theme: 'dark' },
    );
    // (shown here as the nearest this version has)
    expect(first).toEqual({ apply: { theme: 'light' }, push: {} });
    const later = mergePreferences(
      [state('theme', 'light', known)],
      { theme: 'sepia' },
      { theme: 'sepia' },
    );
    expect(later).toEqual({ apply: {}, push: {} });
    // until it is changed here
    const changed = mergePreferences(
      [state('theme', 'dark', known)],
      { theme: 'sepia' },
      { theme: 'sepia' },
    );
    expect(changed).toEqual({ apply: {}, push: { theme: 'dark' } });
  });

  it('settings the account holds that this app does not have are left alone', () => {
    const merged = mergePreferences(
      [state('theme', 'dark')],
      { theme: 'dark', later_setting: 'x' },
      {},
    );
    expect(merged).toEqual({ apply: {}, push: {} });
  });

  it('a name of the prototype in an answer is not a setting', () => {
    const remote = cleanPreferences(
      JSON.parse('{"__proto__":"x","constructor":"y","theme":"dark"}'),
    );
    const merged = mergePreferences([state('theme', null), state('constructor', null)], remote, {});
    expect(merged.apply.theme).toBe('dark');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe('cleanPreferences', () => {
  it('keeps the strings of an answer and nothing else', () => {
    expect(cleanPreferences({ theme: 'dark', n: 1, o: { a: 1 }, b: true, z: null })).toEqual({
      theme: 'dark',
    });
    for (const value of [null, undefined, 'x', 1, ['theme']])
      expect(cleanPreferences(value)).toEqual({});
  });
});

describe('getSyncedPreferences', () => {
  const synced = getSyncedPreferences('alex@example.com');
  const ids = synced.map((entry) => entry.id);

  it('holds what people set once and want everywhere', () => {
    for (const id of [
      'theme',
      'language',
      'signature',
      'signature_html',
      'signature_enabled',
      'profile_name',
      'reader_advance',
      'undo_send_delay',
      'block_remote_images',
    ])
      expect(ids).toContain(id);
  });

  it('never the PGP keys or their passphrases, nor the text of templates', () => {
    for (const id of ['pgp_keys', 'pgp_passphrases', 'mail_templates', 'saved_searches'])
      expect(ids).not.toContain(id);
    expect(
      synced.some((entry) => /pgp|passphrase|password|token|auth|api_key/.test(entry.localKey)),
    ).toBe(false);
  });

  it('nor what fits one device: its layout, text size, cache and the sync choice itself', () => {
    for (const id of [
      'layout_mode',
      'list_density',
      'text_size',
      'settings_sync',
      'sync_page_size',
      'prefetch_enabled',
      'first_run',
    ])
      expect(ids).not.toContain(id);
  });

  it('every name is one the server accepts', () => {
    // (app/models/aliases.js of the API: plain names, none that reads like a secret)
    for (const id of ids) {
      expect(id).toMatch(/^[a-z][a-z\d_]{0,63}$/);
      expect(id).not.toMatch(/pgp|passphrase|password|passwd|secret|token|credential|private_key/);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('an account keeps its own signature and font, under its own name', () => {
    const key = (id: string) => synced.find((entry) => entry.id === id)!.localKey;
    expect(key('signature')).toBe('signature_alex@example.com');
    expect(key('font')).toBe('font_alex@example.com');
    expect(key('theme')).toBe('theme');
  });

  it('a stored value is cleaned to what this version would store', () => {
    const clean = (id: string) => synced.find((entry) => entry.id === id)!.clean;
    expect(clean('undo_send_delay')('10')).toBe('10');
    expect(clean('undo_send_delay')('<script>')).toBe('0');
    expect(clean('conversation_view')('TRUE')).toMatch(/^(true|false)$/);
    expect(clean('theme')(null)).toBeNull();
    expect(clean('signature')('')).toBeNull();
  });
});
