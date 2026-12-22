/**
 * outbox-service unit tests.
 *
 * The outbox is the offline send queue — getting retry/backoff or the
 * sent/failed transitions wrong means lost or duplicated email. Cover queueing
 * (incl. demo block + scheduled), the pending-readiness filter, and the core
 * send loop's success / retry-with-backoff / max-retries-failed transitions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  online: true,
  demo: false,
  activeEmail: 'me@test.com',
  outbox: new Map<string, Record<string, unknown>>(),
  remoteRequest: vi.fn().mockResolvedValue({}),
  saveSentCopy: vi.fn().mockResolvedValue(undefined),
  markOriginalAnswered: vi.fn(async () => {}),
  blockedToast: vi.fn(),
  // Credentials held for other signed-in accounts, keyed by email.
  authHeaders: new Map<string, string>(),
  // Catch-all auth headers, keyed by the address being sent from.
  catchallHeaders: new Map<string, string>(),
}));

vi.mock('../../src/utils/storage', () => ({
  Local: { get: vi.fn(() => h.activeEmail) },
}));
vi.mock('../../src/utils/remote', async (importOriginal) => ({
  getRequestTimeout: (await importOriginal<typeof import('../../src/utils/remote')>())
    .getRequestTimeout,
  Remote: { request: (...a: unknown[]) => h.remoteRequest(...a) },
}));
vi.mock('../../src/utils/auth', () => ({
  getAuthHeaderForAccount: (email: string) => h.authHeaders.get(email) || '',
}));
vi.mock('../../src/utils/catchall-credentials', () => ({
  buildCatchallAuthHeader: (address: string) => h.catchallHeaders.get(address) || '',
}));
vi.mock('../../src/utils/sent-copy.js', () => ({
  saveSentCopy: (...a: unknown[]) => h.saveSentCopy(...a),
}));
vi.mock('../../src/utils/answered-flag.ts', () => ({
  markOriginalAnswered: (...a: unknown[]) => h.markOriginalAnswered(...a),
}));
vi.mock('../../src/utils/logger.ts', () => ({ warn: vi.fn() }));
vi.mock('../../src/utils/demo-mode', () => ({
  isDemoMode: () => h.demo,
  showDemoBlockedToast: (...a: unknown[]) => h.blockedToast(...a),
}));
vi.mock('../../src/utils/network-status', () => ({ isOnline: () => h.online }));
vi.mock('../../src/utils/db', () => {
  const key = (id: string) => id;
  return {
    db: {
      outbox: {
        put: vi.fn(async (r: Record<string, unknown>) => h.outbox.set(key(String(r.id)), r)),
        get: vi.fn(async ([, id]: [string, string]) => h.outbox.get(key(id))),
        update: vi.fn(async ([, id]: [string, string], changes: Record<string, unknown>) => {
          const cur = h.outbox.get(key(id));
          if (cur) h.outbox.set(key(id), { ...cur, ...changes });
        }),
        delete: vi.fn(async ([, id]: [string, string]) => {
          h.outbox.delete(key(id));
        }),
        where: () => ({ between: () => ({ toArray: async () => [...h.outbox.values()] }) }),
      },
      messages: {
        where: () => ({ equals: () => ({ toArray: async () => [], modify: async () => 0 }) }),
      },
    },
  };
});

import {
  queueEmail,
  scheduleEmail,
  cancelScheduledEmail,
  getPendingOutbox,
  processOutbox,
  getOutboxItem,
  commitHeldSend,
  retryOutboxItem,
  UNCONFIRMED_SEND_MESSAGE,
} from '../../src/utils/outbox-service.js';

const email = { to: ['x@y.com'], subject: 'Hi', html: '<p>hello</p>' };

beforeEach(() => {
  h.online = true;
  h.demo = false;
  h.activeEmail = 'me@test.com';
  h.outbox.clear();
  h.remoteRequest.mockReset().mockResolvedValue({});
  h.saveSentCopy.mockClear();
  h.blockedToast.mockClear();
  h.authHeaders.clear();
});
afterEach(() => vi.useRealTimers());

describe('queueEmail', () => {
  it('throws an isDemo error and shows the blocked toast in demo mode', async () => {
    h.demo = true;
    await expect(queueEmail(email, { skipProcess: true })).rejects.toMatchObject({ isDemo: true });
    expect(h.blockedToast).toHaveBeenCalled();
    expect(h.outbox.size).toBe(0);
  });

  it('queues a pending item ready to send now', async () => {
    const rec = await queueEmail(email, { skipProcess: true });
    expect(rec).toMatchObject({ status: 'pending', retryCount: 0 });
    expect(h.outbox.size).toBe(1);
  });

  it('marks a future-dated email as scheduled', async () => {
    const sendAt = Date.now() + 60_000;
    const rec = await queueEmail(email, { skipProcess: true, sendAt });
    expect(rec.status).toBe('scheduled');
    expect(rec.nextRetryAt).toBe(sendAt);
  });
});

describe('getPendingOutbox', () => {
  it('includes ready pending + due scheduled, excludes backed-off + future', async () => {
    const now = Date.now();
    h.outbox.set('ready', {
      account: 'me@test.com',
      id: 'ready',
      status: 'pending',
      nextRetryAt: now - 1,
    });
    h.outbox.set('backoff', {
      account: 'me@test.com',
      id: 'backoff',
      status: 'pending',
      nextRetryAt: now + 60_000,
    });
    h.outbox.set('due', {
      account: 'me@test.com',
      id: 'due',
      status: 'scheduled',
      sendAt: now - 1,
    });
    h.outbox.set('future', {
      account: 'me@test.com',
      id: 'future',
      status: 'scheduled',
      sendAt: now + 60_000,
    });
    h.outbox.set('sent', { account: 'me@test.com', id: 'sent', status: 'sent' });
    const ids = (await getPendingOutbox()).map((i) => i.id).sort();
    expect(ids).toEqual(['due', 'ready']);
  });
});

describe('processOutbox', () => {
  it('is a no-op when offline', async () => {
    h.online = false;
    h.outbox.set('a', {
      account: 'me@test.com',
      id: 'a',
      status: 'pending',
      nextRetryAt: 0,
      emailData: email,
    });
    expect(await processOutbox()).toMatchObject({ processed: 0, sent: 0, failed: 0 });
    expect(h.remoteRequest).not.toHaveBeenCalled();
  });

  it('sends a pending item, marks it sent, and saves a Sent copy', async () => {
    vi.useFakeTimers();
    h.outbox.set('a', {
      account: 'me@test.com',
      id: 'a',
      status: 'pending',
      retryCount: 0,
      nextRetryAt: 0,
      emailData: email,
    });
    const p = processOutbox();
    await vi.runAllTimersAsync();
    const result = await p;
    expect(result).toMatchObject({ processed: 1, sent: 1, failed: 0 });
    expect(h.remoteRequest).toHaveBeenCalledWith('Emails', expect.anything(), { method: 'POST' });
    expect(h.saveSentCopy).toHaveBeenCalled();
    expect((await getOutboxItem('a'))?.status).toBe('sent');
  });

  // Several spam reports queued at once: the second was queued while the
  // first was sending, and waited for the next interval to go.
  it('sends an email queued while a run is under way, once that run ends', async () => {
    vi.useFakeTimers();
    const item = (id: string) => ({
      account: 'me@test.com',
      id,
      status: 'pending',
      retryCount: 0,
      nextRetryAt: 0,
      emailData: email,
    });
    h.outbox.set('a', item('a'));
    // (queued, and the queue asked to run, while the first is sending)
    let during: unknown;
    h.remoteRequest.mockImplementationOnce(async () => {
      h.outbox.set('b', item('b'));
      during = await processOutbox();
      return {};
    });
    const run = processOutbox();
    await vi.runAllTimersAsync();
    expect(during).toMatchObject({ skipped: true });
    await run;
    await vi.runAllTimersAsync();
    expect((await getOutboxItem('a'))?.status).toBe('sent');
    expect((await getOutboxItem('b'))?.status).toBe('sent');
    expect(h.remoteRequest).toHaveBeenCalledTimes(2);
  });

  it('on send failure, requeues as pending with an incremented retry + backoff', async () => {
    vi.useFakeTimers();
    h.remoteRequest.mockRejectedValue(new Error('smtp 451'));
    const before = Date.now();
    h.outbox.set('a', {
      account: 'me@test.com',
      id: 'a',
      status: 'pending',
      retryCount: 0,
      nextRetryAt: 0,
      emailData: email,
    });
    const p = processOutbox();
    await vi.runAllTimersAsync();
    const result = await p;
    expect(result).toMatchObject({ sent: 0, failed: 1 });
    const item = await getOutboxItem('a');
    expect(item).toMatchObject({ status: 'pending', retryCount: 1, lastError: 'smtp 451' });
    expect(item!.nextRetryAt as number).toBeGreaterThan(before); // backed off into the future
  });

  it('marks an item failed once it hits MAX_RETRIES', async () => {
    vi.useFakeTimers();
    h.remoteRequest.mockRejectedValue(new Error('perma-fail'));
    // retryCount 4 → this attempt makes it 5 (= MAX_RETRIES) → failed
    h.outbox.set('a', {
      account: 'me@test.com',
      id: 'a',
      status: 'pending',
      retryCount: 4,
      nextRetryAt: 0,
      emailData: email,
    });
    const p = processOutbox();
    await vi.runAllTimersAsync();
    await p;
    const item = await getOutboxItem('a');
    expect(item).toMatchObject({ status: 'failed', retryCount: 5, lastError: 'perma-fail' });
  });
});

describe('processOutbox never sends the same email twice by guesswork', () => {
  const pending = (overrides: Record<string, unknown> = {}) => ({
    account: 'me@test.com',
    id: 'a',
    status: 'pending',
    retryCount: 0,
    nextRetryAt: 0,
    emailData: email,
    ...overrides,
  });

  const drain = async () => {
    vi.useFakeTimers();
    const p = processOutbox();
    await vi.runAllTimersAsync();
    return p;
  };

  it('stops after a client timeout instead of resending a possibly delivered email', async () => {
    h.remoteRequest.mockRejectedValue(
      Object.assign(new Error('Request timeout'), { status: 408, isClientTimeout: true }),
    );
    h.outbox.set('a', pending());

    await drain();

    const item = await getOutboxItem('a');
    expect(item).toMatchObject({ status: 'failed' });
    expect(String(item!.lastError)).toMatch(/may have been sent/i);
    expect(h.remoteRequest).toHaveBeenCalledTimes(1);
  });

  it('finishes a send the server already has from an earlier attempt', async () => {
    // A retried scheduled send: same Message-ID, Date and envelope as one the
    // server accepted but whose answer never came back.
    h.remoteRequest.mockRejectedValue(
      Object.assign(
        new Error('Email already exists with the same Message-ID, Date, and Envelope.'),
        { status: 400 },
      ),
    );
    h.outbox.set('a', pending());

    await drain();

    expect((await getOutboxItem('a'))?.status).toBe('sent');
    expect(h.saveSentCopy).toHaveBeenCalled();
    expect(h.remoteRequest).toHaveBeenCalledTimes(1);
  });

  it('does not retry a message the server rejected outright', async () => {
    h.remoteRequest.mockRejectedValue(
      Object.assign(new Error('Invalid recipient'), { status: 400 }),
    );
    h.outbox.set('a', pending());

    await drain();

    expect(await getOutboxItem('a')).toMatchObject({
      status: 'failed',
      lastError: 'Invalid recipient',
    });
  });

  it.each([401, 429, 503])('keeps retrying after a %i', async (status) => {
    h.remoteRequest.mockRejectedValue(Object.assign(new Error('later'), { status }));
    h.outbox.set('a', pending());

    await drain();

    expect(await getOutboxItem('a')).toMatchObject({ status: 'pending', retryCount: 1 });
  });

  it('surfaces a send the app was killed in the middle of', async () => {
    h.outbox.set('a', pending({ status: 'sending', updatedAt: Date.now() - 10 * 60 * 1000 }));

    await drain();

    const item = await getOutboxItem('a');
    expect(item).toMatchObject({ status: 'failed' });
    expect(String(item!.lastError)).toMatch(/may have been sent/i);
    expect(h.remoteRequest).not.toHaveBeenCalled();
  });

  // (a larger message is given longer to send, mail.forwardemail.net#114)
  it('leaves a large send that is still in flight elsewhere alone', async () => {
    const large = { ...email, attachments: [{ content: 'a'.repeat(8 * 1_048_576) }] };
    h.outbox.set(
      'a',
      pending({ status: 'sending', emailData: large, updatedAt: Date.now() - 5 * 60 * 1000 }),
    );

    await drain();

    expect(await getOutboxItem('a')).toMatchObject({ status: 'sending' });
  });

  it('leaves a send that is still in flight elsewhere alone', async () => {
    h.outbox.set('a', pending({ status: 'sending', updatedAt: Date.now() - 5_000 }));

    await drain();

    expect(await getOutboxItem('a')).toMatchObject({ status: 'sending' });
  });
});

describe('processOutbox account binding', () => {
  // The drain loop awaits a network send plus a 500ms pause per item, so the
  // user can switch accounts part-way through it. Sending is authenticated by
  // the ACTIVE session, so an item belonging to another account must not go
  // out here: it would be sent from the wrong alias and its Sent copy filed
  // into the wrong mailbox.
  it('refuses to send an item whose account is no longer active', async () => {
    vi.useFakeTimers();
    h.outbox.set('a', {
      account: 'other@test.com',
      id: 'a',
      status: 'pending',
      retryCount: 0,
      nextRetryAt: 0,
      emailData: email,
    });

    const p = processOutbox();
    await vi.runAllTimersAsync();
    const result = await p;

    expect(h.remoteRequest).not.toHaveBeenCalled();
    expect(h.saveSentCopy).not.toHaveBeenCalled();
    // Deferred, not failed: no retry was spent and the item is untouched, so it
    // still sends when that account becomes active again.
    expect(result).toMatchObject({ sent: 0, failed: 0 });
    expect(await getOutboxItem('a')).toMatchObject({ status: 'pending', retryCount: 0 });
  });

  it("files the Sent copy under the item's own account", async () => {
    vi.useFakeTimers();
    h.outbox.set('a', {
      account: 'me@test.com',
      id: 'a',
      status: 'pending',
      retryCount: 0,
      nextRetryAt: 0,
      emailData: email,
    });

    const p = processOutbox();
    await vi.runAllTimersAsync();
    await p;

    expect(h.saveSentCopy).toHaveBeenCalledWith(email, 'me@test.com', null, null, {});
  });
});

describe('the account on screen changing', () => {
  const item = {
    account: 'me@test.com',
    id: 'a',
    status: 'pending',
    retryCount: 0,
    nextRetryAt: 0,
    emailData: { ...email, from: 'me@test.com' },
  };
  const drain = async () => {
    vi.useFakeTimers();
    const p = processOutbox();
    await vi.runAllTimersAsync();
    await p;
  };
  const switchOn = (action: string, answer: unknown) => {
    h.authHeaders.set('me@test.com', 'Basic me-creds');
    h.remoteRequest.mockImplementation(async (name: string) => {
      if (name !== action) return {};
      h.activeEmail = 'other@test.com';
      return answer;
    });
  };
  const optionsOf = (action: string) =>
    h.remoteRequest.mock.calls.find(([name]) => name === action)?.[2];

  it('does not send a message looked up before it with the other login', async () => {
    switchOn('EmailStatus', []);
    h.outbox.set('a', {
      ...item,
      unconfirmed: true,
      emailData: { ...item.emailData, messageId: '<1@test.com>' },
    });
    await drain();
    expect(optionsOf('Emails')).toMatchObject({ authHeader: 'Basic me-creds' });
    expect(await getOutboxItem('a')).toMatchObject({ status: 'sent' });
  });

  it('keeps a scheduled email in the outbox of the account it was handed over for', async () => {
    switchOn('Emails', { id: 'srv_1' });
    const { record } = await scheduleEmail(item.emailData, Date.now() + 3_600_000);
    expect(record).toMatchObject({ account: 'me@test.com', sendAs: null, serverId: 'srv_1' });
  });

  it('cancels a scheduled email with the login that scheduled it', async () => {
    switchOn('EmailStatus', [{ id: 'srv_9', messageId: '<1@test.com>' }]);
    h.outbox.set('a', {
      ...item,
      status: 'scheduled',
      unconfirmed: true,
      emailData: { ...item.emailData, messageId: '<1@test.com>' },
    });
    await cancelScheduledEmail('a');
    expect(optionsOf('EmailCancel')).toMatchObject({ authHeader: 'Basic me-creds' });
  });

  it('flags the message answered in the mailbox it is in', async () => {
    h.markOriginalAnswered.mockClear();
    h.authHeaders.set('alias@test.com', 'Basic alias-creds');
    h.outbox.set('a', {
      ...item,
      sendAs: 'alias@test.com',
      emailData: { ...email, _replyToMessageId: 'm1', _replyToAccount: 'alias@test.com' },
    });
    await drain();
    expect(h.remoteRequest.mock.calls[0][1]).not.toHaveProperty('_replyToAccount');
    expect(h.markOriginalAnswered).toHaveBeenCalledWith('m1', { account: 'alias@test.com' });
  });
});

// The compose From menu can pick another account signed in on this device. The
// item stays in the outbox it was composed in, but the API only accepts a From
// address with that alias's own credentials, so every request about it must
// carry them, and the Sent copy belongs to that account.
describe('processOutbox send-as', () => {
  const sendAsItem = {
    account: 'me@test.com',
    id: 'a',
    status: 'pending',
    retryCount: 0,
    nextRetryAt: 0,
    sendAs: 'alias@test.com',
    emailData: { ...email, from: 'alias@test.com' },
  };

  it('sends with the send-as account credentials and files Sent under it', async () => {
    vi.useFakeTimers();
    h.authHeaders.set('alias@test.com', 'Basic alias-creds');
    h.outbox.set('a', { ...sendAsItem });

    const p = processOutbox();
    await vi.runAllTimersAsync();
    await p;

    expect(h.remoteRequest).toHaveBeenCalledWith(
      'Emails',
      expect.objectContaining({ from: 'alias@test.com' }),
      expect.objectContaining({ method: 'POST', authHeader: 'Basic alias-creds' }),
    );
    expect(h.saveSentCopy).toHaveBeenCalledWith(
      sendAsItem.emailData,
      'alias@test.com',
      null,
      null,
      { authHeader: 'Basic alias-creds' },
    );
  });

  it('waits instead of sending as the active account when those credentials are gone', async () => {
    vi.useFakeTimers();
    h.outbox.set('a', { ...sendAsItem });

    const p = processOutbox();
    await vi.runAllTimersAsync();
    const result = await p;

    // Never falls back to the active session: that would be rejected (or worse,
    // sent from the wrong address).
    expect(h.remoteRequest).not.toHaveBeenCalled();
    expect(result).toMatchObject({ sent: 0, failed: 0 });
    expect(await getOutboxItem('a')).toMatchObject({
      status: 'pending',
      retryCount: 0,
      lastError: expect.stringContaining('alias@test.com'),
    });
  });

  it('records the send-as account on queue, but not when it is the outbox owner', async () => {
    const other = await queueEmail(email, { skipProcess: true, sendAs: 'alias@test.com' });
    const self = await queueEmail(email, { skipProcess: true, sendAs: 'me@test.com' });
    expect(other.sendAs).toBe('alias@test.com');
    expect(self.sendAs).toBeNull();
  });

  it('schedules on the server with the send-as account credentials', async () => {
    h.authHeaders.set('alias@test.com', 'Basic alias-creds');
    h.remoteRequest.mockResolvedValueOnce({ id: 'srv-1' });

    const { record, serverScheduled } = await scheduleEmail(email, Date.now() + 60_000, {
      sendAs: 'alias@test.com',
    });

    expect(serverScheduled).toBe(true);
    expect(record.sendAs).toBe('alias@test.com');
    expect(h.remoteRequest).toHaveBeenCalledWith(
      'Emails',
      expect.anything(),
      expect.objectContaining({ authHeader: 'Basic alias-creds' }),
    );
  });
});

// Scheduled sends are handed to the API at schedule time, because the server
// releases anything with a future Date header on its own. The two things that
// must never break: the email is POSTed once and only once, and a handover that
// fails still leaves a locally-sendable copy behind.
describe('scheduleEmail', () => {
  const sendAt = () => Date.now() + 6 * 60 * 60 * 1000;

  it('hands the email to the server with the send time as its Date header', async () => {
    const at = sendAt();
    h.remoteRequest.mockResolvedValue({ id: 'srv_1', status: 'queued' });

    const result = await scheduleEmail(email, at);

    expect(result.serverScheduled).toBe(true);
    const [action, payload, options] = h.remoteRequest.mock.calls[0];
    expect(action).toBe('Emails');
    expect(options).toEqual({ method: 'POST' });
    expect(new Date((payload as { date: string }).date).getTime()).toBe(
      at - (at % 1000), // formatRfc3339 drops milliseconds
    );
    expect(await getOutboxItem(result.record.id)).toMatchObject({
      status: 'scheduled',
      serverId: 'srv_1',
      serverScheduled: true,
    });
  });

  it('strips internal reply bookkeeping from the payload', async () => {
    h.remoteRequest.mockResolvedValue({ id: 'srv_1' });

    await scheduleEmail(
      { ...email, _replyToMessageId: 'm1', _replyToMessageFolder: 'INBOX' },
      sendAt(),
    );

    const payload = h.remoteRequest.mock.calls[0][1] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('_replyToMessageId');
    expect(payload).not.toHaveProperty('_replyToMessageFolder');
  });

  it('keeps the email locally when offline, without claiming a server hand-off', async () => {
    h.online = false;

    const result = await scheduleEmail(email, sendAt());

    expect(h.remoteRequest).not.toHaveBeenCalled();
    expect(result.serverScheduled).toBe(false);
    expect(await getOutboxItem(result.record.id)).toMatchObject({
      status: 'scheduled',
      serverScheduled: false,
      serverId: null,
    });
  });

  it('falls back to a local schedule when the hand-off is rejected', async () => {
    h.remoteRequest.mockRejectedValue(new Error('502 bad gateway'));

    const result = await scheduleEmail(email, sendAt());

    expect(result.serverScheduled).toBe(false);
    expect(result.error).toBe('502 bad gateway');
    expect(await getOutboxItem(result.record.id)).toMatchObject({ serverScheduled: false });
  });

  // A response we cannot read is still a delivered POST. Re-sending it would
  // duplicate the email, which is worse than an entry we cannot cancel.
  it('treats an id-less acceptance as server-owned rather than re-sending', async () => {
    h.remoteRequest.mockResolvedValue({});

    const result = await scheduleEmail(email, sendAt());

    expect(result.serverScheduled).toBe(true);
    expect(await getOutboxItem(result.record.id)).toMatchObject({
      serverScheduled: true,
      serverId: null,
    });
  });

  it('is blocked in demo mode before anything reaches the network', async () => {
    h.demo = true;
    await expect(scheduleEmail(email, sendAt())).rejects.toMatchObject({ isDemo: true });
    expect(h.remoteRequest).not.toHaveBeenCalled();
    expect(h.outbox.size).toBe(0);
  });
});

describe('processOutbox with server-scheduled items', () => {
  const serverItem = (over: Record<string, unknown> = {}) => ({
    account: 'me@test.com',
    id: 'a',
    status: 'scheduled',
    retryCount: 0,
    sendAt: Date.now() - 1000,
    nextRetryAt: Date.now() - 1000,
    serverId: 'srv_1',
    serverScheduled: true,
    emailData: email,
    ...over,
  });

  const statusReplies = (status: string | null) =>
    h.remoteRequest.mockImplementation(async (action: unknown) =>
      action === 'EmailStatus' ? { id: 'srv_1', status } : {},
    );

  it('never POSTs the email again once the server owns it', async () => {
    vi.useFakeTimers();
    statusReplies('sent');
    h.outbox.set('a', serverItem());

    const p = processOutbox();
    await vi.runAllTimersAsync();
    await p;

    const actions = h.remoteRequest.mock.calls.map((c) => c[0]);
    expect(actions).not.toContain('Emails');
    expect((await getOutboxItem('a'))?.status).toBe('sent');
    // The Sent copy waits for the server to confirm, so it lands now and not
    // back when the email was scheduled.
    expect(h.saveSentCopy).toHaveBeenCalled();
  });

  it('leaves an email the server has not released yet alone, and re-checks later', async () => {
    vi.useFakeTimers();
    statusReplies('queued');
    const before = Date.now();
    h.outbox.set('a', serverItem());

    const p = processOutbox();
    await vi.runAllTimersAsync();
    await p;

    const item = await getOutboxItem('a');
    expect(item?.status).toBe('scheduled');
    expect(item!.nextRetryAt as number).toBeGreaterThan(before);
    expect(h.saveSentCopy).not.toHaveBeenCalled();
  });

  it('surfaces a bounce as a failure the user can retry from scratch', async () => {
    vi.useFakeTimers();
    statusReplies('bounced');
    const item = serverItem();
    h.outbox.set('a', { ...item, emailData: { ...email, messageId: '<bounced@test.com>' } });

    const p = processOutbox();
    await vi.runAllTimersAsync();
    await p;

    // Ownership is dropped along with the dead server record, so a manual retry
    // sends a fresh copy instead of re-reading a status that will never change.
    expect(await getOutboxItem('a')).toMatchObject({
      status: 'failed',
      lastError: 'Delivery bounced',
      serverScheduled: false,
      serverId: null,
      // The server refuses a second email with the first one's Message-ID, and
      // the retry would be taken for the original and called sent.
      emailData: { messageId: expect.not.stringMatching('<bounced@test.com>') },
    });
    expect(h.saveSentCopy).not.toHaveBeenCalled();
  });

  it('holds off when the status cannot be read, rather than guessing', async () => {
    vi.useFakeTimers();
    h.remoteRequest.mockRejectedValue(Object.assign(new Error('offline'), { status: 0 }));
    h.outbox.set('a', serverItem());

    const p = processOutbox();
    await vi.runAllTimersAsync();
    const result = await p;

    expect((await getOutboxItem('a'))?.status).toBe('scheduled');
    expect(h.saveSentCopy).not.toHaveBeenCalled();
    expect(result).toMatchObject({ sent: 0, failed: 0 });
  });

  it('treats a vanished server record as delivered', async () => {
    vi.useFakeTimers();
    h.remoteRequest.mockRejectedValue(Object.assign(new Error('not found'), { status: 404 }));
    h.outbox.set('a', serverItem());

    const p = processOutbox();
    await vi.runAllTimersAsync();
    await p;

    expect((await getOutboxItem('a'))?.status).toBe('sent');
  });
});

describe('a send whose answer never came back', () => {
  const sent = { ...email, from: 'me@test.com', messageId: '<abc@test.com>' };
  const lost = () => new TypeError('Failed to fetch');
  const row = (overrides: Record<string, unknown> = {}) => ({
    account: 'me@test.com',
    id: 'a',
    status: 'pending',
    retryCount: 0,
    nextRetryAt: 0,
    emailData: sent,
    ...overrides,
  });
  const drain = async () => {
    vi.useFakeTimers();
    const p = processOutbox();
    await vi.runAllTimersAsync();
    await p;
    vi.useRealTimers();
  };
  const posts = () => h.remoteRequest.mock.calls.filter(([, , o]) => o.method === 'POST');
  /** The server: posts fail with `failure`, searches answer with `found`. */
  const serve = (failure: Error | null, found: unknown) =>
    h.remoteRequest.mockImplementation(async (_a, _p, o) => {
      if (o.method === 'POST' && failure) throw failure;
      return o.method === 'GET' ? found : {};
    });

  it.each([lost(), Object.assign(new Error('Bad gateway'), { status: 502 })])(
    'is looked up, and not posted again when the server has it (%s)',
    async (failure) => {
      serve(failure, [{ id: 'srv_1', messageId: '<abc@test.com>' }]);
      h.outbox.set('a', row());
      await drain();
      expect(await getOutboxItem('a')).toMatchObject({ status: 'pending', unconfirmed: true });

      h.outbox.set('a', { ...h.outbox.get('a'), nextRetryAt: 0 });
      await drain();
      expect(posts()).toHaveLength(1);
      expect((await getOutboxItem('a'))?.status).toBe('sent');
      expect(h.saveSentCopy).toHaveBeenCalledTimes(1);
      expect(h.remoteRequest.mock.calls[1][2].pathOverride).toBe(
        '/v1/emails?sort=-created_at&q=abc%40test.com',
      );
    },
  );

  it('is posted again when the server does not have it', async () => {
    serve(null, [{ id: 'srv_9', messageId: '<other@test.com>' }]);
    h.outbox.set('a', row({ unconfirmed: true }));
    await drain();
    expect(posts()).toHaveLength(1);
    expect((await getOutboxItem('a'))?.status).toBe('sent');
  });

  it('waits while the server cannot be asked', async () => {
    h.remoteRequest.mockRejectedValue(lost());
    h.outbox.set('a', row({ unconfirmed: true }));
    await drain();
    expect(posts()).toHaveLength(0);
    expect(await getOutboxItem('a')).toMatchObject({ status: 'pending', unconfirmed: true });
  });

  it('is not marked when the server answered that it refused it', async () => {
    serve(Object.assign(new Error('slow down'), { status: 429 }), []);
    h.outbox.set('a', row());
    await drain();
    expect(await getOutboxItem('a')).toMatchObject({ status: 'pending', unconfirmed: false });
  });

  it('is left to the user with a catch-all login, which cannot look it up', async () => {
    h.catchallHeaders.set('x@catch.test', 'Basic catchall');
    serve(lost(), []);
    h.outbox.set('a', row({ sendAs: 'x@catch.test' }));
    await drain();
    h.outbox.set('a', { ...h.outbox.get('a'), nextRetryAt: 0 });
    await drain();
    expect(h.remoteRequest).toHaveBeenCalledTimes(1);
    expect(await getOutboxItem('a')).toMatchObject({
      status: 'failed',
      lastError: UNCONFIRMED_SEND_MESSAGE,
    });

    // Retry, once the user has checked
    serve(null, []);
    h.outbox.set('a', { ...h.outbox.get('a'), status: 'pending', nextRetryAt: 0 });
    await drain();
    expect((await getOutboxItem('a'))?.status).toBe('sent');
    h.catchallHeaders.clear();
  });

  /** Presses Retry and lets the outbox run to the end. */
  const retry = async () => {
    vi.useFakeTimers();
    const p = retryOutboxItem('a');
    await vi.runAllTimersAsync();
    await p;
    vi.useRealTimers();
  };

  it.each([
    ['the outbox', () => drain()],
    ['the undo queue', () => commitHeldSend('me@test.com', 'a')],
  ])('is looked up on Retry after a quit cut it off (found by %s)', async (_who, recover) => {
    serve(null, [{ id: 'srv_1', messageId: '<abc@test.com>' }]);
    h.outbox.set('a', row({ status: 'sending', updatedAt: 1, undoHold: true }));
    await recover();
    expect(await getOutboxItem('a')).toMatchObject({
      status: 'failed',
      lastError: UNCONFIRMED_SEND_MESSAGE,
    });
    await retry();
    expect(posts()).toHaveLength(0);
    expect((await getOutboxItem('a'))?.status).toBe('sent');
  });

  it('can be retried after a quit cut it off with a catch-all login', async () => {
    h.catchallHeaders.set('x@catch.test', 'Basic catchall');
    serve(null, []);
    h.outbox.set('a', row({ status: 'sending', updatedAt: 1, sendAs: 'x@catch.test' }));
    await drain();
    expect(posts()).toHaveLength(0);
    await retry();
    expect(posts()).toHaveLength(1);
    expect((await getOutboxItem('a'))?.status).toBe('sent');
    h.catchallHeaders.clear();
  });

  it('is not looked up at once when queued: the server may still be working on it', async () => {
    serve(null, []);
    await queueEmail(sent, { unconfirmed: true });
    await drain();
    expect(h.remoteRequest).not.toHaveBeenCalled();
    expect([...h.outbox.values()][0]).toMatchObject({ status: 'pending', unconfirmed: true });
  });

  it('waits for the user when it is queued after running out of time', async () => {
    serve(null, [{ id: 'srv_1', messageId: '<abc@test.com>' }]);
    const rec = await queueEmail(sent, { unconfirmed: true, timedOut: true });
    await drain();
    expect(h.remoteRequest).not.toHaveBeenCalled();
    expect(await getOutboxItem(rec.id)).toMatchObject({
      status: 'failed',
      lastError: UNCONFIRMED_SEND_MESSAGE,
    });
    h.outbox.set('a', { ...h.outbox.get(rec.id), id: 'a' });
    h.outbox.delete(rec.id);
    await retry();
    expect(posts()).toHaveLength(0);
    expect((await getOutboxItem('a'))?.status).toBe('sent');
  });

  it('gives a message without a Message-ID one, so it can be found', async () => {
    const rec = await queueEmail({ ...email, from: 'me@test.com' }, { skipProcess: true });
    expect(rec.emailData.messageId).toMatch(/^<.+@test\.com>$/);
  });

  it('is cancelled on the server when a scheduled email turns out to be there', async () => {
    serve(Object.assign(new Error('Request timeout'), { status: 408, isClientTimeout: true }), [
      { id: 'srv_1', messageId: '<abc@test.com>' },
    ]);
    const { record } = await scheduleEmail(sent, Date.now() + 60_000);
    expect(record.unconfirmed).toBe(true);
    expect(await cancelScheduledEmail(record.id)).toEqual({ success: true });
    expect(h.remoteRequest.mock.calls.at(-1)).toMatchObject([
      'EmailCancel',
      {},
      { method: 'DELETE', pathOverride: '/v1/emails/srv_1' },
    ]);
    expect(h.outbox.size).toBe(0);
  });

  it('is not called cancelled while the server cannot be asked', async () => {
    h.remoteRequest.mockRejectedValue(lost());
    const { record } = await scheduleEmail(sent, Date.now() + 60_000);
    const result = await cancelScheduledEmail(record.id);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/may still be sent/);
    expect(h.outbox.size).toBe(1);
  });

  it('leaves a scheduled email it finds on the server to the server', async () => {
    h.remoteRequest.mockImplementation(async (_a, _p, o) => {
      if (o.pathOverride?.includes('?')) return [{ id: 'srv_1', messageId: '<abc@test.com>' }];
      return { status: 'queued' };
    });
    h.outbox.set('a', row({ status: 'scheduled', sendAt: Date.now() - 1, unconfirmed: true }));
    await drain();
    expect(posts()).toHaveLength(0);
    expect(await getOutboxItem('a')).toMatchObject({
      status: 'scheduled',
      serverId: 'srv_1',
      serverScheduled: true,
    });
  });
});

