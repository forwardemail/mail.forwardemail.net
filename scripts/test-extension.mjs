#!/usr/bin/env node
/**
 * The browser extension, end to end: a real Chromium with the extension
 * loaded, the app's own program as the mail engine it starts (native
 * messaging), and a real IMAP and SMTP server (ImapKit,
 * mail-test-server.mjs).
 *
 * A page on localhost speaks to the extension exactly as the webmail does
 * (extension/protocol.ts), and everything it gets back came from the mail
 * server through the engine.
 *
 *   pnpm test:extension
 *
 * Builds the extension and a debug build of the app first when they are
 * not there. Linux and macOS; the test profile is thrown away afterwards.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { MAIL_PASSWORD, MAIL_USER, startMailServer } from './mail-test-server.mjs';
import { DAV_PASSWORD, DAV_USER, startDavServer } from './dav-test-server.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// A development build has a folder of its own (WXT adds "-dev"), apart from
// the release build that `pnpm extension:zip` leaves in chrome-mv3.
const extension = path.join(root, 'dist-extension', 'chrome-mv3-dev');
// The longest any one request to the extension may take. Without a limit, a
// request nothing answers leaves the whole run waiting until CI cancels it.
const CALL_TIMEOUT = 60_000;
const program = path.join(
  root,
  'src-tauri',
  'target',
  'debug',
  process.platform === 'win32' ? 'forwardemail-desktop.exe' : 'forwardemail-desktop',
);
const HOST_NAME = 'net.forwardemail.mail';
const EXTENSION_ID = 'efabmafhppaiemldgjfnamjelepgjeca';

const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
// Always built afresh: it takes a second.
run('pnpm', ['extension:build']);
// Chromium starts without a word when the folder it is told to load is not
// an extension, so say so here.
if (!existsSync(path.join(extension, 'manifest.json'))) {
  console.error(`\nNo extension at ${extension}: pnpm extension:build did not put one there.`);
  process.exit(1);
}
// The webmail itself, for the part of the test that signs in through its form.
if (!existsSync(path.join(root, 'dist', 'assets')) || process.env.FE_EXTENSION_REBUILD) {
  run('pnpm', ['build']);
}
if (!existsSync(program) || process.env.FE_EXTENSION_REBUILD) {
  run('cargo', ['build'], path.join(root, 'src-tauri'));
}

/** A profile whose browser knows where the engine is (or, with `engine: false`, does not). */
function profile({ engine = true } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fe-extension-'));
  if (engine) {
    // The test mail server is on this machine, which the engine refuses
    // unless the user allowed it. A debug build takes the allowance from
    // this variable, as the desktop app's own end-to-end tests do.
    const starter = path.join(dir, 'engine.sh');
    // (in single quotes, with any quote in the path written the shell's way)
    const quoted = `'${program.replaceAll("'", `'\\''`)}'`;
    writeFileSync(starter, `#!/bin/sh\nFE_E2E_LOCAL_MAIL_HOSTS=127.0.0.1 exec ${quoted} "$@"\n`);
    chmodSync(starter, 0o755);
    const hosts = path.join(dir, 'NativeMessagingHosts');
    mkdirSync(hosts);
    writeFileSync(
      path.join(hosts, `${HOST_NAME}.json`),
      JSON.stringify({
        name: HOST_NAME,
        description: 'Forward Email mail engine (test)',
        path: starter,
        type: 'stdio',
        allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
      }),
    );
  }
  return dir;
}

