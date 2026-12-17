/**
 * The AI Assistant's only network code: one client for the OpenAI chat
 * completions protocol, and a small adapter for Anthropic's Messages API.
 *
 * Requests go from this page straight to the address the user chose. They
 * carry no cookies and no referrer, and nothing is sent anywhere else.
 *
 * The API key is sent in a header, never in the address, and is removed
 * from any text a provider sends back before that text reaches an error
 * message. Nothing here logs.
 */
import { exponentialBackoff } from '../backoff.js';
import { isLoopbackUrl, type AiApi, type AiAuth } from './providers';

export interface AiEndpoint {
  api: AiApi;
  auth: AiAuth;
  baseUrl: string;
  apiKey?: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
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
       * The turn exactly as Anthropic sent it, thinking included. It goes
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
  /** Anthropic's own blocks of this answer, to send back with tool results. */
  raw?: unknown[];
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
  | 'bad_response';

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
  tools?: AiTool[];
  /** 'none' keeps the tools in the request but asks for an answer without them. */
  toolChoice?: 'none';
  /** How long the provider may stay silent before the request is given up. */
  timeoutMs?: number;
  /** Extra attempts after a rate limit or a busy server, before any output. */
  retries?: number;
  fetch?: FetchLike;
  /** Waits between attempts; replaced in tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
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
  if (!base) throw new AiError('not_configured', 'Enter the base URL of the AI provider.');
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new AiError(
      'bad_url',
      'The base URL is not a web address. It looks like https://api.example.com/v1.',
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new AiError(
      'bad_url',
      'The base URL must not contain a sign-in, a "?" or a "#". Put the key in the API key field.',
    );
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackUrl(base))) {
    throw new AiError(
      'bad_url',
      'Use an https:// address. Plain http:// only works for a model on this computer (localhost or 127.0.0.1).',
    );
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
    return new AiError(
      'auth',
      `${host} did not accept the API key. Check the key in Settings > AI Assistant.`,
      status,
    );
  }
  if (status === 429) {
    return new AiError(
      'rate_limit',
      `${host} is limiting requests or the account is out of credit. Wait a moment and try again.${said}`,
      status,
    );
  }
  if (/context|too many tokens|too long|maximum.*tokens/i.test(detail) && status < 500) {
    return new AiError(
      'context_length',
      'That is more text than the model accepts at once. Try a shorter selection.',
      status,
    );
  }
  const unknownModel =
    /model.*(not found|not exist|unknown|invalid)|(unknown|invalid|no such) model/i;
  if ((status === 404 && /model/i.test(detail)) || (status === 400 && unknownModel.test(detail))) {
    return new AiError(
      'model_not_found',
      `${host} has no model named "${endpoint.model}". Use "Fetch models" in Settings > AI Assistant to pick one.`,
      status,
    );
  }
  if (status === 404) {
    return new AiError(
      'not_found',
      `Nothing answered at that address on ${host}. Check the base URL; it usually ends in /v1.`,
      status,
    );
  }
  if (status === 408 || status === 504) {
    return new AiError('timeout', `${host} took too long to answer. Try again.`, status);
  }
  // 501 is a refusal, not a passing fault: llama.cpp's server answers it when
  // it was started for embeddings or reranking, or its model has no chat
  // template. Trying again changes nothing, so its own words are shown.
  if (status === 501) {
    return new AiError(
      'bad_request',
      `${host} does not offer chat completions with its current setup (501).${said}`,
      status,
    );
  }
  if (status >= 500) {
    return new AiError(
      'server',
      `${host} had a problem of its own (${status}). Try again shortly.${said}`,
      status,
    );
  }
  return new AiError('bad_request', `${host} refused the request (${status}).${said}`, status);
}

function networkError(endpoint: AiEndpoint): AiError {
  const host = hostOf(endpoint.baseUrl);
  if (isLoopbackUrl(endpoint.baseUrl)) {
    return new AiError(
      'network',
      `Could not reach ${host}. Check that the model server is running, and that it allows requests from this app (CORS): for Ollama set OLLAMA_ORIGINS, for LM Studio turn on "Enable CORS".`,
    );
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return new AiError('offline', `You are offline, so ${host} cannot be reached.`);
  }
  return new AiError(
    'network',
    `Could not reach ${host}. Check the connection and the base URL. Some providers do not accept requests sent from a browser (CORS).`,
  );
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new AiError('aborted', 'Cancelled.'));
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
  body: unknown,
  options: AiRequestOptions,
): Promise<Sent> {
  const url = endpointUrl(endpoint.baseUrl, path);
  const doFetch: FetchLike = options.fetch || ((input, init) => fetch(input, init));
  const sleep = options.sleep || defaultSleep;
  const retries = options.retries ?? DEFAULT_RETRIES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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
    if (options.signal?.aborted) return new AiError('aborted', 'Cancelled.');
    if (timedOut) {
      return new AiError(
        'timeout',
        `${hostOf(endpoint.baseUrl)} took too long to answer. Try again.`,
      );
    }
    return networkError(endpoint);
  };

  if (options.signal?.aborted) throw new AiError('aborted', 'Cancelled.');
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
        body: body === undefined ? undefined : JSON.stringify(body),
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

// ── Request bodies ───────────────────────────────────────────────────────

function openAiBody(
  endpoint: AiEndpoint,
  messages: AiMessage[],
  tools?: AiTool[],
  toolChoice?: 'none',
) {
  return {
    model: endpoint.model,
    stream: true,
    ...(typeof endpoint.temperature === 'number' ? { temperature: endpoint.temperature } : {}),
    ...(endpoint.maxTokens ? { max_tokens: endpoint.maxTokens } : {}),
    messages: messages.map((message) => {
      if (message.role === 'tool') {
        return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
      }
      if (message.role === 'assistant' && message.toolCalls?.length) {
        return {
          role: 'assistant',
          content: message.content || null,
          tool_calls: message.toolCalls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          })),
        };
      }
      return { role: message.role, content: message.content };
    }),
    ...(tools?.length
      ? {
          tools: tools.map((tool) => ({
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          })),
          ...(toolChoice ? { tool_choice: toolChoice } : {}),
        }
      : {}),
  };
}

function anthropicBody(
  endpoint: AiEndpoint,
  messages: AiMessage[],
  tools?: AiTool[],
  toolChoice?: 'none',
) {
  const system = messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n');
  const turns: { role: 'user' | 'assistant'; content: unknown }[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: message.toolCallId,
        content: message.content,
      };
      // Every result of one turn goes back in a single user message.
      const last = turns[turns.length - 1];
      const lastBlocks = last?.role === 'user' && Array.isArray(last.content) ? last.content : null;
      if (lastBlocks?.[0]?.type === 'tool_result') lastBlocks.push(block);
      else turns.push({ role: 'user', content: [block] });
      continue;
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      turns.push({
        role: 'assistant',
        content: message.raw?.length
          ? message.raw
          : [
              ...(message.content ? [{ type: 'text', text: message.content }] : []),
              ...message.toolCalls.map((call) => ({
                type: 'tool_use',
                id: call.id,
                name: call.name,
                input: call.arguments,
              })),
            ],
      });
      continue;
    }
    turns.push({ role: message.role, content: message.content });
  }
  return {
    model: endpoint.model,
    stream: true,
    max_tokens: endpoint.maxTokens || ANTHROPIC_DEFAULT_MAX_TOKENS,
    // Only when the user set one: the newest models refuse a temperature.
    ...(typeof endpoint.temperature === 'number'
      ? { temperature: Math.min(endpoint.temperature, 1) }
      : {}),
    ...(system ? { system } : {}),
    messages: turns,
    ...(tools?.length
      ? {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.parameters,
          })),
          ...(toolChoice ? { tool_choice: { type: toolChoice } } : {}),
        }
      : {}),
  };
}

// ── Reading the answer ───────────────────────────────────────────────────

const parseArguments = (raw: string): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

/** Collects an answer from the pieces either protocol streams. */
class Answer {
  text = '';

