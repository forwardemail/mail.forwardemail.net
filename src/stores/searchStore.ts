import { writable, get } from 'svelte/store';
import type { Writable } from 'svelte/store';
import { SearchService, SavedSearchService, setSearchDbClient } from '../utils/search-service';
import { isMemoryConstrained } from '../utils/memory-profile';
import { mapMessageToDoc, rowsWithWords } from '../utils/search-mapping';
import { Local } from '../utils/storage';
import { i18n } from '../utils/i18n';
import { db } from '../utils/db';
import { parseSearchQuery, applySearchFilters, newestMatches } from '../utils/search-query';
import { SearchWorkerClient } from '../utils/search-worker-client';
import { connectSearchWorker } from '../utils/sync-controller';
import { indexProgress } from './mailboxActions';
import { otherAccountFolders } from './folderStore';
import { normalizeAccount, sameAccount } from '../utils/account-scope';
import { resolveSearchBodyIndexing } from '../utils/search-body-indexing.js';
import { requireMailBackend } from '../backends';
import { normalizeMessageForCache } from '../utils/sync-helpers';
import { isDemoMode } from '../utils/demo-mode';
import type { Message } from '../types';
import { warn } from '../utils/logger.ts';
import { buildServerSearchParams, mergeResults } from './search-helpers';
import { isVaultLocked } from '../utils/crypto-store.js';
import { withDeadline } from '../utils/with-deadline';
import type { Loose } from '../types/loose';

interface SearchStats {
  count: number;
  sizeBytes: number;
  includeBody: boolean;
  account: string;
  preset?: string;
}

// Rows from the index, the cache or the server; the index keeps dates as strings too.
type SearchResult = Omit<Message, 'date'> & { date: Loose };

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

/** A search of several accounts at once (All inboxes). */
export interface AccountsSearchOptions extends SearchOptions {
  /** Rows of those accounts already loaded, which their caches may lack. */
  rows?: Message[];
  /** Called for each account as it is done; `failed`: its server gave no answer. */
  onResults: (account: string, rows: SearchResult[], failed: boolean) => void;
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
  } as Loose);
  await searchService.loadFromCache();
  refreshStats();
};

// The in-flight initialization, shared by concurrent callers for the same
// account. Without it a second caller saw the freshly created worker, returned
// before `init` had even been sent, and raced the startup health check.
let initInFlight: Promise<void> | null = null;
let initInFlightAccount = '';

// Settles once the account's worker has loaded its saved index and can answer
// a search, which is before the startup health check and any rebuild or
// catch-up that check starts. Searches and index updates wait for this, not
// for the whole of ensureInitialized: on a phone with a large mailbox that
// rebuild took long enough that every search in the meantime looked broken.
let workerReady: Promise<void> = Promise.resolve();
let workerReadyAccount = '';

const whenSearchable = async (account?: string): Promise<void> => {
  const normalized = account || Local.get('email') || 'default';
  // Starting the initialization sets workerReady for its account at once.
  const init = ensureInitialized(normalized);
  if (workerReadyAccount === normalized) await Promise.race([init, workerReady]);
  else await init;
};

