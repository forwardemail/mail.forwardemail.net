import { describe, it, expect } from 'vitest';
import { parseSearchQuery, applySearchFilters } from '../../src/utils/search-query.js';

describe('search-query', () => {
  it('parses operators and builds filters', () => {
    const { text, filters, ast } = parseSearchQuery(
      'from:alice subject:invoice has:attachment is:unread before:2024-01-01',
    );

    expect(text).toBe('');
    expect(filters.from).toEqual(['alice']);
    expect(filters.subject).toEqual(['invoice']);
    expect(filters.hasAttachment).toBe(true);
    expect(filters.isUnread).toBe(true);
    expect(filters.before).toBeGreaterThan(0);
    expect(ast).toBeTruthy();
  });

  it('supports boolean logic and labels in AST evaluation', () => {
    const query = '(from:alice OR from:bob) AND label:work AND NOT is:read';
    const parsed = parseSearchQuery(query);
    const messages = [
      { id: 1, from: 'Alice <a@example.com>', labels: ['work'], is_unread: true },
      { id: 2, from: 'Bob <b@example.com>', labels: ['personal'], is_unread: true },
      { id: 3, from: 'Eve <e@example.com>', labels: ['work'], is_unread: true },
      { id: 4, from: 'Alice <a@example.com>', labels: ['work'], is_unread: false },
    ];

    const results = applySearchFilters(messages, parsed.filters);
    expect(parsed.filters.ast).toBeTruthy();
    expect(applySearchFilters([messages[0]], parsed.filters).length).toBe(1);
    expect(results.map((m) => m.id)).toEqual([1]);
  });

  it('applies size and folder filters with in:all bypass', () => {
    const parsed = parseSearchQuery('size:>1024 in:all');
    const messages = [
      { id: 1, size: 2048, folder: 'INBOX', is_unread: false },
      { id: 2, size: 512, folder: 'Archive', is_unread: false },
      { id: 3, size: 4096, folder: 'Archive', is_unread: true },
    ];

    const results = applySearchFilters(messages, parsed.filters);
    expect(results.map((m) => m.id)).toEqual([1, 3]);
  });

  it('matches phrase text through AST when quoted', () => {
    const parsed = parseSearchQuery('("quarterly report")');
    const messages = [
      { id: 1, subject: 'Quarterly Report Q1', from: 'ceo@example.com', snippet: '' },
      { id: 2, subject: 'Monthly report', from: 'ceo@example.com', snippet: '' },
    ];

    const results = applySearchFilters(messages, parsed.filters);
    expect(results.map((m) => m.id)).toEqual([1]);
  });
});

describe('search-query clauses beside operators', () => {
  const messages = [
    { id: 1, from: 'bob@example.com', subject: 'invoice', is_unread: true, folder: 'INBOX' },
    { id: 2, from: 'alice@example.com', subject: 'invoice', is_unread: true, folder: 'INBOX' },
    { id: 3, from: 'alice@example.com', subject: 'invoice', is_unread: false, folder: 'Junk' },
  ];
  // What a search keeps of the hits its index or the server returned
  const kept = (query, hits = messages) => {
    const { branches } = parseSearchQuery(query);
    return hits
      .filter((hit) => branches.some(({ filters }) => applySearchFilters([hit], filters).length))
      .map((hit) => hit.id);
  };
  const texts = (query) => parseSearchQuery(query).branches.map((branch) => branch.text);

  it('leaves out what a leading minus excludes', () => {
    expect(kept('invoice -from:bob')).toEqual([2, 3]);
    expect(
      applySearchFilters(messages, parseSearchQuery('-from:bob').filters).map((m) => m.id),
    ).toEqual([2, 3]);
  });

  it('keeps a filter beside a group, NOT or OR', () => {
    expect(kept('is:unread (from:bob OR from:alice)')).toEqual([1, 2]);
    expect(kept('is:unread NOT from:alice')).toEqual([1]);
    expect(kept('from:bob OR from:alice is:unread')).toEqual([1, 2]);
    const { filters } = parseSearchQuery('is:unread (from:bob OR from:alice)');
    expect(applySearchFilters(messages, filters).map((m) => m.id)).toEqual([1, 2]);
  });

  it('checks filters that name a folder or a day', () => {
    expect(kept('is:spam')).toEqual([3]);
    const day = (d, h) => new Date(2026, 0, d, h).getTime();
    const dated = [
      { id: 'late4', dateMs: day(4, 23) },
      { id: 'noon5', dateMs: day(5, 12) },
      { id: 'early6', dateMs: day(6, 1) },
    ];
    expect(kept('on:2026-01-05', dated)).toEqual(['noon5']);
    expect(kept('is:read AND on:2026-01-05', dated)).toEqual(['noon5']);
    expect(kept('after:2026-01-05', dated)).toEqual(['noon5', 'early6']);
    expect(kept('before:2026-01-05', dated)).toEqual(['late4']);
  });

  it('looks up the words of each side of OR, and never those after NOT', () => {
    expect(texts('invoice OR receipt')).toEqual(['invoice', 'receipt']);
    expect(texts('invoice NOT receipt')).toEqual(['invoice']);
    expect(texts('(a OR b) AND c')).toEqual(['a c', 'b c']);
    expect(texts('NOT (a OR b)')).toEqual(['']);
    // Too many to look up one by one: every cached row is checked instead
    expect(texts('(a OR b) (c OR d) (e OR f) (g OR h)')).toEqual(['']);
  });

  it('ignores an operator still being typed', () => {
    expect(texts('invoice OR')).toEqual(['invoice']);
    expect(texts('invoice NOT')).toEqual(['invoice']);
    expect(texts('OR invoice')).toEqual(['invoice']);
    expect(texts('(invoice AND')).toEqual(['invoice']);
  });

  it('does not ask a hit found in the body for the word in its row', () => {
    const hit = { id: 9, subject: 'hello', snippet: '', is_unread: true };
    expect(kept('contract AND is:unread', [hit])).toEqual([9]);
  });
});
