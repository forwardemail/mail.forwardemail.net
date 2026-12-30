/**
 * Signing in on the desktop, with the sign-in form mounted for real. The
 * address comes first: its domain's mail exchanger says whether it is on
 * Forward Email, and only then is the password asked for, so it goes only to
 * where it belongs. For an address elsewhere the server fields open, filled
 * with what the lookup found and empty where it found nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';

const h = vi.hoisted(() => ({
  accounts: [] as Array<Record<string, unknown>>,
  local: new Map<string, string>(),
  // Whether this engine can isolate the email frame, and when it says so.
  probe: () => Promise.resolve(true),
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
  probeOpaqueFrameSupport: () => h.probe(),
}));
vi.mock('../../src/utils/demo-mode', () => ({
  isDemoMode: () => false,
  cleanupDemoAccount: vi.fn(),
  activateDemoMode: vi.fn(),
}));

import Login from '../../src/svelte/Login.svelte';
import { MailEngineError, setMailEngineForTests } from '../../src/backends/engine-bridge';
import { resetMailBackendsForTests } from '../../src/backends';
import {
  cleanImapSettings,
  securityForPort,
  tidyServerInput,
} from '../../src/backends/imap-account';
import { Remote } from '../../src/utils/remote';

const KIM = 'kim@smallshop.example';
const ADA = 'ada@forwardemail.example';

type Call = { cmd: string; args: Record<string, unknown> };
let calls: Call[];
let engine: (cmd: string, args: Record<string, unknown>) => unknown;
let landed: string[];
let api: Array<{ authHeader?: string }>;
let oauthAvailable: string[];
let form: ReturnType<typeof mount> | null = null;
// Forward Email's own answer to "is this domain yours?" (GET /v1/mail-route):
// the domains it says yes to, whether it answers at all, and what it was asked.
let ours: string[];
let apiUp: boolean;
let asked: string[];

const settle = async () => {
  // (a turn of the timers too: asking the API about a domain takes one)
  await new Promise((resolve) => setTimeout(resolve, 0));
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
const emailField = () => document.getElementById('login-email') as HTMLInputElement;
const passwordField = () => document.getElementById('login-password') as HTMLInputElement | null;
const submit = async () => {
  (document.querySelector('form') as HTMLFormElement).requestSubmit();
  await settle();
};
const commands = () => calls.map((c) => c.cmd);

// Kim's domain is elsewhere, with its settings published; Ada's is on
// Forward Email.
const world = (cmd: string, args: Record<string, unknown>) => {
  if (cmd === 'mail_route') {
    return String(args.email).endsWith('@forwardemail.example') ? 'forwardemail' : 'other';
  }
  if (cmd === 'mail_autoconfig') {
    return {
      source: 'domain',
      imap: { host: 'mail.smallshop.example', port: 993, security: 'tls', username: KIM },
      smtp: { host: 'mail.smallshop.example', port: 465, security: 'tls', username: KIM },
    };
  }
  return null;
};

const mountForm = async () => {
  form = mount(Login, {
    target: document.body,
    props: { onSuccess: (p: string) => landed.push(p) },
  });
  await settle();
};

/** Step one: the address, then Continue. */
const continueAs = async (address: string) => {
  await mountForm();
  type(emailField(), address);
  await submit();
};

