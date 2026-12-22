/**
 * Contacts of an account on a custom server come from its CardDAV address
 * book through the mail engine. The engine is stood in for by a small server
 * that keeps etags and sync tokens the way RFC 6352 and RFC 6578 describe;
 * the backend and the vCard reading are the real code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  remoteRequest: vi.fn(),
  accounts: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../src/utils/storage', () => ({
  Local: { get: () => null },
  Accounts: { getAll: () => h.accounts },
}));
vi.mock('../../src/utils/platform.js', () => ({ isTauriDesktop: false }));
vi.mock('../../src/utils/remote', () => ({
  Remote: { request: (...a: unknown[]) => h.remoteRequest(...a) },
}));

import { setMailEngineForTests } from '../../src/backends/engine-bridge';
import { setDavSyncStoreForTests } from '../../src/backends/dav-sync';
import { hrefOfDavId } from '../../src/backends/calendar';
import {
  contactRecordFromVCard,
  contactsBackendFor,
  forwardEmailContacts,
  resetContactsBackend,
  withVCardUid,
} from '../../src/backends/contacts';
import { capabilitiesFor } from '../../src/backends/capabilities';
import { closeDavAccount } from '../../src/backends/dav-engine';

const ADA = 'ada@example.org';
const BOOK = '/dav/card/ada/default/';

const vcard = (uid: string, name: string, email: string, extra: string[] = []) =>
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

function fakeServer() {
  let rev = 0;
  const items = new Map<string, { data: string; etag: string; rev: number }>();
  const removed = new Map<string, number>();
  const write = (href: string, data: string) => {
    rev += 1;
    items.set(href, { data, etag: `"e${rev}"`, rev });
    removed.delete(href);
  };
  write(`${BOOK}bob.vcf`, vcard('bob', 'Bob Stone', 'bob@example.com', ['TEL:+1 555 0100']));
  write(`${BOOK}renee.vcf`, vcard('renee', 'Renée Dürr', 'renee@example.fr'));
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const books: Array<{ href: string; name: string; readOnly?: boolean }> = [
    { href: BOOK, name: 'Contacts' },
  ];

  const invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case 'dav_open':
        return {
          handle: 'h1',
          calendars: false,
          contacts: true,
          calendarHome: null,
          contactsHome: '/dav/card/ada/',
        };
      case 'dav_collections':
        return books.map((book) => ({
          href: book.href,
          name: book.name,
          color: null,
          description: null,
          order: null,
          syncToken: `t${rev}`,
          supportsSync: true,
          etag: null,
          readOnly: book.readOnly === true,
        }));
      case 'dav_changes': {
        const since = args.token ? Number(String(args.token).slice(1)) : null;
        const within = ([href]: [string, unknown]) => href.startsWith(String(args.href));
        const changed = [...items]
          .filter(within)
          .filter(([, i]) => since == null || i.rev > since)
          .map(([href, i]) => ({ href, etag: i.etag }));
        const deleted =
          since == null
            ? []
            : [...removed]
                .filter(within)
                .filter(([, r]) => r > since)
                .map(([href]) => href);
        return { full: since == null, token: `t${rev}`, changed, deleted };
      }
      case 'dav_get':
        return (args.hrefs as string[]).map((href) => {
          const item = items.get(href);
          return item
            ? { href, etag: item.etag, data: item.data, status: null }
            : { href, etag: null, data: null, status: 404 };
        });
      case 'dav_put': {
        const href = String(args.href);
        const existing = items.get(href);
        if (args.etag == null && existing) throw { kind: 'conflict', message: 'exists' };
        if (args.etag != null && existing?.etag !== args.etag) {
          throw { kind: 'conflict', message: 'changed elsewhere' };
        }
        write(href, String(args.data));
        return items.get(href)!.etag;
      }
      case 'dav_delete': {
        const href = String(args.href);
        if (items.get(href)?.etag !== args.etag) throw { kind: 'conflict', message: 'x' };
        items.delete(href);
        rev += 1;
        removed.set(href, rev);
        return null;
      }
      default:
        throw { kind: 'input', message: `unexpected ${cmd}` };
    }
  };
  return { invoke, calls, items, write, books };
}

let server: ReturnType<typeof fakeServer>;

const signInAda = (carddav: Record<string, unknown> | null) => {
  h.accounts = [
    {
      email: ADA,
      kind: 'imap',
      imap: { host: 'mail.example.org', port: 993, security: 'tls', username: ADA, password: 'pw' },
      ...(carddav ? { carddav } : {}),
    },
  ];
};

/** Sync state kept in memory, standing in for IndexedDB. */
const saved = new Map<string, unknown>();
setDavSyncStoreForTests({
  get: async (key: string) => structuredClone(saved.get(key)),
  put: async (key: string, value: unknown) => void saved.set(key, structuredClone(value)),
  delete: async (key: string) => void saved.delete(key),
});

