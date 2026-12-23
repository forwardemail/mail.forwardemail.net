/**
 * An account at another provider in the terminal client, end to end: the
 * built client in a real pseudo-terminal, the real mail engine program
 * (src-tauri/engine), and a real IMAP and SMTP server on this machine
 * (ImapKit, scripts/mail-test-server.mjs). A recording stand-in for the
 * Forward Email API shows that nothing about that account goes there.
 *
 * Linux only, like the other interactive tests. The engine is built with
 * `pnpm test:engine` (or `pnpm build:engine`); without it the tests that sign
 * in are skipped, except on CI.
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { KEYS, canRunInteractive, startTerminal, tempHome } from './terminal.js';
import { builtEngine } from './engine-program.js';
import { MAIL_PASSWORD, MAIL_USER, startMailServer } from '../../scripts/mail-test-server.mjs';

const ADDRESS = 'testuser@example.org';
const DELETE = '\u001b[3~';

/** A stand-in for the Forward Email API that answers nothing and keeps every request. */
async function recordingApi() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => server.close(),
  };
}

/** Every request the client made to the API, as one text, headers included. */
const everything = (requests) =>
  requests.map((r) => `${r.method} ${r.url}\n${JSON.stringify(r.headers)}\n${r.body}`).join('\n');

/** Whether the list row of the message sent below shows a filled star. */
const starred = (text) => {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => line.includes('Sent from the terminal'));
  return at > 0 && (lines[at - 1].includes('★') || lines[at].includes('★'));
};

