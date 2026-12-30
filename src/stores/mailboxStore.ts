import { writable, get } from 'svelte/store';
import Dexie from 'dexie';
import { getLayoutWidth } from '../utils/viewport-guard';
import { withDeadline } from '../utils/with-deadline';

// The message and folder cache is local, so a healthy read takes milliseconds.
// After iOS suspends or kills the web process, IndexedDB can stop answering
// without failing; waiting on it then held the list on its loading skeleton
// for good. Past this deadline the cache is skipped and the network used.
const CACHE_READ_DEADLINE_MS = 4000;
import { DemoBackend, getMailBackend, requireMailBackend } from '../backends';
import { parseImapMessageId } from '../backends/imap-mapping';
import type { IdRemap } from '../backends/types';
import { ensureInboxWatch } from '../backends/imap-watch';
import { capabilitiesFor } from '../backends/capabilities';
import { hasMorePages } from '../utils/pagination.js';
import { parseSearchQuery } from '../utils/search-query';
import { isDemoBlockedError, isDemoMode } from '../utils/demo-mode';
import { db } from '../utils/db';
import { Local } from '../utils/storage';
import { i18n } from '../utils/i18n';
import { searchStore } from './searchStore';
import { cacheManager } from '../utils/cache-manager';
import { normalizeSubject, parseReferences } from '../utils/threading';
import { configureMoveUndo, forgetUndo, noteMoved, type UndoBatch } from '../utils/undo-move';
import { formatFriendlyDate } from '../utils/date';
import { normalizeMessageForCache, getMessageApiId } from '../utils/sync-helpers';
import { cacheSentRecipients } from '../utils/contact-cache';
import {
  accountOfMessage,
  assertAccountScoped,
  normalizeAccount,
  sameAccount,
  sameMessage,
} from '../utils/account-scope';
import { unifiedRowKey } from '../utils/unified-inbox';
import { getSyncSettings } from '../utils/sync-settings';
import {
  sendSyncRequest,
  onSyncTaskComplete,
  postOptimisticOverlay,
} from '../utils/sync-worker-client.js';
import { createPerfTracer } from '../utils/perf-logger.ts';
import { memoize } from '../utils/store-utils.ts';
import { getEffectiveSettingValue } from './settingsStore';
import { normalizeReaderAdvance } from '../utils/reader-advance';
import { sortMessages, normalizeSortDate, getMessageUidValue } from '../utils/message-sort.ts';
import { compareBy, normalizeSortOrder } from '../utils/sort-order';
import { decodeMimeHeader } from '../utils/mime-utils.js';
import { validateFolderName } from '../utils/folder-validation.ts';
import { detectJunkFolder } from '../utils/junk-folder';
import {
  queueMutation,
  getQueuedMessageIds,
  getQueuedMoves,
  mutationQueueCount,
} from '../utils/mutation-queue';
import { hasServerLabels } from '../workers/sync-pure';
import { nextCandidate } from '../svelte/mailbox/utils/mailbox-helpers.js';
import { selectedConversation } from './mailboxActions';
import {
  folders,
  otherAccountFolders,
  selectedFolder,
  expandedFolders,
  folderContextMenu,
  folderOperationInProgress,
} from './folderStore';
import {
  messages,
  selectedMessage,
  searchResults,
  searchActive,
  searching,
  loading,
  page,
  hasNextPage,
  messageBody,
  attachments,
  messageLoading,
  filteredMessages,
  listOverride,
  listAccounts,
  searchFailedAccounts,
  setAnsweredFlagHook,
} from './messageStore';
import {
  threadingEnabled,
  sidebarOpen,
  showFilters,
  sortOrder,
  SORT_ORDER_KEY,
  query,
  unreadOnly,
  hasAttachmentsOnly,
  filterByLabel,
  starredOnly,
} from './viewStore';
import {
  selectedConversationIds,
  selectedConversationCount,
  filteredConversations,
  replyTargets,
  replyMessageIndex,
} from './conversationStore';
import { effectiveLayoutMode } from './settingsStore';
import { normalizeLayoutMode } from './settingsRegistry';
import { warn } from '../utils/logger.ts';
import { folderMessageCache } from './folder-message-cache';
import { isOnline } from '../utils/network-status';
import { getAuthHeader } from '../utils/auth';
import { noteLightweightListResponse } from '../utils/api-capabilities';
import { listFreshness } from '../utils/list-freshness';
import {
  isValidDexieKeyFallback,
  coerceLabelList,
  mergeMessagePages,
  mergeMissingLabels,
  mergeMissingAddressFields,
  resolveHasMoreAfterFetch,
  isNoContentResponse,
  extractMessageList,
  collectFolderMessages,
  mapServerMessage,
  sortParamForOrder,
  buildMessageListRequestKey,
  buildMessageListParams,
  getNonLightweightRetryParams,
  shouldKeepCacheOnEmpty,
  computePrunedIds,
  isStaleListRequest,
  mergeHeadPage,
  keepScrolledPages,
  getMessageKey,
  matchesRemoteMessage,
  applyRemoteFlagChange,
  applyRemoteLabelChange,
  sameFolderPath,
  revertFlagChange,
  reuseUnchangedRows,
  sameReplyIndex,
} from './mailbox-store-helpers';
import {
  createPendingDeleteTracker,
  createPendingFlagTracker,
  createPendingInsertTracker,
  PENDING_DELETE_SETTLE_GRACE,
  PENDING_DELETE_TTL,
} from './optimistic-trackers';
import {
  createUnreadDeltas,
  isCompleteUnreadListing,
  needsUnreadReconcile,
  planUnreadReconcile,
  RECONCILE_PAGE_SIZE,
} from './folder-unread';
import type { Loose } from '../types/loose';

// Folders that are always protected from rename/delete
const ALWAYS_PROTECTED = new Set(['INBOX', 'OUTBOX']);

const EXPANDED_FOLDERS_KEY = 'folder_expansion_state';
const FOLDERS_CACHE_TTL = 15000;
const folderLoadState = new Map();

// Folder badges are the server's unread count plus changes made here that it
// does not count yet; see folder-unread.ts.
// The store fills these in: recount the badges when a change is noted, and
// fetch fresh server counts once one settles. A folder list requested while a
// change was on its way may or may not include it; one requested after it
// settled does.
const unreadDeltaHooks = {
  noted: (_account: string) => {},
  settled: (_account: string) => {},
};
const unreadDeltas = createUnreadDeltas({
  samePath: sameFolderPath,
  onChange: (event, account) => unreadDeltaHooks[event](account),
});
// When each folder's cached read state was last checked against the server,
// and the folders being checked right now.
const UNREAD_RECONCILE_INTERVAL_MS = 15 * 60_000;
// How long after a change reaches the server to fetch fresh folder counts.
// Changes come in bursts (mark all read, a drag of several messages).
const UNREAD_SETTLED_REFRESH_MS = 600;
const unreadReconciledAt = new Map<string, number>();
const unreadReconciling = new Set<string>();
// Badge follow-up for changes made here (see unreadDeltaHooks)
let unreadRecountTimer: ReturnType<typeof setTimeout> | null = null;
let unreadRefreshTimer: ReturnType<typeof setTimeout> | null = null;
export const __resetUnreadTrackingForTests = () => {
  unreadDeltas.clear();
  unreadReconciledAt.clear();
  unreadReconciling.clear();
  // A refresh left from an earlier test fetched folders in a later one
  if (unreadRecountTimer) clearTimeout(unreadRecountTimer);
  if (unreadRefreshTimer) clearTimeout(unreadRefreshTimer);
  unreadRecountTimer = null;
  unreadRefreshTimer = null;
};

const activeAccountName = (): string => Local.get('email') || 'default';
const isOnScreen = (account: string) => sameAccount(account, activeAccountName());
// An account's folders: the sidebar's own for the account on screen, and
// the ones All inboxes keeps for the others.
const foldersOf = (account: string) =>
  (isOnScreen(account) ? get(folders) : get(otherAccountFolders)[normalizeAccount(account)]) || [];

/**
 * Tells All inboxes that messages of an account changed here, so its rows
 * follow at once: `removed` ids left the inbox, `rows` are in it with the
 * fields given (read, starred, moved back), and `reload` asks for its list
 * again. The account on screen is told too; its rows there come from the
 * folder's own list only while that list is the whole inbox.
 */
const tellUnified = (
  account: string,
  change: { removed?: unknown[]; rows?: unknown[]; reload?: boolean },
) => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('fe:account-mail-changed', { detail: { account, ...change } }),
  );
};

// The folder a message on screen is in, for noting a read change against it.
const findMessageFolder = (id: string): string | null => {
  const match = (list: unknown) =>
    Array.isArray(list)
      ? (list as Array<{ id?: unknown; folder?: unknown }>).find((m) => String(m?.id) === id)
      : undefined;
  const open = get(selectedMessage) as { id?: unknown; folder?: unknown } | null;
  const found =
    match(get(messages)) ||
    match(get(searchResults)) ||
    (open && String(open.id) === id ? open : undefined);
  const folder = found?.folder ?? get(selectedFolder);
  return typeof folder === 'string' && folder ? folder : null;
};

// Sliding-window cap for the live in-memory message list. Infinite scroll
// appends a page as the end comes near (shouldAppend, below), so without a
// bound the `messages` array grows for the entire life of a folder session.
// The rows past the cap are dropped from the head, and scrolling back up then
// ends where they were, so the cap is far past a large mailbox: the list
// draws only the rows around the ones on screen (rowWindow in
// Mailbox.svelte), and a row in memory costs little. Only the append path is
// capped; page-1 replace-loads (folder reselect, refresh, filter change)
// restore the full newest head.
const MAX_LIVE_MESSAGES = 10_000;

// Realtime changes (see removeRemoteMessages): how long a removal stays
// noted against stale writes, and the shape of a server mailbox id.
const REMOTE_REMOVAL_TTL_MS = 3 * 60_000;
const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

// Optimistic-update trackers (pending deletes + flag mutations) live in
// optimistic-trackers.ts so their reconciliation logic can be unit-tested.
// Instantiated once here, then rebound to the original function names so every
// call site and the actions API stay unchanged.
const pendingDeleteTracker = createPendingDeleteTracker();
const pendingFlagTracker = createPendingFlagTracker();

// Pushes the trackers to the sync worker once per tick, after any change.
let overlayPushQueued = false;
const pushOptimisticOverlay = () => {
  if (overlayPushQueued) return;
  overlayPushQueued = true;
  queueMicrotask(() => {
    overlayPushQueued = false;
    try {
      postOptimisticOverlay({
        deleteIds: pendingDeleteTracker.getIds(),
        flags: pendingFlagTracker.snapshot(),
      });
    } catch {
      // The worker also gets a snapshot with each task
    }
  });
};

// Entries expire on a clock, not on an event, so the worker's copy is
// refreshed again once they can have expired.
const pushOptimisticOverlayAfter = (ms: number) => {
  setTimeout(pushOptimisticOverlay, ms + 1000);
};

const addPendingDeletes: typeof pendingDeleteTracker.add = (ids, options) => {
  pendingDeleteTracker.add(ids, options);
  pushOptimisticOverlay();
  pushOptimisticOverlayAfter(PENDING_DELETE_TTL);
};
const filterPendingDeletes = pendingDeleteTracker.filter;
// The id a message has now, for a row loaded before the server moved it
// (an IMAP server numbers a moved message anew): a change made to that row
// has to reach the message where it is.
const currentId = <T>(id: T, account: string): T | string =>
  pendingDeleteTracker.currentId(id, account);
/**
 * The row with the id its message has now. A list shown before the server
 * answered a move (archive, then delete at once) still carries the old id;
 * acting on that id left a second copy behind: the row moved again under the
 * old id, beside the one the server's answer renamed.
 */
const withCurrentId = <M extends { id?: unknown; account?: string | null }>(msg: M): M => {
  const id = currentId(msg?.id, accountOfMessage(msg));
  if (id === msg?.id) return msg;
  const ref = parseImapMessageId(String(id));
  return { ...msg, id, ...(ref ? { uid: ref.uid } : {}) };
};
/**
 * Moves and deletes still being made, by account and message id. A second one
 * for the same message waits for the first: until the server has answered it,
 * nobody knows the id the message has now. Archive, then delete at once, sent
 * the delete with the inbox id. An IMAP server says OK to that and does
 * nothing, so the message was back in the Archive a moment later.
 */
const changesUnderWay = new Map<string, Promise<void>>();
const takeTurn = (account: string, ids: unknown[]) => {
  const keyOf = (id: unknown) => `${account}\n${String(id)}`;
  const before = new Set(
    ids.map((id) => changesUnderWay.get(keyOf(id))).filter((turn) => turn !== undefined),
  );
  let finish: () => void = () => {};
  const mine = new Promise<void>((resolve) => (finish = resolve));
  const keys: string[] = [];
  const hold = (more: unknown[]) => {
    for (const id of more) {
      keys.push(keyOf(id));
      changesUnderWay.set(keyOf(id), mine);
    }
  };
  hold(ids);
  return {
    /** The earlier changes to these messages, or null when there are none. */
    before: before.size ? Promise.all(before) : null,
    /** Ids the messages turned out to have, for a change made after this one. */
    hold,
    done() {
      for (const key of keys) {
        if (changesUnderWay.get(key) === mine) changesUnderWay.delete(key);
      }
      finish();
    },
  };
};
/** Drop the cached copy kept under an id the message no longer has. */
const forgetStaleRow = async (account: string, staleId: unknown) => {
  if (staleId == null) return;
  await db.messages
    .where('[account+id]')
    .equals([account, staleId])
    .delete()
    .catch(() => {});
  await db.messageBodies
    .where('[account+id]')
    .equals([account, staleId])
    .delete()
    .catch(() => {});
  // (the search index is the account on screen's)
  if (isOnScreen(account))
    await searchStore.actions.removeFromIndex([staleId as string]).catch(() => {});
};
/** Test seam: forget the moves and deletes this module is waiting on. */
export const __resetPendingDeletesForTests = () => pendingDeleteTracker.clear();
export const getPendingDeleteIds = pendingDeleteTracker.getIds;
// The server accepted these moves or deletes; their rows stay hidden for the
// indexing grace window from now, then the tracker lets them go.
const settlePendingDeletes = (ids: string[]) => {
  if (!ids.length) return;
  pendingDeleteTracker.settle(ids);
  pushOptimisticOverlayAfter(PENDING_DELETE_SETTLE_GRACE);
};
const cancelPendingDelete = (id: string) => {
  pendingDeleteTracker.cancel(id);
  pushOptimisticOverlay();
};

// Ids whose read state changed while a reconcile was listing the server's
// unread messages. That list can predate the change, so those ids are skipped.
const flagChangeWatchers = new Set<Set<string>>();
const noteFlagChange = (ids: Iterable<string>) => {
  if (!flagChangeWatchers.size) return;
  for (const watcher of flagChangeWatchers) for (const id of ids) watcher.add(String(id));
};
const addPendingFlagMutation: typeof pendingFlagTracker.add = (id, mutation) => {
  noteFlagChange([id]);
  // Every read or unread made here comes through this, so the folder badge
  // moves with it until the server count includes it.
  if (id && typeof mutation?.is_unread === 'boolean') {
    const folder = findMessageFolder(String(id));
    if (folder) {
      unreadDeltas.read(
        mutation.account || activeAccountName(),
        String(id),
        folder,
        mutation.is_unread,
      );
    }
  }
  pendingFlagTracker.add(id, mutation);
  const { account: owner, ...fields } = mutation || {};
  tellUnified(owner || activeAccountName(), { rows: [{ id, ...fields }] });
  pushOptimisticOverlay();
  reprojectSearchResults();
};
const applyPendingFlagMutations = pendingFlagTracker.apply;
/**
 * Lays every optimistic change over rows from any source (memory cache, IDB,
 * network, search): moved or deleted rows out, pending read/star/label
 * changes on. Every list that reaches the screen or the cache goes through
 * this, so a stale copy from one source cannot undo a change another path
 * already hid.
 */
const projectRows = <M extends object>(
  rows: M[],
  folder?: string,
  account: string = activeAccountName(),
): M[] =>
  applyPendingFlagMutations(
    pendingDeleteTracker.withMovedIn(
      filterPendingDeletes(rows as unknown as Record<string, unknown>[], folder),
      folder,
      account,
    ),
  ) as unknown as M[];

// Search results are their own list, so an optimistic change made to
// `messages` never reached them: archiving or starring a search result looked
// like it did nothing until the next search refresh. Rows carry their own
// folder, so no list folder is passed.
const reprojectSearchResults = () => {
  if (!get(searchActive)) return;
  searchResults.update((list) => {
    if (!list?.length) return list;
    const next = projectRows(list) as unknown as Record<string, unknown>[];
    const changed =
      next.length !== list.length ||
      next.some((row, idx) => {
        const prev = list[idx] as unknown as Record<string, unknown>;
        return (
          row.id !== prev.id ||
          row.is_unread !== prev.is_unread ||
          row.is_starred !== prev.is_starred ||
          row.labels !== prev.labels ||
          row.flags !== prev.flags
        );
      });
    return changed ? (next as unknown as typeof list) : list;
  });
};
export const getPendingFlagMutations = () => pendingFlagTracker.snapshot();
// The server now reports the state we set, so it has the change.
const confirmFlagMutations: typeof pendingFlagTracker.confirm = (serverMsgs) => {
  const before = new Set(pendingFlagTracker.getIds());
  pendingFlagTracker.confirm(serverMsgs);
  const after = new Set(pendingFlagTracker.getIds());
  const account = activeAccountName();
  for (const id of before) if (!after.has(id)) unreadDeltas.settle(account, String(id));
};
// A newer state arrived from the server for this message.
const supersedePendingFlag = (account: string, id: string) => {
  pendingFlagTracker.cancel(id);
  pushOptimisticOverlay();
  unreadDeltas.settle(account, id);
};
// The change failed for good and was rolled back here.
const cancelPendingFlag = (id: string, account = activeAccountName()) => {
  pendingFlagTracker.cancel(id);
  pushOptimisticOverlay();
  unreadDeltas.drop(account, String(id));
};

// Keep an optimistic \Answered across the list reload that follows a send.
// Read and star register their mutations at their own call sites; the
// answered flag is set from three send paths (in-page compose, the desktop
// compose window, the outbox), so it registers through this hook instead.
setAnsweredFlagHook((id, flags) => {
  addPendingFlagMutation(id, { is_answered: true, ...(flags ? { flags } : {}) });
});

// Optimistically-inserted Sent messages, re-injected into Sent list responses
// until the backend indexer makes the just-sent message queryable.
const pendingInsertTracker = createPendingInsertTracker();

const invalidateFolderInMemCache = (account: string, folder: string) => {
  const prefix = `${account}:${folder}:`;
  for (const key of folderMessageCache.keys()) {
    if (key.startsWith(prefix)) {
      folderMessageCache.delete(key);
    }
  }
};

/**
 * The demo refuses anything that would change the mailbox, with a toast.
 * Asked before the optimistic update so there is nothing to put back. True
 * when the demo refused; false outside the demo.
 */
const demoRefuses = async (act: (demo: DemoBackend) => Promise<unknown>): Promise<boolean> => {
  if (!isDemoMode()) return false;
  const backend = getMailBackend(activeAccountName());
  if (!(backend instanceof DemoBackend)) return false;
  try {
    await act(backend);
    return false;
  } catch (err) {
    if (isDemoBlockedError(err)) return true;
    throw err;
  }
};

const isMobileViewport = () => typeof window !== 'undefined' && getLayoutWidth() <= 900;

// IndexedDB reader injected into the mergeMissing* backfills (which live in
// mailbox-store-helpers so their logic can be unit-tested with a mock bulkGet).
const bulkGetMessages = (keys: unknown[]) => db.messages.bulkGet(keys as never);

