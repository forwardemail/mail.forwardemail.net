/**
 * The AI Assistant's settings, one set per account.
 *
 * Everything is kept on this device, under keys of the account's own that
 * are removed when the account is signed out (ACCOUNT_LOCAL_KEY_PREFIXES in
 * storage.js). None of it is a synced setting, so none of it reaches the
 * Forward Email API or another device.
 *
 *   ai_config_{account}  provider, address, model and switches
 *   ai_key_{account}     the provider's API key
 *   ai_chat_{account}    the chat panel's conversation
 *
 * The key and the conversation are on crypto-store's list of sensitive
 * values: encrypted with the App Lock key while App Lock is on, sealed with
 * the device key where the OS keeps one. While App Lock is locked they
 * cannot be read, and the assistant is unavailable.
 *
 * The assistant is off until an account turns it on, and an account that
 * has it off runs none of this beyond one localStorage read.
 */
import { writable, type Readable } from 'svelte/store';
import { normalizeEmail } from '../address';
import { isVaultLocked } from '../crypto-store.js';
import { Local } from '../storage.js';
import { AiError, type AiEndpoint } from './client';
import { getAiProvider, DEFAULT_AI_PROVIDER, type AiApi, type AiAuth } from './providers';

export const AI_CONFIG_KEY_PREFIX = 'ai_config_';
export const AI_KEY_KEY_PREFIX = 'ai_key_';
export const AI_CHAT_KEY_PREFIX = 'ai_chat_';

export type AiFeature = 'compose' | 'autoDraft' | 'chat' | 'voice';

export interface AiConfig {
  enabled: boolean;
  provider: string;
  api: AiApi;
  auth: AiAuth;
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  systemPrompt: string;
  features: Record<AiFeature, boolean>;
}

export const AI_LIMITS = {
  temperature: { min: 0, max: 2, fallback: 0.7 },
  maxTokens: { min: 16, max: 32_000, fallback: 1024 },
  systemPrompt: 4000,
} as const;

const AUTH_STYLES: AiAuth[] = ['bearer', 'x-api-key', 'none'];

const clamp = (
  value: unknown,
  { min, max, fallback }: { min: number; max: number; fallback: number },
) => {
  const number = typeof value === 'string' && value.trim() === '' ? NaN : Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
};

/**
 * A complete, valid configuration from whatever was stored or typed.
 * A preset decides its own protocol and auth; only "Fully custom" may set them.
 */
export function normalizeAiConfig(raw: unknown): AiConfig {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<AiConfig>;
  const provider = getAiProvider(input.provider);
  const custom = provider.id === 'custom';
  const features = (input.features || {}) as Partial<Record<AiFeature, boolean>>;
  return {
    enabled: input.enabled === true,
    provider: provider.id,
    api: custom && input.api === 'anthropic' ? 'anthropic' : provider.api,
    auth:
      custom && AUTH_STYLES.includes(input.auth as AiAuth) ? (input.auth as AiAuth) : provider.auth,
    baseUrl: String(input.baseUrl ?? provider.baseUrl).trim(),
    model: String(input.model ?? provider.model).trim(),
    temperature: clamp(input.temperature, AI_LIMITS.temperature),
    maxTokens: Math.round(clamp(input.maxTokens, AI_LIMITS.maxTokens)),
    systemPrompt: String(input.systemPrompt ?? '').slice(0, AI_LIMITS.systemPrompt),
    features: {
      compose: features.compose !== false,
      chat: features.chat !== false,
      // These two act without being asked each time, so they start off.
      autoDraft: features.autoDraft === true,
      voice: features.voice === true,
    },
  };
}

export const DEFAULT_AI_CONFIG: AiConfig = normalizeAiConfig({ provider: DEFAULT_AI_PROVIDER });

/** The configuration with a preset's address, protocol and starting model. */
export function withAiProvider(config: AiConfig, providerId: string): AiConfig {
  const provider = getAiProvider(providerId);
  return normalizeAiConfig({
    ...config,
    provider: provider.id,
    api: provider.api,
    auth: provider.auth,
    baseUrl: provider.baseUrl,
    model: provider.model,
  });
}

const keyFor = (prefix: string, account: string) => `${prefix}${normalizeEmail(account)}`;

const version = writable(0);
/** Changes whenever any account's assistant settings are saved. */
export const aiConfigVersion: Readable<number> = { subscribe: version.subscribe };

// Locking and unlocking the app changes what is available.
if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('fe:lock-state-changed', () => version.update((n) => n + 1));
}

