/**
 * Message list sort orders: a field and a direction.
 *
 * The four orders the list always had keep their names ('newest', 'oldest',
 * 'subject', 'sender') so links and saved state still work. Every other
 * field is named by itself for its first direction and with a '-desc' or
 * '-asc' suffix for the other one, the one a second click on its column
 * header gives.
 *
 * Kept free of storage and i18n so the db worker can sort with it too.
 */

import { splitAddressString } from './address';

export type SortField =
  | 'date'
  | 'subject'
  | 'sender'
  | 'recipient'
  | 'cc'
  | 'replyTo'
  | 'size'
  | 'starred'
  | 'unread'
  | 'attachment'
  | 'answered'
  | 'labels'
  | 'folder'
  | 'account'
  | 'count';

export interface SortSpec {
  field: SortField;
  desc: boolean;
}

export const SORT_FIELDS: readonly SortField[] = [
  'date',
  'subject',
  'sender',
  'recipient',
  'cc',
  'replyTo',
  'size',
  'starred',
  'unread',
  'attachment',
  'answered',
  'labels',
  'folder',
  'account',
  'count',
];

const NUMERIC = new Set<SortField>(['date', 'size', 'count']);
const FLAGS = new Set<SortField>(['starred', 'unread', 'attachment', 'answered']);

/**
 * The direction a first click on a column gives: newest, largest and the
 * flagged ones on top, text A to Z.
 */
export const startsDescending = (field: SortField): boolean =>
  NUMERIC.has(field) || FLAGS.has(field);

const LEGACY: Record<string, SortSpec> = {
  newest: { field: 'date', desc: true },
  oldest: { field: 'date', desc: false },
  subject: { field: 'subject', desc: false },
  sender: { field: 'sender', desc: false },
  // Names an older build wrote to the type without ever using.
  'from-asc': { field: 'sender', desc: false },
  'from-desc': { field: 'sender', desc: true },
  'subject-asc': { field: 'subject', desc: false },
};

export function parseSortOrder(order: unknown): SortSpec | null {
  if (typeof order !== 'string' || !order) return null;
  if (LEGACY[order]) return { ...LEGACY[order] };
  const match = /^([a-zA-Z]+)(?:-(asc|desc))?$/.exec(order);
  if (!match || !SORT_FIELDS.includes(match[1] as SortField)) return null;
  const field = match[1] as SortField;
  const desc = match[2] ? match[2] === 'desc' : startsDescending(field);
  return { field, desc };
}

export const isSortOrder = (order: unknown): boolean => parseSortOrder(order) !== null;

/** The order of a field and direction, by its oldest name where it has one. */
export function sortOrderFor(field: SortField, desc: boolean): string {
  if (field === 'date') return desc ? 'newest' : 'oldest';
  if (field === 'subject' && !desc) return 'subject';
  if (field === 'sender' && !desc) return 'sender';
  if (desc === startsDescending(field)) return field;
  return `${field}-${desc ? 'desc' : 'asc'}`;
}

/** The order a click on a column header gives, from the order shown. */
export function nextSortOrder(current: unknown, field: SortField): string {
  const spec = parseSortOrder(current);
  if (spec && spec.field === field) return sortOrderFor(field, !spec.desc);
  return sortOrderFor(field, startsDescending(field));
}

/** A cheap but safe order to fall back to: anything unknown is newest. */
export function normalizeSortOrder(order: unknown): string {
  const spec = parseSortOrder(order);
  return spec ? sortOrderFor(spec.field, spec.desc) : 'newest';
}

type Row = Record<string, unknown>;

const addressText = (value: unknown): string => {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(addressText).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    const item = value as Row;
    if (typeof item.text === 'string') return item.text;
    if (Array.isArray(item.value)) return addressText(item.value);
    const name = typeof item.name === 'string' ? item.name : '';
    const address = typeof item.address === 'string' ? item.address : '';
    return name || address;
  }
  return String(value);
};

/**
 * How an address sorts: by the name shown, else the address, without quotes
 * or angle brackets, so "Ana <ana@x>" and ana@x sit together.
 */
const addressKey = (value: unknown): string => {
  // (one space for many: the pattern below would try each of a long run)
  const text = addressText(value).replace(/\s+/g, ' ').trim();
  const named = /^\s*"?([^"<]*?)"?\s*<[^>]*>/.exec(text);
  return (named && named[1].trim() ? named[1] : text).replace(/[<>"]/g, '').trim();
};

/**
 * Addresses as a list shows them: each by its name, else its address, so
 * "Ana <ana@x>, bo@x" reads "Ana, bo@x".
 */
export function addressNames(value: unknown): string {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(addressNames).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    const item = value as Row;
    if (Array.isArray(item.value)) return addressNames(item.value);
    if (typeof item.name === 'string' && item.name.trim()) return item.name.trim();
    if (typeof item.address === 'string') return item.address;
    return typeof item.text === 'string' ? addressNames(item.text) : '';
  }
  return splitAddressString(String(value))
    .map((part) => addressKey(part))
    .filter(Boolean)
    .join(', ');
}

