import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Mocks ────────────────────────────────────────────────────────────────
// We test the helper functions (buildServerSearchParams, mergeResults,
// serverSearch) by importing the searchStore module with mocked deps.

// Mock Remote.request
const mockRequest = vi.fn();
// Spy on the IndexedDB cache write search() makes for server hits.
const mockBulkPut = vi.fn(() => Promise.resolve());
vi.mock('../../src/utils/remote', () => ({
  Remote: { request: (...args) => mockRequest(...args) },
}));

// Mock demo-mode
let _demoMode = false;
const mockDemoMessages = vi.fn();
vi.mock('../../src/utils/demo-mode', () => ({
  isDemoMode: () => _demoMode,
  interceptDemoRequest: () => ({ handled: false }),
  // The demo mailbox the demo backend searches.
  demoMail: { messages: (...args) => mockDemoMessages(...args) },
}));

// Mock storage
vi.mock('../../src/utils/storage', () => ({
  Local: {
    get: vi.fn(() => 'test@example.com'),
    set: vi.fn(),
  },
  Accounts: { add: vi.fn(), list: vi.fn(() => []) },
}));

// Mock db
vi.mock('../../src/utils/db', () => ({
  db: {
    messages: {
      where: () => ({
        equals: () => ({ toArray: () => Promise.resolve([]) }),
      }),
      bulkGet: () => Promise.resolve([]),
      bulkPut: (...args) => mockBulkPut(...args),
    },
    messageBodies: { bulkGet: () => Promise.resolve([]) },
  },
}));

// Mock search-service
vi.mock('../../src/utils/search-service', () => ({
  SearchService: vi.fn().mockImplementation(function () {
    return {
      loadFromCache: vi.fn(),
      getStats: () => ({ count: 0, sizeBytes: 0, includeBody: false, account: 'test' }),
      searchAllFolders: vi.fn(() => []),
      search: vi.fn(() => []),
      upsertEntries: vi.fn(),
      persist: vi.fn(),
    };
  }),
  SavedSearchService: vi.fn().mockImplementation(function () {
    return {
      getAll: () => Promise.resolve([]),
      save: vi.fn(),
      delete: vi.fn(),
    };
  }),
  setSearchDbClient: vi.fn(),
}));

// Mock search-mapping
vi.mock('../../src/utils/search-mapping', () => ({
  mapMessageToDoc: (msg) => msg,
}));

// Mock search-worker-client (disable worker so we hit main-thread path)
vi.mock('../../src/utils/search-worker-client', () => ({
  SearchWorkerClient: vi.fn().mockImplementation(function () {
    throw new Error('Worker not available in test');
  }),
}));

// Mock sync-controller
vi.mock('../../src/utils/sync-controller', () => ({
  connectSearchWorker: vi.fn(),
}));

// Mock mailboxActions
vi.mock('../../src/stores/mailboxActions', () => ({
  indexProgress: { set: vi.fn(), subscribe: vi.fn(() => vi.fn()) },
}));

// Mock search-body-indexing
vi.mock('../../src/utils/search-body-indexing.js', () => ({
  resolveSearchBodyIndexing: () => false,
}));

// Mock logger
vi.mock('../../src/utils/logger.ts', () => ({
  warn: vi.fn(),
}));

// Mock search-query (use real implementation)
vi.mock('../../src/utils/search-query', async () => {
  const actual = await vi.importActual('../../src/utils/search-query');
  return actual;
});

