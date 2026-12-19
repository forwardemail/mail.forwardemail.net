/**
 * Development start: the db client holds its init until the app has booted,
 * and the boot's cleanup stops any worker left from before. That cleanup must
 * not make the client forget the init still waiting, or a second one starts
 * beside it, each makes a worker, one stops the other's, and the database
 * falls back to the main thread ("Database worker failed to boot").
 */
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  instances: [] as Array<{ terminated: boolean }>,
}));

// Stands in for the inlined worker: runs the real engine behind postMessage.
vi.mock('../../src/workers/db.worker.ts?worker&inline', () => {
  class FakeDbWorker {
    terminated = false;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: unknown = null;
    onmessageerror: unknown = null;
    private listeners = new Set<(event: { data: unknown }) => void>();

    constructor() {
      fake.instances.push(this);
      setTimeout(() => this.emit({ type: 'booted' }), 0);
    }

    addEventListener(_type: string, fn: (event: { data: unknown }) => void) {
      this.listeners.add(fn);
    }

    removeEventListener(_type: string, fn: (event: { data: unknown }) => void) {
      this.listeners.delete(fn);
    }

    emit(data: unknown) {
      if (this.terminated) return;
      for (const fn of this.listeners) fn({ data });
      this.onmessage?.({ data });
    }

    postMessage(message: { id: number; action: string; table?: string; payload?: unknown }) {
      if (this.terminated) return;
      import('../../src/utils/db-engine').then(({ executeOperation }) =>
        executeOperation({
          action: message.action,
          table: message.table,
          payload: message.payload as Record<string, unknown>,
        }).then(
          (result) => this.emit({ id: message.id, ok: true, result }),
          (error: Error) => this.emit({ id: message.id, ok: false, error: error.message }),
        ),
      );
    }

    terminate() {
      this.terminated = true;
    }
  }
  return { default: FakeDbWorker };
});

import { markBootstrapReady } from '../../src/utils/bootstrap-ready.js';
import {
  dbClient,
  getDbWorker,
  initDbClient,
  isDbUsingMainThread,
  terminateDbWorker,
} from '../../src/utils/db-worker-client.js';

describe('db client started before the app has booted', () => {
  it('starts one worker when the boot cleanup runs while the init is waiting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // A store asks for the database while the app is still booting
    const early = initDbClient();
    // The boot cleanup: nothing to stop yet
    terminateDbWorker();
    // Another caller, after the cleanup
    const late = initDbClient();
    markBootstrapReady();

    await expect(early).resolves.toMatchObject({ success: true });
    await expect(late).resolves.toMatchObject({ success: true });

    expect(fake.instances).toHaveLength(1);
    expect(fake.instances[0].terminated).toBe(false);
    expect(getDbWorker()).toBe(fake.instances[0]);
    expect(isDbUsingMainThread()).toBe(false);
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('using main-thread engine'),
      expect.anything(),
    );

    // and the worker it kept is the one answering
    await dbClient.meta.put({ key: 'kept', updatedAt: 1 });
    expect(await dbClient.meta.get('kept')).toMatchObject({ key: 'kept' });
    warn.mockRestore();
  });

  it('still starts a new worker after a running one is stopped', async () => {
    terminateDbWorker();
    expect(fake.instances[0].terminated).toBe(true);
    await expect(initDbClient()).resolves.toMatchObject({ success: true });
    expect(fake.instances).toHaveLength(2);
    expect(getDbWorker()).toBe(fake.instances[1]);
    expect(isDbUsingMainThread()).toBe(false);
  });
});
