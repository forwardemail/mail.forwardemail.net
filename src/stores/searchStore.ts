import { writable, get } from 'svelte/store';
import type { Writable } from 'svelte/store';
import { SearchService, SavedSearchService, setSearchDbClient } from '../utils/search-service';
import { isMemoryConstrained } from '../utils/memory-profile';
import { mapMessageToDoc } from '../utils/search-mapping';
import { Local } from '../utils/storage';
import { i18n } from '../utils/i18n';
import { db } from '../utils/db';
import { parseSearchQuery, applySearchFilters } from '../utils/search-query';
import { SearchWorkerClient } from '../utils/search-worker-client';
import { connectSearchWorker } from '../utils/sync-controller';
import { indexProgress } from './mailboxActions';
import { resolveSearchBodyIndexing } from '../utils/search-body-indexing.js';
import { requireMailBackend } from '../backends';
import { extractFromField, extractRecipientsField, messageDateMs } from '../utils/sync-helpers';
import { isDemoMode } from '../utils/demo-mode';
import type { Message, SearchStats, SearchResult } from '../types';
import { warn } from '../utils/logger.ts';
import { buildServerSearchParams, mergeResults } from './search-helpers';
import { isVaultLocked } from '../utils/crypto-store.js';

export interface SearchHealth {
  healthy: boolean;
  messagesCount: number;
  indexCount: number;
  divergence: number;
  needsRebuild: boolean;
  needsIncrementalSync?: boolean;
}

export interface SavedSearch {
  name: string;
  query: string;
  createdAt?: number;
  options?: Record<string, unknown>;
}

export interface SearchOptions {
  folder?: string | null;
  crossFolder?: boolean;
  limit?: number;
  candidates?: Message[];
}

export interface RebuildOptions {
  silent?: boolean;
}

interface ToastsRef {
  show?: (message: string, type: string) => void;
}

// Set up db client for SearchService on main thread
setSearchDbClient(db);

let indexToastsRef: ToastsRef | null = null;

export const setIndexToasts = (toasts: ToastsRef): void => {
  indexToastsRef = toasts;
};

const ready: Writable<boolean> = writable(false);
const loading: Writable<boolean> = writable(false);
const stats: Writable<SearchStats> = writable({
  count: 0,
  sizeBytes: 0,
  includeBody: false,
  account: 'default',
});
const error: Writable<string> = writable('');
const query: Writable<string> = writable('');
const results: Writable<SearchResult[]> = writable([]);
const savedSearches: Writable<SavedSearch[]> = writable([]);
const health: Writable<SearchHealth> = writable({
  healthy: true,
  messagesCount: 0,
  indexCount: 0,
  divergence: 0,
  needsRebuild: false,
});
const includeBody: Writable<boolean> = writable(resolveSearchBodyIndexing());

let searchService: SearchService | null = null;
let savedSearchService: SavedSearchService | null = null;
let accountId: string = Local.get('email') || 'default';
let workerClient: SearchWorkerClient | null = null;
let syncWorkerConnected = false;
let startupCheckDone = false;

// Workers being retired, which may still write an index while they flush.
const retiringClients = new Set<SearchWorkerClient>();
const RETIRE_TIMEOUT_MS = 1500;

// Let a worker write the index changes it has not written yet (they are
// debounced), then end it; a worker that does not answer in time is ended
// anyway. Resolves once it has ended.
const retireWorker = (client: SearchWorkerClient, { flush = true } = {}): Promise<void> => {
  retiringClients.add(client);
  const end = () => {
    retiringClients.delete(client);
    try {
      client.terminate();
    } catch {
      // Ignore termination errors
    }
  };
  if (!flush) {
    end();
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let ended = false;
    const finish = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      end();
      resolve();
    };
    const timer = setTimeout(finish, RETIRE_TIMEOUT_MS);
    Promise.resolve()
      .then(() => client.flush?.())
      .catch(() => {})
      .finally(finish);
  });
};

// Index writes are debounced (SearchService.PERSIST_DEBOUNCE_MS); write them
// out when the app is hidden or sent to the background, where iOS may end the
// web content process without another chance.
const flushSearchIndex = (): void => {
  workerClient?.flush?.().catch(() => {});
  searchService?.flush?.().catch?.(() => {});
};
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSearchIndex();
  });
  window.addEventListener('pagehide', flushSearchIndex);
  window.addEventListener('fe:app-background', flushSearchIndex);
}

