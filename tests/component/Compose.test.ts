/**
 * The composer, mounted: what is written is never lost, sent twice, or sent in
 * the clear once it was marked encrypted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import type { Editor } from '@tiptap/core';

const h = vi.hoisted(() => ({
  drafts: new Map<string, Record<string, unknown>>(),
  draftsFull: false,
  account: 'me@example.com',
  request: vi.fn(),
  deleteMessage: vi.fn(),
  queueEmail: vi.fn(),
  buildEncryptedPayload: vi.fn(),
  settings: {} as Record<string, unknown>,
  local: {} as Record<string, string>,
}));

vi.mock('../../src/utils/storage', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Local: {
    get: (key: string) => (key === 'email' ? h.account : (h.local[key] ?? null)),
    set: () => {},
    remove: () => {},
  },
  Accounts: { getAll: () => [{ email: 'me@example.com' }] },
}));
vi.mock('../../src/utils/auth', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAuthHeaderForAccount: () => 'Basic test',
}));
vi.mock('../../src/utils/remote', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Remote: { request: (...args: unknown[]) => h.request(...args) },
}));
vi.mock('../../src/backends', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  requireMailBackend: () => ({
    deleteMessage: (...args: unknown[]) => h.deleteMessage(...args),
  }),
}));
vi.mock('../../src/utils/outbox-service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  queueEmail: (...args: unknown[]) => h.queueEmail(...args),
}));
vi.mock('../../src/utils/pgp-send', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  buildEncryptedPayload: (...args: unknown[]) => h.buildEncryptedPayload(...args),
}));
vi.mock('../../src/utils/network-status', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isOnline: () => true,
}));
vi.mock('../../src/stores/settingsStore', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getEffectiveSettingValue: (key: string) => h.settings[key],
}));
vi.mock('../../src/utils/db', () => {
  const none = {
    get: async () => undefined,
    put: async () => {},
    where: () => ({
      equals: () => ({ delete: async () => 0, toArray: async () => [], first: async () => null }),
      between: () => ({ toArray: async () => [] }),
    }),
  };
  return {
    db: {
      messages: none,
      messageBodies: none,
      searchIndex: none,
      folders: none,
      meta: none,
      outbox: none,
      drafts: {
        ...none,
        get: async ([account, id]: string[]) => {
          const row = h.drafts.get(id);
          return row && (row.account ?? account) === account ? row : undefined;
        },
        put: async (row: Record<string, unknown>) => {
          if (h.draftsFull) throw new Error('QuotaExceededError');
          h.drafts.set(String(row.id), row);
        },
        delete: async ([, id]: string[]) => void h.drafts.delete(id),
      },
    },
  };
});

import Compose from '../../src/svelte/Compose.svelte';
import { aiDock } from '../../src/stores/aiDock';
import { get } from 'svelte/store';
import { sanitizeHtml } from '../../src/utils/sanitize.js';
import { buildForwardQuotedBody } from '../../src/stores/mailboxActions';

type Api = {
  open: (prefill?: Record<string, unknown>) => Promise<void>;
  close: () => void;
  isVisible: () => boolean;
  updateReplyBody: (body: string, options?: Record<string, unknown>) => void;
};

let api: Api;
let onSent: ReturnType<typeof vi.fn>;
const requests = (action: string) => h.request.mock.calls.filter(([name]) => name === action);
const bodyField = () =>
  screen.getByTestId('compose-modal').querySelector('textarea') as HTMLTextAreaElement;
const write = async (text: string) => {
  await waitFor(() => expect(bodyField()).toBeTruthy());
  await fireEvent.input(bodyField(), { target: { value: text } });
};
const currentDrafts = () => [...h.drafts.values()];
const minimize = () => fireEvent.click(screen.getByLabelText('Minimize to dock'));
const chip = () => screen.getByTestId('minimized-drafts').querySelector('button') as HTMLElement;
const send = () =>
  fireEvent.keyDown(screen.getByTestId('compose-modal'), { key: 'Enter', ctrlKey: true });
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** Holds the first request of a kind until it is let go. */
const hold = (action: string, answer: unknown) => {
  let release = () => {};
  const held = new Promise<unknown>((resolve) => {
    release = () => resolve(answer);
  });
  let first = true;
  h.request.mockImplementation(async (name: string) => {
    if (name !== action || !first) return { id: 'srv-1' };
    first = false;
    return held;
  });
  return () => release();
};

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  h.drafts.clear();
  h.draftsFull = false;
  h.account = 'me@example.com';
  h.request.mockReset().mockResolvedValue({ id: 'srv-1' });
  h.deleteMessage.mockReset().mockResolvedValue({});
  h.queueEmail.mockReset().mockResolvedValue({ id: 'outbox_1' });
  h.buildEncryptedPayload
    .mockReset()
    .mockResolvedValue({ ok: true, payload: { raw: 'ciphertext' } });
  h.settings = { compose_plain_default: true };
  h.local = {};
  localStorage.clear();
  onSent = vi.fn();
  render(Compose, { props: { registerApi: (a: unknown) => (api = a as Api), onSent } });
  await tick();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('a minimised message', () => {
  it('stays encrypted when it is restored and sent', async () => {
    await api.open({ to: ['a@example.com'], subject: 'Plan' });
    await write('the secret plan');
    await fireEvent.click(screen.getByTestId('compose-toggle-encrypt'));
    await minimize();
    await fireEvent.click(chip());
    await waitFor(() =>
      expect(screen.getByTestId('compose-toggle-encrypt').getAttribute('aria-pressed')).toBe(
        'true',
      ),
    );
    await send();
    await waitFor(() => expect(requests('Emails')).toHaveLength(1));
    expect(requests('Emails')[0][1]).toMatchObject({ raw: 'ciphertext' });
    expect(JSON.stringify(requests('Emails')[0][1])).not.toContain('secret plan');
  });

  it('is saved when it is minimised, and on close after it is restored', async () => {
    await api.open({ subject: 'Plan' });
    await write('typed just now');
    await minimize();
    await waitFor(() => expect([...h.drafts.values()]).toHaveLength(1));
    h.drafts.clear();
    await fireEvent.click(chip());
    api.close();
    await waitFor(() => expect([...h.drafts.values()]).toHaveLength(1));
    expect([...h.drafts.values()][0]).toMatchObject({ body: 'typed just now' });
  });

  it('keeps an address still being typed', async () => {
    await api.open({ subject: 'Plan' });
    const to = () =>
      screen
        .getByTestId('compose-modal')
        .querySelector('[data-recipient-field="to"] input') as HTMLInputElement;
    await fireEvent.input(to(), { target: { value: 'half@exam' } });
    await minimize();
    await fireEvent.click(chip());
    await waitFor(() => expect(to().value).toBe('half@exam'));
  });

  it('is deleted from its bin only once that is confirmed', async () => {
    await api.open({ subject: 'Plan' });
    await write('worth keeping');
    await wait(3100);
    await minimize();
    const bin = screen.getByLabelText('Discard draft');
    await fireEvent.keyDown(bin, { key: 'Enter' });
    expect(api.isVisible()).toBe(false);
    await fireEvent.click(bin);
    await waitFor(() => expect(screen.getByText('Discard draft?')).toBeTruthy());
    expect(h.deleteMessage).not.toHaveBeenCalled();
    expect(h.drafts.size).toBe(1);
    await fireEvent.click(screen.getByText('Discard'));
    await waitFor(() => expect(h.deleteMessage).toHaveBeenCalledWith('srv-1', { permanent: true }));
    expect(h.drafts.size).toBe(0);
    expect(screen.queryByTestId('minimized-drafts')).toBeNull();
  });
});

