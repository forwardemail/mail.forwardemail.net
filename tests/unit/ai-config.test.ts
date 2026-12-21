// @vitest-environment node
/**
 * The AI Assistant's settings: what is stored for an account, that the key
 * and the conversation are encrypted at rest once App Lock is on, that a
 * locked app gives out neither, and that copying settings to another account
 * leaves the key behind unless it is asked for.
 *
 * Runs the real storage and the real App Lock vault (libsodium, Argon2id),
 * with an in-memory localStorage.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const makeStorage = () => {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
  };
};
vi.stubGlobal('localStorage', makeStorage());
vi.stubGlobal('sessionStorage', makeStorage());

vi.mock('../../src/utils/db', () => ({ db: {} }));

const { setupWithPin, setLockPrefs, unlockWithPin, lock, isEncrypted } =
  await import('../../src/utils/crypto-store.js');
const {
  DEFAULT_AI_CONFIG,
  aiEndpoint,
  aiFeatureOn,
  copyAiSettings,
  aiKeyHeldFor,
  getAiKey,
  loadAiChat,
  loadAiConfig,
  normalizeAiConfig,
  saveAiChat,
  saveAiConfig,
  setAiKey,
  withAiProvider,
} = await import('../../src/utils/ai/config');
const { Accounts } = await import('../../src/utils/storage.js');

const ADA = 'ada@example.com';
const GRACE = 'grace@example.com';
const KEY = 'sk-test-not-a-key';
const PIN = '135790';

const raw = (key: string) => localStorage.getItem(`webmail_${key}`);

beforeEach(() => {
  for (const account of [ADA, GRACE]) {
    for (const prefix of ['ai_config_', 'ai_key_', 'ai_chat_']) {
      localStorage.removeItem(`webmail_${prefix}${account}`);
    }
  }
});

describe('what is stored for an account', () => {
  it('is off, local and without a key until the account sets it up', () => {
    const config = loadAiConfig(ADA);
    expect(config).toEqual(DEFAULT_AI_CONFIG);
    expect(config.enabled).toBe(false);
    expect(config.provider).toBe('ollama');
    expect(config.baseUrl).toBe('http://localhost:11434/v1');
    expect(config.features).toEqual({
      compose: true,
      chat: true,
      summary: true,
      search: true,
      autoDraft: false,
      voice: false,
    });
    expect(aiFeatureOn(ADA)).toBe(false);
    expect(getAiKey(ADA)).toBe('');
    expect(() => aiEndpoint(ADA)).toThrow(/Turn on/);
  });

  it('round-trips through storage, under the account’s own keys', () => {
    const settings = saveAiConfig(ADA, {
      ...withAiProvider(DEFAULT_AI_CONFIG, 'openai'),
      enabled: true,
      model: 'test-model',
      temperature: 0.2,
      maxTokens: 512,
      systemPrompt: 'Write like a pirate.',
      features: { compose: true, chat: false, autoDraft: true, voice: false },
    });
    setAiKey(ADA, KEY);
    // Saving the key records where it belongs.
    const saved = { ...settings, keyOrigin: 'https://api.openai.com' };

    expect(loadAiConfig(ADA)).toEqual(saved);
    expect(loadAiConfig('Ada@Example.com')).toEqual(saved);
    expect(JSON.parse(raw(`ai_config_${ADA}`)!)).toEqual(saved);
    // The key is not part of the settings object.
    expect(raw(`ai_config_${ADA}`)).not.toContain(KEY);
    expect(getAiKey(ADA)).toBe(KEY);

    expect(aiFeatureOn(ADA, 'compose')).toBe(true);
    expect(aiFeatureOn(ADA, 'chat')).toBe(false);
    expect(aiEndpoint(ADA)).toEqual({
      api: 'openai',
      auth: 'bearer',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: KEY,
      model: 'test-model',
      temperature: 0.2,
      maxTokens: 512,
      provider: 'openai',
    });
    // Another account has none of it.
    expect(loadAiConfig(GRACE)).toEqual(DEFAULT_AI_CONFIG);
    expect(getAiKey(GRACE)).toBe('');
  });

  it('repairs values that are out of range or not its own to set', () => {
    const config = normalizeAiConfig({
      provider: 'anthropic',
      // A preset decides these; only "Fully custom" may change them.
      api: 'openai',
      auth: 'none',
      temperature: 9,
      maxTokens: 'lots',
      systemPrompt: 'x'.repeat(10_000),
      features: { compose: false, autoDraft: 'yes' },
    });
    expect(config.api).toBe('anthropic');
    expect(config.auth).toBe('x-api-key');
    expect(config.temperature).toBe(2);
    // Not a number: no limit, as when the field is left empty.
    expect(config.maxTokens).toBeNull();
    expect(config.systemPrompt).toHaveLength(4000);
    expect(config.features).toEqual({
      compose: false,
      chat: true,
      summary: true,
      search: true,
      autoDraft: false,
      voice: false,
    });

    expect(normalizeAiConfig({ provider: 'no-such-provider' }).provider).toBe('ollama');
    const custom = normalizeAiConfig({ provider: 'custom', api: 'anthropic', auth: 'x-api-key' });
    expect([custom.api, custom.auth]).toEqual(['anthropic', 'x-api-key']);
    expect(normalizeAiConfig('{broken').enabled).toBe(false);
  });

  it('sets no temperature and no limit unless the user gave one', () => {
    expect(DEFAULT_AI_CONFIG.temperature).toBeNull();
    expect(DEFAULT_AI_CONFIG.maxTokens).toBeNull();
    expect(normalizeAiConfig({ temperature: '', maxTokens: '' })).toMatchObject({
      temperature: null,
      maxTokens: null,
    });
    expect(normalizeAiConfig({ temperature: 0, maxTokens: 4000.4 })).toMatchObject({
      temperature: 0,
      maxTokens: 4000,
    });
    saveAiConfig(ADA, { ...DEFAULT_AI_CONFIG, enabled: true });
    const endpoint = aiEndpoint(ADA);
    expect(endpoint.temperature).toBeUndefined();
    expect(endpoint.maxTokens).toBeUndefined();
  });

  it('reads what the first release always stored, 0.7 and 1024, as not set', () => {
    expect(normalizeAiConfig({ temperature: 0.7, maxTokens: 1024 })).toMatchObject({
      temperature: null,
      maxTokens: null,
    });
    // Either one on its own is a choice.
    expect(normalizeAiConfig({ temperature: 0.7, maxTokens: 2048 })).toMatchObject({
      temperature: 0.7,
      maxTokens: 2048,
    });
  });

  it('sends no key to a provider that takes none', () => {
    saveAiConfig(ADA, { ...DEFAULT_AI_CONFIG, enabled: true });
    setAiKey(ADA, KEY);
    expect(aiEndpoint(ADA).apiKey).toBe('');
  });

  it('sends the key only to the address it was entered for', () => {
    saveAiConfig(ADA, { ...withAiProvider(DEFAULT_AI_CONFIG, 'openai'), enabled: true });
    setAiKey(ADA, KEY);
    expect(aiEndpoint(ADA).apiKey).toBe(KEY);

    // Another preset: the key stays stored and goes nowhere.
    saveAiConfig(ADA, withAiProvider(loadAiConfig(ADA), 'groq'));
    expect(aiEndpoint(ADA).apiKey).toBe('');
    expect(getAiKey(ADA)).toBe('');
    expect(aiKeyHeldFor(ADA)).toBe('https://api.openai.com');

    // The same preset pointed at another host.
    saveAiConfig(ADA, {
      ...withAiProvider(loadAiConfig(ADA), 'openai'),
      baseUrl: 'https://api.openai.com.example.net/v1',
    });
    expect(aiEndpoint(ADA).apiKey).toBe('');

    // Back at its own address it is used again, on any path there.
    saveAiConfig(ADA, { ...loadAiConfig(ADA), baseUrl: 'https://API.openai.com/v2' });
    expect(aiEndpoint(ADA).apiKey).toBe(KEY);
    expect(aiKeyHeldFor(ADA)).toBe('');

    // A key entered now belongs to the address shown now.
    saveAiConfig(ADA, withAiProvider(loadAiConfig(ADA), 'groq'));
    setAiKey(ADA, 'sk-test-groq');
    expect(aiEndpoint(ADA).apiKey).toBe('sk-test-groq');
  });

  it('ties a key saved before addresses were recorded to the address it was saved under', () => {
    const { keyOrigin: _none, ...old } = {
      ...withAiProvider(DEFAULT_AI_CONFIG, 'openai'),
      enabled: true,
    };
    localStorage.setItem(`webmail_ai_config_${ADA}`, JSON.stringify(old));
    localStorage.setItem(`webmail_ai_key_${ADA}`, KEY);
    expect(aiEndpoint(ADA).apiKey).toBe(KEY);
    saveAiConfig(ADA, { ...loadAiConfig(ADA), baseUrl: 'https://elsewhere.example.com/v1' });
    expect(aiEndpoint(ADA).apiKey).toBe('');
    expect(aiKeyHeldFor(ADA)).toBe('https://api.openai.com');
  });

  it('removes the key when it is cleared', () => {
    setAiKey(ADA, KEY);
    setAiKey(ADA, '  ');
    expect(raw(`ai_key_${ADA}`)).toBeNull();
  });

  it('is removed with the account', async () => {
    Accounts.add(ADA, { aliasAuth: `${ADA}:pw` });
    Accounts.add(GRACE, { aliasAuth: `${GRACE}:pw` });
    for (const account of [ADA, GRACE]) {
      saveAiConfig(account, { ...DEFAULT_AI_CONFIG, enabled: true });
      setAiKey(account, KEY);
      saveAiChat(account, [{ role: 'user', content: 'hello' }]);
    }
    Accounts.remove(ADA);
    await vi.waitFor(() => expect(raw(`ai_key_${ADA}`)).toBeNull());
    expect(raw(`ai_config_${ADA}`)).toBeNull();
    expect(raw(`ai_chat_${ADA}`)).toBeNull();
    expect(getAiKey(GRACE)).toBe(KEY);
    expect(loadAiChat(GRACE)).toHaveLength(1);
  });
});

describe('copying settings from another account', () => {
  beforeEach(() => {
    saveAiConfig(ADA, {
      ...withAiProvider(DEFAULT_AI_CONFIG, 'groq'),
      enabled: true,
      model: 'test-model',
      systemPrompt: 'Short answers.',
    });
    setAiKey(ADA, KEY);
  });

  it('copies everything but the key', () => {
    const copied = copyAiSettings(ADA, GRACE);
    const { keyOrigin: _adas, ...settings } = loadAiConfig(ADA);
    expect(copied).toMatchObject(settings);
    expect(loadAiConfig(GRACE)).toMatchObject(settings);
    expect(getAiKey(GRACE)).toBe('');
    expect(raw(`ai_key_${GRACE}`)).toBeNull();
  });

  it('copies the key too when that was asked for', () => {
    copyAiSettings(ADA, GRACE, { includeKey: true });
    expect(getAiKey(GRACE)).toBe(KEY);
    // (the source keeps its own)
    expect(getAiKey(ADA)).toBe(KEY);
  });

  it('keeps the target’s own key for the same provider when the source has none', () => {
    setAiKey(ADA, '');
    saveAiConfig(GRACE, withAiProvider(DEFAULT_AI_CONFIG, 'groq'));
    setAiKey(GRACE, 'sk-test-graces-own');
    copyAiSettings(ADA, GRACE, { includeKey: true });
    expect(getAiKey(GRACE)).toBe('sk-test-graces-own');
  });

  it('does not send the target’s own key to a provider copied in without one', () => {
    saveAiConfig(GRACE, { ...withAiProvider(DEFAULT_AI_CONFIG, 'openai'), enabled: true });
    setAiKey(GRACE, 'sk-test-graces-openai');
    copyAiSettings(ADA, GRACE);
    expect(loadAiConfig(GRACE).baseUrl).toBe(loadAiConfig(ADA).baseUrl);
    expect(aiEndpoint(GRACE).apiKey).toBe('');
    expect(aiKeyHeldFor(GRACE)).toBe('https://api.openai.com');
  });

  it('does nothing when asked to copy an account onto itself', () => {
    const before = raw(`ai_config_${ADA}`);
    copyAiSettings(ADA, 'ADA@example.com', { includeKey: true });
    expect(raw(`ai_config_${ADA}`)).toBe(before);
  });
});

describe('the conversation', () => {
  it('is kept by account, and only what was said', () => {
    saveAiChat(ADA, [
      { role: 'user', content: 'Any invoices?' },
      { role: 'assistant', content: 'One, from Example Ltd.' },
      // (tool traffic and empty turns are not kept)
      { role: 'tool', content: '[{"subject":"Invoice"}]' } as never,
      { role: 'assistant', content: '' },
    ]);
    expect(loadAiChat(ADA)).toEqual([
      { role: 'user', content: 'Any invoices?' },
      { role: 'assistant', content: 'One, from Example Ltd.' },
    ]);
    expect(loadAiChat(GRACE)).toEqual([]);
  });

  it('keeps the latest turns of a long one', () => {
    saveAiChat(
      ADA,
      Array.from({ length: 100 }, (_, i) => ({ role: 'user' as const, content: `turn ${i}` })),
    );
    const kept = loadAiChat(ADA);
    expect(kept).toHaveLength(40);
    expect(kept[39].content).toBe('turn 99');
  });

  it('is removed when emptied', () => {
    saveAiChat(ADA, [{ role: 'user', content: 'hi' }]);
    saveAiChat(ADA, []);
    expect(raw(`ai_chat_${ADA}`)).toBeNull();
  });
});

describe('with App Lock on', () => {
  beforeAll(async () => {
    // (as AppLockSettings does when the lock is turned on)
    await setupWithPin(PIN);
    setLockPrefs({ enabled: true });
  }, 30_000);

  it('encrypts the key and the conversation at rest', () => {
    saveAiConfig(ADA, { ...withAiProvider(DEFAULT_AI_CONFIG, 'openai'), enabled: true });
    setAiKey(ADA, KEY);
    saveAiChat(ADA, [{ role: 'user', content: 'Summarize the budget thread' }]);

    const storedKey = raw(`ai_key_${ADA}`)!;
    expect(isEncrypted(storedKey)).toBe(true);
    expect(storedKey).not.toContain(KEY);
    const storedChat = raw(`ai_chat_${ADA}`)!;
    expect(isEncrypted(storedChat)).toBe(true);
    expect(storedChat).not.toContain('budget');
    // Nothing else in storage holds the key either.
    for (let i = 0; i < localStorage.length; i += 1) {
      expect(localStorage.getItem(localStorage.key(i)!)).not.toContain(KEY);
    }

    expect(getAiKey(ADA)).toBe(KEY);
    expect(loadAiChat(ADA)).toEqual([{ role: 'user', content: 'Summarize the budget thread' }]);
  });

  it('gives out nothing, and keeps nothing new, while locked', async () => {
    saveAiConfig(ADA, { ...withAiProvider(DEFAULT_AI_CONFIG, 'openai'), enabled: true });
    setAiKey(ADA, KEY);
    saveAiChat(ADA, [{ role: 'user', content: 'before the lock' }]);
    const sealedKey = raw(`ai_key_${ADA}`);
    const sealedChat = raw(`ai_chat_${ADA}`);

    lock();
    expect(getAiKey(ADA)).toBe('');
    expect(loadAiChat(ADA)).toEqual([]);
    expect(aiFeatureOn(ADA)).toBe(false);
    expect(aiFeatureOn(ADA, 'compose')).toBe(false);
    expect(() => aiEndpoint(ADA)).toThrow(/Unlock/);
    // A write now could not be encrypted, so it is refused.
    expect(setAiKey(ADA, 'sk-test-typed-while-locked')).toBe(false);
    saveAiChat(ADA, [{ role: 'user', content: 'typed while locked' }]);
    expect(raw(`ai_key_${ADA}`)).toBe(sealedKey);
    expect(raw(`ai_chat_${ADA}`)).toBe(sealedChat);

    expect(await unlockWithPin(PIN)).toBeTruthy();
    expect(getAiKey(ADA)).toBe(KEY);
    expect(loadAiChat(ADA)).toEqual([{ role: 'user', content: 'before the lock' }]);
    expect(aiFeatureOn(ADA, 'compose')).toBe(true);
  }, 30_000);

  it('encrypts a copied key under the other account too', () => {
    saveAiConfig(ADA, { ...withAiProvider(DEFAULT_AI_CONFIG, 'openai'), enabled: true });
    setAiKey(ADA, KEY);
    copyAiSettings(ADA, GRACE, { includeKey: true });
    expect(isEncrypted(raw(`ai_key_${GRACE}`)!)).toBe(true);
    expect(getAiKey(GRACE)).toBe(KEY);
  });
});
