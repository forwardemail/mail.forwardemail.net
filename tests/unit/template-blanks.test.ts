import { afterEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { cleanTemplateHtml, templateHtmlFor } from '../../src/utils/template-html';
import {
  editorBlanks,
  editorChecks,
  fillBlanks,
  insertTemplateHtml,
  insertTemplatePlain,
  ownHtml,
  plainBlankNames,
  plainChecks,
  selectPlainBlank,
  slashQuery,
  TemplateBlanks,
  type SlashQuery,
} from '../../src/utils/template-blanks';

// jsdom draws nothing, and the editor measures to scroll a blank into view.
const rect = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
Range.prototype.getClientRects = () => [rect] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => rect as DOMRect;

let editor: Editor;
const open = (content: string, options = {}) => {
  const element = document.createElement('div');
  document.body.append(element);
  editor = new Editor({
    element,
    extensions: [StarterKit, TemplateBlanks.configure(options)],
    content,
  });
  return editor;
};
const press = (key: string, init = {}) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  editor.view.dom.dispatchEvent(event);
  return event.defaultPrevented;
};
const selected = () => {
  const { from, to } = editor.state.selection;
  return editor.state.doc.textBetween(from, to);
};
const SIGNATURE = '<p>-- <br>Ann</p>';

afterEach(() => {
  editor?.destroy();
  document.body.innerHTML = '';
});

describe('blanks in the editor', () => {
  it('goes from blank to blank with Tab and back, then lets Tab leave', () => {
    open('<p>See you ⟦day⟧ at <strong>⟦place⟧</strong></p>');
    editor.commands.focus('start');
    expect(press('Tab')).toBe(true);
    expect(selected()).toBe('⟦day⟧');
    press('Tab');
    expect(selected()).toBe('⟦place⟧');
    expect(press('Tab')).toBe(false);
    press('Tab', { shiftKey: true });
    expect(selected()).toBe('⟦day⟧');
  });

  it('leaves Tab alone in a message without blanks', () => {
    open('<p>Hello</p>');
    expect(press('Tab')).toBe(false);
  });

  it('deletes a blank as a whole', () => {
    open('<p>On ⟦day⟧</p>');
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    press('Backspace');
    expect(editor.getText()).toBe('On ');
  });

  it('finds the position after a line break', () => {
    open('<p>Hi<br>⟦day⟧</p>');
    const [blank] = editorBlanks(editor);
    expect(editor.state.doc.textBetween(blank.from, blank.to)).toBe('⟦day⟧');
  });

  it('does not count the signature or the quoted message', () => {
    open(`<p>⟦day⟧</p>${SIGNATURE}<blockquote><p>⟦theirs⟧</p></blockquote>`);
    expect(editorBlanks(editor).map((blank) => blank.name)).toEqual(['day']);
  });

  it('fills every blank of a name in one step that Undo takes back', () => {
    open('<p>⟦day⟧, yes <strong>⟦day⟧</strong> in ⟦place⟧</p>');
    expect(fillBlanks(editor, { day: 'Tuesday' })).toBe(2);
    expect(editor.getHTML()).toBe('<p>Tuesday, yes <strong>Tuesday</strong> in ⟦place⟧</p>');
    editor.commands.undo();
    expect(editor.getText()).toBe('⟦day⟧, yes ⟦day⟧ in ⟦place⟧');
  });
});

describe('inserting a template', () => {
  const html = '<p>Hi Zoë,</p><p>See you ⟦day⟧.</p>';

  it('is the whole message when nothing is written, above the signature', () => {
    open(`<p></p>${SIGNATURE}`);
    insertTemplateHtml(editor, html);
    expect(editor.getHTML()).toBe(`${html}<p></p>${SIGNATURE}`);
    expect(selected()).toBe('⟦day⟧');
  });

  it('goes under the line being written and changes none of it', () => {
    open('<p>First</p><p>Last</p>');
    editor.commands.setTextSelection(3);
    insertTemplateHtml(editor, html);
    expect(editor.getHTML()).toBe(`<p>First</p>${html}<p>Last</p>`);
  });

  it('never goes into the quote, wherever the caret is', () => {
    open('<p>Mine</p><blockquote><p>Theirs</p></blockquote>');
    editor.commands.focus('end');
    insertTemplateHtml(editor, html);
    expect(editor.getHTML()).toBe(`<p>Mine</p>${html}<blockquote><p>Theirs</p></blockquote>`);
  });

  it('takes the place of the "/word" that asked for it', () => {
    open('<p>Mine</p><p>/fol</p>');
    editor.commands.focus('end');
    insertTemplateHtml(editor, html, slashQuery(editor));
    expect(editor.getHTML()).toBe(`<p>Mine</p>${html}`);
  });
});

