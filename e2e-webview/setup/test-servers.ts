/**
 * The local servers the custom-server spec signs in to: ImapKit for IMAP and
 * SMTP (scripts/mail-test-server.mjs) and the in-memory CalDAV server
 * (scripts/dav-test-server.mjs), the same ones the engine's live tests use.
 * Both run in this process, so they need no Docker and run on every CI row.
 *
 * They use the certificate in fixtures/tls, issued for localhost by a CA made
 * only for these tests (its key was thrown away once the certificate was
 * signed). FE_E2E_TRUST_CA tells a `webdriver` build of the app to trust that
 * CA instead of the system store (src-tauri/src/mail/net.rs); the app gets it
 * from the environment tauri-webdriver is started with.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// The scripts are plain ES modules in the repository root.
// @ts-expect-error no type declarations
import { startMailServer, MAIL_USER, MAIL_PASSWORD } from '../../scripts/mail-test-server.mjs';
// @ts-expect-error no type declarations
import { startDavServer } from '../../scripts/dav-test-server.mjs';

const tlsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'tls');

export interface TestServers {
  user: string;
  password: string;
  imapPort: number;
  smtpPort: number;
  mailControlPort: number;
  davPort: number;
  davControlPort: number;
}

declare module 'vitest' {
  export interface ProvidedContext {
    testServers: TestServers;
  }
}

export async function startTestServers(): Promise<{
  servers: TestServers;
  stop: () => Promise<void>;
}> {
  const credentials = {
    key: fs.readFileSync(path.join(tlsDir, 'server.key')),
    cert: fs.readFileSync(path.join(tlsDir, 'server.crt')),
  };
  const mail = await startMailServer({ credentials });
  const dav = await startDavServer({ credentials });
  process.env.FE_E2E_TRUST_CA = path.join(tlsDir, 'ca.crt');
  return {
    servers: {
      user: MAIL_USER,
      password: MAIL_PASSWORD,
      imapPort: mail.imapTlsPort,
      smtpPort: mail.smtpPort,
      mailControlPort: mail.controlPort,
      davPort: dav.port,
      davControlPort: dav.controlPort,
    },
    stop: async () => {
      await mail.stop().catch(() => {});
      await dav.stop().catch(() => {});
    },
  };
}
