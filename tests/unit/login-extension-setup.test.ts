/**
 * Signing in to another provider from webmail in a browser, with the sign-in
 * form mounted for real. A browser needs the Forward Email extension and the
 * app it gets its engine from; until both are there the form says which is
 * missing, links to it, and never sends another provider's password to
 * Forward Email.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';

const h = vi.hoisted(() => ({ local: new Map<string, string>() }));

vi.mock('../../src/utils/storage', () => {
  const store = {
    get: (key: string) => h.local.get(key) ?? null,
    set: (key: string, value: string) => h.local.set(key, value),
    remove: (key: string) => h.local.delete(key),
  };
  return {
    Local: store,
    Session: store,
    Accounts: { getAll: () => [], init: () => {}, add: () => true, setActive: () => {} },
  };
});
vi.mock('../../src/utils/demo-mode', () => ({
  isDemoMode: () => false,
  cleanupDemoAccount: vi.fn(),
  activateDemoMode: vi.fn(),
}));

import Login from '../../src/svelte/Login.svelte';
import { FROM_EXTENSION, MARKER, TO_EXTENSION, type Request } from '../../extension/protocol';
import { resetExtensionBridgeForTests } from '../../src/backends/engine-extension';
import { APP_DOWNLOAD_URL, ENGINE_DOWNLOAD_URL } from '../../src/backends/engine-bridge';
import { resetMailBackendsForTests } from '../../src/backends';
import { Remote } from '../../src/utils/remote';

const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const PHONE =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';

let api: unknown[];
let form: ReturnType<typeof mount> | null = null;
let stop: (() => void) | null = null;
let went: string[];
// What Forward Email's API says when asked whether a domain is its own
// (GET /v1/mail-route), and the domains it was asked about.
let ours: string[];
let asked: string[];

const settle = async () => {
  // (a turn of the timers too: asking the API about a domain takes one)
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 12; i += 1) await tick();
  flushSync();
};
const card = () => document.querySelector('[data-testid="mail-engine-missing"]') as HTMLElement;
const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
const link = (id: string) =>
  document.querySelector(`[data-testid="${id}"]`) as HTMLAnchorElement | null;
const type = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
const emailField = () => document.getElementById('login-email') as HTMLInputElement;
const passwordField = () => document.getElementById('login-password') as HTMLInputElement;
const signIn = async (address: string, password = 'a made-up password') => {
  type(emailField(), address);
  type(passwordField(), password);
  (document.querySelector('form') as HTMLFormElement).requestSubmit();
  await settle();
};
const mountForm = async () => {
  form = mount(Login, { target: document.body, props: { onSuccess: () => {} } });
  await settle();
};
const browser = (userAgent: string) =>
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(userAgent);

/** Stands in for the extension, answering `mail_enabled` with `answer()`. */
function extension(answer: () => Record<string, unknown>) {
  document.documentElement.dataset[MARKER] = '1.2.7';
  const original = window.postMessage.bind(window);
  window.postMessage = ((data: { channel?: string; message?: Request }) => {
    if (data?.channel !== TO_EXTENSION || !data.message) return;
    const { id } = data.message;
    queueMicrotask(() =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { channel: FROM_EXTENSION, message: { id, ...answer() } },
          source: window,
          origin: window.location.origin,
        }),
      ),
    );
  }) as typeof window.postMessage;
  stop = () => {
    window.postMessage = original;
  };
}
const noApp = () => ({
  ok: false,
  error: { kind: 'nohost', message: 'Specified native messaging host not found.' },
});

