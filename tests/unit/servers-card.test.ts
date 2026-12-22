/**
 * The Servers list in Settings, mounted for real: incoming mail, sending,
 * calendar and contacts in one place, each saying where it stands and opening
 * its own form in place.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';

const h = vi.hoisted(() => ({
  accounts: [] as Array<Record<string, unknown>>,
  local: new Map<string, string>(),
}));

vi.mock('../../src/utils/storage', () => {
  const setField = (email: string, field: string, value: unknown) => {
    const record = h.accounts.find((a) => a.email === email);
    if (!record) return false;
    if (value) record[field] = value;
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
vi.mock('../../src/utils/platform.js', () => ({ isTauriDesktop: true }));
vi.mock('../../src/utils/frame-isolation-probe', () => ({
  probeOpaqueFrameSupport: () => Promise.resolve(true),
}));

import ServersCard from '../../src/svelte/components/ServersCard.svelte';
import { setMailEngineForTests } from '../../src/backends/engine-bridge';
import {
  dismissSetup,
  finishAccountSetup,
  isSetupDismissed,
  setupProgress,
} from '../../src/backends/account-setup';

const KIM = 'kim@smallshop.example';
const IMAP = {
  host: 'mail.smallshop.example',
  port: 993,
  security: 'tls' as const,
  username: KIM,
  password: 'pw',
};

type Call = { cmd: string; args: Record<string, unknown> };
let calls: Call[];
let engine: (cmd: string, args: Record<string, unknown>) => unknown;
let card: ReturnType<typeof mount> | null = null;
let toasts: string[];

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await tick();
  flushSync();
};
const row = (kind: string) => document.querySelector(`[data-testid="servers-${kind}"]`)!;
const status = (kind: string) =>
  document.querySelector(`[data-testid="servers-${kind}-status"]`)?.textContent?.trim();
const buttonIn = (el: Element, label: string) =>
  Array.from(el.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label,
  ) as HTMLButtonElement;
const type = (id: string, value: string) => {
  const input = document.getElementById(id) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
const show = async () => {
  card = mount(ServersCard, {
    target: document.body,
    props: { account: KIM, incoming: IMAP, onToast: (m: string) => toasts.push(m) },
  });
  await settle();
};

beforeEach(() => {
  h.accounts = [{ email: KIM, kind: 'imap', imap: { ...IMAP } }];
  h.local.clear();
  setupProgress.set({});
  calls = [];
  toasts = [];
  engine = () => null;
  setMailEngineForTests(async (cmd, args = {}) => {
    if (cmd === 'mail_enabled') return true;
    calls.push({ cmd, args });
    return engine(cmd, args);
  });
});
afterEach(() => {
  if (card) unmount(card);
  card = null;
  document.body.innerHTML = '';
  setMailEngineForTests(null);
});

describe('the Servers list', () => {
  it('shows all four, with what is not set up yet', async () => {
    h.accounts[0].caldav = { url: 'https://cal.smallshop.example', username: KIM };
    await show();
    expect(row('incoming').textContent).toContain('mail.smallshop.example:993');
    expect(status('smtp')).toBe('Not set up');
    expect(status('calendar')).toBe('Set up');
    expect(row('calendar').textContent).toContain('cal.smallshop.example');
    expect(status('contacts')).toBe('Not set up');
  });

  it('does not try the password on an outgoing server of another provider', async () => {
    // The domain receives through Forward Email; the mailbox is elsewhere.
    engine = (cmd) =>
      cmd === 'mail_autoconfig'
        ? {
            source: 'mx',
            imap: { host: 'imap.forwardemail.net', port: 993, security: 'tls' },
            smtp: { host: 'smtp.forwardemail.net', port: 465, security: 'tls' },
          }
        : null;
    await show();
    buttonIn(document.body, 'Look up servers').click();
    await settle();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Nothing is published'));
    expect(calls.map((c) => c.cmd)).toContain('mail_autoconfig');
    expect(calls.filter((c) => c.cmd === 'smtp_test')).toEqual([]);
    expect(h.accounts[0].smtp).toBeUndefined();
  });

  it('still sets up sending from the settings of the server the account is on', async () => {
    engine = (cmd) =>
      cmd === 'mail_autoconfig'
        ? {
            source: 'dns',
            imap: { host: 'mail.smallshop.example', port: 993, security: 'tls' },
            smtp: { host: 'smtp.smallshop.example', port: 465, security: 'tls' },
          }
        : null;
    await show();
    buttonIn(document.body, 'Look up servers').click();
    await vi.waitFor(() => expect(status('smtp')).toBe('Set up'));
    expect(h.accounts[0].smtp).toMatchObject({ host: 'smtp.smallshop.example', password: 'pw' });
  });

  it('sets up sending in place, and closes the form once it is saved', async () => {
    await show();
    buttonIn(row('smtp'), 'Set up').click();
    await settle();
    expect(row('smtp').querySelector('[data-testid="outgoing-server-form"]')).not.toBeNull();

    type('smtp-host', 'smtp.smallshop.example');
    (row('smtp').querySelector('form') as HTMLFormElement).requestSubmit();
    await settle();
    expect(calls.find((c) => c.cmd === 'smtp_test')?.args.smtp).toMatchObject({
      host: 'smtp.smallshop.example',
      password: 'pw',
    });
    expect(h.accounts[0].smtp).toMatchObject({ host: 'smtp.smallshop.example' });
    expect(row('smtp').querySelector('form')).toBeNull();
    expect(status('smtp')).toBe('Set up');
    expect(row('smtp').textContent).toContain('smtp.smallshop.example');
  });

  it('turns on a calendar found in DNS, and starts the form from it otherwise', async () => {
    engine = (cmd) => {
      if (cmd === 'dav_autoconfig') {
        return { source: 'dns', caldav: 'https://cal.smallshop.example', carddav: null };
      }
      if (cmd === 'dav_test') {
        return { calendars: true, contacts: false, calendarHome: '/', contactsHome: null };
      }
      return null;
    };
    await finishAccountSetup(KIM);
    await show();
    expect(status('calendar')).toMatch(/DNS records/);

    buttonIn(row('calendar'), 'Set up').click();
    await settle();
    expect((document.getElementById('dav-calendar-url') as HTMLInputElement).value).toBe(
      'https://cal.smallshop.example',
    );
    buttonIn(row('calendar'), 'Close').click();
    await settle();

    buttonIn(row('calendar'), 'Turn on').click();
    await settle();
    expect(h.accounts[0].caldav).toEqual({ url: 'https://cal.smallshop.example', username: KIM });
    expect(status('calendar')).toBe('Set up');
    expect(toasts).toContain('Calendar is now available for this account.');
  });

  it('lets a calendar test that is taking long be cancelled, and saves nothing it answers later', async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    engine = async (cmd) => {
      if (cmd === 'dav_test') {
        await held;
        return { calendars: true, contacts: false, calendarHome: '/', contactsHome: null };
      }
      return null;
    };
    await show();
    buttonIn(row('calendar'), 'Set up').click();
    await settle();
    type('dav-calendar-url', 'https://cal.smallshop.example');
    (row('calendar').querySelector('form') as HTMLFormElement).requestSubmit();
    await settle();
    expect(buttonIn(row('calendar'), 'Checking…').disabled).toBe(true);

    const cancel = row('calendar').querySelector(
      '[data-testid="dav-server-cancel"]',
    ) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    cancel.click();
    await settle();
    // Still open, ready to try again
    expect(buttonIn(row('calendar'), 'Save').disabled).toBe(false);

    answer();
    await settle();
    expect(h.accounts[0].caldav).toBeUndefined();
    expect(toasts).toEqual([]);
  });

  it('says why a server did not work', async () => {
    engine = (cmd) => {
      if (cmd === 'dav_autoconfig') {
        return {
          source: 'provider',
          caldav: 'https://caldav.forwardemail.net',
          carddav: 'https://carddav.forwardemail.net',
        };
      }
      if (cmd === 'dav_test') throw { kind: 'auth', message: 'Unauthorized' };
      return null;
    };
    // Forward Email's hosts are only signed in to by themselves when the
    // account's mail is on Forward Email too.
    h.accounts[0].imap = { ...IMAP, host: 'imap.forwardemail.net' };
    await finishAccountSetup(KIM);
    await show();
    expect(status('contacts')).toMatch(/did not accept that username and password/);
    expect(buttonIn(row('contacts'), 'Fix')).toBeTruthy();
  });

  it('looks up what is missing without bringing back the closed mailbox card', async () => {
    engine = (cmd) => {
      if (cmd === 'mail_autoconfig') {
        return {
          source: 'domain',
          imap: { host: 'mail.smallshop.example', port: 993, security: 'tls', username: KIM },
          smtp: { host: 'smtp.smallshop.example', port: 465, security: 'tls', username: KIM },
        };
      }
      return null;
    };
    dismissSetup(KIM);
    await show();
    buttonIn(document.body, 'Look up servers').click();
    await settle();
    expect(calls.map((c) => c.cmd)).toEqual(
      expect.arrayContaining(['mail_autoconfig', 'smtp_test', 'dav_autoconfig']),
    );
    expect(h.accounts[0].smtp).toMatchObject({ host: 'smtp.smallshop.example' });
    expect(isSetupDismissed(KIM)).toBe(true);
    expect(document.body.textContent).toMatch(/Nothing is published for calendar or contacts/);
  });
});

describe('the connection check', () => {
  const report = (failAt?: string) => ({
    steps: ['dns', 'connect', 'tls', 'capabilities'].map((name) => ({
      name,
      ok: name !== failAt,
      ms: 12,
      detail: name === failAt ? 'The server closed the connection' : '',
      ...(name === failAt ? { kind: 'closed' } : {}),
    })),
    certificate: {
      subject: 'mail.smallshop.example',
      issuer: "Let's Encrypt",
      notAfter: '2027-03-01 00:00:00 UTC',
      fingerprint: 'AB:CD',
      trustedBySystem: true,
      trustedByYou: false,
    },
    tlsVersion: 'TLSv1_3',
    cipher: null,
    offers: ['IMAP4rev1', 'IDLE'],
    signIn: ['PLAIN'],
  });

  it('checks incoming and sending without a password, and copies a report without one', async () => {
    h.accounts[0].smtp = { ...IMAP, host: 'smtp.smallshop.example', port: 465 };
    engine = (cmd, args) => {
      if (cmd !== 'mail_diagnose') return null;
      const target = args.target as { protocol: string };
      return report(target.protocol === 'smtp' ? 'tls' : undefined);
    };
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void (copied = text) },
    });
    await show();

    (document.querySelector('[data-testid="connection-check-run"]') as HTMLButtonElement).click();
    await settle();

    const checks = calls.filter((c) => c.cmd === 'mail_diagnose').map((c) => c.args.target);
    expect(checks).toEqual([
      {
        protocol: 'imap',
        host: 'mail.smallshop.example',
        port: 993,
        security: 'tls',
      },
      {
        protocol: 'smtp',
        host: 'smtp.smallshop.example',
        port: 465,
        security: 'tls',
      },
    ]);
    const imap = document.querySelector('[data-testid="connection-check-imap"]')!.textContent!;
    expect(imap).toMatch(/Everything up to sign-in works/);
    expect(imap).toMatch(/Issued by Let's Encrypt/);
    const smtp = document.querySelector('[data-testid="connection-check-smtp"]')!.textContent!;
    expect(smtp).toMatch(/The server closed the connection/);

    (document.querySelector('[data-testid="connection-check-copy"]') as HTMLButtonElement).click();
    await settle();
    expect(copied).toMatch(/IMAP mail\.smallshop\.example:993/);
    expect(copied).toMatch(/FAIL tls/);
    expect(copied).not.toContain('pw');
    expect(toasts).toContain('Report copied');
  });
});

// Google's calendar takes no app password: a Gmail account signed in with
// one is offered Google's sign-in page for its calendar.
describe('a Gmail account with an app password', () => {
  const GMAIL_IMAP = { ...IMAP, host: 'imap.gmail.com' };
  const showGmail = async () => {
    h.accounts = [{ email: KIM, kind: 'imap', imap: { ...GMAIL_IMAP } }];
    card = mount(ServersCard, {
      target: document.body,
      props: { account: KIM, incoming: GMAIL_IMAP, onToast: (m: string) => toasts.push(m) },
    });
    await settle();
  };

  it('signs in with Google for the calendar and turns it on', async () => {
    engine = (cmd, args) => {
      if (cmd === 'oauth_providers') return ['google'];
      if (cmd === 'oauth_sign_in') {
        return { accessToken: 'at', refreshToken: 'rt', expiresIn: 3600, email: KIM };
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
    await showGmail();
    const button = document.querySelector(
      '[data-testid="servers-calendar-oauth"]',
    ) as HTMLButtonElement;
    expect(button.textContent?.trim()).toBe('Sign in with Google');
    button.click();
    await settle();
    await settle();
    expect(calls.find((c) => c.cmd === 'oauth_sign_in')?.args).toEqual({
      provider: 'google',
      access: ['calendar', 'contacts'],
    });
    expect(h.accounts[0].caldav).toMatchObject({ auth: 'bearer' });
    expect(status('calendar')).toBe('Set up');
    expect(document.querySelector('[data-testid="servers-calendar-oauth"]')).toBeNull();
    expect(toasts.join(' ')).toMatch(/Calendar and Contacts are now available/);
  });

  it('can be cancelled while the page of Google is open, and tried again', async () => {
    const answers: Array<{ resolve: (tokens: unknown) => void; reject: (error: unknown) => void }> =
      [];
    engine = (cmd) => {
      if (cmd === 'oauth_providers') return ['google'];
      if (cmd === 'oauth_sign_in') {
        return new Promise((resolve, reject) => answers.push({ resolve, reject }));
      }
      return null;
    };
    await showGmail();
    const button = (id: string) =>
      document.querySelector(`[data-testid="servers-calendar-${id}"]`) as HTMLButtonElement;
    button('oauth').click();
    await settle();
    expect(button('oauth').disabled).toBe(true);
    button('oauth-cancel').click();
    await settle();
    expect(button('oauth').disabled).toBe(false);
    expect(button('oauth-cancel')).toBeNull();

    // The engine ends the first when a second starts: not shown, and the
    // second is still waited for.
    button('oauth').click();
    await settle();
    expect(answers).toHaveLength(2);
    answers[0].reject({ kind: 'cancelled', message: 'Another sign-in was started in its place' });
    await settle();
    expect(toasts).toEqual([]);
    expect(button('oauth').disabled).toBe(true);

    // Finished on the page after Cancel: nothing is saved.
    button('oauth-cancel').click();
    answers[1].resolve({ accessToken: 'at', refreshToken: 'rt', expiresIn: 3600, email: KIM });
    await settle();
    expect(h.accounts[0].davOAuth).toBeUndefined();
    expect(h.accounts[0].caldav).toBeUndefined();
    expect(toasts).toEqual([]);
  });

  it('is not offered in a build without Google sign-in', async () => {
    engine = (cmd) => (cmd === 'oauth_providers' ? [] : null);
    await showGmail();
    expect(document.querySelector('[data-testid="servers-calendar-oauth"]')).toBeNull();
  });
});
