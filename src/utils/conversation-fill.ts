import { getMailBackend } from '../backends';
import type { Message } from '../types';
import { normalizeMessageForCache } from './sync-helpers';
import { deduplicateMessages, groupIntoConversations, normalizeSubject } from './threading';

/**
 * The whole of a conversation, for the reader. The list holds only the pages
 * loaded so far, so a long thread showed only the messages on them. This asks
 * the server for the rest (by its subject, in the folder, a page at a time)
 * and keeps those the threading puts in the same conversation. Best effort:
 * on any failure it gives back what it has.
 */
export async function loadWholeConversation(
  known: Message[],
  {
    account,
    folder,
    isCurrent = () => true,
  }: { account: string; folder: string; isCurrent?: () => boolean },
): Promise<Message[]> {
  const first = known?.[0] as (Message & { subject?: string }) | undefined;
  const subject = normalizeSubject(first?.subject || '');
  const backend = getMailBackend(account);
  if (!first || !subject || !folder || !backend) return known;
  const PAGE = 100;
  const MAX_PAGES = 20;
  const fetched: Message[] = [];
  try {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const response = await backend.requestMessageList(
        { folder, subject, page, limit: PAGE },
        { perfLabel: 'conversation.fill' },
      );
      if (!isCurrent()) return known;
      const rows = Array.isArray(response) ? response : response?.data || response?.messages || [];
      for (const row of rows) {
        const msg = normalizeMessageForCache(row as never, folder, account) as unknown as Message;
        if (msg?.id) fetched.push(msg);
      }
      if (rows.length < PAGE) break;
    }
  } catch {
    // keep what came back
  }
  if (!fetched.length) return known;
  const ids = new Set(known.map((m) => String(m.id)));
  const groups = groupIntoConversations([
    ...known,
    ...fetched.filter((m) => !ids.has(String(m.id))),
  ] as never);
  const mine = groups.find((g) =>
    (g.messages as Message[]).some((m) => String(m.id) === String(first.id)),
  );
  if (!mine) return known;
  return deduplicateMessages(mine.messages as never).sort(
    (a, b) =>
      Number((a as Message).dateMs ?? Date.parse(String((a as Message).date)) ?? 0) -
      Number((b as Message).dateMs ?? Date.parse(String((b as Message).date)) ?? 0),
  ) as unknown as Message[];
}
