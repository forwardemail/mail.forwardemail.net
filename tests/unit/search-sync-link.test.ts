/**
 * The sync worker sends what it fetches to the search worker over a
 * MessageChannel, which is how new mail gets into the local search index.
 *
 * The channel used to be opened once per session: sync-controller kept a
 * "connected" flag that nothing reset. An account switch starts a new search
 * worker, and a sync worker crash or a database recovery starts a new sync
 * worker, and in both cases the new worker was left without a channel. From
 * then on nothing synced reached the index, so a phone that switched accounts
 * only ever found new mail through the server.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Posted = { msg: Record<string, unknown>; transfer: unknown[] };

class FakeWorker {
  posted: Posted[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  terminated = false;
  postMessage(msg: Record<string, unknown>, transfer: unknown[] = []) {
    this.posted.push({ msg, transfer });
    // The search client awaits a reply to each request it sends.
    if (typeof msg.id === 'number' && !this.terminated) {
      queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, ok: true, result: null } }));
    }
  }
  terminate() {
    this.terminated = true;
  }
}

const env = vi.hoisted(() => ({
  demo: false,
  syncWorkers: [] as unknown[],
  searchWorkers: [] as unknown[],
  dbWorker: null as unknown,
}));

vi.mock('../../src/workers/sync.worker.ts?worker&inline', () => ({
  default: class {
    constructor() {
      const w = new FakeWorker();
      env.syncWorkers.push(w);
      return w;
    }
  },
}));
vi.mock('../../src/workers/search.worker.ts?worker&inline', () => ({
  default: class {
    constructor() {
      const w = new FakeWorker();
      env.searchWorkers.push(w);
      return w;
    }
  },
}));
vi.mock('../../src/utils/db.js', () => ({
  getDbWorker: () => env.dbWorker,
  initializeDatabase: vi.fn(async () => {}),
  isDbUsingMainThread: () => false,
}));
vi.mock('../../src/utils/db-worker-client.js', () => ({
  openDbPortForWorker: () => new MessageChannel().port2,
  onDbWorkerChange: () => () => {},
}));
vi.mock('../../src/utils/storage.js', () => ({
  Local: { get: (key: string) => (key === 'email' ? 'me@x.test' : null) },
}));
vi.mock('../../src/utils/auth.ts', () => ({ getAuthHeader: () => 'Basic bWU6cHc=' }));
vi.mock('../../src/utils/demo-mode', () => ({ isDemoMode: () => env.demo }));
vi.mock('../../src/utils/logger.ts', () => ({ warn: vi.fn() }));
vi.mock('../../src/config.js', () => ({ config: { apiBase: 'https://api.example.com' } }));

const { connectSyncSearchPort, ensureSyncWorkerReady } =
  await import('../../src/utils/sync-worker-client.js');
const { SearchWorkerClient } = await import('../../src/utils/search-worker-client.js');

const searchChannelsOpened = (worker: unknown) =>
  (worker as FakeWorker).posted.filter((p) => p.msg.type === 'connectSearchPort');
const syncPortsReceived = (worker: unknown) =>
  (worker as FakeWorker).posted.filter((p) => p.msg.action === 'connectSyncPort');

const newSearchClient = () => {
  const client = new SearchWorkerClient();
  return { client, worker: env.searchWorkers.at(-1) };
};

beforeEach(() => {
  env.demo = false;
});

describe('the channel from the sync worker to the search worker', () => {
  it('is opened again for the search worker an account switch starts', async () => {
    const syncWorker = await ensureSyncWorkerReady();
    const first = newSearchClient();
    expect(await connectSyncSearchPort(first.client)).toBe(true);
    expect(searchChannelsOpened(syncWorker)).toHaveLength(1);
    expect(syncPortsReceived(first.worker)).toHaveLength(1);

    // The switch retires the first search worker and starts another one.
    first.client.terminate();
    const second = newSearchClient();
    expect(await connectSyncSearchPort(second.client)).toBe(true);

    expect(searchChannelsOpened(syncWorker)).toHaveLength(2);
    expect(syncPortsReceived(second.worker)).toHaveLength(1);
    // Both ends of the new channel: the sync worker's end and the search
    // worker's end are partners, not the old port again.
    const [, latest] = searchChannelsOpened(syncWorker);
    expect(latest.transfer[0]).toBeInstanceOf(MessagePort);
    expect(syncPortsReceived(second.worker)[0].transfer[0]).toBeInstanceOf(MessagePort);
  });

  it('is not opened twice for the same pair of workers', async () => {
    const syncWorker = await ensureSyncWorkerReady();
    const { client } = newSearchClient();
    await connectSyncSearchPort(client);
    const opened = searchChannelsOpened(syncWorker).length;

    await connectSyncSearchPort(client);
    await ensureSyncWorkerReady();

    expect(searchChannelsOpened(syncWorker)).toHaveLength(opened);
  });

  it('is opened for a sync worker started again after a crash', async () => {
    const crashed = (await ensureSyncWorkerReady()) as unknown as FakeWorker;
    const { client, worker } = newSearchClient();
    await connectSyncSearchPort(client);
    const before = syncPortsReceived(worker).length;

    crashed.onerror?.({ message: 'out of memory' });
    const restarted = await ensureSyncWorkerReady();

    expect(restarted).not.toBe(crashed);
    await vi.waitFor(() => expect(searchChannelsOpened(restarted)).toHaveLength(1));
    await vi.waitFor(() => expect(syncPortsReceived(worker)).toHaveLength(before + 1));
  });

  it('reports that there is nothing to connect in demo mode instead of throwing', async () => {
    env.demo = true;
    const { client } = newSearchClient();
    await expect(connectSyncSearchPort(client)).resolves.toBe(false);
  });

  it('is not left waiting on a search worker that was terminated', async () => {
    const { client } = newSearchClient();
    client.terminate();
    await expect(client.search({ query: 'x' })).rejects.toThrow(/terminated/);
  });
});

describe('sync-controller connectSearchWorker', () => {
  it('connects each new search worker, not only the first of the session', async () => {
    vi.resetModules();
    const connect = vi.fn(async () => true);
    vi.doMock('../../src/utils/sync-worker-client.js', () => ({
      sendSyncTask: vi.fn(),
      onSyncProgress: vi.fn(() => () => {}),
      onSyncTaskComplete: vi.fn(() => () => {}),
      resetSyncWorkerReady: vi.fn(),
      connectSyncSearchPort: connect,
    }));
    vi.doMock('../../src/stores/mailboxActions', () => ({
      syncProgress: { set: vi.fn(), update: vi.fn(), subscribe: vi.fn(() => () => {}) },
    }));
    vi.doMock('../../src/stores/mailboxStore', () => ({
      getPendingDeleteIds: () => [],
      getPendingFlagMutations: () => ({}),
      mailboxStore: {},
    }));
    const { connectSearchWorker } = await import('../../src/utils/sync-controller.js');

    const first = { connectSyncPort: vi.fn() };
    const second = { connectSyncPort: vi.fn() };
    expect(await connectSearchWorker(first)).toBe(true);
    expect(await connectSearchWorker(first)).toBe(true);
    expect(await connectSearchWorker(second)).toBe(true);

    expect(connect.mock.calls.map((call) => (call as unknown[])[0])).toEqual([first, second]);

    // A failed attempt is not remembered as connected: the next one tries again.
    connect.mockRejectedValueOnce(new Error('Missing auth header for sync worker'));
    const third = { connectSyncPort: vi.fn() };
    expect(await connectSearchWorker(third)).toBe(false);
    expect(await connectSearchWorker(third)).toBe(true);
    expect(connect).toHaveBeenCalledTimes(4);
  });
});

describe('sync progress after a database recovery', () => {
  it('still reaches the page from the worker started next', async () => {
    vi.resetModules();
    vi.doUnmock('../../src/utils/sync-worker-client.js');
    const client = await import('../../src/utils/sync-worker-client.js');
    const onProgress = vi.fn();
    client.onSyncProgress(onProgress);
    await client.ensureSyncWorkerReady();
    client.terminateSyncWorker();

    const restarted = (await client.ensureSyncWorkerReady()) as unknown as FakeWorker;
    restarted.onmessage?.({ data: { type: 'progress', folder: 'INBOX', total: 10 } });
    expect(onProgress).toHaveBeenCalledTimes(1);
  });
});
