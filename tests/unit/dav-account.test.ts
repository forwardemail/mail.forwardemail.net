/**
 * An account on a custom server keeps its calendar server and its contacts
 * server apart, because providers often put them on different hosts (Forward
 * Email has caldav.forwardemail.net and carddav.forwardemail.net), sometimes
 * with different passwords. The account records are kept in a plain array
 * standing in for storage; the settings code, the engine wrapper and the
 * backends are the real ones, with the engine answering from a script.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  accounts: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../src/utils/storage', () => ({
  Local: { get: () => null },
  Accounts: {
    getAll: () => h.accounts,
    setField: (email: string, field: string, value: unknown) => {
      const record = h.accounts.find((a) => a.email === email);
      if (!record) return false;
      if (value) record[field] = structuredClone(value);
      else delete record[field];
      return true;
    },
  },
}));
vi.mock('../../src/utils/platform.js', () => ({ isTauriDesktop: false }));
vi.mock('../../src/utils/remote', () => ({ Remote: { request: vi.fn() } }));

import { setMailEngineForTests } from '../../src/backends/engine-bridge';
import { davServerFor, saveDavServer, storedDavServerFor } from '../../src/backends/dav-account';
import { closeDavAccount, findDavServers } from '../../src/backends/dav-engine';
import { capabilitiesFor, capabilitiesVersion } from '../../src/backends/capabilities';
import { calendarBackendFor, resetCalendarBackend } from '../../src/backends/calendar';
import { contactsBackendFor, resetContactsBackend } from '../../src/backends/contacts';
import { get } from 'svelte/store';

const ADA = 'ada@smallshop.example';
const CAL_HOME = '/dav/cal/ada/';
const CARD_HOME = '/dav/card/ada/';

/**
 * Two servers on two hosts. Each handle remembers the host and kind it was
 * opened for, and a call naming a handle for the wrong kind is refused, as
 * the engine refuses an href outside the handle's home.
 */
function twoHosts() {
  let next = 0;
  const handles = new Map<string, { url: string; kind: string; password: string }>();
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const closed: string[] = [];
  const invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    if (cmd === 'dav_open') {
      const dav = args.dav as { url: string; password: string };
      const kind = String(args.kind);
      next += 1;
      const handle = `h${next}`;
      handles.set(handle, { url: dav.url, kind, password: dav.password });
      return {
        handle,
        calendars: kind === 'calendar',
        contacts: kind === 'contacts',
        calendarHome: kind === 'calendar' ? CAL_HOME : null,
        contactsHome: kind === 'contacts' ? CARD_HOME : null,
      };
    }
    if (cmd === 'dav_close') {
      closed.push(String(args.handle));
      handles.delete(String(args.handle));
      return null;
    }
    const opened = handles.get(String(args.handle));
    if (!opened) throw { kind: 'handle', message: 'not connected' };
    if (opened.kind !== args.kind) throw { kind: 'input', message: 'outside the home' };
    switch (cmd) {
      case 'dav_collections':
        return [
          {
            href: args.kind === 'calendar' ? `${CAL_HOME}personal/` : `${CARD_HOME}default/`,
            name: args.kind === 'calendar' ? 'Personal' : 'Contacts',
            color: null,
            description: null,
            order: null,
            syncToken: 't1',
            supportsSync: true,
            etag: null,
          },
        ];
      case 'dav_changes':
        return { full: true, token: 't1', changed: [], deleted: [] };
      default:
        throw { kind: 'input', message: `unexpected ${cmd}` };
    }
  };
  return { invoke, calls, handles, closed };
}

let engine: ReturnType<typeof twoHosts>;

const imap = { host: 'imap.forwardemail.net', port: 993, security: 'tls', username: ADA };

const signIn = (extra: Record<string, unknown> = {}, password = 'mail-pw') => {
  h.accounts = [{ email: ADA, kind: 'imap', imap: { ...imap, password }, ...extra }];
};

beforeEach(async () => {
  engine = twoHosts();
  setMailEngineForTests(engine.invoke);
  await closeDavAccount(ADA);
  resetCalendarBackend(ADA);
  resetContactsBackend(ADA);
});
afterEach(() => setMailEngineForTests(null));

