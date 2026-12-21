#!/usr/bin/env node
/**
 * Runs the tests of the terminal client's mail engine program
 * (src-tauri/engine): the program is started as the client starts it and
 * spoken to over its standard input and output, against a real IMAP and SMTP
 * server (ImapKit, mail-test-server.mjs, the server the app's engine tests
 * use). The engine's own unit tests run with them: they are the app's,
 * compiled here without the app.
 *
 *   pnpm test:engine            every test
 *   pnpm test:engine news       only the tests whose name has "news"
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startMailServer } from './mail-test-server.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const mail = await startMailServer();

const env = {
  ...process.env,
  MAIL_TEST_IMAP_TLS_PORT: String(mail.imapTlsPort),
  MAIL_TEST_SMTP_PORT: String(mail.smtpPort),
};
const only = process.argv[2] ? [process.argv[2]] : [];
const cargo = (args) =>
  new Promise((resolve) => {
    spawn('cargo', ['test', ...args], {
      cwd: path.join(root, 'src-tauri', 'engine'),
      env,
      stdio: 'inherit',
    }).on('exit', (code, signal) => resolve(signal ? 1 : (code ?? 1)));
  });

// The engine's own unit tests (the app's, compiled without the app), then the
// program over its input and output, the tests that need the server included.
// Those run one at a time: they share its mailboxes.
let code = await cargo(['--bin', 'forwardemail-engine', ...only]);
if (code === 0) {
  code = await cargo(['--test', 'stdio', ...only, '--', '--include-ignored', '--test-threads=1']);
}
await mail.stop().catch(() => {});
process.exit(code);
