import { writable, derived } from 'svelte/store';
import { accountKey } from './sync-helpers.ts';
import { pickFoldersForScope, getSyncSettings } from './sync-settings.js';
import { syncProgress } from '../stores/mailboxActions';
import {
  sendSyncTask,
  onSyncProgress,
  resetSyncWorkerReady,
  connectSyncSearchPort,
} from './sync-worker-client.js';
import { warn } from './logger.ts';
import { getPendingDeleteIds, getPendingFlagMutations, mailboxStore } from '../stores/mailboxStore';
import { Local } from './storage.js';
import { i18n } from './i18n';
import { nextBackfillDecision } from '../workers/sync-pure.ts';
import { NEW_MAIL_BODY_LIMIT, mergeNewMailIds, warmsNewMail } from './new-mail-bodies.ts';
import { recordSyncTask } from './background-timing.ts';

// The search worker the sync worker was last given a channel to.
let connectedSearchClient = null;

const status = writable({
  running: false,
  paused: false,
  current: null,
  queue: [],
  account: null,
  message: '',
});

const progressMap = writable(new Map());

export const syncStatus = derived([status, progressMap], ([$status, $progress]) => ({
  ...$status,
  progress: $progress,
}));

export const syncSummary = derived([status, progressMap], ([$status, $progress]) => {
  if ($status.paused) return i18n.t('ui.messages.sync.paused');
  if (!$status.running && !$status.queue.length) return i18n.t('ui.messages.sync.synced');
  const current = $status.current;
  if (!current) return i18n.t('ui.messages.sync.syncing');
  const entry = $progress.get(current.folder);
  const folder = current.folder;
  if (!entry) return i18n.t('ui.messages.sync.syncingFolder', { folder });
  if (entry.stage === 'metadata') {
    return i18n.t('ui.messages.sync.syncingHeaders', {
      folder,
      current: entry.fetched || 0,
      total: entry.target || '…',
    });
  }
  if (entry.stage === 'bodies') {
    return i18n.t('ui.messages.sync.downloadingBodies', {
      current: entry.completed || 0,
      total: entry.total || entry.target || '…',
    });
  }
  return i18n.t('ui.messages.sync.syncingFolder', { folder });
});

