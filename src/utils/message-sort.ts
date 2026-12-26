import { toDate } from './date.js';
import type { Message, Conversation } from '../types';
import { compareBy } from './sort-order';

type MessageLike = Partial<Message> & Record<string, unknown>;
type ConversationLike = Partial<Conversation> & Record<string, unknown>;

const normalizeSortDate = (value: unknown): number => {
  const parsed = toDate(value as Date | string | number | null | undefined);
  if (!parsed || !Number.isFinite(parsed.getTime())) return 0;
  return parsed.getTime();
};

const normalizeSortUid = (value: unknown): number | null => {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const getMessageUidValue = (msg: MessageLike | null | undefined): number | null =>
  normalizeSortUid(msg?.uid ?? msg?.Uid ?? msg?.id ?? msg?.message_id ?? msg?.messageId ?? null);

let lastMessageSortInput: MessageLike[] | null = null;
let lastMessageSortOrder: string | null = null;
let lastMessageSortResult: MessageLike[] | null = null;

/** 'newest', 'oldest', 'subject', 'sender' or another order of sort-order.ts. */
export type SortOrder = string;

const sortMessages = <T extends MessageLike>(list: T[] = [], order: SortOrder = 'newest'): T[] => {
  if (
    lastMessageSortInput === list &&
    lastMessageSortOrder === order &&
    lastMessageSortResult !== null
  ) {
    return lastMessageSortResult as T[];
  }

  const items = Array.isArray(list) ? [...list] : [];
  const dateValue = (msg: MessageLike): number =>
    normalizeSortDate(msg?.dateMs ?? msg?.date ?? msg?.Date);

  const sorted = items.sort(
    compareBy(order, dateValue, getMessageUidValue) as (a: T, b: T) => number,
  );

  lastMessageSortInput = list;
  lastMessageSortOrder = order;
  lastMessageSortResult = sorted;

  return sorted;
};

let lastConvSortInput: ConversationLike[] | null = null;
let lastConvSortOrder: string | null = null;
let lastConvSortResult: ConversationLike[] | null = null;

const sortConversations = <T extends ConversationLike>(
  list: T[] = [],
  order: SortOrder = 'newest',
): T[] => {
  if (lastConvSortInput === list && lastConvSortOrder === order && lastConvSortResult !== null) {
    return lastConvSortResult as T[];
  }

  const items = Array.isArray(list) ? [...list] : [];
  const convDate = (conv: ConversationLike): number =>
    normalizeSortDate(conv?.latestDate ?? conv?.date ?? conv?.Date);
  const convUid = (conv: ConversationLike): number | null =>
    normalizeSortUid(conv?.latestUid ?? conv?.uid ?? conv?.Uid ?? null);

  const sorted = items.sort(compareBy(order, convDate, convUid) as (a: T, b: T) => number);

  lastConvSortInput = list;
  lastConvSortOrder = order;
  lastConvSortResult = sorted;

  return sorted;
};

export { normalizeSortDate, normalizeSortUid, getMessageUidValue, sortMessages, sortConversations };
