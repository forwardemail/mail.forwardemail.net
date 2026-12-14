import { beforeEach, describe, expect, it, vi } from 'vitest';

// A message is read from its own account's server. The reader took whichever
// account was on screen when the request went out, so after a switch a
// custom server's message id and folder went to Forward Email, or another
// mailbox's message with the same UID came back.

const h = vi.hoisted(() => ({
  active: 'ben@forwardemail.net' as string | null,
  asked: [] as string[],
}));

vi.mock('../../src/utils/storage.js', () => ({
  Local: { get: vi.fn((key: string) => (key === 'email' ? h.active : null)) },
}));
vi.mock('../../src/backends/index', () => ({
  requireMailBackend: (account: string) => ({
    requestMessage: async () => {
      h.asked.push(account);
      throw new Error('stop here');
    },
  }),
}));
vi.mock('../../src/utils/db.js', () => ({ db: { messageBodies: { where: vi.fn() } } }));
vi.mock('../../src/utils/remote.js', () => ({ Remote: { request: vi.fn() } }));
vi.mock('../../src/utils/sync-worker-client.js', () => ({
  sendSyncRequest: vi.fn(),
  refreshSyncWorkerPgpKeys: vi.fn(),
  requestPgpDecryption: vi.fn(),
  unlockPgpKey: vi.fn(),
  requestParsing: vi.fn(),
}));
vi.mock('../../src/utils/perf-logger.ts', () => ({
  createPerfTracer: vi.fn(() => ({ stage: vi.fn(), end: vi.fn() })),
}));
vi.mock('../../src/utils/logger.ts', () => ({ warn: vi.fn() }));

import { mailService } from '../../src/stores/mailService';
import { accountOfMessage } from '../../src/utils/account-scope';

const ADA = 'ada@own.example';
const imapMessage = {
  id: 'imap-7-42-SU5CT1g',
  account: ADA,
  folder: 'INBOX',
};

beforeEach(() => {
  h.active = 'ben@forwardemail.net';
  h.asked = [];
});

describe('the account a message is read from', () => {
  it("is the message's own, after the user switched to another account", async () => {
    const errors: Error[] = [];
    await mailService.loadMessageDetailNetwork({
      message: imapMessage as never,
      folder: 'INBOX',
      onError: (err) => errors.push(err),
    });
    expect(h.asked).toEqual([ADA]);
  });

  it('is the account on screen for a message that does not say', () => {
    expect(accountOfMessage({ account: '' })).toBe('ben@forwardemail.net');
    expect(accountOfMessage(null)).toBe('ben@forwardemail.net');
    expect(accountOfMessage({ account: ` ${ADA} ` })).toBe(ADA);
    h.active = null;
    expect(accountOfMessage({})).toBe('default');
  });
});
