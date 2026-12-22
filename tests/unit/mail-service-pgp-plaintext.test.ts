/**
 * Decrypted PGP mail is written to the body cache only while App Lock
 * encrypts that cache (pgp-plaintext-policy.ts). The reader still shows it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  appLock: false,
  cachedBody: null as Record<string, unknown> | null,
  cachePut: vi.fn(),
  remoteRequest: vi.fn(),
  sendSyncRequest: vi.fn(),
  requestPgpDecryption: vi.fn(),
  unlockPgpKey: vi.fn(),
  local: new Map<string, string>(),
}));

vi.mock('../../src/utils/pgp-plaintext-policy', () => ({
  pgpPlaintextMayPersist: () => mocks.appLock,
}));

vi.mock('../../src/utils/db.js', () => ({
  db: {
    messageBodies: {
      where: vi.fn(() => ({
        equals: vi.fn(() => ({
          first: vi.fn(async () => mocks.cachedBody),
        })),
      })),
      put: mocks.cachePut,
    },
  },
}));

vi.mock('../../src/utils/storage.js', () => ({
  Local: {
    get: vi.fn((key: string) => mocks.local.get(key) ?? null),
    set: vi.fn((key: string, value: string) => mocks.local.set(key, value)),
    remove: vi.fn((key: string) => mocks.local.delete(key)),
  },
  Accounts: { getAll: () => [] },
}));

vi.mock('../../src/utils/remote.js', () => ({
  Remote: { request: mocks.remoteRequest },
}));

vi.mock('../../src/utils/sync-worker-client.js', () => ({
  sendSyncRequest: mocks.sendSyncRequest,
  refreshSyncWorkerPgpKeys: vi.fn(),
  requestPgpDecryption: mocks.requestPgpDecryption,
  requestPgpBlock: vi.fn(),
  requestParseDecrypted: vi.fn(),
  unlockPgpKey: mocks.unlockPgpKey,
  requestParsing: vi.fn(),
}));

vi.mock('../../src/utils/perf-logger.ts', () => ({
  createPerfTracer: vi.fn(() => ({ stage: vi.fn(), end: vi.fn() })),
}));

vi.mock('../../src/utils/logger.ts', () => ({ warn: vi.fn() }));

import { decryptRawMessage, decryptedAttachments, mailService } from '../../src/stores/mailService';

const SECRET = 'the merger closes on Friday';

// What the sync worker hands the reader for a message it decrypted
const decryptedByWorker = () => ({
  body: `<p>${SECRET}</p>`,
  textPart: SECRET,
  attachments: [],
  meta: {},
  pgp: { encrypted: true },
});

const message = (id: string) => ({
  id,
  folder: 'INBOX',
  from: 'ada@example.com',
  subject: '...',
  date: Date.UTC(2026, 10, 20, 9, 0),
  flags: [],
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.appLock = false;
  mocks.local.clear();
  mocks.local.set('email', 'reader@example.com');
  mocks.cachedBody = null;
  mocks.cachePut.mockResolvedValue(undefined);
  mocks.remoteRequest.mockRejectedValue(new Error('the worker result is enough'));
});

describe('reader cache of decrypted PGP mail', () => {
  it('shows a decrypted message without writing it to disk when App Lock is off', async () => {
    mocks.sendSyncRequest.mockResolvedValue(decryptedByWorker());
    const onBody = vi.fn();

    await mailService.loadMessageDetail(message('pgp-no-lock') as never, { onBody });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onBody).toHaveBeenCalledWith(expect.stringContaining(SECRET), expect.anything());
    expect(mocks.cachePut).not.toHaveBeenCalled();
  });

  it('caches a decrypted message while App Lock encrypts the cache', async () => {
    mocks.appLock = true;
    mocks.sendSyncRequest.mockResolvedValue(decryptedByWorker());

    await mailService.loadMessageDetail(message('pgp-with-lock') as never, { onBody: vi.fn() });

    await vi.waitFor(() =>
      expect(mocks.cachePut).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'pgp-with-lock', pgpDecrypted: true }),
      ),
    );
  });

  it('still caches mail that was never encrypted when App Lock is off', async () => {
    mocks.sendSyncRequest.mockResolvedValue({
      body: '<p>lunch at noon?</p>',
      attachments: [],
      meta: {},
    });

    await mailService.loadMessageDetail(message('plain-no-lock') as never, { onBody: vi.fn() });

    await vi.waitFor(() =>
      expect(mocks.cachePut).toHaveBeenCalledWith(expect.objectContaining({ id: 'plain-no-lock' })),
    );
  });
});

describe('a message with an attachment and no text', () => {
  const scan = { filename: 'scan.pdf', name: 'scan.pdf', size: 3, href: 'data:application/pdf,x' };

  it('opens from the cache', async () => {
    mocks.cachedBody = { body: '', attachments: [scan], attachmentsResolved: true, meta: {} };
    const onAttachments = vi.fn();
    await mailService.loadMessageDetail(message('scan-cached') as never, { onAttachments });
    expect(onAttachments).toHaveBeenCalledWith([expect.objectContaining({ filename: 'scan.pdf' })]);
    expect(mocks.sendSyncRequest).not.toHaveBeenCalled();
  });

  it('is not downloaded again after the worker fetched it', async () => {
    mocks.sendSyncRequest.mockResolvedValue({
      body: '',
      attachments: [scan],
      attachmentsResolved: true,
      meta: { nodemailer: {} },
    });
    const onAttachments = vi.fn();
    await mailService.loadMessageDetail(message('scan-worker') as never, { onAttachments });
    expect(onAttachments).toHaveBeenCalledWith([expect.objectContaining({ filename: 'scan.pdf' })]);
    expect(mocks.remoteRequest).not.toHaveBeenCalled();
  });
});

const ciphertext = (id: string) =>
  `-----BEGIN PGP MESSAGE-----\n\n${id}\n-----END PGP MESSAGE-----`;

describe('the signature on an encrypted message', () => {
  const invalid = { status: 'invalid', signers: ['ada@example.com'] };
  const statusOf = async (id: string) => {
    const onPgpStatus = vi.fn();
    await mailService.loadMessageDetail(message(id) as never, { onBody: vi.fn(), onPgpStatus });
    return onPgpStatus.mock.calls.at(-1)?.[0];
  };

  it('reaches the reader when the message is decrypted on open', async () => {
    mocks.local.set(
      'pgp_keys_reader@example.com',
      JSON.stringify([{ name: 'personal', value: 'key' }]),
    );
    mocks.cachedBody = { id: 'sig-open', raw: ciphertext('sig-open'), body: '' };
    mocks.requestPgpDecryption.mockResolvedValue({
      success: true,
      body: '<p>hi</p>',
      signed: true,
      signature: invalid,
    });
    expect(await statusOf('sig-open')).toMatchObject({ signed: true, signature: invalid });
  });

  it('reaches the reader when the sync worker decrypted it', async () => {
    mocks.sendSyncRequest.mockResolvedValue({
      ...decryptedByWorker(),
      pgp: { encrypted: true, signed: true, signature: invalid },
    });
    expect(await statusOf('sig-worker')).toMatchObject({ signed: true, signature: invalid });
  });
});

// Key names are typed by the user, so two accounts can use the same one.
describe('a key of the same name in two accounts', () => {
  const A = 'reader@example.com';
  const B = 'other@example.com';

  it("is unlocked with its own account's passphrase, which is kept", async () => {
    for (const [account, pass] of [
      [A, 'pass-a'],
      [B, 'pass-b'],
    ]) {
      mocks.local.set(
        `pgp_keys_${account}`,
        JSON.stringify([{ name: 'personal', value: `key of ${account}` }]),
      );
      mocks.local.set(`pgp_passphrases_${account}`, JSON.stringify({ personal: pass }));
    }
    mocks.requestPgpDecryption.mockResolvedValue({ success: false, reason: 'decrypt_failed' });
    mocks.unlockPgpKey.mockImplementation(async ({ keyValue, passphrase, checkOnly }) => {
      if (checkOnly) return { success: false, needsPassphrase: true };
      const right = passphrase === (keyValue === `key of ${A}` ? 'pass-a' : 'pass-b');
      return right ? { success: true } : { success: false, needsPassphrase: true };
    });

    // (A stays on screen: the second is a message opened from All inboxes)
    await decryptRawMessage(ciphertext('for-a'), { allowPrompt: false, account: A });
    await decryptRawMessage(ciphertext('for-b'), { allowPrompt: false, account: B });

    const unlocks = mocks.unlockPgpKey.mock.calls.map(([o]) => o).filter((o) => !o.checkOnly);
    expect(unlocks.map((o) => [o.keyValue, o.passphrase])).toEqual([
      [`key of ${A}`, 'pass-a'],
      [`key of ${B}`, 'pass-b'],
    ]);
    expect(JSON.parse(mocks.local.get(`pgp_passphrases_${B}`) || '{}')).toEqual({
      personal: 'pass-b',
    });
  });
});

describe('the attachments of an encrypted message', () => {
  beforeEach(() => {
    mocks.local.set(
      'pgp_keys_reader@example.com',
      JSON.stringify([{ name: 'personal', value: 'key' }]),
    );
  });

  it('are the decrypted ones, as base64', async () => {
    mocks.requestPgpDecryption.mockResolvedValue({
      success: true,
      body: '',
      attachments: [{ filename: 'report.pdf', href: 'data:application/pdf;base64,SGVsbG8=' }],
    });
    expect(await decryptedAttachments(ciphertext('files'))).toMatchObject([
      { filename: 'report.pdf', content: 'SGVsbG8=' },
    ]);
  });

  it('are an error, not an empty list, when no key opens it', async () => {
    mocks.requestPgpDecryption.mockResolvedValue({ success: false, message: 'no key' });
    mocks.unlockPgpKey.mockResolvedValue({ success: false, needsPassphrase: true });
    await expect(
      decryptedAttachments(ciphertext('locked-files'), { allowPrompt: false }),
    ).rejects.toThrow('no key');
  });
});
