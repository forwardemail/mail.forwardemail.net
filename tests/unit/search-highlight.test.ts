import { describe, expect, it } from 'vitest';
import { highlightSegments, highlightTerms } from '../../src/utils/search-highlight';

// The text as the list shows it: marked parts in [brackets]
const show = (text: string, terms: string[]) =>
  highlightSegments(text, terms)
    .map((s) => (s.match ? `[${s.text}]` : s.text))
    .join('');
const marked = (text: string, query: string, field: 'subject' | 'from' | 'to' | 'snippet') =>
  show(text, highlightTerms(query)?.[field] || []);

describe('highlightTerms', () => {
  it('has nothing to mark without a search', () => {
    expect(highlightTerms('')).toBeNull();
    expect(highlightTerms('   ')).toBeNull();
    expect(highlightTerms(null)).toBeNull();
    expect(highlightTerms(undefined)).toBeNull();
  });

  it('has nothing to mark for filters that name no text', () => {
    expect(highlightTerms('is:unread')).toBeNull();
    expect(highlightTerms('has:attachment is:starred in:all')).toBeNull();
    expect(highlightTerms('before:2026-01-01 larger:5mb')).toBeNull();
  });

  it('marks a plain word in every field', () => {
    expect(highlightTerms('Invoice')).toEqual({
      subject: ['invoice'],
      from: ['invoice'],
      to: ['invoice'],
      snippet: ['invoice'],
    });
  });

  it('marks an operator value only in its own field, never the operator', () => {
    const terms = highlightTerms('from:alice subject:report to:bob cc:carol in:archive budget');
    expect(terms).toEqual({
      subject: ['budget', 'report'],
      from: ['budget', 'alice'],
      to: ['budget', 'bob', 'carol'],
      snippet: ['budget'],
    });
    expect(marked('From the subject desk', 'from:alice subject:report', 'subject')).toBe(
      'From the subject desk',
    );
  });

  it('keeps a quoted phrase whole and also marks its words', () => {
    expect(highlightTerms('"annual report" tax')?.snippet).toEqual([
      'annual report',
      'annual',
      'report',
      'tax',
    ]);
    expect(highlightTerms('subject:"Team Lunch"')?.subject).toEqual(['team lunch']);
  });

  it('leaves out excluded terms and boolean operators', () => {
    expect(highlightTerms('apple -banana NOT cherry OR (grape AND -from:zoe)')).toEqual({
      subject: ['apple', 'grape'],
      from: ['apple', 'grape'],
      to: ['apple', 'grape'],
      snippet: ['apple', 'grape'],
    });
  });

  it('folds case and accents and drops repeats', () => {
    expect(highlightTerms('Résumé RESUME resume')?.snippet).toEqual(['resume']);
  });

  it('caps the number of terms of a huge query', () => {
    const query = Array.from({ length: 500 }, (_, i) => `word${i}`).join(' ');
    expect(highlightTerms(query)?.snippet.length).toBeLessThanOrEqual(24);
  });
});

