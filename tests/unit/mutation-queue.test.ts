import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import { get } from 'svelte/store';

// --- hoisted mocks ----------------------------------------------------------
const {
  metaGetMock,
  metaPutMock,
  localGetMock,
  accountsGetAllMock,
  remoteRequestMock,
  isOnlineMock,
  warnMock,
} = vi.hoisted(() => ({
  metaGetMock: vi.fn(),
  accountsGetAllMock: vi.fn(),
  metaPutMock: vi.fn(),
  localGetMock: vi.fn(),
  remoteRequestMock: vi.fn(),
  isOnlineMock: vi.fn(),
  warnMock: vi.fn(),
}));

vi.mock('../../src/utils/db', () => ({
  db: {
    meta: {
      get: (...args: unknown[]) => metaGetMock(...args),
      put: (...args: unknown[]) => metaPutMock(...args),
    },
  },
}));

vi.mock('../../src/utils/storage', () => ({
  Local: { get: (...args: unknown[]) => localGetMock(...args) },
  Accounts: { getAll: (...args: unknown[]) => accountsGetAllMock(...args) },
}));

vi.mock('../../src/utils/remote', () => ({
  Remote: {
    request: (...args: unknown[]) => remoteRequestMock(...args),
  },
}));

vi.mock('../../src/utils/auth', () => ({
  getAuthHeader: vi.fn(() => 'Bearer test-token'),
  getAuthHeaderForAccount: vi.fn(() => 'Bearer test-token'),
}));

vi.mock('../../src/config', () => ({
  config: { apiBase: 'https://api.test' },
}));

vi.mock('../../src/utils/logger.ts', () => ({
  warn: (...args: unknown[]) => warnMock(...args),
}));

vi.mock('../../src/utils/network-status', () => ({
  isOnline: (...args: unknown[]) => isOnlineMock(...args),
}));

vi.mock('../../src/utils/platform.js', () => ({
  isTauri: false,
  isTauriDesktop: false,
  swReadyWithTimeout: vi.fn().mockResolvedValue(null),
}));

// In-memory store mirroring the meta-table key/value shape.
const metaStore = new Map<string, { key: string; value: unknown; updatedAt: number }>();

async function drainMicrotasks() {
  // Generous tick count: queue writes are serialized through a promise-chain
  // lock, so a single logical operation now spans several await hops.
  for (let i = 0; i < 25; i += 1) {
    await Promise.resolve();
  }
}