let queue = [];
// The task being run, with its account, or null.
let inFlight = null;
let currentAccount = null;
// The folder the user has open. Its backfill batches go ahead of other
// folders' backfills, so its older mail fills in first.
let openFolder = null;
// Consecutive zero-progress backfill batches seen, PER FOLDER — used to cap the
// backfill re-queue loop (see nextBackfillDecision). Reset on progress, done, or
// error. This must be per-folder: a single shared counter let one folder's
// exhausted (empty) batches stop a different folder's backfill mid-history, so
// historical backfill effectively only completed for the Inbox. Keyed by folder
// path; entries are dropped when a folder finishes (no requeue).
const backfillNoProgressStreakByFolder = new Map();
const queuedKeys = new Set();
const buildQueueKey = (task) => `${task.type}:${task.folder}`;
// Max look-ahead bodies warmed per prefetch request. Small on purpose: a tight
// worklist drains fast so it never meaningfully contends with a foreground open.
const PREFETCH_LIMIT = 8;
// Settings > Storage > Body Prefetch (device setting, on unless turned off)
const bodyPrefetchEnabled = () => Local.get('cache_prefetch_enabled') !== 'false';
const knownFolders = () => {
  let folders = [];
  try {
    const store = mailboxStore?.state?.folders;
    if (store?.subscribe) store.subscribe((value) => (folders = value || []))();
  } catch {
    folders = [];
  }
  return folders;
};
// When each task was queued, for the background timing diagnostic
const queuedAt = new WeakMap();
const pushTask = (task) => {
  const key = buildQueueKey(task);
  if (queuedKeys.has(key)) return false;
  queuedAt.set(task, Date.now());
  queue.push(task);
  queuedKeys.add(key);
  return true;
};
const unshiftTask = (task) => {
  const key = buildQueueKey(task);
  if (queuedKeys.has(key)) return false;
  queuedAt.set(task, Date.now());
  queue.unshift(task);
  queuedKeys.add(key);
  return true;
};
// Take a task off the queue so it can be queued again elsewhere.
const takeTask = (key) => {
  const task = queue.find((t) => buildQueueKey(t) === key);
  if (!task) return null;
  queue = queue.filter((t) => t !== task);
  queuedKeys.delete(key);
  return task;
};
// The open folder's backfill goes ahead of other backfills; the rest wait at
// the back, behind any other queued work.
const queueBackfill = (task) => {
  if (task.folder !== openFolder) return pushTask(task);
  const key = buildQueueKey(task);
  if (queuedKeys.has(key)) return false;
  const at = queue.findIndex((t) => t.type === 'backfill');
  queue.splice(at < 0 ? queue.length : at, 0, task);
  queuedKeys.add(key);
  return true;
};
onSyncProgress((data) => {
  updateProgress(data.folder, {
    stage: data.stage || data.type,
    fetched: data.fetched,
    inserted: data.inserted,
    updated: data.updated,
    lastUID: data.lastUID,
    target: data.target,
    completed: data.completed,
    total: data.total,
  });
  // Update the global sync progress store
  const stage = data.stage || data.type;
  const current =
    stage === 'bodies'
      ? data.completed || 0
      : stage === 'backfill' && Number.isFinite(data.walked)
        ? data.walked
        : data.fetched || 0;
  const total = data.total || data.target || 0;
  syncProgress.update((p) => ({
    ...p,
    stage,
    folder: data.folder,
    current,
    total,
    message:
      stage === 'bodies'
        ? i18n.t('ui.messages.sync.downloadingFolder', { folder: data.folder, current, total })
        : stage === 'backfill' && total
          ? i18n.t('ui.messages.sync.syncingOf', {
              folder: data.folder,
              current: current.toLocaleString(),
              total: total.toLocaleString(),
            })
          : total
            ? i18n.t('ui.messages.sync.syncingFolderProgress', {
                folder: data.folder,
                current,
                total,
              })
            : i18n.t('ui.messages.sync.syncingFolderCount', { folder: data.folder, current }),
  }));
});

function setStatus(partial) {
  status.update((s) => ({ ...s, ...partial }));
}

function updateProgress(folder, payload) {
  progressMap.update((map) => {
    const next = new Map(map);
    next.set(folder, { ...(next.get(folder) || {}), ...payload });
    return next;
  });
}

// How long after sync changes a folder's newest messages to fetch the server
// folder counts again. Sync tasks come in bursts; one fetch covers them.
const FOLDER_COUNT_REFRESH_MS = 2000;
let folderCountRefreshTimer = null;

// Sync wrote to a folder's cache. Badges come from the server's counts (see
// folder-unread.ts), so older history filling in changes nothing. When the
// newest messages changed (new mail, mail read elsewhere), fetch the counts
// again shortly.
function noteFolderSynced(account, folder, result, { newest = false } = {}) {
  if (!account || !folder || !(result?.inserted || result?.updated)) return;
  if (!newest) return;
  if (folderCountRefreshTimer) clearTimeout(folderCountRefreshTimer);
  folderCountRefreshTimer = setTimeout(() => {
    folderCountRefreshTimer = null;
    if ((Local.get('email') || 'default') !== account) return;
    Promise.resolve(mailboxStore.actions.loadFolders?.({ force: true })).catch(() => {});
  }, FOLDER_COUNT_REFRESH_MS);
}