  /** The model stopped because it reached the limit on its answer. */
  cutOff = false;

  private calls = new Map<number, { id: string; name: string; json: string }>();

  /** Anthropic's content blocks by position, as they were sent. */
  private blocks = new Map<number, Json>();

  constructor(private onText?: (delta: string) => void) {}

  addText(delta: unknown) {
    if (typeof delta !== 'string' || !delta) return;
    this.text += delta;
    this.onText?.(delta);
  }

  addCall(index: number, part: { id?: string; name?: string; json?: string }) {
    const call = this.calls.get(index) || { id: '', name: '', json: '' };
    if (part.id) call.id = part.id;
    if (part.name) call.name = part.name;
    if (part.json) call.json += part.json;
    this.calls.set(index, call);
  }

  /** One event of an OpenAI stream, or a whole OpenAI response. */
  openAi(event: Json) {
    if (event?.error) throw event.error;
    const choice = event?.choices?.[0];
    if (choice?.finish_reason === 'length') this.cutOff = true;
    const part = choice?.delta || choice?.message;
    if (!part) return;
    this.addText(part.content);
    for (const [position, call] of (part.tool_calls || []).entries()) {
      this.addCall(call.index ?? position, {
        id: call.id,
        name: call.function?.name,
        json: call.function?.arguments,
      });
    }
  }

