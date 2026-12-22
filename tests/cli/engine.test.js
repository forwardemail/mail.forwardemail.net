/**
 * The mail engine as the terminal client uses it (src/cli/engine.ts): the
 * real engine program (src-tauri/engine), started by the client's own code,
 * against a real IMAP and SMTP server on this machine (ImapKit,
 * scripts/mail-test-server.mjs). Also getting the program for a copy that
 * came without it, and sealing what the client saves.
 *
 * The program is built with `pnpm build:engine` or `pnpm test:engine`. On a
 * machine without it the tests that need it are skipped; on CI that is an
 * error.
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MailEngine,
  engineAssetName,
  findEngine,
  installEngine,
  keyForStorage,
  storageKey,
  terminalEngine,
} from '../../src/cli/engine';
import { FileStorage, isSealed, seal, unseal } from '../../src/cli/storage';
import { MAIL_PASSWORD, MAIL_USER, startMailServer } from '../../scripts/mail-test-server.mjs';
import { ENGINE_NAME, builtEngine } from './engine-program.js';

const name = ENGINE_NAME;

const PROGRAM = builtEngine();
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'forwardemail-engine-test-'));

let dir;
beforeEach(() => {
  dir = tempDir();
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!PROGRAM)('the engine program, started by the client', () => {
  let mail;
  let engine;
  beforeAll(async () => {
    mail = await startMailServer();
  });
  afterAll(async () => {
    await mail?.stop();
  });
  beforeEach(() => {
    engine = new MailEngine({ dataDir: dir, find: () => PROGRAM });
  });
  afterEach(() => {
    engine.stop();
  });

  const imap = (extra = {}) => ({
    host: '127.0.0.1',
    port: mail.imapTlsPort,
    security: 'tls',
    username: MAIL_USER,
    password: MAIL_PASSWORD,
    ...extra,
  });
  const failure = (promise) =>
    promise.then(
      (value) => {
        throw new Error(`worked: ${JSON.stringify(value)}`);
      },
      (error) => error,
    );

  // As the app signs in: the server is on this machine, which the user has
  // to allow, and its certificate is its own, which the user has to trust.
  async function signIn(app) {
    const refused = await failure(app.invoke('mail_test', { imap: imap() }));
    expect(refused).toMatchObject({ kind: 'local', host: '127.0.0.1', port: mail.imapTlsPort });
    expect(await app.invoke('mail_allow_local', { host: refused.host, port: refused.port })).toBe(
      true,
    );
    const untrusted = await failure(app.invoke('mail_test', { imap: imap() }));
    expect(untrusted.kind).toBe('cert');
    const settings = imap({ trustedCert: untrusted.fingerprint });
    await app.invoke('mail_test', { imap: settings });
    return { handle: await app.invoke('mail_open', { imap: settings }), settings };
  }

  const app = (confirm = () => true) =>
    terminalEngine({
      engine,
      confirm,
      install: async () => {},
      storage: new FileStorage(path.join(dir, 'local-storage.json')),
    });

  it('answers the commands of the desktop window, and errors by their kind', async () => {
    expect(await engine.invoke('mail_enabled')).toBe(true);
    expect(await failure(engine.invoke('shell', { run: 'id' }))).toMatchObject({ kind: 'engine' });
    expect(await failure(engine.invoke('mail_route', {}))).toMatchObject({ kind: 'input' });
    // Many at once: each gets its own answer.
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2 ? engine.invoke('mail_enabled') : failure(engine.invoke('nothing')),
      ),
    );
    expect(answers.map((answer) => answer === true || answer.kind)).toEqual(
      Array.from({ length: 20 }, (_, i) => (i % 2 ? true : 'engine')),
    );
  });

  it('asks the user before it connects to a server on this computer', async () => {
    const asked = [];
    const declining = app((message) => {
      asked.push(message);
      return false;
    });
    const refused = await failure(declining.invoke('mail_test', { imap: imap() }));
    expect(refused.kind).toBe('local');
    expect(
      await declining.invoke('mail_allow_local', { host: refused.host, port: refused.port }),
    ).toBe(false);
    expect(asked).toEqual([
      `127.0.0.1:${mail.imapTlsPort} is on this computer or your network. Connect to it?`,
    ]);
    // Still refused: the user said no.
    expect((await failure(declining.invoke('mail_test', { imap: imap() }))).kind).toBe('local');
  });

  it('signs in, lists folders and messages, and hands a message over as bytes', async () => {
    const terminal = app();
    const { handle } = await signIn(terminal);
    const folders = await terminal.invoke('imap_folders', { handle });
    expect(folders.map((folder) => folder.path)).toEqual(
      expect.arrayContaining(['INBOX', 'Sent', 'Trash', 'Archive']),
    );
    const page = await terminal.invoke('imap_rows', {
      handle,
      folder: 'INBOX',
      page: 1,
      limit: 50,
    });
    expect(page.rows.length).toBeGreaterThanOrEqual(3);
    // The report with a 2 MB attachment: an answer long enough to come in parts.
    const report = page.rows.find((row) =>
      Buffer.from(row.header, 'base64').toString('latin1').includes('Quarterly report'),
    );
    const bytes = await terminal.invoke('imap_raw', {
      handle,
      folder: 'INBOX',
      uid: report.uid,
      uidValidity: page.uidValidity,
    });
    expect(bytes).toBeInstanceOf(ArrayBuffer);
    expect(bytes.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    expect(Buffer.from(bytes).toString('latin1')).toContain(
      'Quarterly report with the full ledger',
    );
    // What the user allowed is kept for the next start, in the data directory.
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'local-mail-servers.json'), 'utf8'))).toEqual([
      { host: '127.0.0.1', port: mail.imapTlsPort },
    ]);
  });

  it('sends a message and tells the app when new mail arrives', async () => {
    const terminal = app();
    const { handle, settings } = await signIn(terminal);
    const news = [];
    terminal.listen((event, payload) => news.push({ event, payload }));
    await terminal.invoke('mail_watch', { handle });

    const smtp = {
      host: '127.0.0.1',
      port: mail.smtpPort,
      security: 'starttls',
      username: MAIL_USER,
      password: MAIL_PASSWORD,
      trustedCert: settings.trustedCert,
    };
    const refused = await failure(terminal.invoke('smtp_test', { smtp }));
    expect(refused.kind).toBe('local');
    await terminal.invoke('mail_allow_local', { host: refused.host, port: refused.port });
    const sender = await terminal.invoke('smtp_open', { smtp });
    await terminal.invoke('smtp_send', {
      handle: sender,
      from: 'testuser@example.org',
      recipients: ['testuser@example.org'],
      message: Buffer.from(
        'From: testuser@example.org\r\nTo: testuser@example.org\r\nSubject: From the terminal\r\n\r\nHello.\r\n',
      ).toString('base64'),
    });
    // The test server delivers what it is sent to the inbox.
    await expect
      .poll(() => news.some((item) => item.event === 'mail:changed'), { timeout: 60_000 })
      .toBe(true);
    expect(news.find((item) => item.event === 'mail:changed').payload).toMatchObject({
      handle,
      folder: 'INBOX',
    });
  });

  it('starts again after the program stopped, and says that the accounts are gone', async () => {
    const { handle } = await signIn(app());
    let closed = 0;
    engine.onClosed(() => (closed += 1));
    // A command that is waiting when the program dies gets an answer.
    const waiting = failure(engine.invoke('imap_folders', { handle }));
    engine.stop();
    expect(await waiting).toMatchObject({ kind: 'engine' });
    expect(closed).toBe(1);
    // The next command starts it again; it has forgotten the account.
    expect(await engine.invoke('mail_enabled')).toBe(true);
    expect(await failure(engine.invoke('imap_folders', { handle }))).toMatchObject({
      kind: 'handle',
    });
  });

  it('seals what the client saves with a key from the keychain, where there is one', async () => {
    const file = path.join(dir, 'local-storage.json');
    const storage = new FileStorage(file);
    storage.setItem('webmail_accounts', JSON.stringify([{ password: 'app-password-123' }]));
    storage.flush();
    expect(fs.readFileSync(file, 'utf8')).toContain('app-password-123');
    const terminal = terminalEngine({
      engine,
      confirm: () => true,
      install: async () => {},
      storage,
    });

    // This machine may have no keychain (CI on Linux has no desktop session).
    const keychain = await engine.invoke('device_key_get').then(
      () => true,
      (error) => {
        expect(error.kind).toBe('keychain');
        return false;
      },
    );
    expect(await terminal.sealStorage()).toBe(keychain);
    if (!keychain) {
      // Nothing changed, and the app keeps such an account for the session only.
      expect(storage.sealed).toBe(false);
      await expect(keyForStorage(file, engine)).resolves.toBeNull();
      return;
    }
    // Sealed at once, and on every later save.
    expect(fs.readFileSync(file, 'utf8')).not.toContain('app-password-123');
    storage.setItem('webmail_other', 'refresh-token-456');
    storage.flush();
    const saved = fs.readFileSync(file, 'utf8');
    expect(isSealed(saved)).toBe(true);
    expect(saved).not.toContain('refresh-token-456');
    // The next start reads the key from the keychain and opens the file.
    const key = await keyForStorage(file, new MailEngine({ dataDir: dir, find: () => PROGRAM }));
    const reopened = new FileStorage(file, key);
    expect(reopened.getItem('webmail_other')).toBe('refresh-token-456');
    expect(JSON.parse(reopened.getItem('webmail_accounts'))[0].password).toBe('app-password-123');
  });
});

describe('a copy without the engine program', () => {
  const missing = { FORWARDEMAIL_ENGINE: path.join(os.tmpdir(), 'no-such-engine') };

  it('finds none, says so when a mail command needs it, and starts nothing', async () => {
    expect(findEngine(dir, '1.2.3', missing)).toBeNull();
    const engine = new MailEngine({ dataDir: dir, find: () => null });
    expect(engine.present).toBe(false);
    await expect(engine.invoke('mail_enabled')).rejects.toMatchObject({
      kind: 'engine',
      message: expect.stringContaining('forwardemail engine'),
    });
  });

  it('refuses to open saved accounts sealed for it, and says how to get it', async () => {
    const file = path.join(dir, 'local-storage.json');
    fs.writeFileSync(file, seal('{"webmail_accounts":"[]"}', randomBytes(32)));
    const engine = new MailEngine({ dataDir: dir, find: () => null });
    await expect(keyForStorage(file, engine)).rejects.toThrow(/forwardemail engine/);
    // A file that is not sealed needs no key and no engine.
    fs.writeFileSync(file, '{"webmail_theme":"dark"}');
    await expect(keyForStorage(file, engine)).resolves.toBeNull();
    fs.rmSync(file);
    await expect(keyForStorage(file, engine)).resolves.toBeNull();
  });
});

describe('a standalone executable, which carries the engine', () => {
  it('writes out the engine of its version, and removes the one before it', () => {
    const sea = createRequire(import.meta.url)('node:sea');
    const isSea = vi.spyOn(sea, 'isSea').mockReturnValue(true);
    const getAsset = vi
      .spyOn(sea, 'getAsset')
      .mockImplementation(() => new TextEncoder().encode('the engine').buffer);
    try {
      findEngine(dir, '1.0.0', {});
      const found = findEngine(dir, '1.0.1', {});
      expect(found).toEqual({
        program: path.join(dir, 'engine', '1.0.1', name),
        outdated: false,
      });
      expect(fs.readFileSync(found.program, 'utf8')).toBe('the engine');
      expect(fs.readdirSync(path.join(dir, 'engine'))).toEqual(['1.0.1']);
      // A window left open across the update still uses the old one, and
      // leaves the new one where it is.
      expect(findEngine(dir, '1.0.0', {}).program).toBe(path.join(dir, 'engine', '1.0.0', name));
      expect(fs.readdirSync(path.join(dir, 'engine')).sort()).toEqual(['1.0.0', '1.0.1']);
    } finally {
      isSea.mockRestore();
      getAsset.mockRestore();
    }
  });
});

describe('the storage file when the client ends', () => {
  // The storage's own exit listener, run as the process would run it.
  function open(file) {
    const before = new Set(process.listeners('exit'));
    const storage = new FileStorage(file);
    const [end] = process.listeners('exit').filter((listener) => !before.has(listener));
    return { storage, end };
  }

  it('gets what is unsaved, and keeps what another client saved since', () => {
    const file = path.join(dir, 'local-storage.json');
    const first = open(file);
    first.storage.setItem('webmail_theme', 'dark');
    first.end();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ webmail_theme: 'dark' });

    const second = open(file);
    second.storage.setItem('webmail_theme', 'light');
    second.storage.flush();
    const saved = '{"webmail_theme":"dark","webmail_email":"me@example.com"}';
    fs.writeFileSync(file, saved);
    second.end();
    expect(fs.readFileSync(file, 'utf8')).toBe(saved);
  });
});

describe('the storage file, sealed', () => {
  it('is written sealed with the key and read back with it, and no other', () => {
    const file = path.join(dir, 'local-storage.json');
    const key = randomBytes(32);
    const storage = new FileStorage(file);
    storage.setItem('webmail_alias_auth', 'me@example.com:hunter2');
    storage.seal(key);
    const saved = fs.readFileSync(file, 'utf8');
    expect(isSealed(saved)).toBe(true);
    expect(saved).not.toContain('hunter2');
    expect(saved).not.toContain('example.com');
    // (readable by the user alone)
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o077).toBe(0);

    expect(new FileStorage(file, key).getItem('webmail_alias_auth')).toBe('me@example.com:hunter2');
    expect(() => unseal(saved, randomBytes(32))).toThrow();
    // Changed on disk: refused, not read as something else.
    const changed = JSON.parse(saved);
    const body = Object.values(changed)[0];
    body.data = Buffer.from('tampered').toString('base64');
    expect(() => unseal(JSON.stringify(changed), key)).toThrow();
  });

  it('asks the keychain for a key once, and makes one when there is none', async () => {
    // The keychain, as the engine program answers for it.
    const keychain = { value: null, calls: [] };
    const engine = {
      invoke: async (cmd, args) => {
        keychain.calls.push(cmd);
        if (cmd === 'device_key_get') return keychain.value;
        keychain.value = args.value;
        return null;
      },
    };
    expect(await storageKey(engine)).toBeNull();
    const made = await storageKey(engine, { create: true });
    expect(made).toHaveLength(32);
    expect(keychain.calls).toEqual([
      'device_key_get',
      'device_key_get',
      'device_key_set',
      'device_key_get',
    ]);
    expect((await storageKey(engine, { create: true })).equals(made)).toBe(true);

    // A keychain that takes a key and does not keep it must not be sealed with.
    const forgetful = { invoke: async () => null };
    expect(await storageKey(forgetful, { create: true })).toBeNull();
    // One that cannot be reached says why.
    const locked = {
      invoke: async () => {
        throw { kind: 'keychain', message: 'The keyring is locked' };
      },
    };
    await expect(storageKey(locked)).rejects.toThrow('The keyring is locked');
    // One that never answers does not hold the client up for ever.
    const silent = { invoke: () => new Promise(() => {}) };
    await expect(storageKey(silent, { timeoutMs: 50 })).rejects.toThrow(/did not answer/);
  });
});

// A minisign key pair, and signatures in the file format `tauri signer sign`
// writes (which the release workflow signs SHA256SUMS.txt with).
function signingKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const id = Buffer.from('0102030405060708', 'hex');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return {
    publicKey: Buffer.from(
      `untrusted comment: minisign public key\n${Buffer.concat([Buffer.from('Ed'), id, raw]).toString('base64')}\n`,
    ).toString('base64'),
    sign(data) {
      const signature = sign(null, createHash('blake2b512').update(data).digest(), privateKey);
      const comment = 'timestamp:1\tfile:SHA256SUMS.txt';
      const global = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey);
      return [
        'untrusted comment: signature from tauri secret key',
        Buffer.concat([Buffer.from('ED'), id, signature]).toString('base64'),
        `trusted comment: ${comment}`,
        global.toString('base64'),
        '',
      ].join('\n');
    },
  };
}

describe('getting the engine for a copy that came without it', () => {
  const KEY = signingKey();
  const asset = `${engineAssetName()}.gz`;
  let server;
  let routes;
  let asked;
  // Requests for GitHub go to the server below instead.
  const fetchImpl = (url, init) => {
    const { pathname } = new URL(url);
    asked.push(pathname);
    return fetch(`http://127.0.0.1:${server.address().port}${pathname}`, init);
  };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const body = routes.get(req.url);
      if (body === undefined) {
        res.statusCode = 404;
        return res.end('{}');
      }
      res.end(body);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  afterAll(() => server.close());
  beforeEach(() => {
    routes = new Map();
    asked = [];
  });

  // A release of `version` with an engine for this system, signed by `signedBy`.
  function publish(version, program, { signedBy = KEY, listed } = {}) {
    const gz = gzipSync(Buffer.from(program));
    const sums = `${listed ?? createHash('sha256').update(gz).digest('hex')}  ${asset}\n# version: ${version}\n`;
    const files = {
      [asset]: gz,
      'SHA256SUMS.txt': sums,
      'SHA256SUMS.txt.sig': signedBy.sign(Buffer.from(sums)),
    };
    for (const [file, body] of Object.entries(files)) routes.set(`/download/${file}`, body);
    routes.set(
      `/repos/forwardemail/mail.forwardemail.net/releases/tags/v${version}`,
      JSON.stringify({
        tag_name: `v${version}`,
        html_url: '',
        assets: Object.keys(files).map((file) => ({
          name: file,
          browser_download_url: `https://github.com/download/${file}`,
        })),
      }),
    );
  }

  it('downloads the engine of this version, checks it and puts it in the data directory', async () => {
    publish('1.2.3', 'the engine of 1.2.3');
    const program = await installEngine({
      dataDir: dir,
      version: '1.2.3',
      fetchImpl,
      publicKey: KEY.publicKey,
    });
    expect(program).toBe(path.join(dir, 'engine', '1.2.3', name));
    expect(fs.readFileSync(program, 'utf8')).toBe('the engine of 1.2.3');
    if (process.platform !== 'win32') expect(fs.statSync(program).mode & 0o111).not.toBe(0);
    // The release of this version, not the latest one.
    expect(asked[0]).toBe('/repos/forwardemail/mail.forwardemail.net/releases/tags/v1.2.3');
    // Found from now on, with no variable naming it.
    expect(findEngine(dir, '1.2.3', {})).toEqual({ program, outdated: false });

    // After the client is updated the engine still works, and is known to be
    // the earlier one, so the client fetches the new one.
    expect(findEngine(dir, '1.3.0', {})).toEqual({ program, outdated: true });
    publish('1.3.0', 'the engine of 1.3.0');
    const newer = await installEngine({
      dataDir: dir,
      version: '1.3.0',
      fetchImpl,
      publicKey: KEY.publicKey,
    });
    expect(findEngine(dir, '1.3.0', {})).toEqual({ program: newer, outdated: false });
    expect(fs.readdirSync(path.join(dir, 'engine'))).toEqual(['1.3.0']);
  });

  it('installs nothing that the release does not vouch for', async () => {
    const install = (publicKey = KEY.publicKey) =>
      installEngine({ dataDir: dir, version: '1.2.3', fetchImpl, publicKey });

    // (a file other than the one the signed list names)
    publish('1.2.3', 'tampered', { listed: 'f'.repeat(64) });
    await expect(install()).rejects.toThrow(/Checksum mismatch/);
    // (a list signed by someone else)
    publish('1.2.3', 'the engine', { signedBy: signingKey() });
    await expect(install()).rejects.toThrow(/not signed by Forward Email/);
    // (signed by the test's key, which is not the one the client trusts)
    publish('1.2.3', 'the engine');
    await expect(installEngine({ dataDir: dir, version: '1.2.3', fetchImpl })).rejects.toThrow(
      /not signed by Forward Email/,
    );
    // (a release with no engine for this system)
    routes.set(
      '/repos/forwardemail/mail.forwardemail.net/releases/tags/v1.2.3',
      JSON.stringify({ tag_name: 'v1.2.3', html_url: '', assets: [] }),
    );
    await expect(install()).rejects.toThrow(/no mail engine for this system/);

    expect(fs.existsSync(path.join(dir, 'engine', '1.2.3', name))).toBe(false);
    expect(findEngine(dir, '1.2.3', {})).toBeNull();
  });
});
