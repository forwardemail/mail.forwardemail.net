/**
 * What a model writes, turned into the editor's HTML or plain text, and the
 * prompts for tone, translation and a revised answer.
 */
import { describe, expect, it } from 'vitest';
import {
  answerHtml,
  countWords,
  markdownToHtml,
  markdownToPlain,
  tidyModelText,
} from '../../src/utils/ai/format';
import { i18n } from '../../src/utils/i18n';
import { composeMessages, resultLabel, reviseMessages } from '../../src/utils/ai/prompts';

describe('markdownToHtml', () => {
  it('keeps paragraphs, line breaks, lists, bold and italic', () => {
    expect(markdownToHtml('Hi Sam,\n\nLine one\nline two')).toBe(
      '<p>Hi Sam,</p><p>Line one<br>line two</p>',
    );
    expect(markdownToHtml('Agenda:\n- **budget**\n- *travel*\n\n1. first\n2) second')).toBe(
      '<p>Agenda:</p><ul><li><p><strong>budget</strong></p></li><li><p><em>travel</em></p></li></ul>' +
        '<ol><li><p>first</p></li><li><p>second</p></li></ol>',
    );
  });

  it('turns a heading into a bold line, since email has no use for one', () => {
    expect(markdownToHtml('## Next steps\nShip it.')).toBe(
      '<p><strong>Next steps</strong></p><p>Ship it.</p>',
    );
  });

  it('escapes every character before reading any of it', () => {
    const html = markdownToHtml(
      '<img src=x onerror=alert(1)> **<script>alert(1)</script>** [x](javascript:alert(1))',
    );
    expect(html).not.toMatch(/<(img|script|a)\b/);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('<strong>&lt;script&gt;alert(1)&lt;/script&gt;</strong>');
  });

  it('keeps one numbered list when the model puts a blank line between items', () => {
    // How a reply to a numbered list of questions came back: every item had
    // become a list of its own, so each one showed as 1.
    const answer =
      'Answers below.\n\n1. Yes, it is allowed.\n\n2. No limit.\n\n3. Inbound is inbound.';
    expect(markdownToHtml(answer)).toBe(
      '<p>Answers below.</p><ol><li><p>Yes, it is allowed.</p></li>' +
        '<li><p>No limit.</p></li><li><p>Inbound is inbound.</p></li></ol>',
    );
    // A blank line still ends a list when a paragraph comes next.
    expect(markdownToHtml('1. one\n\nThanks,\nAva')).toBe(
      '<ol><li><p>one</p></li></ol><p>Thanks,<br>Ava</p>',
    );
  });

  it('keeps two numbered lists apart, and one list the model numbered 1, 1, 1', () => {
    expect(markdownToHtml('1. a\n2. b\n\n1. c\n2. d')).toBe(
      '<ol><li><p>a</p></li><li><p>b</p></li></ol><ol><li><p>c</p></li><li><p>d</p></li></ol>',
    );
    expect(markdownToPlain('1. a\n\n1. b\n\n1. c')).toBe('1. a\n2. b\n3. c');
  });

  it('keeps a list that starts at 0', () => {
    expect(markdownToHtml('0. zero\n1. one')).toBe(
      '<ol start="0"><li><p>zero</p></li><li><p>one</p></li></ol>',
    );
    expect(markdownToPlain('0. zero\n1. one')).toBe('0. zero\n1. one');
  });

  it('keeps the numbers of a list that picks up after a paragraph', () => {
    const answer = '1. one\n2. two\n\nA note on the second.\n\n3. three\n4. four';
    expect(markdownToHtml(answer)).toBe(
      '<ol><li><p>one</p></li><li><p>two</p></li></ol><p>A note on the second.</p>' +
        '<ol start="3"><li><p>three</p></li><li><p>four</p></li></ol>',
    );
    expect(markdownToPlain(answer)).toBe(
      '1. one\n2. two\n\nA note on the second.\n\n3. three\n4. four',
    );
  });

  it('leaves a lone asterisk, snake_case and arithmetic alone', () => {
    expect(markdownToHtml('3 * 4 = 12 and file_name_here')).toBe(
      '<p>3 * 4 = 12 and file_name_here</p>',
    );
  });
});

