/**
 * Signing in to a custom server, with the sign-in form mounted for real.
 * Most people type an address and a password and press Sign In: the lookup
 * runs then, the server fields stay out of the way, and only the incoming
 * server is waited for before the inbox opens. The fields appear when the
 * lookup finds nothing or the server cannot be reached.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';

const h = vi.hoisted(() => ({
  accounts: [] as Array<Record<string, unknown>>,
  local: new Map<string, string>(),
}));

vi.mock('../../src/utils/storage', () => {
  const store = {
    get: (key: string) => h.local.get(key) ?? null,
    set: (key: string, value: string) => h.local.set(key, value),
    remove: (key: string) => h.local.delete(key),
  };
  return {
    Local: store,
    Session: store,
    Accounts: {
      getAll: () => h.accounts,
      init: () => {},
      add: (email: string, data: Record<string, unknown>) => {
        h.accounts = [...h.accounts.filter((a) => a.email !== email), { email, ...data }];
        return true;
      },
      setActive: () => {},
      setField: (email: string, field: string, value: unknown) => {
        const record = h.accounts.find((a) => a.email === email);
        if (!record) return false;
        if (value) record[field] = value;
        else delete record[field];
        return true;
      },
      setSmtp(email: string, smtp: unknown) {
        return this.setField(email, 'smtp', smtp);
      },
    },
  };
});
vi.mock('../../src/utils/platform.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isTauri: true,
  isTauriDesktop: true,
  isTauriMobile: false,
}));
vi.mock('../../src/utils/frame-isolation-probe', () => ({
  probeOpaqueFrameSupport: () => Promise.resolve(true),
}));
vi.mock('../../src/utils/demo-mode', () => ({
  isDemoMode: () => false,
  cleanupDemoAccount: vi.fn(),
  activateDemoMode: vi.fn(),
}));

import Login from '../../src/svelte/Login.svelte';
import { MailEngineError, setMailEngineForTests } from '../../src/backends/engine-bridge';
import { resetMailBackendsForTests } from '../../src/backends';

const KIM = 'kim@smallshop.example';

type Call = { cmd: string; args: Record<string, unknown> };
let calls: Call[];
let engine: (cmd: string, args: Record<string, unknown>) => unknown;
let landed: string[];
let form: ReturnType<typeof mount> | null = null;

const settle = async () => {
  for (let i = 0; i < 8; i += 1) await tick();
  flushSync();
};
const byTestId = (id: string) => document.querySelector(`[data-testid="${id}"]`);
const button = (label: string) =>
  Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label,
  ) as HTMLButtonElement;
const type = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
};

const lookupFinds = (cmd: string) => {
  if (cmd === 'mail_autoconfig') {
    return {
      source: 'provider',
      imap: { host: 'imap.forwardemail.net', port: 993, security: 'tls', username: KIM },
      smtp: { host: 'smtp.forwardemail.net', port: 465, security: 'tls', username: KIM },
    };
  }
  return null;
};

const openCustomServerForm = async () => {
  form = mount(Login, {
    target: document.body,
    props: { onSuccess: (p: string) => landed.push(p) },
  });
  await settle();
  button('Use a custom IMAP server').click();
  await settle();
  type(document.querySelector('input[autocomplete="username"]') as HTMLInputElement, KIM);
  type(
    document.querySelector('input[autocomplete="current-password"]') as HTMLInputElement,
    'correct horse',
  );
  flushSync();
};

const signIn = async () => {
  (document.querySelector('form') as HTMLFormElement).requestSubmit();
  await settle();
};

beforeEach(() => {
  h.accounts = [];
  h.local.clear();
  calls = [];
  landed = [];
  engine = lookupFinds;
  resetMailBackendsForTests();
  setMailEngineForTests(async (cmd, args = {}) => {
    if (cmd === 'mail_enabled') return true;
    if (cmd === 'oauth_providers') return [];
    calls.push({ cmd, args });
    return engine(cmd, args);
  });
});
afterEach(() => {
  if (form) unmount(form);
  form = null;
  document.body.innerHTML = '';
  setMailEngineForTests(null);
});

describe('signing in to a custom server', () => {
  it('needs only an address and a password when the settings are published', async () => {
    await openCustomServerForm();
    // The server fields are out of the way, and the form says what signing
    // in will look up.
    expect(byTestId('imap-settings')).toBeNull();
    expect(byTestId('imap-lookup-note')?.textContent).toMatch(/your domain only/);

    await signIn();
    expect(calls.slice(0, 2).map((c) => c.cmd)).toEqual(['mail_autoconfig', 'mail_test']);
    expect(calls[1].args.imap).toMatchObject({
      host: 'imap.forwardemail.net',
      port: 993,
      username: KIM,
      password: 'correct horse',
    });
    expect(landed).toEqual(['/mailbox']);
    expect(h.accounts[0]).toMatchObject({ email: KIM, kind: 'imap' });
  });

  it('opens the inbox before the outgoing server has answered', async () => {
    let answerSmtp: () => void = () => {};
    engine = (cmd) =>
      cmd === 'smtp_test' ? new Promise<void>((r) => (answerSmtp = r)) : lookupFinds(cmd);
    await openCustomServerForm();
    await signIn();
    expect(landed).toEqual(['/mailbox']);
    expect(h.accounts[0].smtp).toBeUndefined();

    answerSmtp();
    await settle();
    expect(h.accounts[0].smtp).toMatchObject({ host: 'smtp.forwardemail.net' });
  });

  it('shows the server fields, and does not sign in, when nothing is published', async () => {
    engine = () => null;
    await openCustomServerForm();
    await signIn();
    expect(byTestId('imap-settings')).not.toBeNull();
    expect(byTestId('imap-lookup-note')?.textContent).toMatch(/No settings are published/);
    expect(calls.map((c) => c.cmd)).toEqual(['mail_autoconfig']);
    expect(landed).toEqual([]);

    // Typed in by hand, the next press signs in with them, without looking up again.
    type(document.getElementById('imap-host') as HTMLInputElement, 'mail.smallshop.example');
    await signIn();
    // Then, with the inbox open, the calendar and contacts lookup. No outgoing
    // server was suggested, so none is tried.
    expect(calls.map((c) => c.cmd)).toEqual(['mail_autoconfig', 'mail_test', 'dav_autoconfig']);
    expect(calls[1].args.imap).toMatchObject({ host: 'mail.smallshop.example' });
    expect(landed).toEqual(['/mailbox']);
  });

  it('keeps the fields hidden after a wrong password, and shows them when the server cannot be reached', async () => {
    engine = (cmd) => {
      if (cmd === 'mail_test') throw new MailEngineError('auth', 'Invalid credentials');
      return lookupFinds(cmd);
    };
    await openCustomServerForm();
    await signIn();
    expect(landed).toEqual([]);
    expect(byTestId('imap-settings')).toBeNull();
    expect(byTestId('imap-server-summary')?.textContent).toMatch(/imap\.forwardemail\.net:993/);

    engine = (cmd) => {
      if (cmd === 'mail_test') throw new MailEngineError('network', 'Connection refused');
      return lookupFinds(cmd);
    };
    await signIn();
    // Looked up once only: the address did not change.
    expect(calls.filter((c) => c.cmd === 'mail_autoconfig')).toHaveLength(1);
    expect(byTestId('imap-settings')).not.toBeNull();
    expect((document.getElementById('imap-host') as HTMLInputElement).value).toBe(
      'imap.forwardemail.net',
    );
  });
});
