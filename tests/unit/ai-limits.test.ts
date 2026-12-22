/**
 * Keeping a request inside the model's context window, asking an Ollama
 * server what its model can do, and refusing an answer that is not language.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chat,
  testConnection,
  forgetModelLimits,
  modelLimits,
  requestChars,
  type AiEndpoint,
  type AiMessage,
} from '../../src/utils/ai/client';
import { runChatTurn } from '../../src/utils/ai/chat';
import {
  cutText,
  evenCap,
  fitRequest,
  looksLikeGibberish,
  requestBudget,
} from '../../src/utils/ai/limits';
import { groupCatchUp } from '../../src/utils/ai/catch-up';
import { parseSummary, summarizeThread } from '../../src/utils/ai/summary';
import { createMailboxTools, type MailboxReader } from '../../src/utils/ai/tools';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- request bodies and fakes
type Loose = any;

const ollama: AiEndpoint = {
  api: 'openai',
  auth: 'none',
  baseUrl: 'http://localhost:11434/v1',
  model: 'small:3b',
  provider: 'ollama',
};
const hosted: AiEndpoint = {
  api: 'openai',
  auth: 'bearer',
  baseUrl: 'https://ai.example.com/v1',
  apiKey: 'sk-test-not-a-key',
  model: 'test-model',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/**
 * An Ollama server: /api/show and /api/ps as given, and a chat that answers
 * `content`. Every request is recorded.
 */
function ollamaServer({
  show = { capabilities: ['completion', 'tools'] } as Loose,
  ps = { models: [] } as Loose,
  content = 'Fine.',
} = {}) {
  const calls: { url: string; body: Loose }[] = [];
  const fetch = vi.fn(async (url: string, init: { body?: unknown } = {}) => {
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith('/api/show')) return show ? json(show) : json({ error: 'no' }, 404);
    if (url.endsWith('/api/ps')) return ps ? json(ps) : json({ error: 'no' }, 404);
    return json({ choices: [{ message: { content } }] });
  });
  const chats = () => calls.filter((call) => call.url.endsWith('/chat/completions'));
  return { fetch, calls, chats };
}

beforeEach(() => forgetModelLimits());

describe('the room a request has', () => {
  it('leaves a quarter of a small window, and at most 1,024 tokens, for the answer', () => {
    expect(requestBudget(4096)).toBe((4096 - 1024) * 3);
    expect(requestBudget(2048)).toBe((2048 - 512) * 3);
    expect(requestBudget(32_768)).toBe((32_768 - 1024) * 3);
    // The user's own limit on the answer is what is kept free.
    expect(requestBudget(8192, 300)).toBe((8192 - 300) * 3);
  });

  it('cuts long texts to one length and leaves short ones whole', () => {
    expect(evenCap([100, 100], 500)).toBe(Infinity);
    expect(evenCap([100, 900, 900], 1100)).toBe(500);
    expect(evenCap([1000], 400)).toBe(400);
  });

  it('marks a cut text and keeps its closing tag', () => {
    const cut = cutText(`<email>\n${'word '.repeat(400)}\n</email>`, 300);
    expect(cut.length).toBeLessThanOrEqual(300);
    expect(cut).toContain('[cut: the rest was too long to include]');
    expect(cut.endsWith('</email>')).toBe(true);
    expect(cutText('short', 300)).toBe('short');
  });
});

