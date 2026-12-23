/**
 * "Draft reply with AI": one message gets one draft, however often it is
 * asked for, the draft is only ever saved (never sent), and a message that
 * is still encrypted is not sent to a provider.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ store: new Map<string, string>(), locked: false }));

vi.mock('../../src/utils/storage.js', () => ({
  Local: {
    get: (key: string) => h.store.get(key) ?? null,
    set: (key: string, value: string) => (h.store.set(key, value), true),
    remove: (key: string) => h.store.delete(key),
  },
}));
vi.mock('../../src/utils/crypto-store.js', () => ({ isVaultLocked: () => h.locked }));

import { htmlToPlainText } from '../../src/utils/sanitize.js';
import { plainChecks } from '../../src/utils/template-blanks';
import { saveAiConfig, DEFAULT_AI_CONFIG as OLLAMA_CONFIG } from '../../src/utils/ai/config';
import {
  draftReplyWithAi,
  findReplyDraft,
  replyDraftId,
  type ReplyDraftDeps,
  type StoredDraft,
} from '../../src/utils/ai/reply-draft';

// A local server that is not asked what its model can do (an Ollama one is:
// see ai-limits.test.ts), so each test sees only the requests it is about.
const DEFAULT_AI_CONFIG = {
  ...OLLAMA_CONFIG,
  provider: 'lmstudio',
  baseUrl: 'http://localhost:1234/v1',
};

const ADA = 'ada@example.com';
const GRACE = 'grace@example.com';
const MESSAGE_ID = '<report-1@mail.example.com>';

const message = {
  id: 'msg-1',
  folder: 'INBOX',
  subject: 'Report',
  from: 'sam@example.com',
  snippet: 'Can you send the report by Friday?',
};

const answer = (text: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

/** A mailbox with a drafts table, and a provider that answers `reply`. */
function setup({
  body = '<p>Can you send the report by Friday?</p>',
  reply = 'Yes, by Thursday.',
} = {}) {
  const drafts = new Map<string, Record<string, unknown>>();
  const fetch = vi.fn(async (_url: string, _init?: unknown) => answer(reply));
  const deps: ReplyDraftDeps = {
    prefill: () => ({
      subject: 'Re: Report',
      from: ADA,
      to: ['sam@example.com'],
      cc: [],
      inReplyTo: MESSAGE_ID,
      references: MESSAGE_ID,
      replyToMessageId: 'msg-1',
      replyToMessageFolder: 'INBOX',
    }),
    body: async () => body,
    quote: (_message, html) => `<blockquote>${html}</blockquote>`,
    signature: () => ({ enabled: true, text: 'Ada Example', html: '' }),
    listDrafts: async (account) =>
      [...drafts.values()].filter((d) => d.account === account) as unknown as StoredDraft[],
    saveDraft: vi.fn(async (draft) => {
      drafts.set(`${draft.account}/${draft.id}`, draft);
      return draft;
    }),
  };
  const ask = (account = ADA, extra = {}) =>
    draftReplyWithAi({ account, message, options: { fetch }, ...extra }, deps);
  return { drafts, fetch, deps, ask };
}

beforeEach(() => {
  h.store.clear();
  h.locked = false;
  for (const account of [ADA, GRACE]) {
    saveAiConfig(account, {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      model: 'test-model',
      features: { compose: true, chat: true, autoDraft: true, voice: false },
    });
  }
});