describe('highlightSegments', () => {
  it('returns the text unmarked without terms', () => {
    expect(highlightSegments('Hello', [])).toEqual([{ text: 'Hello', match: false }]);
    expect(highlightSegments('Hello', null)).toEqual([{ text: 'Hello', match: false }]);
    expect(highlightSegments('', ['a'])).toEqual([]);
    expect(highlightSegments(null, ['a'])).toEqual([]);
  });

  it('marks every occurrence, whatever the case', () => {
    expect(marked('Invoice for the INVOICE run, see invoices', 'invoice', 'subject')).toBe(
      '[Invoice] for the [INVOICE] run, see [invoice]s',
    );
  });

  it('marks several terms and joins marks that touch or overlap', () => {
    expect(marked('Quarterly budget report', 'budget report', 'subject')).toBe(
      'Quarterly [budget] [report]',
    );
    expect(marked('The annual report is due', '"annual report"', 'snippet')).toBe(
      'The [annual report] is due',
    );
    expect(marked('A report, sent annually', '"annual report"', 'snippet')).toBe(
      'A [report], sent [annual]ly',
    );
    expect(show('abcdef', ['abc', 'cde', 'bc'])).toBe('[abcde]f');
  });

  it('never loses or changes a character of the text', () => {
    const text = 'Zoë’s Résumé — über 😀 naïve café';
    for (const query of ['resume', 'zoe', 'uber cafe', '😀', 'e', 'zzz']) {
      const segments = highlightSegments(text, highlightTerms(query)?.snippet);
      expect(segments.map((s) => s.text).join('')).toBe(text);
    }
  });

  it('matches through accents in the text and in the query', () => {
    expect(marked('Your Résumé was received', 'resume', 'subject')).toBe(
      'Your [Résumé] was received',
    );
    expect(marked('Your resume was received', 'résumé', 'subject')).toBe(
      'Your [resume] was received',
    );
    // An accent typed as a separate combining mark stays with its letter
    expect(marked('Cafe\u0301 menu', 'cafe', 'subject')).toBe('[Cafe\u0301] menu');
    expect(marked('İstanbul trip', 'istanbul', 'subject')).toBe('[İstanbul] trip');
    expect(marked('ΟΔΟΣ Αθηνάς', 'οδός', 'subject')).toBe('[ΟΔΟΣ] Αθηνάς');
  });

  it('marks a whole character when a term covers part of what it folds to', () => {
    // "ﬁ" is one character that folds to "fi"
    expect(marked('ofﬁce', 'off', 'subject')).toBe('[ofﬁ]ce');
  });

  it('marks other scripts and emoji without splitting a character', () => {
    expect(marked('会议纪要：季度预算', '预算', 'subject')).toBe('会议纪要：季度[预算]');
    expect(marked('Счёт за октябрь', 'счет', 'subject')).toBe('[Счёт] за октябрь');
    expect(marked('اجتماع الميزانية غدا', 'الميزانية', 'subject')).toBe('اجتماع [الميزانية] غدا');
    expect(marked('Party 🎉🎉 tonight', '🎉', 'subject')).toBe('Party [🎉🎉] tonight');
    const segments = highlightSegments('a😀b😀c', ['b']);
    expect(segments).toEqual([
      { text: 'a😀', match: false },
      { text: 'b', match: true },
      { text: '😀c', match: false },
    ]);
    // Half of an emoji in a query marks nothing but whole characters
    for (const s of highlightSegments('x😀y', ['\ud83d'])) {
      expect(s.text.isWellFormed?.() ?? true).toBe(true);
    }
  });

  it('treats regular-expression characters in a query as text', () => {
    expect(marked('Price (USD) is $5.00 [final]', '(USD) $5.00', 'subject')).toBe(
      'Price ([USD]) is [$5.00] [final]',
    );
    expect(marked('a.c abc a*c', 'a.c', 'subject')).toBe('[a.c] abc a*c');
    expect(marked('C++ and .* and \\d+', '.* \\d+ c++', 'subject')).toBe(
      '[C++] and [.*] and [\\d+]',
    );
    expect(() => highlightSegments('text', ['[', '(', '\\', '*', '?'])).not.toThrow();
  });

  it('leaves markup in a subject as text, split like any other', () => {
    const subject = '<img src=x onerror=alert(1)> invoice <script>alert(2)</script>';
    const segments = highlightSegments(subject, highlightTerms('invoice script')?.subject);
    expect(segments).toEqual([
      { text: '<img src=x onerror=alert(1)> ', match: false },
      { text: 'invoice', match: true },
      { text: ' <', match: false },
      { text: 'script', match: true },
      { text: '>alert(2)</', match: false },
      { text: 'script', match: true },
      { text: '>', match: false },
    ]);
    // A query that is markup is only ever a term to find
    expect(marked('<b>bold</b>', '<b>', 'subject')).toBe('[<b>]bold</b>');
  });

  it('stays fast and bounded on very long text', () => {
    const long = 'needle hay '.repeat(200_000);
    const started = performance.now();
    const segments = highlightSegments(long, ['needle', 'hay', 'e']);
    expect(performance.now() - started).toBeLessThan(200);
    expect(segments.filter((s) => s.match).length).toBeLessThanOrEqual(50);
    expect(segments.map((s) => s.text).join('')).toBe(long);
    // Same for a long text that is not plain ASCII
    const accented = 'café nœud '.repeat(100_000);
    const again = highlightSegments(accented, ['cafe']);
    expect(again.filter((s) => s.match).length).toBeLessThanOrEqual(50);
    expect(again.map((s) => s.text).join('')).toBe(accented);
  });
});