beforeEach(() => {
  saved.clear();
  server = fakeServer();
  setMailEngineForTests(server.invoke);
  h.remoteRequest.mockReset();
  signInAda({ url: 'https://carddav.example.org', username: ADA, password: 'card-pw' });
  resetContactsBackend(ADA);
});

afterEach(() => setMailEngineForTests(null));

const names = (list: unknown[] | null) =>
  (list || []).map((c) => (c as { full_name: string }).full_name).sort();

describe('which address book an account has', () => {
  it('is the Forward Email API for a Forward Email account', () => {
    h.accounts = [{ email: 'bob@forwardemail.net', aliasAuth: 'bob@forwardemail.net:pw' }];
    expect(contactsBackendFor('bob@forwardemail.net')).toBe(forwardEmailContacts);
  });

  it('is none for an account on a custom server with no contacts server', () => {
    signInAda(null);
    expect(contactsBackendFor(ADA)).toBeNull();
    expect(capabilitiesFor(ADA).contacts).toBe(false);
  });

  it('is its CardDAV server otherwise, shown as Contacts but not Calendar', async () => {
    expect(capabilitiesFor(ADA)).toMatchObject({ contacts: true, calendar: false });
    await contactsBackendFor(ADA)!.listContacts();
    expect(h.remoteRequest).not.toHaveBeenCalled();
    // Signed in to the contacts server with its own password, for contacts only.
    expect(server.calls.find((c) => c.cmd === 'dav_open')!.args).toMatchObject({
      kind: 'contacts',
      dav: { url: 'https://carddav.example.org', password: 'card-pw' },
    });
  });
});

describe('reading', () => {
  it('reads the address book once, then only what changed', async () => {
    const backend = contactsBackendFor(ADA)!;
    const first = await backend.listContacts();
    expect(names(first)).toEqual(['Bob Stone', 'Renée Dürr']);
    const bob = first!.find((c) => c.full_name === 'Bob Stone')!;
    expect(bob.emails).toEqual([{ value: 'bob@example.com' }]);
    expect(bob.phone_numbers).toEqual([{ value: '+1 555 0100' }]);

    server.write(`${BOOK}zoe.vcf`, vcard('zoe', 'Zoe Muller', 'zoe@example.net'));
    server.calls.length = 0;
    expect(names(await backend.listContacts())).toEqual(['Bob Stone', 'Renée Dürr', 'Zoe Muller']);
    const fetched = server.calls
      .filter((c) => c.cmd === 'dav_get')
      .flatMap((c) => c.args.hrefs as string[]);
    expect(fetched).toEqual([`${BOOK}zoe.vcf`]);
  });

  it('after the app restarts, asks only for what changed since the last time', async () => {
    await contactsBackendFor(ADA)!.listContacts();
    server.write(`${BOOK}zoe.vcf`, vcard('zoe', 'Zoe Muller', 'zoe@example.net'));
    resetContactsBackend(ADA);
    server.calls.length = 0;

    expect(names(await contactsBackendFor(ADA)!.listContacts())).toEqual([
      'Bob Stone',
      'Renée Dürr',
      'Zoe Muller',
    ]);
    const fetched = server.calls
      .filter((c) => c.cmd === 'dav_get')
      .flatMap((c) => c.args.hrefs as string[]);
    expect(fetched).toEqual([`${BOOK}zoe.vcf`]);
  });
});

