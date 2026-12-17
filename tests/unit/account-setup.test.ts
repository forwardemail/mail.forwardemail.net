/**
 * After signing in to a custom server, the inbox opens and the rest of the
 * set-up is found in the background: the outgoing server that came with the
 * looked-up settings, and the calendar and contacts servers. Forward Email's
 * own hosts are signed in to with the same password; an address found in DNS
 * waits for the user. The account records are kept in a plain array standing
 * in for storage, and the engine answers from a script; the set-up code and
 * the settings code are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const h = vi.hoisted(() => ({
  accounts: [] as Array<Record<string, unknown>>,
  local: new Map<string, string>(),
  remoteRequest: vi.fn(),
}));

vi.mock('../../src/utils/storage', () => {
  const setField = (email: string, field: string, value: unknown) => {
    const record = h.accounts.find((a) => a.email === email);
    if (!record) return false;
    if (value) record[field] = structuredClone(value);
    else delete record[field];
    return true;
  };
  return {
    Local: {
      get: (key: string) => h.local.get(key) ?? null,
      set: (key: string, value: string) => h.local.set(key, value),
      remove: (key: string) => h.local.delete(key),
    },
    Accounts: {
      getAll: () => h.accounts,
      setField,
      setSmtp: (email: string, smtp: unknown) => setField(email, 'smtp', smtp),
    },
  };
});
vi.mock('../../src/utils/platform.js', () => ({ isTauriDesktop: false }));
vi.mock('../../src/utils/remote', () => ({
  Remote: { request: (...a: unknown[]) => h.remoteRequest(...a) },
}));

import { MailEngineError, setMailEngineForTests } from '../../src/backends/engine-bridge';
import {
  dismissSetup,
  finishAccountSetup,
  isSetupDismissed,
  setupFor,
  setupProgress,
  turnOnDavServer,
} from '../../src/backends/account-setup';
import { capabilitiesFor } from '../../src/backends/capabilities';
import { saveDavServer } from '../../src/backends/dav-account';

const KIM = 'kim@smallshop.example';
const imap = {
  host: 'imap.forwardemail.net',
  port: 993,
  security: 'tls',
  username: KIM,
  password: 'correct horse',
};
const suggestedSmtp = {
  host: 'smtp.forwardemail.net',
  port: 465,
  security: 'tls' as const,
  username: KIM,
};

type Call = { cmd: string; args: Record<string, unknown> };
let calls: Call[];
let engine: (cmd: string, args: Record<string, unknown>) => unknown;
const only = (cmd: string) => calls.filter((c) => c.cmd === cmd);

/** Forward Email hosts the domain's mail, and both servers take the password. */
const forwardEmailDomain = (cmd: string, args: Record<string, unknown>) => {
  if (cmd === 'dav_autoconfig') {
    return {
      source: 'provider',
      caldav: 'https://caldav.forwardemail.net',
      carddav: 'https://carddav.forwardemail.net',
    };
  }
  if (cmd === 'dav_test') {
    const url = (args.dav as { url: string }).url;
    return {
      calendars: url.includes('caldav'),
      contacts: url.includes('carddav'),
      calendarHome: null,
      contactsHome: null,
    };
  }
  return null;
};

const setup = () => setupFor(KIM, get(setupProgress));

beforeEach(() => {
  h.accounts = [{ email: KIM, kind: 'imap', imap: { ...imap } }];
  h.local.clear();
  h.remoteRequest.mockReset();
  setupProgress.set({});
  calls = [];
  engine = forwardEmailDomain;
  setMailEngineForTests(async (cmd, args = {}) => {
    calls.push({ cmd, args });
    return engine(cmd, args);
  });
});
afterEach(() => {
  vi.useRealTimers();
  setMailEngineForTests(null);
  // Nothing in any of this is asked of Forward Email's API.
  expect(h.remoteRequest).not.toHaveBeenCalled();
});

