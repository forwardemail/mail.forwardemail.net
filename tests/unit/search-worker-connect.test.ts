/**
 * The search worker gets a channel from the sync worker for index updates.
 * The demo runs without a sync worker: connecting must say "not yet" quietly
 * rather than fail on a worker that is not there, and connect once there is
 * one. A search worker that replaced an earlier one gets its own channel.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Posted = { msg: Record<string, unknown>; transfer: unknown[] };

const env = vi.hoisted(() => ({
  demo: true,
  syncWorkers: [] as Array<{ posted: Posted[] }>,
  warn: vi.fn(),
}));

vi.mock('../../src/workers/sync.worker.ts?worker&inline', () => ({
  default: class {
    posted: Posted[] = [];
    onmessage: unknown = null;
    onerror: unknown = null;
    constructor() {
      env.syncWorkers.push(this);
    }
    postMessage(msg: Record<string, unknown>, transfer: unknown[] = []) {
      this.posted.push({ msg, transfer });
    }
    terminate() {}
  },
}));
vi.mock('../../src/utils/db.js', () => ({ initializeDatabase: vi.fn(async () => {}) }));
vi.mock('../../src/utils/db-worker-client.js', () => ({
  openDbPortForWorker: () => new MessageChannel().port2,
  onDbWorkerChange: () => () => {},
}));
vi.mock('../../src/utils/storage.js', () => ({
  Local: { get: (key: string) => (key === 'email' ? 'me@example.com' : null) },
}));
vi.mock('../../src/utils/auth.ts', () => ({ getAuthHeader: () => 'Basic bWU6cHc=' }));
vi.mock('../../src/utils/demo-mode', () => ({ isDemoMode: () => env.demo }));
vi.mock('../../src/utils/logger.ts', () => ({ warn: env.warn }));
vi.mock('../../src/config.js', () => ({ config: { apiBase: 'https://api.example.com' } }));
vi.mock('../../src/stores/mailboxActions', () => ({
  syncProgress: { set: vi.fn(), update: vi.fn(), subscribe: vi.fn(() => () => {}) },
}));
vi.mock('../../src/stores/mailboxStore', () => ({
  getPendingDeleteIds: () => [],
  getPendingFlagMutations: () => ({}),
  mailboxStore: {},
}));
vi.mock('../../src/stores/pgpPlaintextPurge', () => ({
  purgePgpPlaintextIfNeeded: async () => {},
}));

const searchClient = () => ({ connectSyncPort: vi.fn(async (_port: MessagePort) => ({})) });
const searchPortsSentTo = (worker: { posted: Posted[] }) =>
  worker.posted.filter((p) => p.msg.type === 'connectSearchPort');

describe('connecting the search worker to the sync worker', () => {
  let connectSearchWorker: (client: unknown) => Promise<boolean>;

  beforeEach(async () => {
    env.warn.mockClear();
    ({ connectSearchWorker } = await import('../../src/utils/sync-controller.js'));
  });

  it('reports not connected, without a warning, while there is no sync worker', async () => {
    env.demo = true;
    const client = searchClient();

    await expect(connectSearchWorker(client)).resolves.toBe(false);

    expect(env.syncWorkers).toHaveLength(0);
    expect(client.connectSyncPort).not.toHaveBeenCalled();
    expect(env.warn).not.toHaveBeenCalled();
  });

  it('connects on a later call, once there is a sync worker', async () => {
    env.demo = false;
    const client = searchClient();

    await expect(connectSearchWorker(client)).resolves.toBe(true);

    expect(env.syncWorkers).toHaveLength(1);
    const sent = searchPortsSentTo(env.syncWorkers[0]);
    expect(sent).toHaveLength(1);
    expect(sent[0].transfer[0]).toBeInstanceOf(MessagePort);
    // the search worker holds the other end of the same channel
    expect(client.connectSyncPort).toHaveBeenCalledTimes(1);
    expect(client.connectSyncPort.mock.calls[0][0]).toBeInstanceOf(MessagePort);
    expect(client.connectSyncPort.mock.calls[0][0]).not.toBe(sent[0].transfer[0]);
  });

  it('gives a search worker that replaced the first its own channel', async () => {
    env.demo = false;
    const replacement = searchClient();

    await expect(connectSearchWorker(replacement)).resolves.toBe(true);

    expect(searchPortsSentTo(env.syncWorkers[0])).toHaveLength(2);
    expect(replacement.connectSyncPort).toHaveBeenCalledTimes(1);
  });

  it('warns and reports not connected when the search worker refuses the port', async () => {
    env.demo = false;
    const client = {
      connectSyncPort: vi.fn(async () => {
        throw new Error('Search worker crashed');
      }),
    };

    await expect(connectSearchWorker(client)).resolves.toBe(false);
    expect(env.warn).toHaveBeenCalledTimes(1);
  });
});