async function runTask(task) {
  const settings = getSyncSettings();
  const account = currentAccount;
  if (task.type === 'metadata') {
    const result = await sendSyncTask(
      {
        ...task,
        account: currentAccount,
        pageSize: task.pageSize || settings.pageSize || 50,
        maxMessages: task.maxMessages || settings.maxHeaders,
        pendingDeleteIds: getPendingDeleteIds(),
        pendingFlagMutations: getPendingFlagMutations?.() || {},
      },
      { timeout: 120_000 },
    );
    noteFolderSynced(account, task.folder, result, { newest: true });
    if (task.newMail) queueNewMailBodies(account, task.folder, result?.newUnreadIds);
    if (task.wantBodies) {
      unshiftTask({
        type: 'bodies',
        folder: task.folder,
        bodyLimit: settings.bodyLimit,
        maxMessages: task.maxMessages || settings.maxHeaders,
      });
    }
    // Forward sync just stopped at the sync_max_headers cap. Schedule a
    // low-priority backfill so older history fills in over time. It sits
    // behind any other queued work (the open folder's only ahead of other
    // backfills), and is re-enqueued in small batches so the queue
    // interleaves naturally with user-triggered tasks (folder switch, manual
    // refresh).
    queueBackfill({
      type: 'backfill',
      folder: task.folder,
      pageSize: task.pageSize || settings.pageSize || 50,
    });
  } else if (task.type === 'backfill') {
    let result;
    try {
      result = await sendSyncTask(
        {
          ...task,
          account: currentAccount,
          pageSize: task.pageSize || settings.pageSize || 50,
          pendingDeleteIds: getPendingDeleteIds(),
          pendingFlagMutations: getPendingFlagMutations?.() || {},
        },
        { timeout: 120_000 },
      );
    } catch (err) {
      // Backfill is best-effort. On error, don't loop — let the next
      // metadata sync (folder switch, manual refresh) re-trigger it.
      // (an account switch cancels it on purpose: nothing went wrong)
      if (err?.message !== 'Account switched') warn('[sync-controller] backfill task failed', err);
      backfillNoProgressStreakByFolder.delete(task.folder);
      return;
    }
    noteFolderSynced(account, task.folder, result);
    // Messages the backfill found gone from the server are already out of the
    // cache and search; take them off the list on screen too.
    if (result?.prunedIds?.length) {
      Promise.resolve(
        mailboxStore.actions.removeRemoteMessages?.({
          account,
          folder: task.folder,
          ids: result.prunedIds,
        }),
      ).catch(() => {});
    }
    // Re-queue the next batch only while the worker reports !done AND batches
    // keep making progress. nextBackfillDecision caps consecutive zero-page
    // batches so a misbehaving worker can't spin the queue forever. Queuing it
    // behind other work ensures any user-triggered work queued during this
    // batch (a folder the user opened) runs first.
    const folderStreak = backfillNoProgressStreakByFolder.get(task.folder) || 0;
    const decision = nextBackfillDecision(result, folderStreak);
    if (decision.requeue) {
      backfillNoProgressStreakByFolder.set(task.folder, decision.noProgressStreak);
      queueBackfill({
        type: 'backfill',
        folder: task.folder,
        pageSize: task.pageSize || settings.pageSize || 50,
      });
    } else {
      // Folder finished (done or capped) — drop its counter so it doesn't leak.
      backfillNoProgressStreakByFolder.delete(task.folder);
    }
  } else if (task.type === 'bodies') {
    await sendSyncTask(
      {
        ...task,
        account: currentAccount,
        limit: task.bodyLimit || settings.bodyLimit,
        maxMessages: task.maxMessages || settings.maxHeaders,
      },
      { timeout: 60000 },
    );
  } else if (task.type === 'newMail') {
    await sendSyncTask(
      {
        ...task,
        account: currentAccount,
        limit: Math.min(task.messageIds?.length || NEW_MAIL_BODY_LIMIT, NEW_MAIL_BODY_LIMIT),
      },
      { timeout: 60000 },
    );
  } else if (task.type === 'prefetch') {
    // ID-targeted look-ahead body warm. limit is bounded by the id count so the
    // worker never fans out beyond what we asked for.
    await sendSyncTask(
      {
        ...task,
        account: currentAccount,
        limit: Math.min(task.messageIds?.length || PREFETCH_LIMIT, PREFETCH_LIMIT),
      },
      { timeout: 60000 },
    );
  }
}