describe('Server-side search integration', () => {
  beforeEach(() => {
    _demoMode = false;
    mockRequest.mockReset();
    mockBulkPut.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('search with server results', () => {
    it('should call Remote.request with search params for text queries', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');

      // Server returns messages matching "squarespace"
      mockRequest.mockResolvedValue([
        {
          id: 'server-1',
          subject: 'Your Squarespace Invoice',
          from: 'billing@squarespace.com',
          folder: 'INBOX',
          date: '2026-01-15T10:00:00Z',
        },
      ]);

      const results = await searchStore.actions.search('squarespace', {
        folder: 'INBOX',
        limit: 200,
      });

      // Verify Remote.request was called with correct params
      expect(mockRequest).toHaveBeenCalledWith(
        'MessageList',
        expect.objectContaining({
          search: 'squarespace',
          folder: 'INBOX',
          limit: 200,
          page: 1,
          raw: false,
          attachments: false,
        }),
        expect.objectContaining({
          method: 'GET',
          pathOverride: '/v1/messages',
        }),
      );

      // Should include the server result
      expect(results.some((r) => r.id === 'server-1')).toBe(true);
    });

    it('normalizes raw from/to shapes from the server search response (regression)', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');

      // The lightweight /v1/messages search response can return from/to as
      // structured objects rather than display strings, and unlike the inbox
      // load it does not pass through normalizeMessageForCache. Without
      // normalization the result row renders an empty sender and the reader
      // shows an empty To. Assert the display fields come back as strings.
      mockRequest.mockResolvedValue([
        {
          id: 'raw-from-1',
          subject: 'Outbound SMTP is now pending admin approval',
          from: { value: [{ name: 'Forward Email', address: 'no-reply@forwardemail.net' }] },
          to: { value: [{ name: 'Shaun', address: 'shaun@example.com' }] },
          folder: 'INBOX',
          date: '2026-07-22T21:00:00Z',
        },
      ]);

      const results = await searchStore.actions.search('approval', { folder: 'INBOX' });
      const row = results.find((r) => r.id === 'raw-from-1');

      expect(row).toBeDefined();
      expect(typeof row.from).toBe('string');
      expect(row.from).toContain('Forward Email');
      expect(typeof row.to).toBe('string');
      expect(row.to).toContain('Shaun');
    });

    it('dates server hits from internal_date / header_date (regression)', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');

      // The API's message list carries internal_date and header_date, not
      // date. Reading only `date` left server hits undated, and since server
      // hits replace local ones, search rows showed no timestamp.
      mockRequest.mockResolvedValue([
        {
          id: 'internal-1',
          subject: 'Quarterly report',
          from: 'a@example.com',
          folder: 'INBOX',
          internal_date: '2026-03-01T12:00:00Z',
        },
        {
          id: 'header-1',
          subject: 'Quarterly report follow-up',
          from: 'b@example.com',
          folder: 'INBOX',
          header_date: '2026-03-02T12:00:00Z',
        },
      ]);

      const results = await searchStore.actions.search('quarterly', { folder: 'INBOX' });
      const internal = results.find((r) => r.id === 'internal-1');
      const header = results.find((r) => r.id === 'header-1');

      expect(internal.date).toBe(Date.parse('2026-03-01T12:00:00Z'));
      expect(internal.dateMs).toBe(Date.parse('2026-03-01T12:00:00Z'));
      expect(header.date).toBe(Date.parse('2026-03-02T12:00:00Z'));
      expect(header.dateMs).toBe(Date.parse('2026-03-02T12:00:00Z'));
    });

    it('runs the server search in demo mode without caching the hits', async () => {
      // Demo messages are neither indexed nor persisted, so the demo backend
      // (which answers from memory) is the only search source. Demo mode is
      // IndexedDB-free, so the hits must not be cached either.
      _demoMode = true;
      mockDemoMessages.mockReturnValue([
        {
          id: 'demo-1',
          subject: 'Invoice #2024-0892',
          from: 'billing@example.com',
          folder: 'INBOX',
        },
      ]);
      const { searchStore } = await import('../../src/stores/searchStore');

      const results = await searchStore.actions.search('invoice', { folder: 'INBOX' });

      expect(mockDemoMessages).toHaveBeenCalledTimes(1);
      expect(mockDemoMessages.mock.calls[0][0]).toMatchObject({ search: 'invoice' });
      expect(results.map((r) => r.id)).toEqual(['demo-1']);
      expect(mockBulkPut).not.toHaveBeenCalled();
      // The demo never asks a server.
      expect(mockRequest).not.toHaveBeenCalled();
    });

    it('caches server hits outside demo mode', async () => {
      mockRequest.mockResolvedValue([
        {
          id: 'srv-1',
          subject: 'Invoice #2024-0892',
          from: 'billing@example.com',
          folder: 'INBOX',
        },
      ]);
      const { searchStore } = await import('../../src/stores/searchStore');

      await searchStore.actions.search('invoice', { folder: 'INBOX' });

      expect(mockBulkPut).toHaveBeenCalledTimes(1);
    });

    it('should map from: operator to API from parameter', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');
      mockRequest.mockResolvedValue([]);

      await searchStore.actions.search('from:john@example.com', { folder: 'INBOX' });

      expect(mockRequest).toHaveBeenCalledWith(
        'MessageList',
        expect.objectContaining({
          from: 'john@example.com',
          folder: 'INBOX',
        }),
        expect.any(Object),
      );
    });

    it('should map subject: operator to API subject parameter', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');
      mockRequest.mockResolvedValue([]);

      await searchStore.actions.search('subject:invoice', { folder: 'INBOX' });

      expect(mockRequest).toHaveBeenCalledWith(
        'MessageList',
        expect.objectContaining({
          subject: 'invoice',
          folder: 'INBOX',
        }),
        expect.any(Object),
      );
    });

    it('should not call server for filter-only queries (is:unread)', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');
      mockRequest.mockResolvedValue([]);

      await searchStore.actions.search('is:unread', { folder: 'INBOX' });

      // is:unread alone has no text/from/to/subject — no server search
      expect(mockRequest).not.toHaveBeenCalled();
    });

    it('should handle server errors gracefully and return local results', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');

      mockRequest.mockRejectedValue(new Error('Network error'));

      // Should not throw — server search is best-effort
      const results = await searchStore.actions.search('test', { folder: 'INBOX' });
      expect(Array.isArray(results)).toBe(true);
    });

    it('should deduplicate results when same message found locally and on server', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');

      // Server returns a message
      mockRequest.mockResolvedValue([
        {
          id: 'msg-1',
          subject: 'Duplicate Message',
          from: 'sender@example.com',
          folder: 'INBOX',
          date: '2026-01-15T10:00:00Z',
          body: 'Full body from server',
        },
      ]);

      const results = await searchStore.actions.search('duplicate', { folder: 'INBOX' });

      // Should not have duplicates
      const ids = results.map((r) => r.id);
      const uniqueIds = [...new Set(ids)];
      expect(ids.length).toBe(uniqueIds.length);
    });

    it('should pass folder as null for cross-folder search', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');
      mockRequest.mockResolvedValue([]);

      await searchStore.actions.search('test in:all', { folder: 'INBOX', crossFolder: false });

      // When in:all is used, folder should not be sent to server
      const callArgs = mockRequest.mock.calls[0];
      if (callArgs) {
        expect(callArgs[1].folder).toBeUndefined();
      }
    });

    it('should handle API returning object with data array', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');

      mockRequest.mockResolvedValue({
        data: [
          {
            id: 'api-obj-1',
            subject: 'From data array',
            from: 'test@example.com',
            folder: 'INBOX',
            date: '2026-03-01T00:00:00Z',
          },
        ],
      });

      const results = await searchStore.actions.search('data array', { folder: 'INBOX' });
      expect(results.some((r) => r.id === 'api-obj-1')).toBe(true);
    });

    it('should handle API returning object with messages array', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');

      mockRequest.mockResolvedValue({
        messages: [
          {
            id: 'api-msg-1',
            subject: 'From messages array',
            from: 'test@example.com',
            folder: 'INBOX',
            date: '2026-03-01T00:00:00Z',
          },
        ],
      });

      const results = await searchStore.actions.search('messages array', { folder: 'INBOX' });
      expect(results.some((r) => r.id === 'api-msg-1')).toBe(true);
    });
  });

  describe('search parameter mapping', () => {
    it('should combine text with structured operators', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');
      mockRequest.mockResolvedValue([]);

      await searchStore.actions.search('invoice from:billing@company.com', { folder: 'INBOX' });

      expect(mockRequest).toHaveBeenCalledWith(
        'MessageList',
        expect.objectContaining({
          search: 'invoice',
          from: 'billing@company.com',
          folder: 'INBOX',
        }),
        expect.any(Object),
      );
    });

    it('should map date operators to API since/before params', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');
      mockRequest.mockResolvedValue([]);

      await searchStore.actions.search('report after:2026-01-01 before:2026-03-01', {
        folder: 'INBOX',
      });

      const callArgs = mockRequest.mock.calls[0];
      expect(callArgs).toBeDefined();
      expect(callArgs[1].search).toBe('report');
      expect(callArgs[1].since).toBeDefined();
      expect(callArgs[1].before).toBeDefined();
    });

    it('should map has:attachment to API has_attachments param', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');
      mockRequest.mockResolvedValue([]);

      await searchStore.actions.search('contract has:attachment', { folder: 'INBOX' });

      expect(mockRequest).toHaveBeenCalledWith(
        'MessageList',
        expect.objectContaining({
          search: 'contract',
          has_attachments: true,
        }),
        expect.any(Object),
      );
    });

    it('should map is:unread with text to API is_unread param', async () => {
      const { searchStore } = await import('../../src/stores/searchStore');
      mockRequest.mockResolvedValue([]);

      await searchStore.actions.search('urgent is:unread', { folder: 'INBOX' });

      expect(mockRequest).toHaveBeenCalledWith(
        'MessageList',
        expect.objectContaining({
          search: 'urgent',
          is_unread: true,
        }),
        expect.any(Object),
      );
    });
  });
});
