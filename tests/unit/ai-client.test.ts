/**
 * The AI Assistant's client, against a fetch that plays a provider: what it
 * sends for each protocol, how it reads a streamed answer, how a request is
 * cancelled, and what each kind of failure tells the user.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  AiError,
  chat,
  endpointUrl,
  errorFromResponse,
  listModels,
  testConnection,
  type AiEndpoint,
} from '../../src/utils/ai/client';

type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- request bodies and fakes
type Loose = any;

const KEY = 'sk-test-not-a-key';

const openai: AiEndpoint = {
  api: 'openai',
  auth: 'bearer',
  baseUrl: 'https://ai.example.com/v1',
  apiKey: KEY,
  model: 'test-model',
  temperature: 0.4,
  maxTokens: 300,
};

const anthropic: AiEndpoint = {
  api: 'anthropic',
  auth: 'x-api-key',
  baseUrl: 'https://anthropic.example.com/v1',
  apiKey: KEY,
  model: 'test-anthropic-model',
};

const local: AiEndpoint = {
  api: 'openai',
  auth: 'none',
  baseUrl: 'http://localhost:1234/v1',
  model: 'llama',
};

const encoder = new TextEncoder();

/** A streamed response whose pieces arrive one by one. */
function sse(chunks: string[], { hold = false } = {}) {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      // `hold` leaves the stream open, as a model still writing does.
      if (!hold) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
  return { response, wasCancelled: () => cancelled };
}

const data = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const delta = (content: string) => data({ choices: [{ delta: { content } }] });

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** A fetch that records each request and answers from a queue. */
function fakeFetch(...answers: (Response | (() => Response | Promise<Response>))[]) {
  const calls: { url: string; init: FetchInit; body: Loose }[] = [];
  const fetch = vi.fn(async (url: string, init: FetchInit = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    return typeof answer === 'function' ? answer() : answer;
  });
  return { fetch, calls };
}

const noSleep = () => Promise.resolve();

