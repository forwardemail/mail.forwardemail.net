/**
 * Making a change the chat suggested, once the user has confirmed it on its
 * card. The change goes through the same mailbox actions the app's own
 * buttons use (optimistic, queued when offline, with undo where they offer
 * it), never through anything the model could call.
 *
 * The mailbox actions work on the account on screen, so a change suggested
 * in one account's conversation is refused while another account is shown.
 * Only the ids on the card are read again from this device; any that are
 * gone (moved or deleted since) are counted as not changed.
 */
import { db } from '../db';
import { activeAccount, sameAccount } from '../account-scope';
import { mailboxStore } from '../../stores/mailboxStore';
import { toggleRead } from '../../stores/mailboxActions';
import { i18n } from '../i18n';
import { aiText } from './client';
import type { ChatProposal } from './tools';

type Row = Record<string, unknown>;

export async function runChatAction(
  account: string,
  action: ChatProposal,
): Promise<{ done: number; failed: number; message?: string }> {
  if (!sameAccount(account, activeAccount())) {
    return {
      done: 0,
      failed: action.ids.length,
      message: aiText('chat.switchAccount', { account }),
    };
  }
  const rows: Row[] = [];
  for (const id of action.ids) {
    const row = (await db.messages.get([account, id])) as Row | undefined;
    if (row) rows.push(row);
  }
  const missing = action.ids.length - rows.length;
  if (!rows.length) return { done: 0, failed: missing };

  if (action.action === 'mark_read') {
    let done = 0;
    for (const row of rows) {
      // Already read counts as done: that is what was asked.
      if (row.is_unread) await toggleRead(row);
      done += 1;
    }
    return { done, failed: missing };
  }

  const target =
    action.action === 'archive'
      ? mailboxStore.actions.getArchiveFolderPath()
      : String(action.folder || '');
  if (!target) return { done: 0, failed: action.ids.length, message: aiText('chat.noMoveFolder') };
  const result = await mailboxStore.actions.bulkMoveMessages(rows, target, {
    demoAction: i18n.t(action.action === 'archive' ? 'actions.archive' : 'actions.move'),
  });
  // Messages already in that folder are left where they are, which is what was asked.
  const already = rows.filter((row) => row.folder === target).length;
  return {
    done: (Number(result?.success) || 0) + already,
    failed: missing + (Number(result?.failed) || 0),
  };
}