// While App Lock holds the vault shut the local cache is unreadable: sealed
// messages come back without subject or sender, the persisted index cannot be
// loaded, and every index write fails with DbLockedError. Building or checking
// the index in that state produced an empty index, a "rebuild" of blank rows
// and then a "Search index build failed" toast that sat behind the lock screen
// until the user unlocked. Search work is deferred until the vault opens and
// resumed by resumeAfterUnlock().
const vaultLocked = (): boolean => {
  try {
    return isVaultLocked();
  } catch {
    return false;
  }
};

// Errors that mean "not now" rather than "broken": the vault was locked, or
// the worker was replaced (account switch, recovery) mid-operation. They are
// retried later and never shown to the user.
const isTransientIndexError = (err: unknown): boolean => {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /database is locked|DB_LOCKED|DbLockedError|worker terminated/i.test(message);
};

// Incremented on every search() call — results from stale generations are
// discarded so rapid typing doesn't let an earlier query overwrite a later one.
let searchGeneration = 0;

const refreshStats = (): void => {
  if (!searchService) return;
  stats.set(searchService.getStats());
};

const refreshSavedSearches = async (): Promise<void> => {
  if (!savedSearchService) return;
  const list = await savedSearchService.getAll();
  savedSearches.set(list || []);
};

// Lazy init for main-thread SearchService - only create when worker fails
const ensureMainThreadService = async (): Promise<void> => {
  if (searchService) return;
  searchService = new SearchService({
    includeBody: get(includeBody),
    account: accountId,
    lite: isMemoryConstrained,
  });
  await searchService.loadFromCache();
  refreshStats();
};

// The in-flight initialization, shared by concurrent callers for the same
// account. Without it a second caller saw the freshly created worker, returned
// before `init` had even been sent, and raced the startup health check.
let initInFlight: Promise<void> | null = null;
let initInFlightAccount = '';

const ensureInitialized = async (
  account: string = Local.get('email') || 'default',
): Promise<void> => {
  const normalizedAccount = account || 'default';
  if (initInFlight && initInFlightAccount === normalizedAccount) return initInFlight;
  if (workerClient && accountId === normalizedAccount) return;
  // Nothing useful can be indexed or checked while the vault is locked, and a
  // locked cold start does not even know the account yet (the email is
  // encrypted), so it would spin up a worker for "default" and throw it away
  // on unlock. resumeAfterUnlock() picks this up.
  if (vaultLocked()) return;

  const pending = initializeFor(normalizedAccount);
  initInFlight = pending;
  initInFlightAccount = normalizedAccount;
  try {
    await pending;
  } finally {
    if (initInFlight === pending) {
      initInFlight = null;
      initInFlightAccount = '';
    }
  }
};

const initializeFor = async (normalizedAccount: string): Promise<void> => {
  // Terminate old worker before creating new one to prevent parallel execution
  if (workerClient) {
    const retiring = retireWorker(workerClient);
    workerClient = null;
    syncWorkerConnected = false; // Reset port flag so new connection is established
    // The startup health check belongs to the account it ran for. A new
    // account needs its own, or its index is never rebuilt.
    startupCheckDone = false;
    // On a phone the old worker's last write (a copy of its whole index) must
    // be done before the new worker loads another index: two at once is what
    // ended the iOS web content process.
    if (isMemoryConstrained) await retiring;
  }

  accountId = normalizedAccount;
  loading.set(true);
  error.set('');

  try {
    // Prefer worker - only init main-thread service on fallback
    try {
      workerClient = new SearchWorkerClient();
    } catch {
      workerClient = null;
      await ensureMainThreadService();
    }
    savedSearchService = new SavedSearchService(accountId);
    if (workerClient) {
      await workerClient.init(accountId, get(includeBody));

      // Connect sync worker to search worker for incremental indexing
      if (!syncWorkerConnected) {
        try {
          await connectSearchWorker(workerClient);
          syncWorkerConnected = true;
        } catch {
          // ignore
        }
      }

      // On first init, check if we need to rebuild index from cache
      if (!startupCheckDone) {
        startupCheckDone = true;
        await runStartupCheck();
      }
    }
    await refreshSavedSearches();
    ready.set(true);
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : i18n.t('ui.messages.searchStore.initFailed');
    error.set(message);
  } finally {
    loading.set(false);
  }
};

