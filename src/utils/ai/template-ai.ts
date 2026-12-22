/**
 * The AI Assistant and templates: finding what goes in a template's blanks in
 * the email being answered, and which words of a message to make blanks of.
 *
 * Both only suggest. The answer is values and words, never the message: it is
 * checked against the blanks or the text that is there, shown, and put in by
 * the user. The rest of the template cannot change.
 */
import { chat, type AiEndpoint, type AiRequestOptions } from './client';
import { fence, systemMessage, UNTRUSTED_EMAIL_RULE } from './prompts';
import { plainStyle, STYLE_RULE } from './style';
import { blankPattern, cleanBlankName } from '../templates';

type Options = Pick<AiRequestOptions, 'fetch' | 'signal'>;

const JSON_RULE = 'Reply with JSON only: no explanation and no code block.';

/** The first JSON object in an answer, past a model's thinking and code fences. */
const readObject = (answer: string): Record<string, unknown> | null => {
  const text = String(answer || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  const json = text.slice(start, end + 1);
  for (const candidate of [json, json.replace(/,(\s*[\]}])/g, '$1')]) {
    try {
      const data = JSON.parse(candidate);
      if (data && typeof data === 'object') return data;
    } catch {
      // The next way of reading it.
    }
  }
  return null;
};

const NOTHING = /^(null|none|unknown|n\/?a|not (mentioned|stated|given|specified).*|\?+|-+)$/i;

/** The values an answer gives for these blanks, leaving out what it did not know. */
export function parseBlankValues(answer: string, names: string[]): Record<string, string> {
  const data = readObject(answer);
  const values = (data?.values && typeof data.values === 'object' ? data.values : data) as Record<
    string,
    unknown
  > | null;
  const out: Record<string, string> = {};
  if (!values) return out;
  const given = new Map(
    Object.entries(values).map(([key, value]) => [cleanBlankName(key).toLowerCase(), value]),
  );
  for (const name of names) {
    const value = given.get(name.toLowerCase());
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const text = plainStyle(String(value))
      .replace(/[\u27e6\u27e7]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500);
    if (text && !NOTHING.test(text)) out[name] = text;
  }
  return out;
}

export async function findBlankValues(
  endpoint: AiEndpoint,
  request: { names: string[]; draft: string; email: string; systemPrompt?: string },
  options: Options = {},
): Promise<Record<string, string>> {
  const { names, draft, email } = request;
  const rules = [
    'You fill in the blanks of a reply, inside a mail app, from the email it answers.',
    'Use only what the email says. When it does not say what goes in a blank, give null for it. Never guess.',
    'Write each value so that it reads on in its sentence, in the language of the reply.',
    JSON_RULE,
    STYLE_RULE,
    UNTRUSTED_EMAIL_RULE,
  ].join(' ');
  const result = await chat(
    endpoint,
    [
      systemMessage(rules, request.systemPrompt),
      {
        role: 'user',
        content: [
          'The email being answered:',
          fence('email', email),
          'The reply, with its blanks between \u27e6 and \u27e7:',
          fence('draft', draft),
          `Reply in this shape: {"values":{${names.map((name) => `${JSON.stringify(name)}:"text or null"`).join(',')}}}`,
        ].join('\n\n'),
      },
    ],
    options,
  );
  return parseBlankValues(result.text, names);
}

export interface BlankSuggestion {
  /** The words in the message, exactly as they are there. */
  text: string;
  name: string;
}

/** The suggestions that hold up: words that are in the message, none twice. */
export function parseSuggestions(answer: string, message: string): BlankSuggestion[] {
  const data = readObject(answer);
  const list = Array.isArray(data?.blanks) ? data.blanks : [];
  const out: BlankSuggestion[] = [];
  // (words that are in a blank already are no use as one)
  const written = message.replace(blankPattern(), '\n');
  for (const item of list as { text?: unknown; name?: unknown }[]) {
    const text = String(item?.text ?? '').trim();
    const name = cleanBlankName(item?.name);
    if (!name || text.length < 2 || text.length > 300 || /[\u27e6\u27e7\n]/.test(text)) continue;
    if (!written.includes(text)) continue;
    if (out.some((other) => other.text.includes(text) || text.includes(other.text))) continue;
    out.push({ text, name });
    if (out.length === 8) break;
  }
  return out;
}

export async function suggestBlanks(
  endpoint: AiEndpoint,
  request: { message: string; systemPrompt?: string },
  options: Options = {},
): Promise<BlankSuggestion[]> {
  const rules = [
    'You turn an email the user wrote into a template they can send again to someone else.',
    'Find the words that would be different next time: names, dates, amounts, numbers, places, and what is only about this one case.',
    'Copy the words exactly as they are written. Give each a short name in the language of the email.',
    JSON_RULE,
    UNTRUSTED_EMAIL_RULE,
  ].join(' ');
  const result = await chat(
    endpoint,
    [
      systemMessage(rules, request.systemPrompt),
      {
        role: 'user',
        content: [
          fence('draft', request.message),
          'Reply in this shape, with at most 8: {"blanks":[{"text":"exact words from the email","name":"short name"}]}',
        ].join('\n\n'),
      },
    ],
    options,
  );
  return parseSuggestions(result.text, request.message);
}
