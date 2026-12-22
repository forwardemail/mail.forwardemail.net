/**
 * What a model writes, turned into something the app can show.
 *
 * Two readers, for two places:
 *
 * - `markdownToHtml` / `markdownToPlain` write text into an email. Models
 *   are asked for plain paragraphs with a little Markdown (lists, bold,
 *   italic) and only that much is read. Everything else stays text: the
 *   input is escaped first and the few patterns are matched on the escaped
 *   text.
 * - `answerHtml` shows an answer in the assistant's panel, while it is
 *   being written and when it is done: Markdown read by `marked`, then
 *   cleaned by DOMPurify down to a short list of text elements.
 *
 * Either way no markup a model (or an email it read) produces can reach the
 * page, and nothing it writes can make the app load anything.
 */
import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import { plainStyle } from './style';

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Bold and italic, on text that is already escaped. */
function inline(escaped: string): string {
  return escaped
    .replace(/\*\*(?=\S)([^*]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/__(?=\S)([^_]*?\S)__/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*(?=\S)([^*\n]*?\S)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])_(?=\S)([^_\n]*?\S)_(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
}

const FENCE = /^\s{0,3}(```|~~~)/;
// A line that is one short word and nothing else: no list marker, no table.
const LONE_WORD = /^\s*(?![-*+>#|]\s*$)[^\s|]{1,24}\s*$/;
// Written without spaces between words, so a whole sentence looks like one.
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const NOISE_RUN = 6;

/**
 * A model's text with its noise taken out, before it is read as Markdown:
 * Windows line endings, a thinking block left in the text, and the fault of
 * some servers that send one word to a line (often with a blank line after
 * each). Six or more such lines in a row are joined back into a sentence;
 * lists, tables and code are never touched.
 */
export function tidyModelText(text: string): string {
  const lines = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, '')
    .split('\n');
  const out: string[] = [];
  let fenced = false;
  // The words of the run being read, and the lines they came on.
  let run: string[] = [];
  let held: string[] = [];
  const flush = () => {
    if (run.length >= NOISE_RUN) {
      out.push(run.join(' ').replace(/ ([,.;:!?%)\]])/g, '$1'));
      // (the blank line that ended the run still separates what follows)
      if (held.at(-1) === '') out.push('');
    } else out.push(...held);
    run = [];
    held = [];
  };
  for (const line of lines) {
    if (FENCE.test(line)) {
      flush();
      fenced = !fenced;
      out.push(line);
    } else if (fenced) out.push(line);
    else if (!line.trim()) {
      if (run.length) held.push('');
      else out.push(line);
    } else if (LONE_WORD.test(line) && !NUMBERED_MARK.test(line) && !UNSPACED.test(line)) {
      run.push(line.trim());
      held.push(line);
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out.join('\n');
}

const NUMBERED_MARK = /^\s*\d+[.)]\s*$/;
const BULLET = /^\s*[-*\u2022]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*)$/;

type Block =
  { kind: 'p'; lines: string[] } | { kind: 'ul' | 'ol'; items: string[]; start?: number };

function blocks(text: string): Block[] {
  const out: Block[] = [];
  let current = null as Block | null;
  // A blank line ends a paragraph, but not a list: models often put one
  // between numbered items, and closing the list there made every item a
  // list of its own, each numbered 1.
  let blank = false;
  // The number of the open numbered list's last item: after a blank line, a
  // "1." starts a new list when the open one counted past 1 (two lists),
  // and continues it when the model numbers every item 1.
  let lastNumber = 0;
  const lines = tidyModelText(text).split('\n');
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) {
      blank = true;
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    const kind = bullet ? 'ul' : numbered ? 'ol' : null;
    const number = numbered ? parseInt(numbered[0], 10) : 0;
    if (blank && (current?.kind !== kind || (numbered && number <= 1 && lastNumber > 1)))
      current = null;
    blank = false;
    if (bullet || numbered) {
      const item = (bullet || numbered)![1];
      if (current?.kind === kind) current.items.push(item);
      else {
        // A list that picks up after a paragraph keeps its numbers.
        const start = numbered ? number : 1;
        out.push((current = { kind: kind!, items: [item], ...(start !== 1 ? { start } : {}) }));
      }
      lastNumber = number;
      continue;
    }
    // A heading is written as a bold line: email has no use for <h1>.
    const heading = HEADING.exec(line);
    const content = heading ? `**${heading[1].replace(/\*\*/g, '')}**` : line;
    if (current?.kind === 'p' && !heading) current.lines.push(content);
    else {
      out.push((current = { kind: 'p', lines: [content] }));
      if (heading) current = null;
    }
  }
  return out;
}

/**
 * Editor HTML (paragraphs, lists, bold, italic) from a model's answer.
 * Every character of the answer is escaped before any of this is applied.
 */
export function markdownToHtml(text: string): string {
  return blocks(text)
    .map((block) =>
      block.kind === 'p'
        ? `<p>${block.lines.map((line) => inline(escapeHtml(line.trim()))).join('<br>')}</p>`
        : `<${block.kind}${block.start !== undefined ? ` start="${block.start}"` : ''}>${block.items
            .map((item) => `<li><p>${inline(escapeHtml(item.trim()))}</p></li>`)
            .join('')}</${block.kind}>`,
    )
    .join('');
}

/** The answer as plain text, for the plain-text editor: markers of emphasis dropped. */
export function markdownToPlain(text: string): string {
  return blocks(text)
    .map((block) =>
      block.kind === 'p'
        ? block.lines.map((line) => stripEmphasis(line.trim())).join('\n')
        : block.items
            .map((item, index) =>
              block.kind === 'ul'
                ? `- ${stripEmphasis(item.trim())}`
                : `${(block.start ?? 1) + index}. ${stripEmphasis(item.trim())}`,
            )
            .join('\n'),
    )
    .join('\n\n');
}

function stripEmphasis(line: string): string {
  return line
    .replace(/\*\*(?=\S)([^*]*?\S)\*\*/g, '$1')
    .replace(/__(?=\S)([^_]*?\S)__/g, '$1')
    .replace(/(^|[\s(])\*(?=\S)([^*\n]*?\S)\*(?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/(^|[\s(])_(?=\S)([^_\n]*?\S)_(?=[\s).,;:!?]|$)/g, '$1$2');
}

/** Words in a text, for "51 words → 14". */
export const countWords = (text: string): number =>
  (String(text || '').match(/[\p{L}\p{N}]+(?:['\u2019-][\p{L}\p{N}]+)*/gu) || []).length;

// ── An answer in the assistant's panel ───────────────────────────────────

const ANSWER_TAGS = [
  'p',
  'br',
  'strong',
  'b',
  'em',
  'i',
  'del',
  's',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'a',
];
const ANSWER_LINK = /^(?:https?:\/\/|mailto:)/i;

// HTML a model writes is shown as the text it is, never read as markup.
const answerMarkdown = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html: (html: string) => escapeHtml(html),
    // No pictures: showing one would fetch an address the model chose.
    image: (_href: string, _title: string | null, text: string) => escapeHtml(text || ''),
  },
});

let purifier: ReturnType<typeof DOMPurify> | null = null;
/** A DOMPurify of the assistant's own, so its link rule touches nothing else. */
const answerPurifier = () => {
  if (purifier) return purifier;
  purifier = DOMPurify(window);
  purifier.addHook('afterSanitizeAttributes', (node) => {
    if (node.nodeName !== 'A') return;
    if (!ANSWER_LINK.test(node.getAttribute('href') || '')) node.removeAttribute('href');
    else {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer nofollow');
    }
  });
  return purifier;
};

/**
 * Markdown that is still being written, closed where it was left open, so
 * half a **bold** or half a link does not flicker as raw marks. (A code
 * fence left open is already read as code to the end.)
 */
function closeOpenMarkdown(text: string): string {
  const fences = text.match(/^\s{0,3}(```|~~~)/gm) || [];
  if (fences.length % 2) return text;
  const at = text.lastIndexOf('\n') + 1;
  // A link whose address has not finished arriving: its words only.
  let last = text.slice(at).replace(/\[([^\]\n]*)\]\([^)\n]*$/, '$1');
  if ((last.match(/`/g) || []).length % 2) last += '`';
  else if ((last.match(/\*\*/g) || []).length % 2) {
    last = /\*\*\s*$/.test(last) ? last.replace(/\*\*\s*$/, '') : `${last.trimEnd()}**`;
  }
  return text.slice(0, at) + last;
}

export interface AnswerHtmlOptions {
  /** The answer is still arriving: Markdown left open is closed for now. */
  streaming?: boolean;
  /** The name of the button that copies a block of code; none without it. */
  copyLabel?: string;
}

/**
 * An answer as HTML for the assistant's panel. Only text elements come out
 * (paragraphs, lists, tables, code, headings, emphasis, links): no images,
 * frames, forms, styles, scripts or handlers, and no attribute but a link's
 * address, which must be http, https or mailto and opens in a new tab.
 */
export function answerHtml(text: string, options: AnswerHtmlOptions = {}): string {
  const tidy = plainStyle(tidyModelText(text));
  const parsed = answerMarkdown.parse(options.streaming ? closeOpenMarkdown(tidy) : tidy, {
    async: false,
  }) as string;
  const clean = answerPurifier().sanitize(parsed, {
    ALLOWED_TAGS: ANSWER_TAGS,
    ALLOWED_ATTR: ['href', 'start'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOWED_URI_REGEXP: ANSWER_LINK,
  });
  if (!options.copyLabel) return clean;
  const label = escapeHtml(options.copyLabel);
  return clean
    .replace(
      /<pre>/g,
      `<div class="fe-ai-code"><button type="button" class="fe-ai-copy" data-ai-copy>${label}</button><pre>`,
    )
    .replace(/<\/pre>/g, '</pre></div>');
}