// Give the sync worker a channel to this search worker, so the mail it syncs
// is indexed as it lands. A failure (the sync worker not up yet) is tried
// again on the next index update rather than given up on for the life of the
// worker.
const linkSyncWorker = async (): Promise<void> => {
  const client = workerClient;
  if (!client || syncWorkerConnected) return;
  let linked = false;
  try {
    linked = (await connectSearchWorker(client)) !== false;
  } catch {
    linked = false;
  }
  if (client === workerClient) syncWorkerConnected = linked;
};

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
  let markReady: () => void = () => {};
  workerReady = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  workerReadyAccount = normalizedAccount;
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
      // The saved index is loaded: searches can go ahead from here, while the
      // link to the sync worker and the health check below finish.
      markReady();

      // Connect sync worker to search worker for incremental indexing
      await linkSyncWorker();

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
    markReady();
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
  // Not the whole initialization: the worker takes updates while its startup
  // check runs, and the list load that calls this waits on it.
  await whenSearchable();
  if (workerClient) {
    void linkSyncWorker();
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
  await whenSearchable();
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

interface ServerSearchOutcome {
  hits: SearchResult[];
  // The server ran the search and answered. False when there was nothing it
  // could search for (a filter-only query) or the request failed (offline).
  answered: boolean;
  // It was asked and gave none.
  failed?: boolean;
}

/**
 * Execute server-side search and return normalized results.
 * Never rejects: on any error it comes back empty and unanswered (server
 * search is best-effort).
 */
const serverSearch = async (
  text: string,
  filters: ReturnType<typeof parseSearchQuery>['filters'],
  folder: string | null,
  limit: number,
  account: string,
  filtersAlone = false,
): Promise<ServerSearchOutcome> => {
  // Demo mode is served by the demo interceptor inside Remote.request, and it
  // is the only search source there: demo messages are never indexed or
  // persisted, so the local paths below always come back empty.
  const params = buildServerSearchParams(text, filters, folder, limit, { filtersAlone });
  if (!params) return { hits: [], answered: false };

  try {
    const response = await requireMailBackend(account).requestMessageList(params, {
      perfLabel: 'search.server',
    });

    // The API returns an array of message objects (or an object with a
    // data/messages array depending on the endpoint version).
    const messages: SearchResult[] = Array.isArray(response)
      ? response
      : Array.isArray(response?.data)
        ? response.data
        : Array.isArray(response?.messages)
          ? response.messages
          : [];

    // The search answer is the same message list the inbox loads, so it goes
    // through the same normalizer: display strings for from/to/cc, the folder
    // path (folder_path ahead of folder, as the list reads it), read and
    // starred state from the flags, decoded subjects and labels. The raw
    // records used to be spread as they came, with only the dates and
    // addresses patched, and those rows were also cached. A hit with no
    // folder of its own keeps the one searched, or none in a search of every
    // folder, never a guessed INBOX.
    const hits = messages
      .map(
        (msg) =>
          normalizeMessageForCache(
            msg as never,
            folder && folder !== 'all' ? folder : undefined,
            account,
          ) as unknown as SearchResult,
      )
      .filter((msg) => Boolean(msg?.id));
    return { hits, answered: true };
  } catch (err) {
    // Server search is best-effort; local results are still returned
    warn('[searchStore] server search failed, using local results only', err);
    return { hits: [], answered: false, failed: true };
  }
};

// How long a search keeps waiting on the local index once the server has
// answered. A local search normally takes a few milliseconds. The wait only
// runs out while the index is still loading (just after launch or an account
// switch, which on a phone with a large mailbox takes many seconds) or when
// the search worker has stopped answering. The server's results used to sit
// behind that wait, so the search spun and nothing came back.
const LOCAL_SEARCH_GRACE_MS = 1500;

type SearchBranch = ReturnType<typeof parseSearchQuery>['branches'][number];

// Where one alternative of a query looks: the folder it names, or the open one
const branchScope = ({ filters }: SearchBranch, folder: string | null, crossFolder: boolean) => {
  const effectiveFolder = filters.folder || folder;
  return {
    folder: effectiveFolder,
    crossFolder: crossFolder || filters.scope === 'all' || effectiveFolder === 'all',
  };
};

// The rows that pass the filters of one alternative of a query
const matching = (
  branch: SearchBranch,
  rows: SearchResult[],
  folder: string | null,
  crossFolder: boolean,
): SearchResult[] =>
  applySearchFilters(rows || [], {
    ...branch.filters,
    folder: branchScope(branch, folder, crossFolder).folder,
  });

// The folder typed after in:, as the server spells it (its names are
// case-sensitive). The name as typed when the folder list does not have it.
const folderPath = async (account: string, typed: string): Promise<string> => {
  try {
    let rows = (await db.folders.where('account').equals(account).toArray()) as Array<{
      path?: string;
    }>;
    // (one never opened on this device: the list All inboxes asked it for)
    if (!rows.length) rows = get(otherAccountFolders)[normalizeAccount(account)] || [];
    const paths = rows.map((row) => String(row?.path || ''));
    const wanted = typed.toLowerCase();
    return (
      paths.find((path) => path === typed) || paths.find((p) => p.toLowerCase() === wanted) || typed
    );
  } catch {
    return typed;
  }
};

interface LocalSearchRequest {
  q: string;
  branches: SearchBranch[];
  account: string;
  folder: string | null;
  crossFolder: boolean;
  limit: number;
  candidates: Message[];
}

// One alternative of a query on the main thread, before its filters
const searchMainThread = async (
  { text, filters, wordsOnly }: SearchBranch,
  { folder: effectiveFolder, crossFolder: useCrossFolder }: ReturnType<typeof branchScope>,
  account: string,
  limit: number,
  candidates: Message[],
): Promise<SearchResult[]> => {
  let localHits: SearchResult[] = [];
  if (!text) {
    // (a name typed after in: may differ in case from the indexed one)
    if (useCrossFolder || !effectiveFolder || filters.folder) {
      localHits = await db.messages.where('account').equals(account).toArray();
    } else {
      localHits = await db.messages
        .where('[account+folder]')
        .equals([account, effectiveFolder])
        .toArray();
    }
  } else if (useCrossFolder || !candidates?.length) {
    localHits = await searchService!.searchAllFolders(text, searchService!.size());
    if (!useCrossFolder && effectiveFolder) {
      localHits = localHits.filter(
        (h) => (h.folder || '').toLowerCase() === effectiveFolder.toLowerCase(),
      );
    }
    if (wordsOnly) localHits = newestMatches(localHits, limit);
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
        const records = await db.messages.bulkGet(ids.map((id) => [account, id]));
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

  return localHits;
};

// The local half of a search: the worker's index, or the main thread when
// there is no worker or it failed.
const searchLocally = async ({
  q,
  branches,
  account,
  folder,
  crossFolder,
  limit,
  candidates,
}: LocalSearchRequest): Promise<SearchResult[]> => {
  await whenSearchable(account);

  let localHits: SearchResult[] = [];
  let workerSearchFailed = false;
  const client = workerClient;

  if (client) {
    try {
      const candidateIds = candidates?.length ? candidates.map((c) => c.id).filter(Boolean) : [];
      const res = await client.search({
        account,
        query: q,
        folder,
        crossFolder,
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
  if (!localHits.length && (!client || workerSearchFailed)) {
    await ensureMainThreadService();
    const found = new Map<string, SearchResult>();
    for (const branch of branches) {
      const scope = branchScope(branch, folder, crossFolder);
      const hits = await searchMainThread(branch, scope, account, limit, candidates);
      for (const hit of matching(branch, hits, folder, crossFolder)) found.set(hit.id, hit);
    }
    localHits = newestMatches([...found.values()], limit);
  }

  return localHits;
};

// The local half for an account that is not on screen. The index (and its
// worker) are the account on screen's, so this one's cached mail is looked
// through as it is, with the rows of it already loaded.
const searchOtherAccount = async ({
  q,
  branches,
  account,
  folder,
  crossFolder,
  limit,
  candidates,
}: LocalSearchRequest): Promise<SearchResult[]> => {
  const loaded = branches.flatMap((branch) =>
    matching(branch, rowsWithWords(candidates, branch.text), folder, crossFolder),
  );
  let cached: SearchResult[] = [];
  try {
    await whenSearchable();
    const res = await workerClient?.search({
      account,
      query: q,
      folder,
      crossFolder,
      limit,
      includeBody: get(includeBody),
      withoutIndex: true,
    });
    cached = res?.results || [];
  } catch (err) {
    warn('[searchStore] searching the cache of another account failed', err);
  }
  return mergeResults(cached as Loose, loaded as Loose) as Loose;
};

// Write server hits the cache does not hold yet into db.messages, so they
// show up in later local searches and in their folder's list. Rows already
// cached are left alone: a search answer is a light copy, and writing it over
// the cached row dropped what only the full row had. A hit whose folder is
// unknown is not cached, since it would be filed in the wrong list.
const cacheServerHits = async (hits: SearchResult[], account: string): Promise<void> => {
  const candidates = hits.filter((hit) => hit?.id && hit.folder);
  if (!candidates.length) return;
  const existing = (await db.messages.bulkGet(candidates.map((hit) => [account, hit.id]))) as
    Array<{ id?: string } | undefined> | undefined;
  const cached = new Set((existing || []).map((row) => row?.id).filter(Boolean));
  const fresh = candidates.filter((hit) => !cached.has(hit.id));
  if (!fresh.length) return;
  indexMessages(fresh as Message[]).catch(() => {});
  await db.messages.bulkPut(fresh.map((hit) => ({ ...hit, account })));
};

// One account's part of a search. Null when it was superseded: by a newer
// search, or by a switch of the account on screen.
const runSearch = async (
  generation: number,
  searchAccount: string,
  q: string,
  { folder = null, crossFolder = false, limit = 200, candidates = [] }: SearchOptions = {},
): Promise<{ rows: SearchResult[]; failed: boolean } | null> => {
  const activeAccount = Local.get('email') || 'default';
  const onScreen = searchAccount === activeAccount;
  const parsed = parseSearchQuery(q || '');
  const { text, filters, ast, branches } = parsed;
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

  if (!hasFilters) return generation === searchGeneration ? { rows: [], failed: false } : null;

  // ── Run local and server search in parallel ───────────────────────
  // Local search provides instant results from the FlexSearch index.
  // Server search provides comprehensive results including message
  // bodies the user has never opened and PGP-decrypted content.
  // We merge both, with server results taking priority on duplicates.
  // The server request goes out first and never waits on the local index.

  const serverPromise = Promise.all(
    branches.map(async (branch): Promise<ServerSearchOutcome> => {
      const scope = branchScope(branch, folder, crossFolder);
      let serverFolder = scope.crossFolder ? null : scope.folder;
      if (serverFolder && branch.filters.folder) {
        serverFolder = await folderPath(searchAccount, serverFolder);
      }
      return serverSearch(
        branch.text,
        branch.filters,
        serverFolder,
        limit,
        searchAccount,
        !onScreen,
      );
    }),
  );
  const localPromise = (onScreen ? searchLocally : searchOtherAccount)({
    q,
    branches,
    account: searchAccount,
    folder,
    crossFolder,
    limit,
    candidates,
  }).catch((err) => {
    warn('[searchStore] local search failed', err);
    return [] as SearchResult[];
  });

  const outcomes = await serverPromise;
  const serverHits = [
    ...new Map<unknown, SearchResult>(
      outcomes.flatMap((outcome) => outcome.hits).map((hit) => [hit.id, hit]),
    ).values(),
  ];
  let localHits: SearchResult[];
  if (outcomes.every((outcome) => outcome.answered)) {
    localHits = await withDeadline(localPromise, LOCAL_SEARCH_GRACE_MS, 'local search').catch(
      (err) => {
        // The index is still loading or the worker is stuck. What it finds
        // later is in the index for the next search.
        warn('[searchStore] showing server results without the local index', err);
        return [] as SearchResult[];
      },
    );
  } else {
    // No server answer (offline, a filter the server cannot run, an error):
    // the local index is all there is, so it gets all the time it needs.
    localHits = await localPromise;
  }

  // A newer search has started, or the account changed underneath us (the
  // server hits were fetched as the old account): discard these results.
  if (generation !== searchGeneration || activeAccount !== (Local.get('email') || 'default')) {
    return null;
  }

  // Merge local + server results, then apply client-side filters. Each server
  // answer is checked against its own alternative of the query, and the merged
  // rows again, since the server's copy of a row replaces the local one.
  const found = new Set(
    outcomes
      .flatMap((outcome, idx) => matching(branches[idx], outcome.hits, folder, crossFolder))
      .concat(localHits)
      .map((hit) => hit.id),
  );
  const merged: SearchResult[] = mergeResults(localHits as Loose, serverHits as Loose) as Loose;
  const passing = new Set(
    branches.flatMap((branch) => matching(branch, merged, folder, crossFolder)),
  );
  const filtered = merged.filter((hit) => found.has(hit.id) && passing.has(hit));

  // Also cache any new server-returned messages into IndexedDB so they
  // appear in subsequent local searches and the message list. Demo mode is
  // IndexedDB-free by design, so its (in-memory) hits are not cached. Nor are
  // those of an account that is not on screen: the index is not that account's.
  if (onScreen && serverHits.length && !isDemoMode()) {
    const localIds = new Set(localHits.map((h) => h.id).filter(Boolean));
    const newFromServer = serverHits.filter((h) => h.id && !localIds.has(h.id));
    if (newFromServer.length) {
      cacheServerHits(newFromServer, searchAccount).catch((err) => {
        warn('[searchStore] caching server hits failed', err);
      });
    }
  }

  return { rows: filtered, failed: outcomes.some((outcome) => outcome.failed) };
};

const search = async (q: string, options: SearchOptions = {}): Promise<SearchResult[]> => {
  // Pin the account for the whole search: the server request, the local index
  // and the rows cached afterwards all belong to the account that was active
  // when it was issued, even if the user switches while it runs.
  const found = await runSearch(++searchGeneration, Local.get('email') || 'default', q, options);
  if (!found) return [];
  results.set(found.rows);
  return found.rows;
};

/**
 * Search several accounts (All inboxes): each on its own server and in its own
 * cached mail. `onResults` gets each account's rows as soon as that account is
 * done, so one that is slow or cannot be reached holds up none of the others.
 */
const searchAccounts = async (
  q: string,
  accounts: string[],
  { rows = [], onResults, ...options }: AccountsSearchOptions,
): Promise<void> => {
  const generation = ++searchGeneration;
  const active = Local.get('email') || 'default';
  await Promise.all(
    accounts.map(async (listed) => {
      // (the account on screen as its cache is keyed)
      const account = sameAccount(listed, active) ? active : listed;
      const candidates =
        account === active ? [] : rows.filter((row) => sameAccount(row.account, account));
      const found = await runSearch(generation, account, q, { ...options, candidates });
      if (!found) return;
      onResults(
        account,
        found.rows.map((row) => (row.account ? row : { ...row, account })),
        found.failed,
      );
    }),
  );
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
      const keys = messages.map((msg: Loose) => [accountId, msg.id]);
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
        batch.map((msg: Loose) => mapMessageToDoc(msg, bodyMap?.get(msg.id) || '')),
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
  return saved as SavedSearch;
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
    searchAccounts,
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
