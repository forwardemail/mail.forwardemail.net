import { config } from '../config.js';
import { pgpPlaintextMayPersist } from './pgp-plaintext-policy';
import SyncWorker from '../workers/sync.worker.ts?worker&inline';
import { Local } from './storage.js';
import { readRecipientKeys } from './pgp-recipients';
import { initializeDatabase } from './db.js';
import { onDbWorkerChange, openDbPortForWorker } from './db-worker-client.js';
import { getAuthHeader } from './auth.ts';
import { createPendingRequests } from './pending-requests.js';
import { warn } from './logger.ts';
import { isDemoMode } from './demo-mode';
import { withDeadline } from './with-deadline';
import { isMemoryConstrained } from './memory-profile';
import { backendKindForAccount, getMailBackend } from '../backends';
import { RELAY_METHODS, toRelayedError } from '../backends/relay-reads';

let worker = null;
let workerReady = false;
let dbConnected = false;
// Account whose credentials were last handed to the worker. Tracked separately
// from `workerReady` so an account change re-inits even on a code path that
// forgot to call resetSyncWorkerReady(). Without credentials for the account a
// task names, the worker refuses the task rather than fetching as someone else.
let initializedAccount = null;

const pendingTasks = createPendingRequests();
const pendingRequests = createPendingRequests();
const progressHandlers = new Set();
const perfHandlers = new Set();
const taskCompleteHandlers = new Set();

const createWorker = () => new SyncWorker();

function getPgpPayload() {
  try {
    // SECURITY: Load account-specific PGP keys and passphrases
    const currentAcct = Local.get('email') || 'default';
    const rawKeys = Local.get(`pgp_keys_${currentAcct}`);
    const keys = rawKeys ? JSON.parse(rawKeys) : [];
    const rawPass = Local.get(`pgp_passphrases_${currentAcct}`);
    const passphrases = rawPass ? JSON.parse(rawPass) : {};
    // Pinned contact keys, which the worker checks signatures against
    const contactKeys = readRecipientKeys(currentAcct).map((k) => k.armored);
    return {
      account: currentAcct,
      keys: Array.isArray(keys) ? keys : [],
      passphrases: passphrases || {},
      contactKeys,
      persistPgpPlaintext: pgpPlaintextMayPersist(),
    };
  } catch {
    return { keys: [], passphrases: {}, contactKeys: [], persistPgpPlaintext: false };
  }
}

// The worker cannot call the Rust mail engine, so for an account whose
// backend lives in this window it asks here. Only the read methods are
// answered, and only on the backend of the account the worker named.
async function answerBackendRequest(target, data) {
  const reply = (body) => {
    try {
      target?.postMessage({ type: 'backendResponse', id: data.id, ...body });
    } catch (err) {
      warn('[sync-worker-client] could not answer a backend request', err);
    }
  };
  try {
    if (!RELAY_METHODS.includes(data.method)) throw new Error('Unknown backend request');
    const backend = getMailBackend(String(data.account || ''));
    if (!backend || !backend.isReady() || typeof backend[data.method] !== 'function') {
      throw new Error(`No credentials for account ${data.account || '(none)'}`);
    }
    const args = Array.isArray(data.args) ? data.args : [];
    reply({ result: await backend[data.method](...args) });
  } catch (err) {
    reply({ error: toRelayedError(err) });
  }
}

function handleMessage(event) {
  const data = event?.data || {};
  if (data.type === 'backendRequest') {
    void answerBackendRequest(event?.target || worker, data);
    return;
  }
  if (data.type === 'taskComplete') {
    pendingTasks.resolve(data.taskId, data);
    taskCompleteHandlers.forEach((handler) => {
      try {
        handler(data);
      } catch (err) {
        warn('[sync-worker-client] taskComplete handler failed', err);
      }
    });
    return;
  }
  if (data.type === 'taskError') {
    pendingTasks.reject(data.taskId, new Error(data.error || 'Task failed'));
    return;
  }
  if (data.type === 'requestComplete') {
    pendingRequests.resolve(data.requestId, data.result);
    return;
  }
  if (data.type === 'requestError') {
    pendingRequests.reject(data.requestId, new Error(data.error || 'Request failed'));
    return;
  }
  if (data.type === 'perf') {
    perfHandlers.forEach((handler) => handler(data));
    return;
  }
  if (data.type === 'dbStalled') {
    handleDbStalled();
    return;
  }
  if (data.type === 'progress' || data.stage) {
    progressHandlers.forEach((handler) => handler(data));
  }
}

