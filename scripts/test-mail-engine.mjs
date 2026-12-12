#!/usr/bin/env node
/**
 * Runs the Rust mail engine's tests against a real IMAP and SMTP server,
 * its calendar tests against a CalDAV server (dav-test-server.mjs), and its
 * contacts tests against Radicale in Docker (radicale-test-server.mjs) and
 * its filter tests against Dovecot in Docker (dovecot-test-server.mjs).
 * Without Docker the contacts and filter tests are skipped with a warning,
 * except on CI, where that is an error.
 *
 * The server is ImapKit (mail-test-server.mjs), reset to its mailboxes
 * before each test. This starts it on free local ports,
 * hands the ports to `cargo test` and stops it afterwards. The tests are in
 * src-tauri/src/mail/live.rs and are skipped by a plain `cargo test`.
 *
 *   pnpm test:mail-engine            every live test
 *   pnpm test:mail-engine search     only the tests whose name has "search"
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startDavServer } from './dav-test-server.mjs';
import { startMailServer } from './mail-test-server.mjs';
import { startDovecot } from './dovecot-test-server.mjs';
import { dockerAvailable, startRadicale } from './radicale-test-server.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const mail = await startMailServer();
const dav = await startDavServer();

// Only when the contacts tests (mail::live::carddav::*) match the filter.
const only = process.argv[2];
const wantsCardDav = !only || 'carddav'.startsWith(only) || only.startsWith('carddav');
let radicale = null;
if (wantsCardDav) {
  if (await dockerAvailable()) {
    radicale = await startRadicale().catch(async (error) => {
      await mail.stop().catch(() => {});
      await dav.stop().catch(() => {});
      console.error(error);
      process.exit(1);
    });
  } else if (process.env.CI) {
    console.error('Docker is needed for the CardDAV tests (Radicale) and is not available.');
    process.exit(1);
  } else {
    console.warn('\nDocker is not running: skipping the CardDAV tests (mail::live::carddav).\n');
  }
}

// Only when the filter tests (mail::live::sieve::*) match the filter.
const wantsSieve = !only || 'sieve'.startsWith(only) || only.startsWith('sieve');
let dovecot = null;
if (wantsSieve) {
  if (await dockerAvailable()) {
    dovecot = await startDovecot().catch(async (error) => {
      await mail.stop().catch(() => {});
      await dav.stop().catch(() => {});
      await radicale?.stop().catch(() => {});
      console.error(error);
      process.exit(1);
    });
  } else if (process.env.CI) {
    console.error('Docker is needed for the filter tests (Dovecot) and is not available.');
    process.exit(1);
  } else {
    console.warn('\nDocker is not running: skipping the filter tests (mail::live::sieve).\n');
  }
}

const env = {
  ...process.env,
  MAIL_TEST_IMAP_TLS_PORT: String(mail.imapTlsPort),
  MAIL_TEST_SMTP_PORT: String(mail.smtpPort),
  MAIL_TEST_CONTROL_PORT: String(mail.controlPort),
  MAIL_TEST_OAUTH_PORT: String(mail.oauthPort),
  MAIL_TEST_DAV_PORT: String(dav.port),
  MAIL_TEST_DAV_CONTROL_PORT: String(dav.controlPort),
  ...(radicale
    ? {
        MAIL_TEST_CARDDAV_PORT: String(radicale.port),
        MAIL_TEST_CARDDAV_CONTROL_PORT: String(radicale.controlPort),
      }
    : {}),
  ...(dovecot ? { MAIL_TEST_SIEVE_PORT: String(dovecot.sievePort) } : {}),
};

// mail::live covers mail, calendars (mail::live::dav) and contacts
// (mail::live::carddav). The trailing :: keeps out mail::live_forward_email,
// which signs in to Forward Email and has its own runner.
const filter = `mail::live::${process.argv[2] ?? ''}`;
const cargo = spawn(
  'cargo',
  // One at a time: the tests share the servers and reset them as they start.
  [
    'test',
    '--lib',
    filter,
    '--',
    '--ignored',
    '--test-threads=1',
    ...(radicale ? [] : ['--skip', 'mail::live::carddav']),
    ...(dovecot ? [] : ['--skip', 'mail::live::sieve']),
  ],
  { cwd: path.join(root, 'src-tauri'), env, stdio: 'inherit' },
);

cargo.on('exit', async (code, signal) => {
  await mail.stop().catch(() => {});
  await dav.stop().catch(() => {});
  await radicale?.stop().catch(() => {});
  await dovecot?.stop().catch(() => {});
  process.exit(signal ? 1 : (code ?? 1));
});
