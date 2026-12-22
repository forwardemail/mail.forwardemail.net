import { describe, it, expect, vi } from 'vitest';
import {
  activateOnKeys,
  storeToStore,
  storeToWritableStore,
  chooseStore,
  chooseWritableStore,
  dedupeMessages,
  resolveDeleteTargets,
  readerDeleteTargets,
  readerActionTarget,
  nextCandidate,
  openConversation,
  getVisibleFolders,
} from '../../../../src/svelte/mailbox/utils/mailbox-helpers';
import { get } from 'svelte/store';

describe('mailbox-helpers', () => {
  describe('activateOnKeys', () => {
    it('executes action on Enter key', () => {
      const action = vi.fn();
      const event = {
        key: 'Enter',
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };

      activateOnKeys(event, action);

      expect(action).toHaveBeenCalledOnce();
      expect(event.preventDefault).toHaveBeenCalled();
      expect(event.stopPropagation).toHaveBeenCalled();
    });

    it('executes action on Space key', () => {
      const action = vi.fn();
      const event = {
        key: ' ',
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };

      activateOnKeys(event, action);

      expect(action).toHaveBeenCalledOnce();
    });

    it('does not execute action on other keys', () => {
      const action = vi.fn();
      const event = {
        key: 'a',
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };

      activateOnKeys(event, action);

      expect(action).not.toHaveBeenCalled();
    });

    it('leaves the keys of a button inside the row to that button', () => {
      const action = vi.fn();
      const row = document.createElement('div');
      row.innerHTML = '<button type="button">Select</button>';
      row.addEventListener('keydown', (event) => activateOnKeys(event, action));

      const press = (target, key) => {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        return event;
      };

      // (prevented, the browser would not click the button)
      expect(press(row.firstChild, 'Enter').defaultPrevented).toBe(false);
      expect(press(row.firstChild, ' ').defaultPrevented).toBe(false);
      expect(action).not.toHaveBeenCalled();

      expect(press(row, 'Enter').defaultPrevented).toBe(true);
      expect(action).toHaveBeenCalledOnce();
    });

    it('handles null event gracefully', () => {
      const action = vi.fn();
      activateOnKeys(null, action);
      expect(action).not.toHaveBeenCalled();
    });
  });

  describe('storeToStore', () => {
    it('returns store if valid', () => {
      const mockStore = {
        subscribe: vi.fn(),
      };

      const result = storeToStore(mockStore);

      expect(result).toBe(mockStore);
    });

    it('returns fallback store if invalid', () => {
      const result = storeToStore(null, 'fallback');

      // Should be a readable store
      expect(result.subscribe).toBeDefined();
      expect(typeof result.subscribe).toBe('function');

      // Should have fallback value
      const unsub = result.subscribe((value) => {
        expect(value).toBe('fallback');
      });
      unsub();
    });
  });

  describe('storeToWritableStore', () => {
    it('returns store if valid', () => {
      const mockStore = {
        subscribe: vi.fn(),
        set: vi.fn(),
      };

      const result = storeToWritableStore(mockStore);

      expect(result).toBe(mockStore);
    });

    it('returns fallback writable store if invalid', () => {
      const result = storeToWritableStore(null, 'fallback');

      // Should be a writable store
      expect(result.subscribe).toBeDefined();
      expect(result.set).toBeDefined();
      expect(result.update).toBeDefined();

      // Should have fallback value
      expect(get(result)).toBe('fallback');

      // Should be able to set value
      result.set('new value');
      expect(get(result)).toBe('new value');
    });
  });

  describe('chooseStore', () => {
    it('returns primary store if valid', () => {
      const primary = { subscribe: vi.fn() };
      const fallback = { subscribe: vi.fn() };

      const result = chooseStore(primary, fallback, 'default');

      expect(result).toBe(primary);
    });

    it('returns fallback store if primary invalid', () => {
      const fallback = { subscribe: vi.fn() };

      const result = chooseStore(null, fallback, 'default');

      expect(result).toBe(fallback);
    });

    it('returns default store if both invalid', () => {
      const result = chooseStore(null, null, 'default');

      expect(result.subscribe).toBeDefined();
      const unsub = result.subscribe((value) => {
        expect(value).toBe('default');
      });
      unsub();
    });
  });

  describe('chooseWritableStore', () => {
    it('returns primary store if valid', () => {
      const primary = { subscribe: vi.fn(), set: vi.fn() };
      const fallback = { subscribe: vi.fn(), set: vi.fn() };

      const result = chooseWritableStore(primary, fallback, 'default');

      expect(result).toBe(primary);
    });

    it('returns fallback store if primary invalid', () => {
      const fallback = { subscribe: vi.fn(), set: vi.fn() };

      const result = chooseWritableStore(null, fallback, 'default');

      expect(result).toBe(fallback);
    });

    it('returns default writable store if both invalid', () => {
      const result = chooseWritableStore(null, null, 'default');

      expect(result.subscribe).toBeDefined();
      expect(result.set).toBeDefined();
      expect(get(result)).toBe('default');
    });
  });

  describe('dedupeMessages', () => {
    it('removes duplicate messages by ID', () => {
      const messages = [
        { id: 'msg-1', subject: 'Test 1' },
        { id: 'msg-2', subject: 'Test 2' },
        { id: 'msg-1', subject: 'Test 1 Duplicate' },
        { id: 'msg-3', subject: 'Test 3' },
      ];

      const result = dedupeMessages(messages);

      expect(result).toHaveLength(3);
      expect(result.map((m) => m.id)).toEqual(['msg-1', 'msg-2', 'msg-3']);
    });

    it('keeps the messages of two accounts that share an id', () => {
      const messages = [
        { id: '3', account: 'a@example.com' },
        { id: '3', account: 'b@example.org' },
        { id: '3', account: 'B@example.org' },
      ];

      expect(dedupeMessages(messages)).toEqual([messages[0], messages[1]]);
      expect(resolveDeleteTargets([messages[1]])).toEqual([messages[1]]);
    });

    it('filters out messages without ID', () => {
      const messages = [
        { id: 'msg-1', subject: 'Test 1' },
        { subject: 'No ID' },
        { id: 'msg-2', subject: 'Test 2' },
      ];

      const result = dedupeMessages(messages);

      expect(result).toHaveLength(2);
      expect(result.map((m) => m.id)).toEqual(['msg-1', 'msg-2']);
    });

    it('handles empty array', () => {
      expect(dedupeMessages([])).toEqual([]);
    });

    it('handles null/undefined', () => {
      expect(dedupeMessages(null)).toEqual([]);
      expect(dedupeMessages(undefined)).toEqual([]);
    });
  });

  describe('readerActionTarget', () => {
    const received = { id: 'in', folder: 'INBOX' };
    const reply = { id: 'out', folder: 'Sent' };
    const target = (messages, listFolder) =>
      readerActionTarget({
        conversation: { id: 'c', messages },
        selectedMessage: messages[messages.length - 1],
        listFolder,
        isInSent: (m) => m.folder === 'Sent',
      })?.id;

    it('takes the received mail, not the later reply, in results from several folders', () => {
      expect(target([{ id: 'older', folder: 'INBOX' }, received, reply], '')).toBe('in');
    });

    it('takes the newest message of the folder on screen, or when all are in Sent', () => {
      expect(target([received, { id: 'newer', folder: 'INBOX' }], 'INBOX')).toBe('newer');
      expect(target([received, reply], 'Sent')).toBe('out');
      expect(target([reply], '')).toBe('out');
    });

    it('takes the open message when there is no conversation', () => {
      expect(readerActionTarget({ selectedMessage: reply })).toBe(reply);
      expect(readerActionTarget({})).toBeNull();
    });
  });

  describe('readerDeleteTargets', () => {
    const received = { id: 'in', folder: 'INBOX' };
    const reply = { id: 'out', folder: 'Sent' };
    const trashed = { id: 'gone', folder: 'Trash' };
    const isInTrash = (m) => m.folder === 'Trash';
    const targets = (messages, listFolder) =>
      readerDeleteTargets({
        conversation: { id: 'c', messages },
        selectedMessage: messages[messages.length - 1],
        listFolder,
        isInTrash,
      }).map((m) => m.id);

    it('takes the messages in the folder on screen, not the reply in Sent', () => {
      expect(targets([received, reply], 'INBOX')).toEqual(['in']);
    });

    it('takes the whole row for results from several folders', () => {
      expect(targets([received, reply], '')).toEqual(['in', 'out']);
    });

    it('does not erase the copy in Trash along with the rest', () => {
      expect(targets([received, trashed], '')).toEqual(['in']);
      expect(targets([trashed], '')).toEqual(['gone']);
    });

    it('takes the open message when there is no conversation', () => {
      expect(readerDeleteTargets({ selectedMessage: reply, listFolder: 'INBOX' })).toEqual([reply]);
      expect(readerDeleteTargets({ selectedMessage: reply })).toEqual([reply]);
      expect(readerDeleteTargets({})).toEqual([]);
    });
  });

  describe('resolveDeleteTargets', () => {
    it('flattens conversations into messages', () => {
      const items = [
        {
          id: 'conv-1',
          messages: [
            { id: 'msg-1', subject: 'Test 1' },
            { id: 'msg-2', subject: 'Test 2' },
          ],
        },
        { id: 'msg-3', subject: 'Test 3' },
      ];

      const result = resolveDeleteTargets(items);

      expect(result).toHaveLength(3);
      expect(result.map((m) => m.id)).toEqual(['msg-1', 'msg-2', 'msg-3']);
    });

    it('deduplicates flattened messages', () => {
      const items = [
        {
          id: 'conv-1',
          messages: [
            { id: 'msg-1', subject: 'Test 1' },
            { id: 'msg-2', subject: 'Test 2' },
          ],
        },
        { id: 'msg-1', subject: 'Test 1 Duplicate' },
      ];

      const result = resolveDeleteTargets(items);

      expect(result).toHaveLength(2);
      expect(result.map((m) => m.id)).toEqual(['msg-1', 'msg-2']);
    });

    it('handles null items', () => {
      const items = [null, { id: 'msg-1' }, undefined];

      const result = resolveDeleteTargets(items);

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('msg-1');
    });
  });

  describe('nextCandidate', () => {
    describe('with the reader_advance setting', () => {
      // Row 2 is open. The row above is unread and the row below is read,
      // which is the case where the default picks the row above.
      const list = [{ id: 'm1', is_unread: true }, { id: 'm2' }, { id: 'm3', is_unread: false }];
      const pick = (advance, openId = 'm2', rows = list) =>
        nextCandidate({
          list: rows,
          threadingEnabled: false,
          selectedMessage: { id: openId },
          advance,
        });

      it('auto prefers the unread neighbour', () => {
        expect(pick('auto').id).toBe('m1');
        expect(pick(undefined).id).toBe('m1');
      });

      it('below takes the row under the open one whatever is unread', () => {
        expect(pick('below').id).toBe('m3');
      });

      it('above takes the row over the open one', () => {
        const rows = [{ id: 'm1' }, { id: 'm2' }, { id: 'm3', is_unread: true }];
        expect(pick('above', 'm2', rows).id).toBe('m1');
      });

      it('a fixed direction turns round at the end of the list', () => {
        expect(pick('below', 'm3').id).toBe('m2');
        expect(pick('above', 'm1').id).toBe('m2');
      });

      it('list opens nothing', () => {
        expect(pick('list')).toBeNull();
      });
    });

    it("goes on from the open message, not from another account's with its id", () => {
      const list = [
        { id: '3', account: 'a@example.com' },
        { id: '4', account: 'a@example.com' },
        { id: '3', account: 'b@example.com' },
        { id: '5', account: 'b@example.com' },
      ];
      const selectedMessage = { id: '3', account: 'b@example.com' };
      expect(nextCandidate({ list, selectedMessage, advance: 'below' }).id).toBe('5');
    });

    it('returns next item in threaded mode', () => {
      const list = [{ id: 'conv-1' }, { id: 'conv-2' }, { id: 'conv-3' }];

      const result = nextCandidate({
        list,
        threadingEnabled: true,
        selectedConversation: { id: 'conv-1' },
        selectedMessage: null,
      });

      expect(result.id).toBe('conv-2');
    });

    it('returns previous item if at end of list', () => {
      const list = [{ id: 'conv-1' }, { id: 'conv-2' }, { id: 'conv-3' }];

      const result = nextCandidate({
        list,
        threadingEnabled: true,
        selectedConversation: { id: 'conv-3' },
        selectedMessage: null,
      });

      expect(result.id).toBe('conv-2');
    });

    it('returns first item if none selected', () => {
      const list = [{ id: 'conv-1' }, { id: 'conv-2' }];

      const result = nextCandidate({
        list,
        threadingEnabled: true,
        selectedConversation: null,
        selectedMessage: null,
      });

      expect(result.id).toBe('conv-1');
    });

    it('returns null for empty list', () => {
      const result = nextCandidate({
        list: [],
        threadingEnabled: true,
        selectedConversation: null,
        selectedMessage: null,
      });

      expect(result).toBeNull();
    });

    it('works in non-threaded mode', () => {
      const list = [{ id: 'msg-1' }, { id: 'msg-2' }, { id: 'msg-3' }];

      const result = nextCandidate({
        list,
        threadingEnabled: false,
        selectedConversation: null,
        selectedMessage: { id: 'msg-1' },
      });

      expect(result.id).toBe('msg-2');
    });
  });
});

