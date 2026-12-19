import { describe, expect, it } from 'vitest';
import {
  COLUMNS_KEY,
  DEFAULT_COLUMNS,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  addHeaderColumn,
  columnDef,
  formatSize,
  gridTemplate,
  headerColumnNames,
  tableMinWidth,
  loadColumns,
  moveColumn,
  normalizeColumns,
  resizeColumn,
  saveColumns,
  toggleColumn,
} from '../../src/utils/message-columns';

const memory = () => {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    data,
  };
};

const order = (columns: Array<{ id: string }>) => columns.map((column) => column.id);

describe('table columns', () => {
  it('starts from the defaults and drops what it does not know', () => {
    expect(normalizeColumns(null)).toEqual(DEFAULT_COLUMNS);
    expect(order(normalizeColumns(['date', 'bogus', 'date', { id: 'size', width: 'x' }]))).toEqual([
      'date',
      'size',
      'subject',
    ]);
  });

  it('keeps widths within limits and none on icon columns', () => {
    const columns = normalizeColumns([
      { id: 'sender', width: 5 },
      { id: 'date', width: 99999 },
      { id: 'star', width: 300 },
    ]);
    expect(columns).toEqual([
      { id: 'sender', width: MIN_COLUMN_WIDTH },
      { id: 'date', width: MAX_COLUMN_WIDTH },
      { id: 'star' },
      { id: 'subject' },
    ]);
  });

  it('saves and loads, and survives broken storage', () => {
    const store = memory();
    saveColumns([{ id: 'subject' }, { id: 'size', width: 90 }], store);
    expect(loadColumns(store)).toEqual([{ id: 'subject' }, { id: 'size', width: 90 }]);
    store.data.set(COLUMNS_KEY, '{not json');
    expect(loadColumns(store)).toEqual(DEFAULT_COLUMNS);
  });

  it('adds and removes columns but never the subject', () => {
    const base = [{ id: 'subject' as const }, { id: 'date' as const }];
    expect(order(toggleColumn(base, 'size'))).toEqual(['subject', 'date', 'size']);
    expect(order(toggleColumn(base, 'date'))).toEqual(['subject']);
    expect(order(toggleColumn(base, 'subject'))).toEqual(['subject', 'date']);
  });

  it('moves columns by a step or before another', () => {
    const base = normalizeColumns(['star', 'subject', 'sender', 'date']);
    expect(order(moveColumn(base, 'date', -1))).toEqual(['star', 'subject', 'date', 'sender']);
    expect(order(moveColumn(base, 'star', -1))).toEqual(order(base));
    expect(order(moveColumn(base, 'date', 0, 'star'))).toEqual([
      'date',
      'star',
      'subject',
      'sender',
    ]);
    expect(order(moveColumn(base, 'star', 0, null))).toEqual(['subject', 'sender', 'date', 'star']);
  });

  it('resizes text columns only', () => {
    const base = normalizeColumns(['star', 'subject', 'sender']);
    expect(resizeColumn(base, 'sender', 333)[2]).toEqual({ id: 'sender', width: 333 });
    expect(resizeColumn(base, 'star', 333)).toBe(base);
    expect(resizeColumn(base, 'subject', 333)).toBe(base);
  });

  it('gives the subject the free space, and scrolls past what fits', () => {
    const columns = normalizeColumns(['star', 'subject', { id: 'date', width: 150 }]);
    expect(gridTemplate(columns)).toBe('28px minmax(240px, 1fr) 150px');
    expect(tableMinWidth(columns)).toBe(28 + 240 + 150 + 68);
  });

  it('adds columns for any header, named as written', () => {
    const base = normalizeColumns(['subject']);
    const added = addHeaderColumn(base, 'X-Mailer:');
    expect(added.at(-1)).toEqual({ id: 'h:x-mailer' });
    expect(columnDef('h:x-mailer')).toMatchObject({ label: 'X-Mailer', custom: true });
    expect(addHeaderColumn(added, 'x-mailer')).toBe(added);
    expect(addHeaderColumn(base, 'bad name')).toBe(base);
    expect(headerColumnNames(normalizeColumns(['h:list-id', 'h:bad name', 'date']))).toEqual([
      'list-id',
    ]);
    let many = base;
    for (let i = 0; i < 12; i++) many = addHeaderColumn(many, `x-h${i}`);
    expect(headerColumnNames(many)).toHaveLength(10);
  });

  it('formats sizes', () => {
    expect(formatSize(0)).toBe('');
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(2048)).toBe('2 KB');
    expect(formatSize(2.34 * 1024 * 1024)).toBe('2.3 MB');
  });
});
