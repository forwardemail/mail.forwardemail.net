import { describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

// A settings read that started before a save, or that answers while the save
// is still on its way, holds the old values. Shown, it put the previous
// choice back on screen until the next reload.

let resolveSave: (() => void) | undefined;
let accountAnswer: Record<string, unknown> = {};

vi.mock('../../src/utils/remote', () => ({
  Remote: {
    request: vi.fn(async (action: string) => {
      if (action === 'AccountUpdate') {
        await new Promise<void>((resolve) => (resolveSave = resolve));
        return {};
      }
      return accountAnswer;
    }),
  },
}));

vi.mock('../../src/utils/db', () => ({
  db: {
    settingsLabels: { get: vi.fn(async () => null), put: vi.fn(async () => {}) },
    settings: {
      get: vi.fn(async () => ({ settings: { mail: { archive_folder: 'Old' } } })),
      put: vi.fn(async () => {}),
    },
  },
  handleDatabaseError: vi.fn(async () => {}),
}));

vi.mock('../../src/utils/auth', () => ({
  getAuthHeader: () => 'Basic synthetic',
  getAuthHeaderForAccount: () => 'Basic synthetic',
}));

vi.mock('../../src/backends/capabilities', () => ({
  capabilitiesFor: () => ({ settingsSync: true }),
}));

import {
  fetchSettings,
  getEffectiveSettingValue,
  setSettingValue,
  remoteSettings,
} from '../../src/stores/settingsStore';

describe('settings read during a save', () => {
  it('keeps the value just saved', async () => {
    accountAnswer = { settings: { mail: { archive_folder: 'Old' } } };
    const saving = setSettingValue('archive_folder', 'New');
    expect(getEffectiveSettingValue('archive_folder')).toBe('New');
    // Settings opened again while the save is on its way.
    await fetchSettings();
    expect(getEffectiveSettingValue('archive_folder')).toBe('New');
    resolveSave?.();
    await saving;
    expect(get(remoteSettings).mail.archive_folder).toBe('New');
    // Once saved, the server's answer is shown again.
    accountAnswer = { settings: { mail: { archive_folder: 'Elsewhere' } } };
    const { fetchAccountData } = await import('../../src/stores/settingsStore');
    await fetchAccountData({ force: true });
    await fetchSettings();
    expect(getEffectiveSettingValue('archive_folder')).toBe('Elsewhere');
  });
});