describe('a new account with no address book yet', () => {
  it('gets one named Contacts the first time Contacts is opened, and only once', async () => {
    const books: string[] = [];
    const created: Array<Record<string, unknown>> = [];
    setMailEngineForTests(async (cmd, args = {}) => {
      switch (cmd) {
        case 'dav_open':
          return {
            handle: 'h2',
            calendars: false,
            contacts: true,
            calendarHome: null,
            contactsHome: '/dav/card/ada/',
          };
        case 'dav_collections':
          return books.map((href) => ({
            href,
            name: 'Contacts',
            color: null,
            description: null,
            order: null,
            syncToken: 't0',
            supportsSync: true,
            etag: null,
          }));
        case 'dav_create_address_book':
          created.push(args);
          books.push(String(args.href));
          return null;
        case 'dav_changes':
          return { full: true, token: 't0', changed: [], deleted: [] };
        default:
          throw { kind: 'input', message: `unexpected ${cmd}` };
      }
    });
    await closeDavAccount(ADA);
    resetContactsBackend(ADA);
    await expect(contactsBackendFor(ADA)!.listContacts()).resolves.toEqual([]);
    expect(created).toEqual([
      { kind: 'contacts', handle: 'h2', href: '/dav/card/ada/contacts/', name: 'Contacts' },
    ]);

    // Opened again later: it is there now, so nothing more is created.
    resetContactsBackend(ADA);
    await contactsBackendFor(ADA)!.listContacts();
    expect(created).toHaveLength(1);
  });
});

describe('writing', () => {
  it('creates a card named after its UID', async () => {
    const backend = contactsBackendFor(ADA)!;
    const created = await backend.createContact({
      content: vcard('new-1', 'New Person', 'new@example.org'),
      uid: 'new-1',
    });
    expect(hrefOfDavId(created.id)).toBe(`${BOOK}new-1.vcf`);
    expect(created.full_name).toBe('New Person');
  });

  it('gives an imported card without a UID one, as CardDAV requires', async () => {
    const backend = contactsBackendFor(ADA)!;
    const content = ['BEGIN:VCARD', 'VERSION:3.0', 'FN:No Uid', 'END:VCARD', ''].join('\r\n');
    const created = await backend.createContact({ content });
    const stored = server.items.get(hrefOfDavId(created.id))!.data;
    // After VERSION, which has to come right after BEGIN (RFC 6350 section 6.7.9).
    expect(stored).toMatch(/^BEGIN:VCARD\r\nVERSION:3\.0\r\nUID:[0-9a-f-]{36}\r\n/);
  });

  it('keeps the UID a card already has when it is edited', async () => {
    const backend = contactsBackendFor(ADA)!;
    const list = await backend.listContacts();
    const bob = list!.find((c) => c.full_name === 'Bob Stone')!;
    // The screen regenerates the card; this one came back without a UID.
    const edited = ['BEGIN:VCARD', 'VERSION:3.0', 'FN:Robert Stone', 'END:VCARD', ''].join('\r\n');
    await backend.updateContact(bob.id, { content: edited });
    expect(server.items.get(`${BOOK}bob.vcf`)!.data).toContain('UID:bob');
    expect(server.items.get(`${BOOK}bob.vcf`)!.data).toContain('FN:Robert Stone');
  });

  it('does not overwrite a change made elsewhere first', async () => {
    const backend = contactsBackendFor(ADA)!;
    const list = await backend.listContacts();
    const bob = list!.find((c) => c.full_name === 'Bob Stone')!;
    server.write(`${BOOK}bob.vcf`, vcard('bob', 'Bob (theirs)', 'bob@example.com'));
    await expect(
      backend.updateContact(bob.id, { content: vcard('bob', 'Bob (mine)', 'bob@example.com') }),
    ).rejects.toMatchObject({ kind: 'conflict' });
    expect(server.items.get(`${BOOK}bob.vcf`)!.data).toContain('Bob (theirs)');
  });

  it('deletes with the etag it read', async () => {
    const backend = contactsBackendFor(ADA)!;
    const list = await backend.listContacts();
    const renee = list!.find((c) => c.full_name === 'Renée Dürr')!;
    await backend.deleteContact(renee.id);
    expect(server.items.has(`${BOOK}renee.vcf`)).toBe(false);
  });
});