// Check index health on startup and trigger rebuild or incremental sync if needed
const runStartupCheck = async (): Promise<void> => {
  if (!workerClient) return;
  if (vaultLocked()) {
    // Re-run after unlock instead of judging an unreadable cache.
    startupCheckDone = false;
    return;
  }

  try {
    const healthResult = await workerClient.getHealth({
      account: accountId,
      includeBody: get(includeBody),
    });
    health.set(healthResult);

    // If index is empty but messages exist, trigger full rebuild
    if (healthResult.needsRebuild) {
      // Automatic background maintenance: no success toast. It used to pop
      // up on every fresh install and cover the mobile tab bar.
      await rebuildFromCache({ silent: true });
    } else if (healthResult.needsIncrementalSync) {
      // If some messages are missing, do incremental sync (faster than full rebuild)
      const syncResult = await workerClient.syncMissingMessages({
        account: accountId,
        includeBody: get(includeBody),
      });
      if (syncResult?.stats) stats.set(syncResult.stats);
      // Re-check health after sync
      const newHealth = await workerClient.getHealth({
        account: accountId,
        includeBody: get(includeBody),
      });
      health.set(newHealth);
    }
  } catch (err) {
    if (isTransientIndexError(err)) startupCheckDone = false;
    warn('[searchStore] Startup health check failed', err);
  }
};

/**
 * Pick up search work deferred while the vault was locked. Called by the
 * unlock path in main.ts. Silent: success is not news, and a failure here is
 * retried by the next health check rather than shown over a fresh unlock.
 */
const resumeAfterUnlock = async (): Promise<void> => {
  if (vaultLocked()) return;
  const account = Local.get('email') || 'default';
  try {
    await ensureInitialized(account);
    if (workerClient && !startupCheckDone) {
      startupCheckDone = true;
      await runStartupCheck();
    }
  } catch (err) {
    warn('[searchStore] resume after unlock failed', err);
  }
};

// Manually check health and update store
const checkHealth = async (): Promise<SearchHealth | null> => {
  if (!workerClient) return null;

  try {
    const healthResult = await workerClient.getHealth({
      account: accountId,
      includeBody: get(includeBody),
    });
    health.set(healthResult);
    return healthResult;
  } catch (err) {
    warn('[searchStore] Health check failed', err);
    return null;
  }
};

// Get the worker client (for external use, e.g., sync-controller)
const getWorkerClient = (): SearchWorkerClient | null => workerClient;

// Sync only missing messages (faster than full rebuild)
const syncMissingMessages = async (): Promise<{ stats?: SearchStats } | null> => {
  if (!workerClient) return null;

  loading.set(true);
  try {
    const result = await workerClient.syncMissingMessages({
      account: accountId,
      includeBody: get(includeBody),
    });
    if (result?.stats) stats.set(result.stats);

    // Update health after sync
    const healthResult = await workerClient.getHealth({
      account: accountId,
      includeBody: get(includeBody),
    });
    health.set(healthResult);

    return result;
  } catch (err) {
    warn('[searchStore] syncMissingMessages failed', err);
    return null;
  } finally {
    loading.set(false);
  }
};

// Body text for the main-thread fallback, a batch per request: one answer
// holding every body in a large mailbox is enough to crash the web process.
const BODY_TEXT_BATCH = 500;
const loadBodyTexts = async (keys: unknown[][]): Promise<Map<string, string>> => {
  const bodyMap = new Map<string, string>();
  for (let i = 0; i < keys.length; i += BODY_TEXT_BATCH) {
    const texts = (await db.messageBodies.bodyTexts(keys.slice(i, i + BODY_TEXT_BATCH))) as
      Array<{ id: string; text: string }> | undefined;
    texts?.forEach((rec) => {
      if (rec?.id) bodyMap.set(rec.id, rec.text || '');
    });
  }
  return bodyMap;
};