beforeEach(() => {
  h.probe = () => Promise.resolve(true);
  h.accounts = [];
  h.local.clear();
  calls = [];
  landed = [];
  api = [];
  oauthAvailable = [];
  engine = world;
  resetMailBackendsForTests();
  setMailEngineForTests(async (cmd, args = {}) => {
    if (cmd === 'mail_enabled') return true;
    if (cmd === 'oauth_providers') return oauthAvailable;
    calls.push({ cmd, args });
    return engine(cmd, args);
  });
  ours = [];
  apiUp = true;
  asked = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname !== '/v1/mail-route') throw new Error(`unexpected request to ${url}`);
      asked.push(url.search);
      if (!apiUp) throw new TypeError('Failed to fetch');
      const route = ours.includes(url.searchParams.get('domain') || '') ? 'forwardemail' : 'other';
      return new Response(JSON.stringify({ route }), { status: 200 });
    }),
  );
  vi.spyOn(Remote, 'request').mockImplementation(async (_action, _params, options) => {
    api.push(options as { authHeader?: string });
    return [] as never;
  });
});
afterEach(() => {
  if (form) unmount(form);
  form = null;
  document.body.innerHTML = '';
  setMailEngineForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('before the app knows which sign-in it offers', () => {
  // The desktop check takes up to a few seconds on first launch. A password
  // typed in that time must not go to Forward Email for an address that may
  // be elsewhere, so the form shows the address alone and cannot be sent.
  let answer: (supported: boolean) => void;
  beforeEach(() => {
    h.probe = () =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      });
  });
  const kind = () => document.querySelector('form')?.getAttribute('data-sign-in');
  const sendButton = () => document.querySelector('button[type="submit"]') as HTMLButtonElement;

  it('shows the address alone and sends nothing while it checks', async () => {
    await mountForm();
    expect(kind()).toBe('checking');
    expect(passwordField()).toBeNull();
    expect(sendButton().disabled).toBe(true);

    type(emailField(), ADA);
    await submit();
    expect(calls).toEqual([]);
    expect(api).toEqual([]);
  });

  it('becomes the two-step form when custom servers can be offered', async () => {
    await mountForm();
    answer(true);
    await settle();
    expect(kind()).toBe('two-step');
    expect(passwordField()).toBeNull();
    expect(sendButton().disabled).toBe(false);
  });

  it('becomes the Forward Email form, password included, when they cannot', async () => {
    await mountForm();
    answer(false);
    await settle();
    expect(kind()).toBe('one-step');
    expect(passwordField()).not.toBeNull();
    expect(sendButton().disabled).toBe(false);
  });
});

describe('step one: the address', () => {
  it('asks for the address alone, and says what checking it sends', async () => {
    await mountForm();
    expect(passwordField()).toBeNull();
    expect(button('Continue')).toBeTruthy();
    expect(byTestId('route-note')?.textContent?.replace(/\s+/g, ' ')).toMatch(
      /Thunderbird's public directory is asked\. It gets your domain only, never your address/,
    );
    expect(byTestId('account-kind')).toBeNull();
  });

  it('wants a full address before checking anything', async () => {
    await continueAs('kim');
    expect(calls).toEqual([]);
    expect(document.getElementById('login-error')?.textContent).toMatch(/full email address/);
    expect(passwordField()).toBeNull();
  });

  it('checks the route with the address alone', async () => {
    await continueAs(KIM);
    expect(calls[0]).toEqual({ cmd: 'mail_route', args: { email: KIM } });
  });
});

describe('an address on Forward Email', () => {
  it('signs in through the API, and nothing is looked up or sent to a server', async () => {
    await continueAs(ADA);
    expect(commands()).toEqual(['mail_route']);
    expect(emailField().readOnly).toBe(true);
    expect(document.activeElement?.id).toBe('login-password');
    expect(byTestId('imap-settings')).toBeNull();
    expect(document.body.textContent).toMatch(/alias email and generated password/);

    type(passwordField()!, 'generated-password');
    await submit();
    expect(api).toHaveLength(1);
    expect(api[0].authHeader).toBeTruthy();
    expect(commands()).toEqual(['mail_route']);
    expect(landed).toEqual(['/mailbox']);
  });

  it('can still be set up as a custom server', async () => {
    await continueAs(ADA);
    (byTestId('use-other-server') as HTMLButtonElement).click();
    await settle();
    expect(commands()).toEqual(['mail_route', 'mail_autoconfig']);
    expect(byTestId('imap-settings')).not.toBeNull();
  });
});

