import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UNDO_JOIN_MS,
  UNDO_WINDOW_MS,
  configureMoveUndo,
  forgetUndo,
  noteMoved,
  pendingUndo,
  undoActionToCarry,
  undoLastMove,
  type ToastAction,
  type UndoBatch,
} from '../../src/utils/undo-move';

const ME = 'ada@example.org';
const row = (id: string, from = 'INBOX') => ({ id, from, message: { id, folder: from } });

let clock = 0;
let toasts: Array<{ id: number; message: string; action: ToastAction; open: boolean }>;
let restored: UndoBatch[];
let restoreResult = true;
let onScreen = ME;
let told: string[] = [];

beforeEach(() => {
  clock = 1_000_000;
  toasts = [];
  restored = [];
  restoreResult = true;
  onScreen = ME;
  told = [];
  configureMoveUndo({
    show: (message, action) => {
      toasts.push({ id: toasts.length + 1, message, action, open: true });
      return toasts.length;
    },
    dismiss: (id) => {
      toasts[id - 1].open = false;
    },
    restore: async (batch) => {
      restored.push(batch);
      return restoreResult;
    },
    folderName: (path) => (path === 'Trash' ? 'Bin' : path),
    currentAccount: () => onScreen,
    tell: (message) => told.push(message),
    now: () => clock,
  });
});
afterEach(() => configureMoveUndo(null));

const openToasts = () => toasts.filter((t) => t.open);

describe('undo of a move', () => {
  it('offers to undo a move, by the name the folder goes by', () => {
    noteMoved(ME, 'Trash', [row('m1')]);
    expect(openToasts().map((t) => t.message)).toEqual(['Moved to Bin']);
    expect(openToasts()[0].action.label).toBe('Undo');
  });

  it('moves the message back when Undo is pressed, once', async () => {
    noteMoved(ME, 'Trash', [row('m1')]);
    toasts[0].action.callback();
    toasts[0].action.callback();
    await vi.waitFor(() => expect(restored).toHaveLength(1));
    expect(restored[0]).toEqual({ account: ME, to: 'Trash', items: [row('m1')] });
    expect(openToasts()).toEqual([]);
    expect(await undoLastMove()).toBe(false);
  });

  it('undoes several rows deleted one after another as one', async () => {
    noteMoved(ME, 'Trash', [row('m1')]);
    clock += 600;
    noteMoved(ME, 'Trash', [row('m2', 'Lists')]);
    clock += 600;
    noteMoved(ME, 'Trash', [row('m3')]);
    expect(openToasts().map((t) => t.message)).toEqual(['3 messages moved to Bin']);
    expect(await undoLastMove()).toBe(true);
    expect(restored[0].items.map((i) => [i.id, i.from])).toEqual([
      ['m1', 'INBOX'],
      ['m2', 'Lists'],
      ['m3', 'INBOX'],
    ]);
  });

  it('keeps moves apart that went to different folders, or were made later', async () => {
    noteMoved(ME, 'Trash', [row('m1')]);
    clock += 500;
    noteMoved(ME, 'Archive', [row('m2')]);
    expect(pendingUndo()?.items.map((i) => i.id)).toEqual(['m2']);
    clock += UNDO_JOIN_MS + 1;
    noteMoved(ME, 'Archive', [row('m3')]);
    expect(pendingUndo()?.items.map((i) => i.id)).toEqual(['m3']);
    expect(openToasts().map((t) => t.message)).toEqual(['Moved to Archive']);
  });

  it('keeps the moves of two accounts apart', () => {
    noteMoved(ME, 'Trash', [row('m1')]);
    noteMoved('bob@example.org', 'Trash', [row('m9')]);
    expect(pendingUndo()).toMatchObject({ account: 'bob@example.org', items: [row('m9')] });
  });

  it('has nothing to undo once the time is up', async () => {
    noteMoved(ME, 'Trash', [row('m1')]);
    clock += UNDO_WINDOW_MS + 1;
    expect(pendingUndo()).toBeNull();
    expect(await undoLastMove()).toBe(false);
    expect(restored).toEqual([]);
  });

  it('says so when the messages could not be put back', async () => {
    restoreResult = false;
    noteMoved(ME, 'Trash', [row('m1')]);
    expect(await undoLastMove()).toBe(false);
    expect(restored).toHaveLength(1);
  });

  it('lends its button to a confirmation shown straight after, for a short while', () => {
    expect(undoActionToCarry()).toBeNull();
    noteMoved(ME, 'Archive', [row('m1')]);
    expect(undoActionToCarry()?.label).toBe('Undo');
    clock += 4_001;
    expect(undoActionToCarry()).toBeNull();
    // Still undoable from the keyboard after that.
    expect(pendingUndo()).not.toBeNull();
  });

  it('waits while another account is on screen, and works once back', async () => {
    noteMoved(ME, 'Trash', [row('m1')]);
    onScreen = 'grace@example.org';
    expect(await undoLastMove()).toBe(false);
    expect(restored).toEqual([]);
    expect(told).toEqual(['Switch back to the account the messages are in to undo this']);

    onScreen = ME;
    expect(await undoLastMove()).toBe(true);
    expect(restored).toHaveLength(1);
  });

  it('is forgotten when the folder the messages went to is emptied', async () => {
    noteMoved(ME, 'Trash', [row('m1')]);
    forgetUndo('Trash');
    expect(pendingUndo()).toBeNull();
    expect(openToasts()).toEqual([]);
    expect(await undoLastMove()).toBe(false);
    expect(restored).toEqual([]);
  });

  it('is forgotten when the folder they came from is deleted', () => {
    noteMoved(ME, 'Archive', [row('m1', 'Projects/Old')]);
    forgetUndo('Projects/Old');
    expect(pendingUndo()).toBeNull();
  });

  it('is kept when another folder is emptied', () => {
    noteMoved(ME, 'Archive', [row('m1')]);
    forgetUndo('Spam');
    expect(pendingUndo()).not.toBeNull();
    expect(openToasts()).toHaveLength(1);
  });

  it('does nothing when no messages were moved', () => {
    noteMoved(ME, 'Trash', []);
    expect(toasts).toEqual([]);
    expect(pendingUndo()).toBeNull();
  });
});

