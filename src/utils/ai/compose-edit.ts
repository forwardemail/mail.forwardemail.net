/**
 * Reading from and writing to the message editor for the AI Assistant.
 *
 * The rule is that the user's text is never lost: the assistant's text goes
 * in as a single change that one undo takes back, a replacement only happens
 * when the text it replaces is still what the assistant was shown, and the
 * quoted original and the signature are never part of what is replaced.
 * In the rich editor the change is made by ai-review.ts, from the range
 * proposalRange() gives; the plain-text field is written here.
 */
import type { Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { htmlToPlainText } from '../sanitize.js';
import { markdownToHtml } from './format';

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
 * The part of the message a proposal takes the place of: the selection, the
 * user's own text, or (for new text) an empty range where it goes in.
 */
export function proposalRange(
  snapshot: EditorSnapshot,
  target: ApplyTarget,
): { from: number; to: number } {
  const { own, selection } = snapshot;
  if (target === 'selection' && selection.text) return { from: selection.from, to: selection.to };
  if (target === 'own' || !own.text) return { from: 0, to: own.to };
  const caret = selection.to;
  return caret <= own.to ? { from: caret, to: caret } : { from: own.to, to: own.to };
}

/**
 * Where the user's own text ends: the position of the signature, the quote
 * or its "wrote:" line, or the end of the document. Reads the top level
 * only and decodes nothing, so it is cheap enough to run on every change.
 */
export function editorOwnEnd(editor: Editor): number {
  const { doc } = editor.state;
  let end = doc.content.size;
  let found = false;
  doc.forEach((node, offset) => {
    if (found) return;
    const name = node.type.name;
    const isQuote = name === 'rawHtmlQuote' || name === 'blockquote';
    const isSignature =
      name === 'paragraph' &&
      SIGNATURE_LINE.test(node.firstChild?.text || '') &&
      (node.childCount === 1 || node.child(1).type.name === 'hardBreak');
    if (
      isQuote ||
      isSignature ||
      (name === 'paragraph' && ATTRIBUTION_LINE.test(node.textContent))
    ) {
      found = true;
      end = offset;
    }
  });
  return end;
}

/**
 * Put a model's text into the message at the caret, or at the end of the
 * user's own text when the caret is in the signature or the quote. The text
 * is escaped and read by markdownToHtml, as every proposal is, and goes in
 * as one step of its own that Undo takes back.
 */
export function insertIntoEditor(editor: Editor, text: string): boolean {
  const html = markdownToHtml(text);
  if (!html) return false;
  const at = Math.min(editor.state.selection.to, editorOwnEnd(editor));
  const parent = editor.state.doc.resolve(at).parent;
  // One paragraph into a line that holds text already: part of that line.
  const single = !/<\/p>[^]*<p>/.test(html) && /^<p>[^]*<\/p>$/.test(html);
  const inline = single && parent.isTextblock && parent.content.size > 0;
  // (after a word, a space first)
  const before = inline ? editor.state.doc.textBetween(Math.max(0, at - 1), at) : '';
  const lead = before && !/\s/.test(before) ? ' ' : '';
  return (
    editor
      .chain()
      .focus()
      // (a step of its own: Undo takes out the answer, not what was typed just before)
      .command(({ tr }) => {
        closeHistory(tr);
        return true;
      })
      .insertContentAt(at, inline ? `${lead}${html.slice(3, -4)}` : html)
      .run()
  );
}

/** Whether nothing is written above the signature and the quote. */
export function editorOwnTextEmpty(editor: Editor): boolean {
  const end = editorOwnEnd(editor);
  const { doc } = editor.state;
  if (doc.textBetween(0, end, '\n', '\n').trim()) return false;
  let picture = false;
  doc.nodesBetween(0, end, (node) => {
    if (node.type.name === 'image') picture = true;
    return !picture;
  });
  return !picture;
}

export function textareaOwnTextEmpty(element: HTMLTextAreaElement): boolean {
  for (const line of element.value.split('\n')) {
    if (SIGNATURE_LINE.test(line) || line.startsWith('>') || ATTRIBUTION_LINE.test(line))
      return true;
    if (line.trim()) return false;
  }
  return true;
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
