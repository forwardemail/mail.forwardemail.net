/**
 * Which new arrivals get their bodies downloaded before anyone opens them.
 *
 * A new-mail event (WebSocket, push, or a custom server's IMAP IDLE) syncs
 * the folder's list. Without more, the message itself downloaded only when it
 * was opened, which on a window left in the background (another desktop) was
 * a wait of seconds after every notification. So the metadata pass an event
 * starts reports the unread messages it added, and their bodies follow.
 *
 * Mail in Spam, Trash, Sent and Drafts is left alone: it is rarely opened
 * straight away, and spam bodies would cost bandwidth for nothing.
 */

// Bodies one new-mail download takes. A burst of mail adds up across events
// until the download runs, and stops here.
export const NEW_MAIL_BODY_LIMIT = 20;

const SKIPPED_SPECIAL_USE = new Set(['\\Junk', '\\Trash', '\\Sent', '\\Drafts']);
const SKIPPED_NAMES = new Set([
  'JUNK',
  'SPAM',
  'TRASH',
  'BIN',
  'DELETED ITEMS',
  'DELETED MESSAGES',
  'SENT',
  'SENT ITEMS',
  'SENT MAIL',
  'DRAFTS',
]);

export interface FolderLike {
  path?: string;
  name?: string;
  specialUse?: string | null;
}

/** Whether new mail in this folder has its bodies downloaded ahead of a click. */
export function warmsNewMail(folderPath: string, folders: FolderLike[] = []): boolean {
  if (!folderPath) return false;
  const folder = folders.find((f) => (f.path || f.name) === folderPath);
  if (folder?.specialUse && SKIPPED_SPECIAL_USE.has(folder.specialUse)) return false;
  const leaf = folderPath.split(/[/.]/).pop() || folderPath;
  return !SKIPPED_NAMES.has(folderPath.toUpperCase()) && !SKIPPED_NAMES.has(leaf.toUpperCase());
}

/**
 * Ids still waiting to download, with newly reported ones added: newest
 * first, no repeats, at most NEW_MAIL_BODY_LIMIT.
 */
export function mergeNewMailIds(waiting: string[] = [], added: string[] = []): string[] {
  const out: string[] = [];
  for (const id of [...added, ...waiting]) {
    if (id && !out.includes(id)) out.push(id);
    if (out.length >= NEW_MAIL_BODY_LIMIT) break;
  }
  return out;
}
