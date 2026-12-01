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