describe('sending', () => {
  it('saves the suggested outgoing server when it takes the same password', async () => {
    await finishAccountSetup(KIM, { suggestedSmtp });
    expect(only('smtp_test')[0].args).toEqual({
      smtp: { ...suggestedSmtp, password: 'correct horse' },
    });
    expect(h.accounts[0].smtp).toEqual({ ...suggestedSmtp, password: 'correct horse' });
    expect(setup().smtp).toEqual({ state: 'done', host: 'smtp.forwardemail.net' });
  });

  it('says it did not work, and saves nothing, when the password is refused', async () => {
    engine = (cmd, args) => {
      if (cmd === 'smtp_test') throw new MailEngineError('auth', 'Authentication failed');
      return forwardEmailDomain(cmd, args);
    };
    await finishAccountSetup(KIM, { suggestedSmtp });
    expect(h.accounts[0].smtp).toBeUndefined();
    expect(setup().smtp).toMatchObject({ state: 'failed', host: 'smtp.forwardemail.net' });
  });

  it('gives up on an outgoing server that never answers after ten seconds', async () => {
    vi.useFakeTimers();
    engine = (cmd, args) =>
      cmd === 'smtp_test' ? new Promise(() => {}) : forwardEmailDomain(cmd, args);
    const done = finishAccountSetup(KIM, { suggestedSmtp });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(setup().smtp).toMatchObject({ state: 'checking', host: 'smtp.forwardemail.net' });
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    expect(setup().smtp).toMatchObject({ state: 'failed', message: expect.stringMatching(/time/) });
    expect(h.accounts[0].smtp).toBeUndefined();
  });

  it('tries nothing when the lookup suggested no outgoing server', async () => {
    await finishAccountSetup(KIM);
    expect(only('smtp_test')).toEqual([]);
    expect(setup().smtp).toEqual({ state: 'missing' });
  });

  it('leaves an outgoing server saved earlier alone', async () => {
    const own = { ...suggestedSmtp, host: 'smtp.own.example', password: 'other' };
    h.accounts[0].smtp = own;
    await finishAccountSetup(KIM, { suggestedSmtp });
    expect(only('smtp_test')).toEqual([]);
    expect(h.accounts[0].smtp).toEqual(own);
  });
});

describe('calendar and contacts on Forward Email hosts', () => {
  it('are signed in to with the mail password and turned on, keeping no second password', async () => {
    await finishAccountSetup(KIM);
    const tested = only('dav_test').map((c) => c.args.dav);
    expect(tested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: 'https://caldav.forwardemail.net',
          username: KIM,
          password: 'correct horse',
        }),
        expect.objectContaining({
          url: 'https://carddav.forwardemail.net',
          username: KIM,
          password: 'correct horse',
        }),
      ]),
    );
    expect(h.accounts[0].caldav).toEqual({ url: 'https://caldav.forwardemail.net', username: KIM });
    expect(h.accounts[0].carddav).toEqual({
      url: 'https://carddav.forwardemail.net',
      username: KIM,
    });
    expect(capabilitiesFor(KIM)).toMatchObject({ calendar: true, contacts: true });
    expect(setup()).toMatchObject({
      calendar: { state: 'done', host: 'caldav.forwardemail.net' },
      contacts: { state: 'done', host: 'carddav.forwardemail.net' },
    });
  });

  it('trust the certificate trusted for incoming mail only on the same host', async () => {
    const print = Array(32).fill('5C').join(':');
    h.accounts = [
      {
        email: KIM,
        kind: 'imap',
        imap: { ...imap, host: 'caldav.forwardemail.net', trustedCert: print },
      },
    ];
    await finishAccountSetup(KIM);
    const sent = (url: string) =>
      only('dav_test').find((c) => (c.args.dav as { url: string }).url === url)?.args.dav;
    expect(sent('https://caldav.forwardemail.net')).toMatchObject({ trustedCert: print });
    expect(sent('https://carddav.forwardemail.net')).toBeDefined();
    expect(sent('https://carddav.forwardemail.net')).not.toHaveProperty('trustedCert');
  });

  it('are left off, saying why, when the server refuses the password', async () => {
    engine = (cmd, args) => {
      if (cmd === 'dav_test') throw new MailEngineError('auth', 'Unauthorized');
      return forwardEmailDomain(cmd, args);
    };
    await finishAccountSetup(KIM);
    expect(h.accounts[0].caldav).toBeUndefined();
    expect(capabilitiesFor(KIM)).toMatchObject({ calendar: false, contacts: false });
    expect(setup().calendar).toMatchObject({
      state: 'failed',
      message: expect.stringMatching(/did not accept/),
    });
  });

  it('only look for the one not set up yet', async () => {
    saveDavServer(KIM, 'calendar', { url: 'https://cal.own.example', username: KIM });
    await finishAccountSetup(KIM);
    expect(only('dav_test').map((c) => (c.args.dav as { url: string }).url)).toEqual([
      'https://carddav.forwardemail.net',
    ]);
    expect(h.accounts[0].caldav).toEqual({ url: 'https://cal.own.example', username: KIM });
  });
});

