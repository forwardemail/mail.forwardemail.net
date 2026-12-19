/**
 * Columns of the message list's table view: which show, in what order and
 * how wide, as Thunderbird's thread pane does. Kept per device.
 */
import type { SortField } from './sort-order';

/** A column showing any header field by name (lowercase): "h:x-mailer". */
export type HeaderColumnId = `h:${string}`;

export type ColumnId =
  | HeaderColumnId
  | 'star'
  | 'unread'
  | 'attachment'
  | 'answered'
  | 'subject'
  | 'sender'
  | 'recipient'
  | 'cc'
  | 'replyTo'
  | 'date'
  | 'size'
  | 'labels'
  | 'folder'
  | 'account'
  | 'count';

export interface ColumnDef {
  id: ColumnId;
  /** Key under columns.* in the locales; the header's own name for a header column. */
  label: string;
  /** Not sortable when left out (a header column). */
  sort?: SortField;
  /** A header column the user added: its label is the header's name. */
  custom?: boolean;
  /** An icon column: fixed narrow width, no resize handle. */
  icon?: boolean;
  /** Default width in pixels; the subject column has none and takes the rest. */
  width?: number;
  align?: 'end';
}

export const COLUMN_DEFS: readonly ColumnDef[] = [
  { id: 'star', label: 'columns.star', sort: 'starred', icon: true },
  { id: 'unread', label: 'columns.unread', sort: 'unread', icon: true },
  { id: 'attachment', label: 'columns.attachment', sort: 'attachment', icon: true },
  { id: 'answered', label: 'columns.answered', sort: 'answered', icon: true },
  { id: 'subject', label: 'columns.subject', sort: 'subject' },
  { id: 'sender', label: 'columns.sender', sort: 'sender', width: 200 },
  { id: 'recipient', label: 'columns.recipient', sort: 'recipient', width: 180 },
  { id: 'cc', label: 'columns.cc', sort: 'cc', width: 160 },
  { id: 'replyTo', label: 'columns.replyTo', sort: 'replyTo', width: 160 },
  { id: 'date', label: 'columns.date', sort: 'date', width: 140 },
  { id: 'size', label: 'columns.size', sort: 'size', width: 80, align: 'end' },
  { id: 'labels', label: 'columns.labels', sort: 'labels', width: 140 },
  { id: 'folder', label: 'columns.folder', sort: 'folder', width: 130 },
  { id: 'account', label: 'columns.account', sort: 'account', width: 180 },
  { id: 'count', label: 'columns.count', sort: 'count', width: 64, align: 'end' },
];

export const ICON_COLUMN_WIDTH = 28;
export const MIN_COLUMN_WIDTH = 48;
export const MAX_COLUMN_WIDTH = 640;

export interface ColumnState {
  id: ColumnId;
  width?: number;
}

export const DEFAULT_COLUMNS: readonly ColumnState[] = [
  { id: 'star' },
  { id: 'attachment' },
  { id: 'subject' },
  { id: 'unread' },
  { id: 'sender' },
  { id: 'date' },
];

export const COLUMNS_KEY = 'fe:table-columns';
export const LIST_VIEW_KEY = 'fe:list-view';

/** A header name as RFC 5322 allows one (printable ASCII but the colon). */
export const isHeaderName = (name: unknown): name is string =>
  typeof name === 'string' && /^[\x21-\x39\x3b-\x7e]{1,76}$/.test(name);

export const headerColumnId = (name: string): HeaderColumnId => `h:${name.trim().toLowerCase()}`;

/** The header a column shows, or null for a standard column. */
export const headerOfColumn = (id: unknown): string | null =>
  typeof id === 'string' && id.startsWith('h:') && isHeaderName(id.slice(2)) ? id.slice(2) : null;

/** How a header's name is shown: "x-mailer" as "X-Mailer". */
const titleCase = (name: string) =>
  name.replace(/(^|-)([a-z])/g, (_m, a, b) => a + b.toUpperCase());

const defOf = (id: unknown): ColumnDef | undefined => {
  const header = headerOfColumn(id);
  if (header)
    return { id: id as HeaderColumnId, label: titleCase(header), custom: true, width: 160 };
  return COLUMN_DEFS.find((def) => def.id === id);
};

export const columnDef = (id: ColumnId): ColumnDef => defOf(id) as ColumnDef;

/** The header columns shown, by header name. */
export const headerColumnNames = (columns: ColumnState[]): string[] =>
  columns.map((column) => headerOfColumn(column.id)).filter((name): name is string => !!name);

/** Adds a column for a header (at the end), or leaves the columns as they are. */
export function addHeaderColumn(columns: ColumnState[], name: string): ColumnState[] {
  const trimmed = name.trim().replace(/:$/, '');
  if (!isHeaderName(trimmed)) return columns;
  const id = headerColumnId(trimmed);
  if (columns.some((column) => column.id === id)) return columns;
  if (headerColumnNames(columns).length >= MAX_HEADER_COLUMNS) return columns;
  return [...columns, { id }];
}

