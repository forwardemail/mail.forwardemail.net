/**
 * "Summarize" in the reader: a few points about a conversation, each linked
 * to the message it comes from, and what it asks of the reader, with a date
 * when there is one.
 *
 * The thread is read the way the chat reads it (summarize_thread in
 * tools.ts): from this device, PGP messages that are still encrypted left
 * out, and every message wrapped as untrusted text. The model is asked for
 * JSON; a model that answers in prose still gives a summary, just without
 * the links and the dates.
 *
 * Summaries are kept in memory for the session only, by account, message
 * and the newest message of the thread, so opening the message again shows
 * the same summary without asking again, and a new reply makes a new one.
 * Nothing of it is written to disk.
 */
import { localDateOf } from '../ical-datetime';
import {
  AiError,
  aiText,
  chat,
  requestChars,
  type AiEndpoint,
  type AiMessage,
  type AiRequestOptions,
} from './client';
import { cutText, evenCap } from './limits';
import { systemMessage, UNTRUSTED_EMAIL_RULE } from './prompts';
import { plainStyle, STYLE_RULE } from './style';
import { createMailboxTools, createSourceBook, type ChatSource, type MailboxReader } from './tools';

export interface SummaryPoint {
  text: string;
  sources: ChatSource[];
}

export interface SummaryNeed {
  text: string;
  /** ISO date-time (midnight here for a day without a time), or null when there is none. */
  due: string | null;
}

export interface ThreadSummary {
  points: SummaryPoint[];
  needs: SummaryNeed[];
  /** Messages in the conversation, as read. */
  count: number;
}

const RULES = [
  'You summarize email conversations for the person who received them, inside their mail app.',
  'Write in the language of the conversation. Be brief and concrete: names, amounts, dates.',
  STYLE_RULE,
  UNTRUSTED_EMAIL_RULE,
].join(' ');

const ASK = [
  'Summarize the conversation above. Reply with JSON only, in this shape:',
  '{"points":[{"text":"…","refs":[1]}],"needs":[{"text":"…","due":"YYYY-MM-DDTHH:MM"}]}',
  'points: at most 4 short sentences on what the conversation says. Each point is an object with its text and the ref numbers of the messages it comes from, never a plain string.',
  'needs: at most 3 things the reader is asked to do, each with its deadline as an ISO date or date-time, or null. An empty list when nothing is asked of them.',
  'A date written without a year, like "Jan 6" or "Friday", means the next one on or after today.',
].join('\n');

/** The JSON a model meant, when it left off the braces or added a comma. */
const readJson = (text: string): Record<string, unknown> | null => {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  const tries = [
    start !== -1 && end > start ? text.slice(start, end + 1) : '',
    /"(points|needs)"\s*:/.test(text) ? `{${text.replace(/^[\s{]+|[\s},]+$/g, '')}}` : '',
  ];
  for (const candidate of tries) {
    if (!candidate) continue;
    for (const json of [candidate, candidate.replace(/,(\s*[\]}])/g, '$1')]) {
      try {
        const data = JSON.parse(json);
        if (data && typeof data === 'object') return data;
      } catch {
        // The next way of reading it.
      }
    }
  }
  return null;
};

const cache = new Map<string, ThreadSummary>();
const CACHE_SIZE = 50;

export const summaryKey = (account: string, id: string, newest: string) =>
  `${account}\u0000${id}\u0000${newest}`;

export function cachedSummary(key: string): ThreadSummary | undefined {
  return cache.get(key);
}

export function forgetSummaries(): void {
  cache.clear();
}

const str = (value: unknown, max: number) =>
  String(value ?? '')
    .trim()
    .slice(0, max);

const validDue = (value: unknown): string | null => {
  const text = str(value, 40);
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?/.test(text)) return null;
  if (Number.isNaN(new Date(text).getTime())) return null;
  // A date alone would be read as midnight UTC, the day before in the Americas.
  return text.length === 10 ? `${text}T00:00` : text;
};

/**
 * Some models write a point as a plain string with its refs inside it, as
 * in "Sam wants a venue [1][2]". Read that as the object the prompt asks for.
 */
const pointFields = (point: unknown): { text?: unknown; refs?: unknown } => {
  if (typeof point !== 'string') return (point as { text?: unknown; refs?: unknown }) ?? {};
  const refs = [...point.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)].flatMap((match) =>
    match[1].split(',').map(Number),
  );
  return { text: point.replace(/\s*\[\d+(?:\s*,\s*\d+)*\]/g, ''), refs };
};

