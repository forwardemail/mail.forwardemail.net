/**
 * The email a task was made from, and the link that opens it in the mailbox.
 *
 * A task keeps the folder and server id the message had when the task was
 * made, and its Message-ID. When the message has been moved since, the copy
 * on this device is searched by Message-ID for where it is now.
 */
import { db } from '../db';
import { bareMessageId, type TaskEmailLink } from './task-model';

type Row = Record<string, unknown>;

/** The Message-ID a message row carries, without angle brackets. */
export const messageIdOf = (row: Row | null | undefined): string =>
  bareMessageId(
    row?.message_id ?? row?.messageId ?? row?.header_message_id ?? row?.['Message-ID'] ?? '',
  );

/** The link a task keeps to the message on screen. */
export function emailLinkFor(message: Row): TaskEmailLink {
  const from = message.from;
  const fromText =
    typeof from === 'string'
      ? from
      : String(
          (from as Row | null)?.text ||
            (from as Row | null)?.name ||
            (from as Row | null)?.address ||
            '',
        );
  return {
    messageId: messageIdOf(message),
    folder: String(message.folder || message.folder_path || ''),
    id: String(message.id ?? ''),
    subject: String(message.subject || ''),
    from: fromText,
  };
}

const pathFor = (folder: string, id: string) =>
  `/mailbox#${encodeURIComponent(folder)}/${encodeURIComponent(id)}`;

/**
 * The mailbox path that opens the message, or '' when it is not on this
 * device and the task does not say where it was.
 */
export async function mailboxPathFor(account: string, link: TaskEmailLink): Promise<string> {
  const wanted = link.messageId.toLowerCase();
  if (link.id && link.folder) {
    // Still where it was when the task was made.
    try {
      const row = (await db.messages.where('[account+id]').equals([account, link.id]).first()) as
        Row | undefined;
      if (row && (!wanted || messageIdOf(row).toLowerCase() === wanted)) {
        return pathFor(String(row.folder || link.folder), link.id);
      }
    } catch {
      // Not readable here: fall through.
    }
  }
  if (wanted) {
    try {
      const found = (await db.messages
        .where('account')
        .equals(account)
        .filter((row: Row) => messageIdOf(row).toLowerCase() === wanted)
        .first()) as Row | undefined;
      if (found?.id != null) return pathFor(String(found.folder || 'INBOX'), String(found.id));
    } catch {
      // No copy on this device.
    }
  }
  return link.id && link.folder ? pathFor(link.folder, link.id) : '';
}
