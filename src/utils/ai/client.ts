/**
 * The AI Assistant's only network code. Requests are built and answers read
 * by the Vercel AI SDK (`ai`, Apache-2.0): its OpenAI-compatible provider
 * for almost every endpoint, and its Anthropic provider for the Messages API.
 * The network call itself is made here (`send`), and handed to the SDK as
 * its fetch.
 *
 * Requests go from this page straight to the address the user chose. They
 * carry no cookies and no referrer, and nothing is sent anywhere else: the
 * SDK has no telemetry turned on and is never given the key.
 *
 * The API key is sent in a header, never in the address, and is removed
 * from any text a provider sends back before that text reaches an error
 * message. Nothing here logs.
 */
import { exponentialBackoff } from '../backoff.js';
import { i18n } from '../i18n';
import { DEFAULT_LOCAL_WINDOW, fitRequest, looksLikeGibberish, requestBudget } from './limits';
import { isLoopbackUrl, type AiApi, type AiAuth } from './providers';
import type { ModelMessage } from './sdk';

export interface AiEndpoint {
  api: AiApi;
  auth: AiAuth;
  baseUrl: string;
  apiKey?: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  /** The preset the address came from; 'ollama' is asked what its model can do. */
  provider?: string;
}

export interface AiToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type AiMessage =
  | { role: 'system' | 'user'; content: string }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: AiToolCall[];
      /**
       * The turn as it was read from Anthropic, thinking included. It goes
       * back unchanged with the tool results, which that API requires.
       */
      raw?: unknown[];
    }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface AiTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
}

export interface AiResult {
  text: string;
  toolCalls: AiToolCall[];
  /** The parts of an Anthropic answer, to send back with tool results. */
  raw?: unknown[];
  /** The answer stopped at the length limit, so its end is missing. */
  cutOff?: boolean;
}

export type AiErrorCode =
  | 'not_configured'
  | 'locked'
  | 'encrypted'
  | 'empty'
  | 'bad_url'
  | 'auth'
  | 'rate_limit'
  | 'model_not_found'
  | 'not_found'
  | 'context_length'
  | 'offline'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'server'
  | 'bad_request'
  | 'bad_response'
  | 'gibberish';

/** Text for the person using the app, in the interface language (ui.utils.ai). */
export const aiText = (key: string, params?: Record<string, unknown>): string =>
  i18n.t(`ui.utils.ai.${key}`, params);

/** An error whose message is written for the person using the app. */
export class AiError extends Error {
  code: AiErrorCode;

  status?: number;

  constructor(code: AiErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'AiError';
    this.code = code;
    this.status = status;
  }
}

export const isAiAbort = (error: unknown): boolean =>
  error instanceof AiError && error.code === 'aborted';

type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;
type FetchLike = (input: string, init?: FetchInit) => Promise<Response>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a provider's JSON, read defensively
type Json = any;

export interface AiRequestOptions {
  signal?: AbortSignal;
  /** Called with each piece of text as it arrives. */
  onText?: (delta: string) => void;
  /** Called while the model thinks before it answers; that text is not part of the answer. */
  onReasoning?: (delta: string) => void;
  tools?: AiTool[];
  /** 'none' keeps the tools in the request but asks for an answer without them. */
  toolChoice?: 'none';
  /** Refuse a request that is too long for the model instead of cutting it. */
  whole?: boolean;
  /** How long the provider may stay silent before the request is given up. */
  timeoutMs?: number;
  /** Extra attempts after a rate limit or a busy server, before any output. */
  retries?: number;
  fetch?: FetchLike;
  /** Waits between attempts; replaced in tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
/**
 * A model on this computer is silent while it is loaded from disk and while
 * it reads the request, which takes minutes without a graphics card.
 */
const LOCAL_TIMEOUT_MS = 300_000;
const DEFAULT_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 8000;
const RETRY_STATUSES = new Set([429, 502, 503, 529]);
const ANTHROPIC_VERSION = '2023-06-01';
/**
 * Anthropic requires a limit. It covers the model's thinking as well as the
 * answer, so a small one can be spent before any text is written.
 */
const ANTHROPIC_DEFAULT_MAX_TOKENS = 16_000;

/**
 * The address of one of the endpoint's paths, or an AiError saying what is
 * wrong with the base URL. Checked before every request, so an address the
 * page's Content-Security-Policy would refuse is never requested.
 */
export function endpointUrl(baseUrl: string, path: string): string {
  const base = String(baseUrl || '')
    .trim()
    .replace(/\/+$/, '');
  if (!base) throw new AiError('not_configured', aiText('errors.enterBaseUrl'));
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new AiError(
      'bad_url',
      aiText('errors.notWebAddress', { example: 'https://api.example.com/v1' }),
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new AiError('bad_url', aiText('errors.urlExtras'));
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackUrl(base))) {
    throw new AiError('bad_url', aiText('errors.useHttps'));
  }
  return `${base}${path}`;
}