describe('a domain that receives through Forward Email but keeps its mailbox elsewhere', () => {
  // MX points at Forward Email (forwarding), IMAP is a different provider.
  // The IMAP password belongs to that provider and must not go to Forward
  // Email's calendar and contacts hosts without the user's OK.
  beforeEach(() => {
    h.accounts[0].imap = { ...imap, host: 'imap.otherhost.example', password: 'other host pw' };
  });

  it('offers the Forward Email hosts and sends them no password', async () => {
    await finishAccountSetup(KIM);
    expect(only('dav_test')).toEqual([]);
    expect(h.accounts[0].caldav).toBeUndefined();
    expect(h.accounts[0].carddav).toBeUndefined();
    expect(setup()).toMatchObject({
      calendar: { state: 'found', url: 'https://caldav.forwardemail.net' },
      contacts: { state: 'found', url: 'https://carddav.forwardemail.net' },
    });
  });

  it('does not mistake a host that merely contains the name for Forward Email', async () => {
    h.accounts[0].imap = { ...imap, host: 'imap.forwardemail.net.attacker.example' };
    await finishAccountSetup(KIM);
    expect(only('dav_test')).toEqual([]);
  });

  it('signs in once the user turns it on', async () => {
    await finishAccountSetup(KIM);
    await expect(turnOnDavServer(KIM, 'calendar', 'https://caldav.forwardemail.net')).resolves.toBe(
      true,
    );
    expect(only('dav_test')).toHaveLength(1);
  });
});

describe('calendar and contacts found in DNS', () => {
  beforeEach(() => {
    engine = (cmd, args) =>
      cmd === 'dav_autoconfig'
        ? { source: 'dns', caldav: 'https://cal.smallshop.example', carddav: null }
        : forwardEmailDomain(cmd, args);
  });

  it('are only offered: no password goes to an address from unsigned DNS', async () => {
    await finishAccountSetup(KIM);
    expect(only('dav_test')).toEqual([]);
    expect(setup()).toMatchObject({
      calendar: { state: 'found', url: 'https://cal.smallshop.example' },
      contacts: { state: 'missing' },
    });
    expect(capabilitiesFor(KIM).calendar).toBe(false);
  });

  it('are turned on when the user says so', async () => {
    await finishAccountSetup(KIM);
    engine = () => ({ calendars: true, contacts: false, calendarHome: '/', contactsHome: null });
    await expect(turnOnDavServer(KIM, 'calendar', 'https://cal.smallshop.example')).resolves.toBe(
      true,
    );
    expect(capabilitiesFor(KIM).calendar).toBe(true);
    expect(setup().calendar).toEqual({ state: 'done', host: 'cal.smallshop.example' });
  });

  it('are not turned on when the server has no calendars there', async () => {
    engine = () => ({ calendars: false, contacts: true, calendarHome: null, contactsHome: '/' });
    await expect(turnOnDavServer(KIM, 'calendar', 'https://cal.smallshop.example')).resolves.toBe(
      false,
    );
    expect(setup().calendar).toMatchObject({
      state: 'failed',
      message: 'The server has no calendars for this account.',
    });
  });
});

describe('an account that signs in through its provider page', () => {
  it('sends no password anywhere, since it has none', async () => {
    h.accounts[0].imap = { ...imap, password: '', auth: 'xoauth2' };
    await finishAccountSetup(KIM, { suggestedSmtp });
    expect(only('dav_test')).toEqual([]);
    expect(only('smtp_test')).toEqual([]);
    expect(setup().calendar).toMatchObject({ state: 'failed' });
  });
});