describe('a file still being read', () => {
  it('goes to the message it was picked for, not the one open by then', async () => {
    const readers: { onload: () => void; result: string }[] = [];
    vi.stubGlobal(
      'FileReader',
      class {
        result = '';
        onload = () => {};
        readAsDataURL() {
          readers.push(this);
        }
      },
    );
    try {
      await api.open({ subject: 'First' });
      const input = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
      Object.defineProperty(input, 'files', { value: [new File(['x'], 'plan.pdf')] });
      await fireEvent.change(input);
      expect(readers).toHaveLength(1);
      await minimize();
      await api.open({ subject: 'Second' });
      await write('second message');
      readers[0].result = 'data:application/pdf;base64,eA==';
      readers[0].onload();
      await tick();
      await wait(3100);
      const second = [...h.drafts.values()].find((d) => d.subject === 'Second');
      expect(second?.attachments).toEqual([]);
      await fireEvent.click(chip());
      await waitFor(() => expect(screen.getByText(/plan\.pdf/)).toBeTruthy());
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('a draft save still under way', () => {
  it('does not make a second draft on close', async () => {
    const release = hold('MessageCreate', { id: 'srv-1' });
    await api.open({ subject: 'Plan' });
    await write('first');
    await wait(3100);
    expect(requests('MessageCreate')).toHaveLength(1);
    await write('first and more');
    api.close();
    await wait(50);
    release();
    await waitFor(() => expect(api.isVisible()).toBe(false));
    expect(requests('MessageCreate')).toHaveLength(1);
    expect(requests('MessageUpdate')).toHaveLength(1);
    expect([...h.drafts.values()]).toMatchObject([{ body: 'first and more', serverId: 'srv-1' }]);
  });

  it('does not bring a discarded message back', async () => {
    const release = hold('MessageCreate', { id: 'srv-1' });
    await api.open({ subject: 'Plan' });
    await write('never mind');
    await wait(3100);
    await fireEvent.click(screen.getByLabelText('Discard draft'));
    await waitFor(() => expect(screen.getByText('Discard draft?')).toBeTruthy());
    const buttons = screen.getAllByText('Discard');
    await fireEvent.click(buttons[buttons.length - 1]);
    release();
    await waitFor(() => expect(h.deleteMessage).toHaveBeenCalledWith('srv-1', { permanent: true }));
    expect(h.drafts.size).toBe(0);
  });

  it('does not bring a sent message back', async () => {
    const release = hold('MessageCreate', { id: 'srv-1' });
    await api.open({ to: ['a@example.com'], subject: 'Plan' });
    await write('on its way');
    await wait(3100);
    await send();
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    release();
    await waitFor(() => expect(h.deleteMessage).toHaveBeenCalledWith('srv-1', { permanent: true }));
    expect(h.drafts.size).toBe(0);
    expect(requests('Emails')).toHaveLength(1);
  });
});

describe('a message written while the form waits', () => {
  const startSlowSave = async (text: string) => {
    const release = hold('MessageCreate', { id: 'srv-1' });
    await api.open({ to: ['a@example.com'], subject: 'First' });
    await write(text);
    await wait(3100);
    expect(requests('MessageCreate')).toHaveLength(1);
    return release;
  };
  const drafted = (subject: string) => currentDrafts().find((d) => d.subject === subject);

  it('is kept as a draft when Undo opens the message sent before it', async () => {
    h.settings.undo_send_delay = 5000;
    const release = await startSlowSave('first');
    await write('first and more');
    await send();
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    const { draftId } = onSent.mock.calls[0][0] as { draftId: string };
    const undoing = api.open({ draftId, text: 'first and more' });
    await wait(50);
    await api.open({ subject: 'Second' });
    await write('second message');
    release();
    await undoing;
    await waitFor(() => expect(bodyField().value).toBe('first and more'));
    expect(drafted('Second')).toMatchObject({ body: 'second message' });
  });

  it('leaves a draft in its account when another is switched to meanwhile', async () => {
    const account = 'me@example.com';
    h.drafts.set('draft_1', { id: 'draft_1', account, isPlainText: true, body: 'kept' });
    const release = await startSlowSave('first');
    const opening = api.open({ draftId: 'draft_1' });
    await wait(50);
    h.account = 'other@example.com';
    window.dispatchEvent(new CustomEvent('fe:account-switched'));
    release();
    await opening;
    await waitFor(() => expect(bodyField().value).toBe('kept'));
    await write('kept and more');
    await wait(3100);
    expect(h.drafts.get('draft_1')).toMatchObject({ account, body: 'kept and more' });
  });

  it('is not replaced by the draft as it was when Undo is pressed twice', async () => {
    h.drafts.set('draft_1', { id: 'draft_1', isPlainText: true, body: 'kept', updatedAt: 1 });
    const release = hold('MessageCreate', { id: 'srv-1' });
    const undoing = [api.open({ draftId: 'draft_1' }), api.open({ draftId: 'draft_1' })];
    await waitFor(() => expect(bodyField().value).toBe('kept'));
    await write('kept and more');
    release();
    await Promise.all(undoing);
    await wait(50);
    expect(bodyField().value).toBe('kept and more');
  });

  it('keeps what is typed while it is saved to make room for another', async () => {
    const release = await startSlowSave('first');
    const opening = api.open({ subject: 'Second' });
    await wait(50);
    await write('first and more');
    release();
    await opening;
    await waitFor(() => expect(drafted('First')).toMatchObject({ body: 'first and more' }));
    expect(screen.getByDisplayValue('Second')).toBeTruthy();
  });

  it('keeps what is typed while it is saved on close', async () => {
    const release = await startSlowSave('first');
    await write('first and');
    api.close();
    await wait(50);
    await write('first and more');
    release();
    await waitFor(() => expect(api.isVisible()).toBe(false));
    await waitFor(() => expect(drafted('First')).toMatchObject({ body: 'first and more' }));
  });

  it('stays open when the one before it was minimised while closing', async () => {
    const release = await startSlowSave('first');
    await write('first and more');
    api.close();
    await wait(50);
    await minimize();
    await api.open({ subject: 'Second' });
    await write('second message');
    release();
    await wait(50);
    expect(api.isVisible()).toBe(true);
    expect(bodyField().value).toBe('second message');
  });

  it('is not replaced by a minimised one discarded in the meantime', async () => {
    await api.open({ subject: 'First' });
    await write('first');
    await minimize();
    await wait(50);
    const release = hold('MessageCreate', { id: 'srv-2' });
    await api.open({ subject: 'Second' });
    await write('second message');
    const bin = screen
      .getByTestId('minimized-drafts')
      .querySelector('[aria-label="Discard draft"]') as HTMLElement;
    await fireEvent.click(chip());
    await fireEvent.click(bin);
    await waitFor(() => expect(screen.getByText('Discard draft?')).toBeTruthy());
    const buttons = screen.getAllByText('Discard');
    await fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(screen.queryByTestId('minimized-drafts')).toBeNull());
    release();
    await wait(50);
    expect(bodyField().value).toBe('second message');
  });

  it('is not closed when the message before it has been sent', async () => {
    const release = hold('Emails', {});
    await api.open({ to: ['a@example.com'], subject: 'First' });
    await write('first');
    await send();
    await waitFor(() => expect(requests('Emails')).toHaveLength(1));
    const opening = api.open({ subject: 'Second' });
    await wait(50);
    release();
    await opening;
    await write('second message');
    await wait(3100);
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(bodyField().value).toBe('second message');
    expect(currentDrafts()).toMatchObject([{ subject: 'Second', body: 'second message' }]);
  });

  it('stays above the quote of a reply', async () => {
    await api.open({ subject: 'Re: Plan', inReplyTo: '<1@example.com>', bodyLoading: true });
    await write('Yes.');
    api.updateReplyBody('<p>Tuesday?</p>', { inReplyTo: '<1@example.com>' });
    await waitFor(() => expect(bodyField().value).toMatch(/^Yes\.\n\n[^]*Tuesday\?/));
  });

  it('does not get the quote of a reply that is no longer open', async () => {
    await api.open({ subject: 'Second' });
    await write('second message');
    api.updateReplyBody('<p>Tuesday?</p>', { inReplyTo: '<1@example.com>' });
    await wait(50);
    expect(bodyField().value).toBe('second message');
  });
});

describe('sending', () => {
  it('saves what is typed after a send that did not go through', async () => {
    await api.open({ to: ['not an address'], subject: 'Plan' });
    await write('before');
    await send();
    expect(requests('Emails')).toHaveLength(0);
    expect(api.isVisible()).toBe(true);
    await write('before and after');
    await wait(3100);
    expect([...h.drafts.values()]).toMatchObject([{ body: 'before and after' }]);
  });

  it('queues a send whose answer was lost as one the server may have', async () => {
    h.request.mockImplementation(async (name: string) => {
      if (name === 'Emails') throw new TypeError('Load failed');
      return { id: 'srv-1' };
    });
    await api.open({ to: ['a@example.com'], subject: 'Plan' });
    await write('hello');
    await send();
    await waitFor(() => expect(h.queueEmail).toHaveBeenCalled());
    expect(h.queueEmail.mock.calls[0][1]).toMatchObject({ unconfirmed: true });
  });

  it.each([
    ['timed out', { status: 408, isClientTimeout: true }, true],
    ['got a gateway error', { status: 504 }, false],
  ])('queues a send that %s as one the server may have', async (_what, failure, timedOut) => {
    h.request.mockImplementation(async (name: string) => {
      if (name === 'Emails') throw Object.assign(new Error('Request failed'), failure);
      return { id: 'srv-1' };
    });
    await api.open({ to: ['a@example.com'], subject: 'Plan' });
    await write('hello');
    await send();
    await waitFor(() => expect(h.queueEmail).toHaveBeenCalled());
    expect(h.queueEmail.mock.calls[0][1]).toMatchObject({ unconfirmed: true, timedOut });
    expect(h.queueEmail.mock.calls[0][0]).toMatchObject({
      messageId: (requests('Emails')[0][1] as { messageId: string }).messageId,
    });
    await waitFor(() => expect(api.isVisible()).toBe(false));
    expect(requests('Emails')).toHaveLength(1);
  });

  it.each([
    ['refused by the server', { status: 422 }],
    ['never made, being signed out', {}],
  ])('stays open when the send was %s', async (_what, failure) => {
    h.request.mockImplementation(async (name: string) => {
      if (name === 'Emails') throw Object.assign(new Error('Not possible'), failure);
      return { id: 'srv-1' };
    });
    await api.open({ to: ['a@example.com'], subject: 'Plan' });
    await write('hello');
    await send();
    await waitFor(() => expect(screen.getByText('Not possible')).toBeTruthy());
    expect(h.queueEmail).not.toHaveBeenCalled();
    expect(bodyField().value).toBe('hello');
  });

  it.each([[true], [false]])(
    'files the Sent copy in the sending account after a switch (announced: %s)',
    async (announced) => {
      const release = hold('Emails', { id: 'srv-1' });
      await api.open({ to: ['a@example.com'], subject: 'Plan' });
      await write('hello');
      await send();
      await waitFor(() => expect(requests('Emails')).toHaveLength(1));
      h.account = 'other@example.com';
      if (announced) window.dispatchEvent(new CustomEvent('fe:account-switched'));
      release();
      await waitFor(() => expect(requests('MessageCreate')).toHaveLength(1));
      expect(requests('MessageCreate')[0][2]).toMatchObject({ authHeader: 'Basic test' });
      await waitFor(() => expect(onSent).toHaveBeenCalled());
      expect(onSent.mock.calls[0][0]).toMatchObject({ account: 'me@example.com' });
    },
  );

  it('names the From account of a held message kept in the outbox of another', async () => {
    h.settings.undo_send_delay = 5000;
    await api.open({ to: ['a@example.com'], subject: 'Plan', account: 'other@example.com' });
    await write('hello');
    await send();
    await waitFor(() => expect(h.queueEmail).toHaveBeenCalled());
    expect(h.queueEmail.mock.calls[0][0]).toMatchObject({
      from: expect.stringContaining('me@example.com'),
    });
    expect(h.queueEmail.mock.calls[0][1]).toMatchObject({
      account: 'other@example.com',
      sendAs: 'me@example.com',
    });
  });

  it('signs a message with the signature of its own account', async () => {
    for (const who of ['me', 'other']) {
      h.local[`signature_enabled_${who}@example.com`] = 'true';
      h.local[`signature_${who}@example.com`] = `Regards from ${who}`;
    }
    await api.open({ to: ['a@example.com'], subject: 'Fwd', account: 'other@example.com' });
    await waitFor(() => expect(bodyField().value).toContain('Regards from other'));
    expect(bodyField().value).not.toContain('Regards from me');
  });

  it("opens another account's message again on Undo, still encrypted", async () => {
    h.settings.undo_send_delay = 5000;
    const account = 'other@example.com';
    await api.open({ to: ['a@example.com'], subject: 'Plan', account });
    await write('the secret plan');
    await fireEvent.click(screen.getByTestId('compose-toggle-encrypt'));
    await send();
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    const { draftId } = onSent.mock.calls[0][0] as { draftId: string };
    expect(h.drafts.get(draftId)).toMatchObject({ account });
    await api.open({ to: ['a@example.com'], subject: 'Plan', draftId, account });
    await waitFor(() => expect(bodyField().value).toBe('the secret plan'));
    expect(screen.getByTestId('compose-toggle-encrypt').getAttribute('aria-pressed')).toBe('true');
  });

  it('does not send an encrypted message it could not keep a readable draft of', async () => {
    h.settings.undo_send_delay = 5000;
    await api.open({ to: ['a@example.com'], subject: 'Plan' });
    await write('the secret plan');
    await fireEvent.click(screen.getByTestId('compose-toggle-encrypt'));
    h.draftsFull = true;
    await send();
    await waitFor(() => expect(h.buildEncryptedPayload).toHaveBeenCalled());
    await wait(50);
    expect(h.queueEmail).not.toHaveBeenCalled();
    expect(api.isVisible()).toBe(true);
    expect(bodyField().value).toBe('the secret plan');
  });

  it('marks an undone encrypted message encrypted when its draft is gone', async () => {
    await api.open({ to: ['a@example.com'], draftId: 'draft_gone', encrypt: true });
    await waitFor(() => expect(bodyField()).toBeTruthy());
    expect(screen.getByTestId('compose-toggle-encrypt').getAttribute('aria-pressed')).toBe('true');
  });

  it('reopens what was sent when the draft kept is older', async () => {
    h.drafts.set('draft_1', { id: 'draft_1', isPlainText: true, body: 'old', updatedAt: 10 });
    const undone = { draftId: 'draft_1', text: 'what was sent' };
    await api.open({ ...undone, heldAt: 11 });
    await waitFor(() => expect(bodyField().value).toBe('what was sent'));
    api.close();
    await waitFor(() => expect(api.isVisible()).toBe(false));
    h.drafts.set('draft_1', { id: 'draft_1', isPlainText: true, body: 'kept', updatedAt: 11 });
    await api.open({ ...undone, heldAt: 11 });
    await waitFor(() => expect(bodyField().value).toBe('kept'));
  });

  it('reopens what was typed last when an earlier save is still under way', async () => {
    h.settings.undo_send_delay = 5000;
    const release = hold('MessageCreate', { id: 'srv-1' });
    await api.open({ to: ['a@example.com'], subject: 'Plan' });
    await write('first');
    await wait(3100);
    await write('first and more');
    await send();
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    const { draftId } = onSent.mock.calls[0][0] as { draftId: string };
    const opening = api.open({ draftId, text: 'first and more' });
    await wait(50);
    release();
    await opening;
    await waitFor(() => expect(bodyField().value).toBe('first and more'));
    expect(currentDrafts()).toMatchObject([{ body: 'first and more', serverId: 'srv-1' }]);
  });

  it('keeps a draft that Undo can open again, still encrypted', async () => {
    h.settings.undo_send_delay = 5000;
    await api.open({ to: ['a@example.com'], subject: 'Plan' });
    await write('the secret plan');
    await fireEvent.click(screen.getByTestId('compose-toggle-encrypt'));
    await send();
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    const { draftId } = onSent.mock.calls[0][0] as { draftId: string };
    await api.open({ to: ['a@example.com'], subject: 'Plan', draftId });
    await waitFor(() => expect(bodyField().value).toBe('the secret plan'));
    expect(screen.getByTestId('compose-toggle-encrypt').getAttribute('aria-pressed')).toBe('true');
  });

  it('opens a draft of an account that is not the one on screen', async () => {
    const account = 'other@example.net';
    h.drafts.set('draft_2', {
      id: 'draft_2',
      account,
      subject: 'Re: Plan',
      body: 'Yes, Tuesday.',
      isPlainText: true,
    });
    await api.open({ draftId: 'draft_2', account });
    await waitFor(() => expect(bodyField().value).toBe('Yes, Tuesday.'));
    expect(screen.getByDisplayValue('Re: Plan')).toBeTruthy();
  });

  it("is offered to the assistant's panel only when it is of the account on screen", async () => {
    await api.open({ subject: 'Plan' });
    await waitFor(() => expect(get(aiDock.state.compose)?.open).toBe(true));
    await api.open({ subject: 'Plan', account: 'other@example.net' });
    await waitFor(() => expect(get(aiDock.state.compose)).toBeNull());
  });

  it('does not attach the files twice when a send is undone', async () => {
    const file = { name: 'plan.pdf', filename: 'plan.pdf', size: 1, content: 'eA==' };
    h.drafts.set('draft_1', { id: 'draft_1', subject: 'Plan', attachments: [file] });
    await api.open({ draftId: 'draft_1', subject: 'Plan', attachments: [file] });
    await waitFor(() => expect(screen.getAllByText(/plan\.pdf/)).toHaveLength(1));
  });

  it('forwards the images the reader was holding back', async () => {
    h.settings.compose_plain_default = false;
    const quoted = sanitizeHtml(
      '<p>Hi</p><img src="https://cdn.example.com/a.png" width="600" height="200">',
      { blockRemoteImages: true },
    ).html;
    expect(quoted).toContain('data-original-src');
    await api.open({
      to: ['a@example.com'],
      subject: 'Fwd: News',
      html: buildForwardQuotedBody({ from: 'b@example.com', subject: 'News' }, quoted),
    });
    await wait(50);
    await send();
    await waitFor(() => expect(requests('Emails')).toHaveLength(1));
    const { html } = requests('Emails')[0][1] as { html: string };
    expect(html).toContain('src="https://cdn.example.com/a.png"');
    expect(html).not.toContain('data-original-src');
  });

  it.each([
    ['its draft', false],
    ['what was queued, its draft being gone', true],
  ])('does not load held back images when Undo opens %s', async (_what, draftGone) => {
    h.settings.compose_plain_default = false;
    h.settings.undo_send_delay = 5000;
    const { html: quoted } = sanitizeHtml(
      '<p>Hi there</p><img src="https://cdn.example.com/a.png" width="600" height="200">',
      { blockRemoteImages: true },
    );
    await api.open({
      to: ['a@example.com'],
      subject: 'Fwd: News',
      html: buildForwardQuotedBody({ from: 'b@example.com', subject: 'News' }, quoted),
    });
    await wait(50);
    await send();
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    const { html } = h.queueEmail.mock.calls[0][0] as { html: string };
    expect(html).toContain('src="https://cdn.example.com/a.png"');
    const { draftId } = onSent.mock.calls[0][0] as { draftId: string };
    if (draftGone) h.drafts.clear();
    await api.open({ draftId, html });
    await wait(50);
    const modal = screen.getByTestId('compose-modal');
    await waitFor(() => expect(modal.textContent).toContain('Hi there'));
    expect(modal.querySelectorAll('img[src^="https:"]')).toHaveLength(0);
    expect(Boolean(modal.querySelector('blockquote[data-raw-html]'))).toBe(!draftGone);
  });
});

describe('the rich editor', () => {
  const openWithCaret = async (html: string, after: string) => {
    h.settings = { compose_plain_default: false };
    await api.open({ to: ['a@example.com'], subject: 'Plan', body: html });
    const dom = await waitFor(() => {
      const el = screen.getByTestId('compose-modal').querySelector('.ProseMirror');
      expect(el?.textContent).toContain(after);
      return el as HTMLElement & { editor: Editor };
    });
    dom.editor.commands.setTextSelection(1 + after.length);
    return dom;
  };

  it('pastes a word into the sentence at the cursor', async () => {
    const dom = await openWithCaret('<p>Please call before noon.</p>', 'Please call ');
    await fireEvent.paste(dom, {
      clipboardData: {
        files: [],
        items: [],
        types: ['text/plain'],
        getData: (type: string) => (type === 'text/plain' ? 'Alice ' : ''),
      },
    });
    expect(dom.editor.getHTML()).toContain('>Please call Alice before noon.</p>');
  });

  it.each([
    ['example.com', 'https://example.com'],
    ['name@example.com', 'mailto:name@example.com'],
    ['example.com:8080/a', 'https://example.com:8080/a'],
    ['tel:+15550100', 'tel:+15550100'],
  ])('links "%s" to %s', async (typed, href) => {
    const dom = await openWithCaret('<p>our site</p>', 'our site');
    dom.editor.commands.setTextSelection({ from: 1, to: 9 });
    await fireEvent.click(screen.getAllByLabelText('Insert link')[0]);
    const input = await waitFor(() => {
      const el = document.getElementById('link-url');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    await fireEvent.input(input, { target: { value: typed } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(dom.editor.getHTML()).toContain(`href="${href}"`);
  });
});