const hostOf = (baseUrl: string): string => {
  try {
    return new URL(baseUrl).host;
  } catch {
    return 'the provider';
  }
};

function authHeaders(endpoint: AiEndpoint): Record<string, string> {
  const headers: Record<string, string> = {};
  const key = (endpoint.apiKey || '').trim();
  if (key && endpoint.auth === 'bearer') headers.Authorization = `Bearer ${key}`;
  if (key && endpoint.auth === 'x-api-key') headers['x-api-key'] = key;
  if (endpoint.api === 'anthropic') {
    headers['anthropic-version'] = ANTHROPIC_VERSION;
    // Anthropic refuses a browser's request without this.
    headers['anthropic-dangerous-direct-browser-access'] = 'true';
  }
  return headers;
}

/** The provider's own words, without the key and cut to a sentence or two. */
function providerDetail(body: string, endpoint: AiEndpoint): string {
  let detail = '';
  try {
    const parsed = JSON.parse(body);
    const error = parsed?.error;
    detail = String(
      (typeof error === 'string' ? error : error?.message) || parsed?.message || '',
    ).trim();
  } catch {
    detail = '';
  }
  const key = (endpoint.apiKey || '').trim();
  if (key) detail = detail.split(key).join('[key]');
  return detail.replace(/\s+/g, ' ').slice(0, 200);
}

/** Turn a refused request into an error that says what to do about it. */
export function errorFromResponse(status: number, body: string, endpoint: AiEndpoint): AiError {
  const host = hostOf(endpoint.baseUrl);
  const detail = providerDetail(body, endpoint);
  const said = detail ? ` (${detail})` : '';
  if (status === 401 || status === 403) {
    return new AiError('auth', aiText('errors.badKey', { host }), status);
  }
  if (status === 429) {
    return new AiError('rate_limit', aiText('errors.rateLimit', { host, detail: said }), status);
  }
  if (/context|too many tokens|too long|maximum.*tokens/i.test(detail) && status < 500) {
    return new AiError('context_length', aiText('errors.tooLong'), status);
  }
  const unknownModel =
    /model.*(not found|not exist|unknown|invalid)|(unknown|invalid|no such) model/i;
  if ((status === 404 && /model/i.test(detail)) || (status === 400 && unknownModel.test(detail))) {
    return new AiError(
      'model_not_found',
      aiText('errors.noSuchModel', { host, model: endpoint.model }),
      status,
    );
  }
  if (status === 404) {
    return new AiError('not_found', aiText('errors.nothingAnswered', { host }), status);
  }
  if (status === 408 || status === 504) {
    return new AiError('timeout', aiText('errors.timeout', { host }), status);
  }
  // 501 is a refusal, not a passing fault: llama.cpp's server answers it when
  // it was started for embeddings or reranking, or its model has no chat
  // template. Trying again changes nothing, so its own words are shown.
  if (status === 501) {
    return new AiError(
      'bad_request',
      aiText('errors.noChat', { host, status, detail: said }),
      status,
    );
  }
  if (status >= 500) {
    return new AiError('server', `${aiText('errors.server', { host, status })}${said}`, status);
  }
  return new AiError(
    'bad_request',
    aiText('errors.refused', { host, status, detail: said }),
    status,
  );
}