describe('the key of a reply draft', () => {
  it('is the same for the same account and message, however they are written', () => {
    const id = replyDraftId(ADA, MESSAGE_ID);
    expect(id).toMatch(/^draft_ai_[0-9a-f]{16}$/);
    expect(replyDraftId(ADA, MESSAGE_ID)).toBe(id);
    expect(replyDraftId('Ada@Example.com ', 'report-1@mail.example.com')).toBe(id);
    expect(replyDraftId(ADA, '<REPORT-1@mail.example.com>')).toBe(id);
  });

  it('differs for another message and for another account', () => {
    const id = replyDraftId(ADA, MESSAGE_ID);
    expect(replyDraftId(ADA, '<report-2@mail.example.com>')).not.toBe(id);
    expect(replyDraftId(GRACE, MESSAGE_ID)).not.toBe(id);
    const ids = new Set(
      Array.from({ length: 2000 }, (_, i) => replyDraftId(ADA, `<m${i}@mail.example.com>`)),
    );
    expect(ids.size).toBe(2000);
  });

  it('finds a reply the user started by hand, by header or by message', () => {
    const id = replyDraftId(ADA, MESSAGE_ID);
    const byHeader = { id: 'draft_1', inReplyTo: 'report-1@mail.example.com' };
    const byMessage = { id: 'draft_2', replyToMessageId: 'msg-1' };
    const other = { id: 'draft_3', inReplyTo: '<other@mail.example.com>', replyToMessageId: 'x' };
    expect(findReplyDraft([other, byHeader], { id, inReplyTo: MESSAGE_ID })).toBe(byHeader);
    expect(findReplyDraft([other, byMessage], { id, messageId: 'msg-1' })).toBe(byMessage);
    expect(findReplyDraft([other], { id, inReplyTo: MESSAGE_ID, messageId: 'msg-1' })).toBeNull();
    // A draft with no headers at all is not mistaken for a reply to anything.
    expect(findReplyDraft([{ id: 'draft_4' }], { id, inReplyTo: '', messageId: null })).toBeNull();
  });
});

