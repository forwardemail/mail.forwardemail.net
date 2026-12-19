/**
 * The providers the AI Assistant can be pointed at.
 *
 * Almost every provider speaks the OpenAI chat completions protocol, so one
 * client covers them and a preset is no more than a base URL, how the key is
 * sent and a model to start from. Anthropic's Messages API is the one
 * different protocol (see client.ts).
 *
 * A model name here is only what the field starts with. Providers rename
 * and retire models, so "Fetch models" in Settings is the list to trust.
 */

import { i18n } from '../i18n';

/** Which wire protocol the endpoint speaks. */
export type AiApi = 'openai' | 'anthropic';
/** How the API key is sent. */
export type AiAuth = 'bearer' | 'x-api-key' | 'none';

export interface AiProvider {
  id: string;
  label: string;
  api: AiApi;
  auth: AiAuth;
  baseUrl: string;
  model: string;
  /** Runs on this computer, so no message content leaves it. */
  local?: boolean;
  /** The base URL (and for `custom`, the protocol and auth) are the user's to set. */
  editable?: boolean;
  note: string;
}

export const AI_PROVIDERS: AiProvider[] = [
  {
    id: 'ollama',
    label: 'Ollama (local)',
    api: 'openai',
    auth: 'none',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3.2',
    local: true,
    note: 'Runs on this computer. Nothing leaves it. Start Ollama with this app\u2019s address in OLLAMA_ORIGINS so it accepts requests from here.',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (local)',
    api: 'openai',
    auth: 'none',
    baseUrl: 'http://localhost:1234/v1',
    model: '',
    local: true,
    note: 'Runs on this computer. Nothing leaves it. Start the local server in LM Studio and turn on "Enable CORS".',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    api: 'openai',
    auth: 'bearer',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    note: 'Needs an API key from platform.openai.com.',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    api: 'anthropic',
    auth: 'x-api-key',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-opus-5-5',
    note: 'Needs an API key from console.anthropic.com. Uses the Messages API.',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    api: 'openai',
    auth: 'bearer',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.0-flash',
    note: 'Needs an API key from aistudio.google.com. Uses Gemini\u2019s OpenAI-compatible endpoint.',
  },
  {
    id: 'groq',
    label: 'Groq',
    api: 'openai',
    auth: 'bearer',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    note: 'Needs an API key from console.groq.com.',
  },
  {
    id: 'together',
    label: 'Together AI',
    api: 'openai',
    auth: 'bearer',
    baseUrl: 'https://api.together.xyz/v1',
    model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    note: 'Needs an API key from api.together.ai.',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    api: 'openai',
    auth: 'bearer',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    note: 'Needs an API key from platform.deepseek.com.',
  },
  {
    id: 'xai',
    label: 'xAI Grok',
    api: 'openai',
    auth: 'bearer',
    baseUrl: 'https://api.x.ai/v1',
    model: '',
    note: 'Needs an API key from console.x.ai. Use "Fetch models" to pick a model.',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    api: 'openai',
    auth: 'bearer',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openrouter/auto',
    note: 'Needs an API key from openrouter.ai. One key for many models.',
  },
  {
    id: 'openai-compatible',
    label: 'Custom (OpenAI-compatible)',
    api: 'openai',
    auth: 'bearer',
    baseUrl: '',
    model: '',
    editable: true,
    note: 'Any server with an OpenAI-compatible /chat/completions endpoint. Enter the address up to and including /v1.',
  },
  {
    id: 'custom',
    label: 'Fully custom',
    api: 'openai',
    auth: 'bearer',
    baseUrl: '',
    model: '',
    editable: true,
    note: 'Choose the protocol and how the key is sent.',
  },
];

// Providers whose label is more than a brand name.
const TRANSLATED_LABELS = new Set(['ollama', 'lmstudio', 'openai-compatible', 'custom']);
const textKey = (id: string) => (id === 'openai-compatible' ? 'openaiCompatible' : id);

/**
 * A provider's label and note in the interface language. A component passes
 * `$t` so they are drawn again when the language changes.
 */
export function aiProviderText(
  provider: AiProvider,
  translate: (key: string, params?: Record<string, unknown>) => string = (key, params) =>
    i18n.t(key, params),
): { label: string; note: string } {
  const key = textKey(provider.id);
  return {
    label: TRANSLATED_LABELS.has(provider.id)
      ? translate(`ui.utils.aiProviders.labels.${key}`)
      : provider.label,
    note: translate(`ui.utils.aiProviders.notes.${key}`),
  };
}

export const DEFAULT_AI_PROVIDER = 'ollama';

export const getAiProvider = (id: string | null | undefined): AiProvider =>
  AI_PROVIDERS.find((provider) => provider.id === id) ||
  AI_PROVIDERS.find((provider) => provider.id === DEFAULT_AI_PROVIDER)!;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1']);

/** Whether a base URL points at this computer. */
export const isLoopbackUrl = (baseUrl: string): boolean => {
  try {
    return LOOPBACK_HOSTS.has(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
};