describe('an address elsewhere', () => {
  it('opens the server fields filled from the lookup, and the password goes only to that server', async () => {
    await continueAs(KIM);
    expect(commands()).toEqual(['mail_route', 'mail_autoconfig']);
    expect(byTestId('imap-settings')).not.toBeNull();
    expect((document.getElementById('imap-host') as HTMLInputElement).value).toBe(
      'mail.smallshop.example',
    );
    // The same as the address, so the field is left for it to be used.
    expect((document.getElementById('imap-username') as HTMLInputElement).value).toBe('');
    expect(byTestId('imap-lookup-note')?.textContent).toMatch(/smallshop\.example/);
    expect(document.activeElement?.id).toBe('login-password');
    expect(document.body.textContent).not.toMatch(/Sign up/);

    type(passwordField()!, 'correct horse');
    await submit();
    expect(api).toEqual([]);
    expect(commands().slice(0, 3)).toEqual(['mail_route', 'mail_autoconfig', 'mail_test']);
    expect(calls[2].args.imap).toMatchObject({
      host: 'mail.smallshop.example',
      port: 993,
      username: KIM,
      password: 'correct horse',
    });
    expect(landed).toEqual(['/mailbox']);
    expect(h.accounts[0]).toMatchObject({ email: KIM, kind: 'imap' });
  });

  it('opens the inbox before the outgoing server has answered', async () => {
    let answerSmtp: () => void = () => {};
    engine = (cmd, args) =>
      cmd === 'smtp_test' ? new Promise<void>((r) => (answerSmtp = r)) : world(cmd, args);
    await continueAs(KIM);
    type(passwordField()!, 'correct horse');
    await submit();
    expect(landed).toEqual(['/mailbox']);
    expect(h.accounts[0].smtp).toBeUndefined();

    answerSmtp();
    await settle();
    expect(h.accounts[0].smtp).toMatchObject({ host: 'mail.smallshop.example' });
  });

  it('lets a sign-in to a server that does not answer be cancelled, and saves nothing', async () => {
    let answer: () => void = () => {};
    engine = (cmd, args) =>
      cmd === 'mail_test' ? new Promise<void>((r) => (answer = r)) : world(cmd, args);
    await continueAs(KIM);
    type(passwordField()!, 'correct horse');
    await submit();
    expect(button('Signing in...').disabled).toBe(true);

    (byTestId('sign-in-cancel') as HTMLButtonElement).click();
    await settle();
    expect(byTestId('sign-in-cancel')).toBeNull();
    expect(button('Sign In').disabled).toBe(false);

    // The server answers after all: the user is not signed in behind their back
    answer();
    await settle();
    expect(landed).toEqual([]);
    expect(h.accounts).toEqual([]);
    expect(document.getElementById('login-error')).toBeNull();
  });

  it('leaves the fields empty for the user when nothing is published', async () => {
    engine = (cmd, args) => (cmd === 'mail_autoconfig' ? null : world(cmd, args));
    await continueAs(KIM);
    expect((document.getElementById('imap-host') as HTMLInputElement).value).toBe('');
    expect(byTestId('imap-lookup-note')?.textContent).toMatch(/No settings were found/);
    expect(document.activeElement?.id).toBe('imap-host');

    type(passwordField()!, 'correct horse');
    await submit();
    expect(commands()).not.toContain('mail_test');
    expect(document.getElementById('login-error')?.textContent).toMatch(/incoming mail server/);

    type(document.getElementById('imap-host') as HTMLInputElement, 'mail.smallshop.example');
    await submit();
    // With the inbox open, the calendar and contacts lookup. No outgoing
    // server was found, so none is tried.
    expect(commands()).toEqual(['mail_route', 'mail_autoconfig', 'mail_test', 'dav_autoconfig']);
    expect(api).toEqual([]);
    expect(landed).toEqual(['/mailbox']);
  });

  it('keeps focus on the password after a wrong one, and on the server when it cannot be reached', async () => {
    engine = (cmd, args) => {
      if (cmd === 'mail_test') throw new MailEngineError('auth', 'Invalid credentials');
      return world(cmd, args);
    };
    await continueAs(KIM);
    type(passwordField()!, 'wrong');
    await submit();
    expect(landed).toEqual([]);
    expect(passwordField()!.getAttribute('aria-invalid')).toBe('true');

    engine = (cmd, args) => {
      if (cmd === 'mail_test') throw new MailEngineError('network', 'Connection refused');
      return world(cmd, args);
    };
    await submit();
    expect(commands().filter((c) => c === 'mail_autoconfig')).toHaveLength(1);
    expect(document.activeElement?.id).toBe('imap-host');
  });

  it('points to the provider sign-in button where mail has no other way in', async () => {
    oauthAvailable = ['google', 'microsoft'];
    engine = (cmd, args) =>
      cmd === 'mail_autoconfig'
        ? {
            source: 'provider',
            imap: { host: 'outlook.office365.com', port: 993, security: 'tls', username: '' },
            smtp: null,
          }
        : world(cmd, args);
    await continueAs('kim@outlook.com');
    expect(byTestId('oauth-sign-in')?.textContent).toMatch(/Sign in with Microsoft/);
    // Google's sign-in is for its calendars and contacts only, not mail.
    expect(byTestId('oauth-sign-in')?.textContent).not.toMatch(/Google/);
    expect(byTestId('imap-lookup-hint')?.textContent).toMatch(/Sign in with Microsoft/);
    expect(document.activeElement?.getAttribute('data-oauth')).toBe('microsoft');
  });

  it('signs Gmail in over IMAP with an app password, not the Google page', async () => {
    oauthAvailable = ['google', 'microsoft'];
    engine = (cmd, args) =>
      cmd === 'mail_autoconfig'
        ? {
            source: 'provider',
            imap: { host: 'imap.gmail.com', port: 993, security: 'tls', username: '' },
            smtp: null,
          }
        : world(cmd, args);
    await continueAs('kim@gmail.com');
    expect(document.querySelector('[data-oauth="google"]')).toBeNull();
    expect(byTestId('imap-lookup-hint')?.textContent).toMatch(/app password/);
    expect(document.activeElement).toBe(passwordField());
  });

  it('says why a password was refused for a provider known to want an app password', async () => {
    engine = (cmd, args) => {
      if (cmd === 'mail_test') throw new MailEngineError('auth', 'AUTHENTICATIONFAILED');
      return world(cmd, args);
    };
    await continueAs('ada@icloud.com');
    type(passwordField()!, 'apple-account-password');
    await submit();
    expect(document.getElementById('login-error')?.textContent).toMatch(
      /iCloud Mail needs an app password here/,
    );
  });
});

