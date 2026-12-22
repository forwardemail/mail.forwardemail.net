/**
 * Plain-language search: "invoices from Acme last month" becomes
 * `from:acme invoice after:2026-11-01 before:2026-12-01`, a query the app's
 * own search runs as usual (utils/search-query.js).
 *
 * Only the words typed and today's date go to the model; no mail does. What
 * comes back is kept only as far as it is a query the app understands:
 * known operators, valid dates, no more than a few words, so the search box
 * always shows the user exactly what was searched.
 */
import { localDateOf } from '../ical-datetime';
import { AiError, aiText, chat, type AiEndpoint, type AiRequestOptions } from './client';
import { systemMessage } from './prompts';

const RULES = [
  'You turn a question about email into a search query for a mail app. Reply with the query only, on one line.',
  'Operators: from:x to:x subject:x in:folder label:x is:unread is:read is:starred has:attachment before:YYYY-MM-DD after:YYYY-MM-DD larger:5mb.',
  'Plain words search the text. Use a few words in their simplest form (invoice, not invoices). Leave out words that only describe the request, like "emails", "find" or "show me".',
  'Quote a value with spaces: from:"Acme Corp". Use dates for time ranges, worked out from today.',
].join('\n');

const FIELDS = new Set(['from', 'to', 'cc', 'subject', 'in', 'folder', 'label']);
const FLAGS = new Set(['unread', 'read', 'starred', 'flagged']);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TOKENS = 10;

/** Whether a query reads like a question rather than search terms. */
export function looksLikeQuestion(text: string): boolean {
  const value = String(text || '').trim();
  if (!value || /\b[a-z_]+:\S/i.test(value)) return false;
  return value.split(/\s+/).length >= 3;
}

/** The model's line as a query of known operators, or '' when nothing of it is. */
export function cleanSearchQuery(answer: string): string {
  const line =
    String(answer || '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/```[a-z]*|```/gi, '')
      .split('\n')
      .map((part) => part.trim())
      .find(Boolean) || '';
  const body = line.replace(/^(query|search)\s*:\s*/i, '');
  // A sentence back ("I cannot help with that.") is an answer, not a search.
  if (/[.!?]$/.test(body) && !/\b[a-z_]+:\S/i.test(body)) return '';
  const tokens = body.match(/-?[a-z_]+:"[^"]*"|"[^"]*"|\S+/gi);
  const kept: string[] = [];
  for (const raw of tokens || []) {
    const negated = raw.startsWith('-') && raw.length > 1;
    const token = negated ? raw.slice(1) : raw;
    const colon = token.indexOf(':');
    let ok = false;
    if (colon === -1 || token.startsWith('"')) {
      ok = /[\p{L}\p{N}]/u.test(token) && token.length <= 60;
    } else {
      const key = token.slice(0, colon).toLowerCase();
      const value = token.slice(colon + 1);
      if (FIELDS.has(key)) ok = value.replace(/"/g, '').trim().length > 0 && value.length <= 80;
      else if (key === 'is') ok = FLAGS.has(value.toLowerCase());
      else if (key === 'has') ok = /^attachments?$/i.test(value);
      else if (key === 'before' || key === 'after' || key === 'on')
        ok = DATE.test(value) && Number.isFinite(Date.parse(value));
      else if (key === 'larger' || key === 'smaller')
        ok = /^\d+(\.\d+)?\s*(b|kb|mb|gb)?$/i.test(value);
    }
    if (ok) kept.push(raw);
    if (kept.length >= MAX_TOKENS) break;
  }
  return kept.join(' ');
}

export async function questionToSearch(
  endpoint: AiEndpoint,
  question: string,
  options: AiRequestOptions & { today?: Date; systemPrompt?: string } = {},
): Promise<string> {
  const { today = new Date(), systemPrompt, ...request } = options;
  const result = await chat(
    endpoint,
    [
      systemMessage(RULES, systemPrompt),
      {
        role: 'user',
        content: `Today is ${localDateOf(today)}.\nQuestion: ${String(question).slice(0, 500)}`,
      },
    ],
    request,
  );
  const query = cleanSearchQuery(result.text);
  if (!query) throw new AiError('empty', aiText('errors.noSearch'));
  return query;
}