describe('the address', () => {
  it('accepts https anywhere and plain http only on this computer', () => {
    expect(endpointUrl('https://ai.example.com/v1/', '/models')).toBe(
      'https://ai.example.com/v1/models',
    );
    expect(endpointUrl('http://localhost:1234/v1', '/models')).toBe(
      'http://localhost:1234/v1/models',
    );
    expect(endpointUrl('http://127.0.0.1:11434/v1', '/x')).toBe('http://127.0.0.1:11434/v1/x');
    expect(() => endpointUrl('http://192.168.1.20:11434/v1', '/x')).toThrow(/https:\/\//);
    expect(() => endpointUrl('ftp://ai.example.com', '/x')).toThrow(AiError);
    expect(() => endpointUrl('not an address', '/x')).toThrow(/web address/);
    expect(() => endpointUrl('', '/x')).toThrow(/base URL/);
  });

  it('refuses an address that carries a key or a sign-in', () => {
    expect(() => endpointUrl(`https://ai.example.com/v1?key=${KEY}`, '/x')).toThrow(/API key/);
    expect(() => endpointUrl(`https://user:${KEY}@ai.example.com/v1`, '/x')).toThrow(AiError);
  });

  it('never asks the network for an address it refuses', async () => {
    const { fetch } = fakeFetch(json(200, {}));
    await expect(
      chat({ ...openai, baseUrl: 'http://ai.example.com/v1' }, [{ role: 'user', content: 'hi' }], {
        fetch,
      }),
    ).rejects.toMatchObject({ code: 'bad_url' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('an OpenAI-compatible provider', () => {
  it('sends the conversation with the key in a header, and reads the stream', async () => {
    const { fetch, calls } = fakeFetch(
      // (an event split across two network chunks, and a keep-alive comment)
      sse([
        delta('Hello'),
        ': ping\n\n',
        'data: {"choices":[{"del',
        'ta":{"content":" there"}}]}\n\n',
        'data: [DONE]\n\n',
      ]).response,
    );
    const pieces: string[] = [];
    const result = await chat(
      openai,
      [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Say hello' },
      ],
      { fetch, onText: (text) => pieces.push(text) },
    );

    expect(result.text).toBe('Hello there');
    expect(pieces).toEqual(['Hello', ' there']);
    const [call] = calls;
    expect(call.url).toBe('https://ai.example.com/v1/chat/completions');
    expect(call.url).not.toContain(KEY);
    expect(call.init.method).toBe('POST');
    expect(call.init.credentials).toBe('omit');
    expect(call.init.referrerPolicy).toBe('no-referrer');
    expect((call.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect(call.body).toMatchObject({
      model: 'test-model',
      stream: true,
      temperature: 0.4,
      max_tokens: 300,
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Say hello' },
      ],
    });
    expect(call.body.tools).toBeUndefined();
  });

  it('keeps what a model thinks apart from what it answers', async () => {
    // (the tags arrive split across pieces, as a stream cuts them)
    const { fetch } = fakeFetch(
      sse([
        delta('<thi'),
        delta('nk>The user wants a gree'),
        delta('ting.</th'),
        delta('ink>\n\nHello'),
        delta(' Sam'),
        data({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ]).response,
      sse([
        data({ choices: [{ delta: { reasoning_content: 'Working it out' } }] }),
        delta('Done'),
        data({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
      ]).response,
    );
    let thought = '';
    const tagged = await chat(openai, [{ role: 'user', content: 'hi' }], {
      fetch,
      onReasoning: (piece) => (thought += piece),
    });
    expect(tagged.text.trim()).toBe('Hello Sam');
    expect(thought).toBe('The user wants a greeting.');

    thought = '';
    const field = await chat(openai, [{ role: 'user', content: 'hi' }], {
      fetch,
      onReasoning: (piece) => (thought += piece),
    });
    expect(field.text).toBe('Done');
    expect(thought).toBe('Working it out');
  });

  it('reads a stream whose lines end in CRLF and whose text is cut anywhere', async () => {
    const event = (content: string) =>
      `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\r\n\r\n`;
    const whole = `${event('Ein ')}${event('schöner ')}${event('Tag 🌤')}data: [DONE]\r\n\r\n`;
    // Three bytes at a time: every event, and the emoji, is cut somewhere.
    const bytes = encoder.encode(whole);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += 3) controller.enqueue(bytes.slice(at, at + 3));
        controller.close();
      },
    });
    const { fetch } = fakeFetch(
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    const result = await chat(openai, [{ role: 'user', content: 'hi' }], { fetch });
    expect(result.text).toBe('Ein schöner Tag 🌤');
  });

  it('sends only its own headers, and nothing that names the software', async () => {
    const { fetch, calls } = fakeFetch(sse([delta('ok')]).response);
    await chat(openai, [{ role: 'user', content: 'hi' }], { fetch });
    expect(Object.keys(calls[0].init.headers as object).sort()).toEqual([
      'Authorization',
      'Content-Type',
    ]);
    expect(calls).toHaveLength(1);
  });

  it('sends no Authorization header to a local model without a key', async () => {
    const { fetch, calls } = fakeFetch(sse([delta('ok')]).response);
    await chat(local, [{ role: 'user', content: 'hi' }], { fetch });
    expect(calls[0].url).toBe('http://localhost:1234/v1/chat/completions');
    expect(calls[0].init.headers).not.toHaveProperty('Authorization');
  });

  it('reads an answer from a server that does not stream', async () => {
    const { fetch } = fakeFetch(json(200, { choices: [{ message: { content: 'Whole answer' } }] }));
    const result = await chat(openai, [{ role: 'user', content: 'hi' }], { fetch });
    expect(result.text).toBe('Whole answer');
  });

  it('assembles a tool call from its streamed pieces and sends the result back', async () => {
    const call = (part: unknown) =>
      data({ choices: [{ delta: { tool_calls: [{ index: 0, ...(part as object) }] } }] });
    const { fetch, calls } = fakeFetch(
      sse([
        call({ id: 'call_1', function: { name: 'search_messages', arguments: '' } }),
        call({ function: { arguments: '{"query":' } }),
        call({ function: { arguments: '"invoice"}' } }),
      ]).response,
      sse([delta('Found one.')]).response,
    );
    const tools = [
      {
        name: 'search_messages',
        description: 'Search',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ];
    const first = await chat(openai, [{ role: 'user', content: 'find the invoice' }], {
      fetch,
      tools,
    });
    expect(first.toolCalls).toEqual([
      { id: 'call_1', name: 'search_messages', arguments: { query: 'invoice' } },
    ]);
    expect(calls[0].body.tools[0]).toEqual({ type: 'function', function: tools[0] });

    await chat(
      openai,
      [
        { role: 'user', content: 'find the invoice' },
        { role: 'assistant', content: '', toolCalls: first.toolCalls },
        { role: 'tool', toolCallId: 'call_1', name: 'search_messages', content: '[]' },
      ],
      { fetch, tools },
    );
    expect(calls[1].body.messages.slice(1)).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'search_messages', arguments: '{"query":"invoice"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '[]' },
    ]);
  });

  it('treats tool arguments that are not JSON as no arguments', async () => {
    const { fetch } = fakeFetch(
      sse([
        data({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'c', function: { name: 'list_folders', arguments: 'oops' } },
                ],
              },
            },
          ],
        }),
      ]).response,
    );
    const result = await chat(openai, [{ role: 'user', content: 'x' }], { fetch });
    expect(result.toolCalls).toEqual([{ id: 'c', name: 'list_folders', arguments: {} }]);
  });

  it('reads a tool call that a server passed through as the model wrote it', async () => {
    const tools = [
      { name: 'search_messages', description: 'Search', parameters: { type: 'object' } },
    ];
    const { fetch } = fakeFetch(
      sse([
        delta('<tool_call>\n{"name": "search_mess'),
        delta('ages", "arguments": {"query": "invoice"}}\n</tool_call>'),
      ]).response,
      // (a small model doubling the braces)
      sse([delta('<tool_call> {{"name": "list_folders", "arguments": {}}} </tool_call>')]).response,
      // Text that only mentions the notation is an answer, as is any text without tools on offer.
      sse([delta('Use <tool_call> to call a tool.')]).response,
      sse([delta('<tool_call>{"name":"x","arguments":{}}</tool_call>')]).response,
    );
    const ask = (withTools: boolean) =>
      chat(openai, [{ role: 'user', content: 'find it' }], {
        fetch,
        tools: withTools ? tools : undefined,
      });
    expect(await ask(true)).toEqual({
      text: '',
      toolCalls: [{ id: 'call_0', name: 'search_messages', arguments: { query: 'invoice' } }],
    });
    expect((await ask(true)).toolCalls).toEqual([
      { id: 'call_0', name: 'list_folders', arguments: {} },
    ]);
    expect(await ask(true)).toEqual({ text: 'Use <tool_call> to call a tool.', toolCalls: [] });
    expect((await ask(false)).toolCalls).toEqual([]);
  });

  it('lists the models, sorted and without repeats', async () => {
    const { fetch, calls } = fakeFetch(
      json(200, { data: [{ id: 'zeta' }, { id: 'alpha' }, { id: 'zeta' }] }),
    );
    expect(await listModels(openai, { fetch })).toEqual(['alpha', 'zeta']);
    expect(calls[0].url).toBe('https://ai.example.com/v1/models');
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].init.body).toBeUndefined();
  });

  it('tests the connection with one request, with the settings real use sends', async () => {
    const { fetch, calls } = fakeFetch(sse([delta('OK')]).response);
    await expect(testConnection(openai, { fetch })).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ max_tokens: 300, temperature: 0.4 });
  });

  it('sends no temperature and no limit when none is set', async () => {
    const { fetch, calls } = fakeFetch(sse([delta('OK')]).response);
    await testConnection(local, { fetch });
    expect(calls[0].body).not.toHaveProperty('temperature');
    expect(calls[0].body).not.toHaveProperty('max_tokens');
  });

  it('says so when a model spent its whole limit thinking and wrote nothing', async () => {
    // What Ollama streams for a qwen3 model that runs out while it thinks.
    const thought = (reasoning: string) =>
      data({ choices: [{ index: 0, delta: { content: '', reasoning }, finish_reason: null }] });
    const { fetch } = fakeFetch(
      sse([
        thought('Okay'),
        thought(', the user wants a reply'),
        data({ choices: [{ index: 0, delta: { content: '' }, finish_reason: 'length' }] }),
        'data: [DONE]\n\n',
      ]).response,
    );
    const failure = await chat(openai, [{ role: 'user', content: 'Reply' }], { fetch }).catch(
      (error) => error,
    );
    expect(failure).toBeInstanceOf(AiError);
    expect(failure.code).toBe('empty');
    expect(failure.message).toMatch(/Longest answer/);
  });

  it('keeps an answer that was cut short at the limit', async () => {
    const { fetch } = fakeFetch(
      sse([delta('Thanks for'), data({ choices: [{ delta: {}, finish_reason: 'length' }] })])
        .response,
    );
    const result = await chat(openai, [{ role: 'user', content: 'Reply' }], { fetch });
    expect(result.text).toBe('Thanks for');
    expect(result.cutOff).toBe(true);
  });

  it('asks for an answer without tools while still naming them', async () => {
    const { fetch, calls } = fakeFetch(sse([delta('Here')]).response);
    const tools = [{ name: 'get_message', description: 'Read', parameters: { type: 'object' } }];
    await chat(openai, [{ role: 'user', content: 'x' }], { fetch, tools, toolChoice: 'none' });
    expect(calls[0].body.tools).toHaveLength(1);
    expect(calls[0].body.tool_choice).toBe('none');
  });
});