describe('text that arrives with noise in it', () => {
  const words = 'The meeting moved to Friday at ten , bring the report .'.split(' ');

  it('joins one word to a line back into a sentence', () => {
    expect(tidyModelText(words.join('\n\n'))).toBe(
      'The meeting moved to Friday at ten, bring the report.',
    );
    expect(tidyModelText(words.join('\r\n'))).toBe(
      'The meeting moved to Friday at ten, bring the report.',
    );
    expect(markdownToHtml(words.join('\n\n'))).toBe(
      '<p>The meeting moved to Friday at ten, bring the report.</p>',
    );
    expect(answerHtml(words.join(' \n\n')).trim()).toBe(
      '<p>The meeting moved to Friday at ten, bring the report.</p>',
    );
  });

  it('keeps the paragraph after such a run apart from it', () => {
    const html = answerHtml(`${words.join('\n\n')}\n\nSee you there, and thanks.`);
    expect(html.match(/<p>/g)).toHaveLength(2);
    expect(html).toContain('<p>See you there, and thanks.</p>');
  });

  it('leaves lists, short answers, tables and code as they were written', () => {
    const list = '- one\n- two\n- three\n- four\n- five\n- six\n- seven';
    expect(tidyModelText(list)).toBe(list);
    const numbered = '1.\nalpha\n2.\nbeta\n3.\ngamma';
    expect(tidyModelText(numbered)).toBe(numbered);
    expect(tidyModelText('Yes\n\nNo\n\nMaybe')).toBe('Yes\n\nNo\n\nMaybe');
    const code = '```\na\nb\nc\nd\ne\nf\ng\n```';
    expect(tidyModelText(code)).toBe(code);
    expect(answerHtml(code)).toContain('a\nb\nc\nd\ne\nf\ng');
    const table = '| a | b |\n|---|---|\n| 1 | 2 |';
    expect(answerHtml(table)).toContain('<td>1</td>');
  });

  it('keeps the lines of languages written without spaces', () => {
    const lines = [
      '田中様',
      'お世話になっております。',
      '資料を受け取りました。',
      '金曜日までに確認します。',
      'ご不明な点はお知らせください。',
      'よろしくお願いいたします。',
      '山田',
    ];
    expect(markdownToHtml(lines.join('\n\n'))).toBe(lines.map((l) => `<p>${l}</p>`).join(''));
    const thai = 'สวัสดี\nขอบคุณ\nได้รับแล้ว\nจะตอบกลับ\nพรุ่งนี้\nสมชาย';
    expect(tidyModelText(thai)).toBe(thai);
  });

  it('reads Windows line endings as line endings', () => {
    expect(answerHtml('Hi Sam,\r\n\r\nSee you **Friday**.\r\n').replace(/\n/g, '')).toBe(
      '<p>Hi Sam,</p><p>See you <strong>Friday</strong>.</p>',
    );
  });

  it('drops a thinking block left in the text, finished or not', () => {
    expect(answerHtml('<think>plan the reply</think>\n\nHello').trim()).toBe('<p>Hello</p>');
    expect(answerHtml('Hello<think>still thinking', { streaming: true }).trim()).toBe(
      '<p>Hello</p>',
    );
    expect(markdownToHtml('<think>x</think>Hello')).toBe('<p>Hello</p>');
  });
});