function networkError(endpoint: AiEndpoint): AiError {
  const host = hostOf(endpoint.baseUrl);
  if (isLoopbackUrl(endpoint.baseUrl)) {
    return new AiError('network', aiText('errors.localUnreachable', { host }));
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return new AiError('offline', aiText('errors.offline', { host }));
  }
  return new AiError('network', aiText('errors.unreachable', { host }));
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new AiError('aborted', aiText('errors.cancelled')));
      },
      { once: true },
    );
  });

const retryWait = (response: Response, attempt: number): number => {
  const seconds = Number(response.headers.get('retry-after'));
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  return exponentialBackoff(attempt, { baseMs: 500, maxMs: MAX_RETRY_WAIT_MS });
};

interface Sent {
  response: Response;
  /** Aborts when the request is cancelled or times out. */
  signal: AbortSignal;
  /** Restart the silence timer; called for each piece of the answer. */
  alive: () => void;
  done: () => void;
  failure: (error: unknown) => AiError;
}

/**
 * Send one request. A rate limit or a busy server is tried again a couple of
 * times, which is safe because nothing has been shown yet.
 */
async function send(
  endpoint: AiEndpoint,
  path: string,
  /** The request body, already written out; none for a GET. */
  body: string | undefined,
  options: AiRequestOptions,
): Promise<Sent> {
  const url = endpointUrl(endpoint.baseUrl, path);
  const doFetch: FetchLike = options.fetch || ((input, init) => fetch(input, init));
  const sleep = options.sleep || defaultSleep;
  const retries = options.retries ?? DEFAULT_RETRIES;
  const timeoutMs =
    options.timeoutMs ?? (isLoopbackUrl(endpoint.baseUrl) ? LOCAL_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  };
  const onAbort = () => controller.abort();
  const done = () => {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  };
  const failure = (error: unknown): AiError => {
    done();
    if (error instanceof AiError) return error;
    if (options.signal?.aborted) return new AiError('aborted', aiText('errors.cancelled'));
    if (timedOut) {
      return new AiError('timeout', aiText('errors.timeout', { host: hostOf(endpoint.baseUrl) }));
    }
    return networkError(endpoint);
  };

  if (options.signal?.aborted) throw new AiError('aborted', aiText('errors.cancelled'));
  options.signal?.addEventListener('abort', onAbort, { once: true });

  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    alive();
    try {
      response = await doFetch(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...authHeaders(endpoint),
        },
        body,
        signal: controller.signal,
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      });
    } catch (error) {
      throw failure(error);
    }
    if (response.ok) return { response, signal: controller.signal, alive, done, failure };

    const wait = retryWait(response, attempt);
    if (RETRY_STATUSES.has(response.status) && attempt < retries && wait <= MAX_RETRY_WAIT_MS) {
      clearTimeout(timer);
      try {
        await response.body?.cancel();
        await sleep(wait, options.signal);
      } catch (error) {
        throw failure(error);
      }
      continue;
    }
    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    done();
    throw errorFromResponse(response.status, text, endpoint);
  }
}

// ── What the model can take ──────────────────────────────────────────────

export interface AiModelLimits {
  /** The context window the model runs with, in tokens; null when not known. */
  window: number | null;
  /** Whether the model can call tools; null when the server does not say. */
  tools: boolean | null;
}

const LIMITS_KEPT_MS = 5 * 60_000;
const limitsCache = new Map<string, { at: number; limits: AiModelLimits; loaded: boolean }>();

/** Forget what was learned about the models; for tests. */
export const forgetModelLimits = (): void => limitsCache.clear();

/** The address of an Ollama server's own API, when the endpoint is one. */
function ollamaRoot(endpoint: AiEndpoint): string {
  if (endpoint.api !== 'openai') return '';
  try {
    const url = new URL(endpoint.baseUrl.trim());
    if (endpoint.provider !== 'ollama' && url.port !== '11434') return '';
    return `${url.origin}${url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')}`;
  } catch {
    return '';
  }
}

/**
 * What the endpoint's model can take. An Ollama server is asked (its
 * /api/show and /api/ps, at the same address the requests go to): whether
 * the model calls tools, and the context window it is running with, which
 * is usually far smaller than the one it was trained for. Any other server
 * on this computer is taken to have the usual small window; a hosted
 * provider is left to its own limits. Never throws.
 */
