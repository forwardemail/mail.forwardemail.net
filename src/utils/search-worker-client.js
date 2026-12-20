import { initializeDatabase } from './db.js';
import { onDbWorkerChange, openDbPortForWorker } from './db-worker-client.js';
import SearchWorker from '../workers/search.worker.ts?worker&inline';
import { createPendingRequests } from './pending-requests.js';
import { isMemoryConstrained } from './memory-profile';

const createWorker = () => new SearchWorker();

export class SearchWorkerClient {
  constructor() {
    this.worker = createWorker();
    this.requests = createPendingRequests();
    this.counter = 0;
    this.dbConnected = false;
    this.dbConnectionPromise = null;
    // Bumped each time the database moves, so a connection started before the
    // move does not mark the new one as made.
    this.dbGeneration = 0;

    this.worker.onmessage = (event) => {
      const { id, ok, result, error } = event.data || {};
      if (!id) return;
      if (ok) this.requests.resolve(id, result);
      else this.requests.reject(id, new Error(error || 'Search worker error'));
    };

    this.worker.onerror = (event) => {
      const errorMsg = event?.message || 'Search worker crashed';
      console.error('[SearchWorkerClient] Worker error:', errorMsg);
      this.requests.clear(new Error(errorMsg));
    };

    // The engine moved: a new db worker, or the main-thread fallback. The port
    // to the old one is dead, so open a new one.
    this.stopWatchingDbWorker = onDbWorkerChange(({ worker, useMainThread }) => {
      this.dbConnected = false;
      this.dbGeneration += 1;
      if (!useMainThread && !worker) return;
      this.dbConnectionPromise = this.connectToDbWorker().catch((err) => {
        // Shut down while reconnecting (an account switch): nothing failed.
        if (this.terminated) return;
        console.error('[SearchWorkerClient] Reconnecting to the database failed:', err);
      });
    });

    // Connect to db worker via MessageChannel (store promise for awaiting)
    this.dbConnectionPromise = this.connectToDbWorker();
    // ensureDbConnected() reports a failure to whoever waits on it. A worker
    // ended before anything waited (an account switch right after it started)
    // must not leave the rejection unhandled.
    this.dbConnectionPromise.catch(() => {});
  }

  /**
   * Give the search worker a channel to the database: to the db worker, or to
   * the main thread when the engine runs there.
   * @throws {Error} If the database cannot be started
   */
  async connectToDbWorker() {
    // Wait for the database to be up, so the channel never goes to a worker
    // that is still starting and may be replaced by the main-thread fallback.
    try {
      await initializeDatabase();
    } catch (err) {
      throw new Error(
        `[SearchWorkerClient] Failed to initialize the database: ${err.message || 'Unknown error'}`,
      );
    }
    // Starting the database announces it, and the change listener may already
    // have opened a port while we waited.
    if (this.dbConnected) return;
    const generation = this.dbGeneration;
    const port = openDbPortForWorker('search');
    if (!port) throw new Error('[SearchWorkerClient] Database not available');
    await this.send('connectDbPort', {}, [port]);
    if (generation === this.dbGeneration) this.dbConnected = true;
  }

  /**
   * Ensure db connection is ready before operations
   */
  async ensureDbConnected() {
    if (this.dbConnected) return;
    if (this.dbConnectionPromise) {
      await this.dbConnectionPromise;
    }
  }

  send(action, payload = {}, transfer = []) {
    // A terminated worker never answers, so a request to it would wait forever.
    if (this.terminated) return Promise.reject(new Error('Search worker terminated'));
    const id = ++this.counter;
    const promise = this.requests.add(id);
    this.worker.postMessage({ id, action, payload }, transfer);
    return promise;
  }

  async init(account, includeBody) {
    await this.ensureDbConnected();
    return this.send('init', { account, includeBody, lite: isMemoryConstrained });
  }

  index(payload) {
    return this.send('index', payload);
  }

  remove(payload) {
    return this.send('remove', payload);
  }

  search(payload) {
    return this.send('search', payload);
  }

  rebuildFromCache(payload) {
    return this.send('rebuildFromCache', payload);
  }

  getStats(payload) {
    return this.send('getStats', payload);
  }

  // Write any index changes still waiting on the debounce.
  flush() {
    return this.send('flush', {});
  }

  // Forget a signed-out account's index; resolves once a write of it already
  // under way has landed, so the caller can delete its cache after.
  dropAccount(account) {
    return this.send('dropAccount', { account });
  }

  getHealth(payload) {
    return this.send('getHealth', payload);
  }

  syncMissingMessages(payload) {
    return this.send('syncMissingMessages', payload);
  }

  // Connect a MessagePort for sync worker communication
  connectSyncPort(port) {
    return this.send('connectSyncPort', {}, [port]);
  }

  // Get the underlying worker for direct MessageChannel setup
  getWorker() {
    return this.worker;
  }

  terminate() {
    this.terminated = true;
    this.stopWatchingDbWorker?.();
    this.worker?.terminate?.();
    this.requests.clear(new Error('Search worker terminated'));
  }
}