describe('a calendar server and a contacts server on different hosts', () => {
  beforeEach(() =>
    signIn({
      caldav: { url: 'https://caldav.forwardemail.net', username: ADA },
      carddav: { url: 'https://carddav.forwardemail.net', username: ADA, password: 'card-pw' },
    }),
  );

  it('shows both, and each screen signs in to its own host', async () => {
    expect(capabilitiesFor(ADA)).toMatchObject({ calendar: true, contacts: true });
    await calendarBackendFor(ADA)!.listCalendars();
    await contactsBackendFor(ADA)!.listContacts();
    const opened = [...engine.handles.values()].map(({ url, kind, password }) => [
      kind,
      url,
      password,
    ]);
    expect(opened.sort()).toEqual([
      ['calendar', 'https://caldav.forwardemail.net', 'mail-pw'],
      ['contacts', 'https://carddav.forwardemail.net', 'card-pw'],
    ]);
  });

  it('closes one without the other when only one is changed', async () => {
    await calendarBackendFor(ADA)!.listCalendars();
    await contactsBackendFor(ADA)!.listContacts();
    await closeDavAccount(ADA, 'calendar');
    expect([...engine.handles.values()].map((o) => o.kind)).toEqual(['contacts']);
    // Contacts keeps working on the handle it had.
    engine.calls.length = 0;
    await contactsBackendFor(ADA)!.listContacts();
    expect(engine.calls.some((c) => c.cmd === 'dav_open')).toBe(false);
  });
});

describe('only one of the two', () => {
  it('shows Calendar alone with only a calendar server', () => {
    signIn({ caldav: { url: 'https://cal.example.org', username: ADA } });
    expect(capabilitiesFor(ADA)).toMatchObject({ calendar: true, contacts: false });
    expect(contactsBackendFor(ADA)).toBeNull();
    expect(calendarBackendFor(ADA)).not.toBeNull();
  });

  it('shows Contacts alone with only a contacts server', () => {
    signIn({ carddav: { url: 'https://card.example.org', username: ADA } });
    expect(capabilitiesFor(ADA)).toMatchObject({ calendar: false, contacts: true });
    expect(calendarBackendFor(ADA)).toBeNull();
  });

  it('is neither for a Forward Email account, whatever its record holds', () => {
    h.accounts = [
      {
        email: ADA,
        aliasAuth: `${ADA}:pw`,
        caldav: { url: 'https://cal.example.org', username: ADA, password: 'x' },
      },
    ];
    expect(davServerFor(ADA, 'calendar')).toBeNull();
    expect(capabilitiesFor(ADA)).toMatchObject({ calendar: true, contacts: true });
  });
});

describe('the password', () => {
  it('follows the incoming mail password when none was saved for the server', async () => {
    signIn({ caldav: { url: 'https://cal.example.org', username: ADA } }, 'old-pw');
    expect(davServerFor(ADA, 'calendar')?.password).toBe('old-pw');
    // The mail password is changed after signing in again.
    signIn({ caldav: { url: 'https://cal.example.org', username: ADA } }, 'new-pw');
    expect(davServerFor(ADA, 'calendar')?.password).toBe('new-pw');
  });

  it('is not stored a second time when the mail password is typed in', () => {
    signIn();
    expect(
      saveDavServer(ADA, 'calendar', {
        url: 'cal.example.org',
        username: ADA,
        password: 'mail-pw',
      }),
    ).toBe(true);
    expect(h.accounts[0].caldav).toEqual({ url: 'https://cal.example.org', username: ADA });
  });

  it('is kept when the server wants its own', () => {
    signIn();
    saveDavServer(ADA, 'contacts', {
      url: 'https://card.example.org',
      username: 'ada',
      password: 'app-pw',
    });
    expect(davServerFor(ADA, 'contacts')).toEqual({
      url: 'https://card.example.org',
      username: 'ada',
      password: 'app-pw',
    });
  });
});