describe('an account with more than one address book', () => {
  const TEAM = '/dav/card/ada/team/';
  const DIRECTORY = '/dav/card/ada/company_shared_by_it/';
  // Nextcloud's "Recently contacted": addresses mail went to, kept by an app.
  const RECENT = '/dav/card/ada/z-app-generated--contactsinteraction--recent/';
  beforeEach(() => {
    server.books.push(
      { href: TEAM, name: 'Team' },
      { href: DIRECTORY, name: 'Company', readOnly: true },
      { href: RECENT, name: 'Recently contacted' },
    );
    server.write(`${TEAM}grace.vcf`, vcard('grace', 'Grace Hopper', 'grace@example.org'));
    server.write(`${DIRECTORY}it.vcf`, vcard('it', 'IT Helpdesk', 'it@example.org'));
    server.write(`${RECENT}r1.vcf`, vcard('r1', 'bob@example.com', 'bob@example.com'));
  });
  const writes = () =>
    server.calls.filter((c) => ['dav_put', 'dav_delete'].includes(c.cmd)).map((c) => c.args.href);

  it('shows the contacts of every one, but not the list an app keeps', async () => {
    const backend = contactsBackendFor(ADA)!;
    expect(names(await backend.listContacts())).toEqual([
      'Bob Stone',
      'Grace Hopper',
      'IT Helpdesk',
      'Renée Dürr',
    ]);
  });

  it('says which contacts are in an address book that cannot be changed', async () => {
    const backend = contactsBackendFor(ADA)!;
    const list = (await backend.listContacts())!;
    const locked = list.filter((c) => c.read_only === true).map((c) => c.full_name);
    expect(locked).toEqual(['IT Helpdesk']);
    // Read again from what was kept, the answer is the same.
    const again = (await backend.listContacts())!;
    expect(again.filter((c) => c.read_only === true).map((c) => c.full_name)).toEqual([
      'IT Helpdesk',
    ]);
  });

  it('saves an edit in the address book the contact is in', async () => {
    const backend = contactsBackendFor(ADA)!;
    const list = (await backend.listContacts())!;
    const grace = list.find((c) => c.full_name === 'Grace Hopper')!;
    await backend.updateContact(grace.id, {
      content: vcard('grace', 'Grace B. Hopper', 'grace@example.org'),
    });
    expect(writes()).toEqual([`${TEAM}grace.vcf`]);
    expect(server.items.get(`${TEAM}grace.vcf`)!.data).toContain('FN:Grace B. Hopper');
    expect(names(await backend.listContacts())).toContain('Grace B. Hopper');
  });

  it('removes a contact from the address book it is in', async () => {
    const backend = contactsBackendFor(ADA)!;
    const list = (await backend.listContacts())!;
    await backend.deleteContact(list.find((c) => c.full_name === 'Grace Hopper')!.id);
    expect(server.items.has(`${TEAM}grace.vcf`)).toBe(false);
    expect(names(await backend.listContacts())).not.toContain('Grace Hopper');
  });

  it('does not send a change to one it may only read', async () => {
    const backend = contactsBackendFor(ADA)!;
    const list = (await backend.listContacts())!;
    const helpdesk = list.find((c) => c.full_name === 'IT Helpdesk')!;
    await expect(
      backend.updateContact(helpdesk.id, { content: vcard('it', 'Changed', 'it@example.org') }),
    ).rejects.toMatchObject({ kind: 'readonly' });
    await expect(backend.deleteContact(helpdesk.id)).rejects.toMatchObject({ kind: 'readonly' });
    expect(writes()).toEqual([]);
  });

  it('puts a new contact in the first one it may change', async () => {
    server.books.reverse();
    server.books.shift(); // Recently contacted
    // Now: Company (read-only), Team, Contacts.
    const backend = contactsBackendFor(ADA)!;
    const created = await backend.createContact({
      content: vcard('alan', 'Alan Turing', 'alan@example.org'),
    });
    expect(hrefOfDavId(created.id)).toBe(`${TEAM}alan.vcf`);
  });
});

describe('address books that change on another device', () => {
  const TEAM = '/dav/card/ada/team/';
  beforeEach(() => {
    server.write(`${TEAM}grace.vcf`, vcard('grace', 'Grace Hopper', 'grace@example.org'));
  });

  it('shows one added there, and drops one removed there with its saved copy', async () => {
    const backend = contactsBackendFor(ADA)!;
    expect(names(await backend.listContacts())).toEqual(['Bob Stone', 'Renée Dürr']);

    server.books.push({ href: TEAM, name: 'Team' });
    expect(names(await backend.listContacts())).toContain('Grace Hopper');
    expect([...saved.keys()].filter((key) => key.endsWith(TEAM))).toHaveLength(1);

    server.books.pop();
    expect(names(await backend.listContacts())).toEqual(['Bob Stone', 'Renée Dürr']);
    expect([...saved.keys()].filter((key) => key.endsWith(TEAM))).toEqual([]);
  });

  it('still shows the others when one is gone by the time it is read', async () => {
    server.books.unshift({ href: TEAM, name: 'Team' });
    const backend = contactsBackendFor(ADA)!;
    await backend.listContacts();
    setMailEngineForTests(async (cmd, args = {}) => {
      if (cmd === 'dav_changes' && args.href === TEAM) {
        throw { kind: 'missing', message: 'That item is no longer on the server' };
      }
      return server.invoke(cmd, args);
    });
    expect(names(await backend.listContacts())).toEqual(['Bob Stone', 'Renée Dürr']);
  });

  it('still fails when the server cannot be reached', async () => {
    const backend = contactsBackendFor(ADA)!;
    await backend.listContacts();
    setMailEngineForTests(async (cmd, args = {}) => {
      if (cmd === 'dav_changes') throw { kind: 'network', message: 'offline' };
      return server.invoke(cmd, args);
    });
    await expect(backend.listContacts()).rejects.toMatchObject({ kind: 'network' });
  });
});

