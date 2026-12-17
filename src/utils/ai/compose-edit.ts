/**
 * Reading from and writing to the message editor for the AI Assistant.
 *
 * The rule is that the user's text is never lost: the assistant's text goes
 * in as a single change that one undo takes back, a replacement only happens
 * when the message is still exactly what the assistant was shown, and the
 * quoted original and the signature are never part of what is replaced.
 */
import type { Editor } from '@tiptap/core';
import { htmlToPlainText } from '../sanitize.js';

export type ApplyTarget = 'selection' | 'own' | 'insert';

interface Range {
  from: number;
  to: number;
  text: string;
}

export interface EditorSnapshot {
  /** The message as the assistant saw it: a ProseMirror doc, or the textarea's text. */
  seen: unknown;
  /** The user's own writing: everything above the signature and the quote. */
  own: Range;
  selection: Range;
  /** The quoted original, as text. */
  quoted: string;
}

const SIGNATURE_LINE = /^--\s?$/;
const ATTRIBUTION_LINE = /(wrote:|^-{5,} ?Forwarded message ?-{5,})/i;

const decodeRaw = (raw: string): string => {
  try {
    return htmlToPlainText(decodeURIComponent(escape(atob(raw || ''))));
  } catch {
    return '';
  }
};

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Plain text as editor paragraphs. The text is escaped: none of it is markup. */
export function textToEditorHtml(text: string): string {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .split(/\n{2,}/)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

// ── Rich text ────────────────────────────────────────────────────────────

export function readEditor(editor: Editor): EditorSnapshot {
  const { doc, selection } = editor.state;
  let boundary = doc.content.size;
  let quoted = '';
  let previous: { offset: number; text: string } | null = null;
  let found = false;
  doc.forEach((node, offset) => {
    if (found) return;
    const text = node.textContent;
    const isQuote = node.type.name === 'rawHtmlQuote' || node.type.name === 'blockquote';
    if (isQuote) {
      found = true;
      quoted = node.type.name === 'rawHtmlQuote' ? decodeRaw(node.attrs.raw) : text;
      // The "On <date>, <sender> wrote:" line belongs to the quote.
      boundary = previous && ATTRIBUTION_LINE.test(previous.text) ? previous.offset : offset;
    } else if (
      node.type.name === 'paragraph' &&
      SIGNATURE_LINE.test(node.firstChild?.text || '') &&
      (node.childCount === 1 || node.child(1).type.name === 'hardBreak')
    ) {
      found = true;
      boundary = offset;
      // (a quote may follow the signature)
      doc.nodesBetween(offset, doc.content.size, (later) => {
        if (!quoted && later.type.name === 'rawHtmlQuote') quoted = decodeRaw(later.attrs.raw);
        return !quoted;
      });
    }
    previous = { offset, text };
  });
  const from = Math.min(selection.from, selection.to);
  const to = Math.max(selection.from, selection.to);
  return {
    seen: doc,
    own: { from: 0, to: boundary, text: doc.textBetween(0, boundary, '\n\n', '\n').trim() },
    selection: {
      from,
      to,
      text: from === to ? '' : doc.textBetween(from, to, '\n\n', '\n').trim(),
    },
    quoted,
  };
}

/**
 * Put the assistant's text in the editor as one undoable change.
 * Returns 'replaced' when it took the place of the text it was made from,
 * and 'inserted' when it was added and nothing was removed.
 */
export function applyToEditor(
  editor: Editor,
  snapshot: EditorSnapshot,
  text: string,
  target: ApplyTarget,
): 'replaced' | 'inserted' {
  const html = textToEditorHtml(text);
  const { doc, selection } = editor.state;
  // (a snapshot of the plain text field, taken before a switch to rich text, is not a doc)
  const seen = typeof snapshot.seen === 'object' ? (snapshot.seen as typeof doc) : null;
  const unchanged = seen !== null && doc.eq(seen);
  const { own } = snapshot;
  const hasMoreBelow = seen !== null && own.to < seen.content.size;

  let range: { from: number; to: number };
  let replaced = false;
  // One paragraph goes into the sentence it belongs to instead of splitting it.
  const inline =
    /^<p>[^]*<\/p>$/.test(html) && html.indexOf('<p>', 1) === -1 ? html.slice(3, -4) : html;
  let content = html;
  if (!unchanged) {
    // The message was edited while the assistant wrote. Add, never replace.
    range = { from: selection.to, to: selection.to };
  } else if (target === 'selection' && snapshot.selection.text) {
    range = { from: snapshot.selection.from, to: snapshot.selection.to };
    replaced = true;
    content = inline;
  } else if (target === 'own' || !own.text) {
    // Whole blocks, from the top to just above the signature or the quote,
    // with a blank line kept between the new text and what is under it.
    range = { from: 0, to: own.to };
    replaced = Boolean(own.text);
    if (hasMoreBelow) content = `${html}<p></p>`;
  } else {
    const caret = snapshot.selection.to;
    range = caret <= own.to ? { from: caret, to: caret } : { from: own.to, to: own.to };
    if (caret <= own.to) content = inline;
  }
  editor.chain().focus().insertContentAt(range, content).run();
  return replaced ? 'replaced' : 'inserted';
}

// ── Plain text ───────────────────────────────────────────────────────────

export function readTextarea(element: HTMLTextAreaElement): EditorSnapshot {
  const value = element.value;
  const lines = value.split('\n');
  let boundary = value.length;
  let quoted = '';
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const isSignature = SIGNATURE_LINE.test(line);
    const isQuote = line.startsWith('>') || ATTRIBUTION_LINE.test(line);
    if (isSignature || isQuote) {
      boundary = offset;
      const rest = lines.slice(i);
      const start = rest.findIndex((l) => l.startsWith('>') || ATTRIBUTION_LINE.test(l));
      quoted =
        start === -1
          ? ''
          : rest
              .slice(start)
              .map((l) => l.replace(/^>+ ?/, ''))
              .join('\n')
              .trim();
      break;
    }
    offset += line.length + 1;
  }
  const from = element.selectionStart ?? 0;
  const to = element.selectionEnd ?? from;
  return {
    seen: value,
    own: { from: 0, to: boundary, text: value.slice(0, boundary).trim() },
    selection: { from, to, text: value.slice(from, to).trim() },
    quoted,
  };
}

export function applyToTextarea(
  element: HTMLTextAreaElement,
  snapshot: EditorSnapshot,
  text: string,
  target: ApplyTarget,
): 'replaced' | 'inserted' {
  const unchanged = element.value === snapshot.seen;
  const { own } = snapshot;
  let range: { from: number; to: number };
  let replaced = false;
  let insert = text.trim();
  if (!unchanged) {
    const caret = element.selectionEnd ?? element.value.length;
    range = { from: caret, to: caret };
  } else if (target === 'selection' && snapshot.selection.text) {
    range = { from: snapshot.selection.from, to: snapshot.selection.to };
    replaced = true;
  } else if (target === 'own' || !own.text) {
    range = { from: 0, to: own.to };
    replaced = Boolean(own.text);
    if (own.to < element.value.length) insert += '\n\n';
  } else {
    const caret = Math.min(snapshot.selection.to, own.to);
    range = { from: caret, to: caret };
  }
  element.focus();
  element.setSelectionRange(range.from, range.to);
  // execCommand keeps the field's own undo history; setRangeText does not.
  let done = false;
  try {
    done = document.execCommand?.('insertText', false, insert) === true;
  } catch {
    done = false;
  }
  if (!done) {
    element.setRangeText(insert, range.from, range.to, 'end');
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return replaced ? 'replaced' : 'inserted';
}
