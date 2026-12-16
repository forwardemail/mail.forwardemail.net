/**
 * Dovecot with Pigeonhole, for the engine's live tests of filters kept on
 * the server (ManageSieve, src-tauri/src/mail/live_sieve.rs).
 *
 * ImapKit has no filter service, and Dovecot is what most self-hosted mail
 * servers run. The container is started from a pinned image as it comes:
 *   - ManageSieve on a free local port, plain until STARTTLS, with the
 *     image's own self-signed certificate
 *   - any user name signs in with the password "pass" and gets a home of
 *     its own, so the tests need no reset
 *   - nothing is kept after the run
 */
import { execFile } from 'node:child_process';
import net from 'node:net';
import { promisify } from 'node:util';

import { pullImage } from './radicale-test-server.mjs';

const run = promisify(execFile);

// dovecot/dovecot 2.3.21.1 (Pigeonhole 0.5.21.1). Pinned by digest so a new
// upload cannot change what the tests run against.
const IMAGE =
  process.env.MAIL_TEST_DOVECOT_IMAGE ||
  'dovecot/dovecot@sha256:547d28f9a893c93a1d2f6dc164880cd7bfa74009106dfa46b36a6a2ee636d921';

/** The first thing the filter service says, or an error when it says nothing. */
function greeting(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let heard = '';
    const fail = (error) => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(2000, () => fail(new Error('no greeting')));
    socket.on('error', fail);
    socket.on('close', () => fail(new Error(`closed after: ${heard}`)));
    socket.on('data', (chunk) => {
      heard += chunk.toString('utf8');
      if (/^OK\b/m.test(heard)) {
        socket.destroy();
        resolve(heard);
      }
    });
  });
}

async function waitUntilAnswering(port, container) {
  let last;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const heard = await greeting(port);
      if (heard.includes('"STARTTLS"')) return;
      last = new Error(`unexpected greeting: ${heard}`);
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const logs = await run('docker', ['logs', '--tail', '40', container]).catch(() => ({
    stdout: '',
    stderr: '',
  }));
  throw new Error(`Dovecot did not start: ${last?.message}\n${logs.stdout}${logs.stderr}`);
}

/**
 * Start Dovecot. Resolves with the filter service's port and stop(), or
 * rejects when the container cannot be started.
 */
export async function startDovecot() {
  const { stdout } = await run('docker', [
    'run',
    '--detach',
    '--rm',
    '--publish',
    '127.0.0.1::4190',
    await pullImage(IMAGE),
  ]);
  const container = stdout.trim();
  const stop = async () => {
    await run('docker', ['rm', '--force', container]).catch(() => {});
  };
  try {
    const mapped = (await run('docker', ['port', container, '4190/tcp'])).stdout.trim();
    const sievePort = Number(mapped.split('\n')[0].split(':').pop());
    await waitUntilAnswering(sievePort, container);
    return { sievePort, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