describe('an answer in the panel', () => {
  const inert = (html: string) => {
    const box = document.createElement('div');
    box.innerHTML = html;
    // Nothing that runs, loads, submits or styles; no attribute but a link's.
    expect(
      box.querySelector(
        'script,img,iframe,object,embed,form,input,button,style,link,svg,math,video,audio,source,base,meta',
      ),
    ).toBeNull();
    for (const node of box.querySelectorAll('*')) {
      for (const attr of node.attributes) {
        expect(['href', 'target', 'rel', 'start']).toContain(attr.name);
        if (attr.name === 'href') expect(attr.value).toMatch(/^(https?:\/\/|mailto:)/i);
      }
    }
    return box;
  };

  it('reads Markdown: headings, lists, tables, code, links', () => {
    const box = inert(
      answerHtml(
        '## Plan\n\n1. **First**\n2. *Second*\n\n```js\nconst a = 1 < 2;\n```\n\nSee [the site](https://example.com/a?b=1) or <mailto:sam@example.com>.',
      ),
    );
    expect(box.querySelector('h2')?.textContent).toBe('Plan');
    expect(box.querySelectorAll('ol > li')).toHaveLength(2);
    expect(box.querySelector('pre code')?.textContent).toBe('const a = 1 < 2;\n');
    const [site, mail] = box.querySelectorAll('a');
    expect(site.getAttribute('href')).toBe('https://example.com/a?b=1');
    expect(site.getAttribute('target')).toBe('_blank');
    expect(site.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(mail.getAttribute('href')).toBe('mailto:sam@example.com');
  });

  it('shows markup a model writes as text, and runs or loads none of it', () => {
    const nasty = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '<img src="https://tracker.example.com/p.gif">',
      '![pixel](https://tracker.example.com/p.gif)',
      '<iframe src="https://example.com"></iframe>',
      '<style>body{background:url(https://tracker.example.com/x)}</style>',
      '<link rel="stylesheet" href="https://tracker.example.com/x.css">',
      '<form action="https://example.com"><input name=q><button>go</button></form>',
      '<svg><script>alert(1)</script><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>',
      '<svg onload=alert(1)>',
      '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)></style></mglyph></table></mtext></math>',
      '<a href="javascript:alert(1)" onclick="alert(1)" style="position:fixed">x</a>',
      '<p onmouseover="alert(1)" class="fe-ai-copy" data-ai-copy id="x">hover</p>',
      '<base href="https://evil.example.com/">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example.com">',
      '<video src="https://example.com/v.mp4" autoplay></video><audio src=x></audio>',
      '<object data="https://example.com/x"></object><embed src="https://example.com/x">',
      '<details open ontoggle=alert(1)>x</details>',
      '[run](javascript:alert(1)) [data](data:text/html,<script>alert(1)</script>) [vb](vbscript:x)',
      '[spaced]( javascript:alert(1)) [cased](JaVaScRiPt:alert(1)) [tab](java\tscript:alert(1))',
      '[file](file:///etc/passwd) [blob](blob:https://example.com/1) [rel](/mailbox/settings)',
      '<a href="jav&#x09;ascript:alert(1)">x</a> <a href="&#106;avascript:alert(1)">y</a>',
      '```html\n<script>alert("in code")</script>\n```',
      '<!-- comment --><![CDATA[x]]><?xml version="1.0"?>',
      '<<script>script>alert(1)<</script>/script>',
      '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
    ];
    for (const text of nasty) {
      inert(answerHtml(text));
      inert(answerHtml(text, { streaming: true }));
      inert(answerHtml(text.split('').join('\n\n')));
    }
    inert(answerHtml(nasty.join('\n\n')));
    inert(answerHtml(nasty.join(' ')));
    // What was written is still there to read.
    expect(answerHtml('Use <script>alert(1)</script> here')).toContain(
      '&lt;script&gt;alert(1)&lt;/script&gt;',
    );
    expect(inert(answerHtml('![a cat](https://example.com/cat.png)')).textContent).toContain(
      'a cat',
    );
  });

  it('adds a copy button to a block of code, and only there', () => {
    const html = answerHtml('Run:\n\n```\nnpm test\n```\n\n<pre>not code</pre>', {
      copyLabel: 'Copy "code" <b>',
    });
    const box = document.createElement('div');
    box.innerHTML = html;
    const buttons = box.querySelectorAll('button[data-ai-copy]');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toBe('Copy "code" <b>');
    expect(buttons[0].parentElement?.querySelector('pre')?.textContent).toBe('npm test\n');
  });

  it('closes what is still being written, at any cut', () => {
    const whole =
      'Here is **the plan** with `code` and [a link](https://example.com):\n\n- one\n- **two**\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nlet x = "**not bold**";\n```\nDone.';
    for (let cut = 0; cut <= whole.length; cut += 1) {
      const box = inert(answerHtml(whole.slice(0, cut), { streaming: true }));
      // No raw emphasis marks left showing outside code.
      const copy = box.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('pre,code').forEach((node) => node.remove());
      expect(copy.textContent).not.toContain('**');
      expect(copy.textContent).not.toContain('](');
    }
    expect(answerHtml('Half **bold', { streaming: true })).toContain('<strong>bold</strong>');
    expect(answerHtml('```js\nconst a', { streaming: true })).toContain('<pre><code>const a');
  });

  it('stays fast on a very long answer', () => {
    const long = `${'word '.repeat(20)}\n\n- item **bold** \`code\` <b>x</b>\n\n`.repeat(800);
    // (about 100 kB: far longer than a model writes; jsdom is slower than a browser)
    expect(long.length).toBeGreaterThan(100_000);
    const noisy = 'tok\n\n'.repeat(20_000);
    const started = performance.now();
    expect(answerHtml(long).length).toBeGreaterThan(long.length / 2);
    expect(answerHtml(noisy).trim()).toMatch(/^<p>tok tok tok/);
    answerHtml(`${'<'.repeat(20_000)}${'['.repeat(20_000)}${'*'.repeat(20_000)}`);
    expect(performance.now() - started).toBeLessThan(15_000);
  });
});

