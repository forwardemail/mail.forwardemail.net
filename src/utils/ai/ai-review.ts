/**
 * The AI Assistant's proposal, shown in the message itself before it is kept.
 *
 * While a review is open the text it would replace is struck through and the
 * new text is drawn next to it. Both are decorations: the document does not
 * change until the user accepts, and then it changes in one transaction, so
 * one undo takes it back. The user can keep typing meanwhile; the range is
 * carried along with their edits, and if they changed the text inside it the
 * proposal is added instead of replacing anything.
 */
import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { markdownToHtml } from './format';

export interface AiReviewState {
  /** The range the proposal would replace. Equal ends: it is inserted there. */
  from: number;
  to: number;
  /** The text of that range when the review started. */
  original: string;
  /** What the model has written so far. */
  text: string;
  /** Still being written. */
  streaming: boolean;
  /** Drawn inside a paragraph (a selection) or as blocks of its own. */
  inline: boolean;
}

type Meta =
  | { start: Omit<AiReviewState, 'text' | 'streaming'> }
  | { text: string; streaming: boolean }
  | { clear: true };

export const aiReviewKey = new PluginKey<AiReviewState | null>('aiReview');

const textOf = (state: EditorState, from: number, to: number) =>
  state.doc.textBetween(from, to, '\n\n', '\n').trim();

/** Where a proposal shows, and how it goes in. */
export function reviewRangeIsInline(state: EditorState, from: number, to: number): boolean {
  if (from === to) {
    const $pos = state.doc.resolve(from);
    return $pos.parent.inlineContent;
  }
  const $from = state.doc.resolve(from);
  const $to = state.doc.resolve(to);
  return $from.parent.inlineContent && $from.sameParent($to);
}

/** Paragraphs joined by line breaks, for a proposal drawn inside a paragraph. */
const inlineHtml = (html: string) =>
  html
    .replace(/<\/p><p>/g, '<br>')
    .replace(/^<p>/, '')
    .replace(/<\/p>$/, '');

function newTextWidget(review: AiReviewState) {
  return () => {
    const tag = review.inline ? 'span' : 'div';
    const element = document.createElement(tag);
    element.className = `fe-ai-new${review.streaming ? ' fe-ai-streaming' : ''}`;
    element.setAttribute('contenteditable', 'false');
    element.setAttribute('data-testid', 'compose-ai-proposal');
    const html = markdownToHtml(review.text);
    // markdownToHtml escapes every character of the model's text first.
    element.innerHTML = review.inline ? inlineHtml(html) : html || '<p></p>';
    if (review.inline && review.from !== review.to) element.prepend(document.createTextNode(' '));
    return element;
  };
}

function decorations(state: EditorState, review: AiReviewState | null) {
  if (!review) return DecorationSet.empty;
  const list: Decoration[] = [];
  if (review.from < review.to) {
    list.push(Decoration.inline(review.from, review.to, { class: 'fe-ai-old' }));
  }
  list.push(
    Decoration.widget(review.to, newTextWidget(review), {
      side: 1,
      // A new key each time the text changes, so the widget is drawn again.
      key: `ai-new-${review.streaming ? 's' : 'd'}-${review.text.length}`,
      ignoreSelection: true,
    }),
  );
  return DecorationSet.create(state.doc, list);
}

export const AiReview = Extension.create({
  name: 'aiReview',
  addProseMirrorPlugins() {
    return [
      new Plugin<AiReviewState | null>({
        key: aiReviewKey,
        state: {
          init: () => null,
          apply(tr: Transaction, value: AiReviewState | null) {
            const meta = tr.getMeta(aiReviewKey) as Meta | undefined;
            if (meta && 'clear' in meta) return null;
            if (meta && 'start' in meta) return { ...meta.start, text: '', streaming: true };
            let next = value;
            if (next && tr.docChanged) {
              // Typing at either edge of the range stays outside it.
              const empty = next.from === next.to;
              const from = tr.mapping.map(next.from, 1);
              const to = empty ? from : Math.max(from, tr.mapping.map(next.to, -1));
              next = { ...next, from, to };
            }
            if (next && meta && 'text' in meta) {
              next = { ...next, text: meta.text, streaming: meta.streaming };
            }
            return next;
          },
        },
        props: {
          decorations(state) {
            return decorations(state, aiReviewKey.getState(state) ?? null);
          },
        },
      }),
    ];
  },
});

export const getAiReview = (editor: Editor): AiReviewState | null =>
  aiReviewKey.getState(editor.state) ?? null;

export function startAiReview(editor: Editor, from: number, to: number): void {
  const { state } = editor;
  const max = state.doc.content.size;
  const a = Math.max(0, Math.min(from, max));
  const b = Math.max(a, Math.min(to, max));
  const start = {
    from: a,
    to: b,
    original: textOf(state, a, b),
    inline: reviewRangeIsInline(state, a, b),
  };
  editor.view.dispatch(state.tr.setMeta(aiReviewKey, { start }).setMeta('addToHistory', false));
}

export function updateAiReview(editor: Editor, text: string, streaming: boolean): void {
  if (!getAiReview(editor)) return;
  editor.view.dispatch(
    editor.state.tr.setMeta(aiReviewKey, { text, streaming }).setMeta('addToHistory', false),
  );
}

export function clearAiReview(editor: Editor): void {
  if (!getAiReview(editor)) return;
  editor.view.dispatch(
    editor.state.tr.setMeta(aiReviewKey, { clear: true }).setMeta('addToHistory', false),
  );
}

/**
 * Keep the proposal: one transaction that replaces the range (or inserts at
 * it) and closes the review. When the user changed the text inside the range
 * after the review started, nothing of theirs is removed: the proposal goes
 * in under the paragraph they changed instead.
 */
export function acceptAiReview(editor: Editor, text: string): 'replaced' | 'inserted' | null {
  const review = getAiReview(editor);
  if (!review) return null;
  const html = markdownToHtml(text);
  if (!html) {
    clearAiReview(editor);
    return null;
  }
  const { state } = editor;
  const intact = textOf(state, review.from, review.to) === review.original;
  const single = !/<\/p>[^]*<p>/.test(html) && /^<p>[^]*<\/p>$/.test(html);
  let range: { from: number; to: number };
  let replaced = false;
  if (intact) {
    range = { from: review.from, to: review.to };
    replaced = review.original !== '';
  } else {
    // Under the paragraph the user changed, as a paragraph of its own.
    const $to = state.doc.resolve(review.to);
    const after = $to.depth > 0 ? $to.after(1) : review.to;
    range = { from: after, to: after };
  }
  const inline = reviewRangeIsInline(state, range.from, range.to);
  const content = inline && single ? html.slice(3, -4) : html;
  // A block proposal with something under it keeps a blank line between them.
  const gap =
    !inline && range.to < state.doc.content.size && state.doc.resolve(range.to).depth === 0;
  editor
    .chain()
    .focus()
    .command(({ tr }) => {
      tr.setMeta(aiReviewKey, { clear: true });
      return true;
    })
    .insertContentAt(range, gap ? `${content}<p></p>` : content)
    .run();
  return replaced ? 'replaced' : 'inserted';
}
