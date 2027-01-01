/**
 * The "Finish setting up" card above the message list, mounted for real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';

const h = vi.hoisted(() => ({
  accounts: [] as Array<Record<string, unknown>>,
  local: new Map<string, string>(),
}));

vi.mock('../../src/utils/storage', () => ({
  Local: {
    get: (key: string) => h.local.get(key) ?? null,
    set: (key: string, value: string) => h.local.set(key, value),
    remove: (key: string) => h.local.delete(key),
  },
  Accounts: {
    getAll: () => h.accounts,
    setField: (email: string, field: string, value: unknown) => {
      const record = h.accounts.find((a) => a.email === email);
      if (!record) return false;
      if (value) record[field] = value;
      else delete record[field];
      return true;
    },
  },
}));
vi.mock('../../src/utils/platform.js', () => ({ isTauriDesktop: true }));

import AccountSetupCard from '../../src/svelte/components/AccountSetupCard.svelte';
import { setMailEngineForTests } from '../../src/backends/engine-bridge';
import { finishAccountSetup, setupProgress } from '../../src/backends/account-setup';

const KIM = 'kim@smallshop.example';
let card: ReturnType<typeof mount> | null = null;
let opened = 0;
let davTests: Array<Record<string, unknown>> = [];

const settle = async () => {
  for (let i = 0; i < 8; i += 1) await tick();
  flushSync();
};
const item = (kind: string) => document.querySelector(`[data-testid="account-setup-${kind}"]`);
const show = async () => {
  card = mount(AccountSetupCard, {
    target: document.body,
    props: { account: KIM, onOpenSettings: () => (opened += 1) },
  });
  await settle();
};

beforeEach(() => {
  h.local.clear();
  h.accounts = [
    {
      email: KIM,
      kind: 'imap',
      imap: {
        host: 'mail.smallshop.example',
        port: 993,
        security: 'tls',
        username: KIM,
        password: 'pw',
      },
    },
  ];
  setupProgress.set({});
  opened = 0;
  davTests = [];
  setMailEngineForTests(async (cmd, args = {}) => {
    if (cmd === 'dav_autoconfig') {
      return { source: 'dns', caldav: 'https://cal.smallshop.example', carddav: null };
    }
    if (cmd === 'dav_test') {
      davTests.push(args);
      return { calendars: true, contacts: false, calendarHome: '/', contactsHome: null };
    }
    return null;
  });
});
afterEach(() => {
  if (card) unmount(card);
  card = null;
  document.body.innerHTML = '';
  setMailEngineForTests(null);
});

describe('the set-up card', () => {
  it('offers a calendar found in DNS and turns it on when asked', async () => {
    await finishAccountSetup(KIM);
    await show();
    expect(item('smtp')?.textContent).toMatch(/not set up/);
    expect(item('calendar')?.textContent).toMatch(/cal\.smallshop\.example/);
    expect(davTests).toEqual([]);

    (item('calendar')!.querySelector('button') as HTMLButtonElement).click();
    await settle();
    expect(davTests).toHaveLength(1);
    expect(h.accounts[0].caldav).toEqual({ url: 'https://cal.smallshop.example', username: KIM });
    expect(item('calendar')?.textContent).toMatch(/Calendar\s*cal\.smallshop\.example/);
  });

  it('sends the user to Settings for what was not found', async () => {
    await finishAccountSetup(KIM);
    await show();
    (item('smtp')!.querySelector('button') as HTMLButtonElement).click();
    expect(opened).toBe(1);
  });

  it('says why a server did not work in the bar itself, and reads out one line', async () => {
    setupProgress.set({
      [KIM]: {
        smtp: { state: 'failed', host: 'smtp.smallshop.example', message: 'Wrong password.' },
        calendar: { state: 'checking', host: 'cal.smallshop.example' },
        contacts: { state: 'missing' },
      },
    } as never);
    await show();
    expect(item('smtp')?.textContent).toMatch(
      /smtp\.smallshop\.example did not work: Wrong password\./,
    );
    const live = document.querySelectorAll('[data-testid="account-setup"] [role="status"]');
    expect(live).toHaveLength(1);
    expect(live[0].textContent).toBe('Finishing setting up.');
  });

  it('closes, and stays closed when shown again', async () => {
    await finishAccountSetup(KIM);
    await show();
    (
      document.querySelector('button[aria-label="Close the setup bar"]') as HTMLButtonElement
    ).click();
    await settle();
    expect(document.querySelector('[data-testid="account-setup"]')).toBeNull();
    unmount(card!);
    await show();
    expect(document.querySelector('[data-testid="account-setup"]')).toBeNull();
  });

  it('is not shown on a later start when everything is set up', async () => {
    h.accounts[0] = {
      ...h.accounts[0],
      smtp: {
        host: 'smtp.smallshop.example',
        port: 465,
        security: 'tls',
        username: KIM,
        password: 'pw',
      },
      caldav: { url: 'https://cal.smallshop.example', username: KIM },
      carddav: { url: 'https://card.smallshop.example', username: KIM },
    };
    await show();
    expect(document.querySelector('[data-testid="account-setup"]')).toBeNull();
  });

  it('is never shown for a Forward Email account', async () => {
    h.accounts = [{ email: KIM, aliasAuth: `${KIM}:pw` }];
    await show();
    expect(document.querySelector('[data-testid="account-setup"]')).toBeNull();
  });
});

// A Gmail account signs in to mail with an app password. Its calendar takes
// only Google's own sign-in page, so the run after sign-in finds nothing to
// turn on, and the bar used to say "All set up" without the calendar.
describe("the set-up card for an account whose calendar needs its provider's sign-in", () => {
  const GMAIL = {
    host: 'imap.gmail.com',
    port: 993,
    security: 'tls',
    username: KIM,
    password: 'app-password',
  };
  let providers: string[] = [];
  let signIns: Array<Record<string, unknown>> = [];
  let signInAnswer: () => Promise<unknown>;
  const oauthButton = () =>
    document.querySelector('[data-testid="account-setup-calendar-oauth"]') as HTMLButtonElement;

  beforeEach(() => {
    h.accounts = [
      {
        email: KIM,
        kind: 'imap',
        imap: { ...GMAIL },
        smtp: {
          host: 'smtp.gmail.com',
          port: 465,
          security: 'tls',
          username: KIM,
          password: 'app-password',
        },
        carddav: { url: 'https://www.googleapis.com/carddav/v1/', username: KIM },
      },
    ];
    providers = ['google'];
    signIns = [];
    signInAnswer = async () => ({
      accessToken: 'at',
      refreshToken: 'rt',
      expiresIn: 3600,
      email: KIM,
    });
    setMailEngineForTests(async (cmd, args = {}) => {
      if (cmd === 'oauth_providers') return providers;
      if (cmd === 'oauth_sign_in') {
        signIns.push(args);
        return signInAnswer();
      }
      if (cmd === 'dav_test') {
        davTests.push(args);
        return { calendars: true, contacts: false, calendarHome: '/', contactsHome: null };
      }
      return null;
    });
    // What the run after sign-in leaves for a calendar no password opens.
    setupProgress.set({ [KIM]: { calendar: { state: 'none' } } } as never);
  });

  it('offers the sign-in in the bar and turns the calendar on', async () => {
    await show();
    expect(document.querySelector('[data-testid="account-setup"]')?.textContent).toMatch(
      /Finish setting up/,
    );
    expect(item('calendar')?.textContent).toMatch(/not set up/);
    expect(oauthButton().textContent?.trim()).toBe('Sign in with Google');

    oauthButton().click();
    await settle();
    await settle();
    expect(signIns).toEqual([{ provider: 'google', access: ['calendar'] }]);
    expect(davTests).toHaveLength(1);
    expect((davTests[0].dav as { url: string; auth: string }).auth).toBe('bearer');
    expect(h.accounts[0].caldav).toMatchObject({ auth: 'bearer', username: KIM });
    expect(h.accounts[0].davOAuth).toEqual({ provider: 'google', refreshToken: 'rt' });
    expect(item('calendar')?.textContent).toMatch(/Calendar\s*apidata\.googleusercontent\.com/);
    expect(oauthButton()).toBeNull();
    expect(document.querySelector('[data-testid="account-setup"]')?.textContent).toMatch(
      /All set up/,
    );
  });

  it('says why in the bar when the sign-in did not finish, and can be tried again', async () => {
    signInAnswer = async () => {
      throw Object.assign(new Error('denied'), { kind: 'auth' });
    };
    await show();
    oauthButton().click();
    await settle();
    await settle();
    expect(h.accounts[0].caldav).toBeUndefined();
    expect(item('calendar')?.textContent).not.toMatch(/not set up/);
    expect(oauthButton().disabled).toBe(false);
    expect(oauthButton().textContent?.trim()).toBe('Sign in with Google');
  });

  it('can be cancelled while the page of Google is open', async () => {
    signInAnswer = () => new Promise(() => {});
    await show();
    oauthButton().click();
    await settle();
    expect(oauthButton().disabled).toBe(true);
    expect(oauthButton().textContent?.trim()).toBe('Waiting for the browser…');
    (
      document.querySelector(
        '[data-testid="account-setup-calendar-oauth-cancel"]',
      ) as HTMLButtonElement
    ).click();
    await settle();
    expect(oauthButton().disabled).toBe(false);
    expect(h.accounts[0].caldav).toBeUndefined();
  });

  it('lists no calendar in a build that cannot open the sign-in page', async () => {
    providers = [];
    await show();
    expect(item('calendar')).toBeNull();
    expect(oauthButton()).toBeNull();
  });
});
