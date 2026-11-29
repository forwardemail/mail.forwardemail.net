/**
 * The address suggestions in compose come from the contact cache. For an
 * account on a custom server they are read from its CardDAV address book,
 * and nothing is asked of Forward Email. Without an address book there are
 * simply none.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  remoteRequest: vi.fn(),
  accounts: [] as Array<Record<string, unknown>>,
  meta: new Map<string, unknown>(),
}));

vi.mock('../../src/utils/storage', () => ({
  Local: { get: (key: string) => (key === 'email' ? 'ada@example.org' : null) },
  Accounts: { getAll: () => h.accounts },
}));
vi.mock('../../src/utils/platform.js', () => ({ isTauriDesktop: false }));
vi.mock('../../src/utils/remote', () => ({
  Remote: { request: (...a: unknown[]) => h.remoteRequest(...a) },
}));
vi.mock('../../src/utils/network-status', () => ({ isOnline: () => true }));
vi.mock('../../src/utils/db', () => ({
  db: {
    meta: {
      get: async (key: string) => h.meta.get(key),
      put: async (row: { key: string }) => {
        h.meta.set(row.key, row);
      },
    },
  },
}));

import { setMailEngineForTests } from '../../src/backends/engine-bridge';
import { resetContactsBackend } from '../../src/backends/contacts';
import { getContacts } from '../../src/utils/contact-cache.js';

const ADA = 'ada@example.org';
const BOOK = '/dav/card/ada/default/';
const card = [
  'BEGIN:VCARD',
  'VERSION:3.0',
  'UID:bob',
  'FN:Bob Stone',
  'EMAIL:bob@example.com',
  'EMAIL:bob@work.example',
  'END:VCARD',
].join('\r\n');

const engine = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
  switch (cmd) {
    case 'dav_open':
      return {
        handle: 'h',
        calendars: false,
        contacts: true,
        calendarHome: null,
        contactsHome: '/dav/card/ada/',
      };
    case 'dav_collections':
      return [
        {
          href: BOOK,
          name: null,
          color: null,
          description: null,
          order: null,
          syncToken: 't1',
          supportsSync: true,
          etag: null,
        },
      ];
    case 'dav_changes':
      return {
        full: true,
        token: 't1',
        changed: [{ href: `${BOOK}bob.vcf`, etag: '"e1"' }],
        deleted: [],
      };
    case 'dav_get':
      return (args.hrefs as string[]).map((href) => ({
        href,
        etag: '"e1"',
        data: card,
        status: null,
      }));
    default:
      throw { kind: 'input', message: cmd };
  }
});

const imapRecord = {
  email: ADA,
  kind: 'imap',
  imap: { host: 'mail.example.org', port: 993, security: 'tls', username: ADA, password: 'pw' },
};

beforeEach(() => {
  h.meta.clear();
  h.remoteRequest.mockReset();
  engine.mockClear();
  setMailEngineForTests(engine);
  resetContactsBackend(ADA);
});
afterEach(() => setMailEngineForTests(null));

describe('compose address suggestions for an account on a custom server', () => {
  it('come from its CardDAV address book, one per address', async () => {
    h.accounts = [
      {
        ...imapRecord,
        dav: {
          url: 'https://dav.example.org',
          username: ADA,
          password: 'pw',
          calendars: false,
          contacts: true,
        },
      },
    ];
    const contacts = await getContacts({ forceRefresh: true });
    expect(contacts.map((c: { email: string; name: string }) => [c.name, c.email])).toEqual([
      ['Bob Stone', 'bob@example.com'],
      ['Bob Stone', 'bob@work.example'],
    ]);
    expect(h.remoteRequest).not.toHaveBeenCalled();
  });

  it('are none, without an error, when it has no address book', async () => {
    h.accounts = [imapRecord];
    await expect(getContacts({ forceRefresh: true })).resolves.toEqual([]);
    expect(h.remoteRequest).not.toHaveBeenCalled();
    expect(engine).not.toHaveBeenCalled();
  });
});