async function browser(dir) {
  return chromium.launchPersistentContext(dir, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
}

/** In the page: speak to the extension the way the webmail does. */
const PAGE_SCRIPT = `
  window.fe = (() => {
    const waiting = new Map();
    const parts = new Map();
    const stats = { parted: 0, events: [], closed: 0 };
    let next = 1;
    const settle = (message) => {
      if (message.closed) { stats.closed += 1; return; }
      if (message.event) { stats.events.push(message); return; }
      if ('part' in message) {
        const got = parts.get(message.id) || [];
        got[message.part] = message.data;
        parts.set(message.id, got);
        if (message.part < message.of - 1) return;
        parts.delete(message.id);
        stats.parted += 1;
        return settle(JSON.parse(got.join('')));
      }
      const asked = waiting.get(message.id);
      if (!asked) return;
      waiting.delete(message.id);
      asked(message);
    };
    addEventListener('message', (event) => {
      if (event.source !== window || event.data?.channel !== 'fe-mail:from-extension') return;
      settle(event.data.message);
    });
    const call = (cmd, args = {}, { partChars } = {}) =>
      new Promise((resolve) => {
        const id = next++;
        waiting.set(id, resolve);
        const text = JSON.stringify({ cmd, args });
        const send = (message) =>
          window.postMessage({ channel: 'fe-mail:to-extension', message }, location.origin);
        if (!partChars || text.length <= partChars) return send({ id, cmd, args });
        const of = Math.ceil(text.length / partChars);
        for (let part = 0; part < of; part += 1) {
          send({ id, part, of, data: text.slice(part * partChars, (part + 1) * partChars) });
        }
      });
    return { call, stats };
  })();
`;

const page = `<!doctype html><meta charset="utf-8"><title>webmail stand-in</title>
<iframe id="email" sandbox="allow-scripts" srcdoc="<script>
  // What a hostile email would try: ask the extension for the engine.
  parent.postMessage({ channel: 'fe-mail:to-extension', message: { id: 999, cmd: 'mail_enabled', args: {} } }, '*');
  window.postMessage({ channel: 'fe-mail:to-extension', message: { id: 998, cmd: 'mail_enabled', args: {} } }, '*');
</script>"></iframe>
<script>${PAGE_SCRIPT}</script>`;

const web = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(page);
});
await new Promise((resolve) => web.listen(0, '0.0.0.0', resolve));
const webPort = web.address().port;
const mail = await startMailServer();
const calendars = await startDavServer();