const indexMessages = async (messages: Message[] = []): Promise<void> => {
  if (!messages?.length) return;
  // Locked: the records are sealed and index writes would fail. The health
  // check after unlock indexes whatever arrived in the meantime.
  if (vaultLocked()) return;
  await ensureInitialized();
  if (workerClient) {
    try {
      await workerClient.index({
        account: accountId,
        includeBody: get(includeBody),
        messages,
      });
      refreshStats();
      return;
    } catch {
      // ignore and fall back
    }
  }

  // Fallback: ensure main-thread service exists
  await ensureMainThreadService();

  let bodyMap: Map<string, string> | null = null;
  if (get(includeBody)) {
    const keys = messages.map((msg) => [accountId, msg.id]);
    try {
      bodyMap = await loadBodyTexts(keys);
    } catch (err) {
      warn('search body lookup failed', err);
    }
  }

  searchService!.upsertEntries(
    messages.map((msg) => mapMessageToDoc(msg, bodyMap?.get(msg.id) || '')),
  );
  // Debounced write (see SearchService.schedulePersist) so main-thread
  // fallback indexing during sync isn't O(n^2) in bytes written either.
  searchService!.schedulePersist();
  refreshStats();
};

const removeFromIndex = async (ids: string[] = []): Promise<void> => {
  if (!ids?.length) return;
  if (vaultLocked()) return;
  await ensureInitialized();
  if (workerClient) {
    try {
      await workerClient.remove({ account: accountId, ids });
      refreshStats();
      return;
    } catch {
      // ignore and fall back
    }
  }
  // Fallback: ensure main-thread service exists
  await ensureMainThreadService();
  searchService!.removeEntriesByIds(ids);
  searchService!.schedulePersist();
  refreshStats();
};

// ── Server-side search via Forward Email API ────────────────────────────
// The API supports GET /v1/messages with search parameters:
//   ?search=  (general text across all fields)
//   ?subject= ?from= ?to= ?body= (field-specific)
//   ?is_unread= ?is_flagged= ?has_attachments=
//   ?since= ?before= ?folder=
// Server search covers message bodies (including PGP-decrypted content
// that was decrypted server-side) which the local FlexSearch index may
// not have if the user never opened the message.

/**
 * Execute server-side search and return normalized results.
 * Returns an empty array on any error (server search is best-effort).
 */
const serverSearch = async (
  text: string,
  filters: ReturnType<typeof parseSearchQuery>['filters'],
  folder: string | null,
  limit: number,
): Promise<SearchResult[]> => {
  // Demo mode is served by the demo interceptor inside Remote.request, and it
  // is the only search source there: demo messages are never indexed or
  // persisted, so the local paths below always come back empty.
  const params = buildServerSearchParams(text, filters, folder, limit);
  if (!params) return [];

  try {
    const response = await requireMailBackend(Local.get('email') || 'default').requestMessageList(
      params,
      { perfLabel: 'search.server' },
    );

    // The API returns an array of message objects (or an object with a
    // data/messages array depending on the endpoint version).
    const messages: SearchResult[] = Array.isArray(response)
      ? response
      : Array.isArray(response?.data)
        ? response.data
        : Array.isArray(response?.messages)
          ? response.messages
          : [];

    // Normalize dates and ensure folder is set for consistent filtering
    return messages.map((msg: SearchResult) => {
      const dateMs = messageDateMs(msg as never) || null;
      return {
        ...msg,
        folder: msg.folder || msg.folder_path || folder || 'INBOX',
        date: dateMs ?? msg.date ?? null,
        dateMs: dateMs ?? msg.date ?? null,
        // The lightweight /v1/messages search response returns from/to/cc in
        // raw API shapes; unlike the inbox load it never passes through
        // normalizeMessageForCache. Normalize the display fields the same way
        // so result rows show the sender and the reader shows recipients
        // instead of an empty field.
        from: extractFromField(msg as never),
        to: extractRecipientsField(msg as never, 'to') || undefined,
        cc: extractRecipientsField(msg as never, 'cc') || undefined,
      } as SearchResult;
    });
  } catch (err) {
    // Server search is best-effort; local results are still returned
    warn('[searchStore] server search failed, using local results only', err);
    return [];
  }
};

