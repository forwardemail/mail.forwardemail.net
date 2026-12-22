/**
 * All inboxes, the store: older mail being fetched for an account while one
 * of its rows is archived.
 */
import { expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';

const h = vi.hoisted(() => ({ requestMessageList: vi.fn() }));

vi.mock('../../src/backends', () => ({
  getMailBackend: () => ({ isReady: () => true, requestMessageList: h.requestMessageList }),
}));
vi.mock('../../src/utils/db', () => {
  const none = { toArray: async () => [] };
  const newest = { reverse: () => ({ limit: () => none }) };
  return {
    db: {
      messages: { where: () => ({ between: () => newest }) },
      folders: { where: () => ({ equals: () => none }) },
    },
  };
});
vi.mock('../../src/utils/crypto-store.js', () => ({ isVaultLocked: () => false }));
vi.mock('../../src/utils/demo-mode', () => ({ isDemoMode: () => false }));
vi.mock('../../src/stores/settingsStore', () => ({
  getEffectiveSettingValue: () => [],
  localSettingsVersion: writable(0),
  setSettingValue: vi.fn(),
}));
vi.mock('../../src/stores/mailboxActions', () => ({
  accounts: writable([{ email: 'a@example.com' }, { email: 'b@example.com' }]),
  currentAccount: writable('a@example.com'),
  setAccountSnapshotSource: vi.fn(),
  switchRequestedAt: 0,
}));
vi.mock('../../src/stores/mailboxStore', () => ({
  mailboxStore: {
    state: {
      messages: writable([]),
      selectedFolder: writable('INBOX'),
      searchActive: writable(false),
      unreadOnly: writable(false),
      starredOnly: writable(false),
      hasAttachmentsOnly: writable(false),
      loading: writable(false),
      hasNextPage: writable(false),
    },
    actions: { projectRows: (rows: unknown[]) => rows, selectFolder: vi.fn() },
  },
}));

import { loadMoreUnified, openUnified, unifiedList } from '../../src/stores/unifiedInbox';
import { UNIFIED_PAGE_SIZE } from '../../src/utils/unified-inbox';

const pageOf = (page: number) =>
  Array.from({ length: UNIFIED_PAGE_SIZE }, (_, i) => {
    const n = (page - 1) * UNIFIED_PAGE_SIZE + i;
    return {
      id: `m${n}`,
      folder_path: 'INBOX',
      subject: `Message ${n}`,
      internal_date: new Date(Date.UTC(2026, 0, 1) - n * 60_000).toISOString(),
      flags: [],
    };
  });
const shown = () => get(unifiedList).rows.map((row) => row.id);

it('keeps a row out that was archived while the next page was on its way', async () => {
  h.requestMessageList.mockImplementation(async ({ page }: { page: number }) => pageOf(page));
  openUnified();
  await vi.waitFor(() => expect(shown()).toContain('m0'));
  await loadMoreUnified();
  const older = `m${UNIFIED_PAGE_SIZE + 1}`;
  expect(shown()).toContain(older);

  let answer!: (rows: unknown[]) => void;
  h.requestMessageList.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  const loading = loadMoreUnified();
  await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
  window.dispatchEvent(
    new CustomEvent('fe:account-mail-changed', {
      detail: { account: 'b@example.com', removed: [older] },
    }),
  );
  expect(shown()).not.toContain(older);
  answer(pageOf(3));
  await loading;

  expect(shown()).toContain(`m${2 * UNIFIED_PAGE_SIZE}`);
  expect(shown()).not.toContain(older);
});
