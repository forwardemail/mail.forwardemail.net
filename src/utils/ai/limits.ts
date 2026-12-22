/**
 * Keeping a request inside what the model can read, and noticing an answer
 * that is not language.
 *
 * A model on the user's own computer often runs with a small context window
 * (Ollama starts most models at 4,096 tokens whatever the model was trained
 * for). A request that is longer is not refused: the server cuts it, the
 * instructions and the tool definitions go first, and the model answers
 * from what is left, sometimes in nonsense. So a request is cut here
 * instead, where it is known which part is mail and which is the question.
 */
import type { AiMessage } from './client';

/** What a local server gives a model when it says nothing else. */
export const DEFAULT_LOCAL_WINDOW = 4096;
/** Tokens kept free for the answer: a quarter of the window, at most this. */
const ANSWER_TOKENS = 1024;
/**
 * Characters counted to a token. Fewer than the usual four, because mail
 * handed over as JSON, addresses and languages other than English take more
 * tokens than plain English prose.
 */
const CHARS_PER_TOKEN = 3;
/** Below this a cut text says too little to be worth sending shorter. */
const MIN_PART_CHARS = 300;
const CUT_MARK = '\n[cut: the rest was too long to include]';

/** How many characters a request may hold for a window of that many tokens. */
export function requestBudget(windowTokens: number, answerTokens?: number): number {
  const answer = Math.min(answerTokens || ANSWER_TOKENS, Math.floor(windowTokens / 4));
  return Math.max(0, windowTokens - answer) * CHARS_PER_TOKEN;
}

const size = (message: AiMessage) =>
  message.content.length +
  ('toolCalls' in message && message.toolCalls ? JSON.stringify(message.toolCalls).length : 0);

/**
 * The latest part of a conversation that fits the budget. It is cut only in
 * front of a user's message, so a tool result is never sent without the
 * call it answers.
 */
export function fitHistory(messages: AiMessage[], budget: number): AiMessage[] {
  let total = messages.reduce((sum, message) => sum + size(message), 0);
  let start = 0;
  while (total > budget) {
    const next = messages.findIndex((message, index) => index > start && message.role === 'user');
    if (next === -1) break;
    for (let i = start; i < next; i += 1) total -= size(messages[i]);
    start = next;
  }
  return messages.slice(start);
}

/**
 * The longest length every text may keep so that together they fit: short
 * texts stay whole and the long ones are cut to the same length.
 */
export function evenCap(lengths: number[], available: number): number {
  const sorted = [...lengths].sort((a, b) => a - b);
  let left = Math.max(0, available);
  for (let i = 0; i < sorted.length; i += 1) {
    const share = Math.floor(left / (sorted.length - i));
    if (sorted[i] > share) return share;
    left -= sorted[i];
  }
  return Infinity;
}

/** The start of a text, marked as cut, with the tag that wraps it still closed. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const closing = /\n?<\/(?:email|draft)>\s*$/.exec(text)?.[0] || '';
  const keep = Math.max(0, max - CUT_MARK.length - closing.length);
  return `${text.slice(0, keep).trimEnd()}${CUT_MARK}${closing}`;
}

/**
 * The conversation, shortened until it fits `budget` characters together
 * with the tool definitions (`fixed`). Earlier turns go first; then what the
 * mailbox lookups returned is cut evenly; then, if it must be, every other
 * text. The instructions and the latest question are the last to be cut.
 */
export function fitRequest(messages: AiMessage[], budget: number, fixed = 0): AiMessage[] {
  const total = (list: AiMessage[]) => list.reduce((sum, message) => sum + size(message), fixed);
  if (total(messages) <= budget) return messages;
  const system = messages.filter((message) => message.role === 'system');
  const rest = messages.filter((message) => message.role !== 'system');
  let kept = [...system, ...fitHistory(rest, budget - total(system))];

  const shorten = (pick: (message: AiMessage, index: number) => boolean) => {
    if (total(kept) <= budget) return;
    const chosen = kept.map(pick);
    const others = kept.reduce(
      (sum, message, index) =>
        sum + (chosen[index] ? size(message) - message.content.length : size(message)),
      fixed,
    );
    const lengths = kept.filter((_, index) => chosen[index]).map((m) => m.content.length);
    if (!lengths.length) return;
    const cap = Math.max(MIN_PART_CHARS, evenCap(lengths, budget - others));
    kept = kept.map((message, index) =>
      chosen[index] && message.content.length > cap
        ? { ...message, content: cutText(message.content, cap) }
        : message,
    );
  };
  const lastUser = kept.map((message) => message.role).lastIndexOf('user');
  shorten((message) => message.role === 'tool');
  shorten((message, index) => message.role !== 'system' && index !== lastUser);
  shorten((message) => message.role !== 'system');
  shorten(() => true);
  return kept;
}

// ── An answer that is not language ───────────────────────────────────────

const SCRIPTS = [
  /\p{Script=Latin}/u,
  /\p{Script=Cyrillic}/u,
  /\p{Script=Greek}/u,
  /\p{Script=Arabic}/u,
  /\p{Script=Hebrew}/u,
  /\p{Script=Devanagari}/u,
  /\p{Script=Thai}/u,
  /\p{Script=Armenian}/u,
  /\p{Script=Georgian}/u,
];

// A Latin name stands directly against the letters of these in normal writing:
// Hebrew and Arabic prefixes, Hindi postpositions, Thai without spaces.
const JOINS_LATIN = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Thai}]/u;

/** A run of letters written in two alphabets at once, as "дивизиounglish" is. */
const mixesAlphabets = (word: string): boolean => {
  for (const letters of word.match(/\p{L}+/gu) || []) {
    const run = JOINS_LATIN.test(letters) ? letters.replace(/\p{Script=Latin}+/gu, '') : letters;
    if (SCRIPTS.filter((script) => script.test(run)).length > 1) return true;
  }
  return false;
};

/** A closing bracket in the middle of a word with nothing opened: "maya)r}". */
const strayBracket = (word: string): boolean => {
  const at = word.search(/\p{L}[)\]}]\p{L}/u);
  if (at === -1) return false;
  const closer = word[at + 1];
  const opener = closer === ')' ? '(' : closer === ']' ? '[' : '{';
  return !word.slice(0, at + 1).includes(opener);
};

/**
 * Whether a text is plainly not language: words in two alphabets at once,
 * brackets closing inside words, control characters. A model writes this
 * when it was handed more than fits its context window, or a prompt in a
 * form it was not trained on. It takes several such words, so a name, a
 * formula or a line of code in a real answer is not held against it.
 */
export function looksLikeGibberish(text: string): boolean {
  const value = String(text || '');
  // Control characters and the mark left by bytes that were not text.
  // eslint-disable-next-line no-control-regex -- looking for exactly these
  const broken = (value.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/g) || []).length;
  if (broken >= 3) return true;
  const words = value.split(/\s+/).filter(Boolean);
  if (words.length < 5) return false;
  let mixed = 0;
  let stray = 0;
  for (const word of words) {
    if (mixesAlphabets(word)) mixed += 1;
    else if (strayBracket(word) || /\p{L}\(\)\p{L}/u.test(word)) stray += 1;
  }
  const odd = mixed + stray;
  return odd >= 3 && (mixed >= 1 || odd / words.length >= 0.1) && odd / words.length >= 0.04;
}