const createMailboxStore = () => {
  // Track in-flight message list requests to prevent duplicates
  let inFlightMessageListRequest: {
    key: string;
    promise: Promise<unknown>;
    trailing?: boolean;
  } | null = null;
  let syncRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let searchRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  // Messages removed by other clients, noted for a few minutes (see noteRemoteRemoval)
  let remoteRemovals: Array<{
    account: string;
    folder: string;
    uids: Set<number>;
    ids: Set<string>;
    expiresAt: number;
  }> = [];
  let lastSyncRefresh: { account: string | null; folder: string | null; at: number } = {
    account: null,
    folder: null,
    at: 0,
  };
  const error = writable('');
  const toastsRef = writable<Loose>(null);

  // Performance optimizations
  // Memoize subject normalization to avoid repeated regex operations
  const normalizeSubjectMemoized = memoize(normalizeSubject, 5000);

  const replyIndexState = new Map();
  const REPLY_INDEX_TTL = 60 * 1000;
  const REPLY_INDEX_LOOKBACK_DAYS = 30;

  // Helpers
  const formatDate = (value: Loose) => formatFriendlyDate(value);

  const getLimit = () => {
    // Fixed internal page size for infinite-scroll pagination. The user-facing
    // "messages per page" setting was removed in favor of infinite scroll on
    // every client; pages are an internal chunking detail now.
    const settings = getSyncSettings();
    return settings.pageSize || 50;
  };

  // The freshness key of a folder's first page (see loadMessages)
  const firstPageKey = () => `p1|${get(sortOrder)}|${getLimit()}`;

  const selectFolder = (path: Loose, { endSearch = false } = {}) => {
    // Re-selecting the same folder clears active filters so the user isn't stuck
    const reselecting = get(selectedFolder) === path;
    if (reselecting) {
      unreadOnly.set(false);
      hasAttachmentsOnly.set(false);
      starredOnly.set(false);
      filterByLabel.set([]);
    }
    selectedConversationIds.set([]);
    selectedMessage.set(null);
    // endSearch: a search still running must not land on the folder picked.
    // One that names where to look (Starred is in:all) is not about the open
    // folder, so picking a folder leaves it too.
    const leaveSearch = endSearch || Boolean(parseSearchQuery(get(query) || '').filters.folder);
    if (reselecting || leaveSearch) {
      if (leaveSearch) {
        searchMessagesGeneration += 1;
        searching.set(false);
      }
      query.set('');
      searchActive.set(false);
      searchResults.set([]);
    }

    selectedFolder.set(path);
    page.set(1);
    // The reader shows this thread while it is set; it belongs to the folder
    // being left.
    selectedConversation.set(null);

    // Whether the list was shown from a cache the socket kept current. Then
    // asking the server for the folder's first page again would only repeat
    // what it already sent.
    let servedFresh: Promise<boolean> = Promise.resolve(false);
    const effectiveQuery = buildSearchQuery(get(query) || '');
    if (effectiveQuery) {
      searchMessages(get(query) || '');
    } else {
      let decide: (fresh: boolean) => void = () => {};
      servedFresh = new Promise((resolve) => {
        decide = resolve;
      });
      // Choosing the folder already open is how people ask for a refresh.
      loadMessages({ preferCache: !reselecting, onFresh: decide }).then(
        () => decide(false),
        () => decide(false),
      );
    }

    // Sync the opened folder next, ahead of other queued sync work. Demo mode
    // runs no sync. The sync controller imports this store, so it is loaded
    // here when needed. Not a folder the socket kept current: its cached page
    // is shown without a request, and the sync would ask the server for it.
    const keptCurrent =
      !reselecting && listFreshness.isFresh(activeAccountName(), path, firstPageKey(), Infinity);
    if (path && !isDemoMode() && !keptCurrent) {
      const account = activeAccountName();
      Promise.all([servedFresh, import('../utils/sync-controller.js')])
        .then(([fresh, { syncFolderOnDemand }]) =>
          syncFolderOnDemand(path, account, { metadata: !fresh }),
        )
        .catch(() => {});
    }
  };

  const selectMessage = (msg: Loose) => {
    selectedMessage.set(msg);
  };

  // Close the reader and drop selections for messages that no longer exist
  // (deleted or moved by another client).
  const clearRemovedSelection = (removedIds: Set<string>, account = activeAccountName()) => {
    if (!removedIds.size) return;
    const isRemoved = (id: unknown) => id != null && removedIds.has(String(id));
    const open = get(selectedMessage) as { id?: unknown; account?: string } | null;
    // (a message of another account with the same id stays open)
    if (isRemoved(open?.id) && sameAccount(accountOfMessage(open), account)) {
      selectedMessage.set(null);
    }
    const conversation = get(selectedConversation) as {
      id?: unknown;
      messages?: Array<{ id?: unknown }>;
    } | null;
    const conversationMessages = Array.isArray(conversation?.messages) ? conversation.messages : [];
    if (
      conversation &&
      (isRemoved(conversation.id) ||
        (conversationMessages.length > 0 && conversationMessages.every((m) => isRemoved(m?.id))))
    ) {
      selectedConversation.set(null);
    }
    uncheckRemoved(removedIds, account);
  };

  // Uncheck messages that left the list. All inboxes remembers a checked
  // message by its account and id, the other lists by its id.
  const uncheckRemoved = (removedIds: Set<unknown>, account: string) => {
    const gone = new Set<unknown>();
    for (const id of removedIds) gone.add(id).add(unifiedRowKey({ id, account } as never));
    const ids = get(selectedConversationIds);
    if (ids.some((id) => gone.has(id))) {
      selectedConversationIds.set(ids.filter((id) => !gone.has(id)));
    }
  };

  const buildSearchQuery = (rawTerm = '') => {
    const trimmed = String(rawTerm || '').trim();
    const parts = [];
    if (trimmed) parts.push(trimmed);
    if (get(unreadOnly)) parts.push('is:unread');
    if (get(hasAttachmentsOnly)) parts.push('has:attachment');
    if (get(starredOnly)) parts.push('is:starred');
    return parts.join(' ').trim();
  };

  const REPLY_INDEX_FIELDS = [
    'id',
    'account',
    'folder',
    'uid',
    'subject',
    'normalizedSubject',
    'from',
    'to',
    'cc',
    'date',
    'dateMs',
    'snippet',
    'flags',
    'labels',
    'is_unread',
    'is_starred',
    'is_answered',
    'has_attachment',
    'header_message_id',
    'message_id',
    'in_reply_to',
    'inReplyTo',
    'references',
    'thread_id',
  ];

  const refreshReplyTargets = async ({
    account: overrideAccount,
    force = false,
  }: { account?: string; force?: boolean } = {}) => {
    const account = overrideAccount || Local.get('email') || 'default';
    const sentFolder = getKnownSentFolderPath(account);
    if (!sentFolder) return;
    const now = Date.now();
    const state = replyIndexState.get(account) || { at: 0, folder: '' };
    if (!force && state.at && now - state.at < REPLY_INDEX_TTL && state.folder === sentFolder) {
      return;
    }
    replyIndexState.set(account, { at: now, folder: sentFolder });

    try {
      const since = now - REPLY_INDEX_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
      // Only the fields the index and a reply's row in a thread use. A full
      // read cloned 30 days of Sent rows, with whatever large fields they
      // carry, onto the main thread on every refresh.
      const sentRange = db.messages
        .where('[account+folder+date]')
        .between([account, sentFolder, since], [account, sentFolder, Dexie.maxKey], true, true);
      let sentMessages =
        typeof sentRange.pickFields === 'function'
          ? await sentRange.pickFields(REPLY_INDEX_FIELDS)
          : await sentRange.toArray();

      // If no sent messages in IDB, fill the cache from the server so the
      // reply index works even if the user has never opened the Sent folder.
      // Shared with compose autocomplete, which caches the same folder.
      if (!sentMessages.length) {
        const added = await cacheSentRecipients({
          account: account as string,
          sentFolder,
          force: true,
          skipIds: getPendingDeleteIds().map(String),
        });
        if (added) {
          const refilled = db.messages
            .where('[account+folder+date]')
            .between([account, sentFolder, since], [account, sentFolder, Dexie.maxKey], true, true);
          sentMessages =
            typeof refilled.pickFields === 'function'
              ? await refilled.pickFields(REPLY_INDEX_FIELDS)
              : await refilled.toArray();
        }
      }

      const targets = new Set<string>();
      const index = new Map();
      sentMessages.forEach((msg: Loose) => {
        const inReplyTo = msg?.in_reply_to || msg?.inReplyTo || msg?.['In-Reply-To'];
        if (inReplyTo) {
          targets.add(inReplyTo);
          if (!index.has(inReplyTo)) index.set(inReplyTo, []);
          index.get(inReplyTo).push(msg);
        }
        const references = parseReferences(msg?.references || msg?.References);
        references.forEach((ref) => {
          targets.add(ref);
          if (!index.has(ref)) index.set(ref, []);
          index.get(ref).push(msg);
        });
      });
      // Published only when it changed. These are new objects every time, and
      // each set regrouped the whole conversation list, so the TTL refresh
      // re-rendered every row once a minute for nothing.
      if (!sameReplyIndex(get(replyTargets), get(replyMessageIndex), targets, index)) {
        replyTargets.set(targets);
        replyMessageIndex.set(index);
      }
    } catch (err) {
      warn('[replies] Failed to build reply target index', err);
    }
  };

  // Search what the list shows: the open folder, or that folder of every
  // account while All inboxes is the list. There `show` is called again as
  // each account is done, with the rows of all that are. `keep` starts from
  // the results on screen, for running the same search again.
  const searchList = async (
    searchQuery: string,
    superseded: () => boolean,
    show: (rows: Loose[]) => void,
    { keep = false } = {},
  ): Promise<void> => {
    const options = {
      folder: get(selectedFolder),
      crossFolder: false,
      limit: 200,
      // Force indexed search across the folder, not just the visible page
      candidates: [],
    };
    const covered = get(listAccounts);
    if (!covered) {
      const rows = (await searchStore.actions.search(searchQuery, options)) || [];
      if (!superseded()) show(projectRows(rows));
      return;
    }
    const found = new Map<string, Loose[]>();
    if (keep) {
      for (const row of get(searchResults)) {
        const key = normalizeAccount(accountOfMessage(row));
        found.set(key, [...(found.get(key) || []), row]);
      }
    }
    const failedAccounts = new Set<string>();
    await searchStore.actions.searchAccounts(searchQuery, covered, {
      ...options,
      rows: get(listOverride) || [],
      onResults: (account, rows, failed) => {
        // (All inboxes was closed: these rows have no place in one account's list)
        if (superseded() || !get(listAccounts)) return;
        found.set(normalizeAccount(account), projectRows(rows, undefined, account));
        if (failed) failedAccounts.add(account);
        searchFailedAccounts.set([...failedAccounts]);
        show([...found.values()].flat());
      },
    });
  };

  // Stale-search guard — stops overlapping calls from flickering results.
  let searchMessagesGeneration = 0;
  const searchMessages = async (term: string) => {
    const rawTerm = term ?? '';
    const q = rawTerm.trim();
    const searchQuery = buildSearchQuery(q);
    query.set(rawTerm);
    const generation = ++searchMessagesGeneration;
    const account = Local.get('email') || '';
    // The search was ended while it ran: the account switched (which clears
    // the query and the search), or the words were cleared or changed. Its
    // results must not turn the search back on over the new list.
    const superseded = () =>
      generation !== searchMessagesGeneration ||
      (Local.get('email') || '') !== account ||
      get(query) !== rawTerm;

    if (!searchQuery) {
      searchResults.set([]);
      searchActive.set(false);
      hasNextPage.set(true);
      page.set(1);
      await loadMessages();
      return;
    }

    searching.set(true);
    searchFailedAccounts.set([]);
    try {
      let selected = false;
      await searchList(searchQuery, superseded, (results) => {
        searchResults.set(results);
        searchActive.set(true);
        hasNextPage.set(false);
        // (once: another account's results do not take the reader's message away)
        if (results.length && !selected) {
          selected = true;
          if (!isMobileViewport()) selectedMessage.set(results[0]);
        }
      });
      if (!selected && !superseded()) selectedMessage.set(null);
    } catch (err) {
      if (superseded()) return;
      console.error('[mailboxStore] search failed', err);
      const toasts = get(toastsRef);
      toasts?.show?.(i18n.t('ui.messages.mailboxStore.searchFailed'), 'error');
    } finally {
      if (generation === searchMessagesGeneration) searching.set(false);
    }
  };

  let suppressFilterSearch = true;
  const handleFilterChange = () => {
    if (suppressFilterSearch) return;
    searchMessages(get(query) || '');
  };
  unreadOnly.subscribe(handleFilterChange);
  hasAttachmentsOnly.subscribe(handleFilterChange);
  filterByLabel.subscribe(handleFilterChange);
  starredOnly.subscribe(handleFilterChange);
  Promise.resolve().then(() => {
    suppressFilterSearch = false;
  });

  const toggleConversationSelection = (item: Loose) => {
    const current = get(selectedConversationIds);
    if (!item?.id) return;
    const next = current.includes(item.id)
      ? current.filter((id) => id !== item.id)
      : current.concat(item.id);
    selectedConversationIds.set(next);
  };

  const selectAllVisible = () => {
    const list = get(filteredConversations);
    if (!list.length) return;
    const current = get(selectedConversationIds);
    const allSelected = list.every((c) => current.includes(c.id));
    selectedConversationIds.set(allSelected ? [] : list.map((c) => c.id));
  };

  const setSelectedIds = (ids = []) => {
    selectedConversationIds.set(Array.isArray(ids) ? ids : []);
  };

  // Unread messages per folder in this account's cache.
  const countCachedUnread = async (account: string, paths: string[]) => {
    const counts = new Map<string, number>();
    for (const path of paths) {
      if (!path || typeof path !== 'string') continue;
      try {
        const key = [account, path, 1];
        const isValidKey =
          typeof (Dexie as Loose).isValidKey === 'function'
            ? (Dexie as Loose).isValidKey(key)
            : isValidDexieKeyFallback(key);
        if (!isValidKey) continue;
        const count = await db.messages
          .where('[account+folder+is_unread_index]')
          .equals(key)
          .count();
        counts.set(path, count || 0);
      } catch (err) {
        warn('[mailboxStore] Failed to count unread messages', err);
      }
    }
    return counts;
  };

  // Changes made here that may still be on their way to the server: settle
  // the ones that are not pending or queued any more, so a folder list fetched
  // after this stops adding them.
  const settleArrivedUnreadChanges = async (account: string) => {
    const unsettled = unreadDeltas.unsettledIds(account);
    if (!unsettled.length) return;
    const waiting = new Set([
      ...pendingFlagTracker.getIds().map(String),
      ...getPendingDeleteIds().map(String),
    ]);
    try {
      for (const id of await getQueuedMessageIds(account)) waiting.add(String(id));
    } catch {
      // The queue is unreadable; keep everything unsettled until next time.
      return;
    }
    for (const id of unsettled) if (!waiting.has(id)) unreadDeltas.settle(account, id);
  };

  // Recounts overlap (every folder change asks for one); a second request while
  // one runs is folded into a single rerun so an older count never lands last.
  let unreadRecount: Promise<void> | null = null;
  let unreadRecountAgain = false;
  const updateFolderUnreadCounts = async () => {
    // Demo mode is IndexedDB-free (WebKitGTK stalls IndexedDB under tauri://).
    // Demo folder badge counts are served by the demo Folders interceptor
    // (recomputeFolderCounts) instead.
    if (isDemoMode()) return;
    if (unreadRecount) {
      unreadRecountAgain = true;
      return unreadRecount;
    }
    // The flag is cleared in the same step the loop ends, so a request that
    // comes after the last pass starts a new run instead of being dropped.
    unreadRecount = (async () => {
      try {
        do {
          unreadRecountAgain = false;
          await recountFolderUnread();
        } while (unreadRecountAgain);
      } finally {
        unreadRecount = null;
      }
    })();
    return unreadRecount;
  };

  const recountFolderUnread = async () => {
    try {
      const account = activeAccountName();
      const listed = get(folders);
      if (!listed?.length) return;

      await settleArrivedUnreadChanges(account);
      // Folders the server gave no count for fall back to the cache.
      const unreadCounts = await countCachedUnread(
        account,
        listed
          .filter((folder) => !Number.isFinite(folder?.serverCount))
          .map((folder) => folder?.path),
      );

      // The counts took a while: the account may have switched (its folders
      // are on screen now) or the list may have been replaced since.
      if (activeAccountName() !== account) return;
      const currentFolders = get(folders);
      if (!currentFolders?.length) return;

      const updatedFolders = currentFolders.map((folder) => {
        const total = Number.isFinite(folder.totalCount) ? folder.totalCount : null;
        const server = folder.serverCount;
        let next: number;
        if (typeof server === 'number' && Number.isFinite(server)) {
          next = unreadDeltas.adjust(account, folder.path, {
            server,
            fetchedAt: folder.serverCountAt ?? 0,
            total,
          });
        } else if (unreadCounts.has(folder.path)) {
          const local = unreadCounts.get(folder.path) ?? 0;
          next = total != null ? Math.min(local, total) : local;
        } else {
          return folder;
        }
        return next === folder.count ? folder : { ...folder, count: next };
      });

      if (updatedFolders.some((folder, idx) => folder !== currentFolders[idx])) {
        folders.set(updatedFolders);
      }

      // Sync badge count to INBOX unread count
      const inbox = updatedFolders.find((f) => f.path?.toUpperCase?.() === 'INBOX');
      const inboxCount = inbox?.count;
      if (typeof inboxCount === 'number') {
        import('../utils/notification-manager.js')
          .then(({ setBadgeCount }) => setBadgeCount(inboxCount))
          .catch(() => {});
      }
    } catch (err) {
      warn('[mailboxStore] Failed to update folder unread counts', err);
    }
  };

  // A message was moved (to=null: deleted) here. Unread ones move a badge.
  const noteUnreadMove = (
    account: string,
    msg: { id?: unknown; folder?: unknown; is_unread?: unknown } | null | undefined,
    to: string | null,
  ) => {
    if (msg?.id == null || typeof msg.folder !== 'string' || !msg.folder) return;
    unreadDeltas.move(account, String(msg.id), msg.folder, to, msg.is_unread === true);
  };

  // The server has a change made here (its request returned).
  const settleUnreadChange = (id: unknown, account = activeAccountName()) => {
    if (id != null) unreadDeltas.settle(account, String(id));
  };

  // Mark read the cached messages the server no longer has as unread, and
  // unread the ones it does, for folders where the cache disagrees with the
  // server's count. Mail read on another device while this one was closed
  // otherwise stays unread here for good: sync only walks the newest pages.
  const reconcileUnreadState = async (account: string) => {
    if (isDemoMode() || !isOnline()) return;
    const listed = get(folders) || [];
    const withServerCount = listed.filter((f) => f?.path && Number.isFinite(f.serverCount));
    if (!withServerCount.length) return;
    const local = await countCachedUnread(
      account,
      withServerCount.map((f) => f.path),
    );
    const selected = get(selectedFolder);
    const now = Date.now();
    const due = withServerCount.filter((folder) => {
      if (!local.has(folder.path)) return false;
      const key = `${account}\u0000${folder.path}`;
      if (now - (unreadReconciledAt.get(key) || 0) < UNREAD_RECONCILE_INTERVAL_MS) return false;
      return needsUnreadReconcile({
        server: Number(folder.serverCount),
        local: local.get(folder.path) ?? 0,
        selected: sameFolderPath(folder.path, selected),
      });
    });
    for (const folder of due) {
      if ((Local.get('email') || 'default') !== account) return;
      // Another run (a second folder load) may have taken this folder since
      // the list above was made.
      const key = `${account}\u0000${folder.path}`;
      if (unreadReconciling.has(key)) continue;
      if (Date.now() - (unreadReconciledAt.get(key) || 0) < UNREAD_RECONCILE_INTERVAL_MS) continue;
      unreadReconciledAt.set(key, Date.now());
      unreadReconciling.add(key);
      try {
        await reconcileFolderUnread(account, folder.path, Number(folder.serverCount));
      } catch (err) {
        warn('[mailboxStore] unread reconcile failed', err);
      } finally {
        unreadReconciling.delete(key);
      }
    }
  };

  const reconcileFolderUnread = async (account: string, path: string, serverCount: number) => {
    const backend = getMailBackend(account);
    if (!backend || !backend.isReady()) return;
    const touched = new Set<string>();
    flagChangeWatchers.add(touched);
    // Rows sync writes after this point may hold mail that arrived after the
    // listing below, so they are left alone.
    const startedAt = Date.now();
    try {
      // Every unread message the server has in this folder.
      const serverUnread = new Set<string>();
      const pages = Math.max(1, Math.ceil(serverCount / RECONCILE_PAGE_SIZE));
      for (let page = 1; page <= pages + 1; page += 1) {
        const res = await backend.requestMessageList(
          {
            folder: path,
            is_unread: true,
            page,
            limit: RECONCILE_PAGE_SIZE,
            lightweight: true,
            include_body: 0,
            raw: false,
            attachments: false,
          },
          { timeout: 60_000 },
        );
        // Anything but a list (an empty 204, an error page) says nothing
        // about which messages are unread.
        const body = res as { Result?: { List?: unknown } | unknown } | null;
        const rawList =
          (body?.Result as { List?: unknown } | undefined)?.List ?? body?.Result ?? body;
        if (!Array.isArray(rawList)) return;
        const list = extractMessageList('main', res);
        for (const item of list) {
          const id = item?.id ?? item?._id;
          if (id != null) serverUnread.add(String(id));
        }
        if (list.length < RECONCILE_PAGE_SIZE) break;
        // More unread than the folder list said: new mail arrived in the
        // meantime. Not conclusive, so try again next time.
        if (page > pages) return;
      }
      // Pages shift when mail is read or arrives during the listing, which can
      // skip a message. Only a listing that adds up to the count is used.
      if (!isCompleteUnreadListing(serverUnread.size, serverCount)) return;

      // Ids and times only, both stored in the clear: whole rows were decrypted
      // and copied here for every unread message of the folder.
      const unreadRows = db.messages
        .where('[account+folder+is_unread_index]')
        .equals([account, path, 1]);
      const localRows = (
        ((typeof unreadRows.pickFields === 'function'
          ? await unreadRows.pickFields(['id', 'updatedAt'])
          : await unreadRows.toArray()) || []) as Array<Record<string, unknown>>
      ).filter((row) => !(Number(row.updatedAt) > startedAt));

      const skip = new Set<string>([...(await getLocallyMovingIds(account)), ...touched]);
      for (const id of pendingFlagTracker.getIds()) skip.add(String(id));
      const { markRead, markUnread } = planUnreadReconcile({
        localUnreadIds: localRows.map((row) => String(row.id)),
        serverUnreadIds: serverUnread,
        skip,
      });
      if (!markRead.length && !markUnread.length) return;

      // Each slice is read again just before it is written, so a move, label
      // or flag change made while this ran is not overwritten with the row as
      // it was. Slices also keep a large inbox from tying up the database.
      const wanted = [
        ...markRead.map((id) => ({ id, action: 'add' })),
        ...markUnread.map((id) => ({ id, action: 'remove' })),
      ];
      const changes = new Map<string, Record<string, unknown>>();
      for (let i = 0; i < wanted.length; i += 500) {
        const slice = wanted.slice(i, i + 500);
        const moving = await getLocallyMovingIds(account);
        const pending = new Set(pendingFlagTracker.getIds().map(String));
        const fresh = ((await db.messages.bulkGet(slice.map(({ id }) => [account, id]) as never)) ||
          []) as Array<Record<string, unknown> | undefined>;
        const writes: Array<Record<string, unknown>> = [];
        slice.forEach(({ id, action }, idx) => {
          const row = fresh[idx];
          if (!row || !sameFolderPath(row.folder, path)) return;
          // A change of ours or from another device landed while we listed,
          // or sync wrote the row after the listing started.
          if (touched.has(id) || moving.has(id) || pending.has(id)) return;
          if (Number(row.updatedAt) > startedAt) return;
          const next = applyRemoteFlagChange(row, action, ['\\Seen']);
          if (next === row) return;
          changes.set(id, next);
          writes.push({ ...next, account, updatedAt: Date.now() });
        });
        if (writes.length) await db.messages.bulkPut(writes as never);
      }
      if (!changes.size) return;

      if (isActiveAccountName(account)) {
        const patch = <T extends { id?: unknown; folder?: unknown }>(m: T): T => {
          if (m?.id == null || !sameFolderPath(m.folder, path)) return m;
          if (isOtherAccounts(m, account)) return m;
          const next = changes.get(String(m.id));
          if (!next || touched.has(String(m.id))) return m;
          return {
            ...m,
            flags: next.flags,
            is_unread: next.is_unread,
            is_unread_index: next.is_unread_index,
          };
        };
        messages.update((list) => {
          const nextList = (list || []).map(patch);
          return nextList.some((m, idx) => m !== list[idx]) ? nextList : list;
        });
        const results = get(searchResults) || [];
        const nextResults = results.map(patch);
        if (nextResults.some((m, idx) => m !== results[idx])) searchResults.set(nextResults);
        const open = get(selectedMessage);
        const nextOpen = open ? patch(open) : open;
        if (nextOpen !== open) selectedMessage.set(nextOpen);
        invalidateFolderInMemCache(account, path);
      }
    } finally {
      flagChangeWatchers.delete(touched);
    }
  };

  // Show the cached folder list and pick a default folder (INBOX) without
  // touching the network. Returns true when the cache had folders. A failed read
  // is only logged: IndexedDB is a cache, and the network fetch can still fill
  // the list.
  // The account whose folders the `folders` store holds.
  let foldersOwner = '';

  const hydrateFoldersFromCache = async (account = Local.get('email') || 'default') => {
    let cached = [];
    try {
      cached = await withDeadline(
        db.folders.where('account').equals(account).toArray(),
        CACHE_READ_DEADLINE_MS,
        'folder cache read',
      );
    } catch (cacheErr) {
      warn('folder cache read failed; continuing to source', cacheErr);
      return false;
    }
    if (!cached?.length) return false;
    if ((Local.get('email') || 'default') !== account) return false;
    const mappedCached = buildFolderList(cached);
    foldersOwner = account;
    folders.set(mappedCached as Loose[]);
    if (!get(selectedFolder)) {
      const inbox = mappedCached.find((f) => f.path?.toUpperCase?.() === 'INBOX');
      const defaultFolder = inbox?.path || mappedCached[0]?.path;
      if (defaultFolder) selectedFolder.set(defaultFolder);
    }
    return true;
  };

  const loadFolders = async (options: { force?: boolean } = {}) => {
    // Bail early when no credentials are available (e.g. on the login page).
    // Settings.svelte is always mounted and its currentAccount subscription
    // calls loadFolders() — without this guard it triggers sync-worker and
    // Remote.request errors because auth headers are missing.
    // An IMAP account has no Forward Email header; its backend being ready is
    // what says it can load.
    const account = Local.get('email') || 'default';
    const hasAuth =
      !!getAuthHeader({ allowApiKey: true }) || getMailBackend(account)?.isReady() === true;
    if (!hasAuth) {
      return;
    }

    const { force = false } = options;
    const state = folderLoadState.get(account) || { promise: null, lastFetchAt: 0 };
    if (state.promise) {
      // A forced load (a folder created, renamed or deleted elsewhere) must
      // not settle for a list fetched before the change: fetch once more after.
      if (force) state.trailing = true;
      return state.promise;
    }

    // Demo mode fast-path: serve folders straight from the demo backend's
    // generated data. Demo has no real IndexedDB
    // cache and the sync worker isn't demo-aware, so touching either only
    // risks a worker stall (DB_WORKER_INIT_TIMEOUT, seen on slow CI) — the
    // exact failure that left the demo sidebar with zero folders while
    // messages still rendered. Keep demo fully in-memory and worker-independent.
    if (isDemoMode()) {
      const demoPromise = (async () => {
        const list = await requireMailBackend(Local.get('email') || '').listFolders();
        const mapped = buildFolderList(list, { fetchedAt: Date.now() });
        foldersOwner = Local.get('email') || 'default';
        folders.set(mapped as Loose[]);
        const currentFolder = get(selectedFolder);
        if ((!currentFolder || currentFolder === '') && mapped.length) {
          const inbox = mapped.find((f) => f.path?.toUpperCase?.() === 'INBOX');
          const defaultFolder = inbox?.path || mapped[0]?.path;
          if (defaultFolder) selectedFolder.set(defaultFolder);
        }
        updateFolderUnreadCounts();
        state.lastFetchAt = Date.now();
      })();
      state.promise = demoPromise;
      folderLoadState.set(account, state);
      try {
        return await demoPromise;
      } finally {
        state.promise = null;
        folderLoadState.set(account, state);
      }
    }

    if (!force && state.lastFetchAt && Date.now() - state.lastFetchAt < FOLDERS_CACHE_TTL) {
      // TTL still valid but store may be empty (blanked by resetMailboxStateForAccount)
      const currentFolders = get(folders);
      if (!currentFolders?.length) await hydrateFoldersFromCache(account);
      return;
    }

    const promise = (async () => {
      try {
        // cache first — IndexedDB is only a cache. A DB failure here (e.g. the
        // db worker times out / is mid-recovery: DB_WORKER_INIT_TIMEOUT) must
        // NOT abort the load. loadMessages already tolerates a dead cache and
        // falls through to the network/demo source; loadFolders must too,
        // otherwise a transient worker stall leaves the sidebar with zero
        // folders even though the list is available from the server (or, in
        // demo mode, the synchronous demo interceptor).
        // Only when nothing is on screen yet: the cached list is older than
        // the one showing, and its counts would flash back to stale numbers.
        if (!get(folders)?.length && (await hydrateFoldersFromCache(account))) {
          void updateFolderUnreadCounts();
        }
        let list: Loose = null;
        const fetchedAt = Date.now();
        try {
          const res = await sendSyncRequest('folders', { account });
          list = res?.folders || [];
        } catch {
          // Fallback to main thread fetch, bound to the account this load is
          // for. A switch rejects the worker request above, and without its
          // own credentials this fetched the new account's folders and cached
          // them as this one's.
          const backend = getMailBackend(account);
          if (!backend || !backend.isReady()) throw new Error('account_switched');
          list = await backend.listFolders();

          // Use transaction for atomic folder cache update (fallback path only).
          // Persisting to cache is best-effort: if the db worker is down the
          // write will fail, but we already have `list` from the source and
          // must still render it — so a failed cache write must not abort.
          try {
            await db.transaction('rw', db.folders, async () => {
              await db.folders.where('account').equals(account).delete();
              await db.folders.bulkPut(
                list.map((f: Loose) => ({
                  ...f,
                  account,
                  updatedAt: Date.now(),
                })),
              );
            });
          } catch (writeErr) {
            warn('loadFolders cache write failed; continuing with in-memory list', writeErr);
          }
        }

        const mapped = buildFolderList(list || [], { fetchedAt });

        const activeNow = Local.get('email') || 'default';
        if (activeNow !== account) {
          throw new Error('account_switched');
        }

        foldersOwner = account;
        folders.set(mapped as Loose[]);
        unreadDeltas.covered(account, fetchedAt);
        // An account on a custom IMAP server hears about new mail from the
        // mail engine. Asked for on every folder load: the engine keeps one
        // watcher per account and this starts it again after a restart.
        if (getMailBackend(account)?.kind === 'imap') {
          void ensureInboxWatch(account).catch((err) => warn('inbox watch failed', err));
        }

        // Always set default folder to INBOX if no folder is selected
        const currentFolder = get(selectedFolder);
        if ((!currentFolder || currentFolder === '') && mapped.length) {
          const inbox = mapped.find((f) => f.path?.toUpperCase?.() === 'INBOX');
          const defaultFolder = inbox?.path || mapped[0]?.path;
          if (defaultFolder) {
            selectedFolder.set(defaultFolder);
          }
        }

        // Badges from the server counts just fetched, then fix cached read
        // state that has drifted from them.
        void updateFolderUnreadCounts()
          .then(() => reconcileUnreadState(account))
          .catch((err) => warn('[mailboxStore] unread reconcile failed', err));
        state.lastFetchAt = Date.now();
      } catch (err: Loose) {
        if (err?.message === 'account_switched') {
          // Silently discard — caller will detect via generation check
          return;
        }
        warn('loadFolders failed', err);
        throw err;
      }
    })();

    state.promise = promise;
    folderLoadState.set(account, state);
    try {
      return await promise;
    } finally {
      state.promise = null;
      folderLoadState.set(account, state);
      if (state.trailing) {
        state.trailing = false;
        if ((Local.get('email') || 'default') === account) {
          loadFolders({ force: true }).catch(() => {});
        }
      }
    }
  };

  // `fetchedAt` is when the request for this list started; changes made here
  // that reached the server before then are in its counts (see
  // unreadDeltas.adjust). 0 for a list read back from the cache.
  const buildFolderList = (list: Loose[] = [], { fetchedAt = 0 }: { fetchedAt?: number } = {}) => {
    const readNumber = (value: Loose) => {
      if (value == null || value === '') return null;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    };
    const pathOf = (f: Loose) => f.path || f.Name || f.name || f.fullName || f.fullname || '';
    // A folder is drawn one step in for each folder it is inside. A parent
    // that is not a folder itself is not counted: Gmail keeps Drafts, Trash
    // and the rest under "[Gmail]", which holds no mail and is not listed, and
    // they were drawn as if they were inside the inbox above them.
    const listed = new Set(list.map(pathOf));
    const parentsListed = (path: string) => {
      const parts = path.split('/').filter(Boolean);
      return parts.filter((_, i) => i > 0 && listed.has(parts.slice(0, i).join('/'))).length;
    };
    // The icon of a folder the server marks with its use, whatever its name.
    const SPECIAL_USE_ICON: Record<string, string> = {
      '\\Drafts': 'drafts',
      '\\Sent': 'sent',
      '\\Archive': 'archive',
      '\\All': 'all',
      '\\Junk': 'junk',
      '\\Trash': 'trash',
      '\\Flagged': 'flagged',
      '\\Important': 'important',
    };
    const mapped = list.map((f) => {
      const path = pathOf(f);
      const specialUse = f.specialUse || f.special_use || undefined;
      const depth =
        typeof f.level === 'number'
          ? f.level
          : typeof f.Level === 'number'
            ? f.Level
            : parentsListed(path);
      const unreadRaw =
        f.unread ??
        f.unread_count ??
        f.unreadCount ??
        f.unseen ??
        f.unseen_count ??
        f.unseenCount ??
        null;
      const unreadCount = readNumber(unreadRaw);
      const totalCount = readNumber(f.total ?? f.messages ?? f.message_count ?? f.count);

      return {
        id: f.id || f._id || f.folder_id || f.uid || f.uidnext || f.uidvalidity || f.uid_validity,
        path,
        name: f.name || f.path || f.fullName || f.fullname,
        icon:
          f.icon || f.Icon || SPECIAL_USE_ICON[specialUse] || f.path?.toLowerCase?.() || 'folder',
        level: depth,
        count: unreadCount ?? 0,
        totalCount,
        countSource: unreadCount !== null ? 'server' : 'local',
        // The badge is worked out from this (updateFolderUnreadCounts).
        serverCount: unreadCount,
        serverCountAt: fetchedAt,
        flags: f.flags || f.Flags || [],
        specialUse,
        // Milliseconds the server keeps a message in this folder before
        // purging it. Only Trash and Junk carry a non-zero value.
        retention: readNumber(f.retention),
      };
    });
    const SYSTEM_FOLDER_ORDER: Record<string, number> = {
      INBOX: 0,
      DRAFTS: 1,
      DRAFT: 1,
      SENT: 2,
      'SENT MAIL': 2,
      'SENT ITEMS': 2,
      ARCHIVE: 3,
      JUNK: 4,
      SPAM: 4,
      TRASH: 5,
      DELETED: 5,
      'DELETED ITEMS': 5,
      OUTBOX: 6,
    };
    const SPECIAL_USE_ORDER: Record<string, number> = {
      '\\Inbox': 0,
      '\\Drafts': 1,
      '\\Sent': 2,
      '\\Archive': 3,
      '\\Junk': 4,
      '\\Trash': 5,
    };
    // Get the priority for a folder, checking specialUse flag first,
    // then path name, then top-level segment for subfolders.
    const getFolderPriority = (folder: { path?: string; specialUse?: string }): number => {
      // Check IMAP specialUse flag first (strongest signal)
      if (folder.specialUse && SPECIAL_USE_ORDER[folder.specialUse] !== undefined) {
        return SPECIAL_USE_ORDER[folder.specialUse];
      }
      const upperPath = (folder.path || '').toUpperCase();
      if (SYSTEM_FOLDER_ORDER[upperPath] !== undefined) return SYSTEM_FOLDER_ORDER[upperPath];
      const sep = upperPath.indexOf('/');
      if (sep > 0) {
        const parent = upperPath.substring(0, sep);
        if (SYSTEM_FOLDER_ORDER[parent] !== undefined) return SYSTEM_FOLDER_ORDER[parent];
      }
      return 100;
    };
    mapped.sort((a, b) => {
      const oa = getFolderPriority(a);
      const ob = getFolderPriority(b);
      if (oa !== ob) return oa - ob;
      const pa = (a.path || '').toUpperCase();
      const pb = (b.path || '').toUpperCase();
      return pa.localeCompare(pb);
    });
    return mapped;
  };

  // `refresh: true` is a reload after a change made elsewhere (realtime event,
  // sync). It never piggybacks on a request already in flight, which may have
  // been answered before the change: it runs again once that one settles. With
  // several pages on screen it reloads the first page and merges it in place
  // instead of reloading only the last page.
  // A launch URL that names a message (#INBOX/<id>, a reload or a deep link)
  // opens that message. Auto-selecting the first row in the meantime showed
  // it, loaded it and marked it read, and then the link restore switched the
  // reader to the linked message. Held until something is selected, or for 10
  // seconds if the link never resolves.
  let holdAutoSelectForLink = (() => {
    try {
      const hash = String(globalThis.location?.hash || '').slice(1);
      return hash.split('?')[0].indexOf('/') > 0;
    } catch {
      return false;
    }
  })();
  if (holdAutoSelectForLink) {
    let released = false;
    const release = () => {
      released = true;
      holdAutoSelectForLink = false;
    };
    const stop = selectedMessage.subscribe((m) => {
      if (m && !released) release();
    });
    setTimeout(() => {
      release();
      stop();
    }, 10_000);
  }

  // Whether the first page of the folder on screen is still current without
  // asking the server: what a return to the app would otherwise refetch.
  const isCurrentViewFresh = () => {
    const folder = get(selectedFolder);
    if (!folder || isDemoMode()) return false;
    const account = Local.get('email') || 'default';
    const shown = (get(messages) || []).filter(
      (m) => String(m?.folder || '').toLowerCase() === String(folder).toLowerCase(),
    ).length;
    return listFreshness.isFresh(account, folder, firstPageKey(), shown);
  };

  // `preferCache` is for navigation (opening a folder, switching account,
  // turning a page): the cached page is shown without a request while the
  // socket keeps it current (see list-freshness.ts). Reloads after a change
  // made here leave it off and always ask the server. `onFresh` is told
  // whether the cached page was used that way, as soon as that is known and
  // before any request; a caller that wants to know on every path also has to
  // treat the returned promise settling as false.
  /**
   * A list sorted by anything but date (a column of the table view, or the
   * sort menu) covers the whole folder: its rows come from the local cache,
   * which the db worker sorts, the pages read so far at once. The server
   * lists newest first and nothing else, so its page alone would only sort
   * the newest messages. The cache holds the folder as far as the sync has
   * reached (the open folder's history is fetched first). Filtered lists and
   * searches are the server's answer, and stay as it gave them.
   */
  const showWholeFolderSorted = async () => {
    const order = get(sortOrder);
    const account = Local.get('email') || 'default';
    const folder = get(selectedFolder);
    const isBasicQuery =
      !(get(query) || '').trim() &&
      !get(unreadOnly) &&
      !get(hasAttachmentsOnly) &&
      !get(starredOnly);
    if (order === 'newest' || order === 'oldest' || !isBasicQuery || isDemoMode() || !folder)
      return;
    const currentPage = get(page);
    const limit = getLimit();
    if (typeof db.messages.sortedPage !== 'function') return;
    const wanted = Math.max(1, currentPage) * limit;
    let rows: Array<Record<string, unknown>>;
    try {
      rows = (await withDeadline(
        db.messages.sortedPage('[account+folder]', [account, folder], {
          order,
          offset: 0,
          limit: wanted + 1,
        } as Loose),
        CACHE_READ_DEADLINE_MS,
        'sorted folder read',
      )) as Array<Record<string, unknown>>;
    } catch {
      return; // the server's page stays on screen
    }
    // Still the list on screen?
    if (
      (Local.get('email') || 'default') !== account ||
      !sameFolderPath(get(selectedFolder), folder) ||
      get(sortOrder) !== order ||
      !rows?.length
    ) {
      return;
    }
    const shown = rows.slice(0, wanted).map((msg) => {
      const subject = decodeMimeHeader(
        (msg.subject as string) || (msg.Subject as string) || '(No subject)',
      );
      return {
        ...msg,
        subject,
        normalizedSubject: msg.normalizedSubject || normalizeSubjectMemoized(subject),
        is_starred:
          msg.is_starred ??
          (Array.isArray(msg.flags) ? (msg.flags as string[]).includes('\\Flagged') : false),
      };
    });
    messages.set(reuseUnchangedRows(get(messages), projectRows(shown as Loose[], folder)) as never);
    if (rows.length > wanted) hasNextPage.set(true);
  };

  // Every list load, then the whole folder in the sort order when that is
  // not by date (showWholeFolderSorted).
  const loadMessages = async (
    options: { refresh?: boolean; preferCache?: boolean; onFresh?: (fresh: boolean) => void } = {},
  ) => {
    const result = await loadMessageList(options);
    await showWholeFolderSorted();
    return result;
  };

  const loadMessageList = async (
    options: { refresh?: boolean; preferCache?: boolean; onFresh?: (fresh: boolean) => void } = {},
  ) => {
    const refresh = options?.refresh === true;
    if (refresh && inFlightMessageListRequest) {
      inFlightMessageListRequest.trailing = true;
      return inFlightMessageListRequest.promise;
    }

    const account = Local.get('email') || 'default';
    const folder = get(selectedFolder);
    const viewPage = get(page);
    const headRefresh = refresh && viewPage > 1;
    const currentPage = headRefresh ? 1 : viewPage;
    const limit = getLimit();
    const startIdx = (currentPage - 1) * limit;
    const currentSort = get(sortOrder);
    // Auto-select first message only in classic layout on desktop, unless explicitly disabled
    // In full/productivity mode, don't auto-select to avoid putting message ID in URL
    // Nor when the reader is set to go back to the list after an action: a
    // message opened by the list is marked read without having been chosen.
    const autoSelectDisabled =
      Local.get('auto_select_first') === 'false' ||
      normalizeReaderAdvance(getEffectiveSettingValue('reader_advance')) === 'list';
    // (a layout with the reader in view: beside the list or under it)
    const isClassicLayout = normalizeLayoutMode(get(effectiveLayoutMode)) !== 'full';
    const allowAutoSelect =
      !isMobileViewport() && !autoSelectDisabled && isClassicLayout && !holdAutoSelectForLink;
    // Append on every page after the first. Infinite scroll is the pagination
    // mechanism on all viewports now (the numbered pager was removed), so
    // desktop must accumulate pages too. Previously this was gated to mobile,
    // so on desktop page 2 REPLACED page 1 — the list was stuck at a single
    // page (~50 messages) and never grew on scroll. That also made old mail
    // look like it stopped at the oldest message of that first page (e.g.
    // ~July 2025 for a low-volume inbox); older pages exist but never loaded.
    const shouldAppend = currentPage > 1;
    const sortParam = sortParamForOrder(currentSort);
    const queryParam = (get(query) || '').trim();
    const isBasicQuery =
      !queryParam && !get(unreadOnly) && !get(hasAttachmentsOnly) && !get(starredOnly);
    const tracer = createPerfTracer('messages.list', {
      folder,
      page: currentPage,
      limit,
      sort: sortParam,
      query: queryParam,
      unreadOnly: get(unreadOnly),
      attachmentsOnly: get(hasAttachmentsOnly),
    });

    error.set('');
    refreshReplyTargets({ account }).catch(() => {});

    let cachedPage: Loose[] = [];

    // A background refresh (WebSocket event, sync, return to the tab) of the
    // folder already on screen leaves the list as it is until the network
    // answers. Drawing the cached copy first replaced the list twice per event
    // and could briefly show a message another client had just deleted, which
    // the network list then removed again. The cache is still read below,
    // because the prune after the network load needs it.
    const keepListOnScreen =
      refresh &&
      !shouldAppend &&
      (get(messages) || []).some(
        (m) => String(m?.folder || '').toLowerCase() === String(folder || '').toLowerCase(),
      );

    // Synchronous in-memory cache check — runs in same microtask as selectedFolder.set()
    // so Svelte batches both updates into one render (no skeleton flash)
    const memKey = `${account}:${folder}:${currentPage}`;
    // A head refresh keeps the pages on screen, so it skips the cached first
    // page, which would replace them.
    const memCached = headRefresh ? null : (folderMessageCache.get(memKey) as Loose);
    if (memCached?.messages?.length) {
      cachedPage = memCached.messages;
    }
    if (memCached?.messages?.length && !keepListOnScreen) {
      let nextMessages = shouldAppend
        ? mergeMessagePages(get(messages), cachedPage, MAX_LIVE_MESSAGES)
        : cachedPage;
      // Keep a just-sent message visible in Sent until the indexer reports it.
      if (folder === getSentFolderPath()) nextMessages = pendingInsertTracker.apply(nextMessages);
      messages.set(reuseUnchangedRows(get(messages), projectRows(nextMessages, folder)));
      hasNextPage.set(memCached.hasNextPage);
      loading.set(false);
      if (allowAutoSelect && (!get(selectedMessage) || get(selectedMessage)?.folder !== folder)) {
        selectedMessage.set(findFirstMessage(projectRows(nextMessages, folder), currentSort));
      }
    }

    // Demo mode keeps messages in-memory: the demo interceptor is the source of
    // truth, so skip the db.messages read entirely. Persisting ephemeral demo
    // data is pointless, and the db worker's IndexedDB read stalls on
    // Linux/WebKitGTK — folders rendered but the message list stayed stuck on
    // its skeleton because loadMessages hung here, before its demo/Remote
    // fallback. Mirrors loadFolders' demo fast-path.
    if (!isDemoMode() && !headRefresh)
      try {
        tracer.stage('cache_read_start');
        let pageSlice: Loose[] = [];
        if (currentSort === 'newest' || currentSort === 'oldest') {
          const range = db.messages
            .where('[account+folder+date]')
            .between([account, folder, Dexie.minKey], [account, folder, Dexie.maxKey], true, true);
          const ordered = currentSort === 'newest' ? range.reverse() : range;
          pageSlice = (await withDeadline(
            ordered.offset(startIdx).limit(limit).toArray(),
            CACHE_READ_DEADLINE_MS,
            'message cache read',
          )) as typeof pageSlice;
        } else if (typeof db.messages.sortedPage === 'function') {
          // No index for this order: the db worker sorts the folder and sends
          // only the page, instead of the whole folder to sort here.
          pageSlice = (await withDeadline(
            db.messages.sortedPage('[account+folder]', [account, folder], {
              order: currentSort,
              offset: startIdx,
              limit,
            } as Loose),
            CACHE_READ_DEADLINE_MS,
            'message cache read',
          )) as typeof pageSlice;
        } else {
          const cached = await withDeadline(
            db.messages.where('[account+folder]').equals([account, folder]).toArray(),
            CACHE_READ_DEADLINE_MS,
            'message cache read',
          );
          const sorted = sortMessages(cached, currentSort);
          pageSlice = sorted.slice(startIdx, startIdx + limit);
        }
        cachedPage = pageSlice.map((msg) => {
          const decodedSubject = decodeMimeHeader(msg.subject || msg.Subject || '(No subject)');
          return {
            ...msg,
            subject: decodedSubject,
            normalizedSubject:
              msg.normalizedSubject ||
              normalizeSubjectMemoized(decodedSubject || msg.subject || ''),
            is_starred:
              msg.is_starred ??
              (Array.isArray(msg.flags) ? msg.flags.includes('\\Flagged') : false),
          };
        });
        tracer.stage('cache_read_end', { count: cachedPage.length });
        if (cachedPage.length) {
          const activeNow = Local.get('email') || 'default';
          if (activeNow !== account) {
            return;
          }
          // Only update the store if LRU didn't already provide data — avoids
          // a redundant messages.set() that causes visible flicker during sync.
          if (!memCached?.messages?.length && !keepListOnScreen) {
            const nextCached = shouldAppend
              ? mergeMessagePages(get(messages), cachedPage, MAX_LIVE_MESSAGES)
              : cachedPage;
            messages.set(reuseUnchangedRows(get(messages), projectRows(nextCached, folder)));
            loading.set(false);
            if (
              allowAutoSelect &&
              (!get(selectedMessage) || get(selectedMessage)?.folder !== folder)
            ) {
              selectedMessage.set(findFirstMessage(projectRows(nextCached, folder), currentSort));
            }
          }
          folderMessageCache.set(memKey, {
            messages: cachedPage,
            hasNextPage: get(hasNextPage),
          });
          if (isBasicQuery) {
            try {
              const totalCount = await withDeadline(
                db.messages.where('[account+folder]').equals([account, folder]).count(),
                CACHE_READ_DEADLINE_MS,
                'message cache count',
              );
              // The cached count alone caps pagination at whatever's been
              // synced locally — on desktop that stalls infinite scroll well
              // before the folder's real end. Also consult the folder's
              // server-reported total so we keep `hasNextPage` true when the
              // server has more; the next-page load fetches it from the API
              // (line ~1178 then sets the authoritative value), and the remote
              // circuit breaker keeps a degraded env from storming.
              const folderRec = get(folders).find(
                (f) => f.path?.toUpperCase?.() === folder?.toUpperCase?.(),
              );
              const serverTotal = Number.isFinite(folderRec?.totalCount)
                ? folderRec!.totalCount
                : null;
              if ((Local.get('email') || 'default') === account) {
                hasNextPage.set(
                  hasMorePages({
                    cachedCount: totalCount,
                    serverTotal,
                    offset: startIdx,
                    limit,
                  }),
                );
              }
            } catch {
              // ignore count failures
            }
          }
        }
      } catch (err) {
        warn('cached load failed', err);
      }

    // The page on screen came from the cache, and the socket has delivered
    // every change to this folder since the server last sent it.
    const freshnessKey = `p${currentPage}|${currentSort}|${limit}`;
    if (
      options?.preferCache === true &&
      !refresh &&
      isBasicQuery &&
      !isDemoMode() &&
      cachedPage.length > 0 &&
      listFreshness.isFresh(account, folder, freshnessKey, cachedPage.length)
    ) {
      tracer.end({ status: 'fresh_cache', count: cachedPage.length });
      options.onFresh?.(true);
      return;
    }
    options.onFresh?.(false);

    // Build request key for deduplication
    const requestKey = buildMessageListRequestKey({
      account,
      folder,
      page: currentPage,
      limit,
      sort: sortParam,
      query: queryParam,
      unreadOnly: get(unreadOnly),
      hasAttachmentsOnly: get(hasAttachmentsOnly),
    });

    // A refresh that found a load started while it read the cache runs after it.
    if (refresh && inFlightMessageListRequest) {
      inFlightMessageListRequest.trailing = true;
      return inFlightMessageListRequest.promise;
    }

    // If same request is already in flight, wait for it instead of making duplicate
    if (inFlightMessageListRequest?.key === requestKey) {
      try {
        const res = await inFlightMessageListRequest.promise;
        tracer.end({ status: 'deduped' });
        return res;
      } catch {
        tracer.stage('dedupe_failed');
        // Previous request failed, proceed with new one
      }
    }

    // Register eagerly BEFORE async network calls to close the race window
    // where concurrent loadMessages() callers miss the dedup guard
    let resolveInflight!: (v: unknown) => void;
    let _rejectInflight!: (e: unknown) => void;
    const inflightDeferred = new Promise((res, rej) => {
      resolveInflight = res;
      _rejectInflight = rej;
    });
    const inflightEntry = { key: requestKey, promise: inflightDeferred, trailing: false };
    inFlightMessageListRequest = inflightEntry;

    // Prevent scheduleSyncRefresh from immediately scheduling a redundant call
    // while this load is still in progress (covers initial load gap)
    lastSyncRefresh = { account, folder, at: Date.now() };

    const fetchWithFallback = async (params: Loose, stageLabel: Loose) => {
      if (stageLabel) tracer.stage(stageLabel);
      // Demo mode: the sync worker isn't demo-aware and can hang (it doesn't
      // resolve against the synchronous demo interceptor), leaving the message
      // list stuck on its loading skeleton. Skip it and serve straight from
      // the demo-intercepted Remote.request — mirrors loadFolders' demo
      // fast-path. The 'main' source parsing handles the demo array shape.
      if (!isDemoMode()) {
        try {
          const res = await sendSyncRequest('messagePage', {
            account,
            ...params,
            // Rows deleted or with a flag change still on its way are not
            // written over with the server's older copy.
            pendingDeleteIds: getPendingDeleteIds(),
            pendingFlagMutations: getPendingFlagMutations(),
          });
          return { source: 'worker', res };
        } catch {
          // fall through to the main-thread Remote request below
        }
      }
      // Bind the request to the account this load started for. The worker
      // path files credentials per account, but this fallback used to read
      // whatever alias was active at send time, so an account switch during
      // the worker attempt fetched the new account's page and cached it under
      // the old one.
      const res = await requireMailBackend(account).requestMessageList(params, {
        timeout: 60_000,
      });

      return { source: 'main', res };
    };

    const fetchAddressSafePage = async (params: Record<string, unknown>, stageLabel: string) => {
      const result = await fetchWithFallback(params, stageLabel);
      const initialList = extractMessageList(result.source, result.res);
      const retryParams = getNonLightweightRetryParams(params, initialList);
      if (!retryParams) return result;

      // The first response proved this API strips sender/recipient fields from
      // lightweight pages. Persist the capability verdict, discard any cached
      // list envelope, and repair this same page before it reaches the UI.
      noteLightweightListResponse(initialList);
      folderMessageCache.clear();
      tracer.stage('lightweight_retry', {
        source: result.source,
        count: initialList.length,
      });
      return fetchWithFallback(retryParams, `${stageLabel}_full`);
    };

    // Note: label filtering is done client-side in filteredMessages derived store
    const requestParams = buildMessageListParams({
      folder,
      page: currentPage,
      limit,
      query: queryParam,
      unreadOnly: get(unreadOnly),
      hasAttachmentsOnly: get(hasAttachmentsOnly),
    });

    // Only show skeleton when cache is completely empty — if we have cached data
    // already displayed, keep it visible while the network refreshes in the background
    const hasVisibleList = cachedPage.length > 0 || headRefresh || keepListOnScreen;
    if (!hasVisibleList) {
      loading.set(true);
    }

    // (the first rows of a folder sooner; a page that scrolling adds is below
    //  the screen, and a preview of it was a second request for each page)
    const previewLimit = Math.min(20, limit);
    if (!hasVisibleList && !shouldAppend && limit > previewLimit) {
      fetchAddressSafePage({ ...requestParams, limit: previewLimit }, 'preview_start')
        .then(({ source, res }) => {
          if (inFlightMessageListRequest?.key !== requestKey) return;
          if (isNoContentResponse(source, res)) return;
          const list = extractMessageList(source, res);
          if (!Array.isArray(list) || !list.length) return;
          tracer.stage('preview_end', { source, count: list.length });
          const mapped = list
            .map((m) => mapServerMessage(m, folder, account, normalizeSubjectMemoized))
            .filter(Boolean);
          if (!mapped.length) return;
          const activeNow = Local.get('email') || 'default';
          if (activeNow !== account) return;
          if (get(selectedFolder) !== folder) return;
          const nextPreview = shouldAppend
            ? mergeMessagePages(get(messages), mapped, MAX_LIVE_MESSAGES)
            : mapped;
          messages.set(reuseUnchangedRows(get(messages), projectRows(nextPreview, folder)));
          loading.set(false);
          if (
            allowAutoSelect &&
            (!get(selectedMessage) || get(selectedMessage)?.folder !== folder)
          ) {
            selectedMessage.set(findFirstMessage(projectRows(nextPreview, folder), currentSort));
          }
        })
        .catch(() => {
          // ignore preview errors; full request will handle
        });
    }

    // Taken before the request: a change after this point arrives as an event.
    const freshnessToken = isBasicQuery ? listFreshness.begin(account) : null;

    // Track this request (inFlightMessageListRequest already set eagerly above)
    const requestPromise = fetchAddressSafePage(requestParams, 'request_start');

    try {
      const { source, res } = await requestPromise;
      const activeNow = Local.get('email') || 'default';
      // Whether the user has since moved on to another folder or account
      const staleNow = () =>
        isStaleListRequest({
          activeAccount: Local.get('email') || 'default',
          account,
          activeFolder: get(selectedFolder),
          folder,
          inFlightKey: inFlightMessageListRequest?.key,
          requestKey,
        });
      let isStaleRequest = staleNow();
      if (isStaleRequest) {
        tracer.stage('stale_request_continue_cache', { source });
      }
      const isBasicPage1 =
        !shouldAppend &&
        currentPage === 1 &&
        !queryParam &&
        !get(unreadOnly) &&
        !get(hasAttachmentsOnly);
      const isNoContent = isNoContentResponse(source, res);
      // A refresh may come back empty because the last message was deleted
      // elsewhere. That is decided below, so it does not stop here.
      const checkEmpty = refresh && isBasicPage1 && !isStaleRequest;
      if (isNoContent && !checkEmpty) {
        if (!isStaleRequest) {
          loading.set(false);
          error.set('');
        }
        tracer.end({ status: 'no_content', source });
        return;
      }
      const list = isNoContent ? [] : extractMessageList(source, res);
      // The folder total below decides whether an empty first page is real.
      // The folder list is from before the change, so read it again.
      if (checkEmpty && !list.length) await loadFolders({ force: true }).catch(() => {});
      // Keep infinite scroll alive while the server still has more than we've
      // paged, not just while the last fetched page looked full — otherwise a
      // short first server page strands the rest of a large folder (the
      // "stuck at ~47" desktop bug). Mirrors the cache-read path above.
      const folderRec = get(folders).find(
        (f) => f.path?.toUpperCase?.() === folder?.toUpperCase?.(),
      );
      const serverTotal = Number.isFinite(folderRec?.totalCount) ? folderRec!.totalCount : null;
      const hasMore = resolveHasMoreAfterFetch({
        source,
        workerHasNextPage: res?.hasNextPage,
        listLength: Array.isArray(list) ? list.length : 0,
        limit,
        page: currentPage,
        serverTotal,
      });
      // A head refresh keeps the later pages, and with them the paging state.
      if (!isStaleRequest && !headRefresh) {
        hasNextPage.set(Boolean(hasMore));
      }
      // shouldPrune is calculated after `merged` is declared below
      tracer.stage('request_end', { source, count: list.length });

      const mapped = [];
      const labelPresence = [];
      for (const m of list) {
        const mappedMsg = mapServerMessage(m, folder, account, normalizeSubjectMemoized);
        if (!mappedMsg) continue;
        mapped.push(mappedMsg);
        labelPresence.push(hasServerLabels(m) || coerceLabelList(mappedMsg.labels).length > 0);
      }
      tracer.stage('map_end', { count: mapped.length });

      // Defensive probe for list sources that were already normalized or
      // cache-filled before reaching fetchAddressSafePage. The raw stripped-page
      // path above retries immediately, so a known-bad envelope never renders.
      // Only a page asked for as lightweight says anything about lightweight
      // responses (see api-capabilities).
      if (requestParams.lightweight === true && noteLightweightListResponse(mapped)) {
        folderMessageCache.clear();
      }

      // If the active account changed while this request was in flight,
      // still write to IDB for this account's cache.
      if (activeNow !== account) {
        tracer.stage('stale_account_continue_cache', { source });
      }

      let merged = mapped;
      if (mapped.length) {
        merged = await mergeMissingLabels(bulkGetMessages, account, mapped, labelPresence);
        merged = await mergeMissingAddressFields(bulkGetMessages, account, merged);
        // Asked again after those reads: a folder opened meanwhile from a
        // fresh cache (see list-freshness.ts) sends no request of its own
        // that would replace this list, so it must not land on that folder.
        isStaleRequest = isStaleRequest || staleNow();
      }
      // A page fetched before a change elsewhere can still list removed rows.
      merged = merged.filter((m) => !isRemotelyRemoved(account, m));
      if (!isNoContent) {
        listFreshness.mark(freshnessToken, {
          folder,
          key: freshnessKey,
          rows: merged.length,
          ids: [folderRec?.id, (folderRec as { _id?: unknown } | undefined)?._id],
        });
      }

      // Server-confirmed-empty: when the folder's own metadata reports zero
      // messages AND this basic page-1 fetch returned none, the folder is
      // *genuinely* empty — not a transient stale read — so reconcile the cache
      // instead of keeping stale rows. Without this, a folder emptied on another
      // client (Thunderbird/phone) never cleared on refresh; only a full reset
      // did. serverTotal is null when the count is unknown, so we fall through to
      // the transient guard below and keep the cache in that case.
      if (isBasicPage1 && merged.length === 0 && serverTotal === 0) {
        if (!isStaleRequest) {
          if (!isDemoMode()) {
            try {
              await db.messages.where('[account+folder]').equals([account, folder]).delete();
              await db.messageBodies.where('[account+folder]').equals([account, folder]).delete();
            } catch (clearErr) {
              console.warn('[mailbox] Failed to clear empty folder cache:', clearErr);
            }
            const staleIds = [...cachedPage, ...(get(messages) || [])]
              .map((m: { id?: string }) => m.id)
              .filter(Boolean) as string[];
            if (staleIds.length) searchStore.actions.removeFromIndex(staleIds).catch(() => {});
          }
          const selected = get(selectedMessage);
          if (selected?.folder?.toUpperCase?.() === folder?.toUpperCase?.()) {
            clearRemovedSelection(new Set([String(selected.id)]));
          }
          messages.set([]);
          hasNextPage.set(false);
          loading.set(false);
          error.set('');
        }
        tracer.end({ status: 'server_confirmed_empty_cleared' });
        return;
      }

      // Guard against transient empty responses: if the server returns zero
      // messages for a non-search, non-filtered page-1 request but we already
      // have cached data (in IDB or the current store), keep the existing
      // messages instead of clearing the inbox.
      // This handles intermittent backend storage issues (e.g. stale reads
      // from distributed SQLite) that briefly return empty result sets,
      // as well as cold-start scenarios where the IDB read fails after
      // webview suspension (e.g. Tauri app returning from background)
      // but the messages store still holds the previous data.
      const existingStoreMessages = get(messages) || [];
      if (
        shouldKeepCacheOnEmpty({
          shouldAppend,
          page: currentPage,
          query: queryParam,
          unreadOnly: get(unreadOnly),
          hasAttachmentsOnly: get(hasAttachmentsOnly),
          mergedLength: merged.length,
          cachedCount: cachedPage.length,
          storeCount: existingStoreMessages.length,
        })
      ) {
        tracer.end({
          status: 'transient_empty_kept_cache',
          cachedCount: cachedPage.length,
          storeCount: existingStoreMessages.length,
        });
        loading.set(false);
        error.set('');
        return;
      }

      // On a refresh, rows on screen within the fresh first page's window that
      // it no longer lists were removed (deleted or moved elsewhere). A head
      // refresh also keeps the later pages instead of replacing them.
      const headMerge =
        refresh && !isStaleRequest
          ? mergeHeadPage(
              (get(messages) || []).filter((m) => sameFolderPath(m?.folder, folder)),
              merged,
              { complete: !hasMore },
            )
          : null;
      // A filtered list (unread only, starred, attachments) also drops rows
      // that only stopped matching the filter, such as the message just read,
      // so only an unfiltered one tells what was removed. Rows with a local
      // change still pending are not removed either.
      const pendingLocalIds = new Set([
        ...getPendingDeleteIds(),
        ...pendingInsertTracker.getIds(),
        ...pendingFlagTracker.getIds(),
      ]);
      // The pages already scrolled through stay when they can be placed
      // after the fresh first one; only otherwise does the list start over.
      const folderRowsOnScreen = (get(messages) || []).filter((m) =>
        sameFolderPath(m?.folder, folder),
      );
      const kept =
        !isStaleRequest && headRefresh && headMerge?.replaced && hasMore
          ? keepScrolledPages(folderRowsOnScreen, merged, currentSort)
          : null;
      // Rows on screen inside the fresh first page's window that it no longer
      // lists, and that keepScrolledPages therefore left out, were removed
      // like any other: prune them and drop them from the selection too.
      let keptOut: typeof folderRowsOnScreen = [];
      if (kept) {
        const keptKeys = new Set(kept.map(getMessageKey));
        keptOut = folderRowsOnScreen.filter((m) => !keptKeys.has(getMessageKey(m)));
      }
      const removedRows =
        headMerge && isBasicQuery
          ? [...headMerge.removed, ...keptOut].filter((m) => !pendingLocalIds.has(m.id))
          : [];

      // Prune stale cache entries on any non-append replace-load so messages
      // deleted or moved via the API (or another client) don't linger after a
      // refresh. Restricted to non-empty server responses — the transient-empty
      // branch above already short-circuits that case to guard against a flaky
      // API returning [] for a non-empty folder. A filtered query returns a
      // subset of the folder, so its absence proves nothing: prune only when
      // the query is unfiltered. Only by date, too: sorted by subject or
      // sender, the cached first page and the server's need not agree (the
      // server may not sort by that field, or collates differently), so a row
      // missing from the server's page is no sign it is gone.
      const pruneCandidates = headRefresh && headMerge ? removedRows : cachedPage;
      const dateOrder = currentSort === 'newest' || currentSort === 'oldest';
      const shouldPrune =
        !shouldAppend &&
        isBasicQuery &&
        dateOrder &&
        pruneCandidates.length > 0 &&
        merged.length > 0;

      if (!isStaleRequest) {
        let nextMessages =
          headRefresh && headMerge
            ? headMerge.messages
            : shouldAppend
              ? mergeMessagePages(get(messages), merged, MAX_LIVE_MESSAGES)
              : merged;
        if (kept) {
          nextMessages = kept;
        } else if (headRefresh && headMerge?.replaced) {
          page.set(1);
          hasNextPage.set(Boolean(hasMore));
        }
        // Keep a just-sent message visible in Sent until the indexer reports it.
        if (folder === getSentFolderPath()) nextMessages = pendingInsertTracker.apply(nextMessages);
        messages.set(reuseUnchangedRows(get(messages), projectRows(nextMessages, folder)));
        if (
          allowAutoSelect &&
          merged.length &&
          (!get(selectedMessage) || get(selectedMessage)?.folder !== folder)
        ) {
          selectedMessage.set(findFirstMessage(projectRows(nextMessages, folder), currentSort));
        } else if (
          !merged.length &&
          get(selectedMessage)?.folder === folder &&
          !get(searchActive)
        ) {
          // Only clear selection when no results and search is NOT active.
          // When search is active, selectedMessage is managed by searchMessages(),
          // not loadMessages() — clearing it here would drop the active search result.
          selectedMessage.set(null);
        }
        if (removedRows.length) {
          clearRemovedSelection(new Set(removedRows.map((m) => String(m.id))));
        }
      }

      confirmFlagMutations(merged);
      if (folder === getSentFolderPath()) {
        pendingInsertTracker.confirm(new Set(merged.map((m) => m.id)));
      }

      let prunedIds: string[] = [];
      // Demo mode is fully IndexedDB-free: WebKitGTK (Tauri's Linux WebView)
      // stalls IndexedDB even on the main thread under the tauri:// scheme, so
      // ANY awaited db op can hang. Demo data is ephemeral and never needs
      // persisting, and markFolderAsRead reads the in-memory store (not
      // db.messages) in demo, so skip the write entirely. The visible list is
      // already updated by messages.set() above.
      if (!isDemoMode() && (merged.length || shouldPrune)) {
        // Resolve in-flight mutation IDs before opening the tx so we don't
        // clobber an optimistic move/label whose server round-trip hasn't
        // completed yet. If the queue read fails, skip pruning this pass.
        let queuedIds: Set<string> = new Set();
        let queueReadFailed = false;
        if (shouldPrune) {
          try {
            queuedIds = await getQueuedMessageIds(account);
          } catch {
            queueReadFailed = true;
          }
        }
        // `merged` came from a response fetched under `account`'s credentials,
        // and mapServerMessage passes a cached record straight through when it
        // already carries an account. Verify the two agree before this batch
        // becomes durable: a mismatch here files one account's mail under
        // another's partition, which survives reloads and does not self-heal.
        assertAccountScoped('mailboxStore.loadMessages', account, merged);
        // The list on screen already came from the network (messages.set
        // above); writing it to the cache is best-effort. A failed write —
        // most often App Lock engaging mid-load, which makes sealed writes
        // throw DbLockedError — used to abort the whole load and show
        // "Database is locked: ..." as the mailbox error.
        try {
          await db.transaction('rw', db.messages, db.messageBodies, async () => {
            // Projected first: a server row for a message just moved away
            // still names the old folder (the indexer lags), and writing it
            // would put the cached row back in that folder over the moved one.
            const cacheRows = projectRows(merged, folder);
            if (cacheRows.length) {
              await db.messages.bulkPut(
                cacheRows.map((msg) => ({
                  ...msg,
                  account,
                  updatedAt: Date.now(),
                })),
              );
            }
            if (shouldPrune && !queueReadFailed) {
              tracer.stage('cache_prune_start');
              const serverIds = new Set(merged.map((msg) => msg.id).filter(Boolean));
              // Protect optimistically-inserted Sent messages from the prune too,
              // until the server's list reports them.
              const pendingIds = new Set([
                ...getPendingDeleteIds(),
                ...pendingInsertTracker.getIds(),
              ]);
              prunedIds = computePrunedIds(pruneCandidates, {
                serverIds,
                pendingIds,
                queuedIds,
              });
              if (prunedIds.length) {
                const pairs = prunedIds.map((id) => [account, id]);
                await db.messages.bulkDelete(pairs);
                await db.messageBodies.bulkDelete(pairs);
              }
              tracer.stage('cache_prune_end', { count: prunedIds.length });
            }
          });
        } catch (cacheErr) {
          prunedIds = [];
          warn('[mailboxStore] Message list cache write skipped', cacheErr);
        }
        if (prunedIds.length) {
          // Search index removal lives outside the Dexie tx — awaiting a
          // non-Dexie promise inside a tx aborts it.
          searchStore.actions.removeFromIndex(prunedIds).catch(() => {});
        }
      }

      // Update in-memory cache with fresh network data
      if (merged.length) {
        folderMessageCache.set(`${account}:${folder}:${currentPage}`, {
          messages: merged,
          hasNextPage: Boolean(hasMore),
        });
      }

      if (folder === getSentFolderPath()) {
        refreshReplyTargets({ account, force: true }).catch(() => {});
      } else if (account === (Local.get('email') || 'default')) {
        // Keep Sent cached for compose autocomplete even if it is never
        // opened. After the list has loaded, so it never delays it.
        cacheSentRecipients({
          account,
          sentFolder: getKnownSentFolderPath(account),
          skipIds: getPendingDeleteIds().map(String),
        }).catch(() => {});
      }

      // Check quota and evict if needed (async, non-blocking)
      setTimeout(() => {
        cacheManager.checkQuotaAndEvict().catch((err) => {
          console.error('[mailboxStore] Quota check failed:', err);
          const toasts = get(toastsRef);
          if (err.name === 'QuotaExceededError' || err.message?.includes('quota')) {
            toasts?.show?.(i18n.t('ui.messages.mailboxStore.storageFull'), 'warning');
          }
        });
      }, 0);

      if (source !== 'worker' && !isDemoMode()) {
        // Update local search index with retry logic (fallback path).
        // Skipped in demo mode: indexing ephemeral demo messages is pointless.
        // Not waited for: the list is on screen already, and a search worker
        // that stalls or has crashed (seen on Linux/WebKitGTK, and wherever
        // the workers cannot start) never answers, which left the list marked
        // as loading for good: no later page was asked for, so scrolling
        // stopped at the rows it had.
        const index = () => searchStore.actions.indexMessages(merged);
        Promise.resolve()
          .then(index)
          .catch((err) => {
            warn('[mailboxStore] Search index update failed, retrying...', err);
            // Retry once after delay
            setTimeout(() => {
              Promise.resolve()
                .then(index)
                .catch((retryErr) => {
                  console.error('[mailboxStore] Search index retry failed:', retryErr);
                });
            }, 1000);
          });
      }
      if (!isStaleRequest) {
        loading.set(false);
        error.set('');
        // Update folder unread counts after loading messages
        updateFolderUnreadCounts();
      }
      resolveInflight(undefined);
      tracer.end({ status: isStaleRequest ? 'stale_request_cached' : 'ok', source });
    } catch (err: Loose) {
      const activeNow = Local.get('email') || 'default';
      const activeFolder = get(selectedFolder);
      if (
        isStaleListRequest({
          activeAccount: activeNow,
          account,
          activeFolder,
          folder,
          inFlightKey: inFlightMessageListRequest?.key,
          requestKey,
        })
      ) {
        resolveInflight(undefined);
        tracer.end({ status: 'stale_request_error' });
        return;
      }
      error.set(err?.message || i18n.t('errors.loadMessages'));
      loading.set(false);
      // A page that scrolling asked for and that failed is the next one to
      // ask for again. The page number stayed on it, so the next request was
      // for the page after it, and the list had a gap of a page for good.
      if (shouldAppend && !headRefresh && get(page) === viewPage) page.set(viewPage - 1);
      // Resolve (not reject) the dedup promise to avoid unhandled rejections
      // from concurrent callers — the error is already set in the store.
      resolveInflight(undefined);
      tracer.end({ status: 'error' });
    } finally {
      // Unblock any concurrent caller that deduped onto this request's promise
      // (line ~959). The no-content and transient-empty branches above can
      // return without resolving it; a still-pending deferred hangs those
      // callers — and their loading skeleton — forever. resolveInflight is
      // idempotent, so this is safe even when a success/error path already
      // resolved it.
      resolveInflight(undefined);
      // Clear in-flight tracking
      if (inFlightMessageListRequest?.key === requestKey) {
        inFlightMessageListRequest = null;
        // We were the final in-flight request and nothing superseded us, so no
        // later load will clear `loading`. The stale-request guards above gate
        // loading.set(false) behind !isStaleRequest, which can strand the
        // skeleton (loading=true) when concurrent demo-entry loaders flip the
        // selected folder mid-flight. Clear it here as a backstop.
        //
        // If the account or folder moved on while we waited, nothing has loaded
        // that view yet (it would own the in-flight slot otherwise). Clearing
        // loading there settled it on an empty list, which on a slow cold launch
        // showed "Inbox Zero" over cached mail until load() caught up. Load the
        // view that is on screen instead.
        if (get(loading)) {
          const viewNow = get(selectedFolder);
          const viewMovedOn =
            (Local.get('email') || 'default') !== account ||
            viewNow?.toUpperCase() !== folder?.toUpperCase();
          if (viewMovedOn && viewNow) void loadMessages().catch(() => {});
          else loading.set(false);
        }
      }
      // A refresh asked for while this load was in flight runs now, or after
      // the load that replaced this one.
      if (inflightEntry.trailing) {
        if (inFlightMessageListRequest) inFlightMessageListRequest.trailing = true;
        else void loadMessages({ refresh: true }).catch(() => {});
      }
    }
  };

  const resetForAccount = () => {
    inFlightMessageListRequest = null;
    // The delete and flag trackers are kept. They are keyed by message id,
    // which is unique across accounts, so they cannot touch another account's
    // rows, and clearing them meant a message archived in one account came
    // back if you switched away and back inside the backend's indexing lag.
    // The insert tracker holds a fully-formed envelope, not just an id, and
    // apply() re-injects it into any Sent load for the next 60 seconds. Left
    // uncleared, a message just sent from one account reappears inside a
    // different account's Sent folder — the only tracker of the three that can
    // put another mailbox's mail on screen, and the one that was missing here.
    pendingInsertTracker.clear();
    // Drop any in-flight search so its results cannot land in the next
    // account's list; the store's search generation is otherwise only bumped
    // by a newer search.
    searchMessagesGeneration += 1;
    if (searchRefreshTimer) clearTimeout(searchRefreshTimer);
    searchRefreshTimer = null;
    remoteRemovals = [];
    // Clear folder TTL cache so the next loadFolders() does a fresh fetch
    // instead of returning stale/empty data from a previous session.
    folderLoadState.clear();
  };

  const scheduleSyncRefresh = (folder: string, account: string) => {
    const now = Date.now();
    const recentlyRefreshed =
      lastSyncRefresh.account === account &&
      lastSyncRefresh.folder?.toUpperCase() === folder?.toUpperCase() &&
      now - lastSyncRefresh.at < 1000;
    if (recentlyRefreshed) return;
    if (syncRefreshTimer) clearTimeout(syncRefreshTimer);
    syncRefreshTimer = setTimeout(() => {
      syncRefreshTimer = null;
      if ((Local.get('email') || 'default') !== account) return;
      if (get(selectedFolder)?.toUpperCase() !== folder?.toUpperCase()) return;
      if (get(loading)) return;
      if (inFlightMessageListRequest) return; // Don't compete with user pagination
      // Skip refresh when search is active — the search view uses searchResults,
      // not messages. Calling loadMessages() during search can clear selectedMessage
      // if the API response differs from the search results.
      if (get(searchActive)) return;
      lastSyncRefresh = { account, folder, at: Date.now() };
      loadMessages({ refresh: true });
    }, 150);
  };

  // Re-run the active search without moving the selection, so results pick up
  // messages a sync just indexed.
  const refreshSearch = async () => {
    if (!get(searchActive)) return;
    const searchQuery = buildSearchQuery((get(query) || '').trim());
    if (!searchQuery) return;
    // (All inboxes: accounts still being searched are not started over)
    if (get(listAccounts) && get(searching)) return;
    const generation = ++searchMessagesGeneration;
    try {
      await searchList(
        searchQuery,
        () => generation !== searchMessagesGeneration || !get(searchActive),
        (results) => searchResults.set(results),
        { keep: true },
      );
    } catch (err) {
      warn('[mailboxStore] search refresh failed', err);
    }
  };
  const scheduleSearchRefresh = () => {
    if (searchRefreshTimer) clearTimeout(searchRefreshTimer);
    searchRefreshTimer = setTimeout(() => {
      searchRefreshTimer = null;
      refreshSearch().catch(() => {});
    }, 300);
  };

  onSyncTaskComplete((data: Loose) => {
    if (data?.taskType !== 'metadata' || !data?.folder) return;
    const account = data.account || Local.get('email') || 'default';
    if ((Local.get('email') || 'default') !== account) return;

    // Always update sidebar unread counts after metadata sync, even if the
    // user is viewing a different folder.  This keeps badge and folder counts
    // accurate for shared-inbox scenarios where another client changes flags.
    updateFolderUnreadCounts();

    if (get(selectedFolder)?.toUpperCase() !== data.folder?.toUpperCase()) return;
    if (get(searchActive)) scheduleSearchRefresh();
    // Refresh the message list to catch deletions/moves
    // that may have happened on server or in another session
    scheduleSyncRefresh(data.folder, account);
  });

  // ── Changes made by other clients (realtime events) ─────────────────────
  //
  // Events name mailboxes by id and messages by folder + UID (or id). These
  // apply them straight to the list on screen, the search results, the open
  // reader and IndexedDB, so a change shows without waiting for a reload and
  // also reaches rows beyond the first page and folders not on screen. They
  // work for any signed-in account: the cache of an account not on screen is
  // kept current too, and only the active account touches the visible stores.

  const isActiveAccountName = (account: string) => (Local.get('email') || 'default') === account;
  type RealtimeRow = { id?: unknown; folder?: unknown; uid?: unknown };
  // The results of a search in All inboxes are every account's, and two
  // accounts can each have a message with the same id or UID.
  const isOtherAccounts = (row: object, account: string) =>
    !sameAccount(accountOfMessage(row as { account?: string }), account);

  // Resolve an event's mailbox (id or path) to a folder path, or '' if unknown.
  // Current servers name the mailbox by id. When the folder records carry ids,
  // an id that matches none of them is not looked up by path: the event may be
  // about another account's mailbox of the same name.
  const resolveRealtimeFolder = async (account: string, mailbox: unknown, path: unknown) => {
    const id = typeof mailbox === 'string' ? mailbox : '';
    const named = typeof path === 'string' && path ? path : id;
    let sawIds = false;
    const find = (list: Array<{ id?: unknown; _id?: unknown; path?: string }>) => {
      const hasIds = list.some((f) => f?.id != null || f?._id != null);
      sawIds = sawIds || hasIds;
      const byId = id ? list.find((f) => String(f?.id ?? f?._id ?? '') === id) : null;
      if (byId || (id && hasIds && OBJECT_ID_PATTERN.test(id))) return byId || null;
      return (named && list.find((f) => sameFolderPath(f?.path, named))) || null;
    };
    if (isActiveAccountName(account)) {
      const match = find(get(folders) || []);
      if (match?.path) return match.path as string;
    }
    if (!isDemoMode()) {
      try {
        const match = find((await db.folders.where('account').equals(account).toArray()) || []);
        if (match?.path) return match.path as string;
      } catch (err) {
        warn('[mailboxStore] realtime folder lookup failed', err);
      }
    }
    if (sawIds && OBJECT_ID_PATTERN.test(id)) return '';
    return typeof path === 'string' ? path : '';
  };

  // Events that arrive together for one folder (Thunderbird stores
  // \Deleted, then expunges; a large change arrives in slices) share one read
  // of its rows while that read is in flight.
  const folderRowReads = new Map<string, Promise<RealtimeRow[]>>();
  const readFolderRows = (account: string, folder: string) => {
    const key = `${account}\u0000${folder}`;
    const inFlight = folderRowReads.get(key);
    if (inFlight) return inFlight;
    // Only what the UID match reads: the rows themselves are read again by
    // id afterwards. A full read cloned the whole folder to the main thread
    // for each realtime event naming a UID that is not on screen.
    const query = db.messages.where('[account+folder]').equals([account, folder]);
    const rows = Promise.resolve(
      typeof query.pickFields === 'function'
        ? query.pickFields(['id', 'folder', 'uid', 'Uid'])
        : query.toArray(),
    )
      .then((list) => (list || []) as RealtimeRow[])
      .finally(() => folderRowReads.delete(key));
    folderRowReads.set(key, rows);
    return rows;
  };

  // Ids of messages with a local move or delete still on its way to the
  // server. Their cached rows reflect that change, not the server's folder.
  const getLocallyMovingIds = async (account: string) => {
    const ids = new Set(getPendingDeleteIds().map(String));
    try {
      for (const id of await getQueuedMessageIds(account)) ids.add(String(id));
    } catch {
      // the queue is unreadable: rely on the pending tracker alone
    }
    return ids;
  };

  type RealtimeLocator = { folder: string; uids: Set<number>; ids: Set<string> };

  // Current cached rows an event names. Ids are read directly; UIDs are
  // resolved from the list on screen when possible, else from one read of
  // the folder. Rows are always read fresh by id, so a shared folder read
  // never writes back stale data.
  const readRealtimeRows = async (
    account: string,
    locator: RealtimeLocator,
  ): Promise<RealtimeRow[]> => {
    if (isDemoMode()) return [];
    const ids = new Set(locator.ids);
    if (locator.folder && locator.uids.size) {
      const unresolved = new Set(locator.uids);
      if (isActiveAccountName(account)) {
        for (const m of [...(get(messages) || []), ...(get(searchResults) || [])]) {
          if (m?.id == null || !matchesRemoteMessage(m, { ...locator, ids: undefined })) continue;
          if (isOtherAccounts(m, account)) continue;
          ids.add(String(m.id));
          unresolved.delete(Number(m.uid));
        }
      }
      if (unresolved.size) {
        const scope = { folder: locator.folder, uids: unresolved };
        for (const row of await readFolderRows(account, locator.folder)) {
          if (row?.id != null && matchesRemoteMessage(row, scope)) ids.add(String(row.id));
        }
      }
    }
    if (!ids.size) return [];
    const moving = await getLocallyMovingIds(account);
    const rows = await db.messages.bulkGet([...ids].map((id) => [account, id]) as never);
    return ((rows || []) as RealtimeRow[]).filter(
      (row) => row && !moving.has(String(row.id)) && matchesRemoteMessage(row, locator),
    );
  };

  // Removals stay noted for a few minutes: a sync or list load that fetched
  // its page before the change would otherwise write the rows back.
  const noteRemoteRemoval = (account: string, locator: RealtimeLocator) => {
    const now = Date.now();
    remoteRemovals = remoteRemovals.filter((entry) => entry.expiresAt > now);
    remoteRemovals.push({ ...locator, account, expiresAt: now + REMOTE_REMOVAL_TTL_MS });
  };
  const isRemotelyRemoved = (account: string, msg: RealtimeRow) => {
    if (!remoteRemovals.length) return false;
    const now = Date.now();
    return remoteRemovals.some(
      (entry) =>
        entry.account === account && entry.expiresAt > now && matchesRemoteMessage(msg, entry),
    );
  };

  // Drop rows again that a sync of the folder wrote back from a page it
  // fetched before they were removed.
  onSyncTaskComplete((data: { taskType?: string; account?: string; folder?: string }) => {
    if (data?.taskType !== 'metadata' && data?.taskType !== 'backfill') return;
    const account = data.account || Local.get('email') || 'default';
    const now = Date.now();
    const entries = remoteRemovals.filter(
      (entry) =>
        entry.account === account &&
        entry.expiresAt > now &&
        (!entry.folder || sameFolderPath(entry.folder, data.folder)),
    );
    if (!entries.length || isDemoMode()) return;
    (async () => {
      for (const entry of entries) {
        const keys = (await readRealtimeRows(account, entry)).map((row) => [account, row.id]);
        if (!keys.length) continue;
        await db.messages.bulkDelete(keys as never);
        await db.messageBodies.bulkDelete(keys as never);
        if (isActiveAccountName(account)) {
          searchStore.actions.removeFromIndex(keys.map(([, id]) => String(id))).catch(() => {});
        }
      }
    })().catch((err) => warn('[mailboxStore] realtime removal re-apply failed', err));
  });

  // Messages expunged from `folder`, or moved out of it. For a move into a
  // known folder the cached rows are moved with the destination UID (by
  // position in the lockstep lists) instead of being deleted.
  const removeRemoteMessages = async ({
    account,
    folder = '',
    uids = [],
    ids = [],
    destinationFolder = '',
    destinationUids = [],
    moved = false,
  }: {
    account: string;
    folder?: string;
    uids?: number[];
    ids?: string[];
    destinationFolder?: string;
    destinationUids?: number[];
    moved?: boolean;
  }) => {
    const locator = { folder, uids: new Set(uids), ids: new Set(ids.map(String)) };
    if (!locator.ids.size && !(folder && locator.uids.size)) return [];
    // A moved message keeps its id and may come back (delete, then undo), so
    // only its source UID is noted; UIDs are never reused in a mailbox.
    const noteRemoval = () => {
      if (!moved) noteRemoteRemoval(account, locator);
      else if (folder && locator.uids.size) {
        noteRemoteRemoval(account, { folder, uids: locator.uids, ids: new Set() });
      }
    };
    const removed = new Set<string>();
    const active = isActiveAccountName(account);
    const keep = (m: RealtimeRow) => {
      if (!matchesRemoteMessage(m, locator) || isOtherAccounts(m, account)) return true;
      if (m?.id != null) removed.add(String(m.id));
      return false;
    };
    // (a search in All inboxes lists other accounts' mail too)
    const results = get(searchResults) || [];
    const nextResults = results.filter(keep);
    if (nextResults.length !== results.length) searchResults.set(nextResults);
    if (active) {
      // update() builds on a removal still waiting for its frame
      messages.update((list) => {
        const nextList = (list || []).filter(keep);
        return nextList.length === (list || []).length ? list : nextList;
      });
      const selected = get(selectedMessage);
      if (selected) keep(selected);
      clearRemovedSelection(removed);
      if (folder) invalidateFolderInMemCache(account, folder);
      else folderMessageCache.clear();
      if (destinationFolder) invalidateFolderInMemCache(account, destinationFolder);
    }

    const movedRows: Array<RealtimeRow & Record<string, unknown>> = [];
    try {
      const rows = await readRealtimeRows(account, locator);
      const deleteKeys = [];
      for (const row of rows) {
        const id = String(row.id);
        removed.add(id);
        locator.ids.add(id);
        const byId = ids.length === destinationUids.length ? ids.indexOf(id) : -1;
        const index = byId >= 0 ? byId : uids.indexOf(Number(row.uid));
        const destinationUid = index >= 0 ? destinationUids[index] : undefined;
        if (destinationFolder && destinationUid) {
          movedRows.push({
            ...(row as object),
            account,
            folder: destinationFolder,
            uid: destinationUid,
            updatedAt: Date.now(),
          });
        } else {
          deleteKeys.push([account, row.id]);
        }
      }
      noteRemoval();
      if (deleteKeys.length) {
        await db.messages.bulkDelete(deleteKeys as never);
        await db.messageBodies.bulkDelete(deleteKeys as never);
      }
      if (movedRows.length) {
        await db.messages.bulkPut(movedRows as never);
        const bodies = await db.messageBodies.bulkGet(
          movedRows.map((row) => [account, row.id]) as never,
        );
        const movedBodies = ((bodies || []) as Array<Record<string, unknown> | undefined>)
          .filter(Boolean)
          .map((body) => ({ ...body, folder: destinationFolder, updatedAt: Date.now() }));
        if (movedBodies.length) await db.messageBodies.bulkPut(movedBodies as never);
      }
    } catch (err) {
      noteRemoval();
      warn('[mailboxStore] realtime cache removal failed', err);
    }

    if (active && removed.size) {
      const movedIds = new Set(movedRows.map((row) => String(row.id)));
      const gone = [...removed].filter((id) => !movedIds.has(id));
      if (gone.length) searchStore.actions.removeFromIndex(gone).catch(() => {});
      if (movedRows.length) searchStore.actions.indexMessages(movedRows as never).catch(() => {});
    }
    return [...removed];
  };

  // Shared by flag and label changes: patch matching rows on screen and in
  // IndexedDB with `change`, and drop any pending local change for them, since
  // the server now reports a newer state.
  const patchRemoteMessages = async (
    account: string,
    locator: RealtimeLocator,
    change: <T extends object>(msg: T) => T,
  ) => {
    if (!locator.ids.size && !(locator.folder && locator.uids.size)) return [];
    const patched = new Set<string>();
    const patch = <T extends RealtimeRow>(m: T): T => {
      if (!matchesRemoteMessage(m, locator) || isOtherAccounts(m, account)) return m;
      if (m?.id != null) {
        patched.add(String(m.id));
        noteFlagChange([String(m.id)]);
        supersedePendingFlag(account, String(m.id));
      }
      return change(m);
    };
    const results = get(searchResults) || [];
    const nextResults = results.map(patch);
    if (nextResults.some((m, idx) => m !== results[idx])) searchResults.set(nextResults);
    if (isActiveAccountName(account)) {
      messages.update((list) => {
        const nextList = (list || []).map(patch);
        return nextList.some((m, idx) => m !== list[idx]) ? nextList : list;
      });
      const selected = get(selectedMessage);
      const nextSelected = selected ? patch(selected) : selected;
      if (nextSelected !== selected) selectedMessage.set(nextSelected);
      if (locator.folder) invalidateFolderInMemCache(account, locator.folder);
      else folderMessageCache.clear();
    }

    try {
      const rows = await readRealtimeRows(account, locator);
      const changed = [];
      for (const row of rows) {
        patched.add(String(row.id));
        noteFlagChange([String(row.id)]);
        const next = change(row);
        if (next !== row) changed.push({ ...(next as object), account, updatedAt: Date.now() });
      }
      if (changed.length) await db.messages.bulkPut(changed as never);
    } catch (err) {
      warn('[mailboxStore] realtime cache update failed', err);
    }
    return [...patched];
  };

  const applyRemoteFlags = ({
    account,
    folder = '',
    uids = [],
    ids = [],
    action,
    flags = [],
  }: {
    account: string;
    folder?: string;
    uids?: number[];
    ids?: string[];
    action: string;
    flags?: string[];
  }) =>
    patchRemoteMessages(
      account,
      { folder, uids: new Set(uids), ids: new Set(ids.map(String)) },
      (msg) => applyRemoteFlagChange(msg, action, flags),
    );

  const applyRemoteLabels = ({
    account,
    folder = '',
    uids = [],
    ids = [],
    action,
    labels = [],
  }: {
    account: string;
    folder?: string;
    uids?: number[];
    ids?: string[];
    action: string;
    labels?: string[];
  }) =>
    patchRemoteMessages(
      account,
      { folder, uids: new Set(uids), ids: new Set(ids.map(String)) },
      (msg) => applyRemoteLabelChange(msg, action, labels),
    );

  /** Delete the cached messages of a folder, and what search has of them. */
  const dropCachedFolder = async (account: string, path: string) => {
    if (isActiveAccountName(account)) {
      const rows = await db.messages.where('[account+folder]').equals([account, path]).toArray();
      const ids = ((rows || []) as RealtimeRow[])
        .filter((m) => m?.id != null)
        .map((m) => String(m.id));
      if (ids.length) searchStore.actions.removeFromIndex(ids).catch(() => {});
    }
    await db.messages.where('[account+folder]').equals([account, path]).delete();
    await db.messageBodies.where('[account+folder]').equals([account, path]).delete();
  };

  // A folder renamed or deleted elsewhere: move or drop its cached messages,
  // and keep the view on a folder that exists.
  const applyRemoteMailboxChange = async ({
    account,
    type,
    path = '',
    oldPath = '',
    newPath = '',
  }: {
    account: string;
    type: 'renamed' | 'deleted' | 'created';
    path?: string;
    oldPath?: string;
    newPath?: string;
  }) => {
    const active = isActiveAccountName(account);
    const sameFolder = sameFolderPath;
    // A folder deleted and created again starts its UIDs over: removal notes
    // for the old folder would hide new messages there.
    const paths = [path, oldPath, newPath].filter(Boolean);
    remoteRemovals = remoteRemovals.filter(
      (entry) => entry.account !== account || !paths.some((p) => sameFolderPath(entry.folder, p)),
    );
    if (type === 'created') return;
    if (type === 'renamed') {
      if (
        !oldPath ||
        !newPath ||
        oldPath === newPath ||
        ALWAYS_PROTECTED.has(oldPath.toUpperCase())
      )
        return;
      // An IMAP message's id names its folder (imap-mapping.ts), so its copies
      // here are of no use under the new name: they are listed again.
      const idsNameFolder = getMailBackend(account)?.kind === 'imap';
      if (active) {
        if (idsNameFolder) {
          const inFolder = (m: Loose) => sameFolder(m?.folder, oldPath);
          const stale = [...(get(messages) || []), get(selectedMessage)].filter(inFolder);
          clearRemovedSelection(new Set(stale.map((m) => String(m!.id))));
          messages.update((list) => (list || []).filter((m) => !inFolder(m)));
        } else {
          messages.update((list) =>
            (list || []).map((m) =>
              sameFolder(m?.folder, oldPath) ? { ...m, folder: newPath } : m,
            ),
          );
        }
        invalidateFolderInMemCache(account, oldPath);
        const expanded = get(expandedFolders);
        if (expanded.has(oldPath)) {
          const next = new Set(expanded);
          next.delete(oldPath);
          next.add(newPath);
          expandedFolders.set(next);
          saveExpandedState(next);
        }
        if (sameFolder(get(selectedFolder), oldPath)) selectedFolder.set(newPath);
      }
      if (isDemoMode()) return;
      try {
        if (idsNameFolder) {
          await dropCachedFolder(account, oldPath);
        } else {
          await db.messages
            .where('[account+folder]')
            .equals([account, oldPath])
            .modify({ folder: newPath });
          await db.messageBodies
            .where('[account+folder]')
            .equals([account, oldPath])
            .modify({ folder: newPath });
        }
        await db.folders
          .where('[account+path]')
          .equals([account, oldPath])
          .modify({ path: newPath });
      } catch (err) {
        warn('[mailboxStore] realtime folder rename failed', err);
      }
      return;
    }

    if (type !== 'deleted' || !path || ALWAYS_PROTECTED.has(path.toUpperCase())) return;
    if (active) {
      const removedIds = new Set(
        (get(messages) || []).filter((m) => sameFolder(m?.folder, path)).map((m) => String(m.id)),
      );
      const selected = get(selectedMessage);
      if (selected && sameFolder(selected.folder, path)) removedIds.add(String(selected.id));
      clearRemovedSelection(removedIds);
      invalidateFolderInMemCache(account, path);
      const expanded = get(expandedFolders);
      if (expanded.has(path)) {
        const next = new Set(expanded);
        next.delete(path);
        expandedFolders.set(next);
        saveExpandedState(next);
      }
      folders.set((get(folders) || []).filter((f) => !sameFolder(f?.path, path)));
      if (sameFolder(get(selectedFolder), path)) {
        const inbox = (get(folders) || []).find((f) => f.path?.toUpperCase?.() === 'INBOX');
        selectFolder(inbox?.path || 'INBOX');
      }
    }
    if (isDemoMode()) return;
    try {
      await dropCachedFolder(account, path);
      await db.folders.where('[account+path]').equals([account, path]).delete();
    } catch (err) {
      warn('[mailboxStore] realtime folder delete failed', err);
    }
  };

  // A folder list is replaced, never changed in place, so what was found in
  // one is kept with it: with thousands of folders these lookups ran over the
  // whole list several times for every row drawn.
  const detectedFolders = new WeakMap<object, Map<string, string | undefined>>();
  const detectFolder = (
    list: Array<{ path?: string; name?: string; specialUse?: string | null }>,
    use: string,
    names: string[],
  ): string | undefined => {
    let found = detectedFolders.get(list);
    if (!found) {
      found = new Map();
      detectedFolders.set(list, found);
    }
    if (!found.has(use)) {
      // Strongest signal: IMAP specialUse flag, then the usual names
      const match =
        list.find((f) => f.specialUse === use) ||
        list.find(
          (f) =>
            names.includes((f.path || '').toUpperCase()) ||
            names.includes((f.name || '').toUpperCase()),
        );
      found.set(use, match?.path);
    }
    return found.get(use);
  };

  const getArchiveFolderPath = (currentAcct: string = activeAccountName()) => {
    // Check if user has set an account-specific custom archive folder
    const customFolder = getEffectiveSettingValue('archive_folder', {
      account: currentAcct,
    }) as string;

    if (customFolder) {
      return customFolder;
    }

    return detectFolder(foldersOf(currentAcct), '\\Archive', ['ARCHIVE']) || 'Archive';
  };

  const getTrashFolderPath = (currentAcct: string = activeAccountName()) => {
    // Check if user has set an account-specific custom trash folder
    const customFolder = getEffectiveSettingValue('trash_folder', {
      account: currentAcct,
    }) as string;
    if (customFolder) {
      return customFolder;
    }

    return detectFolder(foldersOf(currentAcct), '\\Trash', ['TRASH', 'DELETED']) || 'Trash';
  };

  const getSentFolderPath = (currentAcct: string = activeAccountName()) => {
    // Check if user has set an account-specific custom sent folder
    const customFolder = getEffectiveSettingValue('sent_folder', {
      account: currentAcct,
    }) as string;

    if (customFolder) {
      return customFolder;
    }

    return (
      detectFolder(foldersOf(currentAcct), '\\Sent', ['SENT', 'SENT MAIL', 'SENT ITEMS']) || 'Sent'
    );
  };

  /**
   * The Sent folder to read from the server, or null while it is not known:
   * the folders of the account on screen are not loaded yet (getSentFolderPath
   * then guesses "Sent"), or the path is not among them. Asking a server for a
   * folder it does not have failed with "Unknown Mailbox" (Gmail keeps Sent
   * at "[Gmail]/Sent Mail").
   */
  const getKnownSentFolderPath = (account?: string | null): string | null => {
    const active = Local.get('email') || 'default';
    if (account && account !== active) return null;
    // Right after a switch the list on screen is still the last account's:
    // its "Sent Mail" was asked of a Gmail account, over and over.
    if (foldersOwner && foldersOwner !== active) return null;
    const path = getSentFolderPath();
    const list = get(folders) || [];
    return list.some((f) => f.path === path) ? path : null;
  };

  // Surface a just-sent message in Sent immediately, without waiting for the
  // backend indexer (10-30s) to make it queryable. `raw` is the MessageCreate
  // response merged with the compose payload (id + envelope fields). We
  // normalize it, persist it to IDB, register it with the pending-insert
  // tracker (so a reload during the indexer-lag window re-injects it instead of
  // pruning it), and prepend it to the live list when Sent is on screen. The
  // real copy overwrites it by id once the sync catches up.
  const applyOptimisticSentMessage = async (
    raw: unknown,
    options: { account?: string | null; sentFolder?: string | null } = {},
  ) => {
    try {
      if (!raw) return null;
      const src = raw as Record<string, unknown>;
      const active = (Local.get('email') as string) || 'default';
      // The compose window sends as its own tab-scoped account, which on
      // desktop can differ from the account the main window is showing. A
      // copy sent as B must never enter A's tracker, list, or cache partition:
      // when the sender is not the active account, persist it under the
      // sender only and leave the screen alone.
      const account = options.account || active;
      const foreign = account !== active;
      const sentFolder = (foreign ? options.sentFolder : getSentFolderPath()) as string;
      if (!sentFolder) return null;

      const envelope: Loose = normalizeMessageForCache(src, sentFolder, account);
      if (!envelope?.id) return null;
      envelope.folder = sentFolder;
      if (!envelope.dateMs) {
        envelope.dateMs = Date.now();
        envelope.date = envelope.dateMs;
      }
      // Sent copies are authored by the user — always read.
      if (!envelope.flags?.length) envelope.flags = ['\\Seen'];
      envelope.is_unread = false;
      envelope.is_unread_index = 0;
      envelope.__optimistic = true;

      // Protect from the next loadMessages prune + re-inject into its replace.
      if (!foreign) pendingInsertTracker.add(envelope);

      // Persist so it survives navigation/reload until the real sync replaces it
      // (same id -> bulkPut overwrite, no duplicate). Best-effort: the cache is
      // optional and can stall under WebKitGTK.
      try {
        await db.messages.put({ ...envelope, account, updatedAt: Date.now() });
      } catch {
        // Cache write is best-effort; the tracker still keeps it on screen.
      }

      if (foreign) return envelope;

      // If the user is looking at Sent, show it now (dedup by id). `current` is
      // already the processed live list, so just prepend the fresh envelope.
      if (get(selectedFolder) === sentFolder) {
        const current = get(messages) || [];
        if (!current.some((m) => String(m?.id) === String(envelope.id))) {
          messages.set([envelope, ...current]);
        }
      }
      updateFolderUnreadCounts();
      return envelope;
    } catch (err) {
      warn('[mailbox] applyOptimisticSentMessage failed', err);
      return null;
    }
  };

  const getDraftsFolderPath = () => {
    // Check if user has set an account-specific custom drafts folder
    const currentAcct = Local.get('email') || 'default';
    const customFolder = getEffectiveSettingValue('drafts_folder', { account: currentAcct });

    if (customFolder) {
      return customFolder;
    }

    return detectFolder(get(folders) || [], '\\Drafts', ['DRAFTS', 'DRAFT']) || 'Drafts';
  };

  const updateSelectedMessage = (msg: Loose) => {
    selectedMessage.set(msg || null);
  };

  const archiveMessage = async (msg: Loose) => {
    if (!msg?.id) return;
    const target = getArchiveFolderPath(accountOfMessage(msg));
    if (!target) return;
    return moveMessage(msg, target, { stayInFolder: true, demoAction: i18n.t('actions.archive') });
  };

  const deleteMessage = async (msg: Loose, { permanent = false } = {}) => {
    if (!msg?.id) return;

    const account = accountOfMessage(msg);
    const trashPath = getTrashFolderPath(account);
    const msgFolder = (msg.folder || '').toUpperCase();
    const trashUpper = (trashPath || '').toUpperCase();
    const isInTrash =
      msgFolder === trashUpper ||
      msgFolder === 'TRASH' ||
      msgFolder === 'DELETED' ||
      msgFolder === 'DELETED ITEMS';

    // If not permanent delete and not already in Trash, move to Trash instead
    if (!permanent && !isInTrash) {
      if (trashPath) {
        return moveMessage(msg, trashPath, {
          stayInFolder: true,
          demoAction: i18n.t('ui.messages.demo.actions.MessageDelete'),
        });
      }
    }

    // Permanent delete, already in trash, or trash folder not found - use DELETE API
    if (!getMessageApiId(msg)) return;
    if (await demoRefuses((demo) => demo.deleteMessage())) {
      return { success: false, blocked: true };
    }

    const originalSelected = get(selectedMessage);

    // Optimistic remove from store, before any await so the row goes at once
    messages.update((list) => list.filter((m) => !sameMessage(m, msg)));
    addPendingDeletes([msg.id], { account });
    tellUnified(account, { removed: [msg.id] });
    reprojectSearchResults();
    noteUnreadMove(account, msg, null);
    if (sameMessage(originalSelected, msg)) {
      selectedMessage.set(null);
    }

    const turn = takeTurn(account, [msg.id]);
    try {
      await turn.before;
      await deleteForGood(account, msg, permanent, turn.hold);
    } finally {
      turn.done();
    }
  };

  // The rest of a permanent delete, once no earlier change to the message is
  // under way.
  const deleteForGood = async (
    account: string,
    shown: Loose,
    permanent: boolean,
    hold: (ids: unknown[]) => void,
  ) => {
    const msg = withCurrentId(shown);
    if (msg !== shown) {
      hold([msg.id]);
      addPendingDeletes([msg.id], { account });
    }
    const recordId = msg.id;
    const apiId = currentId(getMessageApiId(msg), account);

    // Snapshot the row before the destructive write below, so a permanently
    // failed delete can restore it exactly (see revertFailedMutation).
    const snapshot = recordId != null ? await db.messages.get([account, recordId]) : null;

    // Invalidate in-memory folder cache so stale entries don't reappear on refresh
    invalidateFolderInMemCache(account, msg.folder);

    // Update IDB cache immediately (optimistic)
    if (recordId != null) {
      await db.messages
        .where('[account+id]')
        .equals([account, recordId])
        .delete()
        .catch(() => {});
      await db.messageBodies
        .where('[account+id]')
        .equals([account, recordId])
        .delete()
        .catch(() => {});
    }
    // (the search index is the account on screen's)
    if (isOnScreen(account)) await searchStore.actions.removeFromIndex([msg.id]).catch(() => {});

    // Sync to server or queue for later. snapshot is the pre-delete row (not
    // the body — bodies are lazily refetched from the server on open, so
    // restoring the header/envelope row is enough for a revert).
    const mutationPayload = {
      messageId: apiId,
      internalId: recordId,
      subject: msg.subject,
      permanent,
      sourceFolder: msg.folder,
      snapshot: snapshot || null,
    };

    if (!isOnline()) {
      await queueMutation('delete', mutationPayload, { account });
      return;
    }

    try {
      await applyIdRemap(
        account,
        await requireMailBackend(account).deleteMessage(apiId!, { permanent: Boolean(permanent) }),
      );
      settleUnreadChange(recordId, account);
      settlePendingDeletes([msg.id]);
    } catch (err: Loose) {
      // 404 means the message is already gone server-side — treat as success
      const is404 = err?.status === 404 || /not (found|exist)/i.test(err?.message || '');
      if (is404) {
        settleUnreadChange(recordId, account);
        settlePendingDeletes([msg.id]);
      }
      if (!is404) {
        warn('deleteMessage failed, queuing for retry', err);
        await queueMutation('delete', mutationPayload, { account });
      }
    }
  };

  /**
   * Bulk delete messages - optimized for performance
   * Non-permanent deletes use bulkMoveMessages to Trash
   * Messages already in Trash are permanently deleted
   */
  const bulkDeleteMessages = async (messagesToDelete: Loose, { permanent = false } = {}) => {
    if (!messagesToDelete?.length) return { success: 0, failed: 0 };
    return perAccount(messagesToDelete, (account, rows) =>
      deleteInAccount(account, rows, { permanent }),
    );
  };

  const deleteInAccount = async (
    account: string,
    messagesToDelete: Loose,
    { permanent = false } = {},
  ): Promise<BulkResult> => {
    const trashPath = getTrashFolderPath(account);
    const trashUpper = (trashPath || '').toUpperCase();
    const isTrashFolder = (folder: string) => {
      const folderUpper = (folder || '').toUpperCase();
      return (
        folderUpper === trashUpper ||
        folderUpper === 'TRASH' ||
        folderUpper === 'DELETED' ||
        folderUpper === 'DELETED ITEMS'
      );
    };

    // For non-permanent deletes, separate messages already in trash from others
    if (!permanent && trashPath) {
      const inTrash = messagesToDelete.filter((msg: Loose) => isTrashFolder(msg.folder));
      const notInTrash = messagesToDelete.filter((msg: Loose) => !isTrashFolder(msg.folder));

      // Move messages not in trash to trash
      let moveResults = { success: 0, failed: 0 };
      if (notInTrash.length) {
        moveResults = await moveInAccount(account, notInTrash, trashPath, {
          demoAction: i18n.t('ui.messages.demo.actions.MessageDelete'),
        });
      }

      // Permanently delete messages already in trash
      if (inTrash.length) {
        const deleteResults = await deleteInAccount(account, inTrash, { permanent: true });
        return {
          success: moveResults.success + deleteResults.success,
          failed: moveResults.failed + deleteResults.failed,
        };
      }

      return moveResults;
    }

    // Permanent delete - process with parallel API calls
    const shown = messagesToDelete.filter((msg: Loose) => msg?.id && getMessageApiId(msg));

    if (!shown.length) return { success: 0, failed: 0 };

    if (await demoRefuses((demo) => demo.deleteMessage())) {
      return { success: 0, failed: shown.length, blocked: true };
    }

    // Optimistic UI update - remove all messages at once, before any await,
    // so the rows go the moment the user acts.
    const idsToRemove = new Set<string>(shown.map((m: Loose) => m.id));
    if (isOnScreen(account)) {
      messages.update((list) => list.filter((m) => !idsToRemove.has(m.id)));
    }
    addPendingDeletes([...idsToRemove], { account });
    tellUnified(account, { removed: [...idsToRemove] });
    reprojectSearchResults();
    clearRemovedSelection(new Set([...idsToRemove].map(String)), account);
    for (const msg of shown) noteUnreadMove(account, msg, null);

    const turn = takeTurn(
      account,
      shown.map((m: Loose) => m.id),
    );
    try {
      await turn.before;
      const validMessages = shown.map(withCurrentId);
      const renumbered = validMessages
        .filter((m: Loose, idx: number) => m !== shown[idx])
        .map((m: Loose) => m.id);
      if (renumbered.length) {
        turn.hold(renumbered);
        addPendingDeletes(renumbered, { account });
      }
      return await deleteManyForGood(account, validMessages, permanent);
    } finally {
      turn.done();
    }
  };

  const deleteManyForGood = async (
    account: string,
    validMessages: Loose,
    permanent: boolean,
  ): Promise<BulkResult> => {
    // Rows as they are before the delete, so a delete that fails for good can
    // put them back (see revertFailedMutation). The IDB rows are only deleted
    // further down, so reading them after the optimistic removal is safe.
    const snapshots = new Map<unknown, unknown>();
    try {
      const rows = await db.messages.bulkGet(validMessages.map((m: Loose) => [account, m.id]));
      validMessages.forEach((m: Loose, idx: number) => {
        if (rows?.[idx]) snapshots.set(m.id, rows[idx]);
      });
    } catch {
      // No snapshots: a failed delete then converges on the next sync.
    }

    // Invalidate in-memory folder cache so stale entries don't reappear on refresh
    const affectedFolders = new Set<string>(
      validMessages.map((m: Loose) => m.folder).filter(Boolean),
    );
    for (const folder of affectedFolders) {
      invalidateFolderInMemCache(account, folder);
    }

    // Clear selection for deleted messages
    uncheckRemoved(new Set(validMessages.map((m: Loose) => m.id)), account);

    // Sent through the backend of the account the messages belong to, even if
    // the user switches accounts while a long bulk delete is still running.
    // Process API calls in parallel
    const CONCURRENCY = capabilitiesFor(account).changesAtOnce;
    const results = [];
    const successfulDeletes = [];
    const queuedDeletes = [];

    for (let i = 0; i < validMessages.length; i += CONCURRENCY) {
      const chunk = validMessages.slice(i, i + CONCURRENCY);
      const chunkResults = await Promise.allSettled(
        chunk.map(async (msg: Loose) => {
          const apiId = currentId(getMessageApiId(msg), account);
          await applyIdRemap(
            account,
            await requireMailBackend(account).deleteMessage(apiId!, {
              permanent: Boolean(permanent),
            }),
          );
          return msg;
        }),
      );
      for (let idx = 0; idx < chunkResults.length; idx++) {
        const result = chunkResults[idx];
        if (result.status === 'fulfilled') {
          successfulDeletes.push(chunk[idx]);
          results.push(true);
        } else {
          // Treat 404 / "not found" as success — the message is already
          // gone server-side (e.g. expunged by another client or cleanup job).
          const reason = result.reason;
          const is404 = reason?.status === 404 || /not (found|exist)/i.test(reason?.message || '');
          if (is404) {
            successfulDeletes.push(chunk[idx]);
            results.push(true);
          } else {
            results.push(false);
            // Queued for retry. The cached row goes too (below), as in the
            // single-message path, or it would come back once the pending
            // delete expires; the snapshot restores it if the retry fails.
            const failedMsg = chunk[idx];
            const failedApiId = getMessageApiId(failedMsg);
            if (failedApiId) {
              await queueMutation(
                'delete',
                {
                  messageId: failedApiId,
                  internalId: failedMsg.id,
                  subject: failedMsg.subject,
                  permanent,
                  sourceFolder: failedMsg.folder,
                  snapshot: snapshots.get(failedMsg.id) || null,
                },
                { account },
              );
              queuedDeletes.push(failedMsg);
            }
          }
        }
      }
    }

    for (const msg of successfulDeletes) settleUnreadChange(msg.id, account);
    settlePendingDeletes(successfulDeletes.map((m) => m.id));

    // Batch DB cleanup for deleted and queued messages
    const removed = [...successfulDeletes, ...queuedDeletes];
    if (removed.length > 0) {
      try {
        const deleteIds = removed.map((m) => m.id);
        const keys = deleteIds.map((id) => [account, id]);
        await db.messages.bulkDelete(keys);
        await db.messageBodies.bulkDelete(keys);
        if (isOnScreen(account)) await searchStore.actions.removeFromIndex(deleteIds);
      } catch (err) {
        console.error('bulkDeleteMessages DB cleanup failed', err);
      }
    }

    return {
      success: results.filter(Boolean).length,
      failed: results.length - results.filter(Boolean).length,
    };
  };

  /**
   * Give cached messages the ids the server now knows them by.
   *
   * On an IMAP server a message's id names its folder and its number there,
   * so a move changes it. The row was already moved to the new folder under
   * its old id (the optimistic update). Left like that, the next sync adds
   * the message again under the new id and the list shows it twice until the
   * old row is found to be gone. An empty map (the Forward Email API, whose
   * ids never change) does nothing.
   */
  const applyIdRemap = async (account: string, remap: IdRemap | void) => {
    const changes = Object.entries(remap || {}).filter(([from, to]) => from && to && from !== to);
    if (!changes.length) return;
    pendingDeleteTracker.rename(changes, account);
    for (const [oldId, newId] of changes) {
      const ref = parseImapMessageId(newId);
      const patch = { id: newId, ...(ref ? { uid: ref.uid, folder: ref.folder } : {}) };
      try {
        const row = await db.messages.get([account, oldId]);
        if (row) {
          // A sync that ran first already stored it under the new id; its
          // copy is the newer one.
          const synced = await db.messages.get([account, newId]);
          const next = { ...row, ...synced, ...patch, account, updatedAt: Date.now() };
          await db.messages.put(next);
          await db.messages.where('[account+id]').equals([account, oldId]).delete();
          // (the search index is the account on screen's)
          if (isOnScreen(account)) {
            await searchStore.actions.removeFromIndex([oldId]).catch(() => {});
            await searchStore.actions.indexMessages([next]).catch(() => {});
          }
        }
        const body = await db.messageBodies.get([account, oldId]);
        if (body) {
          await db.messageBodies.put({
            ...body,
            id: newId,
            ...(ref ? { folder: ref.folder } : {}),
            updatedAt: Date.now(),
          });
          await db.messageBodies.where('[account+id]').equals([account, oldId]).delete();
        }
      } catch (err) {
        // The cache is corrected by the next sync either way.
        warn('applyIdRemap cache update failed', err);
      }
      if (ref) invalidateFolderInMemCache(account, ref.folder);
    }
    tellUnified(account, { reload: true });
    if ((Local.get('email') || 'default') !== account) return;
    const renamed = new Map(changes);
    const rename = (m: Loose) => {
      const next = m?.id != null ? renamed.get(String(m.id)) : undefined;
      if (!next) return m;
      const ref = parseImapMessageId(next);
      return { ...m, id: next, ...(ref ? { uid: ref.uid, folder: ref.folder } : {}) };
    };
    const list = get(messages) || [];
    if (list.some((m) => renamed.has(String(m?.id)))) {
      const taken = new Set(list.map((m) => String(m?.id)));
      // Where a sync already listed the new id, the old row is the duplicate.
      messages.set(
        list
          .filter((m) => !(renamed.has(String(m?.id)) && taken.has(renamed.get(String(m.id))!)))
          .map(rename),
      );
    }
    const selected = get(selectedMessage);
    if (selected?.id != null && renamed.has(String(selected.id))) {
      selectedMessage.set(rename(selected));
    }
  };

  const moveMessage = async (
    msg: Loose,
    targetOverride: Loose,
    {
      stayInFolder = true,
      allowFromSent = false,
      demoAction = i18n.t('actions.move'),
      offerUndo = true,
    } = {},
  ) => {
    // (a row shown before an earlier move of it came back: see withCurrentId)
    const shown = msg;
    msg = withCurrentId(msg);
    let staleId = shown !== msg ? shown.id : null;
    let apiId = getMessageApiId(msg);
    if (!apiId) return { success: false };
    const target = targetOverride;
    if (!target || target === msg.folder) return { success: false };
    const account = accountOfMessage(msg);

    // Prevent moving messages out of the active Sent folder (except to Trash)
    if (!allowFromSent) {
      const sentPath = getSentFolderPath(account);
      const msgFolder = (msg.folder || '').toUpperCase();
      const sentUpper = (sentPath || '').toUpperCase();
      if (sentUpper && msgFolder === sentUpper) {
        const trashPath = getTrashFolderPath(account);
        const trashUpper = (trashPath || '').toUpperCase();
        if (target.toUpperCase() !== trashUpper) {
          const toasts = get(toastsRef);
          toasts?.show?.(i18n.t('ui.messages.mailboxStore.cannotMoveFromSent'), 'info');
          return { success: false };
        }
      }
    }

    if (await demoRefuses((demo) => demo.moveMessage(apiId!, target, { label: demoAction }))) {
      return { success: false, blocked: true };
    }

    let recordId = msg.id;
    const result = { success: false };

    // (All inboxes is the list on screen while it is open)
    const originalList = stayInFolder ? get(listOverride) || get(messages) : null;
    const originalSelected = stayInFolder ? get(selectedMessage) : null;
    noteUnreadMove(account, msg, target);

    // Optimistic update
    if (stayInFolder) {
      const stale = staleId == null ? null : { ...msg, id: staleId };
      messages.update((list) => list.filter((m) => !sameMessage(m, msg) && !sameMessage(m, stale)));
      addPendingDeletes([msg.id], {
        sourceFolder: msg.folder,
        targetFolder: target,
        row: { ...msg, folder: target, uid: null },
        account,
      });
      tellUnified(
        account,
        sameFolderPath(target, 'INBOX')
          ? { rows: [{ ...msg, folder: target, uid: null }] }
          : { removed: [msg.id] },
      );
      reprojectSearchResults();
      if (sameMessage(originalSelected, msg) || sameMessage(originalSelected, stale)) {
        // Apple Mail-style smart direction: if the message below is read
        // and the one above is unread, advance UP instead of down. Without
        // this we always advance down even when the user is reading from
        // the bottom of their unread stack. Also updates BOTH selection
        // stores in lock-step so the row highlight (selectedConversation)
        // and the header subject (selectedMessage) stay consistent —
        // previously only selectedMessage was updated, which is why the
        // subject moved but the highlight stayed on the moved row.
        // Picked from the list before the removal: in the list after it the
        // moved message is gone, so nextCandidate could not find it and fell
        // back to the top row, and the reader jumped there first.
        const nextSelected = nextCandidate({
          list: originalList as Loose,
          threadingEnabled: false,
          selectedMessage: originalSelected as Loose,
          selectedConversation: get(selectedConversation),
          advance: normalizeReaderAdvance(getEffectiveSettingValue('reader_advance')),
        });
        selectedConversationIds.set([]);
        selectedMessage.set(nextSelected);
        selectedConversation.set(nextSelected);
      }
    }

    const turn = takeTurn(account, [msg.id]);
    try {
      if (!stayInFolder) {
        selectedFolder.set(target);
        page.set(1);
        await loadMessages();
      }

      if (turn.before) {
        await turn.before;
        const moved = withCurrentId(msg);
        if (moved !== msg) {
          staleId = msg.id;
          msg = moved;
          apiId = getMessageApiId(msg);
          recordId = msg.id;
          turn.hold([msg.id]);
          if (stayInFolder) {
            addPendingDeletes([msg.id], {
              sourceFolder: msg.folder,
              targetFolder: target,
              row: { ...msg, folder: target, uid: null },
              account,
            });
          }
        }
      }

      // Invalidate in-memory folder cache so stale entries don't reappear on refresh
      invalidateFolderInMemCache(account, msg.folder);
      // The target folder's cached view is stale too (it doesn't include the
      // moved message yet), so drop it as well.
      invalidateFolderInMemCache(account, target);

      // Update IDB cache immediately (optimistic)
      if (recordId != null) {
        try {
          const existing = await db.messages.get([account, recordId]);
          const updated = {
            ...(existing || msg),
            id: recordId,
            account,
            folder: target,
            // The UID belongs to the source folder; the target assigns a new
            // one, which the next sync fills in. Kept, it would match a
            // different message in the target folder named by a later event.
            uid: null,
            labels: existing?.labels ?? msg.labels ?? [],
            updatedAt: Date.now(),
          };
          await db.messages.put(updated);
          await forgetStaleRow(account, staleId);
          const bodyRecord = await db.messageBodies.get([account, recordId]);
          if (bodyRecord) {
            await db.messageBodies.put({
              ...bodyRecord,
              folder: target,
              updatedAt: Date.now(),
            });
          }
          if (isOnScreen(account)) await searchStore.actions.indexMessages([updated]);
        } catch {
          // IDB update is best-effort
        }
      } else if (isOnScreen(account)) {
        await searchStore.actions.indexMessages([{ ...msg, folder: target }]).catch(() => {});
      }

      // Sync to server or queue for later. sourceFolder lets a permanently
      // failed mutation restore the pre-move folder.
      const mutationPayload = {
        messageId: apiId,
        internalId: recordId,
        subject: msg.subject,
        targetFolder: target,
        sourceFolder: msg.folder,
      };

      if (!isOnline()) {
        await queueMutation('move', mutationPayload, { account });
        result.success = true;
        return result;
      }

      try {
        const remap = await requireMailBackend(account).moveMessage(apiId!, target);
        await applyIdRemap(account, remap);
        settleUnreadChange(recordId, account);
        settlePendingDeletes([msg.id]);
        result.success = true;
        // Only a move the server has made can be undone; a queued one has not
        // happened yet.
        const undoId = idAfterMove(account, apiId!, remap, recordId);
        if (offerUndo && msg.folder && undoId != null) {
          noteMoved(account, target, [{ id: undoId, from: msg.folder, message: { ...msg } }]);
        }
      } catch (err) {
        warn('moveMessage failed, queuing for retry', err);
        await queueMutation('move', mutationPayload, { account });
        result.success = true; // Queued successfully, treat as success from UI perspective
      }
    } finally {
      turn.done();
    }

    // Reconcile with the server after the optimistic update so any new
    // messages that arrived between the move and now appear immediately,
    // rather than waiting for the next websocket NEW_MESSAGE tick. Without
    // this users report "new emails don't show up until I click away and
    // back" after a drag-drop. Fire-and-forget: don't block the caller.
    // (The list underneath All inboxes is the account on screen's.)
    if (stayInFolder && isOnScreen(account)) {
      void loadMessages().catch(() => {});
    }

    // Recount folder badges directly. The loadMessages call above is deduped
    // when several moves run at once (drag-drop loops call moveMessage per
    // message), so its own recount can fire before the last move lands in
    // db.messages and the target folder (often a just-created one) keeps a
    // stale zero. Fire-and-forget.
    void updateFolderUnreadCounts().catch(() => {});

    return result;
  };

  /**
   * Bulk move messages - optimized for performance
   * Batches UI updates, API calls, DB writes, and search indexing
   */
  // The id a moved message has now, for undoing the move. On a server where
  // a move changes the id (IMAP) and the new one could not be found (a
  // message without a Message-ID), there is nothing to move back: the old id
  // names a message already gone from its folder, and moving it would be a
  // silent no-op. Null then, and the move is not offered for undo.
  const idAfterMove = (
    account: string,
    oldId: string | number,
    remap: Record<string, string> | null | undefined,
    fallback: string | number,
  ): string | number | null => {
    const next = remap?.[String(oldId)];
    if (next) return next;
    return requireMailBackend(account).kind === 'imap' ? null : fallback;
  };

  // `target` is a folder path, or a kind of folder ({ role }) for a selection
  // across accounts: each account's messages go to its own Archive, Trash,
  // Junk or Inbox.
  const bulkMoveMessages = async (
    messagesToMove: Loose,
    target: string | { role: FolderRole },
    options: { demoAction?: string; offerUndo?: boolean; queueFailed?: boolean } = {},
  ) => {
    if (!target || !messagesToMove?.length) return { success: 0, failed: 0 };
    return perAccount(messagesToMove, (account, rows) =>
      moveInAccount(
        account,
        rows,
        typeof target === 'string' ? target : folderByRole(account, target.role),
        options,
      ),
    );
  };

  const moveInAccount = async (
    account: string,
    messagesToMove: Loose,
    target: string,
    { demoAction = i18n.t('actions.move'), offerUndo = true, queueFailed = true } = {},
  ): Promise<BulkResult> => {
    if (!target || !messagesToMove?.length) return { success: 0, failed: 0 };

    const sentPath = getSentFolderPath(account);
    const sentUpper = (sentPath || '').toUpperCase();
    const trashPath = getTrashFolderPath(account);
    const trashUpper = (trashPath || '').toUpperCase();
    const targetUpper = target.toUpperCase();

    // Filter out messages that can't be moved (active sent folder unless moving to trash, same folder, no API id)
    let keptInSent = false;
    const filtered = messagesToMove.filter((msg: Loose) => {
      const msgFolder = (msg.folder || '').toUpperCase();
      if (msg.folder === target) return false;
      if (sentUpper && msgFolder === sentUpper && targetUpper !== trashUpper) {
        keptInSent = true;
        return false;
      }
      if (!getMessageApiId(msg)) return false;
      return true;
    });

    // (old ids of rows shown before an earlier move came back, by current id)
    const staleIds = new Map<string, unknown>();
    const validMessages = filtered.map((msg: Loose) => {
      const current = withCurrentId(msg);
      if (current !== msg) staleIds.set(String(current.id), msg.id);
      return current;
    });
    if (!validMessages.length) {
      // (as moveMessage says it for one message)
      if (keptInSent) {
        get(toastsRef)?.show?.(i18n.t('ui.messages.mailboxStore.cannotMoveFromSent'), 'info');
      }
      return { success: 0, failed: 0 };
    }

    if (
      await demoRefuses((demo) =>
        demo.moveMessage(getMessageApiId(validMessages[0])!, target, { label: demoAction }),
      )
    ) {
      return { success: 0, failed: validMessages.length, blocked: true };
    }

    // Optimistic UI update - remove all messages at once
    const idsToRemove = new Set([...validMessages.map((m: Loose) => m.id), ...staleIds.values()]);
    if (isOnScreen(account)) {
      messages.update((list) => list.filter((m) => !idsToRemove.has(m.id)));
    }
    // Per message: a selection can span folders (search results), and each
    // row is hidden only in the folder it left.
    for (const msg of validMessages) {
      addPendingDeletes([msg.id], {
        sourceFolder: msg.folder,
        targetFolder: target,
        row: { ...msg, folder: target, uid: null },
        account,
      });
    }
    tellUnified(
      account,
      sameFolderPath(target, 'INBOX')
        ? { rows: validMessages.map((msg: Loose) => ({ ...msg, folder: target, uid: null })) }
        : { removed: [...idsToRemove] },
    );
    reprojectSearchResults();
    clearRemovedSelection(new Set([...idsToRemove].map(String)), account);
    for (const msg of validMessages) noteUnreadMove(account, msg, target);

    // Invalidate in-memory folder cache so stale entries don't reappear on refresh
    const affectedFolders = new Set<string>(
      validMessages.map((m: Loose) => m.folder).filter(Boolean),
    );
    for (const folder of affectedFolders) {
      invalidateFolderInMemCache(account, folder);
    }
    // The TARGET folder's cache is just as stale. Without this, a previously
    // viewed folder shows its old contents (missing the moved messages) on
    // next selection.
    invalidateFolderInMemCache(account, target);

    // Clear selection for moved messages
    uncheckRemoved(idsToRemove, account);

    const turn = takeTurn(
      account,
      validMessages.map((m: Loose) => m.id),
    );
    try {
      if (turn.before) {
        await turn.before;
        validMessages.forEach((msg: Loose, idx: number) => {
          const moved = withCurrentId(msg);
          if (moved === msg) return;
          staleIds.set(String(moved.id), msg.id);
          validMessages[idx] = moved;
          turn.hold([moved.id]);
          addPendingDeletes([moved.id], {
            sourceFolder: moved.folder,
            targetFolder: target,
            row: { ...moved, folder: target, uid: null },
            account,
          });
        });
      }

      // Sent through the backend of the account the messages belong to, even if
      // the user switches accounts while a long bulk move is still running.
      // Process API calls in parallel with concurrency limit
      const CONCURRENCY = capabilitiesFor(account).changesAtOnce;
      const results = [];
      const successfulMoves = [];
      const queuedMoves = [];
      // New ids from a server where a move changes them (IMAP). Applied after
      // the cached rows are moved below: renamed first, those rows would not be
      // found under the ids this function still holds, and the source folder
      // would keep a stale copy of each message.
      const remaps: Loose[] = [];

      for (let i = 0; i < validMessages.length; i += CONCURRENCY) {
        const chunk = validMessages.slice(i, i + CONCURRENCY);
        const chunkResults = await Promise.allSettled(
          chunk.map(async (msg: Loose) => {
            const apiId = currentId(getMessageApiId(msg), account);
            const remap = await requireMailBackend(account).moveMessage(apiId!, target);
            // Known at once: the cached rows are renamed below, after the batch,
            // and a change made meanwhile has to find the message.
            pendingDeleteTracker.rename(Object.entries(remap || {}), account);
            remaps.push(remap);
            return msg;
          }),
        );
        for (let idx = 0; idx < chunkResults.length; idx++) {
          const result = chunkResults[idx];
          if (result.status === 'fulfilled') {
            successfulMoves.push(chunk[idx]);
            results.push(true);
          } else {
            results.push(false);
            // An undo that the server refused is not retried: the message is
            // most likely gone (Trash emptied, deleted elsewhere), and a queued
            // retry would put its row back in the folder it came from.
            if (!queueFailed) continue;
            // Queued for retry. The cached row moves too (below), as in the
            // single-message path, or the message would reappear in the source
            // folder once the pending delete expires while still offline. A
            // retry that fails for good moves it back (revertFailedMutation).
            const failedMsg = chunk[idx];
            const failedApiId = getMessageApiId(failedMsg);
            if (failedApiId) {
              await queueMutation(
                'move',
                {
                  messageId: failedApiId,
                  internalId: failedMsg.id,
                  subject: failedMsg.subject,
                  targetFolder: target,
                  sourceFolder: failedMsg.folder,
                },
                { account },
              );
              queuedMoves.push(failedMsg);
            }
          }
        }
      }

      for (const msg of successfulMoves) settleUnreadChange(msg.id, account);
      settlePendingDeletes(successfulMoves.map((m) => m.id));

      // Batch DB updates for moved and queued messages
      const moved = [...successfulMoves, ...queuedMoves];
      if (moved.length > 0) {
        try {
          // Get existing records in batch
          const recordIds = moved.map((m) => [account, m.id]);
          const existingMessages = await db.messages.bulkGet(recordIds);
          const existingBodies = await db.messageBodies.bulkGet(recordIds);

          // Prepare batch updates — use normalizeMessageForCache as fallback
          // when the IDB record is missing, to ensure only cloneable data is sent
          // to the db worker via postMessage
          const messageUpdates = moved.map((msg, idx) => ({
            ...(existingMessages[idx] || normalizeMessageForCache(msg, msg.folder, account)),
            id: msg.id,
            account,
            folder: target,
            // The source UID means another message in the target (see moveMessage).
            uid: null,
            // A copy: the row on screen is a reactive object, which the
            // database worker cannot be sent.
            labels: Array.from(existingMessages[idx]?.labels ?? msg.labels ?? []),
            updatedAt: Date.now(),
          }));

          const bodyUpdates = existingBodies
            .map((body: Loose) =>
              body ? { ...body, folder: target, updatedAt: Date.now() } : null,
            )
            .filter(Boolean);

          // Batch write to DB
          await db.messages.bulkPut(messageUpdates);
          if (bodyUpdates.length) {
            await db.messageBodies.bulkPut(bodyUpdates);
          }
          for (const staleId of staleIds.values()) await forgetStaleRow(account, staleId);

          // Batch index for search
          if (isOnScreen(account)) await searchStore.actions.indexMessages(messageUpdates);
        } catch (err) {
          console.error('bulkMoveMessages DB update failed', err);
        }

        for (const remap of remaps) await applyIdRemap(account, remap);

        if (offerUndo && successfulMoves.length) {
          const newIds = Object.assign({}, ...remaps.map((remap) => remap || {}));
          noteMoved(
            account,
            target,
            successfulMoves
              .map((msg) => ({ msg, id: idAfterMove(account, msg.id, newIds, msg.id) }))
              .filter(({ msg, id }) => msg.folder && id != null)
              .map(({ msg, id }) => ({
                id: id as string | number,
                from: msg.folder,
                message: { ...msg },
              })),
          );
        }

        // Recount sidebar folder badges now that db.messages has the moved
        // messages under the target folder. Without this the target folder
        // (especially a just-created one) shows a stale zero until the next
        // full folder refresh or re-login. Not waited for: the caller's notice
        // ("Reported to … and moved to Spam") and cleared selection came only
        // after the recount, seconds late in Safari.
        updateFolderUnreadCounts().catch((err) => {
          console.warn('bulkMoveMessages folder recount failed', err);
        });
      }

      const success = results.filter(Boolean).length;
      const failed = results.length - success;

      return { success, failed };
    } finally {
      turn.done();
    }
  };

  // A move can be undone in the account on screen, and in every account
  // while All inboxes is the list on screen.
  const canChangeNow = (account: string) => isOnScreen(account) || get(listOverride) !== null;

  // Undo of a move (utils/undo-move.ts): the messages go back to the folder
  // each came from, by the same path as any other move.
  const restoreMoved = async (batch: UndoBatch) => {
    const toasts = get(toastsRef);
    if (!canChangeNow(batch.account)) {
      toasts?.show?.(i18n.t('ui.messages.mailboxStore.switchBackToUndo'), 'info');
      return false;
    }
    const byFolder = new Map<string, Record<string, unknown>[]>();
    for (const item of batch.items) {
      const rows = byFolder.get(item.from) || [];
      rows.push({
        ...item.message,
        id: item.id,
        folder: batch.to,
        uid: null,
        account: batch.account,
      });
      byFolder.set(item.from, rows);
    }
    let restored = 0;
    let failed = 0;
    for (const [from, rows] of byFolder) {
      const result = await bulkMoveMessages(rows, from, {
        demoAction: i18n.t('ui.messages.common.undo'),
        offerUndo: false,
        queueFailed: false,
      });
      restored += result.success || 0;
      failed += result.failed || 0;
    }
    if (restored && isOnScreen(batch.account)) await loadMessages().catch(() => {});
    if (failed) {
      toasts?.show?.(
        restored
          ? i18n.t('ui.messages.mailboxStore.movedBackPartial', { count: restored, failed })
          : i18n.t('ui.messages.mailboxStore.couldNotUndoMove'),
        'error',
      );
    } else if (restored) {
      toasts?.show?.(
        restored === 1
          ? i18n.t('ui.messages.mailboxStore.movedBackOne')
          : i18n.t('ui.messages.mailboxStore.movedBackMany', { count: restored }),
        'info',
      );
    }
    return restored > 0;
  };

  type UndoToasts = {
    show?: (message: string, type: string, options?: Record<string, unknown>) => number | null;
    dismiss?: (id: number) => void;
  };
  toastsRef.subscribe((toasts: UndoToasts | null) => {
    configureMoveUndo(
      toasts
        ? {
            show: (message, action, duration) =>
              toasts.show?.(message, 'info', { duration, action }) ?? null,
            dismiss: (id) => toasts.dismiss?.(id),
            restore: restoreMoved,
            currentAccount: () => Local.get('email') || 'default',
            reaches: canChangeNow,
            tell: (message) => {
              toasts.show?.(message, 'info', { duration: 5000 });
            },
            folderName: (path) => {
              const folder = (get(folders) || []).find((f) => f.path === path);
              return folder?.name || path;
            },
          }
        : null,
    );
  });

  /**
   * Roll back the local half of a mutation transaction whose backend half is
   * now confirmed permanently failed (mutation-queue.js exhausted its
   * retries, or the service worker did while no tab was open). Restores the
   * pre-mutation IDB/store state so this client converges back to server
   * truth instead of staying silently out of sync with it.
   */
  const revertFailedMutation = async (mutation: Loose) => {
    const { type, payload } = mutation || {};
    if (!type || !payload) return;

    const account = payload.account || Local.get('email') || 'default';
    // All inboxes reads the account's rows again once they are put back.
    setTimeout(() => tellUnified(account, { reload: true }), 1500);
    const id = payload.internalId ?? payload.messageId;
    if (id == null) return;
    const subjectLabel = payload.subject
      ? `"${payload.subject}"`
      : i18n.t('ui.messages.mailboxStore.aMessage');
    const toasts = get(toastsRef);

    try {
      if (type === 'delete' || type === 'move') {
        cancelPendingDelete(id);
        unreadDeltas.drop(account, String(id));

        if (type === 'delete' && payload.snapshot) {
          await db.messages.put(payload.snapshot).catch(() => {});
          if (isOnScreen(account)) {
            await searchStore.actions.indexMessages([payload.snapshot]).catch(() => {});
          }
        } else if (type === 'move' && payload.sourceFolder) {
          // Only undo if the row is still where our failed move left it —
          // if something else has since moved or deleted it, that's the
          // authoritative state and this stale mutation shouldn't clobber it.
          const existing = await db.messages.get([account, id]);
          if (existing && existing.folder === payload.targetFolder) {
            const restored = { ...existing, folder: payload.sourceFolder, updatedAt: Date.now() };
            await db.messages.put(restored).catch(() => {});
            const bodyRecord = await db.messageBodies.get([account, id]);
            if (bodyRecord) {
              await db.messageBodies
                .put({ ...bodyRecord, folder: payload.sourceFolder, updatedAt: Date.now() })
                .catch(() => {});
            }
            if (isOnScreen(account)) {
              await searchStore.actions.indexMessages([restored]).catch(() => {});
            }
          }
        }

        if (payload.sourceFolder) {
          invalidateFolderInMemCache(account, payload.sourceFolder);
          if (get(selectedFolder) === payload.sourceFolder) {
            void loadMessages().catch(() => {});
          }
        }

        toasts?.show?.(
          type === 'delete'
            ? i18n.t('ui.messages.mailboxStore.couldNotDeleteRestored', { subject: subjectLabel })
            : i18n.t('ui.messages.mailboxStore.couldNotMoveRestored', { subject: subjectLabel }),
          'error',
        );
        return;
      }

      if (type === 'toggleRead' || type === 'toggleStar' || type === 'label') {
        cancelPendingFlag(String(id), account);

        // Put back only what this change touched, on the row as it is now.
        const row = await db.messages.get([account, id]).catch(() => null);
        if (row) {
          const restored = revertFlagChange(row, type, payload);
          if (restored !== row) {
            await db.messages.put({ ...restored, updatedAt: Date.now() }).catch(() => {});
          }
        }

        if (isActiveAccountName(account)) {
          const current = get(messages);
          const next = current.map((m) =>
            m.id === id ? revertFlagChange(m as Loose, type, payload) : m,
          );
          if (next.some((m, idx) => m !== current[idx])) messages.set(next);
          const selected = get(selectedMessage);
          if (selected?.id === id) {
            const nextSelected = revertFlagChange(selected as Loose, type, payload);
            if (nextSelected !== selected) selectedMessage.set(nextSelected);
          }
          if (type === 'toggleRead') void updateFolderUnreadCounts();
        }

        toasts?.show?.(
          i18n.t('ui.messages.mailboxStore.couldNotSyncReverted', { subject: subjectLabel }),
          'error',
        );
      }
    } catch (err) {
      warn('revertFailedMutation failed', err);
    }
  };

  /**
   * Find the first message according to sort order without sorting the entire array
   * More efficient than sorting when you only need the first element
   */
  function findFirstMessage(list: Loose[] = [], order = 'newest') {
    if (!Array.isArray(list) || list.length === 0) return null;
    if (list.length === 1) return list[0];

    const compare = compareBy(
      order,
      (msg) => normalizeSortDate(msg?.dateMs ?? msg?.date ?? msg?.Date),
      getMessageUidValue,
    );
    let first = list[0];
    for (let i = 1; i < list.length; i++) {
      if (compare(list[i], first) < 0) first = list[i];
    }
    return first;
  }

  const changeSortOrder = (order: string) => {
    const next = normalizeSortOrder(order);
    sortOrder.set(next);
    try {
      if (next === 'newest') localStorage.removeItem(SORT_ORDER_KEY);
      else localStorage.setItem(SORT_ORDER_KEY, next);
    } catch {
      // Storage blocked: the order holds for this session.
    }
    page.set(1);
    loadMessages({ preferCache: true });
  };

  // Folder management actions

  const loadExpandedState = () => {
    const account = Local.get('email') || 'default';
    const key = `${EXPANDED_FOLDERS_KEY}_${account}`;
    const stored = Local.get(key);
    if (stored) {
      try {
        const parsed = JSON.parse(stored);
        expandedFolders.set(new Set(parsed));
      } catch (e) {
        console.error('Failed to parse expanded folders', e);
      }
    }
  };

  const saveExpandedState = (expanded: Loose) => {
    const account = Local.get('email') || 'default';
    const key = `${EXPANDED_FOLDERS_KEY}_${account}`;
    Local.set(key, JSON.stringify([...expanded]));
  };

  const toggleFolderExpansion = (folderPath: string) => {
    const current = get(expandedFolders);
    const next = new Set(current);
    if (next.has(folderPath)) {
      next.delete(folderPath);
    } else {
      next.add(folderPath);
    }
    expandedFolders.set(next);
    saveExpandedState(next);
  };

  const isSystemFolder = (folderPath: string) => {
    const normalized = (folderPath || '').toUpperCase().trim();
    if (ALWAYS_PROTECTED.has(normalized)) return true;

    // Dynamically protect only the currently resolved special folders
    const activePaths = new Set(
      [
        getSentFolderPath(),
        getDraftsFolderPath(),
        getTrashFolderPath(),
        getArchiveFolderPath(),
        getSpamFolderPath(),
      ]
        .filter(Boolean)
        .map((p: Loose) => p.toUpperCase().trim()),
    );
    return activePaths.has(normalized);
  };

  const hasChildren = (folder: Loose, allFolders: Loose) => {
    const folderPath = folder?.path || '';
    return allFolders.some((f: Loose) => {
      const path = f?.path || '';
      return path.startsWith(folderPath + '/');
    });
  };

  const getFolderChildren = (folder: Loose, allFolders: Loose) => {
    const folderPath = folder?.path || '';
    const level = folder?.level ?? 0;
    return allFolders.filter((f: Loose) => {
      const path = f?.path || '';
      return path.startsWith(folderPath + '/') && (f?.level ?? 0) === level + 1;
    });
  };

  const createFolder = async (parentPath: string, folderName: string) => {
    const validation = validateFolderName(folderName);
    if (!validation.ok) {
      throw new Error(validation.error);
    }

    const path = parentPath ? `${parentPath}/${validation.value}` : validation.value;

    folderOperationInProgress.set(true);
    try {
      await requireMailBackend(Local.get('email') || 'default').createFolder(String(path));

      // Reload folders to get updated list
      await loadFolders({ force: true });

      // Auto-expand parent if creating subfolder
      if (parentPath) {
        const current = get(expandedFolders);
        const next = new Set(current);
        next.add(parentPath);
        expandedFolders.set(next);
        saveExpandedState(next);
      }

      return { success: true, path };
    } catch (err) {
      console.error('createFolder failed', err);
      throw err;
    } finally {
      folderOperationInProgress.set(false);
    }
  };

  const renameFolder = async (oldPath: string, newName: string) => {
    const validation = validateFolderName(newName);
    if (!validation.ok) {
      throw new Error(validation.error);
    }

    // Check if system folder
    if (isSystemFolder(oldPath)) {
      throw new Error(i18n.t('ui.messages.mailboxStore.cannotRenameSystemFolders'));
    }

    const account = Local.get('email') || 'default';
    const pathParts = oldPath.split('/');
    pathParts[pathParts.length - 1] = validation.value!;
    const newPath = pathParts.join('/');

    folderOperationInProgress.set(true);
    try {
      // Find folder ID
      const folderList = get(folders);
      const folder = folderList.find((f) => f.path === oldPath);
      if (!folder?.id) {
        throw new Error(i18n.t('ui.messages.mailboxStore.folderNotFound'));
      }

      await requireMailBackend(account).renameFolder(folder.id, newPath);

      // The folders inside it are renamed with it (the server does that, as
      // IMAP requires), so their cached folders and messages move to the new
      // path as well, and so does the view when one of them is open.
      const renamed: Array<{ from: string; to: string; name?: string }> = [
        { from: oldPath, to: newPath, name: newName },
        ...folderList
          .filter((f) => typeof f?.path === 'string' && f.path.startsWith(`${oldPath}/`))
          .map((f) => ({ from: f.path, to: newPath + f.path.slice(oldPath.length) })),
      ];
      for (const { from, to, name } of renamed) {
        await applyRemoteMailboxChange({ account, type: 'renamed', oldPath: from, newPath: to });
        if (name) await db.folders.where('[account+path]').equals([account, to]).modify({ name });
      }

      // Reload folders
      await loadFolders({ force: true });

      // The open folder's messages have new ids on an IMAP server
      if (
        getMailBackend(account)?.kind === 'imap' &&
        isActiveAccountName(account) &&
        renamed.some(({ to }) => sameFolderPath(get(selectedFolder), to))
      ) {
        page.set(1);
        await loadMessages();
      }

      return { success: true, newPath };
    } catch (err) {
      console.error('renameFolder failed', err);
      throw err;
    } finally {
      folderOperationInProgress.set(false);
    }
  };

  const deleteFolder = async (folderPath: string) => {
    // Check if system folder
    if (isSystemFolder(folderPath)) {
      throw new Error(i18n.t('ui.messages.mailboxStore.cannotDeleteSystemFolders'));
    }
    forgetUndo(folderPath);

    const account = Local.get('email') || 'default';

    // Find folder ID
    const folderList = get(folders);
    const folder = folderList.find((f) => f.path === folderPath);
    if (!folder?.id) {
      throw new Error(i18n.t('ui.messages.mailboxStore.folderNotFound'));
    }

    // Remove the folder locally first so the sidebar updates instantly.
    // A failed server delete reloads the folder list to restore it.
    folders.set(folderList.filter((f) => f.path !== folderPath));
    invalidateFolderInMemCache(account, folderPath);
    const current = get(expandedFolders);
    const next = new Set(current);
    next.delete(folderPath);
    expandedFolders.set(next);
    saveExpandedState(next);
    await db.folders
      .where('[account+path]')
      .equals([account, folderPath])
      .delete()
      .catch(() => {});

    folderOperationInProgress.set(true);
    try {
      await requireMailBackend(account).deleteFolder(folder.id);

      // Purge cached messages only after the server confirms, so a failed
      // delete has nothing to restore beyond the folder list. The view goes
      // back to the Inbox when the folder was open.
      await applyRemoteMailboxChange({ account, type: 'deleted', path: folderPath });

      // Reconcile with the server in the background.
      loadFolders({ force: true }).catch(() => {});

      return { success: true };
    } catch (err) {
      console.error('deleteFolder failed', err);
      // Refetch restores the folder we removed above.
      await loadFolders({ force: true }).catch(() => {});
      throw err;
    } finally {
      folderOperationInProgress.set(false);
    }
  };

  const markFolderAsRead = async (folderPath: string) => {
    const account = Local.get('email') || 'default';

    // Demo mode is IndexedDB-free (WebKitGTK stalls IndexedDB under tauri://,
    // even on the main thread). Mark off the in-memory store instead of reading
    // db.messages — the folder being marked is the selected, rendered one, so
    // messagesStore holds its messages. The demo backend remembers what was
    // read (so a list fetched again shows it); the optimistic
    // pending-flag mutation flips the rows. Folder badge counts come from the
    // demo backend on the next folder load.
    if (isDemoMode()) {
      const storeMessages = get(messages) || [];
      const unread = storeMessages.filter((m) => m.is_unread === true);
      if (!unread.length) return { success: true, count: 0 };
      for (const m of unread) {
        const flags = Array.isArray(m.flags) ? m.flags : [];
        const nextFlags = flags.includes('\\Seen') ? flags : [...flags, '\\Seen'];
        const apiId = getMessageApiId(m as Loose);
        if (apiId) {
          getMailBackend(account)
            ?.changeFlags(apiId, { flags: nextFlags, add: ['\\Seen'] })
            .catch(() => {});
        }
        if (m.id) {
          addPendingFlagMutation(m.id, { is_unread: false, is_unread_index: 0, flags: nextFlags });
        }
      }
      messages.set(applyPendingFlagMutations(get(messages) as Loose) as Loose);
      return { success: true, count: unread.length };
    }

    // Whether this account can reach its server at all right now. Asked of
    // the backend, not of the Forward Email credentials: an account on a
    // custom IMAP server has none, and every change was queued instead of
    // sent.
    const canSend = Boolean(getMailBackend(account)?.isReady());
    const atOnce = capabilitiesFor(account).changesAtOnce;
    const seen = new Set<string>();
    let marked = 0;

    // Flip one message to read: the badge, the pending override that keeps
    // list reloads from showing it unread, then the server. A failed request
    // is queued so the change still reaches the server.
    const markOne = async (msg: Record<string, unknown>) => {
      const id = msg?.id != null ? String(msg.id) : '';
      if (!id || seen.has(id)) return;
      seen.add(id);
      const apiId = getMessageApiId(msg);
      if (!apiId) return;
      const flags = Array.isArray(msg.flags) ? (msg.flags as string[]) : [];
      const nextFlags = flags.includes('\\Seen') ? flags : [...flags, '\\Seen'];
      unreadDeltas.read(account, id, folderPath, false);
      noteFlagChange([id]);
      pendingFlagTracker.add(id, { is_unread: false, is_unread_index: 0, flags: nextFlags });
      marked += 1;
      const payload = {
        messageId: apiId,
        internalId: id,
        subject: msg.subject,
        isUnread: true,
        flags,
        folder: folderPath,
        account,
      };
      if (!isOnline() || !canSend) {
        await queueMutation('toggleRead', payload, { account }).catch(() => {});
        return;
      }
      try {
        await requireMailBackend(account).changeFlags(apiId, {
          flags: nextFlags,
          add: ['\\Seen'],
        });
        unreadDeltas.settle(account, id);
      } catch (err) {
        const status = (err as { status?: number })?.status;
        if (status === 404) {
          unreadDeltas.settle(account, id);
          return;
        }
        warn('Failed to mark message as read, queuing for retry', id, err);
        await queueMutation('toggleRead', payload, { account }).catch(() => {});
      }
    };

    // Write \Seen into the cached rows as they are now, a slice at a time, so
    // a move, delete or label change made while this ran is kept.
    const markCachedRead = async (ids: string[]) => {
      for (let i = 0; i < ids.length; i += 500) {
        const slice = ids.slice(i, i + 500);
        const rows = ((await db.messages.bulkGet(slice.map((id) => [account, id]) as never)) ||
          []) as Array<Record<string, unknown> | undefined>;
        const writes = [];
        for (const row of rows) {
          if (!row || !sameFolderPath(row.folder, folderPath) || row.is_unread !== true) continue;
          writes.push({
            ...applyRemoteFlagChange(row, 'add', ['\\Seen']),
            account,
            updatedAt: Date.now(),
          });
        }
        if (writes.length) await db.messages.bulkPut(writes as never);
      }
    };

    // A few requests at a time, as the bulk move and delete paths do.
    const markAll = async (list: Array<Record<string, unknown>>) => {
      for (let i = 0; i < list.length; i += atOnce) {
        await Promise.all(list.slice(i, i + atOnce).map((msg) => markOne(msg)));
      }
    };

    try {
      // Unread messages this device has cached.
      const cachedUnread = ((await db.messages
        .where('[account+folder+is_unread_index]')
        .equals([account, folderPath, 1])
        .toArray()) || []) as Array<Record<string, unknown>>;
      await markAll(cachedUnread);

      // And every unread message the server has, cached or not. Each pass
      // reads the first page again: what was just marked drops out of it.
      if (isOnline() && canSend) {
        const folder = (get(folders) || []).find((f) => sameFolderPath(f.path, folderPath));
        const expected = Number.isFinite(folder?.serverCount) ? Number(folder!.serverCount) : 0;
        const maxPasses = Math.ceil(expected / RECONCILE_PAGE_SIZE) + 5;
        for (let pass = 0; pass < maxPasses; pass += 1) {
          let list: Array<Record<string, unknown>>;
          try {
            const res = await requireMailBackend(account).requestMessageList(
              {
                folder: folderPath,
                is_unread: true,
                page: 1,
                limit: RECONCILE_PAGE_SIZE,
                lightweight: true,
                include_body: 0,
                raw: false,
                attachments: false,
              },
              { timeout: 60_000 },
            );
            list = extractMessageList('main', res);
          } catch (err) {
            warn('markFolderAsRead could not list unread messages', err);
            break;
          }
          const fresh = list.filter((item) => {
            const id = item?.id ?? item?._id;
            return id != null && !seen.has(String(id));
          });
          // Nothing new: done, or the rest failed and are queued.
          if (!fresh.length) break;
          await markAll(
            fresh.map((item): Loose => normalizeMessageForCache(item, folderPath, account) || item),
          );
        }
      }

      if (!marked) return { success: true, count: 0 };
      await markCachedRead([...seen]);
      invalidateFolderInMemCache(account, folderPath);

      if (isActiveAccountName(account)) {
        messages.set(applyPendingFlagMutations(get(messages) as Loose) as Loose);
        if (sameFolderPath(get(selectedFolder), folderPath)) await loadMessages();
        await updateFolderUnreadCounts();
      }

      return { success: true, count: marked };
    } catch (err) {
      console.error('markFolderAsRead failed', err);
      throw err;
    }
  };

  /**
   * Get the spam/junk folder path
   */
  const getSpamFolderPath = (currentAcct: string = activeAccountName()) => {
    // Check if user has set an account-specific custom junk folder
    const customFolder = getEffectiveSettingValue('junk_folder', {
      account: currentAcct,
    }) as string;
    if (customFolder) {
      return customFolder;
    }

    const list = foldersOf(currentAcct);
    let found = detectedFolders.get(list);
    if (!found) {
      found = new Map();
      detectedFolders.set(list, found);
    }
    if (!found.has('\\Junk')) found.set('\\Junk', detectJunkFolder(list) ?? undefined);
    return found.get('\\Junk') ?? null;
  };

  /**
   * A selection in All inboxes can span accounts. Each account's messages
   * are changed through its own backend, the accounts side by side, and the
   * counts are added up.
   */
  type BulkResult = { success: number; failed: number; blocked?: boolean };
  const perAccount = async <M extends { account?: string | null }>(
    list: M[],
    run: (account: string, rows: M[]) => Promise<BulkResult>,
  ): Promise<BulkResult> => {
    const groups = new Map<string, M[]>();
    for (const msg of list) {
      const account = accountOfMessage(msg);
      groups.set(account, [...(groups.get(account) || []), msg]);
    }
    const results = await Promise.all([...groups].map(([account, rows]) => run(account, rows)));
    return results.reduce(
      (sum, result) => ({
        success: sum.success + (result?.success || 0),
        failed: sum.failed + (result?.failed || 0),
        ...(sum.blocked || result?.blocked ? { blocked: true } : {}),
      }),
      { success: 0, failed: 0 },
    );
  };

  /** Where a kind of folder is in an account: its own Archive, Trash or Junk. */
  type FolderRole = 'archive' | 'trash' | 'spam' | 'inbox';
  const folderByRole = (account: string, role: FolderRole): string =>
    role === 'archive'
      ? getArchiveFolderPath(account)
      : role === 'trash'
        ? getTrashFolderPath(account)
        : role === 'spam'
          ? getSpamFolderPath(account)!
          : 'INBOX';

  /**
   * Empty a folder by permanently deleting all messages
   * Used for Trash and Spam folders
   */
  /**
   * Enumerate every message in a folder from the server, page by page.
   *
   * Emptying a folder cannot work off the local cache: the cache only holds the
   * pages that have been opened, so a Trash with thousands of messages would
   * lose a couple of hundred and report success. Returns the union of what the
   * server lists and what the cache holds, so a message that is cached but
   * missing from a failed page still gets deleted.
   */
  const enumerateFolderMessages = async (folderPath: string, account: string) => {
    const PAGE_SIZE = 250;
    const backend = getMailBackend(account);
    if (!backend || !backend.isReady()) throw new Error('account_switched');
    const cached = await db.messages
      .where('[account+folder]')
      .equals([account, folderPath])
      .toArray()
      .catch(() => []);

    return collectFolderMessages({
      cached: cached || [],
      pageSize: PAGE_SIZE,
      fetchPage: async (page) => {
        const res = await backend.requestMessageList(
          // Only ids and flags are needed: lightweight keeps the server from
          // rebuilding and parsing every message of every page of the folder.
          {
            folder: folderPath,
            page,
            limit: PAGE_SIZE,
            lightweight: true,
            raw: false,
            attachments: false,
          },
          { timeout: 60_000 },
        );
        return extractMessageList('main', res);
      },
    });
  };

  const emptyFolder = async (folderPath: string) => {
    if (!folderPath) {
      return {
        success: false,
        count: 0,
        error: i18n.t('ui.messages.mailboxStore.noFolderSpecified'),
      };
    }
    // An undo of a move into or out of this folder has nothing left to move
    forgetUndo(folderPath);

    const account = Local.get('email') || 'default';

    try {
      // The server lists a message in this folder until a move out of it has
      // arrived and been indexed. One restored from Trash is not to be erased:
      // the delete goes by id, wherever the message is by then.
      const queuedMoves = await getQueuedMoves(account);
      const movedOut = (msg: Loose) =>
        pendingDeleteTracker.movedOutOf(folderPath, String(msg.id), account);
      // (as of now: a long listing can outlast the time a move is remembered)
      const restored = new Set(getPendingDeleteIds().filter((id) => movedOut({ id })));
      const { messages: listed, complete } = await enumerateFolderMessages(folderPath, account);
      const folderMessages = listed.filter((msg) => {
        if (restored.has(String(msg.id)) || movedOut(msg)) return false;
        const queuedTo = queuedMoves.get(String(getMessageApiId(msg)));
        return !queuedTo || sameFolderPath(queuedTo, folderPath);
      });

      if (!folderMessages.length) {
        return complete
          ? { success: true, count: 0 }
          : {
              success: false,
              count: 0,
              error: i18n.t('ui.messages.mailboxStore.couldNotListFolder'),
            };
      }

      // Optimistic UI update - clear all messages if viewing this folder
      const currentFolder = get(selectedFolder);
      if (currentFolder === folderPath) {
        messages.set([]);
        selectedMessage.set(null);
        selectedConversationIds.set([]);
      }

      // Delete from server in parallel batches, as the account this started
      // for even if another is switched to meanwhile.
      const backend = getMailBackend(account);
      if (!backend || !backend.isReady()) {
        return {
          success: false,
          count: 0,
          error: i18n.t('ui.messages.mailboxActions.accountChanged'),
        };
      }
      for (const msg of folderMessages) noteUnreadMove(account, msg, null);
      // The server's lists still report deleted messages for a while
      const messageIds = folderMessages.map((m) => m.id as string).filter(Boolean);
      const refused = new Set<string>();
      addPendingDeletes(messageIds, { account });
      const CONCURRENCY = capabilitiesFor(account).changesAtOnce;
      let successCount = 0;
      let failCount = 0;

      for (let i = 0; i < folderMessages.length; i += CONCURRENCY) {
        // (one can be moved out while the ones before it are deleted)
        const chunk = folderMessages.slice(i, i + CONCURRENCY).filter((msg) => !movedOut(msg));
        const results = await Promise.allSettled(
          chunk.map(async (msg) => {
            const apiId = getMessageApiId(msg);
            if (!apiId) throw new Error('No API ID');
            await backend.deleteMessage(apiId, { permanent: true });
            return msg.id;
          }),
        );

        results.forEach((result, idx) => {
          const msg = chunk[idx];
          if (result.status === 'fulfilled') {
            successCount++;
            settleUnreadChange(msg?.id, account);
          } else {
            // Treat 404 / "not found" as success — message already gone server-side
            const reason = result.reason;
            const is404 =
              reason?.status === 404 || /not (found|exist)/i.test(reason?.message || '');
            if (is404) {
              successCount++;
              settleUnreadChange(msg?.id, account);
            } else {
              failCount++;
              if (msg?.id != null && !movedOut(msg)) {
                unreadDeltas.drop(account, String(msg.id));
                refused.add(msg.id as string);
                cancelPendingDelete(msg.id as string);
              }
            }
          }
        });
      }
      const emptiedIds = messageIds.filter((id) => !movedOut({ id }));
      settlePendingDeletes(emptiedIds.filter((id) => !refused.has(id)));

      // Clear from IndexedDB
      await db.messages.where('[account+folder]').equals([account, folderPath]).delete();
      await db.messageBodies.where('[account+folder]').equals([account, folderPath]).delete();

      // The page kept in memory would put the deleted rows back below
      invalidateFolderInMemCache(account, folderPath);

      // Clear from search index
      if (emptiedIds.length && isOnScreen(account)) {
        await searchStore.actions.removeFromIndex(emptiedIds);
      }

      // Update folder counts
      await updateFolderUnreadCounts();

      // Reload if viewing this folder
      if (currentFolder === folderPath) {
        await loadMessages();
      }

      // `complete` false means the listing was cut short, so messages the
      // server holds were never enumerated. Say so rather than reporting a
      // clean empty and leaving the user to discover the leftovers.
      return {
        success: true,
        count: successCount,
        failed: failCount,
        partial: !complete,
      };
    } catch (err: Loose) {
      console.error('emptyFolder failed', err);
      return {
        success: false,
        count: 0,
        error: err?.message || i18n.t('ui.messages.mailboxStore.failedToEmptyFolder'),
      };
    }
  };

  /**
   * Empty the Trash folder - permanently delete all messages
   */
  const emptyTrash = async () => {
    const trashPath = getTrashFolderPath();
    if (!trashPath) {
      return { success: false, count: 0, error: i18n.t('ui.messages.mailboxStore.trashNotFound') };
    }
    return emptyFolder(trashPath);
  };

  /**
   * Empty the Spam/Junk folder - permanently delete all messages
   */
  const emptySpam = async () => {
    const spamPath = getSpamFolderPath();
    if (!spamPath) {
      return { success: false, count: 0, error: i18n.t('ui.messages.mailboxStore.spamNotFound') };
    }
    return emptyFolder(spamPath);
  };

  // Badge follow-up for changes made here (see unreadDeltaHooks). A read shows
  // in the badge at once, not when its request returns; once changes reach
  // the server, one fresh folder list replaces the guesswork.
  unreadDeltaHooks.noted = (account) => {
    if (!isActiveAccountName(account) || unreadRecountTimer) return;
    unreadRecountTimer = setTimeout(() => {
      unreadRecountTimer = null;
      void updateFolderUnreadCounts();
    }, 0);
  };
  unreadDeltaHooks.settled = (account) => {
    if (!isActiveAccountName(account)) return;
    // The demo's badges are its folder list (see updateFolderUnreadCounts),
    // which counts a read or unread message once the demo backend has it:
    // without a fresh list they never moved.
    if (isDemoMode()) {
      loadFolders({ force: true }).catch(() => {});
      return;
    }
    if (unreadRefreshTimer) clearTimeout(unreadRefreshTimer);
    unreadRefreshTimer = setTimeout(() => {
      unreadRefreshTimer = null;
      if (!isActiveAccountName(account)) return;
      loadFolders({ force: true }).catch(() => {});
    }, UNREAD_SETTLED_REFRESH_MS);
  };
  // The offline queue sending changes settles them (settleArrivedUnreadChanges
  // runs in the recount).
  let lastQueueCount = 0;
  mutationQueueCount.subscribe((count: number) => {
    const drained = count < lastQueueCount;
    lastQueueCount = count;
    if (drained) void updateFolderUnreadCounts();
  });

  return {
    state: {
      folders,
      selectedFolder,
      messages,
      selectedMessage,
      searchResults,
      searchActive,
      searchFailedAccounts,
      threadingEnabled,
      loading,
      searching,
      error,
      page,
      hasNextPage,
      query,
      unreadOnly,
      hasAttachmentsOnly,
      filterByLabel,
      starredOnly,
      messageBody,
      attachments,
      messageLoading,
      selectedConversationIds,
      selectedConversationCount,
      sidebarOpen,
      showFilters,
      sortOrder,
      filteredMessages,
      filteredConversations,
      // Folder management state
      expandedFolders,
      folderContextMenu,
      folderOperationInProgress,
    },
    actions: {
      hasInFlightMessageLoad: () => Boolean(inFlightMessageListRequest),
      hydrateFoldersFromCache,
      loadFolders,
      loadMessages,
      refreshReplyTargets,
      searchMessages,
      selectFolder,
      selectMessage,
      toggleConversationSelection,
      selectAllVisible,
      formatDate,
      setSelectedIds,
      archiveMessage,
      deleteMessage,
      bulkDeleteMessages,
      moveMessage,
      bulkMoveMessages,
      getArchiveFolderPath,
      getTrashFolderPath,
      getSentFolderPath,
      getKnownSentFolderPath,
      applyOptimisticSentMessage,
      getDraftsFolderPath,
      updateSelectedMessage,
      messageBody,
      attachments,
      messageLoading,
      setSortOrder: changeSortOrder,
      resetForAccount,
      setToasts: (toasts: Loose) => toastsRef.set(toasts),
      // Folder management actions
      loadExpandedState,
      saveExpandedState,
      toggleFolderExpansion,
      isSystemFolder,
      hasChildren,
      getFolderChildren,
      createFolder,
      renameFolder,
      deleteFolder,
      markFolderAsRead,
      updateFolderUnreadCounts,
      settleUnreadChange,
      buildFolderList,
      // Bulk folder actions
      getSpamFolderPath,
      emptyFolder,
      emptyTrash,
      emptySpam,
      clearFolderMessageCache: () => folderMessageCache.clear(),
      invalidateFolderInMemCache,
      // Changes made by other clients
      resolveRealtimeFolder,
      removeRemoteMessages,
      applyRemoteFlags,
      applyRemoteLabels,
      isCurrentViewFresh,
      applyRemoteMailboxChange,
      refreshSearch,
      addPendingFlagMutation,
      addPendingDeletes,
      confirmFlagMutations,
      folderByRole,
      // Messages found to be gone from an account's server (All inboxes follows)
      noteRemoved: (account: string, ids: unknown[]) => tellUnified(account, { removed: ids }),
      projectRows,
      revertFailedMutation,
      applyIdRemap,
    },
  };
};

export const mailboxStore = createMailboxStore();