beforeEach(() => {
  h.local.clear();
  api = [];
  went = [];
  resetExtensionBridgeForTests();
  resetMailBackendsForTests();
  ours = ['ourshop.example'];
  asked = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname !== '/v1/mail-route') throw new Error(`unexpected request to ${url}`);
      const domain = url.searchParams.get('domain') || '';
      asked.push(domain);
      return new Response(
        JSON.stringify({ route: ours.includes(domain) ? 'forwardemail' : 'other' }),
        { status: 200 },
      );
    }),
  );
  vi.spyOn(Remote, 'request').mockImplementation(async (...args) => {
    api.push(args);
    throw Object.assign(new Error('Invalid credentials.'), { status: 401 });
  });
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: Object.assign(new URL('https://mail.forwardemail.net/'), {
      assign: (url: string) => went.push(url),
    }),
  });
});
afterEach(() => {
  if (form) unmount(form);
  form = null;
  stop?.();
  stop = null;
  delete document.documentElement.dataset[MARKER];
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a desktop browser without the extension', () => {
  beforeEach(() => browser(CHROME));

  it('says what to install and links to both downloads', async () => {
    await mountForm();
    expect(card().dataset.setup).toBe('extension');
    expect(text(card())).toContain('Add the Forward Email browser extension.');
    expect(link('get-extension')?.href).toBe(ENGINE_DOWNLOAD_URL);
    expect(link('get-app')?.href).toBe(APP_DOWNLOAD_URL);
    expect(link('get-extension')?.target).toBe('_blank');
  });

  it('keeps a Gmail password to itself and points at the setup instead', async () => {
    await mountForm();
    await signIn('someone@gmail.com');
    expect(api).toEqual([]);
    expect(passwordField().value).toBe('');
    expect(card().getAttribute('role')).toBe('alert');
    expect(text(card())).toContain('Gmail addresses need one more step');
    expect(text(card())).toContain('Nothing was sent');
    expect(document.activeElement).toBe(card());

    // the note goes once the address is another one
    type(emailField(), 'ada@ourshop.example');
    await settle();
    expect(card().getAttribute('role')).toBeNull();
    expect(text(card())).not.toContain('Gmail addresses');
  });

  it('keeps the password of any address that is not on Forward Email, whatever its domain', async () => {
    await mountForm();
    await signIn('kim@smallshop.example');
    expect(asked).toEqual(['smallshop.example']);
    expect(api).toEqual([]);
    expect(passwordField().value).toBe('');
    expect(card().getAttribute('role')).toBe('alert');
    expect(text(card())).toContain('smallshop.example addresses need one more step');
    expect(text(card())).toContain('Nothing was sent');
  });

  it('signs an address on Forward Email in to Forward Email', async () => {
    await mountForm();
    await signIn('ada@ourshop.example');
    expect(asked).toEqual(['ourshop.example']);
    expect(api).toHaveLength(1);
    // refused: the form also says where another provider's address goes
    expect(text(document.body)).toContain('Is this address with another email provider?');
  });

  it('loads the page again on Check again, keeping the address', async () => {
    await mountForm();
    type(emailField(), 'someone@gmail.com');
    link('check-setup')?.click();
    await settle();
    expect(went).toEqual(['https://mail.forwardemail.net/?email=someone%40gmail.com']);
  });
});

describe('the extension without the app', () => {
  beforeEach(() => browser(CHROME));

  it('says the app is the missing half, and only reloads once it answers', async () => {
    let installed = false;
    extension(() => (installed ? { ok: true, result: true } : noApp()));
    await mountForm();
    expect(card().dataset.setup).toBe('app');
    expect(text(card())).toContain('The browser extension is installed.');
    expect(text(card())).toContain('Install the Forward Email app and open it once.');
    expect(link('get-extension')).toBeNull();
    expect(link('get-app')?.href).toBe(APP_DOWNLOAD_URL);

    link('check-setup')?.click();
    await settle();
    expect(went).toEqual([]);
    expect(card().dataset.setup).toBe('app');

    installed = true;
    link('check-setup')?.click();
    await settle();
    expect(went).toHaveLength(1);
  });

  it('asks for an update when the app is from before it had the engine', async () => {
    extension(() => ({ ok: true, result: false }));
    await mountForm();
    expect(card().dataset.setup).toBe('update');
    expect(text(card())).toContain('Update the Forward Email app');
  });

  it('says so when the extension and the app cannot talk', async () => {
    extension(() => ({ ok: false, error: { kind: 'io', message: 'broken pipe' } }));
    await mountForm();
    expect(card().dataset.setup).toBe('error');
    expect(text(card())).toContain('could not reach the Forward Email app');
    await signIn('someone@outlook.com');
    expect(api).toEqual([]);
    expect(text(card())).toContain('Outlook.com addresses need one more step');
  });
});

describe('a browser that has no such extension', () => {
  it.each([
    ['Safari', SAFARI],
    ['a phone', PHONE],
  ])('says nothing in %s until an address needs it, then points at the app', async (_n, ua) => {
    browser(ua);
    await mountForm();
    expect(card()).toBeNull();

    await signIn('someone@icloud.com');
    expect(api).toEqual([]);
    expect(card().dataset.setup).toBe('unsupported');
    expect(text(card())).toContain('This browser cannot sign in to other email providers.');
    expect(link('get-app')?.href).toBe(APP_DOWNLOAD_URL);
    expect(link('get-extension')).toBeNull();
    expect(link('check-setup')).toBeNull();
  });
});
