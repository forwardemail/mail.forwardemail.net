import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { TestProject } from 'vitest/node';
import { startTestServers } from './test-servers.js';

const READY_TIMEOUT_MS = 30_000;
// The intermediary prints this marker to stdout once its listener is bound.
// We can't HTTP-probe /status because the intermediary forwards /status to
// the in-app server on :4445, which isn't spawned until a per-spec
// `webdriverio.remote()` call delivers the binary-path capability — so any
// pre-session HTTP probe fails by design.
const READY_MARKER = /tauri-webdriver running on port/i;

const REPORTS_DIR = path.resolve('./reports');
fs.mkdirSync(REPORTS_DIR, { recursive: true });

// On Windows the driver runs under cmd.exe (shell: true), so kill() ends only
// the shell and tauri-webdriver.exe keeps port 4444. scripts/run-ci.mjs then
// could not start a driver for its second run ("Could not listen to address:
// 127.0.0.1:4444"), and a spec that failed once failed the job.
function stopDriver(driver: ChildProcess): Promise<void> {
  if (driver.exitCode !== null) return Promise.resolve();
  if (process.platform !== 'win32' || !driver.pid) {
    if (!driver.killed) driver.kill('SIGTERM');
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    execFile('taskkill', ['/F', '/T', '/PID', String(driver.pid)], () => resolve());
  });
}

export default async function globalSetup(project: TestProject) {
  // Started first: the app inherits FE_E2E_TRUST_CA through tauri-webdriver.
  const testServers = await startTestServers();
  project.provide('testServers', testServers.servers);

  const stdoutPath = path.join(REPORTS_DIR, 'tauri-webdriver.stdout.log');
  const stderrPath = path.join(REPORTS_DIR, 'tauri-webdriver.stderr.log');
  const stdoutLog = fs.createWriteStream(stdoutPath);
  const stderrLog = fs.createWriteStream(stderrPath);

  const driver: ChildProcess = spawn('tauri-webdriver', [], {
    // The test mail servers are on this machine, which the app refuses until
    // the user allows them in a native dialog that WebDriver cannot click. A
    // debug build reads this instead (src-tauri/src/mail/local_hosts.rs); the
    // driver passes its environment on to the app it starts.
    env: { ...process.env, FE_E2E_LOCAL_MAIL_HOSTS: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  });

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `tauri-webdriver did not print readiness marker within ${READY_TIMEOUT_MS}ms. ` +
            `See ${path.relative(process.cwd(), stderrPath)} for driver output.`,
        ),
      );
    }, READY_TIMEOUT_MS);

    let stdoutBuf = '';
    driver.stdout?.on('data', (chunk: Buffer) => {
      stdoutLog.write(chunk);
      process.stdout.write(chunk);
      stdoutBuf += chunk.toString('utf8');
      if (READY_MARKER.test(stdoutBuf)) {
        clearTimeout(timer);
        resolve();
      }
    });
    driver.stderr?.on('data', (chunk: Buffer) => {
      stderrLog.write(chunk);
      process.stderr.write(chunk);
    });

    driver.once('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`tauri-webdriver failed to spawn: ${(err as Error).message}`));
    });
    driver.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `tauri-webdriver exited during startup (code=${code}, signal=${signal}). ` +
            `See ${path.relative(process.cwd(), stderrPath)} for driver output.`,
        ),
      );
    });
  });

  try {
    await ready;
  } catch (err) {
    await stopDriver(driver);
    stdoutLog.end();
    stderrLog.end();
    await testServers.stop();
    throw err;
  }

  return async () => {
    await stopDriver(driver);
    stdoutLog.end();
    stderrLog.end();
    await testServers.stop();
  };
}