function handleWorkerError(event) {
  const errorMsg = event?.message || 'Sync worker crashed';
  console.error('[sync-worker-client] Worker error:', errorMsg);

  // Reject all pending tasks/requests
  const error = new Error(errorMsg);
  pendingTasks.clear(error);
  pendingRequests.clear(error);

  // Reset state so next call recreates worker
  worker = null;
  workerReady = false;
  dbConnected = false;
}

/**
 * Give the sync worker a channel to the database: to the db worker, or to this
 * thread when the engine runs here (the fallback when the worker's IndexedDB
 * stalls).
 * @throws {Error} If the database cannot be started
 */
async function connectToDbWorker() {
  if (dbConnected || !worker) return;
  // Wait for the database to be up first. A channel opened to a worker still
  // starting goes dead if the start falls back to the main thread, and every
  // request the sync worker sends down it then waits out its timeout.
  try {
    await initializeDatabase();
  } catch (err) {
    throw new Error(`Failed to initialize database: ${err.message || 'Unknown error'}`);
  }
  // Starting the database announces it, and the listener below may have
  // connected while we waited.
  if (dbConnected || !worker) return;
  const port = openDbPortForWorker('sync');
  if (!port) throw new Error('Database not available for the sync worker');
  worker.postMessage({ type: 'connectDbPort' }, [port]);
  dbConnected = true;
}

const reconnectToDb = (reason) => {
  dbConnected = false;
  if (!worker) return;
  connectToDbWorker().catch((err) => {
    // Make the next ensureSyncWorkerReady() try the connection again.
    workerReady = false;
    warn(
      `[sync-worker-client] Reconnecting the sync worker to the database failed (${reason})`,
      err,
    );
  });
};

// The engine moved: a new db worker, or the main-thread fallback. The sync
// worker's channel to the old one is dead, so it gets a new one.
onDbWorkerChange(({ worker: dbWorker, useMainThread }) => {
  if (!useMainThread && !dbWorker) {
    // Torn down; the next start announces itself again.
    dbConnected = false;
    return;
  }
  reconnectToDb('database moved');
});

// The sync worker saw a database request go unanswered. Its channel may be
// dead for a reason this side missed; open a fresh one, at most this often.
const DB_STALL_RECONNECT_MS = 30_000;
let lastStallReconnect = 0;
function handleDbStalled() {
  const now = Date.now();
  if (now - lastStallReconnect < DB_STALL_RECONNECT_MS) return;
  lastStallReconnect = now;
  warn('[sync-worker-client] Sync worker database requests are stalling; reconnecting');
  reconnectToDb('requests stalled');
}

export async function ensureSyncWorkerReady() {
  if (isDemoMode()) return; // Don't spawn worker in demo mode
  const activeAccount = Local.get('email') || 'default';
  if (workerReady && worker && initializedAccount === activeAccount) return worker;
  if (!worker) {
    worker = createWorker();
    worker.onmessage = handleMessage;
    worker.onerror = handleWorkerError;
  }

  // An account on a custom IMAP server has no API header. The worker reads
  // its mail by asking this window (answerBackendRequest).
  const kind = backendKindForAccount(activeAccount);
  const authHeader = kind === 'imap' ? '' : getAuthHeader({ allowApiKey: true });
  if (kind === 'imap') {
    const backend = getMailBackend(activeAccount);
    if (!backend || !backend.isReady()) throw new Error('Missing credentials for sync worker');
  } else if (!authHeader) {
    throw new Error('Missing auth header for sync worker');
  }
  // Send the account this header belongs to. The worker files credentials per
  // account rather than keeping one "current" header, so a sync still running
  // for a switched-away account cannot start fetching as the new one.
  worker.postMessage({
    type: 'init',
    config: {
      apiBase: config.apiBase,
      account: activeAccount,
      authHeader,
      kind,
      memoryConstrained: isMemoryConstrained,
    },
  });
  initializedAccount = activeAccount;
  const pgpPayload = getPgpPayload();
  worker.postMessage({
    type: 'pgpKeys',
    ...pgpPayload,
  });

  // Connect to db worker
  await connectToDbWorker();

  // Decrypted PGP plaintext saved before it was kept off disk without App
  // Lock (imported late: the purge uses the stores, which import this file).
  void import('../stores/pgpPlaintextPurge')
    .then((m) => m.purgePgpPlaintextIfNeeded(activeAccount))
    .catch(() => {});

  workerReady = true;
  // A sync worker started again (after a crash or a recovery) has no channel
  // to the search worker yet.
  linkSearchWorker(worker).catch((err) => {
    warn('[sync-worker-client] Connecting the search worker failed', err);
  });
  return worker;
}

