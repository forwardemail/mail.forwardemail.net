/**
 * The composer's AI session with a real editor and a fake provider: where a
 * result shows, what is sent when it is asked again or changed, and that
 * nothing reaches the message before it is accepted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { get } from 'svelte/store';
import { Editor } from '@tiptap/core';
import Link from '@tiptap/extension-link';
import StarterKit from '@tiptap/starter-kit';
import { ImageWithSize } from '../../src/utils/compose-image';

const chatMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/utils/ai/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/ai/client')>()),
  chat: chatMock,
}));
vi.mock('../../src/utils/ai/config', () => ({
  aiEndpoint: () => ({ api: 'openai', auth: 'none', baseUrl: 'http://localhost:1/v1', model: 'm' }),
  loadAiConfig: () => ({ systemPrompt: '' }),
  aiDestinationLabel: () => 'localhost',
}));

import { AiError, type AiMessage } from '../../src/utils/ai/client';
import { AiReview, getAiReview } from '../../src/utils/ai/ai-review';
import { readEditor, readTextarea } from '../../src/utils/ai/compose-edit';
import AiReviewBar from '../../src/svelte/components/AiReviewBar.svelte';
import { createComposeAi, type ComposeAiDeps } from '../../src/utils/ai/compose-session';

type Options = { signal?: AbortSignal; onText?: (piece: string) => void };

/** A provider that writes `pieces` and then answers with all of them. */
const answers =
  (...pieces: string[]) =>
  async (_endpoint: unknown, _messages: AiMessage[], options: Options) => {
    for (const piece of pieces) options.onText?.(piece);
    return { text: pieces.join(''), toolCalls: [] };
  };

/** A provider that writes `first` and then waits until it is stopped. */
const hangs = (first: string) => (_endpoint: unknown, _messages: AiMessage[], options: Options) =>
  new Promise((_resolve, reject) => {
    options.onText?.(first);
    options.signal?.addEventListener('abort', () => reject(new AiError('aborted', 'Cancelled.')));
  });

const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)));

let editor: Editor | null = null;
let textarea: HTMLTextAreaElement | null = null;

function setup(kind: 'rich' | 'plain', content: string) {
  if (kind === 'rich') {
    editor = new Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: [StarterKit, Link, ImageWithSize, AiReview],
      content,
    });
  } else {
    textarea = document.body.appendChild(document.createElement('textarea'));
    textarea.value = content;
  }
  const deps = {
    account: () => 'ada@example.com',
    editor: () => editor,
    read: () => {
      const snapshot = editor ? readEditor(editor) : readTextarea(textarea!);
      return { snapshot, subject: 'Plans', to: ['sam@example.com'], isReply: false };
    },
    applyPlain: vi.fn(() => 'replaced' as const),
    setSubject: vi.fn(),
    markDirty: vi.fn(),
    toast: vi.fn(),
  } satisfies ComposeAiDeps;
  return { session: createComposeAi(deps), deps };
}

function selectText(text: string) {
  let from = -1;
  editor!.state.doc.descendants((node, pos) => {
    if (from === -1 && node.isText && node.text!.includes(text)) {
      from = pos + node.text!.indexOf(text);
    }
  });
  editor!.commands.setTextSelection({ from, to: from + text.length });
}

beforeEach(() => {
  chatMock.mockReset();
});

afterEach(() => {
  editor?.destroy();
  editor = null;
  textarea = null;
  document.body.innerHTML = '';
});