async function pump() {
  if (inFlight) return;
  const currentStatus = getStatusSnapshot();
  if (currentStatus.paused) return;
  if (!queue.length) {
    setStatus({ running: false, current: null, message: queue.length ? 'Waiting' : 'Idle' });
    // Sync complete - update progress store
    syncProgress.update((p) => {
      if (p.active) {
        return { active: false, stage: '', folder: '', current: 0, total: 0, message: '' };
      }
      return p;
    });
    return;
  }

  const task = queue.shift();
  const taskAccount = currentAccount;
  queuedKeys.delete(buildQueueKey(task));
  // Prefetch is a silent look-ahead: it must not flip the sync status to
  // "running" or paint "Syncing…" in the progress UI on every selection.
  const silent = task.type === 'prefetch' || task.type === 'newMail';
  if (silent) {
    setStatus({ queue: [...queue] });
  } else {
    setStatus({ running: true, current: task, queue: [...queue] });

    // Update progress with current task
    syncProgress.update((p) => ({
      ...p,
      folder: task.folder,
      stage: task.type,
      message: i18n.t('ui.messages.sync.syncingFolderEllipsis', { folder: task.folder }),
    }));
  }

  inFlight = { ...task, account: taskAccount };
  const startedAt = Date.now();
  try {
    await runTask(task);
  } catch (err) {
    // Suppress expected errors from account switches
    if (err?.message !== 'Account switched') {
      warn('[sync-controller] task failed', err);
    }
  } finally {
    inFlight = null;
    recordSyncTask({
      type: task.type,
      waitMs: startedAt - (queuedAt.get(task) ?? startedAt),
      runMs: Date.now() - startedAt,
    });
  }
  // The account changed while the task ran. The old queue was dropped by the
  // switch, and whatever is queued now belongs to the new account; its pump
  // returned early because this task was still running, so start it here.
  if (currentAccount !== taskAccount) {
    setStatus({ running: false, current: null, queue: [...queue] });
    if (queue.length) setTimeout(pump, 30);
    return;
  }
  setStatus(silent ? { queue: [...queue] } : { running: false, current: null, queue: [...queue] });
  setTimeout(pump, 30); // yield to UI
}

function getStatusSnapshot() {
  let snapshot;
  status.subscribe((s) => {
    snapshot = s;
  })();
  return snapshot;
}

function prioritizeFolders(folders = []) {
  if (!folders?.length) return [];
  const inboxFirst = [...folders];
  inboxFirst.sort((a, b) => {
    const aPath = (a.path || a.name || '').toUpperCase();
    const bPath = (b.path || b.name || '').toUpperCase();
    if (aPath === 'INBOX') return -1;
    if (bPath === 'INBOX') return 1;
    return aPath.localeCompare(bPath);
  });
  return inboxFirst;
}

export function startInitialSync(account, folders = [], options = {}) {
  const normalizedAccount = accountKey(account);
  const resetQueue = currentAccount && currentAccount !== normalizedAccount;
  currentAccount = normalizedAccount;
  if (resetQueue) {
    queue = [];
    queuedKeys.clear();
    openFolder = null;
    progressMap.set(new Map());
    resetSyncWorkerReady();
  }
  const settings = getSyncSettings();
  const scopedFolders = pickFoldersForScope(folders, settings.scope);
  const targets = prioritizeFolders(scopedFolders);

  const tasks = targets.map((f) => ({
    type: 'metadata',
    folder: f.path || f.name,
    pageSize: options.pageSize || 50,
    maxMessages: options.maxMessages || settings.maxHeaders,
    wantBodies: options.wantBodies || false,
  }));

  tasks.forEach((task) => pushTask(task));
  // The folder on screen (the account's current folder after a switch) syncs
  // first.
  if (options.folder) bumpFolder(options.folder);
  setStatus({ account: currentAccount, queue: [...queue] });

  // Update sync progress store and show toast
  if (tasks.length > 0) {
    syncProgress.set({
      active: true,
      stage: 'metadata',
      folder: tasks[0]?.folder || '',
      current: 0,
      total: tasks.length,
      message: i18n.t('ui.messages.sync.starting'),
    });
  }

  pump();
}

