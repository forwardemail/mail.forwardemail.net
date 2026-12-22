/**
 * The terminal build's app entry: the webmail's own main.ts, unchanged, plus
 * what the terminal needs from inside the app bundle.
 */
import '../main';
import { getAttachedPendingSendQueue } from '../utils/pending-send';
// @ts-expect-error -- a plain JS module without type declarations
import { db } from '../utils/db';
// @ts-expect-error -- a plain JS module without type declarations
import { keyboardShortcuts } from '../utils/keyboard-shortcuts.js';
// @ts-expect-error -- a plain JS module without type declarations
import { i18n } from '../utils/i18n';

// A terminal passes Ctrl to the app and keeps Cmd for itself, so shortcuts
// are shown (in the ? list, settings and the hint bar) with Ctrl on a Mac
// too. Both were bound already; this only changes how they are written.
keyboardShortcuts.isMac = false;

// The hint bar (src/cli/hints.ts) lists the current bindings, rebound ones
// included.
(globalThis as Record<string, unknown>).__forwardemailShortcuts = keyboardShortcuts;

// Text the terminal code shows (src/cli/i18n.ts) follows the app's language.
(globalThis as Record<string, unknown>).__forwardemailI18n = i18n;

// The database is in this process's memory (environment.ts), so what it holds
// that no server has goes with the process. app.ts asks for it before then.
(globalThis as Record<string, unknown>).__forwardemailUnsaved = {
  // The outbox last: nothing in it can start being sent between this answer
  // and what the caller does with it at once.
  rows: async () => ({ drafts: await db.drafts.toArray(), outbox: await db.outbox.toArray() }),
  /** Sends what Undo Send still holds back. */
  sendHeld: async () => getAttachedPendingSendQueue()?.flushAll(),
};