const flagged = (row: Row): boolean => {
  const flags = Array.isArray(row.flags) ? (row.flags as unknown[]) : [];
  return (
    Boolean(row.is_starred) ||
    Boolean(row.is_flagged) ||
    flags.some((flag) => String(flag).toLowerCase() === '\\flagged')
  );
};

const truthy = (value: unknown): boolean => value === true || value === 1 || value === '1';

const latest = (row: Row): Row => {
  const messages = Array.isArray(row.messages) ? (row.messages as Row[]) : null;
  return messages && messages.length ? messages[messages.length - 1] : row;
};

const isConversation = (row: Row): boolean => Array.isArray(row.messages);

/**
 * The value a row sorts by for a field. A conversation sorts by its newest
 * message, and by what any of its messages has for the flags.
 */
export function sortValue(row: Row, field: SortField): string | number {
  const conv = isConversation(row);
  const last = latest(row);
  const messages = conv ? (row.messages as Row[]) : [row];
  switch (field) {
    case 'subject':
      return String(
        row.displaySubject || row.normalizedSubject || row.subject || row.Subject || '',
      );
    case 'sender':
      return addressKey(row.latestFrom || (conv ? last.from : (row.from ?? row.From)));
    case 'recipient':
      return addressKey(last.to ?? last.To);
    case 'cc':
      return addressKey(last.cc ?? last.Cc);
    case 'replyTo':
      return addressKey(last.reply_to ?? last.replyTo);
    case 'labels': {
      const labels = row.labels;
      return Array.isArray(labels) ? labels.map(String).sort().join(', ') : '';
    }
    case 'folder':
      return String(last.folder || row.folder || '');
    case 'account':
      return String(last.account || row.account || '');
    case 'size':
      return messages.reduce((total, msg) => total + (Number(msg.size ?? msg.Size) || 0), 0);
    case 'count':
      return conv ? Number(row.messageCount) || messages.length : 1;
    case 'starred':
      return messages.some(flagged) ? 1 : 0;
    case 'unread':
      return (conv ? Boolean(row.hasUnread) : false) || messages.some((m) => truthy(m.is_unread))
        ? 1
        : 0;
    case 'attachment':
      return (conv ? Boolean(row.hasAttachment) : false) ||
        messages.some(
          (m) =>
            truthy(m.has_attachment) ||
            truthy(m.hasAttachment) ||
            (Array.isArray(m.attachments) && m.attachments.length > 0),
        )
        ? 1
        : 0;
    case 'answered':
      return (conv ? Boolean(row.hasReply) : false) || messages.some((m) => truthy(m.is_answered))
        ? 1
        : 0;
    case 'date':
    default:
      return 0;
  }
}

/**
 * A comparator for an order. `time` gives a row's date in milliseconds and
 * `uid` its UID, which breaks ties between rows of the same second. Rows
 * equal on the field fall back to newest first, as in Thunderbird.
 */
export function compareBy(
  order: unknown,
  time: (row: Row) => number,
  uid: (row: Row) => number | null = () => null,
): (a: Row, b: Row) => number {
  const spec = parseSortOrder(order) || { field: 'date' as SortField, desc: true };
  const byDate = (a: Row, b: Row, direction: number) => {
    const diff = time(a) - time(b);
    if (diff) return direction * diff;
    const ua = uid(a);
    const ub = uid(b);
    if (ua != null && ub != null) return direction * (ua - ub);
    if (ua != null) return -1;
    if (ub != null) return 1;
    return 0;
  };
  const direction = spec.desc ? -1 : 1;
  if (spec.field === 'date') return (a, b) => byDate(a, b, direction);
  return (a, b) => {
    const va = sortValue(a, spec.field);
    const vb = sortValue(b, spec.field);
    let diff = 0;
    if (typeof va === 'number' && typeof vb === 'number') diff = va - vb;
    else {
      // Rows without a value go last whichever way the column sorts.
      const sa = String(va);
      const sb = String(vb);
      if (!sa !== !sb) return sa ? -1 : 1;
      diff = sa.localeCompare(sb, undefined, { sensitivity: 'base', numeric: true });
    }
    if (diff) return direction * diff;
    return byDate(a, b, -1);
  };
}