export function queueBodiesForFolder(folder, account, opts = {}) {
  const settings = getSyncSettings();
  const normalizedAccount = accountKey(account || currentAccount);
  if (currentAccount && currentAccount !== normalizedAccount) {
    queue = [];
    queuedKeys.clear();
    progressMap.set(new Map());
    resetSyncWorkerReady();
  }
  currentAccount = normalizedAccount;
  if (!folder) return;
  pushTask({
    type: 'bodies',
    folder,
    bodyLimit: opts.bodyLimit || settings.bodyLimit,
    maxMessages: opts.maxMessages || settings.maxHeaders,
  });
  setStatus({ account: currentAccount, queue: [...queue] });
  pump();
}

/**
 * Warm the bodies of specific messages the user is likely to open next
 * (adjacent rows, viewport, hover). ID-targeted and silent: it never drives the
 * sync status UI and writes only to db.messageBodies, so the foreground reader
 * later finds a warm cache entry instead of doing a cold network fetch.
 *
 * Replace-on-navigate: each call drops any still-queued prefetch task so the
 * newest navigation target wins (the type:folder dedup key would otherwise
 * silently drop the second request). Any already-in-flight prefetch is tiny and
 * just finishes. Triggered only from imperative selection/scroll/hover handlers
 * — never a reactive $effect — to avoid the select→load→effect→select loop that
 * disabled the original prefetch.
 */
export function prefetchMessages(folder, account, ids = []) {
  if (!folder) return;
  const messageIds = (Array.isArray(ids) ? ids : []).filter(Boolean).slice(0, PREFETCH_LIMIT);
  if (!messageIds.length) return;

  const normalizedAccount = accountKey(account || currentAccount);
  // Don't seed a stale account's queue; account switches reset the queue elsewhere.
  if (currentAccount && currentAccount !== normalizedAccount) return;
  currentAccount = normalizedAccount;

  // Drop any pending (not-yet-started) prefetch task so the latest target wins.
  queue = queue.filter((t) => {
    if (t.type === 'prefetch') {
      queuedKeys.delete(buildQueueKey(t));
      return false;
    }
    return true;
  });

  // Front of queue: prefetch is time-sensitive (the user is looking at this list
  // now) and small, so it runs ahead of low-priority backfill.
  unshiftTask({ type: 'prefetch', folder, account: normalizedAccount, messageIds });
  setStatus({ queue: [...queue] });
  pump();
}

// Sync a folder next: its metadata goes to the front of the queue (moving a
// copy already queued; one already running is left alone) and its backfill
// ahead of other folders' backfills. Only the latest folder keeps the backfill
// priority, so switching folders quickly neither duplicates work nor holds
// other folders back for good. With `metadata` false only the backfill moves.
function bumpFolder(folder, { metadata = true } = {}) {
  openFolder = folder;
  const backfill = takeTask(buildQueueKey({ type: 'backfill', folder }));
  if (backfill) queueBackfill(backfill);
  if (!metadata) return Boolean(backfill);
  if (
    inFlight?.account === currentAccount &&
    inFlight.type === 'metadata' &&
    inFlight.folder === folder
  ) {
    return true;
  }
  const settings = getSyncSettings();
  unshiftTask(
    takeTask(buildQueueKey({ type: 'metadata', folder })) || {
      type: 'metadata',
      folder,
      pageSize: settings.pageSize || 50,
      maxMessages: settings.maxHeaders,
      wantBodies: false,
    },
  );
  return true;
}

