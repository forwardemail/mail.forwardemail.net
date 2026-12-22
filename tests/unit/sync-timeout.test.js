import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const worker = vi.hoisted(() => ({ current: null }));

vi.mock('../../src/workers/sync.worker.ts?worker&inline', () => ({
  default: class {
    constructor() {
      this.postMessage = vi.fn();
      this.terminate = vi.fn();
      worker.current = this;
    }
  },
}));
vi.mock('../../src/utils/db.js', () => ({ initializeDatabase: vi.fn(async () => {}) }));
vi.mock('../../src/utils/db-worker-client.js', () => ({
  onDbWorkerChange: vi.fn(),
  openDbPortForWorker: () => new MessageChannel().port1,
}));
vi.mock('../../src/utils/auth.ts', () => ({ getAuthHeader: () => 'Basic bWU6cHc=' }));
vi.mock('../../src/utils/demo-mode', () => ({ isDemoMode: () => false }));
vi.mock('../../src/backends', () => ({
  backendKindForAccount: () => 'forwardemail',
  getMailBackend: () => null,
}));
vi.mock('../../src/stores/pgpPlaintextPurge', () => ({ purgePgpPlaintextIfNeeded: vi.fn() }));

const { ensureSyncWorkerReady, sendSyncTask, terminateSyncWorker } =
  await import('../../src/utils/sync-worker-client.js');

const postedTask = () =>
  worker.current.postMessage.mock.calls.map(([msg]) => msg).find((msg) => msg.type === 'task');

describe('sync task timeout', () => {
  beforeEach(async () => {
    await ensureSyncWorkerReady();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    terminateSyncWorker();
  });

  it('resolves with the answer of the worker and leaves no timer behind', async () => {
    const task = sendSyncTask({ type: 'metadata' });
    await vi.advanceTimersByTimeAsync(100);
    const { taskId } = postedTask();
    worker.current.onmessage({ data: { type: 'taskComplete', taskId, inserted: 3 } });
    await expect(task).resolves.toMatchObject({ inserted: 3 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects with the error of the worker and leaves no timer behind', async () => {
    const task = sendSyncTask({ type: 'metadata' });
    const failed = expect(task).rejects.toThrow('task failed');
    await vi.advanceTimersByTimeAsync(100);
    const { taskId } = postedTask();
    worker.current.onmessage({ data: { type: 'taskError', taskId, error: 'task failed' } });
    await failed;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up on a silent worker after two minutes', async () => {
    let error = null;
    sendSyncTask({ type: 'metadata' }).catch((err) => {
      error = err;
    });
    await vi.advanceTimersByTimeAsync(119_000);
    expect(error).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(error?.message).toBe('Sync task timed out after 120000ms');
  });

  it('uses the timeout the caller asks for', async () => {
    const task = sendSyncTask({ type: 'bodies' }, { timeout: 10_000 });
    const failed = expect(task).rejects.toThrow('Sync task timed out after 10000ms');
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
  });
});