describe('the password of a provider that wants another one', () => {
  const help = () => byTestId('provider-password-help');
  const link = () => help()?.querySelector('a') as HTMLAnchorElement | null;
  const hostedAt = (host: string) => {
    engine = (cmd, args) =>
      cmd === 'mail_autoconfig'
        ? {
            source: 'provider',
            imap: { host, port: 993, security: 'tls', username: '' },
            smtp: null,
          }
        : world(cmd, args);
  };

  it('says under the password field what to enter and where to get it, before any attempt', async () => {
    hostedAt('imap.mail.me.com');
    await continueAs('ada@icloud.com');
    expect(help()?.textContent).toMatch(/iCloud Mail needs an app password here/);
    expect(link()?.textContent?.trim()).toBe('Create an app password');
    expect(link()?.href).toBe('https://support.apple.com/102654');
    // (a page outside the app: in the browser, and told nothing about here)
    expect(link()?.target).toBe('_blank');
    expect(link()?.rel).toBe('noopener noreferrer');
  });

  it('keeps the link after a refused password, with what to enter said once', async () => {
    hostedAt('imap.mail.me.com');
    engine = ((before) => (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'mail_test') throw new MailEngineError('auth', 'AUTHENTICATIONFAILED');
      return before(cmd, args);
    })(engine);
    await continueAs('ada@icloud.com');
    type(passwordField()!, 'apple-account-password');
    await submit();
    expect(document.getElementById('login-error')?.textContent).toMatch(
      /iCloud Mail needs an app password here/,
    );
    expect(help()?.textContent).not.toMatch(/needs an app password/);
    expect(link()?.href).toBe('https://support.apple.com/102654');
  });

  it('links Gmail and Googlemail to the page that makes app passwords', async () => {
    for (const address of ['kim@gmail.com', 'kim@googlemail.com']) {
      hostedAt('imap.gmail.com');
      await continueAs(address);
      expect(byTestId('imap-lookup-hint')?.textContent).toMatch(/app password/);
      expect(link()?.href).toBe('https://myaccount.google.com/apppasswords');
      unmount(form!);
      form = null;
      document.body.innerHTML = '';
    }
  });

  it('knows a company address by the provider that hosts its mail', async () => {
    hostedAt('imap.gmail.com');
    await continueAs(KIM);
    expect(link()?.href).toBe('https://myaccount.google.com/apppasswords');
  });

  it('says of Outlook.com that no password works, not where to make one', async () => {
    hostedAt('outlook.office365.com');
    await continueAs('kim@outlook.com');
    expect(link()?.textContent?.trim()).toBe('Why passwords are not accepted');
    expect(new URL(link()!.href).hostname).toBe('support.microsoft.com');
  });

  it('says nothing for a server that is no known provider', async () => {
    await continueAs(KIM);
    expect(passwordField()).not.toBeNull();
    expect(help()).toBeNull();
  });
});

