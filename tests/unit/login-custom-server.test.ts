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

  it('points to the provider sign-in button where there is one', async () => {
    oauthAvailable = ['google'];
    engine = (cmd, args) =>
      cmd === 'mail_autoconfig'
        ? {
            source: 'provider',
            imap: { host: 'imap.gmail.com', port: 993, security: 'tls', username: '' },
            smtp: null,
          }
        : world(cmd, args);
    await continueAs('kim@gmail.com');
    expect(byTestId('oauth-sign-in')?.textContent).toMatch(/Sign in with Google/);
    expect(byTestId('imap-lookup-hint')?.textContent).toMatch(/Sign in with Google/);
    expect(document.activeElement?.getAttribute('data-oauth')).toBe('google');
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

describe('an address that could not be checked', () => {
  beforeEach(() => {
    engine = (cmd, args) => (cmd === 'mail_route' ? 'unknown' : world(cmd, args));
  });

  it('lets the user choose, and a Forward Email choice signs in through the API', async () => {
    await continueAs(KIM);
    expect(byTestId('route-unknown')).not.toBeNull();
    expect(document.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toMatch(
      /Forward Email/,
    );
    type(passwordField()!, 'generated-password');
    await submit();
    expect(api).toHaveLength(1);
    expect(commands()).toEqual(['mail_route']);
  });

  it('opens the server fields when the user chooses another provider', async () => {
    await continueAs(KIM);
    button('Other email provider').click();
    await settle();
    expect(commands()).toEqual(['mail_route', 'mail_autoconfig']);
    expect((document.getElementById('imap-host') as HTMLInputElement).value).toBe(
      'mail.smallshop.example',
    );
  });
});

// A Forward Email domain behind another provider's spam filter has that
// filter as its mail exchanger. Its owner could not reach Forward Email
// sign-in at all, only the other server's form.
describe('a Forward Email address whose mail exchanger is another provider', () => {
  it('can still choose Forward Email, and the password goes only to the API', async () => {
    await continueAs(KIM);
    expect(byTestId('route-other')).not.toBeNull();
    expect(document.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toMatch(
      /Other email provider/,
    );

    button('Forward Email').click();
    await settle();
    expect(byTestId('imap-settings')).toBeNull();
    type(passwordField()!, 'generated-password');
    await submit();
    expect(api).toHaveLength(1);
    expect(commands()).toEqual(['mail_route', 'mail_autoconfig']);
    expect(landed).toEqual(['/mailbox']);
  });
});

describe('when the address cannot be looked up just now', () => {
  beforeEach(() => {
    engine = (cmd, args) => {
      if (cmd === 'mail_route') throw new Error('Too many lookups. Try again in a minute.');
      return world(cmd, args);
    };
  });

  it('asks which account it is instead of stopping at the address', async () => {
    await continueAs(KIM);
    expect(byTestId('route-unknown')).not.toBeNull();
    type(passwordField()!, 'generated-password');
    await submit();
    expect(api).toHaveLength(1);
    expect(commands()).toEqual(['mail_route']);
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