describe('mutation-queue', () => {
  let queueModule: typeof import('../../src/utils/mutation-queue');

  beforeEach(async () => {
    vi.clearAllMocks();
    metaStore.clear();

    localGetMock.mockImplementation((key: string) => (key === 'email' ? 'user@example.com' : null));
    isOnlineMock.mockReturnValue(true);
    accountsGetAllMock.mockReturnValue([{ email: 'user@example.com' }]);

    metaGetMock.mockImplementation(async (key: string) => metaStore.get(key) ?? null);
    metaPutMock.mockImplementation(
      async (record: { key: string; value: unknown; updatedAt: number }) => {
        metaStore.set(record.key, record);
      },
    );
    remoteRequestMock.mockResolvedValue({});

    vi.resetModules();
    queueModule = await import('../../src/utils/mutation-queue');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('queues a mutation under the current account', async () => {
    isOnlineMock.mockReturnValue(false); // keep it pending so we can inspect
    const mutation = await queueModule.queueMutation('toggleRead', {
      messageId: 'm1',
      isUnread: true,
      flags: [],
      folder: 'INBOX',
    });

    expect(mutation.type).toBe('toggleRead');
    expect(mutation.payload.account).toBe('user@example.com');
    expect(mutation.status).toBe('pending');
    expect(mutation.authHeader).toBe('Bearer test-token');
    expect(mutation.apiBase).toBe('https://api.test');

    const record = metaStore.get('mutation_queue_user@example.com');
    expect(record?.value).toHaveLength(1);
    expect(get(queueModule.mutationQueueCount)).toBe(1);
  });

  it('queues for another account without sending it as the active one', async () => {
    const auth = await import('../../src/utils/auth');
    vi.mocked(auth.getAuthHeaderForAccount).mockReturnValueOnce('Basic other-account');

    const mutation = await queueModule.queueMutation(
      'addFlags',
      { messageId: 'm9', flags: ['\\Answered'], add: ['\\Answered'] },
      { account: 'other@example.com' },
    );
    await drainMicrotasks();

    // Filed in the other account's queue, with that account's credentials
    // for the service worker, and nothing sent as the account on screen.
    expect(mutation.payload.account).toBe('other@example.com');
    expect(mutation.authHeader).toBe('Basic other-account');
    expect(metaStore.get('mutation_queue_other@example.com')?.value).toHaveLength(1);
    expect(metaStore.get('mutation_queue_user@example.com')).toBeUndefined();
    expect(remoteRequestMock).not.toHaveBeenCalled();
  });

  it("sends another account's change when the connection returns, as that account", async () => {
    const auth = await import('../../src/utils/auth');
    vi.mocked(auth.getAuthHeaderForAccount).mockImplementation((email) => `Basic ${email}`);
    accountsGetAllMock.mockReturnValue([
      { email: 'user@example.com' },
      { email: 'other@example.com' },
    ]);
    isOnlineMock.mockReturnValue(false);
    await queueModule.queueMutation(
      'move',
      { messageId: 'm9', targetFolder: 'Archive' },
      { account: 'other@example.com' },
    );
    // (the count shown is the account on screen's)
    expect(get(queueModule.mutationQueueCount)).toBe(0);

    isOnlineMock.mockReturnValue(true);
    await queueModule.processMutationQueue();

    expect(remoteRequestMock).toHaveBeenCalledTimes(1);
    expect(remoteRequestMock.mock.calls[0][2]).toMatchObject({
      authHeader: 'Basic other@example.com',
    });
    expect(metaStore.get('mutation_queue_other@example.com')?.value).toEqual([]);
    vi.mocked(auth.getAuthHeaderForAccount).mockImplementation(() => 'Bearer test-token');
  });

  it("sends a change queued while another account's queue was being sent", async () => {
    accountsGetAllMock.mockReturnValue([
      { email: 'user@example.com' },
      { email: 'other@example.com' },
    ]);
    isOnlineMock.mockReturnValue(false);
    const move = (messageId: string, account: string) =>
      queueModule.queueMutation('move', { messageId, targetFolder: 'Archive' }, { account });
    await move('m1', 'other@example.com');
    isOnlineMock.mockReturnValue(true);
    remoteRequestMock.mockImplementationOnce(async () => {
      await move('m2', 'user@example.com');
      return {};
    });
    await queueModule.processMutationQueue();
    expect(remoteRequestMock).toHaveBeenCalledTimes(2);
    expect(metaStore.get('mutation_queue_user@example.com')?.value).toEqual([]);
  });

  it('reverts a change of another account that failed for good elsewhere', async () => {
    accountsGetAllMock.mockReturnValue([
      { email: 'user@example.com' },
      { email: 'other@example.com' },
    ]);
    const key = 'mutation_queue_other@example.com';
    metaStore.set(key, {
      key,
      updatedAt: 1,
      value: [{ id: 'sw-1', type: 'move', payload: {}, status: 'failed', retryCount: 5 }],
    });
    const reverted = vi.fn();
    window.addEventListener('mailbox-mutation-permanently-failed', reverted);
    await queueModule.reconcilePermanentlyFailedMutations();
    window.removeEventListener('mailbox-mutation-permanently-failed', reverted);
    expect(reverted).toHaveBeenCalledTimes(1);
    expect(metaStore.get(key)?.value).toEqual([]);
  });

  it('records which kind of server a queued change is for', async () => {
    isOnlineMock.mockReturnValue(false);
    const mutation = await queueModule.queueMutation('move', {
      messageId: 'm1',
      targetFolder: 'Archive',
    });

    expect(mutation.backend).toBe('forwardemail');
  });

  // The REST API is the wrong server for an account of another kind: sending
  // there would act on a Forward Email mailbox of the same address, or fail
  // five times and undo the user's change.
  it('keeps a change queued, unsent, for an account this build has no backend for', async () => {
    accountsGetAllMock.mockReturnValue([{ email: 'user@example.com', kind: 'imap' }]);

    const mutation = await queueModule.queueMutation('move', {
      messageId: 'INBOX:1:7',
      targetFolder: 'Archive',
    });
    await drainMicrotasks();

    expect(mutation.backend).toBe('imap');
    // Only the REST API can be replayed by the service worker, so only a
    // Forward Email record carries an address and a header.
    expect(mutation).not.toHaveProperty('authHeader');
    expect(mutation).not.toHaveProperty('apiBase');
    expect(remoteRequestMock).not.toHaveBeenCalled();
    const queued = metaStore.get('mutation_queue_user@example.com')?.value as Array<{
      status: string;
      retryCount: number;
    }>;
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ status: 'pending', retryCount: 0 });
  });

  it('keeps a change queued while its account has no credentials', async () => {
    const auth = await import('../../src/utils/auth');
    vi.mocked(auth.getAuthHeaderForAccount).mockReturnValue('');

    await queueModule.queueMutation('move', { messageId: 'm1', targetFolder: 'Archive' });
    await drainMicrotasks();
    vi.mocked(auth.getAuthHeaderForAccount).mockReturnValue('Bearer test-token');

    expect(remoteRequestMock).not.toHaveBeenCalled();
    expect(metaStore.get('mutation_queue_user@example.com')?.value).toHaveLength(1);
  });

  it('drains the queue immediately when online and executes in order', async () => {
    await queueModule.queueMutation('toggleRead', {
      messageId: 'm1',
      isUnread: true,
      flags: [],
      folder: 'INBOX',
    });
    await queueModule.queueMutation('toggleStar', {
      messageId: 'm2',
      isStarred: false,
      flags: [],
      folder: 'INBOX',
    });

    await drainMicrotasks();

    expect(remoteRequestMock).toHaveBeenCalledTimes(2);
    // Both should be completed and removed from the persisted queue.
    const record = metaStore.get('mutation_queue_user@example.com');
    expect(record?.value).toEqual([]);
    expect(get(queueModule.mutationQueueCount)).toBe(0);
  });

  // The payload has the state from before the toggle. A queued "mark as read"
  // (the request failed, or the app was offline) went out as "mark as unread",
  // so the message turned unread again everywhere once the queue ran.
  it('sends a queued "mark as read" as read, with only that change', async () => {
    await queueModule.queueMutation('toggleRead', {
      messageId: 'm1',
      isUnread: true,
      flags: ['\\Flagged'],
      folder: 'INBOX',
    });
    await drainMicrotasks();

    expect(remoteRequestMock).toHaveBeenCalledWith(
      'MessageUpdate',
      { flags: ['\\Flagged', '\\Seen'], flags_add: ['\\Seen'] },
      expect.objectContaining({ method: 'PUT', pathOverride: '/v1/messages/m1' }),
    );
  });

  it('sends a queued "mark as unread" and star toggles with only their change', async () => {
    await queueModule.queueMutation('toggleRead', {
      messageId: 'm1',
      isUnread: false,
      flags: ['\\Seen'],
      folder: 'INBOX',
    });
    await queueModule.queueMutation('toggleStar', {
      messageId: 'm2',
      isStarred: false,
      flags: [],
      folder: 'INBOX',
    });
    await drainMicrotasks();

    expect(remoteRequestMock).toHaveBeenCalledWith(
      'MessageUpdate',
      { flags: [], flags_remove: ['\\Seen'] },
      expect.objectContaining({ pathOverride: '/v1/messages/m1' }),
    );
    expect(remoteRequestMock).toHaveBeenCalledWith(
      'MessageUpdate',
      { flags: ['\\Flagged'], flags_add: ['\\Flagged'] },
      expect.objectContaining({ pathOverride: '/v1/messages/m2' }),
    );
  });

  it('sends a queued label change as the labels added and removed', async () => {
    await queueModule.queueMutation('label', {
      messageId: 'm1',
      labels: ['work'],
      previousLabels: ['urgent'],
    });
    await drainMicrotasks();

    expect(remoteRequestMock).toHaveBeenCalledWith(
      'MessageUpdate',
      { labels: ['work'], labels_add: ['work'], labels_remove: ['urgent'] },
      expect.objectContaining({ method: 'PUT', pathOverride: '/v1/messages/m1' }),
    );
  });

  // On an IMAP server the move gives the message a new id. The star was
  // queued while offline against the old one.
  it('sends a change queued behind a move to the id the move gave the message', async () => {
    const backends = await import('../../src/backends');
    const moveMessage = vi.fn().mockResolvedValue({ 'imap-7-12-SU5CT1g': 'imap-40-3-QXJjaGl2ZQ' });
    const changeFlags = vi.fn().mockResolvedValue(undefined);
    const backend = { isReady: () => true, moveMessage, changeFlags };
    const spy = vi.spyOn(backends, 'getMailBackend').mockReturnValue(backend as never);
    const remapped: unknown[] = [];
    const onRemap = (event: Event) => remapped.push((event as CustomEvent).detail);
    globalThis.addEventListener('mailbox-ids-remapped', onRemap);

    isOnlineMock.mockReturnValue(false);
    await queueModule.queueMutation('move', {
      messageId: 'imap-7-12-SU5CT1g',
      targetFolder: 'Archive',
      sourceFolder: 'INBOX',
    });
    await queueModule.queueMutation('toggleStar', {
      messageId: 'imap-7-12-SU5CT1g',
      isStarred: false,
      flags: [],
      folder: 'Archive',
    });
    isOnlineMock.mockReturnValue(true);
    await queueModule.processMutationQueue();
    await drainMicrotasks();

    expect(moveMessage).toHaveBeenCalledWith('imap-7-12-SU5CT1g', 'Archive');
    expect(changeFlags.mock.calls[0][0]).toBe('imap-40-3-QXJjaGl2ZQ');
    expect(remapped).toEqual([
      {
        account: 'user@example.com',
        remap: { 'imap-7-12-SU5CT1g': 'imap-40-3-QXJjaGl2ZQ' },
      },
    ]);

    globalThis.removeEventListener('mailbox-ids-remapped', onRemap);
    spy.mockRestore();
  });

  it('retries transient failures with exponential backoff', async () => {
    vi.useFakeTimers();
    remoteRequestMock.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({});

    await queueModule.queueMutation('toggleRead', {
      messageId: 'm1',
      isUnread: true,
      flags: [],
      folder: 'INBOX',
    });
    await drainMicrotasks();

    // First attempt fails — mutation goes back to pending with a nextRetryAt.
    const afterFailure = metaStore.get('mutation_queue_user@example.com')?.value as Array<{
      status: string;
      retryCount: number;
      nextRetryAt: number;
    }>;
    expect(afterFailure).toHaveLength(1);
    expect(afterFailure[0].status).toBe('pending');
    expect(afterFailure[0].retryCount).toBe(1);
    expect(afterFailure[0].nextRetryAt).toBeGreaterThan(Date.now());

    // Advance past the backoff window and retry.
    vi.advanceTimersByTime(60_000);
    await queueModule.processMutationQueue();
    await drainMicrotasks();

    expect(remoteRequestMock).toHaveBeenCalledTimes(2);
    const finalState = metaStore.get('mutation_queue_user@example.com')?.value;
    expect(finalState).toEqual([]);
  });

  it('gives up after MAX_RETRIES and emits mutation-queue-failed + a per-mutation revert event', async () => {
    remoteRequestMock.mockRejectedValue(new Error('boom'));
    const countListener = vi.fn();
    const revertListener = vi.fn();
    window.addEventListener(
      'mutation-queue-failed',
      countListener as unknown as (ev: Event) => void,
    );
    window.addEventListener(
      'mailbox-mutation-permanently-failed',
      revertListener as unknown as (ev: Event) => void,
    );

    await queueModule.queueMutation('delete', {
      messageId: 'm1',
      internalId: 'm1',
      subject: 'Test subject',
      folder: 'INBOX',
    });

    // Re-invoke processing five times to exhaust retries (backoff check
    // bypassed by manipulating nextRetryAt directly).
    for (let i = 0; i < 6; i += 1) {
      const record = metaStore.get('mutation_queue_user@example.com');
      if (record) {
        (record.value as Array<{ nextRetryAt?: number }>).forEach((m) => {
          delete m.nextRetryAt;
        });
      }
      await queueModule.processMutationQueue();
      await drainMicrotasks();
    }

    expect(countListener).toHaveBeenCalledTimes(1);
    expect((countListener.mock.calls[0][0] as CustomEvent).detail).toEqual({ count: 1 });

    // The revert event carries the full mutation record — a listener needs
    // type + payload (including the revert-relevant fields) to undo it.
    expect(revertListener).toHaveBeenCalledTimes(1);
    const reverted = (revertListener.mock.calls[0][0] as CustomEvent).detail;
    expect(reverted.type).toBe('delete');
    expect(reverted.payload).toMatchObject({ internalId: 'm1', subject: 'Test subject' });

    // Exhausted mutation is pruned from the persisted queue once reverted.
    const record = metaStore.get('mutation_queue_user@example.com');
    expect(record?.value).toEqual([]);

    window.removeEventListener(
      'mutation-queue-failed',
      countListener as unknown as (ev: Event) => void,
    );
    window.removeEventListener(
      'mailbox-mutation-permanently-failed',
      revertListener as unknown as (ev: Event) => void,
    );
  });

  // \Answered on the message a reply answered (answered-flag.ts)
  it('sends a queued flag addition, with only the addition when the flags are unknown', async () => {
    await queueModule.queueMutation('addFlags', {
      messageId: 'm1',
      flags: ['\\Seen', '\\Answered'],
      add: ['\\Answered'],
    });
    await queueModule.queueMutation('addFlags', {
      messageId: 'm2',
      flags: null,
      add: ['\\Answered'],
    });
    await drainMicrotasks();

    expect(remoteRequestMock).toHaveBeenCalledWith(
      'MessageUpdate',
      { flags: ['\\Seen', '\\Answered'], flags_add: ['\\Answered'] },
      expect.objectContaining({ method: 'PUT', pathOverride: '/v1/messages/m1' }),
    );
    expect(remoteRequestMock).toHaveBeenCalledWith(
      'MessageUpdate',
      { flags_add: ['\\Answered'] },
      expect.objectContaining({ method: 'PUT', pathOverride: '/v1/messages/m2' }),
    );
  });

  it('names the folder each queued move goes to, the last one when moved twice', async () => {
    remoteRequestMock.mockRejectedValue(new Error('boom'));
    await queueModule.queueMutation('move', { messageId: 'm1', targetFolder: 'Trash' });
    await queueModule.queueMutation('move', { messageId: 'm1', targetFolder: 'INBOX' });
    await queueModule.queueMutation('delete', { messageId: 'm2', permanent: true });
    expect(await queueModule.getQueuedMoves('user@example.com')).toEqual(
      new Map([['m1', 'INBOX']]),
    );
  });

  it('gives up on a flag a reply set without asking the user to try again', async () => {
    remoteRequestMock.mockRejectedValue(new Error('boom'));
    const countListener = vi.fn();
    window.addEventListener(
      'mutation-queue-failed',
      countListener as unknown as (ev: Event) => void,
    );

    await queueModule.queueMutation('addFlags', {
      messageId: 'm1',
      flags: ['\\Answered'],
      add: ['\\Answered'],
    });
    // While it waits, sync still sees the message move or go away.
    expect(await queueModule.getQueuedMessageIds('user@example.com')).toEqual(new Set());

    for (let i = 0; i < 6; i += 1) {
      const record = metaStore.get('mutation_queue_user@example.com');
      if (record) {
        (record.value as Array<{ nextRetryAt?: number }>).forEach((m) => {
          delete m.nextRetryAt;
        });
      }
      await queueModule.processMutationQueue();
      await drainMicrotasks();
    }

    expect(remoteRequestMock).toHaveBeenCalledTimes(5);
    expect(countListener).not.toHaveBeenCalled();
    expect(metaStore.get('mutation_queue_user@example.com')?.value).toEqual([]);
    window.removeEventListener(
      'mutation-queue-failed',
      countListener as unknown as (ev: Event) => void,
    );
  });

  it('reconcilePermanentlyFailedMutations reverts entries left behind by another processor (e.g. the SW)', async () => {
    // Simulate the SW marking a mutation 'failed' with retries exhausted
    // while this tab's processMutationQueue never ran it itself.
    const key = 'mutation_queue_user@example.com';
    metaStore.set(key, {
      key,
      updatedAt: Date.now(),
      value: [
        {
          id: 'sw-mut-1',
          type: 'move',
          payload: { messageId: 'm9', internalId: 'm9', targetFolder: 'Archive' },
          status: 'failed',
          retryCount: 5,
          createdAt: Date.now(),
        },
      ],
    });

    const revertListener = vi.fn();
    window.addEventListener(
      'mailbox-mutation-permanently-failed',
      revertListener as unknown as (ev: Event) => void,
    );

    await queueModule.reconcilePermanentlyFailedMutations();

    expect(revertListener).toHaveBeenCalledTimes(1);
    const reverted = (revertListener.mock.calls[0][0] as CustomEvent).detail;
    expect(reverted.id).toBe('sw-mut-1');
    expect(metaStore.get(key)?.value).toEqual([]);

    window.removeEventListener(
      'mailbox-mutation-permanently-failed',
      revertListener as unknown as (ev: Event) => void,
    );
  });

  it('reconcilePermanentlyFailedMutations is a no-op when nothing is exhausted', async () => {
    isOnlineMock.mockReturnValue(false);
    await queueModule.queueMutation('toggleRead', {
      messageId: 'm1',
      isUnread: true,
      flags: [],
      folder: 'INBOX',
    });

    const revertListener = vi.fn();
    window.addEventListener(
      'mailbox-mutation-permanently-failed',
      revertListener as unknown as (ev: Event) => void,
    );

    await queueModule.reconcilePermanentlyFailedMutations();

    expect(revertListener).not.toHaveBeenCalled();
    const record = metaStore.get('mutation_queue_user@example.com');
    expect(record?.value).toHaveLength(1); // untouched, still pending

    window.removeEventListener(
      'mailbox-mutation-permanently-failed',
      revertListener as unknown as (ev: Event) => void,
    );
  });

  it('skips execution when offline and leaves queue intact', async () => {
    isOnlineMock.mockReturnValue(false);

    await queueModule.queueMutation('toggleRead', {
      messageId: 'm1',
      isUnread: true,
      flags: [],
      folder: 'INBOX',
    });
    await queueModule.processMutationQueue();

    expect(remoteRequestMock).not.toHaveBeenCalled();
    const record = metaStore.get('mutation_queue_user@example.com');
    expect(record?.value).toHaveLength(1);
  });

  it('preserves per-account isolation', async () => {
    isOnlineMock.mockReturnValue(false);

    localGetMock.mockImplementation((key: string) =>
      key === 'email' ? 'alice@example.com' : null,
    );
    await queueModule.queueMutation('toggleRead', {
      messageId: 'm1',
      isUnread: true,
      flags: [],
      folder: 'INBOX',
    });

    localGetMock.mockImplementation((key: string) => (key === 'email' ? 'bob@example.com' : null));
    await queueModule.queueMutation('toggleStar', {
      messageId: 'm2',
      isStarred: false,
      flags: [],
      folder: 'INBOX',
    });

    expect(metaStore.get('mutation_queue_alice@example.com')?.value).toHaveLength(1);
    expect(metaStore.get('mutation_queue_bob@example.com')?.value).toHaveLength(1);
  });

  it('constructs the correct API path per mutation type', async () => {
    const cases: Array<{
      type: Parameters<typeof queueModule.queueMutation>[0];
      payload: Record<string, unknown>;
      expectedMethod: string;
      expectedPathFragment: string;
      expectedBody?: Record<string, unknown>;
    }> = [
      {
        type: 'toggleRead',
        payload: { messageId: 'm1', isUnread: true, flags: [], folder: 'INBOX' },
        expectedMethod: 'PUT',
        expectedPathFragment: '/v1/messages/m1',
      },
      {
        type: 'move',
        payload: { messageId: 'm2', targetFolder: 'Archive' },
        expectedMethod: 'PUT',
        expectedPathFragment: '/v1/messages/m2',
        expectedBody: { folder: 'Archive' },
      },
      {
        type: 'delete',
        payload: { messageId: 'm3', permanent: true },
        expectedMethod: 'DELETE',
        expectedPathFragment: '/v1/messages/m3?permanent=1',
      },
      {
        type: 'label',
        payload: { messageId: 'm4', labels: ['work', 'urgent'] },
        expectedMethod: 'PUT',
        expectedPathFragment: '/v1/messages/m4',
        expectedBody: { labels: ['work', 'urgent'] },
      },
    ];

    for (const c of cases) {
      remoteRequestMock.mockClear();
      await queueModule.queueMutation(c.type, c.payload);
      await drainMicrotasks();

      expect(remoteRequestMock).toHaveBeenCalledTimes(1);
      const [, body, opts] = remoteRequestMock.mock.calls[0];
      expect(opts.method).toBe(c.expectedMethod);
      expect(opts.pathOverride).toContain(c.expectedPathFragment);
      if (c.expectedBody) {
        expect(body).toMatchObject(c.expectedBody);
      }
    }
  });

  it('clearCompletedMutations prunes completed entries but keeps pending ones', async () => {
    isOnlineMock.mockReturnValue(false);
    await queueModule.queueMutation('toggleRead', {
      messageId: 'm1',
      isUnread: true,
      flags: [],
      folder: 'INBOX',
    });

    // Hand-roll a completed entry alongside the pending one.
    const key = 'mutation_queue_user@example.com';
    const existing = metaStore.get(key)!;
    (existing.value as Array<Record<string, unknown>>).push({
      id: 'done-1',
      type: 'toggleRead',
      payload: {},
      status: 'completed',
      retryCount: 0,
      createdAt: Date.now(),
    });

    await queueModule.clearCompletedMutations();
    const after = metaStore.get(key)?.value as Array<{ status: string }>;
    expect(after).toHaveLength(1);
    expect(after[0].status).toBe('pending');
  });

  it('keeps a mutation enqueued while the processor is mid-flight (no lost update)', async () => {
    // First mutation's API call blocks until we release it, keeping the
    // processor's in-memory snapshot stale while a second mutation lands.
    let releaseFirst!: () => void;
    const firstCallGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    remoteRequestMock.mockImplementationOnce(async () => {
      await firstCallGate;
      return {};
    });

    await queueModule.queueMutation('toggleRead', {
      messageId: 'm1',
      isUnread: true,
      flags: [],
      folder: 'INBOX',
    });
    await drainMicrotasks(); // processor is now awaiting the gated API call

    // Enqueue a second mutation while the processor holds its stale snapshot.
    // (Its own processMutationQueue trigger is a no-op: `processing` is set.)
    await queueModule.queueMutation('toggleStar', {
      messageId: 'm2',
      isStarred: false,
      flags: [],
      folder: 'INBOX',
    });

    releaseFirst();
    await drainMicrotasks();

    // m2 must survive the processor's final write (previously the stale
    // snapshot write-back dropped it silently) and get executed by the
    // processor's tail re-run instead of waiting for the 30s sweep.
    expect(remoteRequestMock).toHaveBeenCalledTimes(2);
    const record = metaStore.get('mutation_queue_user@example.com');
    expect(record?.value).toEqual([]);
  });

  it('getMutationQueueCount reflects non-completed mutations', async () => {
    isOnlineMock.mockReturnValue(false);
    await queueModule.queueMutation('toggleRead', {
      messageId: 'm1',
      isUnread: true,
      flags: [],
      folder: 'INBOX',
    });

    const count = await queueModule.getMutationQueueCount();
    expect(count).toBe(1);
    expect(get(queueModule.mutationQueueCount)).toBe(1);
  });
});
