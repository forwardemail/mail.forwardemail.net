/**
 * Gmail-style email threading utilities
 *
 * This module implements conversation grouping similar to Gmail:
 * 1. Primary grouping by the server's thread_id, then Message-ID, In-Reply-To,
 *    and References headers
 * 2. Deduplication by Message-ID
 * 3. Cross-folder threading (Inbox + Sent + Archive)
 */
import { extractEmail } from './address.js';
import type { Message } from '../types';

type MessageLike = Partial<Message> & {
  nodemailer?: {
    headers?: Record<string, string>;
    Headers?: Record<string, string>;
  };
  [key: string]: unknown;
};

export interface ConversationResult {
  id: string;
  messages: MessageLike[];
  subject: string;
  displaySubject: string;
  participants: string[];
  labels: string[];
  hasUnread: boolean;
  hasAttachment: boolean;
  hasReply: boolean;
  latestDate: Date | null;
  latestUid: number | null;
  messageCount: number;
  snippet: string;
  latestFrom: string;
}

interface ConversationAccumulator {
  id: string;
  messages: MessageLike[];
  subject: string;
  participants: Set<string>;
  labelsSet: Set<string>;
  hasUnread: boolean;
  hasAttachment: boolean;
  hasReply: boolean;
  latestDate: Date | null;
  latestUid: number | null;
  messageCount: number;
}

export interface TreeNode {
  message: MessageLike;
  children: TreeNode[];
  parent: TreeNode | null;
}

export interface ConversationTree {
  root: TreeNode[];
  messageMap: Map<string, TreeNode>;
}

export interface FlattenedMessage extends MessageLike {
  depth: number;
  hasChildren: boolean;
}

/**
 * Normalize a subject line for comparison
 * Removes Re:, Fwd:, etc. prefixes and extra whitespace
 */
