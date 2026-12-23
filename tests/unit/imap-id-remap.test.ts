/**
 * On an IMAP server a moved message gets a new id: the id names the folder
 * and the message's number in it. The cached row was already moved under its
 * old id, so it is renamed, or the next sync lists the message a second time.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';

const h = vi.hoisted(() => ({
  remoteRequest: vi.fn().mockResolvedValue({}),
  sendSyncRequest: vi.fn(),
  backendReady: true,
  messages: new Map<string, Record<string, unknown>>(),
  bodies: new Map<string, Record<string, unknown>>(),
  indexed: vi.fn().mockResolvedValue(undefined),
  unindexed: vi.fn().mockResolvedValue(undefined),
  moveMessage: vi.fn(),
  deleteMessage: vi.fn(),
}));

vi.mock('../../src/backends', () => {
  const backend = {
    kind: 'imap',
    isReady: () => h.backendReady,
    moveMessage: (...a: unknown[]) => h.moveMessage(...a),
    deleteMessage: (...a: unknown[]) => h.deleteMessage(...a),
  };
  return { getMailBackend: () => backend, requireMailBackend: () => backend };
});
vi.mock('../../src/backends/imap-watch', () => ({ ensureInboxWatch: vi.fn(async () => {}) }));

vi.mock('../../src/utils/demo-mode', () => ({
  isDemoMode: () => false,
  interceptDemoRequest: () => ({ handled: false }),
}));
vi.mock('../../src/utils/network-status', () => ({ isOnline: () => true }));
vi.mock('../../src/utils/remote', () => ({
  Remote: { request: (...a: unknown[]) => h.remoteRequest(...a) },
}));
vi.mock('../../src/utils/mutation-queue', () => ({
  mutationQueueCount: { subscribe: () => () => {} },
  queueMutation: vi.fn().mockResolvedValue(undefined),
  getQueuedMessageIds: vi.fn().mockResolvedValue(new Set()),
}));
vi.mock('../../src/utils/db', () => {
  const table = (rows: Map<string, Record<string, unknown>>) => ({
    get: vi.fn(async ([, id]: [string, string]) => rows.get(id) ?? null),
    put: vi.fn(async (row: Record<string, unknown>) => {
      rows.set(String(row.id), row);
    }),
    bulkGet: vi.fn(async (keys: Array<[string, string]>) => keys.map(([, id]) => rows.get(id))),
    bulkPut: vi.fn(async (list: Array<Record<string, unknown>>) => {
      // The real table hands rows to a worker, which refuses what it cannot copy.
      for (const row of structuredClone(list)) rows.set(String(row.id), row);
    }),
    bulkDelete: vi.fn(async (keys: Array<[string, string]>) => {
      for (const [, id] of keys) rows.delete(id);
    }),
    where: () => ({
      equals: ([, id]: [string, string]) => ({
        delete: vi.fn(async () => {
          rows.delete(id);
        }),
        toArray: async () => [],
        modify: vi.fn(),
      }),
    }),
  });
  return {
    db: {
      folders: table(new Map()),
      messages: table(h.messages),
      messageBodies: table(h.bodies),
      transaction: vi.fn().mockResolvedValue(undefined),
    },
  };
});
vi.mock('../../src/stores/mailboxActions', () => ({ selectedConversation: writable(null) }));
vi.mock('../../src/utils/auth', () => ({
  // An account on a custom IMAP server has no Forward Email header.
  getAuthHeader: vi.fn(() => ''),
  getAuthHeaderForAccount: vi.fn(() => ''),
}));
vi.mock('../../src/utils/storage', () => ({
  Local: { get: vi.fn(() => 'me@example.org'), set: vi.fn(), remove: vi.fn() },
  Session: { get: vi.fn(), set: vi.fn(), remove: vi.fn() },
  Accounts: { getAll: () => [], getActive: () => null, setActive: vi.fn() },
}));
vi.mock('../../src/utils/sync-worker-client.js', () => ({
  sendSyncRequest: (...a: unknown[]) => h.sendSyncRequest(...a),
  onSyncTaskComplete: vi.fn(),
}));
vi.mock('../../src/utils/cache-manager', () => ({
  cacheManager: { get: vi.fn(), set: vi.fn(), checkQuotaAndEvict: vi.fn().mockResolvedValue(0) },
}));
vi.mock('../../src/utils/sync-settings', () => ({ getSyncSettings: vi.fn(() => ({})) }));
vi.mock('../../src/utils/perf-logger.ts', () => ({
  createPerfTracer: () => ({ stage: vi.fn(), end: vi.fn() }),
}));
vi.mock('../../src/utils/logger.ts', () => ({ warn: vi.fn(), log: vi.fn(), error: vi.fn() }));
vi.mock('../../src/stores/searchStore', () => ({
  searchStore: {
    actions: {
      indexMessages: (...a: unknown[]) => h.indexed(...a),
      removeFromIndex: (...a: unknown[]) => h.unindexed(...a),
      setIncludeBody: vi.fn(),
    },
  },
}));
vi.mock('../../src/stores/settingsStore', () => ({
  getEffectiveSettingValue: vi.fn(() => undefined),
  effectiveLayoutMode: writable('list'),
}));
vi.mock('../../src/stores/settingsRegistry', () => ({
  normalizeLayoutMode: (m: string) => m ?? 'list',
}));

import { __resetPendingDeletesForTests, mailboxStore } from '../../src/stores/mailboxStore';
import { imapMessageId } from '../../src/backends/imap-mapping';

const ME = 'me@example.org';
const inInbox = imapMessageId({ uidValidity: 7, uid: 12, folder: 'INBOX' });
const inArchive = imapMessageId({ uidValidity: 40, uid: 3, folder: 'Archive' });

// The row as the optimistic move left it: already in Archive, under the id
// it had in the inbox.
const movedRow = () => ({
  id: inInbox,
  account: ME,
  folder: 'Archive',
  uid: null,
  subject: 'Lease',
  from: 'Zoe <zoe@example.net>',
  flags: ['\\Seen'],
});

beforeEach(() => {
  h.messages.clear();
  h.bodies.clear();
  h.indexed.mockClear();
  h.unindexed.mockClear();
  h.moveMessage.mockReset();
  h.deleteMessage.mockReset();
  mailboxStore.state.messages.setImmediate([]);
  mailboxStore.state.selectedMessage.set(null);
  // (the tests reuse ids, which a server never does after a move)
  __resetPendingDeletesForTests();
});

describe('applyIdRemap', () => {
  it('renames the cached row, its body and its search entry', async () => {
    h.messages.set(inInbox, movedRow());
    h.bodies.set(inInbox, { id: inInbox, account: ME, folder: 'Archive', body: '<p>Signed.</p>' });

    await mailboxStore.actions.applyIdRemap(ME, { [inInbox]: inArchive });

    expect([...h.messages.keys()]).toEqual([inArchive]);
    expect(h.messages.get(inArchive)).toMatchObject({
      id: inArchive,
      uid: 3,
      folder: 'Archive',
      subject: 'Lease',
    });
    expect([...h.bodies.keys()]).toEqual([inArchive]);
    expect(h.bodies.get(inArchive)).toMatchObject({ id: inArchive, body: '<p>Signed.</p>' });
    expect(h.unindexed).toHaveBeenCalledWith([inInbox]);
    expect(h.indexed.mock.calls[0][0][0]).toMatchObject({ id: inArchive });
  });

  it('renames the row on screen and the open message', async () => {
    const other = {
      id: imapMessageId({ uidValidity: 40, uid: 2, folder: 'Archive' }),
      subject: 'Older',
    };
    mailboxStore.state.messages.setImmediate([movedRow(), other] as never);
    mailboxStore.state.selectedMessage.set(movedRow() as never);

    await mailboxStore.actions.applyIdRemap(ME, { [inInbox]: inArchive });

    const list = get(mailboxStore.state.messages) as Array<{ id: string; uid?: number }>;
    expect(list.map((m) => m.id)).toEqual([inArchive, other.id]);
    expect(list[0].uid).toBe(3);
    expect((get(mailboxStore.state.selectedMessage) as { id: string }).id).toBe(inArchive);
  });

  it('drops the old row when a sync already listed the message under its new id', async () => {
    const synced = {
      id: inArchive,
      account: ME,
      folder: 'Archive',
      uid: 3,
      subject: 'Lease',
      flags: [],
    };
    h.messages.set(inInbox, movedRow());
    h.messages.set(inArchive, synced);
    mailboxStore.state.messages.setImmediate([synced, movedRow()] as never);

    await mailboxStore.actions.applyIdRemap(ME, { [inInbox]: inArchive });

    expect([...h.messages.keys()]).toEqual([inArchive]);
    // The synced copy's flags are the newer ones.
    expect(h.messages.get(inArchive)?.flags).toEqual([]);
    // A list that gets shorter is applied on the next frame (deferred-store.ts).
    await vi.waitFor(() => expect((get(mailboxStore.state.messages) as unknown[]).length).toBe(1));
  });

  it('leaves the list of another account alone', async () => {
    mailboxStore.state.messages.setImmediate([movedRow()] as never);

    await mailboxStore.actions.applyIdRemap('someone@else.example', { [inInbox]: inArchive });

    expect((get(mailboxStore.state.messages) as Array<{ id: string }>)[0].id).toBe(inInbox);
  });

  it('does nothing for a server whose ids do not change', async () => {
    h.messages.set('66f1a0c2', { id: '66f1a0c2', account: ME, folder: 'Archive' });

    await mailboxStore.actions.applyIdRemap(ME, {});
    await mailboxStore.actions.applyIdRemap(ME, undefined);

    expect([...h.messages.keys()]).toEqual(['66f1a0c2']);
    expect(h.indexed).not.toHaveBeenCalled();
  });
});

// Dragging messages to a folder goes through the bulk move, which updates the
// cache after the server has answered.
describe('a bulk move on a server where the id changes', () => {
  it('leaves one cached copy when a row still carrying the old id is moved on', async () => {
    // Archived, and deleted at once from the Archive list shown before the
    // server's answer renamed its row: the row on screen has the inbox id.
    const inTrash = imapMessageId({ uidValidity: 41, uid: 9, folder: 'Trash' });
    const cached = { id: inInbox, account: ME, folder: 'INBOX', uid: 12, subject: 'Lease' };
    h.messages.set(inInbox, cached);
    h.moveMessage.mockImplementation(async (id: string, target: string) =>
      target === 'Archive' ? { [id]: inArchive } : { [id]: inTrash },
    );
    await mailboxStore.actions.bulkMoveMessages([{ ...cached }], 'Archive');
    mailboxStore.state.messages.setImmediate([{ ...cached, folder: 'Archive' }] as never);
    await mailboxStore.actions.bulkMoveMessages([{ ...cached, folder: 'Archive' }], 'Trash');

    expect(h.moveMessage).toHaveBeenLastCalledWith(inArchive, 'Trash');
    // One row, in the Trash, under the id the server gave it there; none left
    // under the inbox id to show a second time.
    expect([...h.messages.keys()]).toEqual([inTrash]);
    expect(h.messages.get(inTrash)).toMatchObject({ folder: 'Trash', subject: 'Lease' });
    // (the list on screen shrinks on the next frame)
    await vi.waitFor(() => expect(get(mailboxStore.state.messages)).toEqual([]));
  });

  it('moves a row still carrying the old id where the message is now', async () => {
    // Archived, then moved on from a copy of the row loaded before the server
    // answered (a list on screen, a conversation): that copy names the inbox.
    const cached = { id: inInbox, account: ME, folder: 'INBOX', uid: 12, subject: 'Lease' };
    h.messages.set(inInbox, cached);
    h.moveMessage.mockImplementation(async (id: string, target: string) =>
      target === 'Archive' ? { [id]: inArchive } : {},
    );
    await mailboxStore.actions.bulkMoveMessages([{ ...cached }], 'Archive');
    await mailboxStore.actions.bulkMoveMessages([{ ...cached, folder: 'Archive' }], 'Trash');
    expect(h.moveMessage).toHaveBeenLastCalledWith(inArchive, 'Trash');
  });

  it('leaves one row, in the new folder, under the new id', async () => {
    const cached = {
      id: inInbox,
      account: ME,
      folder: 'INBOX',
      uid: 12,
      subject: 'Lease',
      labels: ['work'],
    };
    h.messages.set(inInbox, cached);
    h.moveMessage.mockResolvedValue({ [inInbox]: inArchive });
    mailboxStore.state.messages.setImmediate([{ ...cached }] as never);

    const result = await mailboxStore.actions.bulkMoveMessages([{ ...cached }], 'Archive');

    expect(result).toEqual({ success: 1, failed: 0 });
    expect(h.moveMessage).toHaveBeenCalledWith(inInbox, 'Archive');
    // Not a second row left behind in the inbox under the old id.
    expect([...h.messages.keys()]).toEqual([inArchive]);
    expect(h.messages.get(inArchive)).toMatchObject({
      folder: 'Archive',
      uid: 3,
      labels: ['work'],
    });
  });

  it('can store a row that was never cached, taken from the list on screen', async () => {
    // The list hands over reactive objects; a Proxy stands in for one here.
    const onScreen = new Proxy(
      { id: inInbox, folder: 'INBOX', subject: 'Lease', labels: new Proxy(['work'], {}) },
      {},
    );
    h.moveMessage.mockResolvedValue({ [inInbox]: inArchive });

    const result = await mailboxStore.actions.bulkMoveMessages([onScreen], 'Archive');

    expect(result).toEqual({ success: 1, failed: 0 });
    expect([...h.messages.keys()]).toEqual([inArchive]);
  });
});

// Archived, then deleted from the Archive list before the server has answered
// the archive: the message has no new id yet, and the old one names nothing
// in the inbox any more. An IMAP server says OK to moving a message that is
// not there, so the delete looked done and the message stayed in the Archive.
describe('a change made while the server is still moving the message', () => {
  const inTrash = imapMessageId({ uidValidity: 41, uid: 9, folder: 'Trash' });
  const cached = { id: inInbox, account: ME, folder: 'INBOX', uid: 12, subject: 'Lease' };
  const shownInArchive = { ...cached, folder: 'Archive', uid: null };
  let answerArchive: () => void;
  // Where the message is on the server, which ignores an id that is not it.
  let onServer: string | null;

  beforeEach(() => {
    onServer = inInbox;
    h.messages.set(inInbox, { ...cached });
    mailboxStore.state.messages.setImmediate([{ ...cached }] as never);
    const archiveAnswered = new Promise<void>((resolve) => (answerArchive = resolve));
    h.moveMessage.mockImplementation(async (id: string, target: string) => {
      if (id !== onServer) return {};
      onServer = target === 'Archive' ? inArchive : inTrash;
      const next = onServer;
      if (target === 'Archive') await archiveAnswered;
      return { [id]: next };
    });
    h.deleteMessage.mockImplementation(async (id: string) => {
      if (id === onServer) onServer = null;
      return {};
    });
  });

  const move = {
    'the reader or a selection': (msg: object, to: string) =>
      mailboxStore.actions.bulkMoveMessages([msg], to),
    'a single message': (msg: object, to: string) => mailboxStore.actions.moveMessage(msg, to),
  };
  for (const [first, archive] of Object.entries(move)) {
    for (const [second, bin] of Object.entries(move)) {
      it(`reaches the message where it went (${first}, then ${second})`, async () => {
        const archiving = archive({ ...cached }, 'Archive');
        mailboxStore.state.messages.setImmediate([{ ...shownInArchive }] as never);
        const binning = bin({ ...shownInArchive }, 'Trash');
        // Off the list at once, without waiting for the server
        await vi.waitFor(() => expect(get(mailboxStore.state.messages)).toEqual([]));
        answerArchive();
        await Promise.all([archiving, binning]);

        expect(onServer).toBe(inTrash);
        expect([...h.messages.keys()]).toEqual([inTrash]);
        expect(h.messages.get(inTrash)).toMatchObject({ folder: 'Trash', subject: 'Lease' });
      });
    }
  }

  const erase = {
    'a selection': (msg: object) =>
      mailboxStore.actions.bulkDeleteMessages([msg], { permanent: true }),
    'a single message': (msg: object) =>
      mailboxStore.actions.deleteMessage(msg, { permanent: true }),
  };
  for (const [name, forGood] of Object.entries(erase)) {
    it(`deletes it for good where it went (${name})`, async () => {
      const archiving = mailboxStore.actions.bulkMoveMessages([{ ...cached }], 'Archive');
      const erasing = forGood({ ...shownInArchive });
      answerArchive();
      await Promise.all([archiving, erasing]);

      expect(onServer).toBeNull();
      expect([...h.messages.keys()]).toEqual([]);
    });
  }

  it('keeps three changes in the order they were made', async () => {
    const archiving = mailboxStore.actions.bulkMoveMessages([{ ...cached }], 'Archive');
    const binning = mailboxStore.actions.bulkMoveMessages([{ ...shownInArchive }], 'Trash');
    const erasing = mailboxStore.actions.bulkDeleteMessages(
      [{ ...cached, folder: 'Trash', uid: null }],
      { permanent: true },
    );
    answerArchive();
    await Promise.all([archiving, binning, erasing]);

    expect(onServer).toBeNull();
    expect([...h.messages.keys()]).toEqual([]);
  });

  it('does not hold up a change to another message', async () => {
    const other = { ...cached, id: imapMessageId({ uidValidity: 7, uid: 13, folder: 'INBOX' }) };
    const archiving = mailboxStore.actions.bulkMoveMessages([{ ...cached }], 'Archive');
    await mailboxStore.actions.bulkMoveMessages([other], 'Trash');
    expect(h.moveMessage).toHaveBeenLastCalledWith(other.id, 'Trash');
    answerArchive();
    await archiving;
  });
});

// Undo has to name the message by the id it has now. On a server where a
// move changes the id, the one it had before means nothing in the new folder.
describe('undoing a move on a server where the id changes', () => {
  const backInInbox = imapMessageId({ uidValidity: 7, uid: 13, folder: 'INBOX' });
  const toasts = {
    shown: [] as Array<{ message: string; type: string; action?: { callback: () => void } }>,
    show(message: string, type: string, options?: { action?: { callback: () => void } }) {
      this.shown.push({ message, type, action: options?.action });
      return this.shown.length;
    },
    dismiss: vi.fn(),
  };
  const cached = { id: inInbox, account: ME, folder: 'INBOX', uid: 12, subject: 'Lease' };

  beforeEach(() => {
    toasts.shown = [];
    mailboxStore.actions.setToasts(toasts as never);
    h.messages.set(inInbox, { ...cached });
    mailboxStore.state.messages.setImmediate([{ ...cached }] as never);
    h.moveMessage.mockImplementation(async (id: string, target: string) =>
      target === 'Archive' ? { [id]: inArchive } : { [id]: backInInbox },
    );
  });
  afterEach(() => mailboxStore.actions.setToasts(null as never));

  it('offers Undo, and moves the message back under its new id', async () => {
    await mailboxStore.actions.bulkMoveMessages([{ ...cached }], 'Archive');
    const offer = toasts.shown.find((t) => t.action);
    expect(offer?.message).toBe('Moved to Archive');

    offer!.action!.callback();
    await vi.waitFor(() => expect(h.moveMessage).toHaveBeenCalledTimes(2));
    expect(h.moveMessage).toHaveBeenLastCalledWith(inArchive, 'INBOX');
    await vi.waitFor(() => expect([...h.messages.keys()]).toEqual([backInInbox]));
    expect(h.messages.get(backInInbox)).toMatchObject({ folder: 'INBOX', subject: 'Lease' });
    // Putting it back is not itself something to undo.
    expect(toasts.shown.filter((t) => t.action)).toHaveLength(1);
  });

  it('offers nothing for a move the server has not made yet', async () => {
    h.moveMessage.mockRejectedValue(new Error('connection lost'));
    await mailboxStore.actions.bulkMoveMessages([{ ...cached }], 'Archive');
    expect(toasts.shown.filter((t) => t.action)).toEqual([]);
  });

  it('offers nothing when the server could not say where the message went', async () => {
    // No Message-ID, so the engine cannot find it in its new folder. The old
    // id names a message already gone from the Inbox, and moving that back
    // would do nothing at all while saying it had.
    h.moveMessage.mockResolvedValue({});
    await mailboxStore.actions.bulkMoveMessages([{ ...cached }], 'Archive');
    expect(toasts.shown.filter((t) => t.action)).toEqual([]);

    await mailboxStore.actions.moveMessage({ ...cached }, 'Archive');
    expect(toasts.shown.filter((t) => t.action)).toEqual([]);
  });

  it('leaves the message where it is when the server refuses to move it back', async () => {
    const { queueMutation } = await import('../../src/utils/mutation-queue');
    await mailboxStore.actions.bulkMoveMessages([{ ...cached }], 'Archive');
    const offer = toasts.shown.find((t) => t.action);
    // Gone from Archive in the meantime (deleted from another client)
    h.moveMessage.mockRejectedValue(new Error('NO [NONEXISTENT] No such message'));
    vi.mocked(queueMutation).mockClear();

    offer!.action!.callback();
    await vi.waitFor(() => expect(toasts.shown.at(-1)?.message).toBe('Could not undo the move'));
    expect(queueMutation).not.toHaveBeenCalled();
    expect([...h.messages.keys()]).toEqual([inArchive]);
    expect(h.messages.get(inArchive)).toMatchObject({ folder: 'Archive' });
  });
});

// All inboxes: a message of another account than the one on screen
describe('a message of an account that is not on screen', () => {
  const OTHER = 'someone@else.example';

  it("stays out of the search index, which is the on-screen account's", async () => {
    h.messages.set(inInbox, { ...movedRow(), account: OTHER });
    await mailboxStore.actions.applyIdRemap(OTHER, { [inInbox]: inArchive });
    expect([...h.messages.keys()]).toEqual([inArchive]);

    h.messages.set(inInbox, { ...movedRow(), account: OTHER });
    const payload = { account: OTHER, internalId: inInbox, messageId: inInbox };
    await mailboxStore.actions.revertFailedMutation({
      type: 'move',
      payload: { ...payload, sourceFolder: 'INBOX', targetFolder: 'Archive' },
    });
    await mailboxStore.actions.revertFailedMutation({
      type: 'delete',
      payload: { ...payload, snapshot: { ...movedRow(), account: OTHER } },
    });
    expect(h.indexed).not.toHaveBeenCalled();
    expect(h.unindexed).not.toHaveBeenCalled();
  });

  it('is moved by its own id, not by the one another account gave a message with that id', async () => {
    const row = { id: inInbox, folder: 'INBOX', uid: 12, subject: 'Lease' };
    h.moveMessage.mockResolvedValueOnce({ [inInbox]: inArchive }).mockResolvedValue({});
    await mailboxStore.actions.moveMessage({ ...row, account: ME }, 'Archive');
    await mailboxStore.actions.moveMessage({ ...row, account: OTHER }, 'Archive');
    expect(h.moveMessage).toHaveBeenLastCalledWith(inInbox, 'Archive');
    await mailboxStore.actions.bulkMoveMessages([{ ...row, account: OTHER }], 'Work');
    expect(h.moveMessage).toHaveBeenLastCalledWith(inInbox, 'Work');
  });
});
