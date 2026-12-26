import { writable, derived } from 'svelte/store';
import type { Writable, Readable } from 'svelte/store';
import { throttledDerived } from '../utils/store-utils.ts';
import { createConversationGrouper } from '../utils/conversation-grouper.js';
import { sortConversations } from '../utils/message-sort';
import { filteredMessages, listOverride } from './messageStore';
import { sortOrder } from './viewStore';
import type { Conversation, Message } from '../types';

export const selectedConversationIds: Writable<string[]> = writable([]);
export const selectedConversationCount: Readable<number> = derived(
  selectedConversationIds,
  ($ids) => $ids.length,
);
export const replyTargets: Writable<Set<string>> = writable(new Set());
export const replyMessageIndex: Writable<Map<string, number>> = writable(new Map());

const groupConversations = createConversationGrouper();

/**
 * All inboxes: each account's mail is grouped by itself, as in its own
 * mailbox, and the conversations are then listed together. A conversation
 * is one account's: the same newsletter delivered to two accounts is two
 * rows. Its id names its account, so two accounts' conversations with the
 * same thread are told apart everywhere a row is checked or opened.
 */
const accountGroupers = new Map<string, ReturnType<typeof createConversationGrouper>>();
const noReplies = new Set<string>();
const noReplyIndex = new Map<string, number>();
function groupByAccount(rows: Message[], order: string): Conversation[] {
  const byAccount = new Map<string, Message[]>();
  for (const row of rows) {
    const account = String((row as { account?: string }).account || '');
    const list = byAccount.get(account);
    if (list) list.push(row);
    else byAccount.set(account, [row]);
  }
  for (const account of accountGroupers.keys()) {
    if (!byAccount.has(account)) accountGroupers.delete(account);
  }
  const all: Conversation[] = [];
  for (const [account, list] of byAccount) {
    let grouper = accountGroupers.get(account);
    if (!grouper) {
      grouper = createConversationGrouper({ account });
      accountGroupers.set(account, grouper);
    }
    all.push(...(grouper(list, order, noReplies, noReplyIndex) as Conversation[]));
  }
  return byAccount.size > 1 ? (sortConversations(all as never[], order) as Conversation[]) : all;
}

export const filteredConversations: Readable<Conversation[]> = throttledDerived(
  [filteredMessages, sortOrder, replyTargets, replyMessageIndex, listOverride],
  (values) => {
    const [$msgs, $sortOrder, $replyTargets, $replyMessageIndex, $override] = values as [
      Message[],
      string,
      Set<string>,
      Map<string, number>,
      Message[] | null,
    ];
    if ($override) return groupByAccount($msgs, $sortOrder);
    return groupConversations($msgs, $sortOrder, $replyTargets, $replyMessageIndex);
  },
  [] as Conversation[],
  32,
  { coalesce: true },
);