// Reply/forward prefixes, localized, matched case-insensitively.
const SUBJECT_PREFIXES = [
  'Re:',
  'Fwd:',
  'FW:',
  'Forward:',
  'AW:', // German
  'SV:', // Swedish
  'VS:', // Norwegian
  'R:',
  'RIF:', // Italian
  'Enc:', // Spanish
  'Antw:', // Dutch
  'TR:', // Turkish
  'Ref:', // Reference
];
// Compiled once. Building a RegExp per prefix per subject on every call was
// the single largest cost of regrouping the conversation list: every star or
// read toggle re-normalized every subject on screen.
const SUBJECT_PREFIX_PATTERNS = SUBJECT_PREFIXES.map(
  (prefix) => new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`, 'i'),
);
const SUBJECT_BRACKET = /^\[[^\]]*\]\s*/;

// Results by raw subject. Grouping runs on every list change and the same
// subjects come back each time.
const normalizedSubjects = new Map<string, string>();
const NORMALIZED_SUBJECT_CACHE_MAX = 5000;

export function normalizeSubject(subject: string | null | undefined): string {
  if (!subject || typeof subject !== 'string') return '';

  const cached = normalizedSubjects.get(subject);
  if (cached !== undefined) return cached;

  let normalized = subject.trim();

  let changed = true;
  while (changed) {
    changed = false;
    const before = normalized;

    // Handle multiple prefixes like "Re: Re: Fwd:"
    for (const pattern of SUBJECT_PREFIX_PATTERNS) {
      normalized = normalized.replace(pattern, '');
    }

    // Remove brackets like [External], [SPAM], etc.
    normalized = normalized.replace(SUBJECT_BRACKET, '');

    // Trim whitespace
    normalized = normalized.trim();

    if (normalized !== before) {
      changed = true;
    }
  }

  // Normalize whitespace
  normalized = normalized.replace(/\s+/g, ' ').trim();

  if (normalizedSubjects.size >= NORMALIZED_SUBJECT_CACHE_MAX) normalizedSubjects.clear();
  normalizedSubjects.set(subject, normalized);
  return normalized;
}

/**
 * Parse References header into array of Message-IDs
 */
export function parseReferences(references: string | string[] | null | undefined): string[] {
  if (!references) return [];

  if (Array.isArray(references)) return references;

  if (typeof references !== 'string') return [];

  // References format: "<msg1@domain> <msg2@domain> <msg3@domain>"
  const matches = references.match(/<[^<>]+>/g);
  if (!matches) return [];

  return matches.map((ref) => ref.trim());
}

function getHeaderValue(message: MessageLike | null | undefined, key: string): string | null {
  if (!message || !key) return null;
  const headers = message.nodemailer?.headers || message.nodemailer?.Headers;
  if (!headers) return null;
  const lowerKey = String(key).toLowerCase();
  return (
    headers[lowerKey] ||
    headers[lowerKey.toUpperCase()] ||
    headers[key] ||
    headers[key.toLowerCase()] ||
    null
  );
}

function getMessageId(message: MessageLike | null | undefined): string | null {
  if (!message) return null;
  return (
    (message.message_id as string) ||
    (message.messageId as string) ||
    (message.header_message_id as string) ||
    (message.headerMessageId as string) ||
    (message['Message-ID'] as string) ||
    getHeaderValue(message, 'message-id') ||
    (message.id as string) ||
    null
  );
}

function getInReplyTo(message: MessageLike | null | undefined): string | null {
  if (!message) return null;
  return (
    (message.in_reply_to as string) ||
    (message.inReplyTo as string) ||
    (message['In-Reply-To'] as string) ||
    getHeaderValue(message, 'in-reply-to') ||
    null
  );
}

function getReferences(message: MessageLike | null | undefined): string[] {
  if (!message) return [];
  return parseReferences(
    (message.references as string) ||
      (message.References as string) ||
      getHeaderValue(message, 'references'),
  );
}

/**
 * The server's thread for a message (`thread_id` from the API). The server
 * puts a message in a thread when its normalized subject matches and its
 * Message-ID, In-Reply-To or References overlap the thread's, and that thread
 * is what IMAP clients like Thunderbird see. The lightweight list leaves out
 * In-Reply-To and References, so this is often the only way to tell that two
 * list rows belong together.
 */
function getThreadId(message: MessageLike | null | undefined): string | null {
  if (!message) return null;
  const value = message.thread_id ?? message.threadId;
  return value ? String(value) : null;
}

/**
 * Simple string hash function for generating conversation IDs
 */
const THREAD_ROOT_PREFIX = 'thr-';

function simpleHash(str: string | null | undefined): string {
  if (!str) return '0';

  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash; // Convert to 32-bit integer
  }

  return Math.abs(hash).toString(36);
}

/**
 * Generate a stable conversation ID from message headers
 */
export function getConversationId(message: MessageLike): string {
  const messageId = getMessageId(message);
  const inReplyTo = getInReplyTo(message);
  const references = getReferences(message);

  // 1. Use root of References chain (first/oldest message)
  if (references.length > 0) {
    return simpleHash(references[0]);
  }

  // 2. Use In-Reply-To
  if (inReplyTo) {
    return simpleHash(inReplyTo);
  }

  // 3. Use Message-ID itself (new conversation)
  if (messageId) {
    return simpleHash(messageId);
  }

  // Last resort: use message UID
  return simpleHash(
    (message.id as string) ||
      (message.uid as unknown as string) ||
      (message.Uid as string) ||
      String(Date.now()),
  );
}

const normalizeUidValue = (value: unknown): number | null => {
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

const normalizeSortDate = (value: unknown): number => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 0;
    return value < 10000000000 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
};

const getMessageUidValue = (message: MessageLike | null | undefined): number | null =>
  normalizeUidValue(
    message?.uid ??
      message?.Uid ??
      message?.id ??
      message?.message_id ??
      message?.messageId ??
      null,
  );

const getMessageDateValue = (message: MessageLike | null | undefined): number =>
  normalizeSortDate(message?.dateMs ?? message?.date ?? message?.Date ?? null);

/**
 * Group messages into conversations (two-pass algorithm for better threading)
 */
/**
 * True when the message has been replied to, from either the derived
 * `is_answered` style fields or the IMAP `\Answered` flag (case-insensitive).
 * Shared by conversation grouping and by the flat message-row indicator.
 */
export function hasAnsweredFlag(message: MessageLike | null | undefined): boolean {
  if (!message) return false;
  if (message.is_answered || message.is_replied || message.isAnswered || message.isReplied) {
    return true;
  }
  const rawFlags = (message.flags as string[]) || (message.Flags as string[]) || [];
  const flags = Array.isArray(rawFlags) ? rawFlags : [];
  return flags.some((flag) => String(flag).toLowerCase() === '\\answered');
}

export function groupIntoConversations(messages: MessageLike[]): ConversationResult[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    return [];
  }

  const messageIdToConvId = new Map<string, string>();
  const threadIdToConvId = new Map<string, string>();
  const conversationMap = new Map<string, ConversationAccumulator>();

  // A message can link to two conversations that were started apart, e.g.
  // an older cached row matched by headers and a lightweight row matched only
  // by thread_id. Those get merged, and the conversation seen first keeps its
  // id so a selected conversation stays selected.
  const parent = new Map<string, string>();
  const order = new Map<string, number>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  const track = (id: string) => {
    if (!parent.has(id)) {
      parent.set(id, id);
      order.set(id, order.size);
    }
  };
  // A conversation whose messages carry a server thread_id is named after that
  // thread, whichever message comes first. Named after the first message seen,
  // the id changed whenever a new reply arrived at the top of the list (list
  // rows have no References to point back at the root), so the open
  // conversation lost its highlight and its row was rebuilt.
  const isThreadRoot = (id: string) => id.startsWith(THREAD_ROOT_PREFIX);
  const union = (a: string, b: string) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA === rootB) return;
    const threadA = isThreadRoot(rootA);
    const threadB = isThreadRoot(rootB);
    const keepA = threadA !== threadB ? threadA : order.get(rootA)! <= order.get(rootB)!;
    if (keepA) parent.set(rootB, rootA);
    else parent.set(rootA, rootB);
  };

  // First pass: assign conversation IDs and build lookup map
  const assigned: Array<[MessageLike, string]> = [];
  for (const message of messages) {
    const messageId = getMessageId(message);
    const references = getReferences(message);
    const inReplyTo = getInReplyTo(message);
    const threadId = getThreadId(message);
    const threadRoot = threadId ? `${THREAD_ROOT_PREFIX}${simpleHash(threadId)}` : null;

    const known = [
      threadId ? threadIdToConvId.get(threadId) : undefined,
      inReplyTo ? messageIdToConvId.get(inReplyTo) : undefined,
      ...references.map((ref) => messageIdToConvId.get(ref)),
    ].filter((id): id is string => Boolean(id));

    let convId: string;
    if (known.length > 0) {
      // Joins a conversation already seen: same server thread, or a reply
      // to (or a reference of) a message already grouped.
      convId = known[0];
      for (const other of known.slice(1)) union(convId, other);
    } else if (threadRoot) {
      convId = threadRoot;
    } else if (references.length > 0) {
      convId = simpleHash(references[0]);
    } else if (inReplyTo) {
      convId = simpleHash(inReplyTo);
    } else {
      convId = simpleHash(
        messageId ||
          (message.id as string) ||
          (message.uid as unknown as string) ||
          String(Date.now()),
      );
    }
    track(convId);

    // Parents not seen yet point here too, so a parent that arrives later
    // (or a sibling replying to the same parent) joins this conversation.
    for (const parentId of [inReplyTo, ...references]) {
      if (parentId && !messageIdToConvId.has(parentId)) messageIdToConvId.set(parentId, convId);
    }

    if (messageId) {
      const previous = messageIdToConvId.get(messageId);
      if (previous) union(previous, convId);
      else messageIdToConvId.set(messageId, convId);
    }
    if (threadId && threadRoot) {
      track(threadRoot);
      union(threadRoot, convId);
      if (!threadIdToConvId.has(threadId)) threadIdToConvId.set(threadId, threadRoot);
    }
    assigned.push([message, convId]);
  }

  for (const [message, assignedId] of assigned) {
    const convId = find(assignedId);

    if (!conversationMap.has(convId)) {
      conversationMap.set(convId, {
        id: convId,
        messages: [],
        subject: normalizeSubject((message.subject as string) || (message.Subject as string) || ''),
        participants: new Set(),
        labelsSet: new Set(),
        hasUnread: false,
        hasAttachment: false,
        hasReply: false,
        latestDate: null,
        latestUid: null,
        messageCount: 0,
      });
    }

    const conversation = conversationMap.get(convId)!;
    conversation.messages.push(message);
    conversation.messageCount++;

    const rawLabels: unknown =
      (message.labels as string[]) ||
      (message.label_ids as string[]) ||
      (message.labelIds as string[]) ||
      [];
    const labels = Array.isArray(rawLabels)
      ? rawLabels
      : typeof rawLabels === 'string'
        ? rawLabels.split(',').map((l: string) => l.trim())
        : [];
    labels.filter(Boolean).forEach((lbl) => conversation.labelsSet.add(String(lbl)));

    const from = extractEmail((message.from as string) || (message.From as string));
    if (from) conversation.participants.add(from);

    if (message.is_unread) {
      conversation.hasUnread = true;
    }

    // Only use the \Answered IMAP flag (set on messages the user replied to).
    // Generic In-Reply-To/References headers fire for every reply in a thread
    // (including from other people), so we don't use those here.
    // The conversation-grouper also augments hasReply via the replyTargets
    // index built from Sent folder messages.
    if (hasAnsweredFlag(message)) {
      conversation.hasReply = true;
    }

    if (
      message.has_attachment === true ||
      (message.has_attachment as unknown) === 1 ||
      (message.has_attachment as unknown) === '1' ||
      (Array.isArray(message.attachments) && message.attachments.length > 0)
    ) {
      conversation.hasAttachment = true;
    }

    // Skip messages with no usable date rather than falling back to epoch (1970)
    const dateValue =
      (message.dateMs as number) || (message.date as number) || (message.Date as number);
    if (dateValue) {
      const messageDate = new Date(dateValue);
      if (
        Number.isFinite(messageDate.getTime()) &&
        (!conversation.latestDate || messageDate > conversation.latestDate)
      ) {
        conversation.latestDate = messageDate;
      }
    }

    const messageUid = getMessageUidValue(message);
    if (
      messageUid != null &&
      (conversation.latestUid == null || messageUid > conversation.latestUid)
    ) {
      conversation.latestUid = messageUid;
    }
  }

  // Last pass: sort messages within each conversation
  const results: ConversationResult[] = [];

  for (const conversation of conversationMap.values()) {
    conversation.messages.sort((a, b) => {
      const dateA = getMessageDateValue(a);
      const dateB = getMessageDateValue(b);
      if (dateA !== dateB) return dateA - dateB;
      const aUid = getMessageUidValue(a);
      const bUid = getMessageUidValue(b);
      if (aUid != null && bUid != null) return aUid - bUid;
      if (aUid != null) return -1;
      if (bUid != null) return 1;
      return 0;
    });

    const messageWithSubject = conversation.messages.find((m) => m.subject || m.Subject);
    const displaySubject = messageWithSubject
      ? (messageWithSubject.subject as string) || (messageWithSubject.Subject as string)
      : '(No subject)';

    const latestMessage = conversation.messages[conversation.messages.length - 1];
    const snippet = (latestMessage.snippet as string) || (latestMessage.preview as string) || '';
    const fromValue = (latestMessage.from as string) || (latestMessage.From as string) || '';
    const latestFrom = fromValue && fromValue.trim() ? fromValue : '';

    results.push({
      id: conversation.id,
      messages: conversation.messages,
      subject: conversation.subject,
      displaySubject,
      participants: Array.from(conversation.participants),
      labels: Array.from(conversation.labelsSet),
      hasUnread: conversation.hasUnread,
      hasAttachment: conversation.hasAttachment,
      hasReply: conversation.hasReply,
      latestDate: conversation.latestDate,
      latestUid: conversation.latestUid,
      messageCount: conversation.messageCount,
      snippet,
      latestFrom,
    });
  }

  // Sort conversations by latest date
  results.sort((a, b) => {
    const aDate = normalizeSortDate(a.latestDate);
    const bDate = normalizeSortDate(b.latestDate);
    if (aDate !== bDate) return bDate - aDate;
    const aUid = normalizeUidValue(a.latestUid);
    const bUid = normalizeUidValue(b.latestUid);
    if (aUid != null && bUid != null) return bUid - aUid;
    if (aUid != null) return -1;
    if (bUid != null) return 1;
    return 0;
  });

  return results;
}

/**
 * Deduplicate messages by unique server ID (uid/id).
 * Falls back to Message-ID + folder to avoid collapsing forwarded emails
 * that share the same Message-ID header but are distinct messages.
 */
export function deduplicateMessages(messages: MessageLike[]): MessageLike[] {
  if (!Array.isArray(messages)) return [];

  const seen = new Set<string>();
  const unique: MessageLike[] = [];

  for (const message of messages) {
    // Prefer server-assigned unique ID — distinct per message per folder
    const uid = message?.uid ?? message?.Uid ?? message?.id;
    const folder = message?.folder ?? message?.Folder ?? '';
    let key: string | null = null;

    if (uid != null) {
      key = `${folder}:${uid}`;
    } else {
      // Fallback: Message-ID + folder so forwarded copies aren't collapsed
      const messageId = getMessageId(message);
      if (messageId) {
        key = `${folder}:${messageId}`;
      }
    }

    if (!key) {
      unique.push(message);
      continue;
    }

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    unique.push(message);
  }

  return unique;
}

/**
 * Build a conversation tree structure (for nested display)
 */
export function buildConversationTree(messages: MessageLike[]): ConversationTree {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { root: [], messageMap: new Map() };
  }

  const messageMap = new Map<string, TreeNode>();
  const root: TreeNode[] = [];

  // First pass: create nodes
  for (const message of messages) {
    const node: TreeNode = {
      message,
      children: [],
      parent: null,
    };

    const messageId = getMessageId(message);
    if (messageId) {
      messageMap.set(messageId, node);
    }
  }

  // Second pass: build tree
  for (const message of messages) {
    const messageId = getMessageId(message);
    if (!messageId) continue;

    const node = messageMap.get(messageId);
    if (!node) continue;

    const inReplyTo = getInReplyTo(message);

    if (inReplyTo) {
      const parentNode = messageMap.get(inReplyTo);
      if (parentNode) {
        node.parent = parentNode;
        parentNode.children.push(node);
      } else {
        root.push(node);
      }
    } else {
      root.push(node);
    }
  }

  return { root, messageMap };
}

/**
 * Flatten a conversation tree for display
 */
export function flattenConversationTree(tree: ConversationTree): FlattenedMessage[] {
  const flattened: FlattenedMessage[] = [];

  function traverse(node: TreeNode, depth: number = 0): void {
    flattened.push({
      ...node.message,
      depth,
      hasChildren: node.children.length > 0,
    });

    for (const child of node.children) {
      traverse(child, depth + 1);
    }
  }

  for (const rootNode of tree.root) {
    traverse(rootNode);
  }

  return flattened;
}