let session;
afterEach(async () => {
  await session?.stop();
  session = null;
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Clicks the end of the field that shows `text`, and replaces what it holds. */
function replaceField(text, value) {
  const at = session.locate(text);
  session.clickAt(at.col + text.length, at.row);
  session.type('\u007f'.repeat(text.length) + value);
}

/**
 * Opens the message whose row shows `subject`, and waits for `body`. The
 * list may still be redrawing after new mail came in, and a click on a row
 * that moved is lost, so it is clicked again.
 */
async function open(subject, body) {
  for (let tries = 0; ; tries++) {
    session.click(subject);
    try {
      await session.waitFor(body, { timeout: 10_000 });
      return;
    } catch (error) {
      if (tries === 3) throw error;
    }
  }
}

/**
 * Opens a folder from the sidebar. Its name can also be on screen elsewhere
 * first, as the status at the top ("Syncing INBOX"), which a click on the
 * first match would hit.
 */
function folder(name) {
  const row = session
    .screen()
    .split('\n')
    .findIndex((line) => new RegExp(`^\\s+\\S\\s${name}\\b`).test(line.slice(0, 30)));
  if (row === -1) throw new Error(`No folder ${name} in the sidebar\n${session.screen()}`);
  session.click(name, row);
}

const ENGINE = canRunInteractive ? builtEngine() : null;

describe.skipIf(!canRunInteractive || !ENGINE)('an account at another provider', () => {
  let mail;
  let api;
  beforeAll(async () => {
    mail = await startMailServer();
    api = await recordingApi();
  });
  afterAll(async () => {
    api?.close();
    await mail?.stop();
  });

  it('signs in, reads, searches, sends, stars, archives, deletes and hears new mail, all without Forward Email', async () => {
    session = startTerminal({
      home: tempHome(),
      cols: 120,
      rows: 40,
      args: ['--api', api.url],
      env: { FORWARDEMAIL_ENGINE: ENGINE },
    });

    // Sign-in: the address first, then the server by hand (example.org
    // publishes no settings), as in the desktop app.
    await session.waitFor('Continue');
    session.click('you@example.com');
    session.type(ADDRESS);
    session.type(KEYS.enter);
    // With an answer from the lookup the server fields open by themselves.
    // Without one (no network) they are behind a button.
    await session.waitFor(
      (text) => text.includes('imap.example.com') || text.includes('Enter another provider'),
      { label: 'the server fields, or the button for them' },
    );
    if (!session.screen().includes('imap.example.com')) {
      session.click('Enter another provider');
      await session.waitFor('imap.example.com');
    }
    // The lookup ends with a note above the fields, which moves them down, and
    // with the focus in one of them. Filled in before that, the form lost what
    // was typed or the click on Sign In.
    await session.waitFor((text) => /No settings were found|lookup could not be run/.test(text), {
      label: 'the end of the lookup',
    });
    session.click('Password');
    session.type(MAIL_PASSWORD);
    session.click('imap.example.com');
    session.type('127.0.0.1');
    replaceField('993', String(mail.imapTlsPort));
    const username = session.locate('Username');
    session.clickAt(username.col + 2, username.row + 2);
    session.type(MAIL_USER);
    // (the button reads "Finding your server..." while the lookup runs)
    await session.waitFor((text) => text.includes(`${MAIL_USER}    `) && text.includes('Sign In'), {
      label: 'the form filled in',
    });
    session.click('Sign In');
    // The server is on this computer: asked on the bottom row.
    await session.waitFor(`127.0.0.1:${mail.imapTlsPort} is on this computer or your network`);
    session.type('y');
    // Its certificate is its own: shown with its fingerprint to trust.
    await session.waitFor('SHA-256');
    const fingerprint = session.locate('SHA-256');
    session.wheel(fingerprint.col, fingerprint.row, 'down', 5);
    await session.waitFor('Trust this certificate');
    session.click('Trust this certificate');

    // The inbox, from the server.
    await session.waitFor(
      (text) =>
        text.includes('Lunch on Thursday?') &&
        text.includes('Quarterly report with the full ledger') &&
        text.includes('Réunion du comité'),
      { label: 'the inbox', timeout: 60_000 },
    );
    expect(session.screen()).toContain('Entwürfe');

    // Sending, set up in Settings › Servers (the card above the list).
    session.click('Set up');
    await session.waitFor('Not set up');
    session.click(
      'Set up',
      session
        .screen()
        .split('\n')
        .findIndex((l) => l.includes('SMTP')),
    );
    await session.waitFor('Leave empty to use the incoming mail password');
    replaceField('465', String(mail.smtpPort));
    session.click('SSL/TLS ▾');
    await session.waitFor('STARTTLS');
    // (chosen with the mouse, from the list TermDOM draws)
    session.click('STARTTLS');
    await session.waitFor('STARTTLS ▾');
    session.click('Save');
    await session.waitFor(`127.0.0.1:${mail.smtpPort} is on this computer or your network`);
    session.type('y');
    await session.waitFor((text) => /SMTP\s+Set up/.test(text), { label: 'sending set up' });
    session.type(KEYS.escape);
    await session.waitFor('Lunch on Thursday?');

    // Open a message.
    session.click('Lunch on Thursday?');
    await session.waitFor('Noon at the usual place?');

    // Search on the server.
    session.type(KEYS.escape);
    session.click('Search mail');
    session.type('ledger');
    session.type(KEYS.enter);
    await session.waitFor(
      (text) => text.includes('Quarterly report') && !text.includes('Lunch on Thursday?'),
      { label: 'the search result', timeout: 30_000 },
    );
    // Cleared: the whole inbox again.
    replaceField('ledger', '');
    session.type(KEYS.enter);
    await session.waitFor('Lunch on Thursday?');

    // Write and send a message to this address: it goes out through the
    // SMTP server, which delivers it to the inbox, and the inbox shows it
    // without a reload (IMAP IDLE in the engine).
    session.type(KEYS.ctrlN);
    await session.waitFor('Subject');
    session.type(`${ADDRESS},`);
    await session.waitFor(`${ADDRESS}  ✕`);
    session.click('Subject');
    session.type('Sent from the terminal');
    session.type(KEYS.tab);
    session.type('Through my own provider.');
    // (the compose window's button, not "Sending" in the card above the list)
    await session.waitFor(
      (text) => text.includes('Through my own provider.') && /\bSend\s+│/.test(text),
      { label: 'the message written' },
    );
    session.click(
      'Send',
      session
        .screen()
        .split('\n')
        .findIndex((line) => /\bSend\s+│/.test(line)),
    );
    await session.waitFor(
      (text) => !text.includes('New message') && text.includes('Sent from the terminal'),
      { label: 'the new message in the inbox', timeout: 60_000 },
    );

    // Star it, archive it, find it in the archive, delete it.
    await open('Sent from the terminal', 'Through my own provider.');
    session.type('s');
    // (the open message fills the pane: the star shows in the list)
    await pause(1000);
    session.type(KEYS.escape);
    await session.waitFor(starred, { label: 'the star' });
    await open('Sent from the terminal', 'Through my own provider.');
    session.type('e');
    await session.waitFor((text) => !text.includes('Sent from the terminal'), {
      label: 'the message archived',
    });
    folder('Archive');
    await session.waitFor('Sent from the terminal');
    // Delete it from there. The Archive shows it with its copy in Sent, as
    // one conversation; the archived message is what goes.
    await open('Sent from the terminal', (text) => /Sent from the terminal\s+Archive/.test(text));
    session.type(DELETE);
    session.type(KEYS.escape);
    // (the list of the Archive on screen, without it)
    await session.waitFor(
      (text) => /⏷\s+Archive/.test(text) && !text.includes('Sent from the terminal'),
      { label: 'the message gone from the Archive' },
    );
    folder('Trash');
    await session.waitFor('Sent from the terminal');

    // Delete another, from the inbox, right after: it shows in the Trash once,
    // not as a conversation with the row the app moved there before the
    // server did.
    folder('INBOX');
    await session.waitFor('Lunch on Thursday?');
    await open('Lunch on Thursday?', 'Noon at the usual place?');
    session.type(DELETE);
    await session.waitFor('Moved to Trash');
    session.type(KEYS.escape);
    await session.waitFor(
      (text) => text.includes('Quarterly report') && !text.includes('Lunch on Thursday?'),
      { label: 'the message deleted' },
    );
    folder('Trash');
    await session.waitFor('Lunch on Thursday?');
    await pause(3000);
    expect(session.screen()).toContain('Bob Stone');
    expect(session.screen()).not.toContain('Bob Stone (2)');

    // What reached the Forward Email API: at most the domain, for the
    // question of where its mail is hosted. Never the password, the
    // username, the server or the address.
    const sent = everything(api.requests);
    expect(sent).not.toContain(MAIL_PASSWORD);
    expect(sent).not.toContain(MAIL_USER);
    expect(sent).not.toContain(String(mail.imapTlsPort));
    expect(sent).not.toContain(String(mail.smtpPort));
    expect(sent).not.toContain('Sent from the terminal');
    for (const request of api.requests) {
      expect(request.url).toMatch(/^\/v1\/mail-route\?domain=example\.org$/);
      expect(request.headers.authorization).toBeUndefined();
    }
  });
});

describe.skipIf(!canRunInteractive)('a copy without the mail engine', () => {
  it('says how to get it for an address at another provider, sends nothing, and keeps Forward Email working', async () => {
    const api = await recordingApi();
    try {
      session = startTerminal({
        home: tempHome(),
        cols: 120,
        rows: 40,
        args: ['--api', api.url],
        env: { FORWARDEMAIL_ENGINE: path.join(os.tmpdir(), 'no-such-engine') },
      });
      // The Forward Email sign-in as before: address and password together.
      await session.waitFor('Sign In');
      session.click('you@example.com');
      session.type('someone@gmail.com');
      session.click('Password');
      session.type('gmail-app-password');
      session.type(KEYS.enter);
      await session.waitFor('Get the mail engine');
      expect(session.screen()).toContain('Or quit and run: forwardemail engine');
      expect(session.screen()).toContain('this password is for Gmail');
      await pause(500);
      expect(everything(api.requests)).not.toContain('gmail-app-password');
      expect(everything(api.requests)).not.toContain('someone');
    } finally {
      api.close();
    }
  });
});