/**
 * The user opened a folder: sync it next. A task already running finishes its
 * batch first; "Syncing <folder>" shows the folder once its sync starts.
 * `metadata: false` is for a folder whose list the WebSocket kept current: its
 * first page is not asked for again, but its backfill still goes first.
 * @param {string} folder
 * @param {string} [account]
 * @param {{ metadata?: boolean }} [options]
 */
export function syncFolderOnDemand(folder, account, options = {}) {
  // Only the account being synced. Before sync starts, or while it still runs
  // for the account switched away from, startInitialSync puts the open folder
  // first when it starts the account.
  if (!folder || !currentAccount || accountKey(account || currentAccount) !== currentAccount) {
    return;
  }
  if (!bumpFolder(folder, options)) return;
  setStatus({ queue: [...queue] });
  syncProgress.update((p) => ({ ...p, active: true }));
  pump();
}

/**
 * Metadata sync for a folder another client just changed. It goes to the
 * front of the queue, ahead of queued backfill (moving a copy already queued
 * further back), and ignores the sync scope: the scope limits background
 * sync, not a change the user is waiting to see.
 */
export function syncFolderForEvent(account, folder) {
  const folderPath = typeof folder === 'string' ? folder : folder?.path || folder?.name;
  if (!folderPath || typeof folderPath !== 'string') return;
  const settings = getSyncSettings();
  const normalizedAccount = accountKey(account || currentAccount);
  if (currentAccount && currentAccount !== normalizedAccount) {
    queue = [];
    queuedKeys.clear();
    progressMap.set(new Map());
    resetSyncWorkerReady();
  }
  currentAccount = normalizedAccount;

  const queued = takeTask(buildQueueKey({ type: 'metadata', folder: folderPath }));
  unshiftTask({
    ...(queued || {
      type: 'metadata',
      folder: folderPath,
      pageSize: settings.pageSize || 50,
      maxMessages: settings.maxHeaders,
      wantBodies: false,
    }),
    // The unread messages this pass adds are downloaded next
    newMail: true,
  });
  setStatus({ account: currentAccount, queue: [...queue] });
  pump();
}

/**
 * Download the bodies of messages a new-mail sync just added, so the one a
 * notification points at opens from the cache. Silent, like prefetch, and
 * one task per folder: ids from later events join the one still waiting.
 */
function queueNewMailBodies(account, folder, ids) {
  if (!Array.isArray(ids) || !ids.length || !folder) return;
  if (account !== currentAccount || !bodyPrefetchEnabled()) return;
  if (!warmsNewMail(folder, knownFolders())) return;
  const waiting = takeTask(buildQueueKey({ type: 'newMail', folder }));
  // Next, ahead of background sync of other folders: someone was just told
  // about this mail. It is small, and what the user asks for later (opening
  // a folder, a selection's prefetch) still goes in front of it.
  unshiftTask({
    type: 'newMail',
    folder,
    account,
    messageIds: mergeNewMailIds(waiting?.messageIds, ids),
  });
  setStatus({ queue: [...queue] });
}

export function pauseSync() {
  setStatus({ paused: true, running: false });
}

export function resumeSync() {
  setStatus({ paused: false });
  setTimeout(pump, 0);
}

/**
 * Connect the sync worker to the search worker via MessageChannel.
 * This allows sync worker to push index updates directly to the search worker.
 * @param {SearchWorkerClient} searchWorkerClient - The search worker client instance
 */
export async function connectSearchWorker(searchWorkerClient) {
  // Connected once per search worker, not once per session: an account switch
  // starts a new one, and a flag that stayed set left it with no channel, so
  // nothing the sync worker fetched for the new account was ever indexed.
  if (searchWorkerClient && searchWorkerClient === connectedSearchClient) return true;

  try {
    const connected = await connectSyncSearchPort(searchWorkerClient);
    if (connected === false) return false;
    connectedSearchClient = searchWorkerClient;
    return true;
  } catch (err) {
    warn('[sync-controller] Failed to connect search worker', err);
    return false;
  }
}
