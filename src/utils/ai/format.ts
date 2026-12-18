/**
 * What a model writes, turned into something the app can show.
 *
 * Models are asked for plain paragraphs with a little Markdown (lists, bold,
 * italic). Only that much is read. Everything else stays text: the input is
 * escaped first and the few patterns are matched on the escaped text, so no
 * markup a model (or an email it read) produces can reach the page.
 */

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

const BULLET = /^\s*[-*\u2022]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*)$/;

type Block = { kind: 'p'; lines: string[] } | { kind: 'ul' | 'ol'; items: string[] };

function blocks(text: string): Block[] {
  const out: Block[] = [];
  let current = null as Block | null;
  const lines = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) {
      current = null;
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      const kind = bullet ? 'ul' : 'ol';
      const item = (bullet || numbered)![1];
      if (current?.kind === kind) current.items.push(item);
      else out.push((current = { kind, items: [item] }));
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
        : `<${block.kind}>${block.items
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
                : `${index + 1}. ${stripEmphasis(item.trim())}`,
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
