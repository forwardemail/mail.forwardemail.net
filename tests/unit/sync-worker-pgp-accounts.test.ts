// @vitest-environment node
/**
 * The sync worker opens a message with the keys of its own account only, and
 * tells which of the given keys a message was encrypted to.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as openpgp from 'openpgp';

type Row = Record<string, unknown>;

// Node environment: see sync-worker-pgp-signatures.test.ts
vi.hoisted(() => {
  (globalThis as Record<string, unknown>).self = globalThis;
});

const posted: Row[] = [];
const onmessage = () => (self as unknown as { onmessage: (event: unknown) => void }).onmessage;

let seq = 0;
async function run(message: Row) {
  const id = `r${++seq}`;
  onmessage()({ data: { ...message, taskId: id, requestId: id } });
  const reply = () =>
    posted.find(
      (m) => (m.taskId === id || m.requestId === id) && /Complete|Error/.test(String(m.type)),
    );
  await vi.waitFor(() => expect(reply()).toBeTruthy(), { timeout: 5000 });
  return reply() as Row;
}
const task = (t: Row) => run({ type: 'task', task: t });
const unlock = (payload: Row) => run({ type: 'request', action: 'unlockPgpKey', payload });
const makeKey = (email: string) =>
  openpgp.generateKey({
    type: 'ecc',
    curve: 'curve25519Legacy',
    userIDs: [{ email }],
    format: 'armored',
  });
const encryptTo = async (publicKey: string, wildcard = false) =>
  (await openpgp.encrypt({
    message: await openpgp.createMessage({ text: 'Content-Type: text/plain\r\n\r\nhello' }),
    encryptionKeys: await openpgp.readKey({ armoredKey: publicKey }),
    wildcard,
  })) as string;

let main: Awaited<ReturnType<typeof makeKey>>;
let other: Awaited<ReturnType<typeof makeKey>>;

beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  (self as unknown as { postMessage: (msg: Row) => void }).postMessage = (msg) => {
    posted.push(msg);
  };
  await import('../../src/workers/sync.worker.ts');
  onmessage()({
    data: {
      type: 'init',
      config: { apiBase: 'https://api.example.com', account: 'main@x.test', authHeader: 'Basic x' },
    },
  });
  [main, other] = await Promise.all([makeKey('Main@x.test'), makeKey('other@x.test')]);
  onmessage()({
    data: {
      type: 'pgpKeys',
      account: 'main@x.test',
      keys: [{ name: 'main', value: main.privateKey }],
    },
  });
}, 60_000);

describe('the keys of an account', () => {
  it('open its own mail and not that of another account', async () => {
    const raw = await encryptTo(main.publicKey);
    expect(await task({ type: 'decryptMessage', raw, account: 'main@x.test' })).toMatchObject({
      success: true,
    });
    expect(await task({ type: 'decryptMessage', raw, account: 'pen@x.test' })).toMatchObject({
      success: false,
      reason: 'no_keys',
    });
  });

  it('open it there once the key was given to that account too', async () => {
    const raw = await encryptTo(main.publicKey);
    await unlock({ keyName: 'main', keyValue: main.privateKey, account: 'pen@x.test' });
    for (const account of ['pen@x.test', 'main@x.test']) {
      expect(await task({ type: 'decryptMessage', raw, account })).toMatchObject({ success: true });
    }
  });
});

describe('describePgpKeys', () => {
  const keys = () => [main.privateKey, other.privateKey, 'not a key'];

  it('finds the key a message is for, by its encryption subkey', async () => {
    const result = await task({
      type: 'describePgpKeys',
      keys: keys(),
      raw: await encryptTo(main.publicKey),
    });
    const { fingerprint } = await openpgp
      .readKey({ armoredKey: main.publicKey })
      .then((key) => ({ fingerprint: key.getFingerprint() }));
    expect(result.keys).toEqual([
      { fingerprint, addresses: ['main@x.test'], opens: true },
      expect.objectContaining({ opens: false }),
      null,
    ]);
    expect(result.hiddenRecipients).toBe(false);
  });

  it('matches no key when the recipient is hidden', async () => {
    const result = await task({
      type: 'describePgpKeys',
      keys: keys(),
      raw: await encryptTo(main.publicKey, true),
    });
    expect((result.keys as Row[]).some((key) => key?.opens)).toBe(false);
    expect(result.hiddenRecipients).toBe(true);
  });
});
