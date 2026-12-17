/**
 * The chat panel's store: a conversation belongs to one account. Switching
 * accounts or locking the app drops it from memory, and an answer that
 * arrives afterwards is not shown or saved anywhere.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const h = vi.hoisted(() => ({ store: new Map<string, string>(), locked: false }));

vi.mock('../../src/utils/storage.js', () => ({
  Local: {
    get: (key: string) => h.store.get(key) ?? null,
    set: (key: string, value: string) => (h.store.set(key, value), true),
    remove: (key: string) => h.store.delete(key),
  },
}));
vi.mock('../../src/utils/crypto-store.js', () => ({ isVaultLocked: () => h.locked }));
vi.mock('../../src/utils/db', () => ({ db: {} }));
vi.mock('../../src/stores/searchStore', () => ({ searchStore: { actions: {}, state: {} } }));

import { aiChatStore } from '../../src/stores/aiChatStore';
import { DEFAULT_AI_CONFIG, loadAiChat, saveAiChat, saveAiConfig } from '../../src/utils/ai/config';
import type { MailboxReader } from '../../src/utils/ai/tools';

const ADA = 'ada@example.com';
const GRACE = 'grace@example.com';
const { state, actions } = aiChatStore;

const reader: MailboxReader = {
  search: async (account) =>
    account === ADA ? [{ id: 'a1', subject: 'Ada budget', snippet: 'Ada only', date: 1 }] : [],
  message: async () => null,
  body: async () => null,
  folders: async () => [],
  labels: async () => [],
};

const json = (message: unknown) =>
  new Response(JSON.stringify({ choices: [{ message }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

/** A provider whose answer can be held back until the test releases it. */
function heldAnswer(text: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetch = vi.fn(async (_url: string, init?: { signal?: AbortSignal }) => {
    await Promise.race([
      gate,
      new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError'))),
      ),
    ]);
    return json({ content: text });
  });
  return { fetch, release };
}

beforeEach(() => {
  h.store.clear();
  h.locked = false;
  actions.lock();
  for (const account of [ADA, GRACE]) {
    saveAiConfig(account, { ...DEFAULT_AI_CONFIG, enabled: true, model: 'test-model' });
  }
});

describe('a conversation', () => {
  it('asks, looks in the mailbox, answers, and is saved for the account', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        json({
          content: null,
          tool_calls: [
            { id: 'c1', function: { name: 'search_messages', arguments: '{"query":"budget"}' } },
          ],
        }),
      )
      .mockResolvedValueOnce(json({ content: 'There is one message about the budget.' }));
    actions.setAccount(ADA);
    await actions.send('Anything about the budget?', { reader, options: { fetch } });

    expect(get(state.turns)).toEqual([
      { role: 'user', content: 'Anything about the budget?' },
      { role: 'assistant', content: 'There is one message about the budget.' },
    ]);
    expect(get(state.activity)).toEqual(['Searched for "budget"']);
    expect(get(state.busy)).toBe(false);
    // Saved: the question and the answer, not what the search returned.
    expect(loadAiChat(ADA)).toEqual(get(state.turns));
    expect(h.store.get(`ai_chat_${ADA}`)).not.toContain('Ada only');
    expect(loadAiChat(GRACE)).toEqual([]);

    // The next question carries the conversation, lookups included.
    fetch.mockResolvedValueOnce(json({ content: 'From Ada.' }));
    await actions.send('Who sent it?', { reader, options: { fetch } });
    const sent = JSON.parse((fetch.mock.calls[2][1] as { body: string }).body);
    expect(sent.messages.map((m: { role: string }) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
    ]);
  });

  it('shows an error and keeps the question when the provider fails', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 401 }));
    actions.setAccount(ADA);
    await actions.send('hello', { reader, options: { fetch } });
    expect(get(state.error)).toContain('did not accept the API key');
    expect(get(state.turns)).toEqual([{ role: 'user', content: 'hello' }]);
    expect(get(state.busy)).toBe(false);
  });

  it('can be stopped, and cleared', async () => {
    const held = heldAnswer('never shown');
    actions.setAccount(ADA);
    const pending = actions.send('slow question', { reader, options: { fetch: held.fetch } });
    await vi.waitFor(() => expect(held.fetch).toHaveBeenCalled());
    expect(get(state.busy)).toBe(true);
    actions.stop();
    await pending;
    expect(get(state.busy)).toBe(false);
    expect(get(state.error)).toBe('');
    expect(get(state.turns)).toEqual([{ role: 'user', content: 'slow question' }]);

    actions.clear();
    expect(get(state.turns)).toEqual([]);
    expect(loadAiChat(ADA)).toEqual([]);
  });

  it('does nothing while the chat is off for the account', async () => {
    saveAiConfig(ADA, {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      model: 'test-model',
      features: { ...DEFAULT_AI_CONFIG.features, chat: false },
    });
    const fetch = vi.fn();
    actions.setAccount(ADA);
    await actions.send('hello', { reader, options: { fetch } });
    expect(fetch).not.toHaveBeenCalled();
    expect(get(state.error)).toContain('Turn on the chat');
  });
});