describe('cancelScheduledEmail', () => {
  it('cancels on the server before dropping the local row', async () => {
    h.remoteRequest.mockResolvedValue({});
    h.outbox.set('a', {
      account: 'me@test.com',
      id: 'a',
      status: 'scheduled',
      serverId: 'srv_1',
      serverScheduled: true,
      emailData: email,
    });

    expect(await cancelScheduledEmail('a')).toEqual({ success: true });
    expect(h.remoteRequest).toHaveBeenCalledWith(
      'EmailCancel',
      {},
      {
        method: 'DELETE',
        pathOverride: '/v1/emails/srv_1',
      },
    );
    expect(h.outbox.has('a')).toBe(false);
  });

  it('keeps the local row when the server refuses, since the email may still go out', async () => {
    h.remoteRequest.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));
    h.outbox.set('a', {
      account: 'me@test.com',
      id: 'a',
      status: 'scheduled',
      serverId: 'srv_1',
      serverScheduled: true,
      emailData: email,
    });

    expect((await cancelScheduledEmail('a')).success).toBe(false);
    expect(h.outbox.has('a')).toBe(true);
  });

  it('does not call an email cancelled that is already going out from this device', async () => {
    h.outbox.set('a', {
      account: 'me@test.com',
      id: 'a',
      emailData: email,
      status: 'sending',
      sendAt: Date.now() - 1,
    });
    expect((await cancelScheduledEmail('a')).success).toBe(false);
    expect(h.outbox.has('a')).toBe(true);

    h.outbox.set('a', {
      account: 'me@test.com',
      id: 'a',
      emailData: email,
      status: 'scheduled',
      sendAt: Date.now() + 60_000,
    });
    expect(await cancelScheduledEmail('a')).toEqual({ success: true });
    expect(h.outbox.has('a')).toBe(false);
  });

  it('drops the local row when the server no longer has the email', async () => {
    h.remoteRequest.mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }));
    h.outbox.set('a', {
      account: 'me@test.com',
      id: 'a',
      status: 'scheduled',
      serverId: 'srv_1',
      serverScheduled: true,
      emailData: email,
    });

    expect(await cancelScheduledEmail('a')).toEqual({ success: true });
    expect(h.outbox.has('a')).toBe(false);
  });
});