describe('a server typed the way help pages write it', () => {
  const field = (id: string) => document.getElementById(id) as HTMLInputElement;
  const security = () => (document.getElementById('imap-security') as HTMLSelectElement).value;
  const leave = async (input: HTMLInputElement) => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new FocusEvent('blur'));
    await settle();
  };
  const choose = async (value: string) => {
    const select = document.getElementById('imap-security') as HTMLSelectElement;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
  };
  const nothingPublished = () => {
    engine = (cmd, args) => (cmd === 'mail_autoconfig' ? null : world(cmd, args));
  };

  it('moves a port written after the name into its own field, with the security it goes with', async () => {
    nothingPublished();
    await continueAs(KIM);
    type(field('imap-host'), ' imap.smallshop.example:143 ');
    await leave(field('imap-host'));
    expect(field('imap-host').value).toBe('imap.smallshop.example');
    expect(field('imap-port').value).toBe('143');
    expect(security()).toBe('starttls');
  });

  it('reads an address down to the server name', async () => {
    nothingPublished();
    await continueAs(KIM);
    type(field('imap-port'), '143');
    await leave(field('imap-port'));
    expect(security()).toBe('starttls');
    type(field('imap-host'), 'imaps://kim@Mail.smallshop.example:993/INBOX');
    await leave(field('imap-host'));
    expect(field('imap-host').value).toBe('Mail.smallshop.example');
    expect(field('imap-port').value).toBe('993');
    expect(security()).toBe('tls');
  });

  it('follows a well-known port with its security once the field is left, and leaves any other port alone', async () => {
    nothingPublished();
    await continueAs(KIM);
    expect(security()).toBe('tls');
    // "1433" passes through "143" on the way: nothing changes key by key.
    for (const soFar of ['1', '14', '143', '1433']) type(field('imap-port'), soFar);
    await leave(field('imap-port'));
    expect(security()).toBe('tls');
    type(field('imap-port'), '143');
    await leave(field('imap-port'));
    expect(security()).toBe('starttls');
    type(field('imap-port'), '1143');
    await leave(field('imap-port'));
    expect(security()).toBe('starttls');
    type(field('imap-port'), '993');
    await leave(field('imap-port'));
    expect(security()).toBe('tls');
  });

  it('keeps a security picked by hand, whatever port is typed after it', async () => {
    nothingPublished();
    await continueAs(KIM);
    type(field('imap-port'), '143');
    await leave(field('imap-port'));
    expect(security()).toBe('starttls');
    // A server that takes SSL/TLS on 143: pick it, then put the port back.
    await choose('tls');
    expect(field('imap-port').value).toBe('993');
    type(field('imap-port'), '143');
    await leave(field('imap-port'));
    expect(security()).toBe('tls');

    type(passwordField()!, 'correct horse');
    type(field('imap-host'), 'mail.smallshop.example');
    await submit();
    expect(calls.find((c) => c.cmd === 'mail_test')?.args.imap).toMatchObject({
      port: 143,
      security: 'tls',
    });
  });

  it('keeps published settings that pair a well-known port with the other security', async () => {
    engine = (cmd, args) =>
      cmd === 'mail_autoconfig'
        ? {
            source: 'domain',
            imap: { host: 'mail.smallshop.example', port: 143, security: 'tls', username: KIM },
            smtp: null,
          }
        : world(cmd, args);
    await continueAs(KIM);
    type(passwordField()!, 'correct horse');
    await submit();
    expect(calls.find((c) => c.cmd === 'mail_test')?.args.imap).toMatchObject({
      port: 143,
      security: 'tls',
    });
  });

  it('signs in to the bare name when Enter is pressed before the field is left', async () => {
    nothingPublished();
    await continueAs(KIM);
    type(passwordField()!, 'correct horse');
    type(field('imap-host'), 'mail.smallshop.example:143');
    await submit();
    const test = calls.find((c) => c.cmd === 'mail_test');
    expect(test?.args.imap).toMatchObject({
      host: 'mail.smallshop.example',
      port: 143,
      security: 'starttls',
    });
    expect(landed).toEqual(['/mailbox']);
  });
});

