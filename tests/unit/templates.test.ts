import { beforeEach, describe, expect, it } from 'vitest';
import {
  blankNames,
  cleanBlankName,
  firstNameFrom,
  MAX_TEMPLATES,
  mergeTemplates,
  normalizeTemplates,
  templatesFor,
  templatesToFile,
  textToTemplateHtml,
  type MailTemplate,
} from '../../src/utils/templates';
import {
  cleanTemplateHtml,
  searchTemplates,
  templateHtmlFor,
  templatesFromFile,
} from '../../src/utils/template-html';

const make = (value: Partial<MailTemplate>): MailTemplate => ({
  id: 'a',
  name: 'Invoice reminder',
  shortcut: 'invoice',
  subject: '',
  html: '<p>Hi</p>',
  account: '',
  updatedAt: 1,
  ...value,
});

const auto = { firstName: 'Zoë', today: 'December 21, 2026', firstNameLabel: 'First name' };

describe('blanks in a text', () => {
  it('lists each blank once, in order, and any the app did not fill in', () => {
    expect(blankNames('Hi ⟦@first_name⟧, see you ⟦day⟧ at ⟦place⟧. ⟦day⟧ works?')).toEqual([
      '@first_name',
      'day',
      'place',
    ]);
  });

  it('does not read an unfinished pair as a blank', () => {
    expect(blankNames('⟦day and ⟦place\n⟧')).toEqual([]);
  });

  it('makes a selection a usable name', () => {
    expect(cleanBlankName(' @next \n Tuesday⟧ ')).toBe('next Tuesday');
  });
});

describe('using a template', () => {
  it('fills in the first name and the date, escaped, and leaves the rest', () => {
    const html = templateHtmlFor(make({ html: '<p>Hi ⟦@first_name⟧, ⟦@today⟧: ⟦topic⟧</p>' }), {
      ...auto,
      firstName: '<b>Zoë</b>',
    });
    expect(html).toBe('<p>Hi &lt;b&gt;Zoë&lt;/b&gt;, December 21, 2026: ⟦topic⟧</p>');
  });

  it('leaves the first name to the user when there is nobody to name', () => {
    const html = templateHtmlFor(make({ html: '<p>Hi ⟦@first_name⟧</p>' }), {
      ...auto,
      firstName: '',
    });
    expect(html).toBe('<p>Hi ⟦First name⟧</p>');
  });

  it('takes out scripts, handlers, pictures and raw quotes', () => {
    const html = cleanTemplateHtml(
      '<p onclick="steal()">Hi</p><script>steal()</script><img src="data:image/png;base64,AAAA">' +
        '<blockquote data-raw-html="PHNjcmlwdD4=">x</blockquote>',
    );
    expect(html).not.toMatch(/onclick|script|<img|data-raw/i);
    expect(html).toContain('Hi');
  });

  const handlers = (html: string) => {
    const { body } = new DOMParser().parseFromString(html, 'text/html');
    return [...body.querySelectorAll('*')].flatMap((el) =>
      [...el.attributes].map((attr) => attr.name).filter((name) => name.startsWith('on')),
    );
  };

  it.each([
    ['a picture', '<p>hi</p><img alt="> <svg onload=alert(1)>">'],
    ['a nested picture', `<img alt="> <im<img >g alt='> <svg onload=alert(1)>'>">`],
    [
      'a line break',
      '<p title="x<br"></p><b title="><details open ontoggle=alert(1)>">y</b><p>z</p>',
    ],
    [
      'a raw quote',
      `<p title="a data-raw-html='">x' " onmouseover=alert(1) y="</p><p title="">z</p>`,
    ],
    [
      'a nested raw quote',
      `<p title="a data data-raw-html=''-raw-html='">x' " onmouseover=alert(1) y="</p><p title="">z</p>`,
    ],
  ])('never turns the text of an attribute into markup: %s', (_name, html) => {
    const once = cleanTemplateHtml(html);
    expect(handlers(once)).toEqual([]);
    const file = JSON.parse(templatesToFile([make({})]));
    file.templates[0].html = `<p>Hi</p>${html}`;
    const [stored] = templatesFromFile(JSON.stringify(file));
    expect(handlers(stored.html)).toEqual([]);
    expect(handlers(cleanTemplateHtml(stored.html))).toEqual([]);
  });

  it('takes out what would restyle the app or load something', () => {
    expect(cleanTemplateHtml('<p>Hi</p><style>button{display:none}</style>')).toBe('<p>Hi</p>');
    expect(
      cleanTemplateHtml(
        '<p style="position:fixed;background:url(https://example.com/x);color:red">Hi</p>',
      ),
    ).toBe('<p style="color:red">Hi</p>');
  });

  it('keeps formatting, and the text of a quote as plain paragraphs', () => {
    const html =
      '<p style="text-align: center" dir="rtl"><strong>a</strong> <a href="https://example.com">b</a> <mark data-color="#ff0" style="background-color: #ff0">c</mark></p>';
    expect(cleanTemplateHtml(html)).toBe(html);
    expect(cleanTemplateHtml('<blockquote><p>Policy</p></blockquote><p>line<br></p>')).toBe(
      '<p>Policy</p><p>line</p>',
    );
  });

  it('keeps what a plain message looks like', () => {
    expect(textToTemplateHtml('Hi & bye\nline\n\nNext <p>')).toBe(
      '<p>Hi &amp; bye<br>line</p><p>Next &lt;p&gt;</p>',
    );
  });
});