const cleanup = [];
let failed = 0;
const test = async (name, body) => {
  try {
    await body();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name}\n${err?.stack || err}`);
  }
};

try {
  const dir = profile();
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const context = await browser(dir);
  cleanup.push(() => context.close());
  const tab = await context.newPage();
  await tab.goto(`http://localhost:${webPort}/`);
  const call = async (cmd, args, options) => {
    let timer;
    try {
      return await Promise.race([
        tab.evaluate(([c, a, o]) => window.fe.call(c, a, o), [cmd, args ?? {}, options ?? {}]),
        new Promise((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error(`${cmd}: no answer from the extension in ${CALL_TIMEOUT / 1000}s`)),
            CALL_TIMEOUT,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const stats = () => tab.evaluate(() => window.fe.stats);
  const ok = async (cmd, args, options) => {
    const reply = await call(cmd, args, options);
    assert.equal(reply.ok, true, `${cmd}: ${JSON.stringify(reply.error)}`);
    return reply.result;
  };
  const refused = async (cmd, args) => {
    const reply = await call(cmd, args);
    assert.equal(reply.ok, false, `${cmd} should have been refused`);
    return reply.error;
  };

  const imap = {
    host: '127.0.0.1',
    port: mail.imapTlsPort,
    security: 'tls',
    username: MAIL_USER,
    password: MAIL_PASSWORD,
  };
  let handle = '';

  console.log('\nThe extension, the engine and a mail server');

  await test('says it is there before the page scripts run, and the engine answers', async () => {
    const version = await tab.evaluate(() => document.documentElement.dataset.feMailExtension);
    assert.match(String(version), /^\d+\.\d+\.\d+/, 'the extension did not mark the page');
    assert.equal(await ok('mail_enabled'), true);
  });
  // Every test after this one speaks to the extension.
  if (failed)
    throw new Error('The extension is not running in the browser, so nothing else can be tested.');

  await test('a certificate the computer does not trust is refused, with its fingerprint', async () => {
    const error = await refused('mail_test', { imap });
    assert.equal(error.kind, 'cert');
    assert.match(error.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    imap.trustedCert = error.fingerprint;
    await ok('mail_test', { imap });
  });

  await test('a wrong password is an auth error, and the password is not in it', async () => {
    const error = await refused('mail_test', { imap: { ...imap, password: 'not-the-password' } });
    assert.equal(error.kind, 'auth');
    assert.ok(!JSON.stringify(error).includes('not-the-password'));
  });

  await test('signs in and lists the folders with their counts', async () => {
    handle = await ok('mail_open', { imap });
    assert.match(handle, /^mail-/);
    const folders = await ok('imap_folders', { handle });
    const inbox = folders.find((f) => f.path === 'INBOX');
    assert.equal(inbox.total, 3);
    assert.equal(inbox.unseen, 2);
    assert.equal(folders.find((f) => f.path === 'Sent').specialUse, 'sent');
  });

  let rows = [];
  await test('reads a page of the inbox, newest first', async () => {
    const result = await ok('imap_rows', { handle, folder: 'INBOX', page: 1, limit: 50 });
    rows = result.rows;
    assert.equal(rows.length, 3);
    assert.ok(rows[0].uid > rows[1].uid);
    assert.match(atob(rows[0].header), /Subject:/i);
  });

  await test('a message larger than one browser message arrives whole, in parts', async () => {
    const before = (await stats()).parted;
    const sizes = rows.map((row) => row.size);
    const largest = rows.find((row) => row.size === Math.max(...sizes));
    assert.ok(largest.size > 1024 * 1024, `the test mailbox has a large message (${sizes})`);
    const raw = await ok('imap_raw', { handle, folder: 'INBOX', uid: largest.uid });
    const length = await tab.evaluate((b64) => atob(b64).length, raw.$bytes);
    assert.equal(length, largest.size);
    assert.ok((await stats()).parted > before, 'the answer came in parts');
  });

  await test('a request sent in parts is joined before it reaches the engine', async () => {
    const body = 'x'.repeat(200_000);
    const message = `From: a@example.org\r\nTo: b@example.org\r\nSubject: In parts\r\nMessage-ID: <parts.1@example.org>\r\n\r\n${body}\r\n`;
    const located = await ok(
      'imap_append',
      { handle, folder: 'Drafts', flags: ['\\Draft'], message: btoa(message) },
      { partChars: 50_000 },
    );
    assert.ok(located.uid > 0);
    const raw = await ok('imap_raw', { handle, folder: 'Drafts', uid: located.uid });
    assert.equal(atob(raw.$bytes).length, message.length);
  });

  await test('changes flags, moves and deletes', async () => {
    const uid = rows[rows.length - 1].uid;
    await ok('imap_store_many', {
      handle,
      folder: 'INBOX',
      uids: [uid],
      add: ['\\Seen'],
      remove: [],
    });
    const row = await ok('imap_row', { handle, folder: 'INBOX', uid });
    assert.ok(row.flags.includes('\\Seen'));
    const moved = await ok('imap_move_many', {
      handle,
      folder: 'INBOX',
      uids: [uid],
      destination: 'Archive',
    });
    assert.equal(moved.length, 1);
    assert.equal((await ok('imap_status', { handle, folder: 'INBOX' })).total, 2);
    await ok('imap_delete', { handle, folder: 'Archive', uid: moved[0].located.uid });
  });

  await test('hears about new mail while watching the inbox', async () => {
    await ok('mail_watch', { handle });
    // The watcher signs in on its own connection, then parks on the inbox,
    // and only then hears of changes. A flag change every second, until one
    // is heard, does not depend on how long that takes.
    const uid = rows[0].uid;
    for (let i = 0; i < 20 && !(await stats()).events.length; i += 1) {
      const change =
        i % 2 ? { add: [], remove: ['\\Flagged'] } : { add: ['\\Flagged'], remove: [] };
      await ok('imap_store_many', { handle, folder: 'INBOX', uids: [uid], ...change });
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    const message =
      'From: zoe@example.net\r\nTo: testuser@example.org\r\nSubject: Just in\r\nMessage-ID: <new.1@example.net>\r\n\r\nHello\r\n';
    await ok('imap_append', { handle, folder: 'INBOX', flags: [], message: btoa(message) });
    await tab.waitForFunction(
      () => window.fe.stats.events.some((e) => e.payload.flagsOnly === false),
      null,
      { timeout: 15_000 },
    );
    const news = (await stats()).events.find((e) => e.payload.flagsOnly === false);
    assert.equal(news.event, 'mail:changed');
    assert.equal(news.payload.handle, handle);
    assert.equal(news.payload.folder, 'INBOX');
  });

  await test('sends a message through the SMTP server', async () => {
    const smtp = {
      host: '127.0.0.1',
      port: mail.smtpPort,
      security: 'starttls',
      username: MAIL_USER,
      password: MAIL_PASSWORD,
    };
    const error = await refused('smtp_test', { smtp });
    assert.equal(error.kind, 'cert');
    smtp.trustedCert = error.fingerprint;
    await ok('smtp_test', { smtp });
    const sender = await ok('smtp_open', { smtp });
    const message =
      'From: testuser@example.org\r\nTo: bob@example.com\r\nSubject: Sent from a browser\r\nMessage-ID: <sent.1@example.org>\r\n\r\n.A line that starts with a dot\r\n';
    await ok('smtp_send', {
      handle: sender,
      from: 'testuser@example.org',
      recipients: ['bob@example.com'],
      message: btoa(message),
    });
    const bad = await refused('smtp_send', {
      handle: sender,
      from: 'testuser@example.org',
      recipients: ['bob@example.com>\r\nRCPT TO:<eve@example.com'],
      message: btoa(message),
    });
    assert.equal(bad.kind, 'recipient');
  });

  await test('finds the calendars on a CalDAV server from its host alone, and saves and reads an event', async () => {
    const dav = {
      url: `https://127.0.0.1:${calendars.port}`,
      username: DAV_USER,
      password: DAV_PASSWORD,
    };
    const untrusted = await refused('dav_test', { dav });
    assert.equal(untrusted.kind, 'cert');
    dav.trustedCert = untrusted.fingerprint;
    const found = await ok('dav_test', { dav });
    assert.equal(found.calendars, true);
    assert.ok(found.calendarHome, 'discovery found where the calendars are');

    const opened = await ok('dav_open', { dav, kind: 'calendar' });
    const collections = await ok('dav_collections', { handle: opened.handle, kind: 'calendar' });
    assert.ok(collections.length > 0);
    const calendar = collections[0];
    assert.ok(calendar.href.startsWith(found.calendarHome));

    const uid = `extension-test-${Date.now()}`;
    const href = `${calendar.href}${uid}.ics`;
    const event = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Forward Email//extension test//EN',
      'BEGIN:VEVENT',
      `UID:${uid}`,
      'DTSTAMP:20261215T120000Z',
      'DTSTART:20261216T090000Z',
      'DTEND:20261216T100000Z',
      'SUMMARY:Made in a browser',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    await ok('dav_put', { handle: opened.handle, kind: 'calendar', href, data: event, etag: null });
    const [read] = await ok('dav_get', {
      handle: opened.handle,
      kind: 'calendar',
      collection: calendar.href,
      hrefs: [href],
    });
    assert.match(JSON.stringify(read), /Made in a browser/);

    // Nothing outside the account's own calendars can be asked for.
    const outside = await refused('dav_get', {
      handle: opened.handle,
      kind: 'calendar',
      collection: calendar.href,
      hrefs: [`${found.calendarHome}%2e%2e/other/x.ics`],
    });
    assert.equal(outside.kind, 'input');
    const wrong = await refused('dav_test', { dav: { ...dav, password: 'not-the-password' } });
    assert.equal(wrong.kind, 'auth');
    await ok('dav_close', { handle: opened.handle });
  });

  // The webmail asks this to tell whether to point the user to a newer
  // download (an extension loaded from a folder, as here) or leave the
  // update to the browser's store.
  await test('says its version and how it gets a newer one, without the engine', async () => {
    const info = await ok('extension_info');
    const version = await tab.evaluate(() => document.documentElement.dataset.feMailExtension);
    assert.equal(info.version, version);
    assert.equal(info.updates, 'manual', 'loaded from a folder: no store updates it');
    assert.equal(info.ready, null);
    // No update is waiting, and nothing restarts: the engine still has the account.
    const asked = await ok('extension_update');
    assert.ok(typeof asked === 'string' && asked !== 'restarting', String(asked));
    assert.equal(await ok('mail_enabled'), true);
  });

  await test('what is not a mail command is refused', async () => {
    assert.equal((await refused('shell', { run: 'id' })).kind, 'engine');
    assert.equal(
      (await refused('imap_rows', { handle: 'mail-nope', folder: 'INBOX', page: 1, limit: 5 }))
        .kind,
      'handle',
    );
  });

  await test('a server on this computer is allowed only by the user, in a window of the extension', async () => {
    const question = async (start) => {
      const [asked, pending] = await Promise.all([context.waitForEvent('page'), start()]);
      await asked.waitForSelector('#allow');
      return { asked, pending };
    };
    // The page cannot switch the block off, nor say yes for the user.
    const local = { ...imap, host: 'localhost', allowLocal: true };
    assert.equal((await refused('mail_test', { imap: local })).kind, 'local');
    const forged = await refused('approve_local', { host: 'localhost', port: imap.port });
    assert.equal(forged.kind, 'forbidden');

    // The user says no: still refused, and not asked again straight away.
    const allow = (port) => call('mail_allow_local', { host: 'localhost', port });
    const no = await question(async () => ({ answer: allow(imap.port) }));
    assert.match(
      await no.asked.locator('#server').innerText(),
      new RegExp(`^localhost:${imap.port}$`),
    );
    assert.match(await no.asked.locator('#asked').innerText(), /http:\/\/localhost/);
    await no.asked.click('#deny');
    assert.equal((await no.pending.answer).result, false);
    assert.equal((await allow(imap.port)).result, false);
    assert.equal((await refused('mail_test', { imap: local })).kind, 'local');

    // The user says yes, for another server: that one is reached and signs
    // in, the first one still is not.
    const smtp = { ...imap, host: 'localhost', port: mail.smtpPort, security: 'starttls' };
    assert.equal((await refused('smtp_test', { smtp })).kind, 'local');
    const yes = await question(async () => ({ answer: allow(mail.smtpPort) }));
    await yes.asked.click('#allow');
    assert.equal((await yes.pending.answer).result, true);
    await ok('smtp_test', { smtp });
    assert.equal((await refused('mail_test', { imap: local })).kind, 'local');
    // For a server nothing tried to reach, a yes changes nothing: the
    // engine only allows what it has just refused.
    const untried = await question(async () => ({ answer: allow(9) }));
    await untried.asked.click('#allow');
    assert.equal((await untried.pending.answer).result, false);
  });

  await test('an email frame in the page gets nothing from the extension', async () => {
    // The frame posted two requests when it loaded. Neither was passed on:
    // the page's own calls are numbered from 1 and none is 998 or 999.
    const leaked = await tab.evaluate(
      () =>
        new Promise((resolve) => {
          let seen = false;
          addEventListener('message', (event) => {
            const id = event.data?.message?.id;
            if (event.data?.channel === 'fe-mail:from-extension' && (id === 998 || id === 999))
              seen = true;
          });
          document.getElementById('email').srcdoc += ' ';
          setTimeout(() => resolve(seen), 1500);
        }),
    );
    assert.equal(leaked, false);
  });

  // (127.0.0.2 is this machine on Linux; macOS has no such address by default)
  if (process.platform === 'linux')
    await test('a page that is not ours has no extension', async () => {
      const other = await context.newPage();
      await other.goto(`http://127.0.0.2:${webPort}/`);
      assert.equal(
        await other.evaluate(() => document.documentElement.dataset.feMailExtension),
        undefined,
      );
      const answered = await other.evaluate(() =>
        Promise.race([
          window.fe.call('mail_enabled'),
          new Promise((r) => setTimeout(() => r('nothing'), 1500)),
        ]),
      );
      assert.equal(answered, 'nothing');
      await other.close();
    });

  await test('a page on another origin has an engine of its own and cannot use this account', async () => {
    const elsewhere = await context.newPage();
    await elsewhere.goto(`http://127.0.0.1:${webPort}/`);
    const enabled = await elsewhere.evaluate(() => window.fe.call('mail_enabled'));
    assert.equal(enabled.ok, true);
    const stolen = await elsewhere.evaluate(
      (h) => window.fe.call('imap_rows', { handle: h, folder: 'INBOX', page: 1, limit: 5 }),
      handle,
    );
    assert.equal(stolen.ok, false);
    assert.equal(stolen.error.kind, 'handle');
    // It is not told about this account's mail either.
    await elsewhere.evaluate(() => window.fe.call('mail_reconnect'));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(await elsewhere.evaluate(() => window.fe.stats.events), []);
    await elsewhere.close();
  });

  await test('a second tab of the same origin shares the engine, and each gets its own answers', async () => {
    const second = await context.newPage();
    await second.goto(`http://localhost:${webPort}/`);
    // Both number their commands from 1, at the same moment.
    const [a, b] = await Promise.all([
      call('imap_status', { handle, folder: 'INBOX' }),
      second.evaluate((h) => window.fe.call('imap_folders', { handle: h }), handle),
    ]);
    assert.equal(a.ok && b.ok, true);
    assert.equal(typeof a.result.total, 'number');
    assert.ok(Array.isArray(b.result) && b.result.some((f) => f.path === 'INBOX'));
    await second.close();
  });

  await test('signing out closes the account', async () => {
    await ok('mail_close', { handle });
    assert.equal((await refused('imap_folders', { handle })).kind, 'handle');
  });

  console.log('\nWithout the app');

  await test('the extension says the app is missing instead of waiting for ever', async () => {
    const bare = profile({ engine: false });
    cleanup.push(() => rmSync(bare, { recursive: true, force: true }));
    const lonely = await browser(bare);
    cleanup.push(() => lonely.close());
    const tab2 = await lonely.newPage();
    await tab2.goto(`http://localhost:${webPort}/`);
    assert.ok(await tab2.evaluate(() => document.documentElement.dataset.feMailExtension));
    const reply = await tab2.evaluate(() => window.fe.call('mail_enabled'));
    assert.equal(reply.ok, false);
    assert.equal(reply.error.kind, 'nohost');
  });

  await test('the app started for some other extension answers nothing and opens no window', async () => {
    const stranger = spawnSync(program, ['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/'], {
      input: Buffer.alloc(0),
      timeout: 10_000,
    });
    assert.equal(stranger.status, 1);
    assert.equal(stranger.stdout.length, 0);
  });

  console.log('\nThe webmail in a browser');

  // The built webmail, served as `pnpm preview` serves it.
  // On a port nothing else has: one is asked for, noted and given back.
  const WEBMAIL_PORT = await new Promise((resolve) => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
  // vite itself, not through pnpm: stopping pnpm would leave vite running.
  const preview = spawn(
    process.execPath,
    [
      path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'),
      'preview',
      '--port',
      String(WEBMAIL_PORT),
      '--strictPort',
    ],
    { cwd: root, stdio: 'ignore' },
  );
  cleanup.push(() => preview.kill());
  const webmail = `http://localhost:${WEBMAIL_PORT}/`;
  let serving = false;
  for (let i = 0; i < 60 && !serving; i += 1) {
    serving = await fetch(webmail).then(
      (r) => r.ok,
      () => false,
    );
    if (!serving) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(serving, 'the built webmail is being served');
  const signIn = async (context) => {
    const tab = await context.newPage();
    await tab.goto(webmail);
    await tab.waitForSelector('#login-email', { timeout: 30_000 });
    return tab;
  };
  const hint = (tab) => tab.locator('[data-testid="mail-engine-missing"]');

  await test('without the extension, the sign-in form says how to use another provider', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'fe-extension-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const plain = await chromium.launchPersistentContext(dir, {
      channel: 'chromium',
      headless: true,
    });
    cleanup.push(() => plain.close());
    const tab = await signIn(plain);
    await hint(tab).waitFor({ timeout: 10_000 });
    assert.match(await hint(tab).innerText(), /browser extension/);
    assert.match(await hint(tab).innerText(), /Gmail, Outlook, Yahoo/);
  });

  await test('with the extension and no app, it says the app is what is missing', async () => {
    const bare = profile({ engine: false });
    cleanup.push(() => rmSync(bare, { recursive: true, force: true }));
    const lonely = await browser(bare);
    cleanup.push(() => lonely.close());
    const tab = await signIn(lonely);
    await hint(tab).waitFor({ timeout: 10_000 });
    assert.match(await hint(tab).innerText(), /Install the Forward Email app/);
  });

  await test('with both, an account on another provider signs in and its inbox opens', async () => {
    const dir = profile();
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const context = await browser(dir);
    cleanup.push(() => context.close());
    const tab = await signIn(context);
    // The form finds the engine first, and offers other providers once it has.
    await tab.locator('form[data-sign-in="two-step"]').waitFor({ timeout: 30_000 });
    await tab.fill('#login-email', 'testuser@example.org');
    await tab.keyboard.press('Enter');
    // Where the address is hosted cannot be looked up from a test machine,
    // or it is and it is not Forward Email: either way, another provider.
    // (where the address is could not be found out: its server is entered by hand)
    const other = tab.getByText("Enter another provider's server settings", { exact: true });
    const host = tab.locator('#imap-host');
    await other.or(host).first().waitFor({ timeout: 30_000 });
    if (!(await host.count())) await other.click();
    await host.waitFor({ timeout: 30_000 });
    assert.equal(await hint(tab).count(), 0);
    // The lookup of the provider's settings finds nothing for this address.
    await tab.locator('[data-testid="imap-lookup-note"]').waitFor({ timeout: 60_000 });
    await tab.locator('form button[type="submit"]:not([disabled])').waitFor({ timeout: 30_000 });
    // Typed the way a help page writes it: the port moves to its own field.
    await host.fill(`127.0.0.1:${mail.imapTlsPort}`);
    await host.blur();
    assert.equal(await tab.inputValue('#imap-port'), String(mail.imapTlsPort));
    assert.equal(await host.inputValue(), '127.0.0.1');
    await tab.fill('#imap-username', MAIL_USER);
    await tab.fill('#login-password', MAIL_PASSWORD);
    await tab.keyboard.press('Enter');
    // The test server's certificate is its own: the form shows its
    // fingerprint and signs in once the user trusts it.
    await tab
      .getByRole('button', { name: 'Trust this certificate and sign in' })
      .click({ timeout: 30_000 });
    await tab.waitForURL(/\/mailbox/, { timeout: 30_000 });
    await tab
      .getByText('Quarterly report with the full ledger')
      .first()
      .waitFor({ timeout: 30_000 });
    // (the oldest message was moved and deleted by the tests above; the
    // folder list fills in a moment after the first messages)
    for (const expected of ['Réunion du comité', 'Just in', 'Drafts', 'Archive', 'Entwürfe']) {
      await tab.getByText(expected).first().waitFor({ timeout: 30_000 });
    }
  });
} catch (err) {
  // (the run was stopped: by the failed test already counted, or by an error)
  if (!failed) failed = 1;
  console.error(`\n${err?.message || err}`);
} finally {
  for (const done of cleanup.reverse()) await Promise.resolve(done()).catch(() => {});
  await mail.stop().catch(() => {});
  await calendars.stop().catch(() => {});
  web.close();
}

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