describe('drafting a reply', () => {
  it('saves one draft addressed and threaded as a reply, with the quote and signature', async () => {
    const { ask, drafts, fetch, deps } = setup();
    const result = await ask();

    expect(result).toEqual({ draftId: replyDraftId(ADA, MESSAGE_ID), existing: false });
    expect(deps.saveDraft).toHaveBeenCalledTimes(1);
    const [draft] = [...drafts.values()];
    expect(draft).toMatchObject({
      account: ADA,
      id: result.draftId,
      from: ADA,
      to: ['sam@example.com'],
      subject: 'Re: Report',
      inReplyTo: MESSAGE_ID,
      references: MESSAGE_ID,
      replyToMessageId: 'msg-1',
      replyToMessageFolder: 'INBOX',
    });
    const body = String(draft.body);
    expect(body.startsWith('<p>Yes, by Thursday.</p>')).toBe(true);
    expect(body).toContain('Ada Example');
    expect(
      body.endsWith('<blockquote><p>Can you send the report by Friday?</p></blockquote>'),
    ).toBe(true);
    expect(body.indexOf('Yes, by Thursday.')).toBeLessThan(body.indexOf('Ada Example'));

    // The message went to the model as untrusted material, with no tools.
    const sent = JSON.parse(String((fetch.mock.calls[0][1] as { body: string }).body));
    expect(sent.tools).toBeUndefined();
    // Servers between the app and a model tell a reply from other requests by
    // this line (docs/ai-assistant.md, "Your own knowledge").
    expect(sent.messages.at(-1).content).toMatch(/^Write the body of a reply\b/);
    expect(sent.messages.at(-1).content).toContain(
      '<email>\nCan you send the report by Friday?\n</email>',
    );
  });

  it('notes in the draft that the model stopped at its length limit', async () => {
    const { ask, drafts, fetch } = setup();
    fetch.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Yes, and the' }, finish_reason: 'length' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    await ask();
    const [draft] = [...drafts.values()];
    const own = String(draft.body).split('Ada Example')[0];
    expect(own).toMatch(/Yes, and the.*\[check: [^\]]+\]/s);
    expect(plainChecks(htmlToPlainText(own))).toHaveLength(1);
  });

  it('opens the draft it made instead of writing a second one', async () => {
    const { ask, drafts, fetch } = setup();
    const first = await ask();
    const second = await ask();
    expect(second).toEqual({ draftId: first.draftId, existing: true });
    expect(drafts.size).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('writes once when asked twice at the same moment', async () => {
    const { ask, drafts, fetch, deps } = setup();
    const [a, b] = await Promise.all([ask(), ask()]);
    expect(a.draftId).toBe(b.draftId);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(deps.saveDraft).toHaveBeenCalledTimes(1);
    expect(drafts.size).toBe(1);
  });

  it('opens a reply the user already started, and asks the model nothing', async () => {
    const { ask, drafts, fetch, deps } = setup();
    drafts.set(`${ADA}/draft_100`, { account: ADA, id: 'draft_100', inReplyTo: MESSAGE_ID });
    expect(await ask()).toEqual({ draftId: 'draft_100', existing: true });
    expect(fetch).not.toHaveBeenCalled();
    expect(deps.saveDraft).not.toHaveBeenCalled();
  });

  it('yields to a reply started by hand while the model was writing', async () => {
    const { ask, drafts, fetch, deps } = setup();
    fetch.mockImplementationOnce(async () => {
      drafts.set(`${ADA}/draft_200`, { account: ADA, id: 'draft_200', replyToMessageId: 'msg-1' });
      return answer('Too late.');
    });
    expect(await ask()).toEqual({ draftId: 'draft_200', existing: true });
    expect(deps.saveDraft).not.toHaveBeenCalled();
  });

  it('keeps each account’s draft apart', async () => {
    const { ask, drafts } = setup();
    const ada = await ask(ADA);
    const grace = await ask(GRACE);
    expect(grace.existing).toBe(false);
    expect(grace.draftId).not.toBe(ada.draftId);
    expect([...drafts.values()].map((d) => d.account).sort()).toEqual([ADA, GRACE]);
  });

  it('refuses a message that is still encrypted, without contacting the provider', async () => {
    const armored = setup({
      body: '<pre>-----BEGIN PGP MESSAGE-----\nwcBMA0\n-----END PGP MESSAGE-----</pre>',
    });
    await expect(armored.ask()).rejects.toMatchObject({ code: 'encrypted' });
    expect(armored.fetch).not.toHaveBeenCalled();

    const locked = setup();
    await expect(locked.ask(ADA, { locked: true })).rejects.toMatchObject({ code: 'encrypted' });
    expect(locked.fetch).not.toHaveBeenCalled();
    expect(locked.deps.saveDraft).not.toHaveBeenCalled();
  });

  it('saves nothing when the request fails or is cancelled, and can be asked again', async () => {
    const { ask, drafts, fetch, deps } = setup();
    fetch.mockImplementationOnce(async () => new Response('{}', { status: 401 }));
    await expect(ask()).rejects.toMatchObject({ code: 'auth' });
    expect(drafts.size).toBe(0);

    const controller = new AbortController();
    controller.abort();
    await expect(ask(ADA, { signal: controller.signal })).rejects.toMatchObject({
      code: 'aborted',
    });
    expect(deps.saveDraft).not.toHaveBeenCalled();

    expect((await ask()).existing).toBe(false);
    expect(drafts.size).toBe(1);
  });

  it('is unavailable unless the account turned it on, and while the app is locked', async () => {
    const { ask, fetch } = setup();
    saveAiConfig(ADA, { ...DEFAULT_AI_CONFIG, enabled: true, model: 'test-model' });
    await expect(ask()).rejects.toMatchObject({ code: 'not_configured' });

    h.locked = true;
    await expect(ask(GRACE)).rejects.toMatchObject({ code: 'not_configured' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('falls back to the preview text when the body is not cached', async () => {
    const { ask, fetch } = setup({ body: '' });
    await ask();
    const sent = JSON.parse(String((fetch.mock.calls[0][1] as { body: string }).body));
    expect(sent.messages.at(-1).content).toContain('Can you send the report by Friday?');
  });
});