export function loadAiConfig(account: string | null | undefined): AiConfig {
  if (!normalizeEmail(account || '')) return DEFAULT_AI_CONFIG;
  try {
    const stored = Local.get(keyFor(AI_CONFIG_KEY_PREFIX, account!));
    return stored ? normalizeAiConfig(JSON.parse(stored)) : DEFAULT_AI_CONFIG;
  } catch {
    return DEFAULT_AI_CONFIG;
  }
}

export function saveAiConfig(account: string, config: unknown): AiConfig {
  const next = normalizeAiConfig(config);
  if (!normalizeEmail(account)) return next;
  Local.set(keyFor(AI_CONFIG_KEY_PREFIX, account), JSON.stringify(next));
  version.update((n) => n + 1);
  return next;
}

/** The account's API key, or '' when there is none or App Lock is locked. */
export function getAiKey(account: string | null | undefined): string {
  if (!normalizeEmail(account || '') || isVaultLocked()) return '';
  return Local.get(keyFor(AI_KEY_KEY_PREFIX, account!)) || '';
}

/** Save the key, or remove it when empty. False when it could not be kept safely. */
export function setAiKey(account: string, key: string): boolean {
  if (!normalizeEmail(account)) return false;
  // A write while locked could not be encrypted.
  if (isVaultLocked()) return false;
  const value = String(key || '').trim();
  const stored = value
    ? Local.set(keyFor(AI_KEY_KEY_PREFIX, account), value)
    : Local.remove(keyFor(AI_KEY_KEY_PREFIX, account));
  version.update((n) => n + 1);
  return stored;
}

/**
 * Copy one account's assistant settings to another. The key stays behind
 * unless `includeKey` is set, which the caller asks the user about first.
 */
export function copyAiSettings(
  from: string,
  to: string,
  { includeKey = false }: { includeKey?: boolean } = {},
): AiConfig {
  const source = normalizeEmail(from);
  const target = normalizeEmail(to);
  if (!source || !target || source === target) return loadAiConfig(to);
  if (includeKey) {
    const key = getAiKey(from);
    if (key) setAiKey(to, key);
  }
  return saveAiConfig(to, loadAiConfig(from));
}

/** Whether a feature of the assistant is on for this account, right now. */
export function aiFeatureOn(account: string | null | undefined, feature?: AiFeature): boolean {
  if (!account || isVaultLocked()) return false;
  const config = loadAiConfig(account);
  return config.enabled && (!feature || config.features[feature]);
}

/** Where and how to reach the account's model. Throws an AiError when it cannot be used. */
export function aiEndpoint(account: string, config: AiConfig = loadAiConfig(account)): AiEndpoint {
  if (isVaultLocked()) throw new AiError('locked', 'Unlock the app to use the AI Assistant.');
  if (!config.enabled) {
    throw new AiError('not_configured', 'Turn on the AI Assistant in Settings > AI Assistant.');
  }
  return {
    api: config.api,
    auth: config.auth,
    baseUrl: config.baseUrl,
    apiKey: config.auth === 'none' ? '' : getAiKey(account),
    model: config.model,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
  };
}

// ── The chat panel's conversation ────────────────────────────────────────

export interface AiChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** Enough to pick a conversation back up, and small enough for localStorage. */
const CHAT_TURNS_KEPT = 40;
const CHAT_CHARS_KEPT = 60_000;

const cleanTurns = (list: unknown): AiChatTurn[] => {
  const turns = (Array.isArray(list) ? list : [])
    .filter(
      (turn) =>
        (turn?.role === 'user' || turn?.role === 'assistant') &&
        typeof turn.content === 'string' &&
        turn.content,
    )
    .map((turn) => ({ role: turn.role, content: turn.content }) as AiChatTurn)
    .slice(-CHAT_TURNS_KEPT);
  let size = turns.reduce((total, turn) => total + turn.content.length, 0);
  while (turns.length > 1 && size > CHAT_CHARS_KEPT) size -= turns.shift()!.content.length;
  return turns;
};

export function loadAiChat(account: string | null | undefined): AiChatTurn[] {
  if (!normalizeEmail(account || '') || isVaultLocked()) return [];
  try {
    return cleanTurns(JSON.parse(Local.get(keyFor(AI_CHAT_KEY_PREFIX, account!)) || '[]'));
  } catch {
    return [];
  }
}

/**
 * Keep what was asked and answered. What the tools read from the mailbox is
 * not kept: it is in the mailbox already.
 */
export function saveAiChat(account: string, turns: AiChatTurn[]): void {
  if (!normalizeEmail(account) || isVaultLocked()) return;
  const kept = cleanTurns(turns);
  if (kept.length) Local.set(keyFor(AI_CHAT_KEY_PREFIX, account), JSON.stringify(kept));
  else Local.remove(keyFor(AI_CHAT_KEY_PREFIX, account));
}
