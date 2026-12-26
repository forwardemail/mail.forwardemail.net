import { Local } from './storage.js';
import {
  extractAddressList,
  displayAddresses,
  toDisplayAddress,
  type AddressObject,
} from './address.js';
import { decodeMimeHeader } from './mime-utils.js';
import { isHiddenLabel } from './label-filters';
import { decodeLabelBuffer } from '../workers/sync-pure';
import type { Message, MessageBody } from '../types';

type RawMessage = Record<string, unknown> & {
  nodemailer?: {
    headers?: Record<string, string>;
    Headers?: Record<string, string>;
    from?: AddressObject;
    textAsHtml?: string;
    text?: string;
    html?: string;
  };
};

/**
 * Strip HTML tags, style/script blocks, and HTML entities from a string,
 * then collapse whitespace and truncate to produce a clean plaintext snippet.
 * Any sender can write what this reads, so no pattern may scan to the end of
 * the text again from every "<": a tag stops at the next "<", and a style or
 * script block that never closes runs to the end once.
 */
function stripHtmlToPlaintext(html: string, maxLen = 160): string {
  if (!html) return '';
  const cleaned = String(html)
    .replace(/<style[^<>]*>[\s\S]*?(?:<\/style>|$)/gi, ' ')
    .replace(/<script[^<>]*>[\s\S]*?(?:<\/script>|$)/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?(p|div|li|tr|td|th|h[1-6]|blockquote|pre)[^<>]*>/gi, ' ')
    .replace(/<[^<>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#039;/gi, "'")
    .replace(/&[#\w]+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export const accountKey = (account?: string | null): string =>
  account || Local.get('email') || 'default';

const LABEL_FIELD_KEYS = [
  'labels',
  'label_ids',
  'labelIds',
  'Labels',
  'tags',
  'Tags',
  'LabelIds',
  'keywords',
  'Keywords',
  'keyword',
];

export function hasLabelData(raw: Record<string, unknown> = {}): boolean {
  if (!raw || typeof raw !== 'object') return false;
  return LABEL_FIELD_KEYS.some(
    (key) => Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined,
  );
}

const isDebugFromField = (): boolean => {
  try {
    return Local.get('debug_perf') === '1' || Local.get('debug_from_field') === '1';
  } catch {
    return false;
  }
};

/**
 * Last-resort derivation of *some* from-string when all the structured
 * sources (From, nodemailer.from, headers, envelope, Sender) come back
 * empty. Better to render "via example.com" than an empty cell — and far
 * better than persisting `''` which we can't distinguish from "never
 * fetched" later.
 *
 * Probes (in order):
 *   - Return-Path: header (set by every receiving MTA)
 *   - nodemailer.envelope.from / msg.envelope.from
 *   - Message-ID's domain (extract the @host part of a stored message_id)
 */
function deriveFromFallback(raw: RawMessage): string {
  const headers =
    (raw.nodemailer?.headers as Record<string, string> | undefined) ||
    (raw.nodemailer?.Headers as Record<string, string> | undefined) ||
    {};
  const probeHeader = (name: string): string => {
    const lower = name.toLowerCase();
    const direct = headers[name] || headers[lower];
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    const matchKey = Object.keys(headers).find((key) => key.toLowerCase() === lower);
    if (matchKey && typeof headers[matchKey] === 'string') return headers[matchKey].trim();
    return '';
  };

  const returnPath = probeHeader('Return-Path');
  if (returnPath) {
    const stripped = returnPath.replace(/^<|>$/g, '').trim();
    if (stripped) return stripped;
  }

  const envFrom =
    (raw.nodemailer as { envelope?: { from?: string } } | undefined)?.envelope?.from ||
    (raw.envelope as { from?: string } | undefined)?.from;
  if (typeof envFrom === 'string' && envFrom.trim()) return envFrom.trim();

  const messageId =
    (raw.message_id as string) ||
    (raw.MessageId as string) ||
    (raw['Message-ID'] as string) ||
    headers['message-id'] ||
    headers['Message-ID'] ||
    '';
  if (typeof messageId === 'string') {
    const match = messageId.match(/@([^>\s]+)/);
    if (match?.[1]) return `<unknown@${match[1].trim()}>`;
  }

  return '';
}

export function extractFromField(raw: RawMessage): string {
  const parsedList = extractAddressList(raw as never, 'from');
  const parsedDisplay = displayAddresses(parsedList).join(', ');
  if (parsedDisplay) {
    return parsedDisplay;
  }

  const fromVal =
    (raw.From as AddressObject) || (raw.from as AddressObject) || raw.nodemailer?.from;

  let primary = '';
  if (!fromVal) {
    const senderDisplay = toDisplayAddress(raw.sender as AddressObject);
    primary = senderDisplay || (typeof raw.sender === 'string' ? raw.sender : '');
  } else if (Array.isArray(fromVal)) {
    primary = displayAddresses(fromVal).join(', ');
  } else if (
    typeof fromVal === 'object' &&
    Array.isArray((fromVal as { value?: unknown[] }).value)
  ) {
    primary = displayAddresses((fromVal as { value: AddressObject[] }).value).join(', ');
  }
  if (!primary) {
    primary = toDisplayAddress(fromVal) || '';
  }
  if (primary) return primary;

  const fallback = deriveFromFallback(raw);
  if (fallback) return fallback;

  if (isDebugFromField()) {
    console.warn('[sync-helpers] extractFromField: no from derivable', {
      id: raw.id || raw.Id || raw.uid || raw.Uid,
      keys: Object.keys(raw || {}),
      nodemailerKeys: raw.nodemailer ? Object.keys(raw.nodemailer) : null,
      headerKeys: raw.nodemailer?.headers ? Object.keys(raw.nodemailer.headers) : null,
    });
  }

  return '';
}

export function extractRecipientsField(raw: RawMessage, field: string = 'to'): string {
  const parsedList = extractAddressList(raw as never, field);
  const parsedDisplay = displayAddresses(parsedList).join(', ');
  if (parsedDisplay) {
    return parsedDisplay;
  }

  const fieldVal =
    (raw[field] as AddressObject) ||
    (raw[field.charAt(0).toUpperCase() + field.slice(1)] as AddressObject) ||
    ((raw.nodemailer as Record<string, unknown>)?.[field] as AddressObject);

  if (!fieldVal) {
    return '';
  }

  if (typeof fieldVal === 'string') {
    return toDisplayAddress(fieldVal);
  }

  if (Array.isArray(fieldVal)) {
    return displayAddresses(fieldVal).join(', ');
  }

  if (typeof fieldVal === 'object') {
    if ((fieldVal as { text?: string }).text) {
      return toDisplayAddress((fieldVal as { text: string }).text);
    }
    if (Array.isArray((fieldVal as { value?: unknown[] }).value)) {
      return displayAddresses((fieldVal as { value: AddressObject[] }).value).join(', ');
    }
  }

  return toDisplayAddress(fieldVal) || '';
}

interface LabelLike {
  id?: string;
  Id?: string;
  keyword?: string;
  value?: string;
  name?: string;
  label?: string;
}

/**
 * True when the flags mark a message \Deleted (IMAP STORE +FLAGS \Deleted
 * before EXPUNGE). Such a message is hidden and not counted as unread, as
 * Apple Mail does, so a client that deletes by flagging first (Thunderbird)
 * shows the delete at once.
 */
export function hasDeletedFlag(flags: unknown): boolean {
  return Array.isArray(flags) && flags.some((flag) => String(flag).toLowerCase() === '\\deleted');
}

/**
 * A message's time in milliseconds, from whichever date field the API sent,
 * or 0 when there is none. The API's message list carries internal_date and
 * header_date rather than date, so every path that shows API rows (the inbox
 * load and server search alike) must read them in this order.
 */
export function messageDateMs(raw: Record<string, unknown>): number {
  const dateVal =
    (raw.internal_date as string) ||
    (raw.date as string | number) ||
    (raw.Date as string | number) ||
    (raw.header_date as string) ||
    (raw.created_at as string | number) ||
    (raw.received_at as string);
  const parsedDate = dateVal ? new Date(dateVal) : null;
  return parsedDate && Number.isFinite(parsedDate.getTime()) ? parsedDate.getTime() : 0;
}

export function normalizeMessageForCache(
  raw: RawMessage = {},
  folder?: string,
  account: string = accountKey(),
): Message {
  const flags = Array.isArray(raw.flags) ? (raw.flags as string[]) : [];
  const nodemailerHeaders =
    raw.nodemailer?.headers || raw.nodemailer?.Headers || ({} as Record<string, string>);
  const headerMessageId =
    (raw.header_message_id as string) ||
    (raw.headerMessageId as string) ||
    nodemailerHeaders['message-id'] ||
    nodemailerHeaders['Message-ID'] ||
    null;
  const inReplyToHeader =
    (raw.in_reply_to as string) ||
    (raw.inReplyTo as string) ||
    (raw['In-Reply-To'] as string) ||
    nodemailerHeaders['in-reply-to'] ||
    nodemailerHeaders['In-Reply-To'] ||
    null;
  const referencesHeader =
    (raw.references as string) ||
    (raw.References as string) ||
    nodemailerHeaders.references ||
    nodemailerHeaders.References ||
    null;
  // Only use server-assigned identifiers for the record ID.
  // Email headers (message_id, header_message_id) must NOT be used here —
  // forwarded emails and replies can share the same Message-ID header,
  // causing distinct messages to collide and overwrite each other in IDB.
  const apiId = (raw.id as string) || (raw.Id as string);
  const uid = (raw.Uid as number) || (raw.uid as number) || null;
  // Prefer internal_date — the IMAP INTERNALDATE / true server receive time.
  // It is reliable for both display and sort (server-assigned, not subject to
  // sender clock skew). created_at is the DB record's INSERT time, NOT the
  // message's receive time: the backend builds each per-mailbox SQLite store
  // lazily, so on a fresh sync every created_at ≈ the moment of sync — which is
  // exactly the "every email arrived at the moment of sync" bug. Keep created_at
  // only as a last resort. Never fall back to Date.now() (dateMs stays 0 when a
  // date is truly absent; the UI must not stamp the sync time).
  const dateMs = messageDateMs(raw);
  const subject = decodeMimeHeader(
    (raw.Subject as string) || (raw.subject as string) || '(No subject)',
  );
  const rawLabels =
    (raw.labels as unknown[]) ||
    (raw.label_ids as unknown[]) ||
    (raw.labelIds as unknown[]) ||
    (raw.Labels as unknown[]) ||
    (raw.tags as unknown[]) ||
    (raw.Tags as unknown[]) ||
    (raw.LabelIds as unknown[]) ||
    (raw.keywords as unknown) ||
    (raw.Keywords as unknown) ||
    (raw.keyword as unknown) ||
    [];

  const normalizeLabel = (label: unknown): string => {
    const normalized = String(label ?? '').trim();
    if (!normalized || /^\[\s*\]$/.test(normalized)) return '';
    return normalized;
  };

  // Defensive: the list/folders endpoint can return `labels` as a serialized
  // Buffer ({type:"Buffer", data:[...]}) instead of the decoded array the
  // detail endpoint returns. Decode it first so the real label isn't mangled
  // into the object's keys ("type","data") by the Object.entries branch below
  // (or dropped). STOPGAP until the API returns a string array consistently.
  const bufferLabels = decodeLabelBuffer(rawLabels);
  const extractedLabels = bufferLabels
    ? bufferLabels.map((l) => normalizeLabel(l)).filter(Boolean)
    : Array.isArray(rawLabels)
      ? rawLabels
          .map((l) => {
            if (typeof l === 'string') return normalizeLabel(l);
            if (typeof l === 'number') return normalizeLabel(String(l));
            if (l && typeof l === 'object') {
              const lObj = l as LabelLike;
              return normalizeLabel(
                lObj.id || lObj.Id || lObj.keyword || lObj.value || lObj.name || lObj.label || '',
              );
            }
            return '';
          })
          .filter(Boolean)
      : typeof rawLabels === 'string'
        ? (rawLabels as string)
            .split(',')
            .map((l: string) => normalizeLabel(l))
            .filter(Boolean)
        : rawLabels && typeof rawLabels === 'object'
          ? Object.entries(rawLabels as Record<string, unknown>)
              .filter(
                ([, enabled]) => enabled !== false && enabled !== null && enabled !== undefined,
              )
              .map(([label]) => normalizeLabel(label))
              .filter(Boolean)
          : [];
  const labels = extractedLabels.filter((l) => !isHiddenLabel(l));

  const isUnreadRaw =
    Array.isArray(flags) && flags.length
      ? !flags.includes('\\Seen')
      : ((raw.is_unread as boolean) ??
        (raw.isUnread as boolean) ??
        (raw.IsUnread as boolean) ??
        true);
  const isUnread = typeof isUnreadRaw === 'boolean' ? isUnreadRaw : Boolean(isUnreadRaw);

  const toField = extractRecipientsField(raw, 'to');
  const ccField = extractRecipientsField(raw, 'cc');
  const bccField = extractRecipientsField(raw, 'bcc');
  const replyToField = extractRecipientsField(raw, 'replyTo');

  return {
    id: (apiId || (uid != null ? String(uid) : null) || headerMessageId) as string,
    account,
    folder:
      (raw.folder_path as string) || (raw.folder as string) || (raw.path as string) || folder || '',
    folder_id:
      (raw.folder_id as string) || (raw.folderId as string) || (raw.FolderId as string) || null,
    date: dateMs,
    dateMs,
    from: extractFromField(raw),
    to: toField || undefined,
    cc: ccField || undefined,
    bcc: bccField || undefined,
    reply_to: replyToField || null,
    subject,
    snippet: (() => {
      // Prefer pre-computed plaintext sources first
      const plain =
        (raw.Plain as string) ||
        (raw.snippet as string) ||
        (raw.preview as string) ||
        (raw.text as string) ||
        raw.nodemailer?.text ||
        '';
      if (plain) return stripHtmlToPlaintext(plain);
      // Fall back to HTML body sources, stripping tags
      const html =
        (raw.textAsHtml as string) ||
        raw.nodemailer?.textAsHtml ||
        (raw.html as string) ||
        raw.nodemailer?.html ||
        '';
      return stripHtmlToPlaintext(html);
    })(),
    flags,
    is_unread: isUnread,
    is_unread_index: isUnread && !hasDeletedFlag(flags) ? 1 : 0,
    is_starred: Boolean(raw.is_flagged) || Boolean(raw.is_starred) || flags.includes('\\Flagged'),
    is_flagged: Boolean(raw.is_flagged) || Boolean(raw.is_starred) || flags.includes('\\Flagged'),
    // Derived like is_starred so the reply indicator and the optimistic flag
    // tracker can compare a server record to the optimistic state directly.
    is_answered:
      Boolean(raw.is_answered) ||
      Boolean(raw.is_replied) ||
      flags.some((flag) => String(flag).toLowerCase() === '\\answered'),
    has_attachment: (() => {
      const fromFlag = Boolean(raw.has_attachment || raw.hasAttachments);
      const fromArray = Array.isArray(raw.attachments) && (raw.attachments as unknown[]).length > 0;
      return fromFlag || fromArray;
    })(),
    size: Number(raw.size ?? raw.Size) || undefined,
    modseq: (raw.modseq as string) || (raw.ModSeq as string) || (raw.modSeq as string) || null,
    message_id:
      (raw.MessageId as string) ||
      (raw.message_id as string) ||
      (raw['Message-ID'] as string) ||
      headerMessageId ||
      apiId,
    root_id: (raw.root_id as string) || (raw.rootId as string) || null,
    thread_id:
      (raw.thread_id as string) ||
      (raw.threadId as string) ||
      (raw.thread as string) ||
      (raw.root_id as string) ||
      null,
    uid: uid || null,
    header_message_id: headerMessageId,
    in_reply_to: inReplyToHeader || null,
    references: referencesHeader || null,
    labels,
    bodyIndexed: false,
    updatedAt: Date.now(),
  };
}

interface MergeResult {
  record: Partial<Message>;
  changed: boolean;
}

/**
 * A read, star or answered change made on this device that the server may not
 * have applied yet. Same shape as the main thread's pending flag tracker
 * (optimistic-trackers.ts), without its timestamp.
 */
export interface PendingFlagChange {
  is_unread?: boolean;
  is_starred?: boolean;
  is_answered?: boolean;
  flags?: string[];
  labels?: string[];
}

const withFlag = (flags: string[], flag: string, on: boolean): string[] => {
  const rest = flags.filter((f) => String(f).toLowerCase() !== flag.toLowerCase());
  return on ? [...rest, flag] : rest;
};

/**
 * Lay a pending local change over a server record. A list response can
 * predate the change, so for the fields the change covers the local value
 * stands until the server reports it (the main thread drops the pending entry
 * once it does). The flag list is kept consistent with those fields.
 */
export function applyPendingFlagChange(
  incoming: Partial<Message>,
  pending: PendingFlagChange | null | undefined,
): Partial<Message> {
  if (!pending) return incoming;
  let flags = Array.isArray(pending.flags)
    ? [...pending.flags]
    : Array.isArray(incoming.flags)
      ? [...incoming.flags]
      : undefined;
  const next: Partial<Message> = { ...incoming };
  if (typeof pending.is_unread === 'boolean') {
    next.is_unread = pending.is_unread;
    if (flags) flags = withFlag(flags, '\\Seen', !pending.is_unread);
  }
  if (typeof pending.is_starred === 'boolean') {
    next.is_starred = pending.is_starred;
    next.is_flagged = pending.is_starred;
    if (flags) flags = withFlag(flags, '\\Flagged', pending.is_starred);
  }
  if (typeof pending.is_answered === 'boolean') {
    next.is_answered = pending.is_answered;
    if (flags) flags = withFlag(flags, '\\Answered', pending.is_answered);
  }
  if (flags) next.flags = flags;
  // A label change still on its way: the server's copy predates it, and
  // writing that one let a sync put the old labels back in the cache.
  if (Array.isArray(pending.labels)) next.labels = [...pending.labels];
  return next;
}

export function mergeFlagsAndMetadata(
  existing: Partial<Message> = {},
  serverRecord: Partial<Message> = {},
  pending: PendingFlagChange | null = null,
): MergeResult {
  const incoming = applyPendingFlagChange(serverRecord, pending);
  const next = { ...existing };
  let changed = false;

  const nextFlags = Array.isArray(incoming.flags) ? incoming.flags : existing.flags || [];
  const existingFlags = existing.flags || [];
  // Compare the flag *set*, not its order. The server frequently returns the
  // same flags in a different order; treating that as a change would bump
  // updatedAt, rewrite the record, re-index search, and re-render the row on
  // every sync for no reason.
  if (JSON.stringify([...nextFlags].sort()) !== JSON.stringify([...existingFlags].sort())) {
    next.flags = nextFlags;
    changed = true;
  }

  const nextUnread = incoming.is_unread ?? existing.is_unread;
  const normalizedUnread = typeof nextUnread === 'boolean' ? nextUnread : Boolean(nextUnread);
  const nextUnreadIndex = normalizedUnread && !hasDeletedFlag(nextFlags) ? 1 : 0;
  const existingUnreadIndex = existing.is_unread_index ?? (existing.is_unread ? 1 : 0);
  if (normalizedUnread !== existing.is_unread || nextUnreadIndex !== existingUnreadIndex) {
    next.is_unread = normalizedUnread;
    next.is_unread_index = nextUnreadIndex;
    changed = true;
  }

  const nextStarred = incoming.is_starred ?? existing.is_starred;
  if (nextStarred !== existing.is_starred) {
    next.is_starred = nextStarred;
    changed = true;
  }

  // is_flagged mirrors is_starred and is_answered drives the reply indicator.
  // Both change on other clients (a star or a reply sent from Thunderbird) and
  // used to stay at whatever the row was first cached with.
  const nextFlagged = incoming.is_flagged ?? existing.is_flagged;
  if (typeof nextFlagged === 'boolean' && nextFlagged !== existing.is_flagged) {
    next.is_flagged = nextFlagged;
    changed = true;
  }
  const nextAnswered = incoming.is_answered ?? existing.is_answered;
  if (typeof nextAnswered === 'boolean' && nextAnswered !== existing.is_answered) {
    next.is_answered = nextAnswered;
    changed = true;
  }

  // A message moved by another client keeps its id but gets a new folder and
  // UID; without these the cached row stayed filed under the old folder.
  if (
    typeof incoming.folder === 'string' &&
    incoming.folder &&
    incoming.folder !== existing.folder
  ) {
    next.folder = incoming.folder;
    changed = true;
  }
  if (incoming.folder_id && incoming.folder_id !== existing.folder_id) {
    next.folder_id = incoming.folder_id;
    changed = true;
  }
  if (incoming.uid && incoming.uid !== existing.uid) {
    next.uid = incoming.uid;
    changed = true;
  }

  if (incoming.modseq && incoming.modseq !== existing.modseq) {
    next.modseq = incoming.modseq;
    changed = true;
  }

  const incomingFrom = typeof incoming.from === 'string' ? incoming.from.trim() : '';
  const existingFrom = typeof existing.from === 'string' ? existing.from.trim() : '';
  if (incomingFrom && incomingFrom !== existingFrom) {
    next.from = incoming.from;
    changed = true;
  }

  const incomingReplyTo = typeof incoming.reply_to === 'string' ? incoming.reply_to.trim() : '';
  const existingReplyTo = typeof existing.reply_to === 'string' ? existing.reply_to.trim() : '';
  if (incomingReplyTo && incomingReplyTo !== existingReplyTo) {
    next.reply_to = incoming.reply_to;
    changed = true;
  }

  // Merge labels — the API is the source of truth for cross-client sync
  if (Array.isArray(incoming.labels)) {
    const existingLabels = Array.isArray(existing.labels) ? existing.labels : [];
    const incomingLabels = incoming.labels.filter(
      (l): l is string => typeof l === 'string' && l.length > 0,
    );
    if (JSON.stringify(incomingLabels) !== JSON.stringify(existingLabels)) {
      next.labels = incomingLabels;
      changed = true;
    }
  }

  if (changed) {
    next.updatedAt = Date.now();
  }

  return { record: changed ? next : existing, changed };
}

// Fields a list row can leave out (the lightweight shape drops addresses and
// thread headers). An empty value there means "not sent", not "cleared".
const KEEP_WHEN_EMPTY = [
  'from',
  'to',
  'cc',
  'bcc',
  'reply_to',
  'in_reply_to',
  'references',
  'thread_id',
  'root_id',
  'header_message_id',
] as const;

/**
 * Fold a server list row into the cached row for the same message instead of
 * replacing it. The cached row carries things only this device knows: the
 * PGP badge flags and, for protected-headers mail, the decrypted subject
 * (the server only has the "..." placeholder), plus whether the body was
 * already indexed. Server fields still win where the server actually sent a
 * value.
 */
export function mergeServerRow(
  existing: Partial<Message> | null | undefined,
  incoming: Partial<Message>,
): Partial<Message> {
  if (!existing) return incoming;
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    merged[key] = value;
  }
  for (const key of KEEP_WHEN_EMPTY) {
    const value = (incoming as Record<string, unknown>)[key];
    const isEmpty = value === null || value === undefined || value === '';
    const prior = (existing as Record<string, unknown>)[key];
    if (isEmpty && prior !== null && prior !== undefined && prior !== '') merged[key] = prior;
  }
  if (existing.pgpEncrypted && typeof existing.subject === 'string' && existing.subject.trim()) {
    merged.subject = existing.subject;
  }
  if (existing.bodyIndexed) merged.bodyIndexed = true;
  return merged as Partial<Message>;
}

export function isCachedBodyComplete(
  cached: Partial<MessageBody> | null | undefined,
  message: Partial<Message> | null | undefined,
): boolean {
  if (!cached?.body) return false;
  if (message?.has_attachment && !(cached.attachments || []).length) return false;
  return true;
}

export function abortIfNeeded(signal: AbortSignal | null | undefined): void {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

export function didMetadataChange(
  candidate: Partial<Message> = {},
  existing: Partial<Message> | null = {},
): boolean {
  if (!existing) return true;
  const sameFlags = JSON.stringify(candidate.flags || []) === JSON.stringify(existing.flags || []);
  const sameUnread = candidate.is_unread === existing.is_unread;
  const sameStar = candidate.is_starred === existing.is_starred;
  const sameModSeq = !candidate.modseq || candidate.modseq === existing.modseq;
  return !(sameFlags && sameUnread && sameStar && sameModSeq);
}

export function getMessageApiId(
  msg: (Partial<Message> & Record<string, unknown>) | null | undefined = {},
): string | number | null {
  if (!msg) return null;

  return (
    (msg.id as string) ||
    (msg.message_id as string) ||
    (msg.header_message_id as string) ||
    (msg.uid as number) ||
    (msg.Uid as number) ||
    null
  );
}
