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
import { createNodeFromContent, Extension, type Editor } from '@tiptap/core';
import type { Fragment, Mark, Node as ProseMirrorNode } from '@tiptap/pm/model';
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
 * The nodes of an answer that is one paragraph, to go into a line of text;
 * null for any other. (TipTap types an HTML string without marks as it is,
 * with "&amp;" for "&", so it is given nodes.)
 */
export function lineNodes(
  editor: Editor,
  html: string,
  lead = '',
): Fragment | ProseMirrorNode | null {
  if (/<\/p>[^]*<p>/.test(html) || !/^<p>[^]*<\/p>$/.test(html)) return null;
  return createNodeFromContent(`${lead}${html.slice(3, -4)}`, editor.schema, {
    parseOptions: { preserveWhitespace: 'full' },
  });
}

/** Where the words `text` stand between two positions. */
function placesOf(doc: ProseMirrorNode, from: number, to: number, text: string): number[] {
  const edge = (char: string) => (/\w/.test(char) ? '\\b' : '');
  const words = new RegExp(
    `${edge(text[0])}${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${edge(text.at(-1)!)}`,
    'g',
  );
  const places: number[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return;
    // (a paragraph can begin before the range or end after it)
    const start = Math.max(from, pos + 1);
    const end = Math.min(to, pos + 1 + node.content.size);
    // One character for each position, so an index is a distance
    const line = node.textBetween(start - pos - 1, end - pos - 1, null, '\n');
    for (const found of line.matchAll(words)) places.push(start + found.index);
  });
  return places;
}

interface KeptLink {
  text: string;
  mark: Mark;
  from: number;
  to: number;
  /** How many times the same words stand in the range before the link. */
  before: number;
}

/** What a range holds that the model is not shown: its pictures and link addresses. */
function unseenIn(state: EditorState, from: number, to: number) {
  const pictures: ProseMirrorNode[] = [];
  const runs: { mark: Mark; from: number; to: number }[] = [];
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name === 'image') pictures.push(node);
    const mark = node.isText && node.marks.find((m) => m.type.name === 'link');
    if (!mark) return;
    const last = runs.at(-1);
    const end = Math.min(to, pos + node.nodeSize);
    // (a link with a bold word in it is several nodes)
    if (last?.to === pos && last.mark.eq(mark)) last.to = end;
    else runs.push({ mark, from: Math.max(from, pos), to: end });
  });
  const links = runs.flatMap((run): KeptLink[] => {
    const words = state.doc.textBetween(run.from, run.to);
    const text = words.trim();
    if (!text) return [];
    const at = run.from + words.indexOf(text);
    const before = placesOf(state.doc, from, to, text).filter((place) => place < at).length;
    return [{ ...run, text, before }];
  });
  return { pictures, links };
}

/** Link the same use of the link's words in the new text, or the last one there is. */
function relink(tr: Transaction, from: number, to: number, link: KeptLink): boolean {
  const { text, mark, before } = link;
  const places = placesOf(tr.doc, from, to, text);
  const free = places.filter(
    (place) => !tr.doc.rangeHasMark(place, place + text.length, mark.type),
  );
  const at = free.includes(places[before]) ? places[before] : free.at(-1);
  if (at === undefined) return false;
  tr.addMark(at, at + text.length, mark);
  return true;
}

/**
 * Keep the proposal: one transaction that replaces the range (or inserts at
 * it) and closes the review. When the user changed the text inside the range
 * after the review started, nothing of theirs is removed: the proposal goes
 * in under the paragraph they changed instead. Pictures in the replaced range
 * stay, after the new text, and so do links whose words are still in it;
 * 'unlinked' says that a link's address was lost.
 */
export function acceptAiReview(
  editor: Editor,
  text: string,
): 'replaced' | 'unlinked' | 'inserted' | null {
  const review = getAiReview(editor);
  if (!review) return null;
  const html = markdownToHtml(text);
  if (!html) {
    clearAiReview(editor);
    return null;
  }
  const { state } = editor;
  const intact = textOf(state, review.from, review.to) === review.original;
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
  const { pictures, links } = unseenIn(state, range.from, range.to);
  let unlinked = false;
  const inline = reviewRangeIsInline(state, range.from, range.to);
  const line = inline ? lineNodes(editor, html) : null;
  // A block proposal with something under it keeps a blank line between them.
  const gap =
    !inline && range.to < state.doc.content.size && state.doc.resolve(range.to).depth === 0;
  editor
    .chain()
    .focus()
    .command(({ tr }) => {
      tr.setMeta(aiReviewKey, { clear: true });
      if (pictures.length) tr.insert(range.to, pictures);
      return true;
    })
    .insertContentAt(range, line ?? (gap ? `${html}<p></p>` : html))
    .command(({ tr }) => {
      if (!links.length) return true;
      const end = tr.mapping.map(range.to);
      // Text put in where a link stood takes the link over, all of it
      tr.removeMark(range.from, end, links[0].mark.type);
      if (textOf(state, range.from, range.to) === links[0].text) {
        tr.addMark(range.from, end, links[0].mark);
        return true;
      }
      for (const link of links) {
        // (an address written out in the text is not lost unseen)
        if (!relink(tr, range.from, end, link) && !link.mark.attrs.href?.includes(link.text)) {
          unlinked = true;
        }
      }
      return true;
    })
    .run();
  if (!replaced) return 'inserted';
  return unlinked ? 'unlinked' : 'replaced';
}