export async function modelLimits(
  endpoint: AiEndpoint,
  options: Pick<AiRequestOptions, 'fetch' | 'signal'> = {},
): Promise<AiModelLimits> {
  const root = ollamaRoot(endpoint);
  if (!root) {
    return { window: isLoopbackUrl(endpoint.baseUrl) ? DEFAULT_LOCAL_WINDOW : null, tools: null };
  }
  const key = `${root}\n${endpoint.model}`;
  const known = limitsCache.get(key);
  if (known && known.loaded && Date.now() - known.at < LIMITS_KEPT_MS) return known.limits;
  const ask = async (path: string, body?: string): Promise<Json> => {
    try {
      const sent = await send({ ...endpoint, baseUrl: root }, path, body, {
        fetch: options.fetch,
        signal: options.signal,
        retries: 0,
        timeoutMs: 5000,
      });
      try {
        return JSON.parse(await sent.response.text());
      } finally {
        sent.done();
      }
    } catch {
      return null;
    }
  };
  let limits = known && Date.now() - known.at < LIMITS_KEPT_MS ? known.limits : null;
  if (!limits) {
    const shown = await ask('/api/show', JSON.stringify({ model: endpoint.model }));
    const capabilities = Array.isArray(shown?.capabilities) ? shown.capabilities : null;
    const set = Number(/(?:^|\n)\s*num_ctx\s+(\d+)/.exec(String(shown?.parameters || ''))?.[1]);
    const trained = Number(
      Object.entries(shown?.model_info || {}).find(([name]) =>
        name.endsWith('.context_length'),
      )?.[1],
    );
    limits = {
      window: Math.min(set || DEFAULT_LOCAL_WINDOW, trained || Infinity),
      tools: capabilities ? capabilities.includes('tools') : null,
    };
  }
  // Once the model is loaded the server says what it really runs with.
  const running = await ask('/api/ps');
  const mine = (Array.isArray(running?.models) ? running.models : []).find(
    (entry: Json) => entry?.name === endpoint.model || entry?.model === endpoint.model,
  );
  const loaded = Number(mine?.context_length) > 0;
  if (loaded) limits = { ...limits, window: Number(mine.context_length) };
  limitsCache.set(key, { at: known && !loaded ? known.at : Date.now(), limits, loaded });
  return limits;
}

/**
 * How many characters a request to this endpoint may hold, or null when the
 * provider is left to its own limit.
 */
export async function requestChars(
  endpoint: AiEndpoint,
  options: Pick<AiRequestOptions, 'fetch' | 'signal'> = {},
): Promise<number | null> {
  const { window } = await modelLimits(endpoint, options);
  return window ? requestBudget(window, endpoint.maxTokens) : null;
}

// ── The request, as the AI SDK's fetch ───────────────────────────────────

const eventStream = (events: unknown[]): Response =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });

/**
 * A whole answer, from a server that ignores `stream`, as the events it
 * would have streamed, so there is one way of reading an answer.
 */
function wholeAnswerAsStream(doc: Json, anthropic: boolean): Response {
  if (doc?.error || doc?.type === 'error') throw doc.error || doc;
  if (!anthropic) {
    const choice = doc?.choices?.[0] || {};
    const message = choice.message || {};
    return eventStream([
      {
        choices: [
          {
            index: 0,
            delta: {
              ...message,
              tool_calls: message.tool_calls?.map((call: Json, index: number) => ({
                index,
                ...call,
              })),
            },
            finish_reason: choice.finish_reason || 'stop',
          },
        ],
      },
    ]);
  }
  const events: unknown[] = [
    {
      type: 'message_start',
      message: { ...doc, content: [], stop_reason: null, usage: doc?.usage || {} },
    },
  ];
  for (const [index, block] of (Array.isArray(doc?.content) ? doc.content : []).entries()) {
    const tool = block?.type === 'tool_use';
    const text = block?.type === 'text';
    events.push({
      type: 'content_block_start',
      index,
      content_block: { ...block, ...(tool ? { input: {} } : {}), ...(text ? { text: '' } : {}) },
    });
    if (text) {
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: block.text || '' },
      });
    }
    if (tool) {
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input || {}) },
      });
    }
    events.push({ type: 'content_block_stop', index });
  }
  events.push(
    {
      type: 'message_delta',
      delta: { stop_reason: doc?.stop_reason || 'end_turn' },
      usage: { output_tokens: doc?.usage?.output_tokens || 0 },
    },
    { type: 'message_stop' },
  );
  return eventStream(events);
}