describe('a server name taken apart', () => {
  it('is returned bare, with the port and security the text gave', () => {
    for (const [typed, want] of [
      ['imap.example.com', { host: 'imap.example.com' }],
      ['  imap.example.com.  ', { host: 'imap.example.com' }],
      ['imap.example.com:993', { host: 'imap.example.com', port: 993 }],
      ['imaps://imap.example.com', { host: 'imap.example.com', security: 'tls' }],
      ['smtps://smtp.example.com:465/', { host: 'smtp.example.com', port: 465, security: 'tls' }],
      ['imap://imap.example.com:143', { host: 'imap.example.com', port: 143 }],
      ['https://mail.example.com/webmail?x=1#top', { host: 'mail.example.com' }],
      ['user@imap.example.com', { host: 'imap.example.com' }],
      ['[2001:db8::7]', { host: '2001:db8::7' }],
      ['[2001:db8::7]:993', { host: '2001:db8::7', port: 993 }],
      // No brackets, so the last group is part of the address, not a port.
      ['2001:db8::7', { host: '2001:db8::7' }],
      ['192.0.2.10:1143', { host: '192.0.2.10', port: 1143 }],
      // Not a port a server can have: left as typed, for the engine to refuse.
      ['imap.example.com:0', { host: 'imap.example.com:0' }],
      ['imap.example.com:99999', { host: 'imap.example.com:99999' }],
      ['//imap.example.com/', { host: 'imap.example.com' }],
      ['', { host: '' }],
    ] as const) {
      expect(tidyServerInput(typed), typed).toEqual(want);
    }
    expect(tidyServerInput(undefined)).toEqual({ host: '' });
  });

  it('knows which security the well-known ports go with', () => {
    expect([993, 465].map(securityForPort)).toEqual(['tls', 'tls']);
    expect([143, 587, 25, 2525].map(securityForPort)).toEqual(Array(4).fill('starttls'));
    expect(['993', ' 587 '].map(securityForPort)).toEqual(['tls', 'starttls']);
    expect([1143, 0, NaN, '', 'abc', null].map(securityForPort)).toEqual(Array(6).fill(null));
  });

  it('is what gets saved, however the server was typed', () => {
    const typed = {
      host: 'imaps://imap.example.com:993/',
      port: 993,
      security: 'tls',
      username: 'kim',
      password: 'pw',
    };
    expect(cleanImapSettings(typed)?.host).toBe('imap.example.com');
    expect(cleanImapSettings({ ...typed, host: '[2001:db8::7]' })?.host).toBe('2001:db8::7');
    expect(cleanImapSettings({ ...typed, host: 'imap://' })).toBeNull();
    // A port after the name that is not the port given is a mistake.
    expect(cleanImapSettings({ ...typed, host: 'imap.example.com:1143' })).toBeNull();
    expect(cleanImapSettings({ ...typed, host: 'imap.example.com:993' })?.port).toBe(993);
  });
});

// A password goes to Forward Email only for an address known to be on
// Forward Email. Where that cannot be found out, none is asked for.
describe('an address that could not be checked', () => {
  beforeEach(() => {
    engine = (cmd, args) => (cmd === 'mail_route' ? 'unknown' : world(cmd, args));
    apiUp = false;
  });

  it('asks for no password, and says to try again', async () => {
    await continueAs(KIM);
    expect(passwordField()).toBeNull();
    expect(document.getElementById('login-error')?.textContent).toMatch(
      /Could not check where this address is hosted/,
    );
    expect(document.querySelector('[role="radio"]')).toBeNull();
    expect(api).toEqual([]);

    // the same address again, once the lookup answers
    engine = world;
    await submit();
    expect(byTestId('imap-settings')).not.toBeNull();
    expect(document.getElementById('login-error')).toBeNull();
  });

  it('still lets another provider be set up by hand', async () => {
    await continueAs(KIM);
    (byTestId('custom-imap-toggle') as HTMLButtonElement).click();
    await settle();
    expect(commands()).toEqual(['mail_route', 'mail_autoconfig']);
    expect((document.getElementById('imap-host') as HTMLInputElement).value).toBe(
      'mail.smallshop.example',
    );
    type(passwordField()!, 'the-other-password');
    await submit();
    expect(api).toEqual([]);
  });

  it('signs in to Forward Email when Forward Email says the domain is its own', async () => {
    apiUp = true;
    ours = ['smallshop.example'];
    await continueAs(KIM);
    expect(byTestId('imap-settings')).toBeNull();
    type(passwordField()!, 'generated-password');
    await submit();
    expect(api).toHaveLength(1);
    expect(landed).toEqual(['/mailbox']);
  });
});

