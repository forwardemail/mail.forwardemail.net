/**
 * Where the AI Assistant's panel is and how it is shown: open or minimised
 * to its button, floating or docked at the right, and its place and size.
 *
 * The panel is mounted once for the whole app (main.ts), so what is typed in
 * its box and the conversation stay as they are while the user moves between
 * the mailbox, the calendar and Settings, or opens and closes a message. The
 * layout is remembered on this device; the text in the box is kept in memory
 * only.
 */
import { derived, get, writable } from 'svelte/store';
import { aiConfigVersion, aiFeatureOn } from '../utils/ai/config';
import type { ChatFocus } from '../utils/ai/chat';
import { Local } from '../utils/storage';
import { currentAccount } from './mailboxActions';

export type AiDockMode = 'floating' | 'docked';

export interface AiDockLayout {
  mode: AiDockMode;
  /** The floating panel's top left corner; null where the app puts it. */
  x: number | null;
  y: number | null;
  width: number;
  height: number;
  /** The docked column's width. */
  dockWidth: number;
  /** A docked panel comes back open after a reload. */
  dockOpen: boolean;
}

export const AI_DOCK_LIMITS = {
  minWidth: 320,
  minHeight: 320,
  maxDockWidth: 720,
  /** What a docked column always leaves the page; a narrower window floats the panel. */
  pageWidth: 960,
};
export const AI_DOCK_DEFAULT: AiDockLayout = {
  mode: 'floating',
  x: null,
  y: null,
  width: 416,
  height: 576,
  dockWidth: 380,
  dockOpen: false,
};

const KEY = 'ai_dock';
const size = (value: unknown, fallback: number, min: number, max = 4000) =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback;

const read = (): AiDockLayout => {
  let saved: Partial<AiDockLayout> = {};
  try {
    saved = JSON.parse(Local.get(KEY) || '{}') || {};
  } catch {
    saved = {};
  }
  const { minWidth, minHeight, maxDockWidth } = AI_DOCK_LIMITS;
  return {
    mode: saved.mode === 'docked' ? 'docked' : 'floating',
    x: typeof saved.x === 'number' ? Math.round(saved.x) : null,
    y: typeof saved.y === 'number' ? Math.round(saved.y) : null,
    width: size(saved.width, AI_DOCK_DEFAULT.width, minWidth),
    height: size(saved.height, AI_DOCK_DEFAULT.height, minHeight),
    dockWidth: size(saved.dockWidth, AI_DOCK_DEFAULT.dockWidth, minWidth, maxDockWidth),
    dockOpen: saved.dockOpen === true,
  };
};

const initial = read();
const layout = writable<AiDockLayout>(initial);
const open = writable(initial.mode === 'docked' && initial.dockOpen);
/** What is typed in the box and not sent yet. */
const draft = writable('');
/** The message open in the mailbox, which "this email" refers to. */
const focus = writable<ChatFocus | null>(null);
/** What the user selected in the message they are reading. */
const selection = writable('');

/** The composer, as the assistant's panel uses it. Set by Compose.svelte. */
export interface AiComposeBridge {
  /** A message is open for writing; false when there are only minimised drafts. */
  open: boolean;
  /** The subject and the user's own text of the open message. */
  read: () => { subject: string; text: string } | null;
  /**
   * Put text into the message at the caret, as the composer's own AI actions
   * do (escaped, undoable). A minimised draft is opened first.
   */
  insert: (text: string) => Promise<boolean>;
}
const compose = writable<AiComposeBridge | null>(null);

/** How many of the app's rails show the button; the floating one shows when none does. */
const railButtons = writable(0);

const save = (next: AiDockLayout) => {
  try {
    Local.set(KEY, JSON.stringify(next));
  } catch {
    // storage is full or unavailable: the layout lasts for this visit
  }
};

const setLayout = (patch: Partial<AiDockLayout>) => {
  const next = { ...get(layout), ...patch };
  next.dockOpen = next.mode === 'docked' && get(open);
  layout.set(next);
  save(next);
};

const setOpen = (value: boolean) => {
  open.set(value);
  setLayout({});
};

// Bumped when the app is locked or unlocked, which turns the assistant off and on.
const lockChanges = writable(0);

/** The chat is turned on for the account on screen, and the app is not locked. */
const enabled = derived([currentAccount, aiConfigVersion, lockChanges], ([$account]) =>
  aiFeatureOn($account || '', 'chat'),
);

export const aiDock = {
  state: { layout, open, draft, focus, selection, compose, railButtons, enabled },
  actions: {
    setLayout,
    setOpen,
    toggle: () => setOpen(!get(open)),
    lockChanged: () => lockChanges.update((count) => count + 1),
    /** Back to where and how big the app first shows the panel. */
    resetPlace: () =>
      setLayout({
        x: null,
        y: null,
        width: AI_DOCK_DEFAULT.width,
        height: AI_DOCK_DEFAULT.height,
        dockWidth: AI_DOCK_DEFAULT.dockWidth,
      }),
  },
};