describe('a certificate the user trusted', () => {
  // As `openssl x509 -fingerprint -sha256` prints it, and as typed bare.
  const MAIL_CERT = Array(32).fill('3F').join(':');
  const OWN_CERT_BARE = 'a1'.repeat(32);
  const OWN_CERT = Array(32).fill('A1').join(':');
  const homeServer = { ...imap, host: 'mail.home.example', trustedCert: MAIL_CERT };
  const openedWith = (kind: string) =>
    engine.calls.find((c) => c.cmd === 'dav_open' && c.args.kind === kind)?.args.dav as
      Record<string, unknown> | undefined;

  it('for incoming mail is used for a calendar server on the same host', async () => {
    h.accounts = [
      {
        email: ADA,
        kind: 'imap',
        imap: { ...homeServer, password: 'mail-pw' },
        caldav: { url: 'https://MAIL.home.example:5232/', username: ADA },
      },
    ];
    await calendarBackendFor(ADA)!.listCalendars();
    expect(openedWith('calendar')?.trustedCert).toBe(MAIL_CERT);
  });

  it('for incoming mail is not sent to a server on another host', async () => {
    h.accounts = [
      {
        email: ADA,
        kind: 'imap',
        imap: { ...homeServer, password: 'mail-pw' },
        carddav: { url: 'https://dav.home.example', username: ADA },
      },
    ];
    await contactsBackendFor(ADA)!.listContacts();
    expect(openedWith('contacts')).toBeDefined();
    expect(openedWith('contacts')).not.toHaveProperty('trustedCert');
  });

  it('for the server itself is saved written the usual way, and used in place of the mail one', async () => {
    h.accounts = [{ email: ADA, kind: 'imap', imap: { ...homeServer, password: 'mail-pw' } }];
    expect(
      saveDavServer(ADA, 'calendar', {
        url: 'https://mail.home.example',
        username: ADA,
        trustedCert: OWN_CERT_BARE,
      }),
    ).toBe(true);
    expect(h.accounts[0].caldav).toEqual({
      url: 'https://mail.home.example',
      username: ADA,
      trustedCert: OWN_CERT,
    });
    await calendarBackendFor(ADA)!.listCalendars();
    expect(openedWith('calendar')?.trustedCert).toBe(OWN_CERT);
  });

  it('is dropped when it is not a SHA-256 fingerprint', () => {
    signIn();
    saveDavServer(ADA, 'calendar', {
      url: 'https://cal.example.org',
      username: ADA,
      trustedCert: 'not a fingerprint',
    });
    expect(h.accounts[0].caldav).toEqual({ url: 'https://cal.example.org', username: ADA });
  });
});

describe('saving', () => {
  it('refuses an address that is not https and leaves the record alone', () => {
    signIn();
    expect(saveDavServer(ADA, 'calendar', { url: 'http://cal.example.org', username: ADA })).toBe(
      false,
    );
    expect(h.accounts[0].caldav).toBeUndefined();
  });

  it('tells the screens to show or hide Calendar again', () => {
    signIn();
    const before = get(capabilitiesVersion);
    saveDavServer(ADA, 'calendar', { url: 'https://cal.example.org', username: ADA });
    expect(get(capabilitiesVersion)).toBe(before + 1);
    expect(capabilitiesFor(ADA).calendar).toBe(true);
    saveDavServer(ADA, 'calendar', null);
    expect(capabilitiesFor(ADA).calendar).toBe(false);
  });
});

describe('a record saved before the two were split', () => {
  const legacy = {
    url: 'https://dav.example.org',
    username: ADA,
    password: 'pw',
    calendars: true,
    contacts: true,
  };

  it('is read as the same server for what it was found to have', () => {
    signIn({ dav: { ...legacy, contacts: false } });
    expect(storedDavServerFor(ADA, 'calendar')?.url).toBe('https://dav.example.org');
    expect(storedDavServerFor(ADA, 'contacts')).toBeNull();
  });

  it('keeps the other one when one is changed', () => {
    signIn({ dav: legacy });
    saveDavServer(ADA, 'calendar', { url: 'https://cal.example.org', username: ADA });
    const record = h.accounts[0];
    expect(record.dav).toBeUndefined();
    expect(record.caldav).toEqual({ url: 'https://cal.example.org', username: ADA });
    expect(record.carddav).toEqual({
      url: 'https://dav.example.org',
      username: ADA,
      password: 'pw',
    });
  });

  it('keeps the other one when one is removed', () => {
    signIn({ dav: legacy });
    saveDavServer(ADA, 'contacts', null);
    expect(capabilitiesFor(ADA)).toMatchObject({ calendar: true, contacts: false });
    expect(h.accounts[0].dav).toBeUndefined();
  });
});

describe('looking up the addresses', () => {
  it('gives each one apart, as the engine found them', async () => {
    setMailEngineForTests(async (cmd, args) => {
      expect(cmd).toBe('dav_autoconfig');
      expect(args).toEqual({ email: ADA });
      return {
        source: 'provider',
        caldav: 'https://caldav.forwardemail.net',
        carddav: 'https://carddav.forwardemail.net',
      };
    });
    await expect(findDavServers(` ${ADA} `)).resolves.toEqual({
      source: 'provider',
      calendar: 'https://caldav.forwardemail.net',
      contacts: 'https://carddav.forwardemail.net',
    });
  });

  it('drops an address that is not https, and answers nothing when none is left', async () => {
    setMailEngineForTests(async () => ({
      source: 'dns',
      caldav: 'http://cal.example.org',
      carddav: null,
    }));
    await expect(findDavServers(ADA)).resolves.toBeNull();
    setMailEngineForTests(async () => null);
    await expect(findDavServers(ADA)).resolves.toBeNull();
  });
});