// A Forward Email domain behind another provider's spam filter has that
// filter as its mail exchanger. Forward Email knows the domain as its own,
// and is asked with the domain alone.
describe('a Forward Email address whose mail exchanger is another provider', () => {
  it('signs in to Forward Email, which was asked about the domain and nothing else', async () => {
    ours = ['smallshop.example'];
    await continueAs(KIM);
    expect(asked).toEqual(['?domain=smallshop.example']);
    expect(byTestId('imap-settings')).toBeNull();
    expect(document.querySelector('[role="radio"]')).toBeNull();

    type(passwordField()!, 'generated-password');
    await submit();
    expect(api).toHaveLength(1);
    expect(commands()).toEqual(['mail_route']);
    expect(landed).toEqual(['/mailbox']);
  });

  it('has no way to send the password to Forward Email when the domain is not its own', async () => {
    await continueAs(KIM);
    expect(asked).toEqual(['?domain=smallshop.example']);
    expect(byTestId('imap-settings')).not.toBeNull();
    expect(document.querySelector('[role="radio"]')).toBeNull();
    expect(button('Forward Email')).toBeUndefined();
    type(passwordField()!, 'the-other-password');
    await submit();
    expect(api).toEqual([]);
  });

  it('asks nobody about an address at a provider known by its domain', async () => {
    await continueAs('someone@gmail.com');
    expect(asked).toEqual([]);
    expect(commands()).not.toContain('mail_route');
    expect(byTestId('imap-settings')).not.toBeNull();
  });
});

describe('when the address cannot be looked up just now', () => {
  beforeEach(() => {
    engine = (cmd, args) => {
      if (cmd === 'mail_route') throw new Error('Too many lookups. Try again in a minute.');
      return world(cmd, args);
    };
  });

  it('goes by what Forward Email says about the domain', async () => {
    await continueAs(KIM);
    expect(asked).toEqual(['?domain=smallshop.example']);
    expect(byTestId('imap-settings')).not.toBeNull();
    expect(api).toEqual([]);
  });

  it('asks for no password when Forward Email cannot be asked either', async () => {
    apiUp = false;
    await continueAs(KIM);
    expect(passwordField()).toBeNull();
    expect(api).toEqual([]);
  });
});

// A lookup that takes a while: the form says so after a moment, and Cancel
// or Change stops it. One that answers at once shows no busy state at all.
describe('a slow lookup', () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const sendButton = () => document.querySelector('button[type="submit"]') as HTMLButtonElement;
  const hang = () => new Promise(() => {});

  it('shows that it is checking after a moment, and Cancel leaves the address to change', async () => {
    engine = (cmd, args) => (cmd === 'mail_route' ? hang() : world(cmd, args));
    vi.stubGlobal('fetch', vi.fn(hang));
    await continueAs(KIM);
    expect(sendButton().textContent?.trim()).toBe('Continue');
    expect(byTestId('lookup-cancel')).toBeNull();
    await wait(400);
    flushSync();
    expect(sendButton().textContent?.trim()).toBe('Checking...');
    (byTestId('lookup-cancel') as HTMLButtonElement).click();
    await settle();
    expect(byTestId('lookup-cancel')).toBeNull();
    expect(passwordField()).toBeNull();
    expect(emailField().readOnly).toBe(false);
    expect(document.activeElement?.id).toBe('login-email');
    expect(sendButton().disabled).toBe(false);
    expect(document.getElementById('login-error')).toBeNull();
  });

  it('can be cancelled while finding the server, leaving the fields to fill in', async () => {
    engine = (cmd, args) => (cmd === 'mail_autoconfig' ? hang() : world(cmd, args));
    await continueAs(KIM);
    await wait(400);
    flushSync();
    expect(byTestId('imap-lookup-note')?.textContent).toMatch(/Looking up your server settings/);
    (byTestId('lookup-cancel') as HTMLButtonElement).click();
    await settle();
    expect(byTestId('imap-settings')).not.toBeNull();
    expect((document.getElementById('imap-host') as HTMLInputElement).value).toBe('');
    expect(document.activeElement?.id).toBe('imap-host');
    expect(byTestId('imap-lookup-note')?.textContent?.trim()).toBe('');
    expect(sendButton().disabled).toBe(false);
  });

  it('is stopped by Change, and the next address is looked up afresh', async () => {
    engine = (cmd, args) => (cmd === 'mail_autoconfig' ? hang() : world(cmd, args));
    await continueAs(KIM);
    (byTestId('login-change-address') as HTMLButtonElement).click();
    await settle();
    await wait(400);
    flushSync();
    expect(byTestId('lookup-cancel')).toBeNull();
    expect(sendButton().textContent?.trim()).toBe('Continue');
    expect(sendButton().disabled).toBe(false);
    engine = world;
    type(emailField(), ADA);
    await submit();
    expect(passwordField()).not.toBeNull();
    expect(byTestId('imap-settings')).toBeNull();
  });

  it('holds the address still while it is checked, and drops an answer for another address', async () => {
    let answer: (route: string) => void = () => {};
    engine = (cmd, args) =>
      cmd === 'mail_route' ? new Promise((resolve) => (answer = resolve)) : world(cmd, args);
    vi.stubGlobal('fetch', vi.fn(hang));
    await continueAs(KIM);
    expect(emailField().readOnly).toBe(true);
    // a password manager can still fill it in
    type(emailField(), ADA);
    answer('forwardemail');
    await settle();
    expect(passwordField()).toBeNull();
    expect(emailField().readOnly).toBe(false);
  });

  it('fills in a provider known by the address at once, with nothing looked up', async () => {
    await continueAs('ada@yahoo.com');
    expect(commands()).toEqual([]);
    expect(asked).toEqual([]);
    expect((document.getElementById('imap-host') as HTMLInputElement).value).toBe(
      'imap.mail.yahoo.com',
    );
    expect(byTestId('imap-lookup-note')?.textContent).toMatch(/provider that hosts mail/);
    expect(byTestId('lookup-cancel')).toBeNull();
    expect(document.activeElement).toBe(passwordField());
  });
});