const search = async (
  q: string,
  { folder = null, crossFolder = false, limit = 200, candidates = [] }: SearchOptions = {},
): Promise<SearchResult[]> => {
  const generation = ++searchGeneration;
  await ensureInitialized();
  // Pin the account for the whole search. `accountId` is a module variable
  // that switchAccount rewrites, so a search that outlives a switch must not
  // read it again when it stamps rows for the cache.
  const searchAccount = accountId;
  const parsed = parseSearchQuery(q || '');
  const { text, filters, ast } = parsed;
  query.set(q || '');

  const hasFilters =
    Boolean(text) ||
    filters?.from?.length > 0 ||
    filters?.to?.length > 0 ||
    filters?.subject?.length > 0 ||
    filters?.labels?.length > 0 ||
    filters.isUnread !== null ||
    filters.hasAttachment !== null ||
    filters.size ||
    filters.folder ||
    filters.before ||
    filters.after ||
    ast;

  if (!hasFilters) {
    if (generation === searchGeneration) results.set([]);
    return [];
  }

  const effectiveFolder = filters.folder || folder;
  const useCrossFolder = crossFolder || filters.scope === 'all' || effectiveFolder === 'all';

  // ── Run local and server search in parallel ───────────────────────
  // Local search provides instant results from the FlexSearch index.
  // Server search provides comprehensive results including message
  // bodies the user has never opened and PGP-decrypted content.
  // We merge both, with server results taking priority on duplicates.

  const serverFolder = useCrossFolder ? null : effectiveFolder;
  const serverPromise = serverSearch(text, filters, serverFolder, limit);

  // Local search path (worker or main-thread fallback)
  let localHits: SearchResult[] = [];
  let workerSearchFailed = false;

  if (workerClient) {
    try {
      const candidateIds = candidates?.length ? candidates.map((c) => c.id).filter(Boolean) : [];
      const res = await workerClient.search({
        account: searchAccount,
        query: q,
        folder: effectiveFolder,
        crossFolder: useCrossFolder,
        limit,
        candidateIds,
        includeBody: get(includeBody),
      });
      if (res?.stats) stats.set(res.stats);
      localHits = res?.results || [];
    } catch {
      workerSearchFailed = true;
    }
  }

  // Main-thread fallback if worker is unavailable or failed
  if (!localHits.length && (!workerClient || workerSearchFailed)) {
    await ensureMainThreadService();

    if (!text) {
      if (useCrossFolder || !effectiveFolder) {
        localHits = await db.messages.where('account').equals(searchAccount).toArray();
      } else {
        localHits = await db.messages
          .where('[account+folder]')
          .equals([searchAccount, effectiveFolder])
          .toArray();
      }
    } else if (useCrossFolder || !candidates?.length) {
      localHits = await searchService!.searchAllFolders(text, limit);
      if (!useCrossFolder && effectiveFolder) {
        localHits = localHits.filter(
          (h) => (h.folder || '').toLowerCase() === effectiveFolder.toLowerCase(),
        );
      }
    } else {
      localHits = searchService!.search(text, candidates, {
        folder: effectiveFolder,
        limit,
        crossFolder: useCrossFolder,
      });
    }

    // Hydrate from cache when we don't already have full message objects
    if (!candidates?.length) {
      const ids = Array.from(new Set((localHits || []).map((h) => h.id).filter(Boolean)));
      if (ids.length) {
        try {
          const records = await db.messages.bulkGet(ids.map((id) => [searchAccount, id]));
          const byId = new Map<string, SearchResult>();
          records?.forEach((rec: SearchResult | undefined) => {
            if (rec?.id) byId.set(rec.id, rec);
          });
          localHits = localHits.map((h) => {
            const hydrated = byId.get(h.id);
            if (hydrated) return hydrated;
            const parsedDate =
              typeof h.date === 'number'
                ? h.date
                : Number.isFinite(Date.parse(String(h.date) || ''))
                  ? Date.parse(String(h.date) || '')
                  : null;
            return { ...h, dateMs: parsedDate, date: parsedDate || h.date || null } as SearchResult;
          });
        } catch (err) {
          warn('[searchStore] hydrate results failed', err);
        }
      }
    }
  }

  // Wait for server results (best-effort — already running in parallel)
  const serverHits = await serverPromise;

  // A newer search has started, or the account changed underneath us (the
  // server hits were fetched as the old account): discard these results.
  if (generation !== searchGeneration || searchAccount !== accountId) return [];

  // Merge local + server results, then apply client-side filters
  const merged = mergeResults(localHits, serverHits);

  const filtered = applySearchFilters(merged || [], {
    ...filters,
    folder: effectiveFolder,
    ast,
  });

  // Also cache any new server-returned messages into IndexedDB so they
  // appear in subsequent local searches and the message list. Demo mode is
  // IndexedDB-free by design, so its (in-memory) hits are not cached.
  if (serverHits.length && !isDemoMode()) {
    const localIds = new Set(localHits.map((h) => h.id).filter(Boolean));
    const newFromServer = serverHits.filter((h) => h.id && !localIds.has(h.id));
    if (newFromServer.length) {
      // Fire-and-forget: index new messages for future local searches
      indexMessages(newFromServer as Message[]).catch(() => {});
      // Also cache into IndexedDB messages table
      try {
        const toCache = newFromServer.map((msg) => ({
          ...msg,
          account: searchAccount,
          folder: msg.folder || effectiveFolder || 'INBOX',
        }));
        db.messages.bulkPut(toCache).catch(() => {});
      } catch {
        // best-effort caching
      }
    }
  }

  results.set(filtered || []);
  return filtered;
};

