/**
 * The label on a message whose AI reply draft still has to be read
 * ("human-review" unless the account renamed it). It comes off when the
 * reply is sent or the draft is thrown away.
 */
import { normalizeAccount } from '../account-scope';
import { db } from '../db';
import { canonicalizeLabelKeyword } from '../labels.js';
import { warn } from '../logger.ts';
import { queueMutation } from '../mutation-queue';
import { Local } from '../storage';
import { loadAiConfig } from './config';

type Message = Record<string, unknown>;
type Remover = (message: Message, label: string) => Promise<unknown>;

export const reviewLabelOf = (account: string | null | undefined): string =>
  canonicalizeLabelKeyword(loadAiConfig(account).reviewLabel);

export const awaitsReview = (
  message: Message | null | undefined,
  account: string | null | undefined,
): boolean =>
  Array.isArray(message?.labels) &&
  message.labels.map(canonicalizeLabelKeyword).includes(reviewLabelOf(account));

// The main window changes labels through its message list (mailboxActions.ts
// sets this). The desktop compose window has no list and leaves the change
// in the queue both windows share.
let remove: Remover | null = null;
export const setReviewLabelRemover = (remover: Remover | null): void => {
  remove = remover;
};

/** Take the review label off a message, if it has it. Never throws. */
export async function clearReviewLabel(
  messageId: string | null | undefined,
  { account }: { account?: string | null } = {},
): Promise<void> {
  if (!messageId) return;
  const owner = account || Local.get('email') || 'default';
  const id = String(messageId);
  try {
    const rows = db.messages.where('[account+id]').equals([owner, id]);
    const [row] = await rows.toArray();
    if (!row || !awaitsReview(row, owner)) return;
    const label = reviewLabelOf(owner);
    if (remove) {
      await remove({ ...row, account: row.account || normalizeAccount(owner) }, label);
      return;
    }
    const previousLabels = row.labels.map(canonicalizeLabelKeyword);
    const labels = previousLabels.filter((entry: string) => entry !== label);
    await rows.modify({ labels });
    await queueMutation(
      'label',
      { messageId: id, internalId: id, subject: row.subject, labels, previousLabels },
      { account: owner },
    );
  } catch (error) {
    warn('[ai] Could not take the review label off', error);
  }
}