describe('in the rich editor', () => {
  it('shows the result in the message and changes nothing until it is accepted', async () => {
    const { session, deps } = setup(
      'rich',
      '<p>Keep. We might perhaps possibly meet on Friday. Keep.</p>',
    );
    selectText('We might perhaps possibly meet on Friday.');
    const before = editor!.getHTML();
    chatMock.mockImplementation(answers('We could ', 'meet Friday.'));

    await session.run('shorten');
    const state = get(session.state);
    expect(state).toMatchObject({
      status: 'review',
      where: 'editor',
      label: 'Shortened',
      output: 'We could meet Friday.',
      wordsBefore: 7,
      wordsAfter: 4,
      rewrite: true,
    });
    expect(editor!.getHTML()).toBe(before);
    expect(getAiReview(editor!)?.text).toBe('We could meet Friday.');
    expect(get(session.panelOpen)).toBe(false);

    session.accept();
    expect(editor!.getHTML()).toBe('<p>Keep. We could meet Friday. Keep.</p>');
    expect(deps.markDirty).toHaveBeenCalled();
    expect(get(session.state).status).toBe('idle');
  });

  it('asks again with the same request, and changes it with what the user says', async () => {
    const { session } = setup('rich', '<p>Please send the file.</p>');
    chatMock.mockImplementation(answers('Could you send the file?'));
    await session.run('tone', { tone: 'friendly' });
    const first = chatMock.mock.calls[0][1] as AiMessage[];
    expect(first.at(-1)!.content).toContain('warmer and friendlier');

    await session.retry();
    expect(chatMock.mock.calls[1][1]).toEqual(first);

    chatMock.mockImplementation(answers('Could you send it?'));
    await session.adjust('shorter');
    const revised = chatMock.mock.calls[2][1] as AiMessage[];
    expect(revised.slice(0, first.length)).toEqual(first);
    expect(revised.at(-2)).toEqual({ role: 'assistant', content: 'Could you send the file?' });
    expect(revised.at(-1)!.content).toContain('Change it: shorter');
    expect(get(session.state).output).toBe('Could you send it?');

    session.accept();
    expect(editor!.getText()).toBe('Could you send it?');
  });

  it('keeps what arrived when stopped, and Discard leaves the message as it was', async () => {
    const { session } = setup('rich', '<p>My notes.</p>');
    chatMock.mockImplementation(hangs('Dear Sam,'));
    const running = session.run('draft', { prompt: 'write to Sam' });
    await frame();
    expect(get(session.state).status).toBe('running');
    expect(getAiReview(editor!)?.text).toBe('Dear Sam,');

    session.cancel();
    await running;
    expect(get(session.state)).toMatchObject({ status: 'review', output: 'Dear Sam,' });

    session.discard();
    expect(getAiReview(editor!)).toBeNull();
    expect(editor!.getHTML()).toBe('<p>My notes.</p>');
    expect(get(session.state).status).toBe('idle');
  });

  it('reports an error and leaves no proposal behind', async () => {
    const { session } = setup('rich', '<p>Words.</p>');
    chatMock.mockRejectedValue(new AiError('auth', 'The provider did not accept the API key.'));
    await session.run('improve');
    expect(get(session.state)).toMatchObject({
      status: 'error',
      error: 'The provider did not accept the API key.',
    });
    expect(getAiReview(editor!)).toBeNull();
    expect(editor!.getHTML()).toBe('<p>Words.</p>');
  });

  it('drops an answer that arrives after the composer was reset', async () => {
    const { session } = setup('rich', '<p>Words.</p>');
    let finish: (value: unknown) => void = () => {};
    chatMock.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const running = session.run('improve');
    session.reset();
    finish({ text: 'Late words.', toolCalls: [] });
    await running;
    expect(get(session.state).status).toBe('idle');
    expect(getAiReview(editor!)).toBeNull();
  });

  it('refuses to replace a message that is too long to send whole', async () => {
    const { session } = setup('rich', `<p>${'word '.repeat(3000)}</p><p>The last line.</p>`);
    chatMock.mockImplementation(answers('Words.'));
    await session.run('fix');
    session.accept();
    expect(chatMock).not.toHaveBeenCalled();
    expect(get(session.state)).toMatchObject({ status: 'error', where: 'editor' });
    expect(get(session.state).error).toContain('Try a shorter selection');
    expect(editor!.getText()).toContain('The last line.');

    // With a shorter part selected, trying again works on that part.
    selectText('The last line.');
    await session.retry();
    session.accept();
    expect(editor!.getText()).toMatch(/word\s+Words\.$/);
  });

  it('asks for rewrites, and only those, to be sent whole', async () => {
    const { session } = setup('rich', '<p>Words.</p>');
    chatMock.mockImplementation(answers('Better words.'));
    await session.run('improve');
    expect(chatMock.mock.calls[0][2]).toMatchObject({ whole: true });
    session.discard();
    await session.run('draft', { prompt: 'say hello' });
    expect(chatMock.mock.calls[1][2]).toMatchObject({ whole: false });
  });

  it('says that a result was cut off at the length limit, until it is asked again', async () => {
    const { session } = setup('rich', '<p>One. Two. Three.</p>');
    chatMock.mockResolvedValueOnce({ text: 'One. T', toolCalls: [], cutOff: true });
    await session.run('shorten');
    expect(get(session.state)).toMatchObject({ status: 'review', cutOff: true });
    const bar = mount(AiReviewBar, {
      target: document.body,
      props: { session, editor, account: 'ada@example.com' },
    });
    flushSync();
    const notice = () => document.querySelector('[data-testid="compose-ai-cut-off"]');
    expect(notice()?.textContent).toContain('the end is missing');
    chatMock.mockImplementation(answers('One, two, three.'));
    await session.retry();
    expect(get(session.state)).toMatchObject({ status: 'review', cutOff: false });
    flushSync();
    expect(notice()).toBeNull();
    await unmount(bar);
  });

  it('keeps the pictures of a message it rewrites', async () => {
    const picture = '<img src="data:image/png;base64,AAAA">';
    const { session } = setup('rich', `<p>teh report</p>${picture}<p>is atached</p>`);
    chatMock.mockImplementation(answers('The report\n\nis attached'));
    await session.run('fix');
    session.accept();
    expect(editor!.getHTML()).toBe(`<p>The report</p><p>is attached</p>${picture}`);
    editor!.commands.undo();
    expect(editor!.getHTML()).toBe(`<p>teh report</p>${picture}<p>is atached</p>`);
  });

  it('keeps a picture inside a selection that starts and ends within paragraphs', async () => {
    const picture = '<img src="data:image/png;base64,AAAA">';
    const { session } = setup('rich', `<p>Keep one two</p>${picture}<p>three keep</p>`);
    const { doc } = editor!.state;
    editor!.commands.setTextSelection({ from: 6, to: doc.content.size - 6 });
    chatMock.mockImplementation(answers('new words'));
    await session.run('improve');
    session.accept();
    const html = editor!.getHTML();
    expect(html.match(/<img/g)).toHaveLength(1);
    expect(editor!.getText()).toMatch(/^Keep\s+new words\s+keep$/);
  });

  it('drafts above a picture that is all the message holds', async () => {
    const picture = '<img src="data:image/png;base64,AAAA">';
    const { session } = setup('rich', picture);
    chatMock.mockImplementation(answers('See the picture.'));
    await session.run('draft', { prompt: 'describe it' });
    session.accept();
    expect(editor!.getHTML()).toBe(`<p>See the picture.</p>${picture}`);
  });

  it('keeps links whose words are still there, and says when one was lost', async () => {
    const link = (path: string, words: string) =>
      `<a href="https://example.com/${path}">${words}</a>`;
    const { session, deps } = setup(
      'rich',
      `<p>Look ${link('a', 'here')} for teh plan, ${link('b', 'here')} for teh map.</p>`,
    );
    chatMock.mockImplementation(answers('There it is: here for the plan, here for the map.'));
    await session.run('fix');
    session.accept();
    const linked = [...editor!.view.dom.querySelectorAll('a')];
    expect(linked.map((a) => a.getAttribute('href'))).toEqual([
      'https://example.com/a',
      'https://example.com/b',
    ]);
    expect(linked.map((a) => a.textContent)).toEqual(['here', 'here']);
    expect(editor!.getText()).toBe('There it is: here for the plan, here for the map.');
    expect(deps.toast).not.toHaveBeenCalled();

    chatMock.mockImplementation(answers('Der Plan und die Karte.'));
    await session.run('translate', { language: 'Deutsch' });
    session.accept();
    expect(deps.toast).toHaveBeenCalledWith(expect.stringContaining('link'), 'info');
  });

  it('puts quotes, "&" and "<" into a line as they are', async () => {
    const { session } = setup('rich', '<p>Note: he sayd yes &amp; left. Bye.</p>');
    selectText('he sayd yes & left.');
    chatMock.mockImplementation(answers('He said "yes" & left <early>.'));
    await session.run('fix');
    session.accept();
    expect(editor!.getText()).toBe('Note: He said "yes" & left <early>. Bye.');
  });

  const links = () =>
    [...editor!.view.dom.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]);

  it('keeps a link that is all, or the start, of what is rewritten', async () => {
    const { session, deps } = setup(
      'rich',
      '<p>Then <a href="https://example.com/a">clik <strong>heer</strong></a>.</p>' +
        '<p><a href="https://example.com/b">Our site</a> is opne now</p>',
    );
    const from = 1 + 'Then '.length;
    editor!.commands.setTextSelection({ from, to: from + 'clik heer'.length });
    chatMock.mockImplementation(answers('click here'));
    await session.run('fix');
    session.accept();
    expect(editor!.getText()).toContain('Then click here.');
    expect(links()[0]).toEqual(['click here', 'https://example.com/a']);

    const second = editor!.state.doc.child(0).nodeSize + 1;
    editor!.commands.setTextSelection({ from: second, to: second + 'Our site is opne'.length });
    chatMock.mockImplementation(answers('Our site is open'));
    await session.run('fix');
    session.accept();
    expect(editor!.getText()).toContain('Our site is open now');
    expect(links()).toEqual([
      ['click here', 'https://example.com/a'],
      ['Our site', 'https://example.com/b'],
    ]);
    expect(deps.toast).not.toHaveBeenCalled();
  });

  it('keeps a link on the same use of its words', async () => {
    const { session } = setup(
      'rich',
      '<p>The report is raedy. See <a href="https://example.com/r">report</a>.</p>',
    );
    chatMock.mockImplementation(answers('The report is ready. See report.'));
    await session.run('fix');
    session.accept();
    expect(editor!.getHTML()).toMatch(/^<p>The report is ready\. See <a [^>]*>report<\/a>\.<\/p>$/);
  });

  it('does not rework a message with nothing written', async () => {
    const { session } = setup('rich', '<p></p>');
    await session.run('shorten');
    expect(chatMock).not.toHaveBeenCalled();
  });
});