describe('switching accounts', () => {
  it('shows each account its own saved conversation', () => {
    saveAiChat(ADA, [{ role: 'user', content: 'Ada asked this' }]);
    saveAiChat(GRACE, [{ role: 'user', content: 'Grace asked this' }]);
    actions.setAccount(ADA);
    expect(get(state.turns)).toEqual([{ role: 'user', content: 'Ada asked this' }]);
    actions.setAccount(GRACE);
    expect(get(state.turns)).toEqual([{ role: 'user', content: 'Grace asked this' }]);
    expect(get(state.account)).toBe(GRACE);
  });

  it('drops an answer that arrives after the switch, and sends the new account none of it', async () => {
    const held = heldAnswer('Ada’s budget is 100.');
    actions.setAccount(ADA);
    const pending = actions.send('What is my budget?', { reader, options: { fetch: held.fetch } });
    await vi.waitFor(() => expect(held.fetch).toHaveBeenCalled());

    actions.setAccount(GRACE);
    expect(get(state.turns)).toEqual([]);
    expect(get(state.busy)).toBe(false);
    held.release();
    await pending;

    // Nothing of Ada's turn is on screen or saved under either account.
    expect(get(state.turns)).toEqual([]);
    expect(get(state.streaming)).toBe('');
    expect(loadAiChat(GRACE)).toEqual([]);
    expect(loadAiChat(ADA)).toEqual([]);

    // Grace's first question starts from nothing.
    const fetch = vi.fn().mockResolvedValue(json({ content: 'Hello Grace.' }));
    await actions.send('hi', { reader, options: { fetch } });
    const sent = (fetch.mock.calls[0][1] as { body: string }).body;
    expect(sent).not.toContain('budget');
    expect(sent).not.toContain(ADA);
    expect(sent).toContain(GRACE);
    expect(loadAiChat(GRACE)).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello Grace.' },
    ]);
  });
});

describe('locking the app', () => {
  it('empties the panel and leaves the saved conversation alone', async () => {
    saveAiChat(ADA, [{ role: 'user', content: 'before the lock' }]);
    actions.setAccount(ADA);
    const stored = h.store.get(`ai_chat_${ADA}`);

    h.locked = true;
    actions.lock();
    expect(get(state.turns)).toEqual([]);
    expect(get(state.account)).toBe('');
    const fetch = vi.fn();
    actions.setAccount(ADA);
    await actions.send('while locked', { reader, options: { fetch } });
    expect(fetch).not.toHaveBeenCalled();
    expect(get(state.turns)).toEqual([]);
    expect(h.store.get(`ai_chat_${ADA}`)).toBe(stored);

    h.locked = false;
    actions.lock();
    actions.setAccount(ADA);
    expect(get(state.turns)).toEqual([{ role: 'user', content: 'before the lock' }]);
  });
});