describe('changing the address', () => {
  it('goes back to step one and forgets the password and servers', async () => {
    await continueAs(KIM);
    type(passwordField()!, 'correct horse');
    (byTestId('login-change-address') as HTMLButtonElement).click();
    await settle();
    expect(passwordField()).toBeNull();
    expect(emailField().readOnly).toBe(false);
    expect(document.activeElement?.id).toBe('login-email');

    type(emailField(), ADA);
    await submit();
    expect(byTestId('imap-settings')).toBeNull();
    expect(passwordField()!.value).toBe('');
  });
});

describe('a certificate this computer does not trust', () => {
  const PRINT = Array.from({ length: 32 }, (_, i) => (i + 16).toString(16).toUpperCase()).join(':');

  it('shows its fingerprint and signs in trusting that one certificate when asked', async () => {
    engine = (cmd, args) => {
      if (cmd === 'mail_test') {
        const imap = args.imap as { trustedCert?: string };
        if (imap.trustedCert !== PRINT) {
          const err = new MailEngineError(
            'cert',
            "The server's certificate is not from an authority this computer trusts. Self-signed certificates look like this.",
          );
          err.fingerprint = PRINT;
          throw err;
        }
        return null;
      }
      return world(cmd, args);
    };
    await continueAs(KIM);
    type(passwordField()!, 'correct horse');
    await submit();

    expect(landed).toEqual([]);
    expect(byTestId('cert-problem')?.textContent).toMatch(/Self-signed/);
    expect(byTestId('cert-fingerprint')?.textContent).toContain(PRINT);

    (byTestId('cert-trust') as HTMLButtonElement).click();
    await settle();
    expect(landed).toEqual(['/mailbox']);
    expect((h.accounts[0].imap as { trustedCert?: string }).trustedCert).toBe(PRINT);
  });
});

describe('the fields', () => {
  it('are labelled', async () => {
    await continueAs(ADA);
    for (const [id, name] of [
      ['login-email', 'Email address'],
      ['login-password', 'Password'],
    ]) {
      expect(document.querySelector(`label[for="${id}"]`)?.textContent?.trim()).toBe(name);
      expect(document.getElementById(id)).not.toBeNull();
    }
  });
});

describe('adding another account', () => {
  it('always offers the way back to the mailbox', async () => {
    window.history.replaceState({}, '', '/?add_account=true');
    try {
      await mountForm();
      expect(document.querySelector('[aria-label="Back to Mailbox"]')).not.toBeNull();
    } finally {
      window.history.replaceState({}, '', '/');
    }
  });
});