describe('the name to greet', () => {
  it.each([
    ['Alice Johnson', 'Alice'],
    ['"Johnson, Alice"', 'Alice'],
    ['Jean-Luc Picard', 'Jean-Luc'],
    ['李 小龙', '李'],
    ['alice@example.com', ''],
    ['Billing Department', ''],
    ['Dr. Strange', ''],
    ['', ''],
  ])('%s -> "%s"', (name, first) => {
    expect(firstNameFrom(name, 'alice@example.com')).toBe(first);
  });
});

describe('the list', () => {
  it('survives damaged storage and drops what is no template', () => {
    expect(normalizeTemplates('{nope')).toEqual([]);
    expect(
      normalizeTemplates([null, { name: 'No text' }, make({ shortcut: '/In Voice' }), make({})]),
    ).toEqual([make({ shortcut: 'invoice' })]);
  });

  it('merges by the last edit and never drops a template that is here', () => {
    const here = [make({ id: 'a', updatedAt: 5 }), make({ id: 'b' })];
    const merged = mergeTemplates(here, [
      make({ id: 'a', name: 'Older', updatedAt: 2 }),
      make({ id: 'b', name: 'Newer', updatedAt: 9 }),
      make({ id: 'c' }),
    ]);
    expect(merged.map((item) => `${item.id}:${item.name}`)).toEqual([
      'a:Invoice reminder',
      'b:Newer',
      'c:Invoice reminder',
    ]);
    const full = Array.from({ length: MAX_TEMPLATES }, (_, i) => make({ id: `own${i}` }));
    expect(mergeTemplates(full, [make({ id: 'new' })])).toEqual(full);
  });

  it('puts the shortcut before the name and the text in a search', () => {
    const list = [
      make({ id: 'text', name: 'Thanks', shortcut: 'ty', html: '<p>your invoice</p>' }),
      make({ id: 'name', name: 'Late invoice', shortcut: 'late' }),
      make({ id: 'key' }),
    ];
    expect(searchTemplates(list, '/inv').map((item) => item.id)).toEqual(['key', 'name', 'text']);
    expect(searchTemplates(list, 'zebra')).toEqual([]);
  });

  it('offers an account its own templates and the shared ones', () => {
    const list = [make({ id: 'all' }), make({ id: 'work', account: 'me@work.example' })];
    expect(templatesFor(list, 'Me@Work.example')).toHaveLength(2);
    expect(templatesFor(list, 'me@home.example').map((item) => item.id)).toEqual(['all']);
  });
});

describe('a file of templates', () => {
  let list: MailTemplate[];
  beforeEach(() => {
    list = [make({ account: 'me@work.example', html: '<p>⟦day⟧</p>' })];
  });

  it('comes back as it was, without the account it was for', () => {
    const file = templatesToFile(list);
    expect(file).not.toContain('work.example');
    expect(templatesFromFile(file)).toEqual([{ ...list[0], account: '' }]);
  });

  it('is cleaned, and any other file has no templates in it', () => {
    const file = JSON.parse(templatesToFile(list));
    file.templates[0].html = '<p>Hi<img src=x onerror=steal()></p>';
    expect(templatesFromFile(JSON.stringify(file))[0].html).toBe('<p>Hi</p>');
    expect(templatesFromFile('[]')).toEqual([]);
    expect(templatesFromFile('BEGIN:VCARD')).toEqual([]);
  });
});