describe('Anthropic', () => {
  // The events Anthropic opens and closes every answer with.
  const start = data({
    type: 'message_start',
    message: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'test-anthropic-model',
      content: [],
      stop_reason: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  const blockStop = (index: number) => data({ type: 'content_block_stop', index });
  const stop = (reason: string) => [
    data({ type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 2 } }),
    data({ type: 'message_stop' }),
  ];
  const said = (text: string) => [
    start,
    data({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    data({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
    blockStop(0),
    ...stop('end_turn'),
  ];

  it('speaks the Messages API: its headers, the system text apart, a token limit', async () => {
    const { fetch, calls } = fakeFetch(
      sse([
        start,
        data({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        data({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi ' } }),
        data({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'you' } }),
        blockStop(0),
        ...stop('end_turn'),
      ]).response,
    );
    const pieces: string[] = [];
    const result = await chat(
      anthropic,
      [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Say hi' },
      ],
      { fetch, onText: (text) => pieces.push(text) },
    );

    expect(result.text).toBe('Hi you');
    expect(pieces).toEqual(['Hi ', 'you']);
    const [call] = calls;
    expect(call.url).toBe('https://anthropic.example.com/v1/messages');
    const headers = call.init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe(KEY);
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers).not.toHaveProperty('Authorization');
    expect(call.body).toMatchObject({
      model: 'test-anthropic-model',
      stream: true,
      system: [{ type: 'text', text: 'Be brief.' }],
      max_tokens: 16_000,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Say hi' }] }],
    });
    // Claude Opus 5.5 answers 400 to any temperature.
    expect(call.body).not.toHaveProperty('temperature');
  });

  it('sends a turn that used a tool back as it came, thinking and signature included', async () => {
    const { fetch, calls } = fakeFetch(
      sse([
        start,
        data({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        }),
        data({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'I should read ' },
        }),
        data({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'message 42.' },
        }),
        data({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'sig-abc' },
        }),
        blockStop(0),
        data({
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'redacted_thinking', data: 'opaque' },
        }),
        blockStop(1),
        data({
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_message', input: {} },
        }),
        data({
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '{"id":"42"}' },
        }),
        blockStop(2),
        ...stop('tool_use'),
      ]).response,
      sse(said('Done')).response,
    );
    const tools = [{ name: 'get_message', description: 'Read', parameters: { type: 'object' } }];
    const first = await chat(anthropic, [{ role: 'user', content: 'read 42' }], { fetch, tools });
    const turn = [
      { type: 'thinking', thinking: 'I should read message 42.', signature: 'sig-abc' },
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'tool_use', id: 'toolu_1', name: 'get_message', input: { id: '42' } },
    ];
    expect(first.toolCalls).toEqual([
      { id: 'toolu_1', name: 'get_message', arguments: { id: '42' } },
    ]);
    expect(first.raw?.length).toBeGreaterThan(0);

    await chat(
      anthropic,
      [
        { role: 'user', content: 'read 42' },
        { role: 'assistant', content: '', toolCalls: first.toolCalls, raw: first.raw },
        { role: 'tool', toolCallId: 'toolu_1', name: 'get_message', content: 'the message' },
      ],
      { fetch, tools, toolChoice: 'none' },
    );
    expect(calls[1].body.messages[1]).toEqual({ role: 'assistant', content: turn });
    expect(calls[1].body.tools).toHaveLength(1);
    expect(calls[1].body.tool_choice).toEqual({ type: 'none' });
  });

  it('says so when the limit was spent before any text', async () => {
    const { fetch } = fakeFetch(
      sse([
        start,
        data({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '' },
        }),
        blockStop(0),
        ...stop('max_tokens'),
      ]).response,
    );
    await expect(
      chat(anthropic, [{ role: 'user', content: 'hi' }], { fetch }),
    ).rejects.toMatchObject({ code: 'empty' });
  });

  it('reads a tool call and sends every result of a turn in one user message', async () => {
    const { fetch, calls } = fakeFetch(
      sse([
        start,
        data({
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_message', input: {} },
        }),
        data({
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"id":"4' },
        }),
        data({
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '2"}' },
        }),
        blockStop(1),
        ...stop('tool_use'),
      ]).response,
      sse(said('Done')).response,
    );
    const tools = [{ name: 'get_message', description: 'Read', parameters: { type: 'object' } }];
    const first = await chat(anthropic, [{ role: 'user', content: 'read 42' }], { fetch, tools });
    expect(first.toolCalls).toEqual([
      { id: 'toolu_1', name: 'get_message', arguments: { id: '42' } },
    ]);
    expect(calls[0].body.tools).toHaveLength(1);
    expect(calls[0].body.tools[0]).toMatchObject({
      name: 'get_message',
      description: 'Read',
      input_schema: { type: 'object' },
    });

    await chat(
      anthropic,
      [
        { role: 'user', content: 'read both' },
        {
          role: 'assistant',
          content: 'Looking.',
          toolCalls: [
            { id: 'a', name: 'get_message', arguments: { id: '1' } },
            { id: 'b', name: 'get_message', arguments: { id: '2' } },
          ],
        },
        { role: 'tool', toolCallId: 'a', name: 'get_message', content: 'one' },
        { role: 'tool', toolCallId: 'b', name: 'get_message', content: 'two' },
      ],
      { fetch, tools },
    );
    expect(calls[1].body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'read both' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Looking.' },
          { type: 'tool_use', id: 'a', name: 'get_message', input: { id: '1' } },
          { type: 'tool_use', id: 'b', name: 'get_message', input: { id: '2' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'a', content: 'one' },
          { type: 'tool_result', tool_use_id: 'b', content: 'two' },
        ],
      },
    ]);
  });

  it('reports an error the provider sends inside the stream', async () => {
    const { fetch } = fakeFetch(
      sse([data({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })])
        .response,
    );
    await expect(
      chat(anthropic, [{ role: 'user', content: 'x' }], { fetch }),
    ).rejects.toMatchObject({ code: 'server' });
  });
});

