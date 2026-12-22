/**
 * main.ts hands replies and forwards to the in-page composer. The message open
 * in the reader can be another one than the message answered (the list's
 * menu), so its body must never get into them.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const composer = vi.hoisted(() => ({
  open: vi.fn(),
  close: vi.fn(),
  reply: vi.fn(),
  forward: vi.fn(),
  updateReplyBody: vi.fn(),
}));

vi.mock('../../src/svelte/Compose.svelte', () => ({
  default: (_anchor: unknown, props: { registerApi: (api: unknown) => void }) =>
    props.registerApi(composer),
}));
// The rest of the app is not needed, and slow to load.
vi.mock('../../src/svelte/Mailbox.svelte', () => ({ default: () => {} }));
vi.mock('../../src/svelte/Calendar.svelte', () => ({ default: () => {} }));
vi.mock('../../src/svelte/Contacts.svelte', () => ({ default: () => {} }));
vi.mock('../../src/svelte/Tasks.svelte', () => ({ default: () => {} }));
vi.mock('../../src/svelte/Settings.svelte', () => ({ default: () => {} }));
vi.mock('../../src/svelte/Profile.svelte', () => ({ default: () => {} }));
vi.mock('../../src/svelte/Login.svelte', () => ({ default: () => {} }));
vi.mock('../../src/svelte/Diagnostics.svelte', () => ({ default: () => {} }));
vi.mock('../../src/svelte/components/AiChatPanel.svelte', () => ({ default: () => {} }));
vi.mock('../../src/utils/db', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  db: { messageBodies: { get: async () => undefined } },
}));

import { messageBody } from '../../src/stores/messageStore';
import { forwardMessage, replyTo } from '../../src/stores/mailboxActions';

const msg = {
  id: 'm-2',
  subject: 'Plan',
  from: 'Ann <ann@example.com>',
  message_id: '<2@example.com>',
  snippet: 'Tuesday?',
};

beforeAll(async () => {
  document.body.innerHTML = '<div id="compose-root"></div>';
  // The app starts when the page has loaded, which it never does here.
  vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
  await import('../../src/main');
  messageBody.set('<p>Another message</p>');
}, 120_000);

afterEach(() => {
  vi.clearAllMocks();
});

describe('the message open in the reader', () => {
  it('is not put in a reply to another one', async () => {
    await replyTo(msg);
    expect(composer.reply).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(composer.reply.mock.calls)).not.toContain('Another message');
    expect(composer.updateReplyBody.mock.calls[0][0]).toContain('Ann');
  });

  it('is not put in a forward of another one', async () => {
    await forwardMessage(msg);
    expect(composer.forward).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(composer.forward.mock.calls)).not.toContain('Another message');
    expect(composer.forward.mock.calls[0][0].html).toContain('Forwarded message');
  });
});
