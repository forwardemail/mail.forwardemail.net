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
import { validateLabelKeyword } from '../label-validation.ts';
import { Local } from '../storage.js';
import { AiError, aiText, type AiEndpoint } from './client';
import type { ChatProposal, ChatSource } from './tools';
import {
  getAiProvider,
  isLoopbackUrl,
  DEFAULT_AI_PROVIDER,
  type AiApi,
  type AiAuth,
} from './providers';

export const AI_CONFIG_KEY_PREFIX = 'ai_config_';
export const AI_KEY_KEY_PREFIX = 'ai_key_';
export const AI_CHAT_KEY_PREFIX = 'ai_chat_';

export type AiFeature = 'compose' | 'autoDraft' | 'chat' | 'summary' | 'voice';

export interface AiConfig {
  enabled: boolean;
  provider: string;
  api: AiApi;
  auth: AiAuth;
  baseUrl: string;
  model: string;
  /** Null leaves it to the provider. */
  temperature: number | null;
  /** Null sets no limit, apart from the one Anthropic requires. */
  maxTokens: number | null;
  systemPrompt: string;
  /** Put on a message whose reply draft waits to be read (review-label.ts). */
  reviewLabel: string;
  features: Record<AiFeature, boolean>;
  /**
   * The origin the saved key was entered for. The key is sent nowhere else:
   * choosing another provider or another address leaves it unused.
   */
  keyOrigin: string;
}

export const AI_LIMITS = {
  temperature: { min: 0, max: 2 },
  maxTokens: { min: 16, max: 64_000 },
  systemPrompt: 4000,
} as const;

export const DEFAULT_REVIEW_LABEL = 'human-review';

const AUTH_STYLES: AiAuth[] = ['bearer', 'x-api-key', 'none'];

/** The number within its range, or null when none was given. */
const clamp = (value: unknown, { min, max }: { min: number; max: number }): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : null;
};

// The first release always stored these two as its defaults and sent them.
// A model that thinks before it answers spent the 1024 tokens thinking and
// wrote nothing, so that pair is read as "not set".
/** Scheme, host and port of a base URL, or '' when it is not an address. */
export const aiOrigin = (baseUrl: string): string => {
  try {
    const { origin } = new URL(String(baseUrl || '').trim());
    return origin === 'null' ? '' : origin.toLowerCase();
  } catch {
    return '';
  }
};

const roundOrNull = (value: number | null) => (value === null ? null : Math.round(value));

const isFirstDefaults = (input: Partial<AiConfig>) =>
  Number(input.temperature) === 0.7 && Number(input.maxTokens) === 1024;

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
    temperature: isFirstDefaults(input) ? null : clamp(input.temperature, AI_LIMITS.temperature),
    maxTokens: isFirstDefaults(input)
      ? null
      : roundOrNull(clamp(input.maxTokens, AI_LIMITS.maxTokens)),
    systemPrompt: String(input.systemPrompt ?? '').slice(0, AI_LIMITS.systemPrompt),
    reviewLabel:
      typeof input.reviewLabel === 'string' &&
      input.reviewLabel &&
      validateLabelKeyword(input.reviewLabel).ok
        ? input.reviewLabel.trim()
        : DEFAULT_REVIEW_LABEL,
    keyOrigin: typeof input.keyOrigin === 'string' ? input.keyOrigin : '',
    features: {
      compose: features.compose !== false,
      chat: features.chat !== false,
      // Each of these runs only when its button is pressed.
      summary: features.summary !== false,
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
  // So does turning the assistant on or off in another tab.
  globalThis.addEventListener('storage', (event) => {
    if (!event.key || event.key.includes(AI_CONFIG_KEY_PREFIX)) version.update((n) => n + 1);
  });
}

const storedAiConfig = (account: string | null | undefined): AiConfig | null => {
  if (!normalizeEmail(account || '')) return null;
  try {
    const stored = Local.get(keyFor(AI_CONFIG_KEY_PREFIX, account!));
    return stored ? normalizeAiConfig(JSON.parse(stored)) : null;
  } catch {
    return null;
  }
};

export function loadAiConfig(account: string | null | undefined): AiConfig {
  return storedAiConfig(account) || DEFAULT_AI_CONFIG;
}

export function saveAiConfig(account: string, config: unknown): AiConfig {
  const next = normalizeAiConfig(config);
  if (!normalizeEmail(account)) return next;
  if (!next.keyOrigin) {
    // Settings saved before keys were tied to an address: the key, if any,
    // was entered for the address stored until now.
    const before = storedAiConfig(account);
    if (before) next.keyOrigin = before.keyOrigin || aiOrigin(before.baseUrl);
  }
  Local.set(keyFor(AI_CONFIG_KEY_PREFIX, account), JSON.stringify(next));
  version.update((n) => n + 1);
  return next;
}

const storedAiKey = (account: string | null | undefined): string => {
  if (!normalizeEmail(account || '') || isVaultLocked()) return '';
  return Local.get(keyFor(AI_KEY_KEY_PREFIX, account!)) || '';
};

// A key with no origin on record was saved before origins were kept, and
// the address has not been saved since: it is that address's key.
const keyIsFor = (config: AiConfig) =>
  !config.keyOrigin || config.keyOrigin === aiOrigin(config.baseUrl);