describe('a card the server cannot give just now', () => {
  /** The server lists the card but answers `status` for it, once. */
  const failOnce = (href: string, status: number) => {
    let failed = false;
    setMailEngineForTests(async (cmd, args = {}) => {
      const answer = await server.invoke(cmd, args);
      if (cmd !== 'dav_get' || failed) return answer;
      failed = true;
      return (answer as Array<{ href: string }>).map((item) =>
        item.href === href ? { href, etag: null, data: null, status } : item,
      );
    });
  };

  it('is kept as it was, and asked for again on the next sync', async () => {
    const backend = contactsBackendFor(ADA)!;
    await backend.listContacts();
    server.write(`${BOOK}bob.vcf`, vcard('bob', 'Robert Stone', 'bob@example.com'));
    failOnce(`${BOOK}bob.vcf`, 503);

    expect(names(await backend.listContacts())).toEqual(['Bob Stone', 'Renée Dürr']);
    // Also after a restart.
    resetContactsBackend(ADA);
    expect(names(await contactsBackendFor(ADA)!.listContacts())).toEqual([
      'Renée Dürr',
      'Robert Stone',
    ]);
  });

  it('is found on the next sync when it was never read before', async () => {
    const backend = contactsBackendFor(ADA)!;
    failOnce(`${BOOK}bob.vcf`, 500);
    expect(names(await backend.listContacts())).toEqual(['Renée Dürr']);
    expect(names(await backend.listContacts())).toEqual(['Bob Stone', 'Renée Dürr']);
  });

  it('is dropped when the server says it is gone', async () => {
    const backend = contactsBackendFor(ADA)!;
    await backend.listContacts();
    server.write(`${BOOK}bob.vcf`, vcard('bob', 'Robert Stone', 'bob@example.com'));
    failOnce(`${BOOK}bob.vcf`, 404);
    expect(names(await backend.listContacts())).toEqual(['Renée Dürr']);
  });
});

describe('reading vCard text', () => {
  it('reads a vCard 4 card with mailto and tel URIs', () => {
    const v4 = [
      'BEGIN:VCARD',
      'VERSION:4.0',
      'UID:urn:uuid:4fbe8971-0bc3-424c-9c26-36c3e1eff6b1',
      'FN:Ada Lovelace',
      'EMAIL:mailto:ada@example.org',
      'TEL;VALUE=uri:tel:+44-20-7946-0000',
      'END:VCARD',
    ].join('\r\n');
    const record = contactRecordFromVCard(v4, `${BOOK}ada.vcf`, null)!;
    expect(record.emails).toEqual([{ value: 'ada@example.org' }]);
    expect(record.phone_numbers).toEqual([{ value: '+44-20-7946-0000' }]);
    expect(record.uid).toBe('urn:uuid:4fbe8971-0bc3-424c-9c26-36c3e1eff6b1');
  });

  it('gives back nothing for text that is not a vCard', () => {
    expect(
      contactRecordFromVCard('BEGIN:VCALENDAR\r\nEND:VCALENDAR', `${BOOK}x.vcf`, null),
    ).toBeNull();
    expect(contactRecordFromVCard('nonsense', `${BOOK}x.vcf`, null)).toBeNull();
  });

  it('adds a UID only when there is none', () => {
    expect(withVCardUid(vcard('keep', 'A', 'a@x.org'), 'new')).toContain('UID:keep');
    expect(withVCardUid(vcard('keep', 'A', 'a@x.org'), 'new')).not.toContain('UID:new');
  });
});
