import { readable, writable } from 'svelte/store';
import { accountOfMessage, sameMessage } from '../../../utils/account-scope';

/**
 * Executes an action when Enter or Space key is pressed on the element itself.
 * A control inside it (a row's checkbox, a folder's arrow) keeps its own keys.
 * @param {KeyboardEvent} event - The keyboard event
 * @param {Function} action - The action to execute
 */
export const activateOnKeys = (event, action) => {
  if (event?.target !== event?.currentTarget) return;
  if (event?.key === 'Enter' || event?.key === ' ') {
    event.preventDefault();
    event.stopPropagation();
    action?.();
  }
};

/**
 * Converts a value to a readable store, or creates a fallback store
 * @param {*} store - Potential store object
 * @param {*} fallback - Fallback value if store is invalid
 * @returns {Object} Readable store
 */
export const storeToStore = (store, fallback = null) =>
  store && typeof store.subscribe === 'function' ? store : readable(fallback, () => () => {});

/**
 * Converts a value to a writable store, or creates a fallback store
 * @param {*} store - Potential store object
 * @param {*} fallback - Fallback value if store is invalid
 * @returns {Object} Writable store
 */
export const storeToWritableStore = (store, fallback = null) =>
  store && typeof store.subscribe === 'function' ? store : writable(fallback);

/**
 * Chooses between two store candidates or creates a fallback readable store
 * @param {*} storeCandidate - Primary store candidate
 * @param {*} fallbackCandidate - Fallback store candidate
 * @param {*} fallback - Default fallback value
 * @returns {Object} Readable store
 */
export const chooseStore = (storeCandidate, fallbackCandidate, fallback = null) => {
  if (storeCandidate && typeof storeCandidate.subscribe === 'function') return storeCandidate;
  if (fallbackCandidate && typeof fallbackCandidate.subscribe === 'function') {
    return fallbackCandidate;
  }
  return readable(fallback, () => () => {});
};

/**
 * Chooses between two store candidates or creates a fallback writable store
 * @param {*} storeCandidate - Primary store candidate
 * @param {*} fallbackCandidate - Fallback store candidate
 * @param {*} fallback - Default fallback value
 * @returns {Object} Writable store
 */
export const chooseWritableStore = (storeCandidate, fallbackCandidate, fallback = null) => {
  if (storeCandidate && typeof storeCandidate.subscribe === 'function') return storeCandidate;
  if (fallbackCandidate && typeof fallbackCandidate.subscribe === 'function') {
    return fallbackCandidate;
  }
  return writable(fallback);
};

/**
 * One message among those of several accounts, which can share an id.
 * @param {Object} msg - Message object
 * @returns {string} Its account and id
 */
export const accountMessageKey = (msg) => `${accountOfMessage(msg).toLowerCase()}\u0000${msg?.id}`;

/**
 * Removes duplicate messages by account and ID
 * @param {Array} messages - Array of message objects
 * @returns {Array} Deduplicated array of messages
 */
