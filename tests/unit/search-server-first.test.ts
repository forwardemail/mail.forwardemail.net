/**
 * Search on a phone came back with nothing for a long time, or never.
 *
 * search() waited for the whole of ensureInitialized before it even sent the
 * server request: the worker loading the saved index, the startup health
 * check, and the rebuild or catch-up that check starts. On a phone with a
 * large mailbox that ran for many seconds after every launch and account
 * switch, and a search worker that had stopped answering held the server's
 * results back for good. These tests pin the order: the server request goes
 * out first, its results are not held behind a local index that is still
 * loading, and the local index is still waited for when the server cannot
 * answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  email: 'me@x.test',
  request: vi.fn(),
  bulkPut: vi.fn((_rows: unknown) => Promise.resolve()),
  cached: new Map<string, Record<string, unknown>>(),
  folders: [] as Array<Record<string, unknown>>,
  init: vi.fn((): Promise<unknown> => Promise.resolve()),
  health: vi.fn((): Promise<unknown> =>
    Promise.resolve({ healthy: true, needsRebuild: false, needsIncrementalSync: false }),
  ),
  rebuild: vi.fn((): Promise<unknown> => Promise.resolve({ count: 0 })),
  workerSearch: vi.fn((): Promise<unknown> => Promise.resolve({ results: [] })),
}));

vi.mock('../../src/utils/remote', () => ({
  Remote: { request: (...args: unknown[]) => h.request(...args) },
}));
vi.mock('../../src/utils/demo-mode', () => ({
  isDemoMode: () => false,
  interceptDemoRequest: () => ({ handled: false }),
}));
vi.mock('../../src/utils/storage', () => ({
  Local: {
    get: vi.fn((key: string) => {
      if (key === 'email') return h.email;
      if (key === 'alias_auth') return `${h.email}:app-password`;
      return null;
    }),
    set: vi.fn(),
  },
  Accounts: {
    add: vi.fn(),
    list: vi.fn(() => []),
    getAll: () => [{ email: 'other@x.test', aliasAuth: 'other@x.test:its-own' }],
  },
}));
vi.mock('../../src/utils/db', () => ({
  db: {
    messages: {
      where: () => ({ equals: () => ({ toArray: () => Promise.resolve([]) }) }),
      bulkGet: (keys: Array<[string, string]>) =>
        Promise.resolve(keys.map(([account, id]) => h.cached.get(`${account}|${id}`))),
      bulkPut: (rows: unknown) => h.bulkPut(rows),
    },
    messageBodies: { bulkGet: () => Promise.resolve([]) },
    folders: { where: () => ({ equals: () => ({ toArray: async () => h.folders }) }) },
  },
}));
vi.mock('../../src/utils/search-service', () => ({
  SearchService: vi.fn(),
  SavedSearchService: vi.fn().mockImplementation(function () {
    return { getAll: () => Promise.resolve([]) };
  }),
  setSearchDbClient: vi.fn(),
}));
vi.mock('../../src/utils/search-worker-client', () => ({
  SearchWorkerClient: vi.fn().mockImplementation(function () {
    return {
      init: (...args: unknown[]) => h.init(...(args as [])),
      getHealth: () => h.health(),
      rebuildFromCache: () => h.rebuild(),
      search: (...args: unknown[]) => h.workerSearch(...(args as [])),
      index: vi.fn(() => Promise.resolve({})),
      remove: vi.fn(() => Promise.resolve({})),
      syncMissingMessages: vi.fn(() => Promise.resolve({})),
      flush: vi.fn(() => Promise.resolve()),
      terminate: vi.fn(),
    };
  }),
}));
vi.mock('../../src/utils/sync-controller', () => ({
  connectSearchWorker: vi.fn(async () => true),
}));
vi.mock('../../src/stores/mailboxActions', () => ({
  indexProgress: { set: vi.fn(), subscribe: vi.fn(() => vi.fn()) },
}));
vi.mock('../../src/utils/search-body-indexing.js', () => ({
  resolveSearchBodyIndexing: () => false,
}));
vi.mock('../../src/utils/logger.ts', () => ({ warn: vi.fn() }));

const pending = () => new Promise<never>(() => {});

// A message as GET /v1/messages lists it.
const apiMessage = (id: string, subject: string, extra: Row = {}) => ({
  id,
  folder_id: '6512ab34cd56ef7890123456',
  folder_path: 'INBOX',
  subject,
  from: { value: [{ name: 'Billing', address: 'billing@example.com' }] },
  to: { value: [{ name: 'Me', address: 'me@x.test' }] },
  flags: [],
  internal_date: '2026-12-01T09:30:00.000Z',
  ...extra,
});

async function loadStore() {
  vi.resetModules();
  const { searchStore } = await import('../../src/stores/searchStore');
  return searchStore;
}

beforeEach(() => {
  h.email = 'me@x.test';
  h.request.mockReset();
  h.bulkPut.mockClear();
  h.cached.clear();
  h.init.mockReset().mockImplementation(() => Promise.resolve());
  h.health
    .mockReset()
    .mockImplementation(() =>
      Promise.resolve({ healthy: true, needsRebuild: false, needsIncrementalSync: false }),
    );
  h.rebuild.mockReset().mockImplementation(() => Promise.resolve({ count: 0 }));
  h.workerSearch.mockReset().mockImplementation(() => Promise.resolve({ results: [] }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('search while the local index is not ready', () => {
  it('sends the server request at once and shows its results while the index still loads', async () => {
    vi.useFakeTimers();
    const store = await loadStore();
    // The worker is still loading a large saved index.
    h.init.mockImplementation(pending);
    h.request.mockResolvedValue([apiMessage('srv-1', 'Invoice #2024-0892')]);

    const results = store.actions.search('invoice', { folder: 'INBOX' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.request).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_600);
    expect((await results).map((r) => r.id)).toEqual(['srv-1']);
  });

  it('does not wait for the startup rebuild once the saved index is loaded', async () => {
    const store = await loadStore();
    h.health.mockResolvedValue({ healthy: false, needsRebuild: true, messagesCount: 9000 });
    h.rebuild.mockImplementation(pending);
    h.workerSearch.mockResolvedValue({
      results: [{ id: 'loc-1', folder: 'INBOX', subject: 'Invoice from the cache' }],
    });
    h.request.mockResolvedValue([apiMessage('srv-1', 'Invoice #2024-0892')]);

    const results = await store.actions.search('invoice', { folder: 'INBOX' });

    expect(h.rebuild).toHaveBeenCalled();
    expect(h.workerSearch).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.id).sort()).toEqual(['loc-1', 'srv-1']);
  });

  it('waits for the local index as long as it takes when the server cannot answer', async () => {
    vi.useFakeTimers();
    const store = await loadStore();
    let finishLoading!: () => void;
    h.init.mockImplementation(() => new Promise<void>((resolve) => (finishLoading = resolve)));
    h.request.mockRejectedValue(new TypeError('Failed to fetch'));
    h.workerSearch.mockResolvedValue({
      results: [{ id: 'loc-1', folder: 'INBOX', subject: 'Invoice from the cache' }],
    });

    const results = store.actions.search('invoice', { folder: 'INBOX' });
    await vi.advanceTimersByTimeAsync(5_000);
    finishLoading();

    expect((await results).map((r) => r.id)).toEqual(['loc-1']);
  });

  it('shows the server results when the search worker never answers', async () => {
    vi.useFakeTimers();
    const store = await loadStore();
    h.workerSearch.mockImplementation(pending);
    h.request.mockResolvedValue([apiMessage('srv-1', 'Invoice #2024-0892')]);

    const results = store.actions.search('invoice', { folder: 'INBOX' });
    await vi.advanceTimersByTimeAsync(1_600);

    expect((await results).map((r) => r.id)).toEqual(['srv-1']);
  });
});

describe('server search results', () => {
  it('come back in the same shape as the inbox list', async () => {
    const store = await loadStore();
    h.request.mockResolvedValue([
      apiMessage('srv-1', '=?UTF-8?B?SW52b2ljZSDigJMgRGVjZW1iZXI=?=', {
        flags: ['\\Seen', '\\Flagged'],
        is_unread: false,
        is_flagged: true,
      }),
    ]);

    const [row] = await store.actions.search('invoice', { folder: 'INBOX' });

    expect(row).toMatchObject({
      id: 'srv-1',
      account: 'me@x.test',
      folder: 'INBOX',
      subject: 'Invoice – December',
      is_unread: false,
      is_starred: true,
      dateMs: Date.parse('2026-12-01T09:30:00.000Z'),
    });
    expect(row.from).toContain('Billing');
    expect(row.to).toContain('me@x.test');
  });

  it('are cached when new, without writing over a message the cache already holds', async () => {
    const store = await loadStore();
    // Cached in full (body fetched, labels), but not in the local index yet.
    h.cached.set('me@x.test|srv-1', {
      id: 'srv-1',
      account: 'me@x.test',
      folder: 'INBOX',
      labels: ['receipts'],
      bodyIndexed: true,
    });
    h.request.mockResolvedValue([
      apiMessage('srv-1', 'Invoice #2024-0892'),
      apiMessage('srv-2', 'Invoice #2024-0893'),
    ]);

    await store.actions.search('invoice', { folder: 'INBOX' });

    await vi.waitFor(() => expect(h.bulkPut).toHaveBeenCalledTimes(1));
    const rows = h.bulkPut.mock.calls[0][0] as Row[];
    expect(rows.map((r) => r.id)).toEqual(['srv-2']);
    expect(rows[0]).toMatchObject({ account: 'me@x.test', folder: 'INBOX' });
  });
});

describe('operators in a search', () => {
  it('asks the server for each side of OR and joins the answers', async () => {
    const store = await loadStore();
    h.request.mockImplementation(async (_action: string, params: Row) =>
      params.search === 'invoice'
        ? [apiMessage('a', 'Invoice march'), apiMessage('c', 'Invoice and receipt')]
        : [apiMessage('b', 'Receipt april'), apiMessage('c', 'Invoice and receipt')],
    );

    const either = await store.actions.search('invoice OR receipt', { folder: 'INBOX' });
    expect(either.map((r) => r.id).sort()).toEqual(['a', 'b', 'c']);

    const without = await store.actions.search('invoice NOT receipt', { folder: 'INBOX' });
    expect(without.map((r) => r.id)).toEqual(['a']);
  });

  it('keeps a server hit whose word is only in the body', async () => {
    const store = await loadStore();
    h.request.mockResolvedValue([apiMessage('srv-1', 'Hello')]);
    const rows = await store.actions.search('contract AND is:unread', { folder: 'INBOX' });
    expect(rows.map((r) => r.id)).toEqual(['srv-1']);
  });

  it('drops a cached row the server says no longer matches', async () => {
    const store = await loadStore();
    h.workerSearch.mockResolvedValue({
      results: [{ id: 'srv-1', folder: 'INBOX', subject: 'Invoice', is_unread: true }],
    });
    h.request.mockResolvedValue([apiMessage('srv-1', 'Invoice', { flags: ['\\Seen'] })]);
    expect(await store.actions.search('invoice is:unread', { folder: 'INBOX' })).toEqual([]);
  });

  it('asks for a folder typed in another case by its real name', async () => {
    const store = await loadStore();
    h.folders = [{ path: 'INBOX' }, { path: 'Archive' }];
    h.request.mockResolvedValue([]);
    await store.actions.search('in:archive invoice', { folder: 'INBOX' });
    expect(h.request.mock.calls[0][1]).toMatchObject({ folder: 'Archive', search: 'invoice' });
  });
});

describe('search of several accounts (All inboxes)', () => {
  const OTHER = 'other@x.test';
  type Shown = { account: string; ids: unknown[]; failed: boolean };
  const searchBoth = async (query: string, rows: Row[] = []) => {
    const store = await loadStore();
    const shown: Shown[] = [];
    const done = store.actions.searchAccounts(query, [h.email, OTHER], {
      folder: 'INBOX',
      rows: rows as never,
      onResults: (account, found, failed) =>
        shown.push({ account, ids: found.map((row) => row.id), failed }),
    });
    return { store, shown, done };
  };
  const loaded = {
    id: 'here-1',
    account: OTHER,
    folder: 'INBOX',
    subject: 'Invoice on the list',
    is_unread: true,
  };

  it('shows one account while the other is still being asked, and caches only the first', async () => {
    let answer!: (rows: Row[]) => void;
    h.request
      .mockResolvedValueOnce([apiMessage('same', 'Invoice A')])
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const { shown, done } = await searchBoth('invoice');
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]).toEqual({ account: h.email, ids: ['same'], failed: false });
    const headers = h.request.mock.calls.map((call) => atob(call[2].authHeader.split(' ')[1]));
    expect(headers).toEqual([`${h.email}:app-password`, `${OTHER}:its-own`]);
    answer([apiMessage('same', 'Invoice B')]);
    await done;
    expect(shown[1]).toEqual({ account: OTHER, ids: ['same'], failed: false });
    // The search index is the first account's: the other's mail stays out.
    await vi.waitFor(() => expect(h.bulkPut).toHaveBeenCalledTimes(1));
    expect(h.bulkPut.mock.calls[0][0]).toMatchObject([{ id: 'same', account: h.email }]);
    expect(h.workerSearch).toHaveBeenCalledWith(
      expect.objectContaining({ account: OTHER, withoutIndex: true }),
    );
  });

  it('an account whose server fails is told apart, with the rows of it already loaded', async () => {
    h.request.mockResolvedValueOnce([]).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { shown, done } = await searchBoth('invoice', [
      loaded,
      { ...loaded, id: 'not-its', account: 'third@x.test' },
    ]);
    await done;
    expect(shown.find((s) => s.account === OTHER)).toEqual({
      account: OTHER,
      ids: ['here-1'],
      failed: true,
    });
    expect(shown.find((s) => s.account === h.email)?.failed).toBe(false);
  });

  it('asks the server for a filter alone only where the mail may not be cached', async () => {
    h.request.mockResolvedValue([apiMessage('un-1', 'New')]);
    const { shown, done } = await searchBoth('is:unread');
    await done;
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.request.mock.calls[0][1]).toMatchObject({ is_unread: true, folder: 'INBOX' });
    expect(shown.find((s) => s.account === OTHER)?.ids).toEqual(['un-1']);
  });

  it('gives nothing once a newer search has started', async () => {
    let answer!: (rows: Row[]) => void;
    h.request.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const { store, shown, done } = await searchBoth('invoice');
    await vi.waitFor(() => expect(h.request).toHaveBeenCalledTimes(2));
    h.request.mockReset().mockResolvedValue([]);
    await store.actions.search('hello', { folder: 'INBOX' });
    answer([apiMessage('late', 'Invoice')]);
    void done;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(shown).toEqual([]);
  });
});