describe('fitting a conversation', () => {
  const system: AiMessage = { role: 'system', content: 'Rules. '.repeat(20) };
  const call = (id: string): AiMessage => ({
    role: 'assistant',
    content: '',
    toolCalls: [{ id, name: 'search_messages', arguments: { query: 'x' } }],
  });
  const result = (id: string, length: number): AiMessage => ({
    role: 'tool',
    toolCallId: id,
    name: 'search_messages',
    content: 'r'.repeat(length),
  });
  const total = (list: AiMessage[]) =>
    list.reduce(
      (sum, m) =>
        sum + m.content.length + ('toolCalls' in m ? JSON.stringify(m.toolCalls).length : 0),
      0,
    );

  it('sends a conversation that fits as it is', () => {
    const messages: AiMessage[] = [system, { role: 'user', content: 'Hello' }];
    expect(fitRequest(messages, 10_000)).toBe(messages);
  });

  it('drops earlier turns first, never the rules or the question', () => {
    const messages: AiMessage[] = [
      system,
      { role: 'user', content: 'An old question' },
      { role: 'assistant', content: 'a'.repeat(3000) },
      { role: 'user', content: 'The new question' },
    ];
    const kept = fitRequest(messages, 1000);
    expect(kept.map((m) => m.content)).toEqual([system.content, 'The new question']);
  });

  it('cuts what the lookups returned evenly, each still after its call', () => {
    const messages: AiMessage[] = [
      system,
      { role: 'user', content: 'What needs a reply from me?' },
      call('a'),
      result('a', 6000),
      call('b'),
      result('b', 500),
      call('c'),
      result('c', 9000),
    ];
    const kept = fitRequest(messages, 4000, 600);
    expect(total(kept) + 600).toBeLessThanOrEqual(4000);
    expect(kept.map((m) => m.role)).toEqual(messages.map((m) => m.role));
    expect(kept[0]).toBe(system);
    expect(kept[1].content).toBe('What needs a reply from me?');
    // The short result is whole; the two long ones are cut to the same length.
    expect(kept[5].content).toHaveLength(500);
    expect(kept[3].content.length).toBe(kept[7].content.length);
    expect(kept[3].content).toContain('[cut:');
  });

  it('cuts the text a request is about when that alone is too long', () => {
    const messages: AiMessage[] = [
      system,
      { role: 'user', content: `Improve this.\n\n<draft>\n${'word '.repeat(3000)}\n</draft>` },
    ];
    const kept = fitRequest(messages, 3000);
    expect(total(kept)).toBeLessThanOrEqual(3000);
    expect(kept[1].content.startsWith('Improve this.')).toBe(true);
    expect(kept[1].content.endsWith('</draft>')).toBe(true);
  });
});

describe('an answer that is not language', () => {
  it('recognizes what a model writes when it has lost the thread', () => {
    expect(
      looksLikeGibberish(
        'дивизиounglish of A) (sic)v()iflyingsome″ which maya)r} to a) of (make1).  **Spaceshiol)z. Incorporation)z. to (shut) shipok.  Weak tofu:re.',
      ),
    ).toBe(true);
    expect(looksLikeGibberish('the reply\u0000\u0001 was\u0002 sent')).toBe(true);
    expect(looksLikeGibberish('ok \ufffd\ufffd\ufffd then')).toBe(true);
  });

  it.each([
    'You need to reply to Ana Ruiz about the Q4 budget review [1] and to Billing (invoice 2041) [4].',
    'Options: a) accept, b) decline, c) ask for details (s)he prefers. Use f(x) = g(x) + 1.',
    '{"items":[{"n":1,"group":"reply","line":"Ana asks for the figures by Friday"}]}',
    'from:acme invoice after:2026-11-01 before:2026-12-01',
    'Письмо от Ани о бюджете: нужно ответить до пятницы. Она пишет про iPhone и GitHub.',
    '田中さんからのメールです。iPhoneの請求書について金曜日までに返信が必要です。',
    'Sehr geehrte Frau Müller, vielen Dank für Ihre Nachricht. Ich melde mich bis Freitag.',
    'const total = items.map((item) => item.price).reduce((a, b) => a + b, 0); return list[i];',
    'אנה מבקשת תשובה עד יום שישי בעניין התקציב. ראו גם את ההודעה מ-GitHub.',
    'קיבלתי את הקובץ בPDF, העליתי אותו לGoogle ופתחתי בExcel וגם בWord.',
    'وصلني الملف بـPDF وفتحته بExcel ثم رفعته لGoogle وأرسلته لSam اليوم.',
    'ผมได้รับไฟล์PDFแล้ว เปิดด้วยExcelได้ และอัปโหลดไปที่Googleแล้ว ขอบคุณ ครับ',
    'one\ntwo\nthree\nfour\nfive\nsix\nseven',
    'OK',
  ])('leaves real text alone: %s', (text) => {
    expect(looksLikeGibberish(text)).toBe(false);
  });

  it('is an error that says what to do, not an answer', async () => {
    const { fetch } = ollamaServer({
      content: 'дивизиounglish of A) v()ifly which maya)r} to a) of Spaceshiol)z. Incorporation)z.',
    });
    const error = await chat(ollama, [{ role: 'user', content: 'hi' }], { fetch }).catch((e) => e);
    expect(error.code).toBe('gibberish');
    expect(error.message).toContain('small:3b');
    expect(error.message).toContain('OLLAMA_CONTEXT_LENGTH');
    const far = ollamaServer({
      content: 'дивизиounglish of A) v()ifly which maya)r} to a) of Spaceshiol)z. Incorporation)z.',
    });
    const other = await chat(hosted, [{ role: 'user', content: 'hi' }], {
      fetch: far.fetch,
    }).catch((e) => e);
    expect(other.code).toBe('gibberish');
    expect(other.message).not.toContain('OLLAMA');
  });
});