describe('getVisibleFolders', () => {
  const folders = [
    { path: 'INBOX', level: 0 },
    { path: 'Work', level: 0 },
    { path: 'Work/Clients', level: 1 },
    { path: 'Work/Clients/Acme', level: 2 },
    // its parent "Old" was deleted; IMAP keeps the folders below it
    { path: 'Old/2024', level: 1 },
  ];
  const paths = (list) => list.map((folder) => folder.path);

  it('shows a subfolder when its parents are expanded', () => {
    expect(paths(getVisibleFolders(folders, new Set()))).toEqual(['INBOX', 'Work', 'Old/2024']);
    expect(paths(getVisibleFolders(folders, new Set(['Work'])))).toEqual([
      'INBOX',
      'Work',
      'Work/Clients',
      'Old/2024',
    ]);
    expect(paths(getVisibleFolders(folders, new Set(['Work', 'Work/Clients'])))).toEqual(
      paths(folders),
    );
  });

  it('shows a subfolder whose parent is not a folder, which cannot be expanded', () => {
    expect(paths(getVisibleFolders(folders, new Set()))).toContain('Old/2024');
  });
});

describe('openConversation', () => {
  const thread = { id: 'conv-a', messages: [{ id: 'a1' }, { id: 'a2' }] };

  it('returns the selected conversation when it holds the open message', () => {
    expect(openConversation(thread, { id: 'a2' })).toBe(thread);
    expect(openConversation(thread, null)).toBe(thread);
  });

  it('returns null when the reader shows a message from another thread', () => {
    // The store opened b1 by itself; the selection still points at thread a
    expect(openConversation(thread, { id: 'b1' })).toBeNull();
    expect(openConversation(null, { id: 'b1' })).toBeNull();
  });
});

describe('nextCandidate with a stale selected conversation', () => {
  const list = [
    { id: 'conv-b', messages: [{ id: 'b1' }] },
    { id: 'conv-c', messages: [{ id: 'c1' }] },
    { id: 'conv-d', messages: [{ id: 'd1' }] },
  ];

  it('moves on from the row that holds the open message', () => {
    const next = nextCandidate({
      list,
      threadingEnabled: true,
      selectedConversation: { id: 'conv-gone', messages: [{ id: 'gone' }] },
      selectedMessage: { id: 'b1' },
    });
    expect(next?.id).toBe('conv-c');
  });
});