const rebuildFromCache = async (options: RebuildOptions = {}): Promise<{ count: number }> => {
  const { silent = false } = options;
  if (vaultLocked()) {
    startupCheckDone = false;
    return { count: 0 };
  }
  loading.set(true);
  indexProgress.set({
    active: true,
    current: 0,
    total: 0,
    message: i18n.t('ui.messages.searchStore.preparingRebuild'),
  });

  try {
    if (workerClient) {
      const result = await workerClient.rebuildFromCache({
        account: accountId,
        includeBody: get(includeBody),
      });
      if (result?.stats) stats.set(result.stats);

      const count = result?.stats?.count || result?.count || 0;
      indexProgress.set({ active: false, current: count, total: count, message: '' });

      if (!silent) {
        indexToastsRef?.show?.(i18n.t('ui.messages.searchStore.indexBuilt', { count }), 'success');
      }

      return { count };
    }

    // Fallback: main-thread rebuild
    await ensureMainThreadService();
    const messages = await db.messages.where('account').equals(accountId).toArray();
    const total = messages.length;

    let bodyMap: Map<string, string> | null = null;
    if (get(includeBody)) {
      const keys = messages.map((msg) => [accountId, msg.id]);
      try {
        bodyMap = await loadBodyTexts(keys);
      } catch (err) {
        warn('search body lookup failed during rebuild', err);
      }
    }

    const startTime = performance?.now ? performance.now() : Date.now();
    const BATCH_SIZE = 500;
    for (let i = 0; i < messages.length; i += BATCH_SIZE) {
      const batch = messages.slice(i, i + BATCH_SIZE);
      searchService!.upsertEntries(
        batch.map((msg) => mapMessageToDoc(msg, bodyMap?.get(msg.id) || '')),
      );
      indexProgress.set({
        active: true,
        current: Math.min(i + BATCH_SIZE, total),
        total,
        message: i18n.t('ui.messages.searchStore.indexingProgress', {
          current: Math.min(i + BATCH_SIZE, total),
          total,
        }),
      });
    }
    await searchService!.persist();
    refreshStats();

    const elapsed = Math.round(
      ((performance?.now ? performance.now() : Date.now()) - startTime) / 1000,
    );
    indexProgress.set({ active: false, current: total, total, message: '' });

    if (!silent) {
      indexToastsRef?.show?.(
        elapsed > 2
          ? i18n.t('ui.messages.searchStore.indexBuiltTimed', {
              count: messages.length,
              seconds: elapsed,
            })
          : i18n.t('ui.messages.searchStore.indexBuilt', { count: messages.length }),
        'success',
      );
    }

    return { count: messages.length };
  } catch (err) {
    warn('[searchStore] rebuildFromCache failed', err);
    indexProgress.set({ active: false, current: 0, total: 0, message: '' });
    if (isTransientIndexError(err)) {
      // Locked vault or a worker swapped out underneath the rebuild: the next
      // health check (after unlock, or for the new account) rebuilds again.
      startupCheckDone = false;
    } else {
      indexToastsRef?.show?.(i18n.t('ui.messages.searchStore.buildFailed'), 'error');
    }
    throw err;
  } finally {
    loading.set(false);
  }
};