describe('a request that must be sent whole', () => {
  it('is refused instead of cut when the model cannot take it', async () => {
    const { fetch } = ollamaServer({ content: 'Fine.' });
    const ask = (text: string) =>
      chat(ollama, [{ role: 'user', content: text }], { fetch, whole: true });
    const error = await ask('word '.repeat(20_000)).catch((e) => e);
    expect(error.code).toBe('context_length');
    expect((await ask('short')).text).toBe('Fine.');
  });
});

describe('what the model can take', () => {
  it('asks an Ollama server, at its own address only', async () => {
    const { fetch, calls } = ollamaServer({
      show: {
        capabilities: ['completion', 'tools'],
        parameters: 'temperature 0.15',
        model_info: { 'mistral3.context_length': 262_144 },
      },
      ps: { models: [{ name: 'small:3b', model: 'small:3b', context_length: 8192 }] },
    });
    expect(await modelLimits(ollama, { fetch })).toEqual({ window: 8192, tools: true });
    expect(calls.map((call) => call.url)).toEqual([
      'http://localhost:11434/api/show',
      'http://localhost:11434/api/ps',
    ]);
    expect(calls[0].body).toEqual({ model: 'small:3b' });
    // Known now: not asked again for the next request.
    await modelLimits(ollama, { fetch });
    expect(calls).toHaveLength(2);
  });

  it('takes the usual small window until the model is loaded, then the real one', async () => {
    const server = ollamaServer();
    expect(await modelLimits(ollama, { fetch: server.fetch })).toEqual({
      window: 4096,
      tools: true,
    });
    const loaded = ollamaServer({ ps: { models: [{ name: 'small:3b', context_length: 32_768 }] } });
    expect((await modelLimits(ollama, { fetch: loaded.fetch })).window).toBe(32_768);
    // The model was already described: only what is running is asked again.
    expect(loaded.calls.map((call) => call.url)).toEqual(['http://localhost:11434/api/ps']);
  });

  it('reads a window set in the Modelfile, and a model without tools', async () => {
    const { fetch } = ollamaServer({
      show: { capabilities: ['completion'], parameters: 'num_ctx 16384\ntemperature 0.7' },
    });
    expect(await modelLimits(ollama, { fetch })).toEqual({ window: 16_384, tools: false });
  });

  it('assumes a small window when the server does not say, and never throws', async () => {
    const silent = ollamaServer({ show: null, ps: null });
    expect(await modelLimits(ollama, { fetch: silent.fetch })).toEqual({
      window: 4096,
      tools: null,
    });
    const down = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(await modelLimits({ ...ollama, model: 'other' }, { fetch: down })).toEqual({
      window: 4096,
      tools: null,
    });
  });

  it('recognizes Ollama by its port under another preset', async () => {
    const { fetch, calls } = ollamaServer();
    await modelLimits({ ...ollama, provider: 'openai-compatible' }, { fetch });
    expect(calls[0].url).toBe('http://localhost:11434/api/show');
  });

  it('asks nothing of other servers: small on this computer, their own limit elsewhere', async () => {
    const fetch = vi.fn();
    expect(
      await modelLimits({ ...ollama, provider: 'lmstudio', baseUrl: 'http://localhost:1234/v1' }, {
        fetch,
      } as Loose),
    ).toEqual({ window: 4096, tools: null });
    expect(await modelLimits(hosted, { fetch } as Loose)).toEqual({ window: null, tools: null });
    expect(await requestChars(hosted, { fetch } as Loose)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('a request to a model with a small window', () => {
  const long = (words: number) => 'budget review figures '.repeat(words / 3);

  it('is cut to fit before it is sent, with no sampling values of its own', async () => {
    const { fetch, chats } = ollamaServer();
    await chat(
      ollama,
      [
        { role: 'system', content: 'You help with mail.' },
        { role: 'user', content: 'What needs a reply from me?' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'a', name: 'get_message', arguments: { id: 'm1' } }],
        },
        { role: 'tool', toolCallId: 'a', name: 'get_message', content: long(6000) },
      ],
      { fetch },
    );
    const body = chats()[0].body;
    expect(JSON.stringify(body.messages).length).toBeLessThanOrEqual(requestBudget(4096) + 400);
    expect(body.messages.map((m: Loose) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    expect(body.messages[1].content).toBe('What needs a reply from me?');
    expect(body.messages[3].content).toContain('[cut: the rest was too long to include]');
    for (const key of ['temperature', 'top_p', 'max_tokens', 'seed', 'frequency_penalty']) {
      expect(body).not.toHaveProperty(key);
    }
  });

  it('sends everything when the running model has room for it', async () => {
    const { fetch, chats } = ollamaServer({
      ps: { models: [{ name: 'small:3b', context_length: 65_536 }] },
    });
    const text = long(6000);
    await chat(ollama, [{ role: 'user', content: text }], { fetch });
    expect(chats()[0].body.messages[0].content).toBe(text);
  });

  it('is left alone for a hosted provider', async () => {
    const { fetch, calls } = ollamaServer();
    const text = long(9000);
    await chat(hosted, [{ role: 'user', content: text }], { fetch });
    expect(calls).toHaveLength(1);
    expect(calls[0].body.messages[0].content).toBe(text);
  });
});

describe('the chat with a model that cannot call tools', () => {
  const reader: MailboxReader = {
    search: async () => [],
    message: async () => null,
    body: async () => null,
    folders: async () => [],
    labels: async () => [],
  };
  const turn = (fetch: Loose, extra = {}) =>
    runChatTurn({
      account: 'ada@example.com',
      endpoint: ollama,
      messages: [{ role: 'user', content: 'What needs a reply from me?' }],
      tools: createMailboxTools('ada@example.com', reader),
      options: { fetch },
      ...extra,
    });

  it('says so without sending the question anywhere', async () => {
    const { fetch, chats } = ollamaServer({ show: { capabilities: ['completion'] } });
    const added = await turn(fetch);
    expect(added).toHaveLength(1);
    expect(added[0].content).toMatch(/cannot use tools/);
    expect(chats()).toHaveLength(0);
  });

  it('still answers about the draft that goes with the question, with no tools offered', async () => {
    const { fetch, chats } = ollamaServer({
      show: { capabilities: ['completion'] },
      content: 'It reads well.',
    });
    const added = await turn(fetch, { excerpt: { kind: 'draft', text: 'Dear Sam, thanks.' } });
    expect(added.at(-1)?.content).toBe('It reads well.');
    const body = chats()[0].body;
    expect(body.tools).toBeUndefined();
    expect(body.messages[0].content).toContain('Dear Sam, thanks.');
    expect(body.messages[0].content).toContain('Never make up messages');
  });

  it('offers the tools to a model that has them', async () => {
    const { fetch, chats } = ollamaServer();
    await turn(fetch);
    expect(chats()[0].body.tools.length).toBeGreaterThan(3);
  });
});

describe('summarizing a long thread for a small window', () => {
  it('cuts every message to the same length instead of losing the latest ones', async () => {
    const thread = Array.from({ length: 6 }, (_, i) => ({
      id: `m${i}`,
      folder: 'INBOX',
      message_id: `<m${i}@example.com>`,
      ...(i ? { in_reply_to: `<m${i - 1}@example.com>` } : {}),
      references: Array.from({ length: i }, (_, j) => `<m${j}@example.com>`).join(' '),
      from: 'Sam <sam@example.com>',
      subject: i ? 'Re: Venue' : 'Venue',
      date: Date.parse('2026-12-01T09:00:00Z') + i * 3_600_000,
    }));
    const reader: MailboxReader = {
      search: async () => thread,
      message: async (_account, id) => thread.find((m) => m.id === id),
      body: async (_account, id) => ({ body: `Message ${id} says: ${'venue cost '.repeat(180)}` }),
      folders: async () => [],
      labels: async () => [],
    };
    const { fetch, chats } = ollamaServer({
      content: '{"points":[{"text":"The venue costs money.","refs":[1]}],"needs":[]}',
    });
    const summary = await summarizeThread({
      account: 'ada@example.com',
      id: 'm5',
      endpoint: ollama,
      reader,
      options: { fetch },
    });
    expect(summary.points[0].text).toBe('The venue costs money.');
    const asked = chats()[0].body.messages;
    expect(JSON.stringify(asked).length).toBeLessThanOrEqual(requestBudget(4096) + 400);
    // Every message of the thread is still there, each cut and still fenced.
    const text = asked[1].content;
    const sent = JSON.parse(
      text.slice(text.indexOf('{"subject"'), text.indexOf('\n\nSummarize the conversation above')),
    );
    // The instructions come last, after the conversation.
    expect(text.trimEnd().endsWith('on or after today.')).toBe(true);
    expect(sent.messages).toHaveLength(thread.length);
    for (const message of sent.messages) {
      expect(message.text).toContain('[cut: the rest was too long to include]');
      expect(message.text.endsWith('</email>')).toBe(true);
    }
    expect(sent.messages.at(-1).text).toContain('Message m5 says');
  });
});

describe('a summary a small model wrote badly', () => {
  const none = () => undefined;

  it('is read from JSON without its braces, in a code fence, with a comma too many', () => {
    const { points, needs } = parseSummary(
      '```json\n"points": [\n{"text": "Ana asks for the figures.", "refs": [1]},\n],\n"needs": [{"text": "Send the figures", "due": "2026-12-23"}]\n```',
      none,
    );
    expect(points.map((point) => point.text)).toEqual(['Ana asks for the figures.']);
    expect(needs).toEqual([{ text: 'Send the figures', due: '2026-12-23T00:00' }]);
  });

  it('shows no notation from JSON that was cut off mid-way', () => {
    // What qwen2.5:0.5b wrote for a one-line message.
    expect(
      parseSummary('{"points": [], "needs": [{"text": "\u2026", "due": "2026-01-31T12:00', none)
        .points,
    ).toEqual([]);
  });

  it('drops the placeholder of the request when a model repeats it', () => {
    expect(
      parseSummary(
        '{"points":[{"text":"…","refs":[1]},{"text":"Kim agrees."}],"needs":[{"text":"…"}]}',
        none,
      ),
    ).toEqual({ points: [{ text: 'Kim agrees.', sources: [] }], needs: [] });
    const groups = groupCatchUp('{"items":[{"n":1,"group":"reply","line":"…"}]}', [
      { id: 'm1', from: 'Boss <boss@example.com>', subject: 'Please review the proposal' },
    ]);
    expect(groups[0].id).toBe('reply');
    expect(groups[0].items[0].line).toBe('Please review the proposal');
  });

  it('shows sentences, never the notation, when the JSON cannot be read at all', () => {
    // What qwen2.5:1.5b wrote for a one-line message.
    const { points } = parseSummary(
      '```json\n"points": [\n"The venue costs 4,000 EUR.",\n"Kim wants an answer by Friday."\n"needs": [\n```',
      none,
    );
    expect(points.map((point) => point.text)).toEqual([
      'The venue costs 4,000 EUR.',
      'Kim wants an answer by Friday.',
    ]);
  });
});

describe('waiting for a model on this computer', () => {
  /** A server that never answers, and gives up when the request is aborted. */
  const silent = () =>
    vi.fn(
      (_url: string, init: { signal?: AbortSignal } = {}) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
        }),
    );

  it('gives the connection test the time a model takes to load from disk', async () => {
    vi.useFakeTimers();
    try {
      const outcome = (endpoint: AiEndpoint) => {
        let state = 'waiting';
        void testConnection(endpoint, { fetch: silent() as Loose }).catch((error) => {
          state = error.code;
        });
        return () => state;
      };
      const far = outcome(hosted);
      const near = outcome({
        ...ollama,
        provider: 'lmstudio',
        baseUrl: 'http://localhost:1234/v1',
      });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(far()).toBe('timeout');
      expect(near()).toBe('waiting');
      await vi.advanceTimersByTimeAsync(100_000);
      expect(near()).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });
});