describe('in the plain-text editor', () => {
  it('shows the result in the panel and puts it in as plain text', async () => {
    const { session, deps } = setup('plain', 'notes');
    chatMock.mockImplementation(answers('- **one**\n- two'));
    await session.run('improve');
    expect(get(session.state)).toMatchObject({ status: 'review', where: 'panel' });
    expect(get(session.panelOpen)).toBe(true);

    session.accept();
    expect(deps.applyPlain).toHaveBeenCalledWith(expect.anything(), '- one\n- two', 'own');
    expect(get(session.panelOpen)).toBe(false);
  });
});

describe('the subject', () => {
  it('is suggested from the message and set only when used', async () => {
    const { session, deps } = setup('rich', '<p>Can we meet on Thursday at ten?</p>');
    chatMock.mockImplementation(answers('Subject: "Thursday meeting"'));
    await session.suggestSubject();
    expect(get(session.subject)).toEqual({ running: false, text: 'Thursday meeting', error: '' });
    expect(deps.setSubject).not.toHaveBeenCalled();

    session.useSubject();
    expect(deps.setSubject).toHaveBeenCalledWith('Thursday meeting');
    expect(get(session.subject).text).toBe('');
  });

  it('asks for some of the message first', async () => {
    const { session } = setup('rich', '<p></p>');
    await session.suggestSubject();
    expect(chatMock).not.toHaveBeenCalled();
    expect(get(session.subject).error).toBe('Write some of the message first.');
  });
});