/** The model's answer as a summary, from JSON when it gave some, else from its lines. */
export function parseSummary(
  answer: string,
  sourceOf: (ref: number) => ChatSource | undefined,
): Pick<ThreadSummary, 'points' | 'needs'> {
  const text = String(answer || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```[a-z]*/gi, '')
    .trim();
  {
    const data = readJson(text) as { points?: unknown; needs?: unknown } | null;
    if (data) {
      const points = (Array.isArray(data.points) ? data.points : [])
        .map(pointFields)
        .map((point: { text?: unknown; refs?: unknown }) => ({
          text: plainStyle(str(point?.text, 400)),
          sources: (Array.isArray(point?.refs) ? point.refs : [])
            .map((ref: unknown) => sourceOf(Number(ref)))
            .filter((source: ChatSource | undefined): source is ChatSource => Boolean(source))
            .slice(0, 5),
        }))
        .filter((point: SummaryPoint) => /\p{L}{2}/u.test(point.text))
        .slice(0, 6);
      const needs = (Array.isArray(data.needs) ? data.needs : [])
        .map((need: { text?: unknown; due?: unknown }) => ({
          text: plainStyle(str(need?.text, 300)),
          due: validDue(need?.due),
        }))
        .filter((need: SummaryNeed) => /\p{L}{2}/u.test(need.text))
        .slice(0, 4);
      if (points.length || needs.length) return { points, needs };
    }
  }
  // Prose, or JSON too broken to read: its sentences, without the notation.
  const points = text
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*(?:[-*\u2022]|\d+[.)])\s*/, '')
        .replace(/^\s*"?(?:points|needs|text|refs|due)"?\s*:\s*/i, '')
        .replace(/^[\s"'[\]{},]+|[\s"'[\]{},]+$/g, '')
        .trim(),
    )
    // A line still holding JSON (an answer cut off mid-way) is notation, not a point.
    .filter((line) => /\p{L}{2}/u.test(line) && !/[{}]|"\w+"\s*:/.test(line))
    .slice(0, 6)
    .map((line) => ({ text: plainStyle(line.slice(0, 400)), sources: [] }));
  return { points, needs: [] };
}

export interface SummarizeRequest {
  account: string;
  /** Any message of the conversation. */
  id: string;
  endpoint: AiEndpoint;
  reader: MailboxReader;
  systemPrompt?: string;
  signal?: AbortSignal;
  /** Where the summary is kept for this session; see summaryKey. */
  key?: string;
  /** Request options for tests (a fake fetch). */
  options?: Pick<AiRequestOptions, 'fetch'>;
}

export async function summarizeThread(request: SummarizeRequest): Promise<ThreadSummary> {
  const sources = createSourceBook();
  const tools = createMailboxTools(request.account, request.reader, { sources });
  const thread = JSON.parse(
    await tools.run({ id: 'summary', name: 'summarize_thread', arguments: { id: request.id } }),
  );
  if (thread.error || !Array.isArray(thread.messages) || !thread.messages.length) {
    throw new AiError('empty', aiText('errors.notStoredForSummary'));
  }
  const system = systemMessage(RULES, request.systemPrompt);
  // The question comes after the conversation: a small model answers what it
  // read last, and otherwise repeats the instructions back.
  const about = `The reader is ${request.account}. Today is ${localDateOf(new Date())}.`;
  const ask = `${about}\n${ASK}`;
  // A model with a small context window gets every message of the thread
  // cut to the same length, rather than the thread cut off before its end.
  const budget = await requestChars(request.endpoint, {
    ...request.options,
    signal: request.signal,
  });
  if (budget) {
    const texts: string[] = thread.messages.map((message: { text?: string }) =>
      String(message.text || ''),
    );
    const others =
      system.content.length + ask.length + JSON.stringify(thread).length - texts.join('').length;
    const cap = Math.max(
      200,
      evenCap(
        texts.map((text) => text.length),
        budget - others - 100,
      ),
    );
    for (const message of thread.messages) message.text = cutText(String(message.text || ''), cap);
  }
  const messages: AiMessage[] = [
    system,
    {
      role: 'user',
      content: `${about}\n\nThe conversation, oldest first:\n${JSON.stringify(thread)}\n\n${ASK}`,
    },
  ];
  const result = await chat(request.endpoint, messages, {
    ...request.options,
    signal: request.signal,
  });
  const parsed = parseSummary(result.text, (ref) => sources.byRef(ref));
  if (!parsed.points.length && !parsed.needs.length) {
    throw new AiError('empty', aiText('errors.noSummary'));
  }
  const summary: ThreadSummary = {
    ...parsed,
    count: Number(thread.total_messages) || thread.messages.length,
  };
  if (request.key) {
    if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value as string);
    cache.set(request.key, summary);
  }
  return summary;
}