export function resetSyncWorkerReady() {
  workerReady = false;
  // The worker and its channel to the database outlive a switch. Opening a
  // second channel made the worker fail every write still on the first
  // ("Database worker reconnected"): bodies it had just fetched were not cached.
  initializedAccount = null;
  // Reject all pending tasks/requests from the previous account
  // so in-flight operations don't resolve after an account switch
  const error = new Error('Account switched');
  pendingTasks.clear(error);
  pendingRequests.clear(error);
}

/**
 * Drop an account's credentials from the worker. Call on sign-out/account
 * removal: the worker keeps auth per account so in-flight syncs finish under
 * their own identity, which means a signed-out account's header would otherwise
 * stay usable for the worker's lifetime.
 */
export function revokeSyncWorkerAuth(account) {
  if (!worker || !account) return;
  worker.postMessage({ type: 'revokeAuth', account });
  if (initializedAccount === account) initializedAccount = null;
}

// Default timeout for sync tasks (2 minutes)
const SYNC_TASK_TIMEOUT_MS = 120_000;

/**
 * Create a promise that rejects after timeout.
 * Clears the timer when the task settles to avoid stale timers.
 */
function withTimeout(promise, ms, taskId) {
  let timerId;
  const timeout = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      pendingTasks.reject(taskId, new Error(`Sync task timed out after ${ms}ms`));
      reject(new Error(`Sync task timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timerId));
}

export async function sendSyncTask(task, options = {}) {
  // In demo mode, skip the sync worker — return a no-op result
  // so callers like requestParsing fall through to their fallback path.
  if (isDemoMode()) {
    return { success: false, body: '', attachments: [] };
  }

  const instance = await ensureSyncWorkerReady();
  const taskId = `t-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const promise = pendingTasks.add(taskId);
  instance.postMessage({ type: 'task', taskId, task });

  const timeout = options.timeout ?? SYNC_TASK_TIMEOUT_MS;
  return withTimeout(promise, timeout, taskId);
}

const DEFAULT_WORKER_TIMEOUT = 30_000; // 30s — matches Remote.request default

export async function sendSyncRequest(
  action,
  payload = {},
  { timeout = DEFAULT_WORKER_TIMEOUT } = {},
) {
  // In demo mode, skip the sync worker entirely so the caller falls back
  // to Remote.request() which is intercepted by the demo data generator.
  if (isDemoMode()) {
    throw new Error('Demo mode: sync worker bypassed');
  }

  // The deadline covers getting the worker ready too: that step waits on the
  // database worker, which can stall after iOS suspends the app, and a stall
  // here held callers (the message list among them) past their own timeout,
  // before their fallback to a direct request could run.
  const startedAt = Date.now();
  const instance = timeout
    ? await withDeadline(ensureSyncWorkerReady(), timeout, `Sync worker for "${action}"`)
    : await ensureSyncWorkerReady();
  if (timeout) timeout = Math.max(1, timeout - (Date.now() - startedAt));
  const requestId = `r-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const promise = pendingRequests.add(requestId);
  instance.postMessage({ type: 'request', requestId, action, payload });

  if (!timeout) return promise;

  const timer = setTimeout(() => {
    pendingRequests.reject(
      requestId,
      new Error(`Sync worker request "${action}" timed out after ${timeout}ms`),
    );
  }, timeout);

  try {
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}

export function onSyncProgress(handler) {
  progressHandlers.add(handler);
  return () => {
    progressHandlers.delete(handler);
  };
}

export function onSyncPerf(handler) {
  perfHandlers.add(handler);
  return () => {
    perfHandlers.delete(handler);
  };
}

export function onSyncTaskComplete(handler) {
  taskCompleteHandlers.add(handler);
  return () => {
    taskCompleteHandlers.delete(handler);
  };
}

/**
 * Send the live optimistic changes (ids moved or deleted, pending read, star
 * and label changes) to the worker. Sync tasks also carry a snapshot taken
 * when they start, but a long metadata or backfill task can run for a minute,
 * and a change made in that time would be written back over by its later
 * pages without this.
 */
export function postOptimisticOverlay(overlay) {
  if (!worker) return;
  worker.postMessage({ type: 'optimisticOverlay', ...overlay });
}

export function refreshSyncWorkerPgpKeys() {
  if (!worker) return;
  const pgpPayload = getPgpPayload();
  worker.postMessage({
    type: 'pgpKeys',
    ...pgpPayload,
  });
}

/**
 * Request the worker to decrypt a PGP encrypted message
 * This allows the main thread to delegate PGP decryption to the worker
 *
 * @param {Object} options - Decryption options
 * @param {string} options.raw - The PGP encrypted message (armored)
 * @param {string} options.messageId - Message ID for tracking
 * @param {string} options.account - Account identifier
 * @returns {Promise<Object>} Decryption result with success, body, textContent, attachments
 */
export async function requestPgpDecryption({ raw, messageId, account }) {
  return sendSyncTask(
    {
      type: 'decryptMessage',
      raw,
      messageId,
      account,
    },
    { timeout: 30000 },
  );
}

/**
 * The armored PGP block in an inline-PGP or PGP/MIME message, for the system
 * gpg (desktop app) to decrypt.
 *
 * @param {string} raw
 * @returns {Promise<{success: boolean, block: string, error?: string}>}
 */
export async function requestPgpBlock(raw) {
  return sendSyncTask({ type: 'extractPgpBlock', raw }, { timeout: 30000 });
}

/**
 * What each of these private keys is, in their order (null for an unreadable
 * one), and whether it opens `raw`. The worker keeps none of them.
 *
 * @param {string[]} keys - Armored private keys
 * @param {string} [raw] - A message encrypted with PGP
 * @returns {Promise<{keys?: Array<{fingerprint: string, addresses: string[], opens: boolean}|null>, hiddenRecipients?: boolean}>}
 */
export async function describePgpKeys(keys, raw = '') {
  return sendSyncTask({ type: 'describePgpKeys', keys, raw }, { timeout: 30000 });
}

/**
 * Parse plaintext the system gpg decrypted into the reader's result.
 *
 * @param {Object} options
 * @param {string} options.plaintext
 * @param {boolean} [options.signed]
 * @param {Object|null} [options.signature]
 */
export async function requestParseDecrypted({ plaintext, signed = false, signature = null }) {
  return sendSyncTask({ type: 'parseDecrypted', plaintext, signed, signature }, { timeout: 30000 });
}

/**
 * Ask the worker to encrypt an outbound message to a set of recipient keys.
 *
 * @param {Object} options
 * @param {string} options.plaintext - The inner MIME tree to encrypt
 * @param {string[]} options.recipientKeys - Armored public keys
 * @param {boolean} [options.sign] - Also sign when a private key is unlocked
 * @param {string} [options.from] - The sender's address, to pick the key to sign with
 * @returns {Promise<any>} { success, armored, signed } or { success:false, reason, message }
 */
export async function requestPgpEncryption({ plaintext, recipientKeys, sign = true, from }) {
  return sendSyncTask(
    {
      type: 'encryptMessage',
      plaintext,
      recipientKeys,
      sign,
      from,
    },
    { timeout: 30000 },
  );
}

/**
 * Request a detached signature over a MIME entity, made with the unlocked
 * key for `from` (sync.worker.ts handleSignMessageTask).
 */
export async function requestPgpSignature({ plaintext, from }) {
  return sendSyncTask({ type: 'signMessage', plaintext, from }, { timeout: 30000 });
}

/**
 * Check the signature on a received multipart/signed message, given its raw
 * RFC 822 source (sync.worker.ts handleVerifySignedTask).
 */
export async function requestPgpSignatureCheck({ raw }) {
  return sendSyncTask({ type: 'verifySigned', raw }, { timeout: 30000 });
}

/**
 * Unlock a PGP key with a passphrase from the main thread
 * Called after user provides passphrase via modal
 *
 * @param {Object} options - Unlock options
 * @param {string} options.keyName - Name/identifier of the key
 * @param {string} [options.passphrase] - User-provided passphrase
 * @param {string} options.keyValue - The armored private key
 * @param {boolean} [options.remember] - Whether to remember passphrase
 * @param {boolean} [options.checkOnly] - If true, only check if key needs passphrase without unlocking
 * @param {string} [options.account] - The account the key is saved in; the one on screen when left out
 * @returns {Promise<any>} Result with success status and needsPassphrase flag
 */
export async function unlockPgpKey({
  keyName,
  passphrase,
  keyValue,
  remember = false,
  checkOnly = false,
  account = undefined,
}) {
  return sendSyncRequest('unlockPgpKey', {
    keyName,
    passphrase,
    keyValue,
    remember,
    checkOnly,
    account,
  });
}

/**
 * Request MIME parsing from worker (Phase 3 optimization)
 * This delegates all MIME parsing to the worker, removing PostalMime from main thread
 *
 * @param {Object} options - Parse options
 * @param {string} options.raw - Raw MIME message to parse
 * @param {Array} options.existingAttachments - Existing attachments to merge
 * @returns {Promise<Object>} Parsed result with body, textContent, attachments
 */
export async function requestParsing({ raw, existingAttachments = [] }) {
  return sendSyncTask(
    {
      type: 'parseRaw',
      raw,
      existingAttachments,
    },
    { timeout: 30000 },
  );
}

// The search worker the sync worker sends index updates to, and which sync
// worker and search worker the open channel joins. Either side can be
// replaced: an account switch starts a new search worker, and a crash or a
// database recovery starts a new sync worker, which has no channel at all.
// Without opening it again, mail synced from then on never reached the index.
let searchIndexClient = null;
let searchChannel = { worker: null, client: null };

function linkSearchWorker(instance) {
  const client = searchIndexClient;
  if (!instance || !client) return Promise.resolve();
  if (searchChannel.worker === instance && searchChannel.client === client) {
    return Promise.resolve();
  }
  const channel = new MessageChannel();
  instance.postMessage({ type: 'connectSearchPort' }, [channel.port1]);
  searchChannel = { worker: instance, client };
  return Promise.resolve(client.connectSyncPort(channel.port2)).catch((err) => {
    if (searchChannel.worker === instance && searchChannel.client === client) {
      searchChannel = { worker: null, client: null };
    }
    throw err;
  });
}

/**
 * Have the sync worker send its index updates to this search worker, now and
 * whenever the sync worker is started again. Resolves false when there is no
 * sync worker to connect (demo mode).
 */
export async function connectSyncSearchPort(searchWorkerClient) {
  if (!searchWorkerClient?.connectSyncPort) {
    throw new Error('Invalid search worker client');
  }
  searchIndexClient = searchWorkerClient;
  const instance = await ensureSyncWorkerReady();
  if (!instance) return false;
  await linkSearchWorker(instance);
  return true;
}

export function getSyncWorker() {
  return worker;
}

/**
 * Terminate sync worker and cleanup all pending tasks
 * Call during shutdown or HMR to prevent old code from running
 */
export function terminateSyncWorker() {
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // Ignore termination errors
    }
    worker = null;
  }
  workerReady = false;
  dbConnected = false;
  // Reject all pending tasks/requests
  pendingTasks.clear(new Error('Worker terminated'));
  pendingRequests.clear(new Error('Worker terminated'));
  // The progress and perf handlers belong to the page: they stay for the worker
  // a database recovery starts next, as the task handlers do.
}

// HMR cleanup - terminate worker when module is replaced during development
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    terminateSyncWorker();
  });
}
