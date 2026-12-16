/**
 * Radicale, a real CalDAV and CardDAV server, for the engine's live tests.
 *
 * caldav-adapter (dav-test-server.mjs) has no address books, so the CardDAV
 * tests run against Radicale in Docker. It also serves calendars from the
 * same home, which covers a server that has both.
 *
 * The container is started from a pinned image with:
 *   - HTTPS on a free local port, with ImapKit's test certificate (localhost)
 *   - htpasswd users: testuser/testpass, and newuser/newpass, who has no
 *     collections yet, as on a fresh install
 *   - storage on a tmpfs, so nothing is kept after the run
 *
 * On a second, plain HTTP port that serves nothing else (like the CalDAV test
 * server's control port):
 *   POST /__test/reset          put testuser's collections back as below, and
 *                               remove anything newuser created
 *   GET  /__test/cards/:book    each card in one of testuser's address books,
 *                               as "=== <href>" followed by the card text
 *
 * testuser after a reset:
 *   /testuser/contacts/   address book "Contacts": bob.vcf, renee.vcf
 *   /testuser/calendar/   calendar "Personal", empty
 */
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const certDir = path.join(path.dirname(require.resolve('imapkit/package.json')), 'cert');

// tomsquest/docker-radicale 3.9.2. Pinned by digest so a new upload cannot
// change what the tests run against.
const IMAGE =
  process.env.MAIL_TEST_RADICALE_IMAGE ||
  'tomsquest/docker-radicale@sha256:553c8c4c215fa6981fa08b1f43482f829c7e7e7252417f1dc1067db8011d0748';

const USER = 'testuser';
const PASSWORD = 'testpass';

const CONFIG = `[server]
hosts = 0.0.0.0:5232
ssl = True
certificate = /certs/server.crt
key = /certs/server.key

[auth]
type = htpasswd
htpasswd_filename = /config/users
htpasswd_encryption = plain

[rights]
type = owner_only

[storage]
filesystem_folder = /data/collections
`;

const card = (uid, name, email, extra = []) =>
  [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `UID:${uid}`,
    `FN:${name}`,
    `EMAIL;TYPE=INTERNET:${email}`,
    ...extra,
    'END:VCARD',
    '',
  ].join('\r\n');

const CARDS = {
  'bob.vcf': card('bob', 'Bob Stone', 'bob@example.com', ['TEL:+1 555 0100']),
  'renee.vcf': card('renee', 'Renée Dürr', 'renee@example.fr'),
};

const MKCOL_ADDRESSBOOK = `<?xml version="1.0" encoding="utf-8"?>
<D:mkcol xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
  <D:set><D:prop>
    <D:resourcetype><D:collection/><C:addressbook/></D:resourcetype>
    <D:displayname>Contacts</D:displayname>
  </D:prop></D:set>
</D:mkcol>`;

const MKCALENDAR = `<?xml version="1.0" encoding="utf-8"?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:set><D:prop><D:displayname>Personal</D:displayname></D:prop></D:set>
</C:mkcalendar>`;

/**
 * Have an image on this machine before a container is started from it, and
 * say what to start it as. Docker Hub at times refuses a CI runner's address
 * ("toomanyrequests"), which failed the whole job on a pull. So a pull is
 * tried three times, and then from Google's mirror of Docker Hub. The images
 * are named by digest, so what the mirror hands over is the same image or
 * Docker refuses it.
 */
export async function pullImage(image, { waits = [5000, 20_000] } = {}) {
  const have = (name) =>
    run('docker', ['image', 'inspect', '--format', '{{.Id}}', name]).then(
      () => true,
      () => false,
    );
  // (an official image, "swift", is "library/swift" on the mirror)
  const mirror = `mirror.gcr.io/${image.includes('/') ? image : `library/${image}`}`;
  if (await have(image)) return image;
  if (await have(mirror)) return mirror;
  let failure;
  for (const wait of [...waits, 0]) {
    for (const name of [image, mirror]) {
      try {
        await run('docker', ['pull', '--quiet', name], { timeout: 300_000 });
        return name;
      } catch (error) {
        failure = error;
      }
    }
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
  }
  throw failure;
}

const LIST = `<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:"><D:prop><D:getetag/></D:prop></D:propfind>`;

