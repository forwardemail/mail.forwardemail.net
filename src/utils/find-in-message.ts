import { get, writable } from 'svelte/store';

/**
 * Find in message. Each email frame on screen registers here; the find bar
 * drives them all as one list of matches, in the order the messages are
 * shown, so a search walks through a whole conversation.
 */

export interface FindFrame {
  /** The frame's element, for the order frames are shown in. */
  element: () => Element | null;
  /** Ask the frame to mark `query`, with match `current` (-1 for none) as the current one. */
  send: (query: string, current: number) => void;
}

export interface FindState {
  open: boolean;
  query: string;
  /** Matches across every frame. */
  total: number;
  /** Which match is the current one, counted from 0; -1 when there is none. */
  current: number;
}

const closed: FindState = { open: false, query: '', total: 0, current: -1 };

export const findState = writable<FindState>({ ...closed });

const frames = new Map<FindFrame, number>();

function inOrder(): FindFrame[] {
  return [...frames.keys()].sort((a, b) => {
    const first = a.element();
    const second = b.element();
    if (!first || !second || first === second) return 0;
    return first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  });
}

/** Tell every frame what to mark, and the one holding the current match to show it. */
function push(): void {
  const { query, current, open } = get(findState);
  let before = 0;
  for (const frame of inOrder()) {
    const count = frames.get(frame) || 0;
    const local = current >= before && current < before + count ? current - before : -1;
    frame.send(open ? query : '', local);
    before += count;
  }
}

function recount(): void {
  const total = [...frames.values()].reduce((sum, count) => sum + count, 0);
  findState.update((state) => {
    const current = total === 0 ? -1 : Math.min(Math.max(state.current, 0), total - 1);
    return { ...state, total, current };
  });
}

/** Whether a message is on screen to search in. */
export const canFindInMessage = (): boolean => frames.size > 0;

export function registerFindFrame(frame: FindFrame): () => void {
  frames.set(frame, 0);
  const { open, query } = get(findState);
  if (open && query) frame.send(query, -1);
  return () => {
    frames.delete(frame);
    if (!frames.size) findState.set({ ...closed });
    else recount();
  };
}

/**
 * A frame's answer: how many matches it holds for `query`. An answer for an
 * earlier query is ignored. When the count changes, the frames are told
 * again which match is current, since its place in the list may have moved.
 */
export function reportFindCount(frame: FindFrame, query: string, count: number): void {
  const state = get(findState);
  if (!frames.has(frame) || query !== (state.open ? state.query : '')) return;
  if (frames.get(frame) === count) return;
  frames.set(frame, count);
  const hadCurrent = state.current;
  recount();
  if (get(findState).current !== hadCurrent || count > 0) push();
}

/** Goes up each time the bar is asked for, so it takes the cursor again. */
export const findFocusRequests = writable(0);

export function openFind(): void {
  const wasOpen = get(findState).open;
  findState.update((state) => ({ ...state, open: true }));
  findFocusRequests.update((n) => n + 1);
  if (!wasOpen) push();
}

export function closeFind(): void {
  for (const frame of frames.keys()) frames.set(frame, 0);
  findState.set({ ...closed });
  push();
}

export function setFindQuery(query: string): void {
  for (const frame of frames.keys()) frames.set(frame, 0);
  findState.update((state) => ({ ...state, query, total: 0, current: -1 }));
  push();
}

/** Move to the next match (or the previous one), going round at the ends. */
export function stepFind(direction: 1 | -1): void {
  const { total, current } = get(findState);
  if (!total) return;
  findState.update((state) => ({ ...state, current: (current + direction + total) % total }));
  push();
}