describe('what the card shows', () => {
  it('follows what is saved, so a server removed in Settings shows as not set up', async () => {
    await finishAccountSetup(KIM);
    saveDavServer(KIM, 'contacts', null);
    expect(setup().contacts).toEqual({ state: 'missing' });
  });

  it('stays closed once closed, until the account signs in again', async () => {
    dismissSetup(KIM);
    expect(isSetupDismissed(KIM)).toBe(true);
    await finishAccountSetup(KIM);
    expect(isSetupDismissed(KIM)).toBe(false);
  });

  it('runs nothing for a Forward Email account', async () => {
    h.accounts = [{ email: 'bob@forwardemail.net', aliasAuth: 'bob@forwardemail.net:pw' }];
    await finishAccountSetup('bob@forwardemail.net', { suggestedSmtp });
    expect(calls).toEqual([]);
  });
});

// Few providers publish their calendar and contacts servers in DNS, so
// nothing was found for the big ones. Those known by their mail server are
// tried with the same password, and those with none are left alone.
describe('calendar and contacts on a known provider', () => {
  const onServer = (host: string) => {
    h.accounts[0].imap = { ...imap, host };
  };
  const takesPassword = (cmd: string) =>
    cmd === 'dav_test'
      ? { calendars: true, contacts: true, calendarHome: null, contactsHome: null }
      : null;

  it('are turned on at the provider own servers, with the mail password', async () => {
    onServer('imap.mail.me.com');
    engine = takesPassword;
    await finishAccountSetup(KIM);

    expect(only('dav_autoconfig')).toEqual([]);
    expect(
      only('dav_test')
        .map((c) => (c.args.dav as { url: string }).url)
        .sort(),
    ).toEqual(['https://caldav.icloud.com', 'https://contacts.icloud.com']);
    expect(setup().calendar).toEqual({ state: 'done', host: 'caldav.icloud.com' });
    expect(setup().contacts).toEqual({ state: 'done', host: 'contacts.icloud.com' });
    expect(capabilitiesFor(KIM)).toMatchObject({ calendar: true, contacts: true });
  });

  it('go by the server signed in to, not the address: the password is that provider own', async () => {
    h.accounts[0].email = 'kim@icloud.com';
    h.accounts[0].imap = { ...imap, host: 'imap.smallshop.example', username: 'kim@icloud.com' };
    engine = (cmd) => (cmd === 'dav_autoconfig' ? null : takesPassword(cmd));
    await finishAccountSetup('kim@icloud.com');
    expect(only('dav_test')).toEqual([]);
  });

  it('offer nothing when the provider has none for mail apps, and ask no one', async () => {
    for (const host of ['outlook.office365.com', '127.0.0.1']) {
      onServer(host);
      if (host === '127.0.0.1') onServer('outlook.office365.com');
      setupProgress.set({});
      calls = [];
      await finishAccountSetup(KIM);
      expect(only('dav_test')).toEqual([]);
      expect(only('dav_autoconfig')).toEqual([]);
      expect(setup().calendar).toEqual({ state: 'none' });
      expect(setup().contacts).toEqual({ state: 'none' });
    }
  });

  it('turn on what Gmail offers mail apps: contacts, and no calendar', async () => {
    onServer('imap.gmail.com');
    engine = takesPassword;
    await finishAccountSetup(KIM);
    expect(only('dav_test').map((c) => (c.args.dav as { url: string }).url)).toEqual([
      `https://www.googleapis.com/carddav/v1/principals/${encodeURIComponent(KIM)}/lists/default/`,
    ]);
    expect(setup().calendar).toEqual({ state: 'none' });
    expect(setup().contacts).toEqual({ state: 'done', host: 'www.googleapis.com' });
  });

  it('offer nothing, and no error, when the provider servers do not take the password', async () => {
    onServer('imap.mail.yahoo.com');
    engine = (cmd) => {
      if (cmd === 'dav_test') throw new MailEngineError('auth', 'refused');
      return null;
    };
    await finishAccountSetup(KIM);
    expect(only('dav_test')).toHaveLength(2);
    expect(setup().calendar).toEqual({ state: 'none' });
    expect(setup().contacts).toEqual({ state: 'none' });
  });
});