describe('cancelling', () => {
  it('stops a stream part way, keeps what arrived, and closes the connection', async () => {
    const stream = sse([delta('Dear Sam,')], { hold: true });
    const { fetch } = fakeFetch(stream.response);
    const controller = new AbortController();
    let text = '';
    const pending = chat(openai, [{ role: 'user', content: 'write' }], {
      fetch,
      signal: controller.signal,
      onText: (piece) => {
        text += piece;
        controller.abort();
      },
    });

    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
    expect(text).toBe('Dear Sam,');
    expect(stream.wasCancelled()).toBe(true);
  });

  it('does not start a request that was cancelled already', async () => {
    const { fetch } = fakeFetch(sse([delta('x')]).response);
    const controller = new AbortController();
    controller.abort();
    await expect(
      chat(openai, [{ role: 'user', content: 'x' }], { fetch, signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('gives up on a provider that goes silent', async () => {
    const fetch = (_url: string, init?: FetchInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
      });
    await expect(
      chat(openai, [{ role: 'user', content: 'x' }], { fetch, timeoutMs: 10 }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });
});

describe('failures', () => {
  const ask = (endpoint: AiEndpoint, fetch: Loose, extra = {}) =>
    chat(endpoint, [{ role: 'user', content: 'x' }], { fetch, sleep: noSleep, ...extra });

  it('says the key was refused, without repeating the key', async () => {
    const { fetch } = fakeFetch(
      json(401, { error: { message: `Incorrect API key provided: ${KEY}` } }),
    );
    const error = await ask(openai, fetch).catch((e) => e);
    expect(error).toBeInstanceOf(AiError);
    expect(error.code).toBe('auth');
    expect(error.status).toBe(401);
    expect(error.message).toContain('ai.example.com');
    expect(error.message).not.toContain(KEY);
  });

  it('removes the key from a provider message it does quote', () => {
    const error = errorFromResponse(
      400,
      JSON.stringify({ error: { message: `Bad header for ${KEY} in request` } }),
      openai,
    );
    expect(error.code).toBe('bad_request');
    expect(error.message).toContain('Bad header for [key]');
    expect(error.message).not.toContain(KEY);
  });

  it('waits and tries again when rate limited, then answers', async () => {
    const sleep = vi.fn(noSleep);
    const { fetch, calls } = fakeFetch(
      json(429, { error: { message: 'slow down' } }, { 'retry-after': '2' }),
      sse([delta('after the wait')]).response,
    );
    const result = await ask(openai, fetch, { sleep });
    expect(result.text).toBe('after the wait');
    expect(calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalledWith(2000, undefined);
  });

  it('reports the rate limit once it has tried enough', async () => {
    const { fetch, calls } = fakeFetch(json(429, { error: { message: 'Rate limit reached' } }));
    await expect(ask(openai, fetch)).rejects.toMatchObject({ code: 'rate_limit', status: 429 });
    expect(calls).toHaveLength(3);
  });

  it('does not sit through a long Retry-After', async () => {
    const sleep = vi.fn(noSleep);
    const { fetch, calls } = fakeFetch(json(429, {}, { 'retry-after': '3600' }));
    await expect(ask(openai, fetch, { sleep })).rejects.toMatchObject({ code: 'rate_limit' });
    expect(calls).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('names a model the provider does not have', async () => {
    const { fetch } = fakeFetch(
      json(404, { error: { message: 'model "test-model" not found, try pulling it first' } }),
    );
    const error = await ask(openai, fetch).catch((e) => e);
    expect(error.code).toBe('model_not_found');
    expect(error.message).toContain('"test-model"');
    expect(error.message).toContain('Fetch models');
  });

  it('does not mistake another complaint that mentions the model for a missing model', async () => {
    const missing = fakeFetch(
      json(400, { error: { message: 'The model `test-model` does not exist' } }),
    );
    await expect(ask(openai, missing.fetch)).rejects.toMatchObject({ code: 'model_not_found' });
    const tools = fakeFetch(json(400, { error: { message: 'this model does not support tools' } }));
    const error = await ask(openai, tools.fetch).catch((e) => e);
    expect(error.code).toBe('bad_request');
    expect(error.message).toContain('does not support tools');
  });

  it('points at the base URL when nothing is at that address', async () => {
    const { fetch } = fakeFetch(new Response('Not Found', { status: 404 }));
    await expect(ask(openai, fetch)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('says when the text is too long for the model', async () => {
    const { fetch } = fakeFetch(
      json(400, { error: { message: "This model's maximum context length is 8192 tokens" } }),
    );
    await expect(ask(openai, fetch)).rejects.toMatchObject({ code: 'context_length' });
  });

  it('explains CORS when a local model cannot be reached', async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const error = await ask(local, fetch).catch((e) => e);
    expect(error.code).toBe('network');
    expect(error.message).toContain('localhost:1234');
    expect(error.message).toContain('CORS');
    expect(error.message).toContain('OLLAMA_ORIGINS');
  });

  it('says so when the device is offline and the provider is remote', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(ask(openai, fetch)).rejects.toMatchObject({ code: 'offline' });
    // A model on this computer needs no connection, so it is not blamed on one.
    await expect(ask(local, fetch)).rejects.toMatchObject({ code: 'network' });
    online.mockRestore();
  });

  it('reports a server fault after trying again', async () => {
    const { fetch, calls } = fakeFetch(new Response('busy', { status: 503 }));
    await expect(ask(openai, fetch)).rejects.toMatchObject({ code: 'server', status: 503 });
    expect(calls).toHaveLength(3);
  });

  it('says a 501 is the server refusing chat, in its own words, without trying again', async () => {
    // What llama.cpp's server answers when it was started for embeddings.
    const body = JSON.stringify({
      error: {
        code: 501,
        message: 'This server does not support completions. Start it without `--embeddings`',
        type: 'not_supported_error',
      },
    });
    const { fetch, calls } = fakeFetch(new Response(body, { status: 501 }));
    const error = await ask(openai, fetch).catch((caught) => caught);
    expect(error).toMatchObject({ code: 'bad_request', status: 501 });
    expect(error.message).toContain('does not offer chat completions');
    expect(error.message).toContain('Start it without `--embeddings`');
    expect(error.message).not.toContain('Try again');
    expect(calls).toHaveLength(1);
  });

  it('reports an answer it cannot read', async () => {
    const { fetch } = fakeFetch(
      new Response('<html>login</html>', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(ask(openai, fetch)).rejects.toMatchObject({ code: 'bad_response' });
    const models = fakeFetch(new Response('<html></html>', { status: 200 }));
    await expect(listModels(openai, { fetch: models.fetch })).rejects.toMatchObject({
      code: 'bad_response',
    });
  });

  it('asks for a model before sending anything', async () => {
    const { fetch } = fakeFetch(sse([delta('x')]).response);
    await expect(ask({ ...openai, model: '' }, fetch)).rejects.toMatchObject({
      code: 'not_configured',
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});
