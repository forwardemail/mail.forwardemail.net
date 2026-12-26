// Marks the words of a search in a result row's subject, sender and preview.
// Text is only ever split into segments, which the list renders as text nodes:
// nothing here builds HTML, since subjects and previews are a stranger's text.

import { clauseFromToken, isOperator, tokenize } from './search-query.js';

export type HighlightField = 'subject' | 'from' | 'to' | 'snippet';
export type HighlightTerms = Record<HighlightField, string[]>;
export interface HighlightSegment {
  text: string;
  match: boolean;
}

// Limits that keep a row cheap whatever a message or a query holds: the
// characters of a text that are searched (rows show far fewer), the terms of
// a query that are marked, and the marks in one text.
const MAX_TEXT = 2000;
const MAX_TERMS = 24;
const MAX_MARKS = 50;

// The search's own folding (FlexSearch: NFKD, combining marks dropped) and
// lower case, so "resume" marks "Résumé".
export const fold = (text: string): string =>
  text
    .normalize('NFKD')
    .toLowerCase()
    // (a Greek word's last sigma, lower-cased apart from its word, is the same letter)
    .replace(/ς/g, 'σ')
    .replace(/[\u0300-\u036f]/g, '');

const addTerm = (list: string[], value: string) => {
  const term = fold(value).trim();
  if (term && !list.includes(term) && list.length < MAX_TERMS) list.push(term);
};

/**
 * The terms of a query to mark in each field of a row, or null when it has
 * none (no search, or only filters such as is:unread and has:attachment).
 * A word typed alone is marked everywhere; from:, to: and subject: values only
 * in their own field; an operator's name and an excluded term never.
 */
export function highlightTerms(query: string | null | undefined): HighlightTerms | null {
  const raw = String(query || '').trim();
  if (!raw) return null;
  const text: string[] = [];
  const fields = { subject: [] as string[], from: [] as string[], to: [] as string[] };
  let negateNext = false;
  for (const token of tokenize(raw)) {
    if (token === '(' || token === ')') continue;
    const upper = token.toUpperCase();
    if (isOperator(upper)) {
      negateNext = upper === 'NOT';
      continue;
    }
    const clause = clauseFromToken(token);
    const excluded = negateNext || clause.negated;
    negateNext = false;
    if (excluded || !clause.value || typeof clause.value !== 'string') continue;
    if (clause.type === 'text') {
      addTerm(text, clause.value);
      // A quoted phrase is searched as its words, so a row that has them
      // apart is marked too; where they are together the marks join up.
      if (/\s/.test(clause.value)) clause.value.split(/\s+/).forEach((w) => addTerm(text, w));
    } else if (clause.type === 'field') {
      if (clause.field === 'subject') addTerm(fields.subject, clause.value);
      else if (clause.field === 'from') addTerm(fields.from, clause.value);
      else if (['to', 'cc', 'bcc'].includes(clause.field!)) addTerm(fields.to, clause.value);
    }
  }
  if (!text.length && !fields.subject.length && !fields.from.length && !fields.to.length) {
    return null;
  }
  return {
    subject: [...text, ...fields.subject],
    from: [...text, ...fields.from],
    to: [...text, ...fields.to],
    snippet: text,
  };
}

/**
 * Split `text` into plain and matching segments for the given folded terms.
 * Matching ignores case and accents; a segment never ends inside a character
 * (an emoji, or a letter and its combining accents). Linear in the text.
 */
export function highlightSegments(
  text: string | null | undefined,
  terms: string[] | null | undefined,
): HighlightSegment[] {
  const value = text == null ? '' : String(text);
  if (!value) return [];
  if (!terms?.length) return [{ text: value, match: false }];

  const head = value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) : value;
  // `starts[i]` is where, in the text, the character that folded unit `i`
  // came from begins; plain ASCII folds one to one and needs no table.
  let folded: string;
  let starts: number[] | null = null;
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(head)) {
    folded = head.toLowerCase();
  } else {
    folded = '';
    starts = [];
    let at = 0;
    for (const char of head) {
      const f = fold(char);
      for (let i = 0; i < f.length; i += 1) starts.push(at);
      folded += f;
      at += char.length;
    }
    starts.push(head.length);
  }

  // Every occurrence of every term, as [start, end) in the folded text
  const ranges: Array<[number, number]> = [];
  for (const term of terms) {
    if (!term) continue;
    let from = 0;
    while (ranges.length < MAX_MARKS * 4) {
      const hit = folded.indexOf(term, from);
      if (hit === -1) break;
      ranges.push([hit, hit + term.length]);
      from = hit + term.length;
    }
  }
  if (!ranges.length) return [{ text: value, match: false }];
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const toText = (index: number, isEnd: boolean): number => {
    if (!starts) return index;
    let i = index;
    // An end inside a character that folded to several units moves past it
    if (isEnd) while (i < folded.length && i > 0 && starts[i] === starts[i - 1]) i += 1;
    return starts[i];
  };

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  let marks = 0;
  let open: [number, number] | null = null;
  const close = () => {
    if (!open) return;
    const [start, end] = open;
    if (start > cursor) segments.push({ text: value.slice(cursor, start), match: false });
    if (end > start) {
      segments.push({ text: value.slice(start, end), match: true });
      marks += 1;
    }
    cursor = Math.max(cursor, end);
    open = null;
  };
  for (const [a, b] of ranges) {
    if (marks >= MAX_MARKS) break;
    const start = Math.max(toText(a, false), cursor);
    const end = toText(b, true);
    if (end <= start) continue;
    if (open && start <= open[1]) {
      open[1] = Math.max(open[1], end);
    } else {
      close();
      if (marks >= MAX_MARKS) break;
      open = [start, end];
    }
  }
  if (marks < MAX_MARKS) close();
  if (cursor < value.length) segments.push({ text: value.slice(cursor), match: false });
  return segments;
}
