import { writable, derived } from 'svelte/store';
import type { Writable, Readable } from 'svelte/store';
import { deferredWritable } from '../utils/deferred-store';
import { shallowArrayEqual } from '../utils/store-utils.ts';
import { sortMessages } from '../utils/message-sort.ts';
import { hasDeletedFlag } from '../utils/sync-helpers';
import { parseSearchQuery } from '../utils/search-query';
import { selectedFolder } from './folderStore';
import {
  query,
  unreadOnly,
  hasAttachmentsOnly,
  filterByLabel,
  starredOnly,
  sortOrder,
} from './viewStore';
import type { Message, Attachment } from '../types';
import type { Loose } from '../types/loose';

// Use deferredWritable so that any .set() call that shrinks the array
// (i.e. removes messages from the list) is automatically routed through
// requestAnimationFrame.  This prevents a WebKit use-after-free crash on
// macOS 26+ where synchronous DOM node removal races with the webview
// compositor's dispatchSetObscuredContentInsets.  See deferred-store.ts.
export const messages = deferredWritable<Message[]>([]);

/**
 * All inboxes: the rows of every included account, shown by the message list
 * in the place of the folder's own while it is open (null otherwise). Each
 * row names its account. The folder's list stays as it is underneath.
 */
export const listOverride: Writable<Message[] | null> = writable(null);

/** The accounts of those rows, which a search then covers (null otherwise). */
export const listAccounts: Writable<string[] | null> = writable(null);

/**
 * Optimistically flag a message as replied-to in the in-memory list so the
 * reply indicator appears immediately. The reply paths already persist
 * `\Answered` to IndexedDB and the server, but the row renders from this
 * in-memory list, which otherwise doesn't reflect the flag until the folder
 * is reloaded. That reload gap is why the indicator only showed "sometimes".
 * Returns the message's flags with `\Answered`, or null when it is not in the
 * list.
 */
export function markMessageAnsweredInStore(messageId: string | null | undefined): string[] | null {
  if (!messageId) return null;
  const target = String(messageId);
  let nextFlags: string[] | null = null;
  messages.update((list) =>
    (list || []).map((m) => {
      if (String(m?.id) !== target) return m;
      const flags = Array.isArray(m.flags) ? m.flags : [];
      const withAnswered = flags.includes('\\Answered') ? flags : [...flags, '\\Answered'];
      nextFlags = withAnswered;
      if (flags.includes('\\Answered') && m.is_answered) return m;
      return { ...m, flags: withAnswered, is_answered: true };
    }),
  );
  if (answeredFlagHook) {
    try {
      answeredFlagHook(target, nextFlags);
    } catch {
      // The hook only protects the optimistic state; never let it break a send.
    }
  }
  return nextFlags;
}

type AnsweredFlagHook = (messageId: string, flags: string[] | null) => void;
let answeredFlagHook: AnsweredFlagHook | null = null;

/**
 * Registered by mailboxStore so the optimistic \Answered flag is re-applied on
 * top of the list reload that follows every send. Without it, loadMessages()
 * replaced the in-memory list a moment after markMessageAnsweredInStore and
 * the indicator vanished until the server echoed the flag. `flags` is the
 * message's full flag list when it was on screen, null when it was not (the
 * hook then registers only is_answered so it cannot clobber unknown flags).
 */
export function setAnsweredFlagHook(hook: AnsweredFlagHook | null): void {
  answeredFlagHook = hook;
}

export const selectedMessage: Writable<Message | null> = writable(null);
export const searchResults: Writable<Message[]> = writable([]);
export const searchActive: Writable<boolean> = writable(false);
export const searching: Writable<boolean> = writable(false);
/** All inboxes: the accounts whose server did not answer the search shown. */
export const searchFailedAccounts: Writable<string[]> = writable([]);
export const loading: Writable<boolean> = writable(true);
export const page: Writable<number> = writable(1);
export const hasNextPage: Writable<boolean> = writable(false);
export const messageBody: Writable<string> = writable('');
export const attachments: Writable<Attachment[]> = writable([]);
export const messageLoading: Writable<boolean> = writable(false);

let lastFilteredMessages: Message[] = [];

// A search that names where to look (in:all, in:Archive) is not limited to the
// open folder; its results are already the ones asked for.
const searchNamesFolder: Readable<boolean> = derived(
  [query, searchActive],
  ([$query, $searchActive]) =>
    Boolean($searchActive) && Boolean(parseSearchQuery($query || '').filters.folder),
);

export const filteredMessages: Readable<Message[]> = derived(
  [
    messages,
    searchResults,
    selectedFolder,
    query,
    unreadOnly,
    hasAttachmentsOnly,
    filterByLabel,
    starredOnly,
    searchActive,
    sortOrder,
    listOverride,
    searchNamesFolder,
  ],
  ([
    $messages,
    $searchResults,
    $selectedFolder,
    $query,
    $unreadOnly,
    $hasAttachmentsOnly,
    $filterByLabel,
    $starredOnly,
    $searchActive,
    $sortOrder,
    $listOverride,
    $searchNamesFolder,
  ]) => {
    const selectedUpper = $selectedFolder?.toUpperCase();
    const anyFolder = !$selectedFolder || $searchNamesFolder;
    const base = $searchActive
      ? ($searchResults || []).filter((m) => anyFolder || m.folder?.toUpperCase() === selectedUpper)
      : $listOverride || ($messages || []).filter((m) => m.folder?.toUpperCase() === selectedUpper);
    // A message flagged \Deleted is waiting for EXPUNGE; hide it as Apple Mail
    // does, so a delete made by flagging (Thunderbird) shows at once.
    let list = base.filter((m) => !hasDeletedFlag(m.flags));
    if ($unreadOnly) list = list.filter((m) => m.is_unread);
    if ($hasAttachmentsOnly) list = list.filter((m) => m.has_attachment);
    if ($filterByLabel && $filterByLabel.length > 0) {
      list = list.filter((m) => {
        const messageLabels = m.labels || [];
        const normalizedLabels = messageLabels.map((l) => String(l));
        return $filterByLabel.some((labelId) => normalizedLabels.includes(String(labelId)));
      });
    }
    if ($starredOnly) {
      list = list.filter((m) => m.is_starred || (m.flags || []).includes('\\Flagged'));
    }
    if ($query && !$searchActive) {
      const q = $query.toLowerCase();
      list = list.filter(
        (m) =>
          m.subject?.toLowerCase().includes(q) ||
          m.from?.toLowerCase().includes(q) ||
          m.snippet?.toLowerCase().includes(q),
      );
    }
    const sorted = sortMessages(list as Loose, $sortOrder) as Message[];

    if (shallowArrayEqual(sorted, lastFilteredMessages)) {
      return lastFilteredMessages;
    }

    lastFilteredMessages = sorted;
    return sorted;
  },
);

/**
 * The folder the listed messages are in: the open one, or for a search that
 * names where to look the one its results share ('' when they are in several).
 */
export const listFolder: Readable<string> = derived(
  [selectedFolder, searchNamesFolder, filteredMessages],
  ([$selectedFolder, $searchNamesFolder, $filteredMessages]) => {
    if (!$searchNamesFolder) return $selectedFolder || '';
    const folder = $filteredMessages[0]?.folder || '';
    return $filteredMessages.every((m) => m.folder === folder) ? folder : '';
  },
);
