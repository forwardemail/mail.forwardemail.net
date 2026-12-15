import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A new-mail event syncs the folder's list. The unread messages that sync
// adds have their bodies downloaded next, so the message a notification points
// at opens from the cache instead of waiting on the network.
const hoisted = vi.hoisted(() => {
  type Task = { type: string; folder: string; messageIds?: string[]; newMail?: boolean };
  const pending: Array<{ task: Task; resolve: (value: unknown) => void }> = [];
  const sendSyncTask = vi.fn(
    (task: Task) => new Promise((resolve) => pending.push({ task, resolve })),
  );
  const folders = { value: [] as Array<{ path: string; specialUse?: string }> };
  return { pending, sendSyncTask, folders };
});

vi.mock('../../src/utils/sync-helpers.ts', () => ({
  accountKey: (a: string) => (a || '').toLowerCase(),
}));
vi.mock('../../src/utils/sync-settings.js', () => ({
  getSyncSettings: () => ({ pageSize: 50, maxHeaders: 500, scope: 'all', bodyLimit: 100 }),
  pickFoldersForScope: (folders: unknown[]) => folders,
}));
vi.mock('../../src/stores/mailboxActions', () => ({
  syncProgress: { set: vi.fn(), update: vi.fn(), subscribe: vi.fn(() => () => {}) },
}));
vi.mock('../../src/utils/sync-worker-client.js', () => ({
  sendSyncTask: hoisted.sendSyncTask,
  onSyncProgress: vi.fn(() => () => {}),
  resetSyncWorkerReady: vi.fn(),
  connectSyncSearchPort: vi.fn(),
}));
vi.mock('../../src/utils/logger.ts', () => ({ warn: vi.fn() }));
vi.mock('../../src/stores/mailboxStore', () => ({
  getPendingDeleteIds: () => [],
  getPendingFlagMutations: () => ({}),
  mailboxStore: {
    actions: {},
    state: {
      folders: {
        subscribe: (run: (value: unknown) => void) => {
          run(hoisted.folders.value);
          return () => {};
        },
      },
    },
  },
}));
vi.mock('../../src/workers/sync-pure.ts', () => ({
  nextBackfillDecision: () => ({ requeue: false, noProgressStreak: 0 }),
}));

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const sent = () => hoisted.sendSyncTask.mock.calls.map((call) => call[0]);
const bodyDownloads = () => sent().filter((task) => task.type === 'newMail');

// Finish the task the worker is on with this result
async function answer(result: Record<string, unknown> = {}) {
  const next = hoisted.pending.shift();
  next?.resolve({ inserted: 0, updated: 0, ...result });
  await tick();
  return next?.task;
}

describe('bodies of new mail', () => {
  let syncFolderForEvent: (account: string, folder: unknown) => void;
  let startInitialSync: (account: string, folders: unknown[], options?: unknown) => void;

  beforeEach(async () => {
    vi.resetModules();
    hoisted.pending.length = 0;
    hoisted.sendSyncTask.mockClear();
    hoisted.folders.value = [
      { path: 'INBOX', specialUse: '\\Inbox' },
      { path: 'Bulk', specialUse: '\\Junk' },
    ];
    localStorage.clear();
    ({ syncFolderForEvent, startInitialSync } = await import('../../src/utils/sync-controller.js'));
  });

  afterEach(async () => {
    for (let i = 0; i < 20 && hoisted.pending.length; i++) await answer();
  });

  it('are downloaded after the sync a new-mail event starts', async () => {
    syncFolderForEvent('me@x.test', 'INBOX');
    await tick();
    const sync = await answer({ inserted: 2, newUnreadIds: ['m2', 'm1'] });

    expect(sync).toMatchObject({ type: 'metadata', folder: 'INBOX', newMail: true });
    expect(bodyDownloads()).toEqual([
      expect.objectContaining({ folder: 'INBOX', messageIds: ['m2', 'm1'] }),
    ]);
    // Bounded by what was asked for, not the folder-wide body limit
    expect(bodyDownloads()[0]).toMatchObject({ limit: 2 });
  });

  it('go ahead of background sync of other folders and of backfill', async () => {
    startInitialSync('me@x.test', [{ path: 'Archive' }, { path: 'Work' }]);
    await tick();
    syncFolderForEvent('me@x.test', 'INBOX');
    await answer(); // Archive
    await answer({ inserted: 1, newUnreadIds: ['m1'] }); // INBOX

    expect(sent().map((task) => `${task.type}:${task.folder}`)).toEqual([
      'metadata:Archive',
      'metadata:INBOX',
      'newMail:INBOX',
    ]);
  });

  it('are not downloaded by a sync no new mail started', async () => {
    startInitialSync('me@x.test', [{ path: 'INBOX' }]);
    await tick();
    const sync = await answer({ inserted: 30, newUnreadIds: ['m1', 'm2'] });

    expect(sync?.newMail).toBeFalsy();
    await answer();
    expect(bodyDownloads()).toEqual([]);
  });

  it('are not downloaded in a spam folder, by its role or its name', async () => {
    syncFolderForEvent('me@x.test', 'Bulk');
    await tick();
    await answer({ inserted: 1, newUnreadIds: ['s1'] });
    syncFolderForEvent('me@x.test', 'INBOX.Trash');
    await tick();
    await answer({ inserted: 1, newUnreadIds: ['t1'] });
    await answer();

    expect(bodyDownloads()).toEqual([]);
  });

  it('are not downloaded with Body Prefetch turned off', async () => {
    localStorage.setItem('webmail_cache_prefetch_enabled', 'false');
    syncFolderForEvent('me@x.test', 'INBOX');
    await tick();
    await answer({ inserted: 1, newUnreadIds: ['m1'] });

    expect(bodyDownloads()).toEqual([]);
  });

  it('from a burst of events go in one download, newest first', async () => {
    // Something else holds the worker, so the downloads wait in the queue
    startInitialSync('me@x.test', [{ path: 'Archive' }]);
    await tick();
    syncFolderForEvent('me@x.test', 'INBOX');
    await answer(); // Archive
    await answer({ inserted: 1, newUnreadIds: ['m1'] }); // INBOX, download queued
    syncFolderForEvent('me@x.test', 'INBOX');
    // The download started; the next event's comes after it
    const first = await answer();
    expect(first).toMatchObject({ type: 'newMail', messageIds: ['m1'] });
    await answer({ inserted: 2, newUnreadIds: ['m3', 'm2'] });

    expect(bodyDownloads().map((task) => task.messageIds)).toEqual([['m1'], ['m3', 'm2']]);
  });
});
