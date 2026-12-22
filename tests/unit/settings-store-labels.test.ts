import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const requests: Array<{ action: string; body: unknown; options?: { authHeader?: string } }> = [];
// What GET /v1/account answers.
let accountAnswer: () => unknown = () => ({});

vi.mock('../../src/utils/remote', () => ({
  Remote: {
    request: vi.fn(async (action: string, body: unknown, options) => {
      requests.push({ action, body, options });
      return action === 'Account' ? accountAnswer() : {};
    }),
  },
}));

vi.mock('../../src/utils/db', () => ({
  db: {
    settingsLabels: { get: vi.fn(async () => null), put: vi.fn(async () => {}) },
    settings: { get: vi.fn(async () => null), put: vi.fn(async () => {}) },
  },
  handleDatabaseError: vi.fn(async () => {}),
}));

import { db } from '../../src/utils/db';
import { Accounts, Local } from '../../src/utils/storage';
import {
  createLabel,
  updateLabel,
  deleteLabel,
  fetchLabelsWithSource,
  getEffectiveSettingValue,
  remoteSettings,
  settingsLabels,
} from '../../src/stores/settingsStore';

const lastLabelSettings = () =>
  (requests.at(-1)?.body as { settings: { label_settings: Record<string, unknown> } }).settings
    .label_settings;

describe('settingsStore label keywords', () => {
  beforeEach(() => {
    requests.length = 0;
    accountAnswer = () => ({});
    settingsLabels.set([]);
  });

  it('stores a new label under its lowercase keyword and keeps the typed name', async () => {
    const res = await createLabel({ name: 'Work', color: '#f00' });
    expect(res.success).toBe(true);
    expect(res.label).toMatchObject({ keyword: 'work', name: 'Work' });
    expect(Object.keys(lastLabelSettings())).toEqual(['work']);
    expect(lastLabelSettings().work).toMatchObject({ name: 'Work', color: '#f00' });
  });

  it('rejects a label that only differs by case from an existing one', async () => {
    settingsLabels.set([{ keyword: 'work', name: 'Work' }]);
    const res = await createLabel({ name: 'WORK' });
    expect(res).toMatchObject({ success: false, status: 409 });
    expect(requests.filter((r) => r.action === 'AccountUpdate')).toHaveLength(0);
  });

  // Accepted before, with "Created label", and then never listed: the app
  // hides these keywords (isHiddenLabel).
  it.each(['2024', 'Enterprise', 'type', '$inbox'])(
    'refuses %s, a keyword it would never show',
    async (name) => {
      const res = await createLabel({ name });
      expect(res).toMatchObject({ success: false, status: 400 });
      expect(res.error).toBe('Mail systems use this name themselves. Choose another.');
      expect(requests).toHaveLength(0);
    },
  );

  it('lets a label be renamed to such a name, which only its keyword cannot be', async () => {
    settingsLabels.set([{ keyword: 'work', name: 'Work' }]);
    expect((await updateLabel('work', { name: '2024' })).success).toBe(true);
  });

  it('updates and deletes a legacy mixed-case label by its lowercase keyword', async () => {
    // A definition saved by an older client, before keywords were lowercased.
    settingsLabels.set([{ keyword: 'Work', name: 'Work' }]);

    const updated = await updateLabel('work', { name: 'Day Job' });
    expect(updated.success).toBe(true);
    expect(lastLabelSettings()).toEqual({
      work: { name: 'Day Job', color: undefined, hidden: false, source: 'custom' },
    });

    settingsLabels.set([{ keyword: 'Work', name: 'Work' }]);
    const deleted = await deleteLabel('work');
    expect(deleted.success).toBe(true);
    expect(lastLabelSettings()).toEqual({});
    expect(get(settingsLabels)).toEqual([]);
  });
});

describe('settingsStore accounts and stale lists', () => {
  const answerWith = (labels: Record<string, unknown>) => () => ({
    settings: { label_settings: labels },
  });

  beforeEach(() => {
    requests.length = 0;
    settingsLabels.set([]);
    localStorage.clear();
    sessionStorage.clear();
    for (const email of ['a@example.com', 'b@example.com']) {
      Accounts.add(email, { aliasAuth: `${email}:synthetic` });
    }
    Local.set('email', 'a@example.com');
    Local.set('alias_auth', 'a@example.com:synthetic');
    vi.mocked(db.settingsLabels.put).mockClear();
  });

  it('keeps labels the server has and this device does not', async () => {
    accountAnswer = answerWith({ work: { name: 'Work' }, home: { name: 'Home', hidden: true } });

    expect((await createLabel({ name: 'new' })).success).toBe(true);
    expect(Object.keys(lastLabelSettings()).sort()).toEqual(['home', 'new', 'work']);

    settingsLabels.set([{ keyword: 'work', name: 'Work' }]);
    expect((await updateLabel('work', { name: 'Day Job' })).success).toBe(true);
    expect(Object.keys(lastLabelSettings()).sort()).toEqual(['home', 'work']);

    settingsLabels.set([{ keyword: 'work', name: 'Work' }]);
    expect((await deleteLabel('work')).success).toBe(true);
    expect(Object.keys(lastLabelSettings())).toEqual(['home']);
  });

  it('changes nothing when the current list cannot be read', async () => {
    accountAnswer = () => {
      throw new Error('offline');
    };
    settingsLabels.set([{ keyword: 'work', name: 'Work' }]);
    expect(await createLabel({ name: 'new' })).toMatchObject({ success: false, error: 'offline' });
    expect(requests.some((r) => r.action === 'AccountUpdate')).toBe(false);
    expect(get(settingsLabels)).toEqual([{ keyword: 'work', name: 'Work' }]);
  });

  it('shows and caches fetched labels for the account they were asked for', async () => {
    let answer: (value: unknown) => void = () => {};
    accountAnswer = () => new Promise((resolve) => (answer = resolve));
    const loading = fetchLabelsWithSource(true, { force: true });
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    Local.set('email', 'b@example.com');
    Local.set('alias_auth', 'b@example.com:synthetic');
    settingsLabels.set([{ keyword: 'b-label', name: 'B' }]);
    answer(answerWith({ work: { name: 'Work' } })());

    expect((await loading).labels).toMatchObject([{ keyword: 'work' }]);
    expect(get(settingsLabels)).toEqual([{ keyword: 'b-label', name: 'B' }]);
    expect(vi.mocked(db.settingsLabels.put).mock.calls).toMatchObject([
      [{ account: 'a@example.com', labels: [{ keyword: 'work' }] }],
    ]);
  });

  it("does not use the active account's folder names for another account", () => {
    remoteSettings.update((s) => ({ ...s, mail: { ...s.mail, archive_folder: 'Work Archive' } }));
    expect(getEffectiveSettingValue('archive_folder', { account: 'a@example.com' })).toBe(
      'Work Archive',
    );
    expect(getEffectiveSettingValue('archive_folder', { account: 'b@example.com' })).toBe('');
    Local.set('archive_folder_b@example.com', 'Old mail');
    expect(getEffectiveSettingValue('archive_folder', { account: 'b@example.com' })).toBe(
      'Old mail',
    );
  });
});
