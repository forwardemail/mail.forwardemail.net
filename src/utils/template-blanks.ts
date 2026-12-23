/**
 * Blanks in the message editor: ⟦day⟧ drawn as a chip, Tab to go from one to
 * the next, and "/" at the start of a line to look for a template.
 *
 * The chips are decorations over ordinary text, so the document holds nothing
 * a mail client or a saved draft could not. Going to a blank selects all of
 * it, and typing replaces it like any selected text, on every keyboard.
 */
import { Extension, type Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { DOMSerializer, type Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { editorOwnEnd, editorOwnTextEmpty, readTextarea } from './ai/compose-edit';
import { BLANK_OPEN, blankNames, blankPattern, FIRST_NAME, TODAY } from './templates';

export interface Blank {
  name: string;
  from: number;
  to: number;
}

/** What `pattern` finds in a document up to `end`, in reading order; its first group is the name. */
function findNamed(doc: ProseMirrorNode, end: number, open: string, pattern: RegExp): Blank[] {
  const found: Blank[] = [];
  doc.descendants((node, pos) => {
    if (pos >= end) return false;
    if (!node.isTextblock) return true;
    // One character for each picture or break, so an index is a position.
    const content = node.textBetween(0, node.content.size, undefined, '\ufffc');
    if (!content.includes(open)) return false;
    for (const match of content.matchAll(pattern)) {
      const from = pos + 1 + match.index;
      const to = from + match[0].length;
      if (to <= end) found.push({ name: match[1].trim(), from, to });
    }
    return false;
  });
  return found;
}

/** The blanks in a document up to `end`, in reading order. */
export const findBlanks = (doc: ProseMirrorNode, end = doc.content.size): Blank[] =>
  findNamed(doc, end, BLANK_OPEN, blankPattern());

// "[check: the order number]": what the AI Assistant could not confirm.
const checkNote = () => /\[(check\b[^\]\n]{0,200})\]/gi;

/** The notes the assistant left for the user to settle, in their own text. */
export const editorChecks = (editor: Editor): Blank[] =>
  findNamed(editor.state.doc, editorOwnEnd(editor), '[', checkNote());

export const plainChecks = (value: string): string[] =>
  [...ownText({ value }).matchAll(checkNote())].map((match) => match[1].trim());

/** The blanks the user has to fill in, one the app could not fill among them; not in the quote. */
export const editorBlanks = (editor: Editor): Blank[] =>
  findBlanks(editor.state.doc, editorOwnEnd(editor));

export function selectBlank(editor: Editor, blank: Blank): void {
  const { state, view } = editor;
  view.dispatch(
    state.tr
      .setSelection(TextSelection.create(state.doc, blank.from, blank.to))
      .scrollIntoView()
      .setMeta('addToHistory', false),
  );
  view.focus();
}

/** Put text in blanks, by name, as one step that Undo takes back. Each keeps its formatting. */
export function fillBlanks(editor: Editor, values: Record<string, string>): number {
  const blanks = editorBlanks(editor).filter((blank) => values[blank.name]);
  if (!blanks.length) return 0;
  const tr = closeHistory(editor.state.tr);
  // From the last to the first, so the positions before stay right.
  for (const blank of blanks.reverse()) tr.insertText(values[blank.name], blank.from, blank.to);
  editor.view.dispatch(tr);
  return blanks.length;
}

/** The user's own part of the message as HTML: no signature, no quote. */
export function ownHtml(editor: Editor): string {
  const { doc, schema } = editor.state;
  const holder = document.createElement('div');
  holder.appendChild(
    DOMSerializer.fromSchema(schema).serializeFragment(doc.slice(0, editorOwnEnd(editor)).content),
  );
  return holder.innerHTML.replace(/^(<p>(<br[^>]*>)?<\/p>)+|(<p>(<br[^>]*>)?<\/p>)+$/g, '');
}

/** Nothing on the line, or only the line break the empty lines of a reply hold. */
const isEmptyLine = (node: ProseMirrorNode): boolean =>
  node.isTextblock &&
  !node.textContent &&
  (!node.childCount || (node.childCount === 1 && node.child(0).type.name === 'hardBreak'));

/**
 * A template's HTML into the message: in place of the "/word" that asked for
 * it, as the whole message when nothing is written yet, or at the caret.
 */
export function insertTemplateHtml(
  editor: Editor,
  html: string,
  slash: { from: number; to: number } | null = null,
): void {
  if (slash) editor.view.dispatch(closeHistory(editor.state.tr).delete(slash.from, slash.to));
  const end = editorOwnEnd(editor);
  const { doc } = editor.state;
  const whole = editorOwnTextEmpty(editor);
  let range = { from: 0, to: end };
  if (!whole) {
    const caret = Math.min(editor.state.selection.to, end);
    const $caret = doc.resolve(caret);
    const line = $caret.depth ? $caret.node(1) : null;
    // An empty line is used up; a line with text on it is left whole, and
    // the template starts under it.
    const after = $caret.depth ? $caret.after(1) : caret;
    range =
      line && isEmptyLine(line)
        ? { from: $caret.before(1), to: after }
        : { from: after, to: after };
  }
  // (room between the template and the signature or quote under it)
  const gap = whole && end < doc.content.size ? '<p></p>' : '';
  const size = doc.content.size;
  editor
    .chain()
    .command(({ tr }) => {
      if (!slash) closeHistory(tr);
      return true;
    })
    .insertContentAt(range, `${html}${gap}`)
    .run();
  const added = editor.state.doc.content.size - size + (range.to - range.from);
  const first = editorBlanks(editor).find(
    (blank) => blank.from >= range.from && blank.to <= range.from + added,
  );
  if (first) selectBlank(editor, first);
  else editor.commands.focus(Math.min(range.from + added - 1, editorOwnEnd(editor) - 1));
}

// ── Plain text ───────────────────────────────────────────────────────────

/** Replace part of the field so that its own Undo still works. */
function replaceIn(field: HTMLTextAreaElement, text: string, from: number, to: number): void {
  field.focus();
  field.setSelectionRange(from, to);
  let done = false;
  try {
    done = document.execCommand?.('insertText', false, text) === true;
  } catch {
    done = false;
  }
  if (done) return;
  field.setRangeText(text, from, to, 'end');
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

const ownText = (field: Pick<HTMLTextAreaElement, 'value'>): string =>
  field.value.slice(0, readTextarea(field as HTMLTextAreaElement).own.to);

/** Select the first blank left in the user's own text, or else the first [check] note. False when there is none. */
export function selectPlainBlank(field: HTMLTextAreaElement): boolean {
  const own = ownText(field);
  const match = [...own.matchAll(blankPattern()), ...own.matchAll(checkNote())][0];
  if (!match) return false;
  field.focus();
  field.setSelectionRange(match.index, match.index + match[0].length);
  return true;
}

export const plainBlankNames = (value: string): string[] => blankNames(ownText({ value }));

export function replacePlainBlanks(
  field: HTMLTextAreaElement,
  replace: (text: string) => string,
): void {
  const own = ownText(field);
  const next = replace(own);
  if (next !== own) replaceIn(field, next, 0, own.length);
}

export function insertTemplatePlain(field: HTMLTextAreaElement, text: string): void {
  const { own, selection } = readTextarea(field);
  const start = own.text ? Math.min(selection.to, own.to) : 0;
  const end = own.text ? start : own.to;
  const before = field.value.slice(0, start);
  const lead = !own.text || !before || before.endsWith('\n') ? '' : '\n\n';
  const after = field.value.slice(end);
  const tail = after && !after.startsWith('\n') ? '\n\n' : '';
  replaceIn(field, `${lead}${text}${tail}`, start, end);
  const blank = field.value.slice(start).search(blankPattern());
  if (blank === -1 || !selectPlainBlank(field)) {
    const caret = start + lead.length + text.length;
    field.setSelectionRange(caret, caret);
  }
}

// ── "/" to find a template ───────────────────────────────────────────────

export interface SlashQuery {
  query: string;
  from: number;
  to: number;
}

/** "/word" alone on a line of the user's own text, with the caret after it. */
export function slashQuery(editor: Editor): SlashQuery | null {
  const { selection } = editor.state;
  const { $from, empty } = selection;
  if (!empty || $from.parent.type.name !== 'paragraph') return null;
  const { parent } = $from;
  const line = parent.textBetween(0, parent.content.size, undefined, '\ufffc');
  // The empty lines of a reply hold a line break, which stays after the caret.
  const match = /^\/([^\s/\ufffc]{0,30})\ufffc?$/.exec(line);
  if (match && $from.parentOffset !== match[1].length + 1) return null;
  if (!match || $from.pos > editorOwnEnd(editor)) return null;
  return { query: match[1], from: $from.start(), to: $from.pos };
}

export interface TemplateBlanksOptions {
  /** Go to a whole blank on a click, and step through them with Tab. */
  fill: boolean;
  /** What a chip the app fills in is called. */
  autoLabel: (name: string) => string;
  onSlash: ((slash: SlashQuery | null) => void) | null;
  /** The template list is open: true when it used the key. */
  onSlashKey: ((event: KeyboardEvent) => boolean) | null;
}

const blanksKey = new PluginKey('templateBlanks');

export const TemplateBlanks = Extension.create<TemplateBlanksOptions>({
  name: 'templateBlanks',
  // Before the list item's own Tab.
  priority: 1000,

  addOptions() {
    return { fill: true, autoLabel: (name) => name, onSlash: null, onSlashKey: null };
  },

  onTransaction() {
    this.options.onSlash?.(slashQuery(this.editor));
  },

  addKeyboardShortcuts() {
    const step = (direction: 1 | -1) => () => {
      if (!this.options.fill) return false;
      const { from, to } = this.editor.state.selection;
      const blanks = editorBlanks(this.editor);
      // No wrapping round: past the last blank Tab leaves the editor as usual.
      const next =
        direction === 1
          ? blanks.find((blank) => blank.from >= to)
          : blanks.reverse().find((blank) => blank.to <= from);
      if (!next) return false;
      selectBlank(this.editor, next);
      return true;
    };
    // A blank goes as a whole: half a pair of brackets is no blank any more.
    const remove = (side: 'from' | 'to') => () => {
      const { selection, doc, tr } = this.editor.state;
      if (!selection.empty) return false;
      const blank = findBlanks(doc).find((item) => item[side] === selection.from);
      if (!blank) return false;
      this.editor.view.dispatch(tr.delete(blank.from, blank.to));
      return true;
    };
    return {
      Tab: step(1),
      'Shift-Tab': step(-1),
      Backspace: remove('to'),
      Delete: remove('from'),
    };
  },

  addProseMirrorPlugins() {
    const { options, editor } = this;
    const build = (state: EditorState): DecorationSet => {
      const list: Decoration[] = [];
      for (const blank of findBlanks(state.doc, options.fill ? editorOwnEndOf(state) : undefined)) {
        const auto = blank.name === FIRST_NAME || blank.name === TODAY;
        if (auto) {
          list.push(
            Decoration.inline(blank.from, blank.to, {
              class: 'fe-blank fe-blank-auto',
              'data-label': options.autoLabel(blank.name),
            }),
          );
          continue;
        }
        list.push(Decoration.inline(blank.from, blank.to, { class: 'fe-blank' }));
        list.push(Decoration.inline(blank.from, blank.from + 1, { class: 'fe-blank-edge' }));
        list.push(Decoration.inline(blank.to - 1, blank.to, { class: 'fe-blank-edge' }));
      }
      return DecorationSet.create(state.doc, list);
    };
    const editorOwnEndOf = (state: EditorState) => editorOwnEnd({ state } as Editor);

    return [
      new Plugin<DecorationSet>({
        key: blanksKey,
        state: {
          init: (_config, state) => build(state),
          apply: (tr, value, _old, state) => (tr.docChanged ? build(state) : value),
        },
        props: {
          decorations: (state) => blanksKey.getState(state),
          handleClick: (view, pos) => {
            if (!options.fill) return false;
            const blank = findBlanks(view.state.doc, editorOwnEndOf(view.state)).find(
              (item) => pos > item.from && pos < item.to,
            );
            if (!blank) return false;
            selectBlank(editor, blank);
            return true;
          },
          handleDOMEvents: {
            // Here, not in handleKeyDown: every extension's keys come first there.
            keydown: (_view, event) => {
              if (event.isComposing || !options.onSlashKey?.(event)) return false;
              event.preventDefault();
              return true;
            },
            // An input method writes into the element it starts in, which may
            // be a hidden bracket. While it does, the brackets are shown.
            compositionstart: (view) => {
              view.dom.setAttribute('data-fe-composing', '');
              return false;
            },
            compositionend: (view) => {
              view.dom.removeAttribute('data-fe-composing');
              return false;
            },
          },
        },
      }),
    ];
  },
});