// An address on a domain with a saved catch-all password. That login can only
// send (the API refuses it everywhere but POST /v1/emails), so the Sent copy
// has to be filed by the account the item was composed in, and a scheduled
// send cannot be handed to the server, which would need reading back and
// cancelling later.
describe('processOutbox catch-all send', () => {
  const catchallItem = {
    account: 'me@test.com',
    id: 'c',
    status: 'pending',
    retryCount: 0,
    nextRetryAt: 0,
    sendAs: 'sales@example.com',
    emailData: { ...email, from: 'sales@example.com' },
  };

  afterEach(() => {
    h.authHeaders.clear();
    h.catchallHeaders.clear();
  });

  it('sends with the catch-all password and files Sent under the composing account', async () => {
    vi.useFakeTimers();
    h.catchallHeaders.set('sales@example.com', 'Basic catchall-creds');
    h.outbox.set('c', { ...catchallItem });

    const p = processOutbox();
    await vi.runAllTimersAsync();
    await p;

    expect(h.remoteRequest).toHaveBeenCalledWith(
      'Emails',
      expect.objectContaining({ from: 'sales@example.com' }),
      expect.objectContaining({ method: 'POST', authHeader: 'Basic catchall-creds' }),
    );
    expect(h.saveSentCopy).toHaveBeenCalledWith(
      catchallItem.emailData,
      'me@test.com',
      null,
      null,
      {},
    );
  });

  it('files the Sent copy of an undo-send hold with the login of the composing account', async () => {
    vi.useFakeTimers();
    h.catchallHeaders.set('sales@example.com', 'Basic catchall-creds');
    h.outbox.set('c', { ...catchallItem, undoHold: true });

    await commitHeldSend('me@test.com', 'c');

    expect(h.saveSentCopy).toHaveBeenCalledWith(
      catchallItem.emailData,
      'me@test.com',
      null,
      null,
      {},
    );
  });

  it('prefers a signed-in account over the catch-all password for the same address', async () => {
    vi.useFakeTimers();
    h.authHeaders.set('sales@example.com', 'Basic alias-creds');
    h.catchallHeaders.set('sales@example.com', 'Basic catchall-creds');
    h.outbox.set('c', { ...catchallItem });

    const p = processOutbox();
    await vi.runAllTimersAsync();
    await p;

    expect(h.remoteRequest).toHaveBeenCalledWith(
      'Emails',
      expect.anything(),
      expect.objectContaining({ authHeader: 'Basic alias-creds' }),
    );
    expect(h.saveSentCopy).toHaveBeenCalledWith(
      catchallItem.emailData,
      'sales@example.com',
      null,
      null,
      { authHeader: 'Basic alias-creds' },
    );
  });

  it('waits when the catch-all password was removed', async () => {
    vi.useFakeTimers();
    h.outbox.set('c', { ...catchallItem });

    const p = processOutbox();
    await vi.runAllTimersAsync();
    await p;

    expect(h.remoteRequest).not.toHaveBeenCalled();
    expect(await getOutboxItem('c')).toMatchObject({
      status: 'pending',
      lastError: expect.stringContaining('catch-all password'),
    });
  });

  it('holds an undo-send without a future Date and without sending it yet', async () => {
    const holdUntil = Date.now() + 30_000;
    const { id } = await queueEmail(email, { holdUntil, undoHold: true, skipProcess: true });

    const item = await getOutboxItem(id);
    expect(item).toMatchObject({
      status: 'pending',
      sendAt: null,
      undoHold: true,
      nextRetryAt: holdUntil,
    });
    expect(await getPendingOutbox()).toEqual([]);
    expect(h.remoteRequest).not.toHaveBeenCalled();
  });

  it('sends an undo-hold with its own account credentials when another account is active', async () => {
    h.authHeaders.set('me@test.com', 'Basic owner-creds');
    h.outbox.set('held', {
      account: 'me@test.com',
      id: 'held',
      status: 'pending',
      retryCount: 0,
      nextRetryAt: Date.now() + 30_000,
      undoHold: true,
      emailData: email,
    });
    h.activeEmail = 'other@test.com';

    const result = await commitHeldSend('me@test.com', 'held');

    expect(result.ok).toBe(true);
    expect(h.remoteRequest).toHaveBeenCalledWith(
      'Emails',
      expect.anything(),
      expect.objectContaining({ method: 'POST', authHeader: 'Basic owner-creds' }),
    );
    expect(await getOutboxItem('held', 'me@test.com')).toMatchObject({ status: 'sent' });
  });

  it('leaves a held send alone once something else has claimed it', async () => {
    h.outbox.set('held', {
      account: 'me@test.com',
      id: 'held',
      status: 'pending',
      retryCount: 0,
      nextRetryAt: Date.now() - 1,
      undoHold: true,
      emailData: email,
    });
    // Another tab claims the row right after this one has read it as pending
    const { db } = await import('../../src/utils/db');
    vi.mocked(db.outbox.get).mockImplementationOnce(async () => {
      const seen = h.outbox.get('held');
      h.outbox.set('held', { ...seen, status: 'sending', updatedAt: Date.now() });
      return seen;
    });

    const result = await commitHeldSend('me@test.com', 'held');

    // Putting it back to pending here is what posted the message twice
    expect(h.remoteRequest).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, deferred: true });
    expect(await getOutboxItem('held', 'me@test.com')).toMatchObject({ status: 'sending' });
  });

  it('posts a held send once when the processor and the undo queue reach it together', async () => {
    h.outbox.set('held', {
      account: 'me@test.com',
      id: 'held',
      status: 'pending',
      retryCount: 0,
      nextRetryAt: Date.now() - 1,
      undoHold: true,
      emailData: email,
    });
    let answer: (value: unknown) => void = () => {};
    h.remoteRequest.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );

    const viaProcessor = processOutbox();
    const viaQueue = commitHeldSend('me@test.com', 'held');
    await vi.waitFor(() => expect(h.remoteRequest).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    answer({});
    await Promise.all([viaProcessor, viaQueue]);

    expect(h.remoteRequest).toHaveBeenCalledTimes(1);
    expect(await getOutboxItem('held', 'me@test.com')).toMatchObject({ status: 'sent' });
  });

  it('stops waiting on a send that was cut off, for an account not on screen', async () => {
    h.authHeaders.set('me@test.com', 'Basic owner-creds');
    h.outbox.set('held', {
      account: 'me@test.com',
      id: 'held',
      status: 'sending',
      retryCount: 0,
      undoHold: true,
      updatedAt: Date.now() - 60 * 60 * 1000,
      emailData: email,
    });
    h.activeEmail = 'other@test.com';

    const result = await commitHeldSend('me@test.com', 'held');

    // It may have gone out before the quit, so it is not sent again
    expect(h.remoteRequest).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, permanent: true });
    expect(result.error).toMatch(/may have been sent/);
    expect(await getOutboxItem('held', 'me@test.com')).toMatchObject({ status: 'failed' });
  });

  it('keeps a scheduled catch-all send local instead of handing it to the server', async () => {
    h.catchallHeaders.set('sales@example.com', 'Basic catchall-creds');
    const sendAt = Date.now() + 60_000;

    const { record, serverScheduled } = await scheduleEmail(email, sendAt, {
      sendAs: 'sales@example.com',
    });

    expect(serverScheduled).toBe(false);
    expect(h.remoteRequest).not.toHaveBeenCalled();
    expect(record).toMatchObject({ status: 'scheduled', sendAs: 'sales@example.com', sendAt });
  });
});
