#!/usr/bin/env node
/**
 * The phone specs without a phone: in a phone-sized browser on the web build
 * (support/web-phone.ts), at the size of a phone, a small phone and a tablet.
 *
 *   pnpm build && pnpm --dir e2e-mobile test:web             every spec
 *   pnpm --dir e2e-mobile test:web specs/reader.spec.ts      one of them
 *   E2E_WEB_DEVICE="iPad Mini" pnpm --dir e2e-mobile test:web
 *
 * It uses what already answers at E2E_WEB_URL (http://127.0.0.1:4173), or
 * serves dist/ there itself. What needs a real phone is skipped.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(HERE, '..');
const URL_ = process.env.E2E_WEB_URL || 'http://127.0.0.1:4173';
const DEVICES = process.env.E2E_WEB_DEVICE
  ? [process.env.E2E_WEB_DEVICE]
  : ['Pixel 7', 'Galaxy S8', 'iPad (gen 7)'];

const answers = () =>
  fetch(URL_).then(
    (res) => res.ok,
    () => false,
  );

async function serve() {
  if (await answers()) return null;
  if (!fs.existsSync(path.join(ROOT, 'dist/index.html'))) {
    throw new Error('There is no dist/ to serve. Run pnpm build first.');
  }
  const { hostname, port } = new URL(URL_);
  const server = spawn(
    process.execPath,
    [
      'node_modules/vite/bin/vite.js',
      'preview',
      '--host',
      hostname,
      '--port',
      port,
      '--strictPort',
    ],
    { cwd: ROOT, stdio: 'ignore' },
  );
  for (let i = 0; i < 60; i += 1) {
    if (await answers()) return server;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  server.kill();
  throw new Error(`Nothing answers at ${URL_}`);
}

const run = (device) =>
  new Promise((resolve) => {
    console.log(`\n── ${device} ──`);
    const vitest = path.join(HERE, 'node_modules/vitest/vitest.mjs');
    spawn(process.execPath, [vitest, 'run', ...process.argv.slice(2)], {
      cwd: HERE,
      stdio: 'inherit',
      env: {
        ...process.env,
        E2E_REMOTE: 'web',
        E2E_PLATFORM: 'android',
        E2E_WEB_URL: URL_,
        E2E_WEB_DEVICE: device,
      },
    }).on('exit', (code) => resolve(code === 0));
  });

const server = await serve();
const failed = [];
try {
  for (const device of DEVICES) if (!(await run(device))) failed.push(device);
} finally {
  server?.kill();
}
if (failed.length) {
  console.error(`\nFailed at the size of: ${failed.join(', ')}`);
  process.exitCode = 1;
}
