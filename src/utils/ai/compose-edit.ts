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
import { lineNodes } from './ai-review';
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
const FORWARD_LINE = /^-{5,} ?Forwarded message ?-{5,}/i;
// The line the app writes over the quote of a reply, "On <date>, <name> wrote:"
const REPLY_LINE = /^On (?=.*\p{N}).+, .+ wrote:\s*$/u;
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
  const boundary = editorOwnEnd(editor);
  let quoted = '';
  // (a quote may follow the signature)
  doc.nodesBetween(boundary, doc.content.size, (node) => {
    if (quoted) return false;
    if (node.type.name === 'rawHtmlQuote') quoted = decodeRaw(node.attrs.raw);
    else if (node.type.name === 'blockquote') quoted = node.textContent;
    return !quoted;
  });
  quoted ||= quotedIn(doc.textBetween(boundary, doc.content.size, '\n', '\n').split('\n'));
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
 * with its "wrote:" line, or the end of the document. The user can write
 * "wrote:" too, so the line only counts right over a quote (or a quote's lines
 * as text, which start with ">"). Reads the top level only and decodes
 * nothing, so it is cheap enough to run on every change.
 */
export function editorOwnEnd(editor: Editor): number {
  const { doc } = editor.state;
  let end = doc.content.size;
  let found = false;
  let attribution = -1;
  doc.forEach((node, offset) => {
    if (found) return;
    const name = node.type.name;
    const text = node.textContent;
    const isQuote =
      name === 'rawHtmlQuote' ||
      name === 'blockquote' ||
      (name === 'paragraph' && attribution !== -1 && text.startsWith('>'));
    const isSignature =
      name === 'paragraph' &&
      SIGNATURE_LINE.test(node.firstChild?.text || '') &&
      (node.childCount === 1 || node.child(1).type.name === 'hardBreak');
    if (isQuote || isSignature || (name === 'paragraph' && FORWARD_LINE.test(text))) {
      found = true;
      end = isQuote && attribution !== -1 ? attribution : offset;
    } else if (text.trim() || name !== 'paragraph') {
      attribution = name === 'paragraph' && ATTRIBUTION_LINE.test(text) ? offset : -1;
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
  const inline = parent.isTextblock && parent.content.size > 0;
  // (after a word, a space first)
  const before = inline ? editor.state.doc.textBetween(Math.max(0, at - 1), at) : '';
  const line = inline ? lineNodes(editor, html, before && !/\s/.test(before) ? ' ' : '') : null;
  return (
    editor
      .chain()
      .focus()
      // (a step of its own: Undo takes out the answer, not what was typed just before)
      .command(({ tr }) => {
        closeHistory(tr);
        return true;
      })
      .insertContentAt(at, line ?? html)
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

/**
 * Whether the quote starts at this line: at a ">", at the "wrote:" line over
 * it, or at the app's own such line (a reopened draft's quote has no ">").
 */
function quoteStartsAt(lines: string[], index: number): boolean {
  const line = lines[index];
  if (line.startsWith('>') || FORWARD_LINE.test(line) || REPLY_LINE.test(line)) return true;
  if (!/wrote:\s*$/i.test(line)) return false;
  const next = lines.slice(index + 1).find((later) => later.trim());
  return next === undefined || next.startsWith('>');
}

/** The quote in these lines, without its ">" marks. */
function quotedIn(lines: string[]): string {
  const start = lines.findIndex((_, at) => quoteStartsAt(lines, at));
  if (start === -1) return '';
  return lines
    .slice(start)
    .map((line) => line.replace(/^>+ ?/, ''))
    .join('\n')
    .trim();
}

export function textareaOwnTextEmpty(element: HTMLTextAreaElement): boolean {
  const lines = element.value.split('\n');
  for (const [i, line] of lines.entries()) {
    if (SIGNATURE_LINE.test(line) || quoteStartsAt(lines, i)) return true;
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
    const isQuote = quoteStartsAt(lines, i);
    if (isSignature || isQuote) {
      boundary = offset;
      quoted = quotedIn(lines.slice(i));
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
