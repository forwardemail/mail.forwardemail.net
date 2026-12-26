/**
 * Using a key saved in another account on this device: only when the user
 * says so, and then as a copy of the account's own.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const worker = vi.hoisted(() => ({
  describePgpKeys: vi.fn(),
  requestPgpDecryption: vi.fn(),
  refreshSyncWorkerPgpKeys: vi.fn(),
  unlockPgpKey: vi.fn(),
}));
vi.mock('../../src/utils/sync-worker-client.js', () => ({
  ...worker,
  sendSyncRequest: vi.fn(),
  requestPgpBlock: vi.fn(),
  requestParseDecrypted: vi.fn(),
  requestParsing: vi.fn(),
}));

// (nothing is cached here)
vi.mock('../../src/utils/db.js', () => {
  const none = {
    toArray: async () => [],
    first: async () => undefined,
    primaryKeys: async () => [],
  };
  const table = { where: () => ({ equals: () => none, between: () => none }) };
  return { db: { messageBodies: table, messages: table } };
});

import { Local } from '../../src/utils/storage.js';
import {
  copyPgpKey,
  otherAccountsPgpKeys,
  readPgpKeys,
  readPgpPassphrases,
  writePgpKeys,
  writePgpPassphrases,
} from '../../src/utils/pgp-local';
import {
  addPgpKeyFromAccount,
  decryptRawMessage,
  getPgpKeysVersion,
} from '../../src/stores/mailService';

const MAIN = 'main@example.com';
const PEN = 'pen@example.org';
const KEY = { name: 'Main key', value: 'ARMOR-MAIN' };
const RAW =
  'Content-Type: text/plain\n\n-----BEGIN PGP MESSAGE-----\n\nabc\n-----END PGP MESSAGE-----';
const HIDDEN = RAW.replace('abc', 'hidden');

// Which armored key opens which message, and which the worker has unlocked
let opens = 'ARMOR-MAIN';
let unlocked: Set<string>;

const prompt = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const press = async (label: string) => {
  await vi.waitFor(() => expect(prompt()).not.toBeNull());
  [...prompt()!.querySelectorAll('button')].find((b) => b.textContent === label)!.click();
};
const open = (options = {}) => decryptRawMessage(RAW, { account: PEN, ...options });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = '';
  localStorage.setItem('webmail_accounts', JSON.stringify([{ email: MAIN }, { email: PEN }]));
  Local.set('email', MAIN);
  writePgpKeys([KEY], MAIN);
  opens = 'ARMOR-MAIN';
  unlocked = new Set();
  worker.describePgpKeys.mockImplementation(async (keys: string[], raw: string) => ({
    keys: keys.map((value) => ({ fingerprint: value, addresses: [], opens: value === opens })),
    hiddenRecipients: raw.includes('hidden'),
  }));
  worker.unlockPgpKey.mockImplementation(async ({ keyValue, account, checkOnly }) => {
    if (!checkOnly) unlocked.add(`${account} ${keyValue}`);
    return { success: true, alreadyUnlocked: true, needsPassphrase: false };
  });
  worker.requestPgpDecryption.mockImplementation(async ({ account }) =>
    unlocked.has(`${account} ${opens}`)
      ? { success: true, body: 'x', plaintext: 'Content-Type: text/plain\r\n\r\nopened' }
      : { success: false, reason: 'decrypt_failed', message: 'locked' },
  );
});

describe('keys of other accounts', () => {
  it('are those of every other account signed in here, not of the account itself', () => {
    writePgpKeys([{ name: 'Pen key', value: 'ARMOR-PEN' }], PEN);
    writePgpKeys([{ name: 'gone', value: 'ARMOR-GONE' }], 'signed-out@example.com');
    expect(otherAccountsPgpKeys(PEN)).toEqual([{ account: MAIN, key: KEY }]);
    expect(otherAccountsPgpKeys(PEN.toUpperCase())).toEqual([{ account: MAIN, key: KEY }]);
  });

  it('are copied with their saved passphrase, leaving the original', () => {
    writePgpPassphrases({ [KEY.name]: 'pw' }, MAIN);
    expect(copyPgpKey({ account: MAIN, key: KEY }, PEN)).toEqual(KEY);
    expect(readPgpKeys(PEN)).toEqual([KEY]);
    expect(readPgpPassphrases(PEN)).toEqual({ [KEY.name]: 'pw' });
    expect(readPgpKeys(MAIN)).toEqual([KEY]);
  });

  it('get a name that does not take over a key or passphrase already there', () => {
    writePgpKeys([{ name: KEY.name, value: 'ARMOR-PEN' }], PEN);
    writePgpPassphrases({ [KEY.name]: 'pen-pw', [`${KEY.name} (2)`]: 'left' }, PEN);
    writePgpPassphrases({ [KEY.name]: 'pw' }, MAIN);
    expect(copyPgpKey({ account: MAIN, key: KEY }, PEN)?.name).toBe('Main key (3)');
    expect(readPgpPassphrases(PEN)).toMatchObject({
      [KEY.name]: 'pen-pw',
      'Main key (3)': 'pw',
    });
    // and a second time changes nothing
    expect(copyPgpKey({ account: MAIN, key: KEY }, PEN)?.name).toBe('Main key (3)');
    expect(readPgpKeys(PEN)).toHaveLength(2);
  });

  it('are not copied once gone from their account', () => {
    writePgpKeys([], MAIN);
    expect(copyPgpKey({ account: MAIN, key: KEY }, PEN)).toBeNull();
    expect(readPgpKeys(PEN)).toEqual([]);
  });

  it('refresh the worker and the keys version when added', async () => {
    const before = getPgpKeysVersion();
    await addPgpKeyFromAccount({ account: MAIN, key: KEY }, PEN);
    expect(getPgpKeysVersion()).toBe(before + 1);
    // the worker holds the keys of the account on screen, which has not changed
    expect(worker.refreshSyncWorkerPgpKeys).not.toHaveBeenCalled();
    Local.set('email', PEN);
    writePgpKeys([], PEN);
    await addPgpKeyFromAccount({ account: MAIN, key: KEY }, PEN);
    expect(worker.refreshSyncWorkerPgpKeys).toHaveBeenCalledOnce();
  });
});

describe('opening a message that only a key of another account opens', () => {
  it('asks, copies the key and opens it', async () => {
    const result = open();
    await vi.waitFor(() => expect(prompt()).not.toBeNull());
    expect(prompt()!.textContent).toContain(
      `You have the key for this message in ${MAIN}. Use it for ${PEN} too?`,
    );
    expect(readPgpKeys(PEN)).toEqual([]);
    await press('Use key');
    expect(await result).toContain('opened');
    expect(readPgpKeys(PEN)).toEqual([KEY]);
    expect(prompt()).toBeNull();
  });

  it('unlocks the copy with the passphrase saved for it, without another question', async () => {
    writePgpPassphrases({ [KEY.name]: 'pw' }, MAIN);
    worker.unlockPgpKey.mockImplementation(async ({ keyValue, account, passphrase }) => {
      if (passphrase !== 'pw') return { success: false, needsPassphrase: true, retryable: true };
      unlocked.add(`${account} ${keyValue}`);
      return { success: true, needsPassphrase: false };
    });
    const result = open();
    await press('Use key');
    expect(await result).toContain('opened');
    expect(readPgpPassphrases(PEN)).toEqual({ [KEY.name]: 'pw' });
  });

  it('asks once for two loads of the message', async () => {
    const both = [open(), open()];
    await press('Use key');
    for (const text of await Promise.all(both)) expect(text).toContain('opened');
    expect(prompt()).toBeNull();
    expect(readPgpKeys(PEN)).toHaveLength(1);
  });

  it('does not ask again this session after "Not now", nor for a key to be added', async () => {
    const result = open();
    await press('Not now');
    expect(await result).toBe('');
    expect(await open()).toBe('');
    expect(prompt()).toBeNull();
    expect(readPgpKeys(PEN)).toEqual([]);
  });

  it('asks as well when the account has only keys the message is not for', async () => {
    writePgpKeys([{ name: 'Pen key', value: 'ARMOR-PEN' }], PEN);
    const result = open();
    await press('Use key');
    expect(await result).toContain('opened');
    expect(readPgpKeys(PEN).map((k) => k.name)).toEqual(['Pen key', KEY.name]);
  });

  it('never asks where prompts are not allowed', async () => {
    expect(await open({ allowPrompt: false })).toBe('');
    expect(worker.describePgpKeys).not.toHaveBeenCalled();
    expect(prompt()).toBeNull();
  });

  it('does not ask when the recipient is hidden and the account has a key', async () => {
    writePgpKeys([{ name: 'Pen key', value: 'ARMOR-PEN' }], PEN);
    expect(await decryptRawMessage(HIDDEN, { account: PEN })).toBe('');
    expect(prompt()).toBeNull();
  });

  it('shows the missing-key prompt as before when no account has the key', async () => {
    opens = 'ARMOR-ELSEWHERE';
    expect(await open()).toBe('');
    expect(prompt()!.textContent).toContain('You need to add a PGP private key');
  });
});

it('does not hand one account what another decrypted', async () => {
  unlocked.add(`${MAIN} ARMOR-MAIN`);
  expect(await decryptRawMessage(RAW, { account: MAIN })).toContain('opened');
  expect(await open({ allowPrompt: false })).toBe('');
});