/** True when a Docker daemon answers. */
export async function dockerAvailable() {
  try {
    await run('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

function request(
  port,
  method,
  pathname,
  { body = '', headers = {}, user = USER, password = PASSWORD } = {},
) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: pathname,
        servername: 'localhost',
        ca: readFileSync(path.join(certDir, 'server.crt')),
        headers: {
          Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
          'Content-Length': Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function expectStatus(promise, ok, what) {
  const answer = await promise;
  if (!ok.includes(answer.status)) {
    throw new Error(`${what}: ${answer.status} ${answer.body.slice(0, 300)}`);
  }
  return answer;
}

async function reset(port) {
  // newuser goes back to having nothing, as on a fresh install.
  await expectStatus(
    request(port, 'DELETE', '/newuser/contacts/', { user: 'newuser', password: 'newpass' }),
    [200, 204, 404],
    "delete newuser's address book",
  );
  for (const collection of ['contacts', 'calendar']) {
    await expectStatus(
      request(port, 'DELETE', `/${USER}/${collection}/`),
      [200, 204, 404],
      `delete ${collection}`,
    );
  }
  const xml = { 'Content-Type': 'application/xml; charset=utf-8' };
  await expectStatus(
    request(port, 'MKCOL', `/${USER}/contacts/`, { body: MKCOL_ADDRESSBOOK, headers: xml }),
    [201],
    'create the address book',
  );
  await expectStatus(
    request(port, 'MKCALENDAR', `/${USER}/calendar/`, { body: MKCALENDAR, headers: xml }),
    [201],
    'create the calendar',
  );
  for (const [name, text] of Object.entries(CARDS)) {
    await expectStatus(
      request(port, 'PUT', `/${USER}/contacts/${name}`, {
        body: text,
        headers: { 'Content-Type': 'text/vcard; charset=utf-8' },
      }),
      [201, 204],
      `put ${name}`,
    );
  }
}

async function cards(port, book) {
  const listing = await expectStatus(
    request(port, 'PROPFIND', `/${USER}/${book}/`, {
      body: LIST,
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
    }),
    [207],
    `list ${book}`,
  );
  const hrefs = [...listing.body.matchAll(/<(?:\w+:)?href>([^<]+\.vcf)<\/(?:\w+:)?href>/g)]
    .map((m) => m[1])
    .sort();
  const out = [];
  for (const href of hrefs) {
    const { body } = await expectStatus(request(port, 'GET', href), [200], `get ${href}`);
    out.push(`=== ${href}\n${body}`);
  }
  return out.join('\n');
}

async function waitUntilAnswering(port, container) {
  const deadline = Date.now() + 60_000;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const { status } = await request(port, 'PROPFIND', `/${USER}/`, {
        headers: { Depth: '0' },
      });
      if (status === 207) return;
      last = new Error(`answered ${status}`);
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  // Radicale logs to stderr, so keep both streams.
  const logs = await run('docker', ['logs', container]).catch(() => ({ stdout: '', stderr: '' }));
  throw new Error(`Radicale did not start: ${last?.message}\n${logs.stdout}${logs.stderr}`);
}

/**
 * Start Radicale. Resolves with its port, the control port and stop(), or
 * rejects when the container cannot be started.
 */
export async function startRadicale() {
  // Radicale runs as its own user (uid 2999) inside the container. mkdtemp
  // makes the folder 0700, which that user cannot read on Linux. Docker
  // Desktop on macOS ignores this, so it only fails in CI.
  const configDir = await mkdtemp(path.join(os.tmpdir(), 'fe-radicale-'));
  await chmod(configDir, 0o755);
  await writeFile(path.join(configDir, 'config'), CONFIG, { mode: 0o644 });
  await writeFile(path.join(configDir, 'users'), `${USER}:${PASSWORD}\nnewuser:newpass\n`, {
    mode: 0o644,
  });

  const { stdout } = await run('docker', [
    'run',
    '--detach',
    '--rm',
    '--publish',
    '127.0.0.1::5232',
    '--env',
    'TAKE_FILE_OWNERSHIP=false',
    '--volume',
    `${configDir}:/config:ro`,
    '--volume',
    `${certDir}:/certs:ro`,
    '--tmpfs',
    '/data:uid=2999,gid=2999',
    await pullImage(IMAGE),
  ]);
  const container = stdout.trim();
  const stopContainer = async () => {
    await run('docker', ['rm', '--force', container]).catch(() => {});
    await rm(configDir, { recursive: true, force: true });
  };

  let port;
  try {
    const mapped = (await run('docker', ['port', container, '5232/tcp'])).stdout.trim();
    port = Number(mapped.split('\n')[0].split(':').pop());
    await waitUntilAnswering(port, container);
  } catch (error) {
    await stopContainer();
    throw error;
  }

  const control = http.createServer(async (req, res) => {
    try {
      if (req.method === 'POST' && req.url === '/__test/reset') {
        await reset(port);
        res.writeHead(204).end();
        return;
      }
      const book = /^\/__test\/cards\/([\w-]+)$/.exec(req.url || '')?.[1];
      if (req.method === 'GET' && book) {
        const text = await cards(port, book);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(text);
        return;
      }
      res.writeHead(404).end();
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain' }).end(String(error?.message || error));
    }
  });
  await new Promise((resolve) => control.listen(0, '127.0.0.1', resolve));

  return {
    port,
    controlPort: control.address().port,
    async stop() {
      await new Promise((resolve) => control.close(resolve));
      await stopContainer();
    },
  };
}