// All inboxes: a selection across accounts is moved account by account, and
// each account's mail can be changed without that account being on screen.
describe('undo of a move across accounts', () => {
  const OTHER = 'support@example.org';
  const setUp = (reaches: (account: string) => boolean) =>
    configureMoveUndo({
      show: (message, action) => {
        toasts.push({ id: toasts.length + 1, message, action, open: true });
        return toasts.length;
      },
      dismiss: (id) => {
        toasts[id - 1].open = false;
      },
      restore: async (batch) => {
        restored.push(batch);
        return true;
      },
      folderName: (path) => path,
      currentAccount: () => onScreen,
      reaches,
      tell: (message) => told.push(message),
      now: () => clock,
    });

  it("is one offer, counts every message, and moves each account's back", async () => {
    setUp(() => true);
    noteMoved(ME, 'Trash', [row('m1'), row('m2')]);
    clock += 50;
    noteMoved(OTHER, 'Trash', [row('s1')]);
    expect(openToasts().map((t) => t.message)).toEqual(['3 messages moved to Trash']);
    expect(await undoLastMove()).toBe(true);
    expect(restored.map((batch) => [batch.account, batch.items.map((i) => i.id)])).toEqual([
      [OTHER, ['s1']],
      [ME, ['m1', 'm2']],
    ]);
    // once
    expect(await undoLastMove()).toBe(false);
  });

  it('a later move in another account is its own, not joined to an old one', async () => {
    setUp(() => true);
    noteMoved(ME, 'Trash', [row('m1')]);
    clock += UNDO_JOIN_MS + 1;
    noteMoved(OTHER, 'Trash', [row('s1')]);
    expect(await undoLastMove()).toBe(true);
    expect(restored.map((batch) => batch.account)).toEqual([OTHER]);
  });

  it('waits when an account of the move cannot be reached from the screen', async () => {
    setUp(() => false);
    noteMoved(OTHER, 'Trash', [row('s1')]);
    expect(await undoLastMove()).toBe(false);
    expect(restored).toEqual([]);
    expect(told).toHaveLength(1);
    expect(pendingUndo()?.account).toBe(OTHER);
  });
});