  /** One event of an Anthropic stream, or a whole Anthropic response. */
  anthropic(event: Json) {
    if (event?.type === 'error' || event?.error) throw event.error || event;
    const stop = event?.delta?.stop_reason || event?.stop_reason;
    if (stop === 'max_tokens') this.cutOff = true;
    if (event?.type === 'content_block_start' && event.content_block) {
      const block = { ...event.content_block };
      this.blocks.set(event.index, block);
      if (block.type === 'tool_use') this.addCall(event.index, { id: block.id, name: block.name });
    } else if (event?.type === 'content_block_delta') {
      const block = this.blocks.get(event.index);
      const { delta } = event;
      if (delta?.type === 'text_delta') {
        this.addText(delta.text);
        if (block) block.text = `${block.text || ''}${delta.text || ''}`;
      }
      if (delta?.type === 'thinking_delta' && block) {
        block.thinking = `${block.thinking || ''}${delta.thinking || ''}`;
      }
      if (delta?.type === 'signature_delta' && block) block.signature = delta.signature;
      if (delta?.type === 'input_json_delta') {
        this.addCall(event.index, { json: delta.partial_json });
      }
    } else if (event?.type === 'message' && Array.isArray(event.content)) {
      for (const [index, block] of event.content.entries()) {
        this.blocks.set(index, block);
        if (block?.type === 'text') this.addText(block.text);
        if (block?.type === 'tool_use') {
          this.addCall(index, {
            id: block.id,
            name: block.name,
            json: JSON.stringify(block.input || {}),
          });
        }
      }
    }
  }

  result(): AiResult {
    const toolCalls = [...this.calls.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, call]) => call.name)
      .map(([index, call]) => ({
        id: call.id || `call_${index}`,
        name: call.name,
        arguments: parseArguments(call.json),
      }));
    const raw = [...this.blocks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, block]) =>
        block?.type === 'tool_use' && this.calls.has(index)
          ? { ...block, input: parseArguments(this.calls.get(index)!.json) }
          : block,
      );
    return { text: this.text, toolCalls, ...(raw.length ? { raw } : {}) };
  }
}

/** Read a server-sent event stream, calling back with each event's JSON. */
async function readEvents(
  { response, signal, alive }: Sent,
  onEvent: (event: unknown) => void,
): Promise<void> {
  const reader = response.body!.getReader();
  // Not every fetch fails a read in progress when its signal aborts.
  const stop = () => reader.cancel().catch(() => {});
  signal.addEventListener('abort', stop, { once: true });
  const decoder = new TextDecoder();
  let buffer = '';
  const take = (line: string) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return; // a keep-alive or a line this client does not know
    }
    onEvent(event);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      alive();
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) take(line);
    }
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    take(buffer);
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}

/**
 * Ask the model. Text is handed to `onText` as it arrives, and the whole
 * answer (with any tool calls the model made) is returned at the end.
 * Aborting `signal` stops the request and rejects with code `aborted`.
 */
export async function chat(
  endpoint: AiEndpoint,
  messages: AiMessage[],
  options: AiRequestOptions = {},
): Promise<AiResult> {
  if (!endpoint.model) {
    throw new AiError('not_configured', 'Choose a model in Settings > AI Assistant.');
  }
  const anthropic = endpoint.api === 'anthropic';
  const sent = await send(
    endpoint,
    anthropic ? '/messages' : '/chat/completions',
    anthropic
      ? anthropicBody(endpoint, messages, options.tools, options.toolChoice)
      : openAiBody(endpoint, messages, options.tools, options.toolChoice),
    options,
  );
  const answer = new Answer(options.onText);
  const take = (event: unknown) => {
    try {
      if (anthropic) answer.anthropic(event);
      else answer.openAi(event);
    } catch (error) {
      // An error the provider reports inside a stream it began with 200.
      const status = Number((error as { status?: number })?.status) || 500;
      throw errorFromResponse(status, JSON.stringify({ error }), endpoint);
    }
  };
  try {
    // A server that ignores `stream` answers with one JSON document.
    if (/json/i.test(sent.response.headers.get('content-type') || '') || !sent.response.body) {
      take(JSON.parse(await sent.response.text()));
    } else {
      await readEvents(sent, take);
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      sent.done();
      throw new AiError(
        'bad_response',
        `${hostOf(endpoint.baseUrl)} sent an answer this app could not read. Check the base URL and the protocol.`,
      );
    }
    throw sent.failure(error);
  }
  sent.done();
  const result = answer.result();
  if (answer.cutOff && !result.text.trim() && !result.toolCalls.length) {
    // A model that thinks first can spend the whole limit before it writes.
    throw new AiError(
      'empty',
      'The model reached the limit on its answer before writing anything. Raise "Longest answer" in Settings > AI Assistant, or leave it empty.',
    );
  }
  return result;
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
      `${hostOf(endpoint.baseUrl)} did not send a list of models. Check the base URL.`,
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
    timeoutMs: 20_000,
    ...options,
  });
}