/**
 * The provider's answer as the SDK reads it: the same stream, with the
 * silence timer restarted by each piece and the connection closed as soon
 * as the request is cancelled.
 */
async function answerStream(sent: Sent, anthropic: boolean): Promise<Response> {
  const { response, signal, alive } = sent;
  if (/json/i.test(response.headers.get('content-type') || '') || !response.body) {
    return wholeAnswerAsStream(JSON.parse(await response.text()), anthropic);
  }
  const reader = response.body.getReader();
  // Not every fetch fails a read in progress when its signal aborts.
  const stop = () => reader.cancel().catch(() => {});
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener(
        'abort',
        () => {
          void stop();
          try {
            controller.error(new DOMException('Aborted', 'AbortError'));
          } catch {
            // already closed
          }
        },
        { once: true },
      );
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      if (done) controller.close();
      else {
        alive();
        controller.enqueue(value);
      }
    },
    cancel: stop,
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const parseArguments = (input: unknown): Record<string, unknown> => {
  let parsed = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input || '{}');
    } catch {
      return {};
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
};

/** A tool call a model wrote out as JSON, if that is what the text is. */
const writtenCall = (
  json: string,
): { name: string; arguments?: unknown; parameters?: unknown } | null => {
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed.name === 'string' && parsed.name ? parsed : null;
  } catch {
    return null;
  }
};

/** The conversation in the SDK's own shape. */
function sdkMessages(messages: AiMessage[]): ModelMessage[] {
  return messages.map((message): ModelMessage => {
    if (message.role === 'tool') {
      return {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: message.toolCallId,
            toolName: message.name,
            output: { type: 'text', value: message.content },
          },
        ],
      };
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      return {
        role: 'assistant',
        content: message.raw?.length
          ? (message.raw as Extract<ModelMessage, { role: 'assistant' }>['content'])
          : [
              ...(message.content ? [{ type: 'text' as const, text: message.content }] : []),
              ...message.toolCalls.map((call) => ({
                type: 'tool-call' as const,
                toolCallId: call.id,
                toolName: call.name,
                input: call.arguments,
              })),
            ],
      };
    }
    return { role: message.role, content: message.content };
  });
}

/**
 * Ask the model. Text is handed to `onText` as it arrives, and the whole
 * answer (with any tool calls the model made) is returned at the end.
 * Aborting `signal` stops the request and rejects with code `aborted`.
 *
 * The request is built and the answer read by the Vercel AI SDK; the
 * network call itself stays `send` above, so the address, the headers, the
 * retries and the errors are this app's own. The SDK is given no key and
 * reports nothing to anyone (its telemetry is off).
 */