/** The server reads at most this many header fields per list. */
export const MAX_HEADER_COLUMNS = 10;

const clampWidth = (width: number) =>
  Math.round(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width)));

/**
 * Columns from what was stored: unknown ids, repeats and bad widths dropped,
 * and the subject column always kept, as the one that takes the free space.
 */
export function normalizeColumns(value: unknown): ColumnState[] {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set<string>();
  const columns: ColumnState[] = [];
  for (const item of list) {
    const id = typeof item === 'string' ? item : (item as { id?: unknown })?.id;
    const def = defOf(id);
    if (!def || seen.has(def.id)) continue;
    seen.add(def.id);
    const width = Number((item as { width?: unknown })?.width);
    columns.push(
      !def.icon && def.width && Number.isFinite(width) && width > 0
        ? { id: def.id, width: clampWidth(width) }
        : { id: def.id },
    );
  }
  if (!columns.length) return DEFAULT_COLUMNS.map((column) => ({ ...column }));
  if (!seen.has('subject')) columns.push({ id: 'subject' });
  return columns;
}

export function loadColumns(
  storage: Pick<Storage, 'getItem'> | null = safeStorage(),
): ColumnState[] {
  try {
    const raw = storage?.getItem(COLUMNS_KEY);
    return normalizeColumns(raw ? JSON.parse(raw) : null);
  } catch {
    return normalizeColumns(null);
  }
}

export function saveColumns(
  columns: ColumnState[],
  storage: Pick<Storage, 'setItem'> | null = safeStorage(),
): void {
  try {
    storage?.setItem(COLUMNS_KEY, JSON.stringify(normalizeColumns(columns)));
  } catch {
    // Storage full or blocked: the columns hold for this session.
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Shows a column that is hidden (at the end) or hides one that shows. */
export function toggleColumn(columns: ColumnState[], id: ColumnId): ColumnState[] {
  if (id === 'subject') return columns;
  return columns.some((column) => column.id === id)
    ? columns.filter((column) => column.id !== id)
    : [...columns, { id }];
}

/** Moves a column by `delta` places, or to just before `before` when given. */
export function moveColumn(
  columns: ColumnState[],
  id: ColumnId,
  delta: number,
  before?: ColumnId | null,
): ColumnState[] {
  const from = columns.findIndex((column) => column.id === id);
  if (from < 0) return columns;
  const next = [...columns];
  const [moved] = next.splice(from, 1);
  let to: number;
  if (before !== undefined) {
    const at = before == null ? -1 : next.findIndex((column) => column.id === before);
    to = at < 0 ? next.length : at;
  } else {
    to = Math.min(next.length, Math.max(0, from + delta));
  }
  next.splice(to, 0, moved);
  return next;
}

export function resizeColumn(columns: ColumnState[], id: ColumnId, width: number): ColumnState[] {
  const def = defOf(id);
  if (!def || def.icon || !def.width) return columns;
  return columns.map((column) => (column.id === id ? { id, width: clampWidth(width) } : column));
}

export const columnWidth = (column: ColumnState): number | null => {
  const def = columnDef(column.id);
  if (def.icon) return ICON_COLUMN_WIDTH;
  if (!def.width) return null;
  return column.width ?? def.width;
};

/** The narrowest the subject column gets before the list scrolls sideways. */
export const SUBJECT_MIN_WIDTH = 240;

/**
 * The grid-template-columns shared by the header and every row. Each column
 * keeps its width; the subject takes what is left. When the columns add up
 * to more than the list's width, the list scrolls sideways (tableMinWidth).
 */
export function gridTemplate(columns: ColumnState[]): string {
  return columns
    .map((column) => {
      const width = columnWidth(column);
      return width == null ? `minmax(${SUBJECT_MIN_WIDTH}px, 1fr)` : `${width}px`;
    })
    .join(' ');
}

/** The width the columns need, with the row's checkbox and padding. */
export function tableMinWidth(columns: ColumnState[]): number {
  const cells = columns.reduce(
    (total, column) => total + (columnWidth(column) ?? SUBJECT_MIN_WIDTH),
    0,
  );
  // 12px padding either side, the 32px checkbox and the 12px gap after it.
  return cells + 24 + 32 + 12;
}

const UNITS = ['B', 'KB', 'MB', 'GB'];

/** A message size as Thunderbird shows it: 512 B, 14 KB, 2.3 MB. */
export function formatSize(bytes: unknown): string {
  let value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '';
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const shown = unit === 0 || value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${shown} ${UNITS[unit]}`;
}
