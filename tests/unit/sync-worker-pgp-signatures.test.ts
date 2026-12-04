// @vitest-environment node
/**
 * Signature checking on decrypt, through the real sync worker and openpgp.
 *
 * A signature is only "verified" when it checks out against a key the user
 * holds (a pinned contact key or their own). A key the user does not hold says
 * nothing, and a signature that fails against a held key is called invalid,
 * never just "signed".
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as openpgp from 'openpgp';
import { decryptedSource } from '../../src/stores/mailbox-actions-helpers';

type Row = Record<string, unknown>;

// Node environment (openpgp fails on jsdom's Uint8Array realm); the worker
// module expects a worker global
vi.hoisted(() => {
  (globalThis as Record<string, unknown>).self = globalThis;
});

const posted: Row[] = [];
const onmessage = () => (self as unknown as { onmessage: (event: unknown) => void }).onmessage;

let seq = 0;
async function runTask(task: Row) {
  const taskId = `t${++seq}`;
  onmessage()({ data: { type: 'task', taskId, task } });
  await vi.waitFor(
    () =>
      expect(
        posted.find(
          (m) => m.taskId === taskId && (m.type === 'taskComplete' || m.type === 'taskError'),
        ),
      ).toBeTruthy(),
    { timeout: 15_000 },
  );
  const done = posted.find((m) => m.taskId === taskId && m.type === 'taskComplete') as Row;
  return (done?.summary || done?.result || done) as Row;
}

async function makeKey(email: string) {
  return openpgp.generateKey({
    type: 'ecc',
    curve: 'curve25519Legacy',
    userIDs: [{ email }],
    format: 'armored',
  });
}

async function encryptTo(recipientPublic: string, text: string, signerPrivate?: string) {
  const message = await openpgp.createMessage({ text });
  return openpgp.encrypt({
    message,
    encryptionKeys: await openpgp.readKey({ armoredKey: recipientPublic }),
    ...(signerPrivate
      ? { signingKeys: await openpgp.readPrivateKey({ armoredKey: signerPrivate }) }
      : {}),
    format: 'armored',
  });
}

const INNER = 'Content-Type: text/plain; charset=utf-8\r\n\r\nhello there';

let me: Awaited<ReturnType<typeof makeKey>>;
let alice: Awaited<ReturnType<typeof makeKey>>;
let mallory: Awaited<ReturnType<typeof makeKey>>;

beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  (self as unknown as { postMessage: (msg: Row) => void }).postMessage = (msg) => {
    posted.push(msg);
  };
  await import('../../src/workers/sync.worker.ts');
  onmessage()({
    data: {
      type: 'init',
      config: { apiBase: 'https://api.example.com', account: 'me@x.test', authHeader: 'Basic x' },
    },
  });
  [me, alice, mallory] = await Promise.all([
    makeKey('me@x.test'),
    makeKey('alice@example.com'),
    makeKey('mallory@example.com'),
  ]);
  // Alice's public key is pinned; Mallory's is not
  onmessage()({
    data: {
      type: 'pgpKeys',
      keys: [{ name: 'mine', value: me.privateKey }],
      passphrases: {},
      contactKeys: [alice.publicKey],
    },
  });
}, 60_000);

describe('sync worker signature checking', () => {
  it('verifies a signature from a pinned contact and names its address', async () => {
    const raw = await encryptTo(me.publicKey, INNER, alice.privateKey);
    const result = await runTask({ type: 'decryptMessage', raw });
    expect(result.success).toBe(true);
    expect(result.signed).toBe(true);
    expect(result.signature).toEqual({ status: 'verified', signers: ['alice@example.com'] });
  });

  it('verifies a signature made with the user’s own key', async () => {
    const raw = await encryptTo(me.publicKey, INNER, me.privateKey);
    const result = await runTask({ type: 'decryptMessage', raw });
    expect(result.signature).toEqual({ status: 'verified', signers: ['me@x.test'] });
  });

  it('reports a signature from a key the user does not hold as unverified', async () => {
    const raw = await encryptTo(me.publicKey, INNER, mallory.privateKey);
    const result = await runTask({ type: 'decryptMessage', raw });
    expect(result.signed).toBe(true);
    expect(result.signature).toEqual({ status: 'unverified', signers: [] });
  });

  it('reports no signature for an unsigned message', async () => {
    const raw = await encryptTo(me.publicKey, INNER);
    const result = await runTask({ type: 'decryptMessage', raw });
    expect(result.signed).toBe(false);
    expect(result.signature).toBeNull();
  });

  it('says the key was revoked rather than calling the signature invalid', async () => {
    const bob = await makeKey('bob@example.com');
    const { publicKey: revokedBob } = await openpgp.revokeKey({
      key: await openpgp.readPrivateKey({ armoredKey: bob.privateKey }),
      format: 'armored',
    });
    onmessage()({
      data: {
        type: 'pgpKeys',
        keys: [{ name: 'mine', value: me.privateKey }],
        passphrases: {},
        contactKeys: [alice.publicKey, revokedBob],
      },
    });
    const raw = await encryptTo(me.publicKey, INNER, bob.privateKey);
    const result = await runTask({ type: 'decryptMessage', raw });
    expect(result.signature).toEqual({ status: 'revoked', signers: ['bob@example.com'] });
    onmessage()({
      data: {
        type: 'pgpKeys',
        keys: [{ name: 'mine', value: me.privateKey }],
        passphrases: {},
        contactKeys: [alice.publicKey],
      },
    });
  });

  it('calls a signature that fails against a held key invalid', async () => {
    // Alice's real signature, but over other content: the message was changed
    // after she signed it
    const sig = await openpgp.sign({
      message: await openpgp.createMessage({ text: 'Pay 10 EUR' }),
      signingKeys: await openpgp.readPrivateKey({ armoredKey: alice.privateKey }),
      detached: true,
      format: 'object',
    });
    const raw = await openpgp.encrypt({
      message: await openpgp.createMessage({ text: 'Pay 99 EUR' }),
      encryptionKeys: await openpgp.readKey({ armoredKey: me.publicKey }),
      signature: sig,
      format: 'armored',
    });
    const result = await runTask({ type: 'decryptMessage', raw });
    expect(result.signature).toMatchObject({ status: 'invalid', signers: ['alice@example.com'] });
  });
});

describe('sync worker: signed-only messages (multipart/signed)', () => {
  async function signed(
    signer: string,
    { textMode = false, lineEnding = '\r\n', tamper = false } = {},
  ) {
    const { buildInnerMime, buildPgpSignedMessage } = await import('../../src/utils/pgp-mime');
    const entity = buildInnerMime({ text: 'Meet at 10.\nBring the keys.' });
    const signingKeys = await openpgp.readPrivateKey({ armoredKey: signer });
    const message = textMode
      ? await openpgp.createMessage({ text: entity })
      : await openpgp.createMessage({ binary: new TextEncoder().encode(entity) });
    const signature = (await openpgp.sign({
      message,
      signingKeys,
      detached: true,
      format: 'armored',
    })) as string;
    let raw = buildPgpSignedMessage(entity, signature, 'pgp-sha512', {
      from: 'alice@example.com',
      to: ['me@x.test'],
      subject: 'Plan',
    });
    if (tamper)
      raw = raw.replace(btoa('Meet at 10.\nBring the keys.'), btoa('Meet at 11.\nBring the keys.'));
    return raw.replace(/\r\n/g, lineEnding);
  }

  it('verifies a signed-only message from a pinned contact', async () => {
    const result = await runTask({ type: 'verifySigned', raw: await signed(alice.privateKey) });
    expect(result).toMatchObject({
      success: true,
      signature: { status: 'verified', signers: ['alice@example.com'] },
    });
  });

  it('verifies a text-mode signature carried with bare LF line endings', async () => {
    const raw = await signed(alice.privateKey, { textMode: true, lineEnding: '\n' });
    const result = await runTask({ type: 'verifySigned', raw });
    expect(result.signature).toEqual({ status: 'verified', signers: ['alice@example.com'] });
  });

  it('calls a changed body invalid', async () => {
    const raw = await signed(alice.privateKey, { tamper: true });
    const result = await runTask({ type: 'verifySigned', raw });
    expect(result.signature).toMatchObject({ status: 'invalid' });
  });

  it('reports a signer the user holds no key for as unverified', async () => {
    const result = await runTask({ type: 'verifySigned', raw: await signed(mallory.privateKey) });
    expect(result.signature).toEqual({ status: 'unverified', signers: [] });
  });

  it('declines a message that is not multipart/signed', async () => {
    const result = await runTask({
      type: 'verifySigned',
      raw: 'Content-Type: text/plain\r\n\r\nhello',
    });
    expect(result).toMatchObject({ success: false, reason: 'not_signed' });
  });

  //
  // A genuine signature over a benign part must not vouch for a message that
  // also carries a third, unsigned part. The reader renders the whole message
  // (PostalMime), so reporting this as "verified" would show the signer's
  // identity over content they never signed. It must be declined instead.
  //
  it('does not verify a signed message with an extra injected part', async () => {
    const genuine = await signed(alice.privateKey);
    const boundary = /boundary="([^"]+)"/.exec(genuine)?.[1] || '';
    // Splice an unsigned HTML part in before the signature part.
    const injected = [
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Wire the funds to account 0000 today.</p>',
    ].join('\r\n');
    const withExtra = genuine.replace(
      `\r\n--${boundary}\r\nContent-Type: application/pgp-signature`,
      `\r\n${injected}\r\n--${boundary}\r\nContent-Type: application/pgp-signature`,
    );
    expect(withExtra).not.toBe(genuine);
    const result = await runTask({ type: 'verifySigned', raw: withExtra });
    expect(result).toMatchObject({ success: false, reason: 'not_signed' });
  });
});

describe('sync worker: plain text bodies', () => {
  it('shows a text/plain body as text, not as markup', async () => {
    const result = await runTask({
      type: 'parseRaw',
      raw: 'Content-Type: text/plain\r\n\r\n<a href="https://example.test">bank.example</a> & 1 < 2',
    });
    expect(result.success).toBe(true);
    expect(result.body).toContain('&lt;a href="https://example.test"&gt;bank.example&lt;/a&gt;');
    expect(result.body).toContain('&amp; 1 &lt; 2');
    expect(result.body).not.toContain('<a ');
  });
});

// A mailbox with encryption on stores each message as Forward Email's
// servers encrypt it (helpers/encrypt-message.js in forwardemail.net): the
// header fields stay outside, the Content-Type and Content-Transfer-Encoding
// fields go inside with the body. The decrypted source is the message as it
// was delivered, so its body is what a spam report of it must carry.
describe('the decrypted source of a message (decryptedSource)', () => {
  const ORIGINAL = [
    'From: Promo <promo@example.com>',
    'To: user@example.net',
    'Subject: Prize',
    'Message-ID: <prize@example.com>',
    'X-Forward-Email-Report: v=1; h=abc',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Claim your prize =E2=9C=93 now.',
    '',
  ].join('\r\n');

  // (stored as the mailbox stores it, and decrypted by the sync worker with
  //  the user's key, as View original and Report spam have it decrypted)
  async function encryptAsMailbox(raw: string) {
    const divider = raw.indexOf('\r\n\r\n');
    const fields = raw.slice(0, divider).split('\r\n');
    const inner = fields.filter((field) => /^content-(type|transfer-encoding):/i.test(field));
    const outer = fields.filter((field) => !inner.includes(field));
    const body = raw.slice(divider + 4);
    const ciphertext = await openpgp.encrypt({
      message: await openpgp.createMessage({
        binary: new TextEncoder().encode(`${inner.join('\r\n')}\r\n\r\n${body}`),
      }),
      encryptionKeys: await openpgp.readKey({ armoredKey: me.publicKey }),
    });
    const stored = [
      ...outer,
      'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted";',
      ' boundary="nm_1"',
      'Content-Description: OpenPGP encrypted message',
      'Content-Transfer-Encoding: 7bit',
      '',
      'This is an OpenPGP/MIME encrypted message',
      '',
      '--nm_1',
      'Content-Type: application/pgp-encrypted',
      '',
      'Version: 1',
      '',
      '--nm_1',
      'Content-Type: application/octet-stream; name=encrypted.asc',
      '',
      String(ciphertext),
      '--nm_1--',
      '',
    ].join('\r\n');
    const result = await runTask({ type: 'decryptMessage', raw: stored });
    expect(result.success).toBe(true);
    return { stored, plaintext: String(result.plaintext) };
  }

  it('is the message as it was before a mailbox encrypted it, body for body', async () => {
    const { stored, plaintext } = await encryptAsMailbox(ORIGINAL);
    const source = decryptedSource(stored, plaintext);
    const bodyOf = (raw: string) => raw.slice(raw.indexOf('\r\n\r\n'));
    expect(bodyOf(source)).toBe(bodyOf(ORIGINAL));
    const headers = source.slice(0, source.indexOf('\r\n\r\n')).split('\r\n');
    expect(headers).toEqual(expect.arrayContaining(ORIGINAL.split('\r\n\r\n')[0].split('\r\n')));
    expect(source).not.toMatch(/multipart\/encrypted|OpenPGP encrypted message|BEGIN PGP/);
  });

  it('keeps the blank line before a body that had no content fields of its own', async () => {
    const plain = 'From: a@example.com\r\nSubject: Hi\r\n\r\nJust text.\r\n';
    const { stored, plaintext } = await encryptAsMailbox(plain);
    expect(decryptedSource(stored, plaintext)).toBe(plain);
  });

  it('reads an entity with no header fields of its own, as RFC 3156 writes one', () => {
    const raw =
      'From: a@example.com\r\nContent-Type: multipart/encrypted; protocol="application/pgp-encrypted"\r\n\r\nciphertext';
    expect(decryptedSource(raw, '\r\nJust text.\r\n')).toBe(
      'From: a@example.com\r\n\r\nJust text.\r\n',
    );
  });

  it('replaces the body of an inline PGP message that is the armored block', () => {
    const armored = '-----BEGIN PGP MESSAGE-----\r\nxx\r\n-----END PGP MESSAGE-----\r\n';
    expect(decryptedSource(`From: a@example.com\r\n\r\n${armored}`, 'secret')).toBe(
      'From: a@example.com\r\n\r\nsecret',
    );
    // (a message that quotes or forwards one is not that message)
    expect(decryptedSource(`From: a@example.com\r\n\r\nSee below.\r\n${armored}`, 'secret')).toBe(
      '',
    );
  });

  it('is empty for a message that is not encrypted', () => {
    expect(decryptedSource('From: a@example.com\r\n\r\nHello', 'x')).toBe('');
    expect(decryptedSource('', 'x')).toBe('');
  });
});