export async function chat(
  endpoint: AiEndpoint,
  messages: AiMessage[],
  options: AiRequestOptions = {},
): Promise<AiResult> {
  if (!endpoint.model) {
    throw new AiError('not_configured', aiText('errors.chooseModel'));
  }
  const anthropic = endpoint.api === 'anthropic';
  const path = anthropic ? '/messages' : '/chat/completions';
  endpointUrl(endpoint.baseUrl, path);
  if (options.signal?.aborted) throw new AiError('aborted', aiText('errors.cancelled'));

  // Cut here to what the model can read, so the server does not cut it blindly.
  const budget = await requestChars(endpoint, options);
  if (options.signal?.aborted) throw new AiError('aborted', aiText('errors.cancelled'));
  if (budget) {
    const fitted = fitRequest(
      messages,
      budget,
      options.tools?.length ? JSON.stringify(options.tools).length : 0,
    );
    if (options.whole && fitted !== messages) {
      throw new AiError('context_length', aiText('errors.tooLong'));
    }
    messages = fitted;
  }

  const sdk = await import('./sdk');
  let sent: Sent | undefined;
  // What went wrong before or while the answer was read, as an AiError.
  let failed: AiError | undefined;
  const fetchAnswer = async (_input: unknown, init?: { body?: unknown }): Promise<Response> => {
    try {
      sent = await send(endpoint, path, String(init?.body ?? ''), options);
      return await answerStream(sent, anthropic);
    } catch (error) {
      if (error instanceof AiError) failed = error;
      else if (error instanceof SyntaxError) {
        failed = new AiError(
          'bad_response',
          aiText('errors.unreadableAnswer', { host: hostOf(endpoint.baseUrl) }),
        );
      } else if (sent && !options.signal?.aborted && !sent.signal.aborted) {
        // An error the provider reports in an answer it began with 200.
        const status = Number((error as { status?: number })?.status) || 500;
        failed = errorFromResponse(status, JSON.stringify({ error }), endpoint);
      } else failed = sent ? sent.failure(error) : networkError(endpoint);
      sent?.done();
      throw failed;
    }
  };
  const base = endpoint.baseUrl.trim().replace(/\/+$/, '');
  const provider = anthropic
    ? (await import('@ai-sdk/anthropic')).createAnthropic({
        baseURL: base,
        // (never sent: `send` writes the headers, with the real key)
        apiKey: 'unused',
        fetch: fetchAnswer as typeof fetch,
      })(endpoint.model)
    : sdk.createOpenAICompatible({
        name: 'endpoint',
        baseURL: base,
        fetch: fetchAnswer as typeof fetch,
      })(endpoint.model);

  // The SDK prints its warnings to the console by default.
  (globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
  const system = messages.filter((message) => message.role === 'system');
  const result = sdk.streamText({
    // A model that thinks inside <think> tags: that part is not the answer.
    model: sdk.wrapLanguageModel({
      model: provider,
      middleware: sdk.extractReasoningMiddleware({ tagName: 'think' }),
    }),
    ...(anthropic
      ? {
          instructions: system.map((message) => message.content).join('\n\n') || undefined,
          messages: sdkMessages(messages.filter((message) => message.role !== 'system')),
        }
      : { allowSystemInMessages: true, messages: sdkMessages(messages) }),
    ...(options.tools?.length
      ? {
          tools: Object.fromEntries(
            options.tools.map((item) => [
              item.name,
              sdk.tool({
                description: item.description,
                inputSchema: sdk.jsonSchema(item.parameters),
              }),
            ]),
          ),
          ...(options.toolChoice ? { toolChoice: options.toolChoice } : {}),
        }
      : {}),
    // Only when the user set one: the newest models refuse a temperature.
    ...(typeof endpoint.temperature === 'number'
      ? { temperature: anthropic ? Math.min(endpoint.temperature, 1) : endpoint.temperature }
      : {}),
    ...(endpoint.maxTokens || anthropic
      ? { maxOutputTokens: endpoint.maxTokens || ANTHROPIC_DEFAULT_MAX_TOKENS }
      : {}),
    // `send` tries again itself, and nothing is reported to anyone.
    maxRetries: 0,
    telemetry: { isEnabled: false },
    abortSignal: options.signal,
    onError: () => {},
  });

  let text = '';
  let cutOff = false;
  const toolCalls: AiToolCall[] = [];
  const addCall = (call: { toolCallId?: string; toolName: string; input: unknown }) =>
    toolCalls.push({
      id: call.toolCallId || `call_${toolCalls.length}`,
      name: call.toolName,
      arguments: parseArguments(call.input),
    });
  let problem: unknown;
  try {
    for await (const part of result.fullStream) {
      if (part.type === 'text-delta' && part.text) {
        text += part.text;
        options.onText?.(part.text);
      } else if (part.type === 'reasoning-delta' && part.text) {
        options.onReasoning?.(part.text);
      } else if (part.type === 'tool-call') {
        addCall(part);
      } else if (part.type === 'finish-step' && part.finishReason === 'length') {
        cutOff = true;
      } else if (part.type === 'error') {
        const refused = part.error as { name?: string; content?: Json[] };
        if (/ToolChoiceViolation/.test(String(refused?.name))) {
          // The model asked for a tool although told to answer without one.
          // Its calls are returned as they are: the caller decides.
          for (const item of refused.content || []) if (item?.type === 'tool-call') addCall(item);
        } else problem ??= part.error;
      }
    }
  } catch (error) {
    problem ??= error;
  }
  sent?.done();

  if (options.signal?.aborted) throw new AiError('aborted', aiText('errors.cancelled'));
  if (failed) throw failed;
  if (problem !== undefined) {
    const wrote = Boolean(text.trim() || toolCalls.length);
    const name = String((problem as { name?: string }).name || '');
    const status = Number((problem as { statusCode?: number }).statusCode);
    if (/StreamProvider|APICall/.test(name) || status) {
      // An error the provider reports inside a stream it began with 200.
      const said = (problem as { data?: Json; message?: string }).data || {
        message: (problem as Error).message,
      };
      throw errorFromResponse(
        status || 500,
        JSON.stringify({ error: said?.error || said }),
        endpoint,
      );
    }
    // The connection failed, or the provider went silent, part way.
    if (problem instanceof TypeError || problem instanceof DOMException || sent?.signal.aborted) {
      throw sent?.failure(problem) || networkError(endpoint);
    }
    // Anything else is a line the SDK could not read, or a stream that just
    // ends: not held against an answer that did arrive.
    if (!wrote && !cutOff) {
      throw new AiError(
        'bad_response',
        aiText('errors.unreadableAnswer', { host: hostOf(endpoint.baseUrl) }),
      );
    }
  }
  if (options.tools?.length && !toolCalls.length) {
    // A server that does not read tool calls hands the model's own notation
    // for one through as text. Read it, so the lookup happens instead of
    // the notation being shown as the answer.
    const written = /^\s*<tool_call>\s*([\s\S]*?)\s*<\/tool_call>\s*$/.exec(text);
    const call = written && (writtenCall(written[1]) || writtenCall(written[1].slice(1, -1)));
    if (call) {
      addCall({ toolName: call.name, input: call.arguments ?? call.parameters ?? {} });
      text = '';
    }
  }
  if (cutOff && !text.trim() && !toolCalls.length) {
    // A model that thinks first can spend the whole limit before it writes.
    throw new AiError('empty', aiText('errors.limitBeforeText'));
  }
  if (looksLikeGibberish(text)) {
    // Not an answer: shown as one, it reads as the app being broken.
    throw new AiError(
      'gibberish',
      i18n.t(`ui.aifix.${isLoopbackUrl(endpoint.baseUrl) ? 'gibberishLocal' : 'gibberish'}`, {
        model: endpoint.model,
      }),
    );
  }
  let raw: unknown[] | undefined;
  if (anthropic && toolCalls.length) {
    // The turn as the SDK holds it, thinking and its signature included.
    try {
      const turn = (await result.response).messages.find((message) => message.role === 'assistant');
      if (Array.isArray(turn?.content)) raw = turn.content;
    } catch {
      raw = undefined;
    }
  }
  return { text, toolCalls, ...(raw?.length ? { raw } : {}), ...(cutOff ? { cutOff } : {}) };
}

/** The names of the models the endpoint offers, sorted. */
export async function listModels(
  endpoint: AiEndpoint,
  options: AiRequestOptions = {},
): Promise<string[]> {
  const sent = await send(endpoint, '/models', undefined, options);
  let parsed: Json;
  try {
    parsed = JSON.parse(await sent.response.text());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw sent.failure(error);
    sent.done();
    throw new AiError(
      'bad_response',
      aiText('errors.noModelList', { host: hostOf(endpoint.baseUrl) }),
    );
  }
  sent.done();
  const list = Array.isArray(parsed) ? parsed : parsed?.data || parsed?.models || [];
  const names = (Array.isArray(list) ? list : [])
    .map((entry) => String(entry?.id || entry?.name || (typeof entry === 'string' ? entry : '')))
    .filter(Boolean);
  return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}

/**
 * Check the address, the key and the model with the smallest possible
 * request. Resolves when the model answered; rejects with an AiError.
 */
export async function testConnection(
  endpoint: AiEndpoint,
  options: AiRequestOptions = {},
): Promise<void> {
  // With the user's own settings, so the check fails the way real use would.
  await chat(endpoint, [{ role: 'user', content: 'Reply with the single word: OK' }], {
    retries: 0,
    // A model on this computer may first have to be loaded from disk.
    timeoutMs: isLoopbackUrl(endpoint.baseUrl) ? 120_000 : 20_000,
    ...options,
  });
}
