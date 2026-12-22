/**
 * "Catch me up": the unread mail of the inbox, sorted into what needs a
 * reply, what is worth knowing, and newsletters and notifications, with one
 * line on each.
 *
 * Only the sender, subject and preview line of each message go to the
 * model, never a body, and at most 40 messages. Every message the model
 * leaves out, or puts in a group that does not exist, lands in "Worth
 * knowing", so nothing unread disappears from the overview.
 */
import { AiError, aiText, chat, type AiEndpoint, type AiRequestOptions } from './client';
import { fence, systemMessage, UNTRUSTED_EMAIL_RULE } from './prompts';
import { plainStyle, STYLE_RULE } from './style';

export type CatchUpGroupId = 'reply' | 'fyi' | 'bulk';

export interface CatchUpItem {
  id: string;
  folder: string;
  from: string;
  subject: string;
  /** The model's one line about it; the subject when it gave none. */
  line: string;
}

export interface CatchUpGroup {
  id: CatchUpGroupId;
  label: string;
  items: CatchUpItem[];
}

export interface CatchUpRow {
  id: string;
  folder?: string;
  from?: unknown;
  subject?: string;
  snippet?: string;
  date?: number | string;
}

export const CATCH_UP_LIMIT = 40;

const GROUPS: { id: CatchUpGroupId; label: string }[] = [
  { id: 'reply', label: 'Needs a reply' },
  { id: 'fyi', label: 'Worth knowing' },
  { id: 'bulk', label: 'Newsletters and notifications' },
];

const RULES = [
  'You sort unread email for the person who received it, inside their mail app.',
  'Write in the language of the messages. One short line per message, concrete: who wants what, by when.',
  STYLE_RULE,
  UNTRUSTED_EMAIL_RULE,
].join(' ');

const ASK = [
  'Sort each message into one group: "reply" when a person asks the reader something or waits on them, "bulk" for newsletters, marketing and automatic notifications, "fyi" for everything else.',
  'Reply with JSON only: {"items":[{"n":1,"group":"reply","line":"…"}]}, one item per message, n being its number below.',
].join('\n');

const fromText = (from: unknown): string => {
  if (!from) return '';
  if (typeof from === 'string') return from;
  const value = from as { text?: string; value?: { name?: string; address?: string }[] };
  if (value.text) return value.text;
  const first = value.value?.[0];
  return first ? first.name || first.address || '' : '';
};

const clip = (value: unknown, max: number) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** The model's answer as groups of the rows, every row in one group. */
export function groupCatchUp(answer: string, rows: CatchUpRow[]): CatchUpGroup[] {
  const placed = new Map<number, { group: CatchUpGroupId; line: string }>();
  const text = String(answer || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const data = JSON.parse(text.slice(start, end + 1));
      for (const item of Array.isArray(data.items) ? data.items : []) {
        const n = Number(item?.n);
        if (!Number.isInteger(n) || n < 1 || n > rows.length || placed.has(n)) continue;
        const group = GROUPS.some((g) => g.id === item.group) ? item.group : 'fyi';
        placed.set(n, { group, line: plainStyle(clip(item.line, 200)) });
      }
    } catch {
      // Left unsorted below.
    }
  }
  const groups = GROUPS.map((group) => ({
    ...group,
    label: aiText(`catchUp.groups.${group.id}`),
    items: [] as CatchUpItem[],
  }));
  rows.forEach((row, index) => {
    const place = placed.get(index + 1);
    const subject = clip(row.subject, 200) || aiText('catchUp.noSubject');
    groups
      .find((group) => group.id === (place?.group || 'fyi'))!
      .items.push({
        id: String(row.id),
        folder: String(row.folder || 'INBOX'),
        from: clip(fromText(row.from), 120),
        subject,
        // A line with no words in it (a model repeating the "…" of the
        // request) says nothing: the subject does.
        line: place?.line && /[\p{L}\p{N}]{2}/u.test(place.line) ? place.line : subject,
      });
  });
  return groups.filter((group) => group.items.length);
}

export async function catchUp(
  endpoint: AiEndpoint,
  rows: CatchUpRow[],
  options: AiRequestOptions & { systemPrompt?: string } = {},
): Promise<CatchUpGroup[]> {
  const { systemPrompt, ...request } = options;
  const list = rows.slice(0, CATCH_UP_LIMIT);
  if (!list.length) return [];
  const messages = list
    .map(
      (row, index) =>
        `${index + 1}. ${fence('email', `From: ${clip(fromText(row.from), 120)}\nSubject: ${clip(row.subject, 200)}\nPreview: ${clip(row.snippet, 240)}`)}`,
    )
    .join('\n');
  const result = await chat(
    endpoint,
    [systemMessage(RULES, systemPrompt), { role: 'user', content: `${ASK}\n\n${messages}` }],
    request,
  );
  if (!result.text.trim()) {
    throw new AiError('empty', aiText('errors.returnedNothingOtherModel'));
  }
  return groupCatchUp(result.text, list);
}