describe('blanks that must not be missed', () => {
  const names = () => editorBlanks(editor).map((blank) => blank.name);

  it.each([
    [
      'a quote',
      '<blockquote><p>Refund policy</p></blockquote><p>Your refund ⟦amount⟧ arrives ⟦date⟧</p>',
      ['amount', 'date'],
    ],
    ['"wrote:"', '<p>Last week you wrote: ⟦topic⟧</p><p>on ⟦date⟧</p>', ['topic', 'date']],
    ['a line that ends in "wrote:"', '<p>You wrote:</p><p>⟦topic⟧</p>', ['topic']],
  ])('counts those after %s in the template', (_name, html, expected) => {
    open('<p></p>');
    insertTemplateHtml(editor, cleanTemplateHtml(html));
    expect(names()).toEqual(expected);
  });

  it('still ends at the "wrote:" line over a quote, and at a forwarded message', () => {
    const quote = '<blockquote><p>⟦theirs⟧</p></blockquote>';
    open(`<p>⟦day⟧</p><p>On Monday, Ann ⟦x⟧ wrote:</p><p></p>${quote}`);
    expect(names()).toEqual(['day']);
    editor.commands.setContent(
      `<p>⟦day⟧</p><p>---------- Forwarded message ---------<br>⟦x⟧</p>${quote}`,
    );
    expect(names()).toEqual(['day']);
  });

  it('counts a first name or date that could not be filled in', () => {
    const template = {
      id: 'a',
      name: 'a',
      shortcut: '',
      subject: '',
      html: '<p>Hi ⟦<strong>@first_name</strong>⟧, ⟦<strong>@today</strong>⟧</p>',
      account: '',
      updatedAt: 1,
    };
    open('<p></p>');
    insertTemplateHtml(
      editor,
      templateHtmlFor(template, { firstName: 'Zoë', firstNameLabel: 'First name', today: 'now' }),
    );
    expect(names()).toEqual(['@first_name', '@today']);
  });
});

describe('"/" for a template', () => {
  it('is only read alone on a line of the own text', () => {
    const seen: (SlashQuery | null)[] = [];
    open('<p></p>', { onSlash: (slash: SlashQuery | null) => seen.push(slash) });
    editor.commands.insertContent('/fol');
    expect(seen.at(-1)?.query).toBe('fol');
    editor.commands.insertContent(' x');
    expect(seen.at(-1)).toBeNull();
    editor.commands.setContent('<p>a /fol</p>');
    editor.commands.focus('end');
    expect(slashQuery(editor)).toBeNull();
    editor.commands.setContent('<p>/usr/bin</p>');
    editor.commands.focus('end');
    expect(slashQuery(editor)).toBeNull();
    editor.commands.setContent('<p>x</p><blockquote><p>/fol</p></blockquote>');
    editor.commands.focus('end');
    expect(slashQuery(editor)).toBeNull();
  });

  it('works on the empty lines of a reply, which hold a line break', () => {
    open('<p>Mine</p><p><br></p><blockquote><p>Q</p></blockquote>');
    editor.commands.setTextSelection(7);
    editor.commands.insertContent('/fol');
    const slash = slashQuery(editor);
    expect(slash?.query).toBe('fol');
    insertTemplateHtml(editor, '<p>Hi</p>', slash);
    expect(editor.getHTML()).toBe('<p>Mine</p><p>Hi</p><blockquote><p>Q</p></blockquote>');
  });

  it('gives the open list its keys before the editor', () => {
    const onSlashKey = vi.fn(() => true);
    open('<p>⟦day⟧</p>', { onSlashKey });
    editor.commands.focus('start');
    expect(press('Tab')).toBe(true);
    expect(onSlashKey).toHaveBeenCalledOnce();
    expect(selected()).toBe('');
  });
});

it('gives the own text as HTML, without the signature and the quote', () => {
  open(`<p></p><p>Hi <em>you</em></p><p></p>${SIGNATURE}<blockquote><p>Q</p></blockquote>`);
  expect(ownHtml(editor)).toBe('<p>Hi <em>you</em></p>');
});

describe('plain text', () => {
  const field = (value: string) => {
    const element = document.createElement('textarea');
    document.body.append(element);
    element.value = value;
    element.setSelectionRange(0, 0);
    return element;
  };

  it('is the whole message when nothing is written, above the signature', () => {
    const element = field('\n\n-- \nAnn');
    insertTemplatePlain(element, 'See you ⟦day⟧.');
    expect(element.value).toBe('See you ⟦day⟧.\n\n-- \nAnn');
    expect(element.value.slice(element.selectionStart, element.selectionEnd)).toBe('⟦day⟧');
  });

  it('starts under what is written, and leaves the quote out of the count', () => {
    const element = field('Hello\n\n> ⟦theirs⟧');
    element.setSelectionRange(5, 5);
    insertTemplatePlain(element, '⟦day⟧');
    expect(element.value).toBe('Hello\n\n⟦day⟧\n\n> ⟦theirs⟧');
    expect(plainBlankNames(element.value)).toEqual(['day']);
  });

  it('counts blanks after "wrote:" in the own text, not under the one over a quote', () => {
    const own = 'You wrote:\n⟦topic⟧\nwrote: ⟦@today⟧';
    const element = field(`${own}\n\nOn Monday, Ann ⟦x⟧ wrote:\n\n> ⟦theirs⟧`);
    expect(plainBlankNames(element.value)).toEqual(['topic', '@today']);
    expect(selectPlainBlank(element)).toBe(true);
    expect(element.value.slice(element.selectionStart, element.selectionEnd)).toBe('⟦topic⟧');
  });
});

describe('notes the assistant left to check', () => {
  it('are found in the own text and not in the email being answered', () => {
    open(
      '<p>It ships [check: the date] to [Check with Ana].</p><p>See [checkout] and [1].</p>' +
        '<blockquote><p>On Monday Ana wrote: [check: my order]</p></blockquote>',
    );
    const own = editorChecks(editor).map(({ name }) => name);
    expect(own.slice(0, 2)).toEqual(['check: the date', 'Check with Ana']);
    expect(own).not.toContain('checkout');
  });

  it('are found and selected in plain text, after any blank', () => {
    const field = document.createElement('textarea');
    field.value = 'It ships [check: the date].';
    expect(plainChecks(field.value)).toEqual(['check: the date']);
    expect(selectPlainBlank(field)).toBe(true);
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe('[check: the date]');
    field.value = '[check: the date] ⟦name⟧';
    selectPlainBlank(field);
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe('⟦name⟧');
  });
});
