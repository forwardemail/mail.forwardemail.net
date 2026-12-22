import { describe, expect, it } from 'vitest';
import {
  compareBy,
  addressNames,
  isSortOrder,
  nextSortOrder,
  normalizeSortOrder,
  parseSortOrder,
  sortOrderFor,
} from '../../src/utils/sort-order';
import { sortConversations, sortMessages } from '../../src/utils/message-sort';

const time = (row: Record<string, unknown>) => Number(row.dateMs) || 0;
const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);

describe('sort orders', () => {
  it('keeps the names the list always had', () => {
    expect(parseSortOrder('newest')).toEqual({ field: 'date', desc: true });
    expect(parseSortOrder('oldest')).toEqual({ field: 'date', desc: false });
    expect(parseSortOrder('subject')).toEqual({ field: 'subject', desc: false });
    expect(parseSortOrder('sender')).toEqual({ field: 'sender', desc: false });
    expect(sortOrderFor('date', true)).toBe('newest');
    expect(sortOrderFor('subject', false)).toBe('subject');
  });

  it('names every other field and direction', () => {
    expect(sortOrderFor('subject', true)).toBe('subject-desc');
    expect(sortOrderFor('size', true)).toBe('size');
    expect(sortOrderFor('size', false)).toBe('size-asc');
    expect(parseSortOrder('size')).toEqual({ field: 'size', desc: true });
    expect(parseSortOrder('recipient-desc')).toEqual({ field: 'recipient', desc: true });
  });

  it('turns down orders it does not know', () => {
    expect(isSortOrder('date_desc')).toBe(false);
    expect(isSortOrder('password')).toBe(false);
    expect(isSortOrder(null)).toBe(false);
    expect(normalizeSortOrder('date_desc')).toBe('newest');
    expect(normalizeSortOrder('subject-asc')).toBe('subject');
  });

  it('reverses a column on a second click and starts each field its own way', () => {
    expect(nextSortOrder('newest', 'subject')).toBe('subject');
    expect(nextSortOrder('subject', 'subject')).toBe('subject-desc');
    expect(nextSortOrder('subject-desc', 'subject')).toBe('subject');
    expect(nextSortOrder('newest', 'date')).toBe('oldest');
    expect(nextSortOrder('subject', 'size')).toBe('size');
    expect(nextSortOrder('size', 'size')).toBe('size-asc');
    expect(nextSortOrder('newest', 'starred')).toBe('starred');
  });
});

describe('sorting rows', () => {
  const rows = [
    { id: 'a', dateMs: 3, subject: 'banana', from: 'Zoe <z@example.test>', size: 10 },
    {
      id: 'b',
      dateMs: 1,
      subject: 'Apple',
      from: 'adam@example.test',
      size: 3000,
      is_starred: true,
    },
    {
      id: 'c',
      dateMs: 2,
      subject: 'cherry',
      from: '"Mia" <m@example.test>',
      size: 200,
      is_unread: true,
    },
    { id: 'd', dateMs: 4, subject: '', from: '', size: 0, has_attachment: true },
  ];

  it('sorts text A to Z and back, with empty values last both ways', () => {
    expect(ids([...rows].sort(compareBy('subject', time)))).toEqual(['b', 'a', 'c', 'd']);
    expect(ids([...rows].sort(compareBy('subject-desc', time)))).toEqual(['c', 'a', 'b', 'd']);
  });

  it('sorts senders by the name shown', () => {
    expect(ids([...rows].sort(compareBy('sender', time)))).toEqual(['b', 'c', 'a', 'd']);
  });

  it('sorts numbers and flags', () => {
    expect(ids([...rows].sort(compareBy('size', time)))).toEqual(['b', 'c', 'a', 'd']);
    expect(ids([...rows].sort(compareBy('size-asc', time)))).toEqual(['d', 'a', 'c', 'b']);
    expect(ids([...rows].sort(compareBy('starred', time)))[0]).toBe('b');
    expect(ids([...rows].sort(compareBy('unread', time)))[0]).toBe('c');
    expect(ids([...rows].sort(compareBy('attachment', time)))[0]).toBe('d');
  });

  it('breaks ties newest first', () => {
    const same = [
      { id: 'old', dateMs: 1, subject: 'Same' },
      { id: 'new', dateMs: 9, subject: 'same' },
    ];
    expect(ids(same.sort(compareBy('subject', time)))).toEqual(['new', 'old']);
    expect(ids(same.sort(compareBy('subject-desc', time)))).toEqual(['new', 'old']);
  });

  it('sorts messages and conversations through message-sort', () => {
    const list = rows.map((row) => ({ ...row, date: row.dateMs }));
    expect(ids(sortMessages(list, 'size-asc') as typeof rows)).toEqual(['d', 'a', 'c', 'b']);
    expect(ids(sortMessages(list, 'oldest') as typeof rows)).toEqual(['b', 'c', 'a', 'd']);
    const conversations = [
      { id: 'x', latestDate: 5, displaySubject: 'Zebra', messages: [{ size: 5 }, { size: 5 }] },
      {
        id: 'y',
        latestDate: 6,
        displaySubject: 'alpha',
        messages: [{ size: 50, is_starred: true }],
      },
    ];
    expect(ids(sortConversations(conversations, 'subject') as typeof conversations)).toEqual([
      'y',
      'x',
    ]);
    expect(ids(sortConversations(conversations, 'size-asc') as typeof conversations)).toEqual([
      'x',
      'y',
    ]);
    expect(ids(sortConversations(conversations, 'starred') as typeof conversations)).toEqual([
      'y',
      'x',
    ]);
  });
});

describe('addressNames', () => {
  it('shows names, else addresses', () => {
    expect(addressNames('"Ana, B" <ana@example.test>, bo@example.test')).toBe(
      'Ana, B, bo@example.test',
    );
    expect(
      addressNames([{ name: 'Cy', address: 'c@example.test' }, { address: 'd@example.test' }]),
    ).toBe('Cy, d@example.test');
    expect(addressNames({ value: [{ address: 'e@example.test' }] })).toBe('e@example.test');
    expect(addressNames(undefined)).toBe('');
  });
});

describe('addressNames on a long header', () => {
  it('names 8,000 addresses quickly', () => {
    const header = Array.from({ length: 8000 }, (_, i) => `"P, ${i}" <p${i}@example.test>`).join(
      ', ',
    );
    const started = performance.now();
    const names = addressNames(header);
    expect(performance.now() - started).toBeLessThan(500);
    expect(names.startsWith('P, 0, P, 1, ')).toBe(true);
    expect(names.endsWith('P, 7999')).toBe(true);
  });
});

it('sorts by a sender whose name is a long run of spaces at once', () => {
  const started = performance.now();
  expect(addressNames(`Ana${' '.repeat(100_000)}B <ana@example.com>`)).toBe('Ana B');
  addressNames(`Ana${' '.repeat(100_000)}B`);
  expect(performance.now() - started).toBeLessThan(500);
});