export const dedupeMessages = (messages = []) => {
  const seen = new Set();
  return (messages || []).filter((msg) => {
    if (!msg?.id) return false;
    const key = accountMessageKey(msg);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * Resolves delete targets from items (handles conversations with multiple messages)
 * @param {Array} items - Array of items (messages or conversations)
 * @returns {Array} Flat array of message objects
 */
export const resolveDeleteTargets = (items = []) =>
  dedupeMessages(
    (items || []).flatMap((item) => {
      if (!item) return [];
      if (item.messages?.length) return item.messages;
      return [item];
    }),
  );

/**
 * What Delete acts on in the reader: the open message, or for an open
 * conversation the messages of it in the folder on screen. A conversation
 * also shows its copies from other folders (the reply in Sent), and the
 * newest of those is not the row the user chose: deleting it alone left
 * the message in the folder.
 *
 * Search results from several folders have no such folder. The whole row goes
 * then, as with its menu, except what is in Trash already: that would be
 * erased, unasked.
 *
 * @param {Object} options - Options object
 * @param {Object|null} options.conversation - The open conversation, if any
 * @param {Object|null} options.selectedMessage - Message the reader shows
 * @param {string} options.listFolder - Folder of the list ('' for several)
 * @param {Function} options.isInTrash - Whether a message is in Trash
 * @returns {Array} Flat array of message objects
 */
export const readerDeleteTargets = ({
  conversation = null,
  selectedMessage = null,
  listFolder = '',
  isInTrash = () => false,
}) => {
  const all = conversation?.messages || [];
  if (!listFolder && all.length) {
    const kept = all.filter((m) => !isInTrash(m));
    return dedupeMessages(kept.length ? kept : all);
  }
  const folder = String(listFolder || selectedMessage?.folder || '').toLowerCase();
  const inFolder = (m) => Boolean(folder && m && String(m.folder || '').toLowerCase() === folder);
  const here = all.filter(inFolder);
  if (here.length) return dedupeMessages(here);
  // (the conversation's messages are still loading: the row that was opened)
  if (inFolder(selectedMessage)) return [selectedMessage];
  const active = all[all.length - 1] || selectedMessage;
  return active ? [active] : [];
};

/**
 * The one message the reader's other actions (Archive, Move, Report spam,
 * labels) act on: the newest of the open conversation. Search results from
 * several folders also hold the user's own replies, which cannot be moved or
 * be spam, so there it is the newest one not in Sent, if any.
 *
 * @param {Object} options - Options object
 * @param {Object|null} options.conversation - The open conversation, if any
 * @param {Object|null} options.selectedMessage - Message the reader shows
 * @param {string} options.listFolder - Folder of the list ('' for several)
 * @param {Function} options.isInSent - Whether a message is in Sent
 * @returns {Object|null} The message
 */
export const readerActionTarget = ({
  conversation = null,
  selectedMessage = null,
  listFolder = '',
  isInSent = () => false,
}) => {
  const all = conversation?.messages || [];
  const received = listFolder ? [] : all.filter((m) => !isInSent(m));
  return received[received.length - 1] || all[all.length - 1] || selectedMessage;
};

/**
 * Returns the next candidate message/conversation for selection.
 *
 * Apple Mail-style smart direction: after deleting a message, if the item
 * below is read and the item above is unread, move UP instead of down.
 * This supports users who work from the bottom of their unread list upward
 * in chronological order.
 *
 * @param {Object} options - Options object
 * @param {Array} options.list - List of conversations or messages
 * @param {boolean} options.threadingEnabled - Whether threading is enabled
 * @param {Object} options.selectedConversation - Currently selected conversation
 * @param {Object} options.selectedMessage - Currently selected message
 * @param {string} options.advance - The reader_advance setting (auto, below, above, list)
 * @returns {Object|null} Next candidate item
 */
/**
 * The selected conversation, when it is the one the reader shows. The store
 * can open a message by itself (the first one after a folder reloads, say)
 * and set only the selected message, leaving the selected conversation on an
 * older thread. Actions on "the open message" then went to that thread.
 *
 * @param {Object|null} selectedConversation - Currently selected conversation
 * @param {Object|null} selectedMessage - Message the reader shows
 * @returns {Object|null} The conversation, or null when it is another thread
 */
export const openConversation = (selectedConversation, selectedMessage) => {
  if (!selectedConversation) return null;
  const openId = selectedMessage?.id;
  if (!openId) return selectedConversation;
  if (selectedConversation.id === openId) return selectedConversation;
  const members = [
    ...(selectedConversation.messages || []),
    ...(selectedConversation.previewMessages || []),
  ];
  if (!members.length) return selectedConversation;
  return members.some((m) => sameMessage(m, selectedMessage)) ? selectedConversation : null;
};

export const nextCandidate = ({
  list = [],
  threadingEnabled = false,
  selectedConversation = null,
  selectedMessage = null,
  advance = 'auto',
}) => {
  if (!list.length) return null;
  // The reader_advance setting: 'list' opens nothing.
  if (advance === 'list') return null;
  const conversation = openConversation(selectedConversation, selectedMessage);
  let idx = -1;
  if (threadingEnabled) {
    idx = conversation ? list.findIndex((item) => item.id === conversation.id) : -1;
    // No conversation for the open message: find the row that holds it.
    if (idx === -1 && selectedMessage?.id) {
      idx = list.findIndex(
        (item) =>
          sameMessage(item, selectedMessage) ||
          item.messages?.some?.((m) => sameMessage(m, selectedMessage)),
      );
    }
  } else {
    idx = list.findIndex((item) => sameMessage(item, selectedMessage));
  }
  if (idx === -1) return list[0] || null;

  const below = list[idx + 1] || null;
  const above = list[idx - 1] || null;

  // A fixed direction, falling back to the other side at the end of the list.
  if (advance === 'below') return below || above;
  if (advance === 'above') return above || below;

  // If there's nothing below, go above (or null)
  if (!below) return above;
  // If there's nothing above, go below
  if (!above) return below;

  // Smart direction: if below is read and above is unread, prefer above
  const belowIsUnread = below.hasUnread || below.is_unread;
  const aboveIsUnread = above.hasUnread || above.is_unread;
  if (!belowIsUnread && aboveIsUnread) return above;

  // Default: go below (standard behavior)
  return below;
};

/**
 * Folders shown in the folder list: the top level, and the folders whose
 * parents are all expanded. A parent that is not itself a folder (deleted
 * while its subfolders stayed, as IMAP keeps them, or never created) cannot
 * be expanded, so it does not hide the folders below it.
 *
 * @param {Array<{ path?: string, level?: number }>} folders
 * @param {Set<string>} expanded - paths of the expanded folders
 */
export const getVisibleFolders = (folders = [], expanded = new Set()) => {
  const paths = new Set(folders.map((folder) => folder?.path).filter(Boolean));
  return folders.filter((folder) => {
    if ((folder?.level || 0) === 0) return true;
    const parts = (folder?.path || '').split('/');
    for (let i = 1; i < parts.length; i++) {
      const parentPath = parts.slice(0, i).join('/');
      if (paths.has(parentPath) && !expanded.has(parentPath)) return false;
    }

    return true;
  });
};