/**
 * The account's API key for the address in `config`. '' when there is none,
 * when App Lock is locked, or when the saved key was entered for another
 * address: a key is never sent to a host it was not given for.
 */
export function getAiKey(
  account: string | null | undefined,
  config: AiConfig = loadAiConfig(account),
): string {
  return keyIsFor(config) ? storedAiKey(account) : '';
}

/** The origin a saved key belongs to, when that is not the address in `config`. */
export function aiKeyHeldFor(
  account: string | null | undefined,
  config: AiConfig = loadAiConfig(account),
): string {
  return !keyIsFor(config) && storedAiKey(account) ? config.keyOrigin : '';
}

/**
 * Save the key for the account's current address, or remove it when empty.
 * False when it could not be kept safely.
 */
export function setAiKey(account: string, key: string): boolean {
  if (!normalizeEmail(account)) return false;
  // A write while locked could not be encrypted.
  if (isVaultLocked()) return false;
  const value = String(key || '').trim();
  const stored = value
    ? Local.set(keyFor(AI_KEY_KEY_PREFIX, account), value)
    : Local.remove(keyFor(AI_KEY_KEY_PREFIX, account));
  const config = loadAiConfig(account);
  const keyOrigin = value && stored ? aiOrigin(config.baseUrl) : config.keyOrigin;
  if (stored && keyOrigin !== config.keyOrigin) {
    Local.set(keyFor(AI_CONFIG_KEY_PREFIX, account), JSON.stringify({ ...config, keyOrigin }));
  }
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
  // Without the key, the target's own key stays tied to the address it was
  // entered for, and is not sent to the address copied in.
  const { keyOrigin: _theirs, ...settings } = loadAiConfig(from);
  const key = includeKey ? getAiKey(from) : '';
  saveAiConfig(to, settings);
  if (key) setAiKey(to, key);
  return loadAiConfig(to);
}

/** Whether a feature of the assistant is on for this account, right now. */
export function aiFeatureOn(account: string | null | undefined, feature?: AiFeature): boolean {
  if (!account || isVaultLocked()) return false;
  const config = loadAiConfig(account);
  return config.enabled && (!feature || config.features[feature]);
}

/** Where and how to reach the account's model. Throws an AiError when it cannot be used. */
export function aiEndpoint(account: string, config: AiConfig = loadAiConfig(account)): AiEndpoint {
  if (isVaultLocked()) throw new AiError('locked', aiText('errors.unlockApp'));
  if (!config.enabled) {
    throw new AiError('not_configured', aiText('errors.turnOn'));
  }
  return {
    api: config.api,
    auth: config.auth,
    baseUrl: config.baseUrl,
    apiKey: config.auth === 'none' ? '' : getAiKey(account, config),
    model: config.model,
    temperature: config.temperature ?? undefined,
    maxTokens: config.maxTokens ?? undefined,
    provider: config.provider,
  };
}

/**
 * Where the account's requests go, in a few words: "this computer" or the
 * server's host name. Shown wherever text is about to be sent.
 */
export function aiDestination(account: string | null | undefined): string {
  const { baseUrl } = loadAiConfig(account);
  if (isLoopbackUrl(baseUrl)) return 'this computer';
  try {
    return new URL(baseUrl).host;
  } catch {
    return 'your AI provider';
  }
}

/** The destination and the model, for a compact label: "homelab.example · gemma3". */
export function aiDestinationLabel(account: string | null | undefined): string {
  const { model } = loadAiConfig(account);
  return [aiDestination(account), model].filter(Boolean).join(' \u00b7 ');
}

// ── The chat panel's conversation ────────────────────────────────────────

export interface AiChatTurn {
  role: 'user' | 'assistant';
  content: string;
  /** The messages an answer cites, by the numbers it uses for them. */
  sources?: ChatSource[];
  /** Changes the answer suggested, for the user to confirm. Never saved. */
  actions?: ChatAction[];
}

/** A suggested change as the panel shows it. */
export interface ChatAction extends ChatProposal {
  key: string;
  status: 'pending' | 'running' | 'done' | 'cancelled' | 'failed';
  /** What happened, once it ran. */
  result?: string;
}

const cleanSources = (list: unknown): ChatSource[] | undefined => {
  if (!Array.isArray(list)) return undefined;
  const kept = list
    .filter(
      (source) =>
        Number.isInteger(source?.ref) && typeof source.id === 'string' && source.id.length < 300,
    )
    .slice(0, 20)
    .map((source) => ({
      ref: source.ref,
      id: source.id,
      folder: String(source.folder || '').slice(0, 200),
      from: String(source.from || '').slice(0, 120),
      subject: String(source.subject || '').slice(0, 200),
      date: String(source.date || '').slice(0, 40),
    }));
  return kept.length ? kept : undefined;
};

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
    .map((turn) => {
      const sources = turn.role === 'assistant' ? cleanSources(turn.sources) : undefined;
      return (
        sources
          ? { role: turn.role, content: turn.content, sources }
          : {
              role: turn.role,
              content: turn.content,
            }
      ) as AiChatTurn;
    })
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