const saveSearch = async (
  name: string,
  q: string,
  options: Record<string, unknown> = {},
): Promise<SavedSearch> => {
  await ensureInitialized();
  const saved = await savedSearchService!.save(name, q, options);
  await refreshSavedSearches();
  return saved;
};

const deleteSavedSearch = async (name: string): Promise<void> => {
  await ensureInitialized();
  await savedSearchService!.delete(name);
  await refreshSavedSearches();
};

const setIncludeBody = async (value: boolean): Promise<void> => {
  const next = Boolean(value);
  includeBody.set(next);
  Local.set('search_body_indexing', next ? 'true' : 'false');
  Local.set('include_body', next ? 'true' : 'false');

  // Reinitialize search service so body flag propagates
  searchService = null;
  if (workerClient) {
    try {
      await workerClient.init(accountId, next);
    } catch {
      // ignore
    }
  }
  // No account after terminateWorker() (an account switch in progress): the
  // switch starts search for the new account once its mailbox has loaded, and
  // starting one here would build an index for the account being left.
  if (accountId) await ensureInitialized(accountId);
};

/**
 * Reset search connection state - call when switching accounts or during recovery
 */
const resetSearchConnection = (): void => {
  syncWorkerConnected = false;
  startupCheckDone = false;
  // Invalidate any in-flight search so its (old-account) results are dropped
  // instead of being painted into, and cached under, the next account.
  searchGeneration += 1;
};

/**
 * Terminate search worker and cleanup - call during shutdown, HMR or an
 * account switch. The worker writes its pending index changes first. On a
 * phone the returned promise waits for that write (bounded by the retire
 * timeout), so a caller that awaits it does not load the next account while
 * the old index is being copied out; elsewhere it resolves at once and the
 * write runs alongside.
 */
const terminateWorker = (): Promise<void> => {
  let retiring: Promise<void> = Promise.resolve();
  if (workerClient) {
    retiring = retireWorker(workerClient);
    workerClient = null;
  }
  syncWorkerConnected = false;
  startupCheckDone = false;
  searchService = null;
  // forget the account too, so nothing restarts search for it implicitly
  // (the next ensureInitialized names the account it wants)
  accountId = '';
  return isMemoryConstrained ? retiring : Promise.resolve();
};

/**
 * The account is being signed out and its cache deleted: make every search
 * worker (the live one and any still retiring) forget its index, and wait for
 * that before the delete, so no flush or debounced write puts it back
 * afterwards. A worker that does not answer in time is ended without a flush.
 */
const dropAccount = async (account: string): Promise<void> => {
  const key = account || 'default';
  if (searchService?.account === key) {
    const service = searchService;
    searchService = null;
    await service.discard?.();
  }
  if (accountId === key) accountId = '';
  const clients = [workerClient, ...retiringClients].filter(
    (client): client is SearchWorkerClient => Boolean(client),
  );
  await Promise.all(
    clients.map(async (client) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answered = await Promise.race([
        Promise.resolve()
          .then(() => client.dropAccount(key))
          .then(
            () => true,
            () => false,
          ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), RETIRE_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (answered) return;
      if (client === workerClient) {
        workerClient = null;
        syncWorkerConnected = false;
        startupCheckDone = false;
      }
      retireWorker(client, { flush: false });
    }),
  );
};

export const searchStore = {
  state: {
    ready,
    loading,
    stats,
    error,
    query,
    results,
    savedSearches,
    includeBody,
    health,
  },
  actions: {
    ensureInitialized,
    indexMessages,
    removeFromIndex,
    search,
    rebuildFromCache,
    syncMissingMessages,
    saveSearch,
    deleteSavedSearch,
    refreshSavedSearches,
    setIncludeBody,
    checkHealth,
    getWorkerClient,
    resetSearchConnection,
    terminateWorker,
    dropAccount,
    resumeAfterUnlock,
  },
};

// HMR cleanup - terminate workers when module is replaced during development
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    terminateWorker();
  });
}
