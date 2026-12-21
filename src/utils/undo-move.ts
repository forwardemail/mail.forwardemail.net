/**
 * Undo for moving messages: delete (to Trash), archive, junk and any other
 * move. The mailbox store notes each move that reached the server; for a
 * few seconds the toast carries an Undo button and Ctrl+Z works, and either
 * moves the messages back where they came from.
 *
 * Moves made close together into the same folder are undone as one, since
 * selecting several rows and pressing Delete moves them one at a time.
 */

import { i18n } from './i18n';

export interface MovedMessage {
  /** The id the message has now, in the folder it was moved to. */
  id: string | number;
  /** The folder it came from. */
  from: string;
  /** The row as it was before the move. */
  message: Record<string, unknown>;
}

export interface UndoBatch {
  account: string;
  /** The folder the messages were moved to. */
  to: string;
  items: MovedMessage[];
}

export interface ToastAction {
  label: string;
  callback: () => void;
}

interface Deps {
  show: (message: string, action: ToastAction, durationMs: number) => number | null | void;
  dismiss: (toastId: number) => void;
  /** Moves the batch back. Resolves false when nothing could be restored. */
  restore: (batch: UndoBatch) => Promise<boolean>;
  /** What to call a folder in the toast. */
  folderName: (path: string) => string;
  /** The account on screen. An undo waits while another one is. */
  currentAccount?: () => string;
  /** An account whose mail can be changed although it is not on screen (All inboxes). */
  reaches?: (account: string) => boolean;
  /** Tell the user something, in a toast of its own. */
  tell?: (message: string) => void;
  now?: () => number;
}

/** How long a move can be undone. */
export const UNDO_WINDOW_MS = 10_000;
/** Moves into the same folder this close together are one undo. */
export const UNDO_JOIN_MS = 4_000;
/** How long another toast shown after a move still carries the Undo button. */
const CARRY_MS = 4_000;

interface Pending extends UndoBatch {
  lastAt: number;
  toastId: number | null;
  /**
   * Moves of the same action in other accounts. A selection across accounts
   * (All inboxes) is moved account by account, and undone as one.
   */
  also: UndoBatch[];
}

let deps: Deps | null = null;
let pending: Pending | null = null;
let restoring = false;

const now = () => (deps?.now ? deps.now() : Date.now());

export function configureMoveUndo(next: Deps | null): void {
  deps = next;
  pending = null;
  restoring = false;
}

const describe = (batch: Pending): string => {
  const where = deps?.folderName(batch.to) || batch.to;
  const count = batch.also.reduce((sum, other) => sum + other.items.length, batch.items.length);
  return count === 1
    ? i18n.t('ui.messages.undoMove.movedTo', { folder: where })
    : i18n.t('ui.messages.undoMove.messagesMovedTo', { count, folder: where });
};

const action = (): ToastAction => ({
  label: i18n.t('ui.messages.common.undo'),
  callback: () => void undoLastMove(),
});

/** Note messages that were just moved, and offer to move them back. */
export function noteMoved(account: string, to: string, items: MovedMessage[]): void {
  if (!deps || !items.length) return;
  const at = now();
  const recent = pending && at - pending.lastAt <= UNDO_JOIN_MS;
  const joins = recent && pending!.account === account && pending!.to === to;
  const otherAccount = recent && pending!.account !== account;
  const previousToast = pending?.toastId ?? null;
  pending = {
    account,
    to,
    items: joins ? [...pending!.items, ...items] : items,
    lastAt: at,
    toastId: null,
    also: joins
      ? pending!.also
      : otherAccount
        ? [
            ...pending!.also.filter((other) => other.account !== account),
            { account: pending!.account, to: pending!.to, items: pending!.items },
          ]
        : [],
  };
  if (previousToast != null) deps.dismiss(previousToast);
  pending.toastId = deps.show(describe(pending), action(), UNDO_WINDOW_MS) ?? null;
}

/** The moves that can still be undone, if any. */
export function pendingUndo(): UndoBatch | null {
  if (!pending || now() - pending.lastAt > UNDO_WINDOW_MS) return null;
  return { account: pending.account, to: pending.to, items: pending.items };
}

/**
 * The Undo button for a toast shown right after a move ("Archived",
 * "Moved 3 conversations"). Only one toast shows at a time, so without this
 * the confirmation would replace the offer to undo.
 */
export function undoActionToCarry(): ToastAction | null {
  if (!pending || restoring || now() - pending.lastAt > CARRY_MS) return null;
  return action();
}

/**
 * Forget the offer. With a folder, only when the moves involve it: emptying
 * Trash or deleting a folder takes the messages an undo would move back, and
 * the move back would fail, or find another message.
 */
export function forgetUndo(folder?: string): void {
  if (!pending) return;
  if (folder && pending.to !== folder && !pending.items.some((item) => item.from === folder)) {
    return;
  }
  if (pending.toastId != null) deps?.dismiss(pending.toastId);
  pending = null;
}

/** Move the noted messages back. False when there was nothing left to undo. */
export async function undoLastMove(): Promise<boolean> {
  const batch = pendingUndo();
  const toastId = pending?.toastId ?? null;
  if (!batch || !deps || restoring) return false;
  const batches = [batch, ...(pending?.also || [])];
  // On another account the moves are left as they are, to undo once back on
  // their own (within the time allowed).
  const reachable = (account: string) =>
    !deps?.currentAccount || deps.currentAccount() === account || Boolean(deps.reaches?.(account));
  if (!batches.every((each) => reachable(each.account))) {
    deps.tell?.(i18n.t('ui.messages.mailboxStore.switchBackToUndo'));
    return false;
  }
  // Taken before the wait, so a second press cannot move them twice.
  pending = null;
  restoring = true;
  if (toastId != null) deps.dismiss(toastId);
  try {
    const restored = await Promise.all(batches.map((each) => deps!.restore(each)));
    return restored.some(Boolean);
  } finally {
    restoring = false;
  }
}
