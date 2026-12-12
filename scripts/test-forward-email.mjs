#!/usr/bin/env node
/**
 * Runs the mail engine against Forward Email's own servers with an account
 * of yours (src-tauri/src/mail/live_forward_email.rs): the lookups, IMAP,
 * SMTP sign-in, CalDAV and CardDAV. They only read, unless FE_LIVE_WRITE=1,
 * which also sends one message to the account itself and deletes it once it
 * arrives.
 *
 *   FE_LIVE_EMAIL=you@example.com pnpm test:forward-email
 *
 * The password is asked for without echoing it, or read from
 * FE_LIVE_PASSWORD. It goes to the test process only. Never run on CI.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import readline from 'node:readline';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

if (process.env.CI) {
  console.error('These tests sign in with a real account and do not run on CI.');
  process.exit(1);
}

const email = process.env.FE_LIVE_EMAIL?.trim();
if (!email) {
  console.error('Set FE_LIVE_EMAIL to the alias to test, for example:');
  console.error('  FE_LIVE_EMAIL=you@example.com pnpm test:forward-email');
  process.exit(1);
}

/** Ask without showing what is typed. */
function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl._writeToOutput = (text) => {
      if (text.includes(question)) process.stdout.write(text);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

let password = process.env.FE_LIVE_PASSWORD;
if (!password) {
  if (!process.stdin.isTTY) {
    console.error('Set FE_LIVE_PASSWORD, or run this in a terminal to be asked for it.');
    process.exit(1);
  }
  password = await askHidden(`Generated password for ${email}: `);
}
if (!password) process.exit(1);

const cargo = spawn(
  'cargo',
  ['test', '--lib', 'mail::live_forward_email', '--', '--ignored', '--test-threads=1'],
  {
    cwd: path.join(root, 'src-tauri'),
    env: { ...process.env, FE_LIVE_EMAIL: email, FE_LIVE_PASSWORD: password },
    stdio: 'inherit',
  },
);
cargo.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