describe('markdownToPlain', () => {
  it('drops the emphasis marks and keeps the list markers', () => {
    expect(markdownToPlain('Hi **Sam**,\n\n- one\n- _two_\n\n1. a\n2. b')).toBe(
      'Hi Sam,\n\n- one\n- two\n\n1. a\n2. b',
    );
  });
});

describe('countWords', () => {
  it('counts words in any script, not punctuation', () => {
    expect(countWords("We'll meet — on Friday, at ten.")).toBe(6);
    expect(countWords('Grüße aus Köln')).toBe(3);
    expect(countWords('')).toBe(0);
  });
});

describe('the prompts', () => {
  it('asks for a tone, and a translation into the language picked', () => {
    const [, tone] = composeMessages({ action: 'tone', tone: 'formal', text: 'hey' });
    expect(tone.content).toContain('more formal');
    expect(tone.content).toContain('<draft>\nhey\n</draft>');
    const [, translate] = composeMessages({ action: 'translate', language: 'Deutsch', text: 'hi' });
    expect(translate.content).toContain('Translate this text into Deutsch.');
    expect(resultLabel('translate', { language: 'Deutsch' })).toBe('Translated to Deutsch');
    expect(resultLabel('tone', { tone: 'direct' })).toBe('Made more direct');
  });

  it('names a finished result in the language of the app', async () => {
    await i18n.setLocale('de');
    try {
      expect(resultLabel('shorten')).toBe('Gekürzt');
      expect(resultLabel('tone', { tone: 'friendly' })).toBe('Freundlicher formuliert');
    } finally {
      await i18n.setLocale('en');
    }
  });

  it('rewrites the selection as the user asks', () => {
    const [, user] = composeMessages({
      action: 'rewrite',
      prompt: 'make it a list',
      text: 'a, b and c',
    });
    expect(user.content).toContain('What to change: make it a list');
    expect(user.content).toContain('<draft>\na, b and c\n</draft>');
  });

  it('asks for a revision with the earlier answer in the conversation', () => {
    const request = composeMessages({ action: 'shorten', text: 'long text' });
    const revised = reviseMessages(request, 'short', 'warmer');
    expect(revised.slice(0, 2)).toEqual(request);
    expect(revised[2]).toEqual({ role: 'assistant', content: 'short' });
    expect(revised[3].content).toMatch(/^Change it: warmer\./);
    expect(reviseMessages(request, 'short', '  ').at(-1)!.content).toMatch(/^Write a different/);
  });
});
