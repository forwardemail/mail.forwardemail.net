/**
 * Looking up server settings for an address, and what sign-in does with an
 * outgoing server found that way. The mail engine is stood in for; the
 * mapping and the sign-in helper are the real code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  add: vi.fn(),
  setActive: vi.fn(),
  phone: false,
}));

vi.mock('../../src/utils/storage', () => ({
  Local: { get: () => null, set: vi.fn(), remove: vi.fn() },
  Session: { get: () => null, set: vi.fn(), remove: vi.fn() },
  Accounts: {
    getAll: () => [],
    init: vi.fn(),
    add: (...a: unknown[]) => h.add(...a),
    setActive: (...a: unknown[]) => h.setActive(...a),
  },
}));
vi.mock('../../src/utils/platform.js', () => ({
  isTauriDesktop: false,
  get isTauriMobile() {
    return h.phone;
  },
}));
vi.mock('../../src/utils/demo-mode', () => ({
  isDemoMode: () => false,
  cleanupDemoAccount: vi.fn(),
}));

import { MailEngineError, setMailEngineForTests } from '../../src/backends/engine-bridge';
import {
  findMailRoute,
  findMailSettings,
  suggestionSourceText,
} from '../../src/backends/autoconfig';
import { PROVIDERS } from '../../src/backends/providers';
import { OAUTH_SERVERS } from '../../src/backends/oauth';
import { signInWithImap } from '../../src/utils/alias-sign-in';
import { resetMailBackendsForTests } from '../../src/backends';

const KIM = 'kim@smallshop.example';

type Call = { cmd: string; args: Record<string, unknown> };
let calls: Call[] = [];
let engine: (cmd: string, args: Record<string, unknown>) => unknown;
const only = (cmd: string) => calls.filter((c) => c.cmd === cmd);

beforeEach(() => {
  h.add.mockReset().mockReturnValue(true);
  h.setActive.mockReset();
  calls = [];
  engine = () => null;
  resetMailBackendsForTests();
  setMailEngineForTests(async (cmd, args = {}) => {
    calls.push({ cmd, args });
    return engine(cmd, args);
  });
});
afterEach(() => {
  vi.useRealTimers();
  setMailEngineForTests(null);
});

describe('looking up settings for an address', () => {
  it('gives the engine the address and nothing else', async () => {
    await findMailSettings(`  ${KIM} `);
    expect(only('mail_autoconfig')[0].args).toEqual({ email: KIM });
  });

  it('returns both servers and where they came from', async () => {
    engine = () => ({
      source: 'provider',
      imap: { host: 'IMAP.bigmail.example', port: 993, security: 'tls', username: KIM },
      smtp: { host: 'smtp.bigmail.example', port: 587, security: 'starttls', username: KIM },
    });
    const found = await findMailSettings(KIM);
    expect(found).toEqual({
      source: 'provider',
      imap: { host: 'imap.bigmail.example', port: 993, security: 'tls', username: KIM },
      smtp: { host: 'smtp.bigmail.example', port: 587, security: 'starttls', username: KIM },
      signInWith: null,
    });
    expect(suggestionSourceText(found!, KIM)).toContain('smallshop.example');
  });

  it('is null when nothing is published', async () => {
    expect(await findMailSettings(KIM)).toBeNull();
  });

  it('drops a server it could not sign in to safely', async () => {
    engine = () => ({
      source: 'domain',
      imap: { host: 'mail.smallshop.example', port: 143, security: 'plain', username: KIM },
      smtp: { host: 'mail.smallshop.example', port: 0, security: 'tls', username: KIM },
    });
    expect(await findMailSettings(KIM)).toBeNull();
  });

  it('says when the server belongs to a provider with its own sign-in page', async () => {
    engine = () => ({
      source: 'provider',
      imap: { host: 'imap.gmail.com', port: 993, security: 'tls', username: KIM },
      smtp: { host: 'smtp.gmail.com', port: 465, security: 'tls', username: KIM },
    });
    expect((await findMailSettings(KIM))?.signInWith).toBe('google');
  });

  it('warns the user to check server names that came from DNS', async () => {
    engine = () => ({
      source: 'dns',
      imap: { host: 'mail.smallshop.example', port: 993, security: 'tls', username: KIM },
      smtp: null,
    });
    const found = await findMailSettings(KIM);
    expect(suggestionSourceText(found!, KIM)).toMatch(/check them/i);
  });

  // Proton Mail has no IMAP server online, only Proton Mail Bridge on the
  // computer. A lookup for it found nothing, and the user was left to guess.
  it('gives a Proton address the Bridge on this computer, without a lookup', async () => {
    const found = await findMailSettings('kim@proton.me');
    expect(found).toEqual({
      source: 'provider',
      imap: { host: '127.0.0.1', port: 1143, security: 'starttls', username: 'kim@proton.me' },
      smtp: { host: '127.0.0.1', port: 1025, security: 'starttls', username: 'kim@proton.me' },
      signInWith: null,
    });
    expect(only('mail_autoconfig')).toHaveLength(0);
  });

  it('does not send a phone to a Bridge it cannot have', async () => {
    h.phone = true;
    try {
      expect(await findMailSettings('kim@proton.me')).toBeNull();
      expect(only('mail_autoconfig')).toHaveLength(1);
    } finally {
      h.phone = false;
    }
  });

  it('passes on a refusal from the engine', async () => {
    engine = () => {
      throw new MailEngineError('rate', 'Too many lookups. Wait a minute and try again.');
    };
    await expect(findMailSettings(KIM)).rejects.toMatchObject({ kind: 'rate' });
  });
});

describe('a provider known by the address domain', () => {
  it('is filled in at once from the provider list, with nothing looked up', async () => {
    const cases: Array<[string, string, number, string, number, string | null]> = [
      ['ada@gmail.com', 'imap.gmail.com', 993, 'smtp.gmail.com', 465, 'google'],
      ['ada@googlemail.com', 'imap.gmail.com', 993, 'smtp.gmail.com', 465, 'google'],
      ['ada@hotmail.co.uk', 'outlook.office365.com', 993, 'smtp.office365.com', 587, 'microsoft'],
      ['ada@live.com', 'outlook.office365.com', 993, 'smtp.office365.com', 587, 'microsoft'],
      ['ada@icloud.com', 'imap.mail.me.com', 993, 'smtp.mail.me.com', 587, null],
      ['ada@yahoo.co.uk', 'imap.mail.yahoo.com', 993, 'smtp.mail.yahoo.com', 465, null],
      ['ada@fastmail.com', 'imap.fastmail.com', 993, 'smtp.fastmail.com', 465, null],
      ['ada@gmx.de', 'imap.gmx.net', 993, 'mail.gmx.net', 587, null],
      ['ada@gmx.com', 'imap.gmx.com', 993, 'mail.gmx.com', 587, null],
      ['ada@zoho.com', 'imap.zoho.com', 993, 'smtp.zoho.com', 465, null],
    ];
    for (const [address, imap, imapPort, smtp, smtpPort, signInWith] of cases) {
      const found = await findMailSettings(address);
      expect(found, address).toMatchObject({
        source: 'provider',
        imap: { host: imap, port: imapPort, security: 'tls', username: address },
        smtp: { host: smtp, port: smtpPort, username: address },
        signInWith,
      });
      expect(suggestionSourceText(found!, address)).toMatch(/provider that hosts mail/);
    }
    expect(calls).toEqual([]);
  });

  it('uses the same servers as the sign-in through the provider page', () => {
    for (const id of ['google', 'microsoft'] as const) {
      const { imap, smtp } = PROVIDERS.find((p) => p.id === id)!.servers!;
      expect(OAUTH_SERVERS[id]).toMatchObject({ imap, smtp });
    }
  });

  it('is still looked up where no servers are listed for it', async () => {
    await findMailSettings('ada@aol.com');
    expect(only('mail_autoconfig')).toHaveLength(1);
  });
});

describe('an address looked up a moment ago', () => {
  const published = () => ({
    source: 'domain',
    imap: { host: 'mail.smallshop.example', port: 993, security: 'tls', username: KIM },
    smtp: null,
  });

  it('gets the same answer again without asking the engine', async () => {
    engine = published;
    await findMailSettings(KIM);
    expect((await findMailSettings(` ${KIM}`))?.imap?.host).toBe('mail.smallshop.example');
    expect(only('mail_autoconfig')).toHaveLength(1);
  });

  it('is asked again once the answer is a few minutes old, or when nothing was found', async () => {
    vi.useFakeTimers();
    await findMailSettings(KIM);
    engine = published;
    expect(await findMailSettings(KIM)).not.toBeNull();
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await findMailSettings(KIM);
    expect(only('mail_autoconfig')).toHaveLength(3);
  });

  it('stops waiting when cancelled', async () => {
    engine = () => new Promise(() => {});
    const abort = new AbortController();
    const asking = findMailSettings(KIM, { signal: abort.signal });
    abort.abort();
    await expect(asking).rejects.toMatchObject({ name: 'AbortError' });
  });
});

// Where the mail is handled is asked of the engine (the domain's mail
// exchanger) and of Forward Email's API (the domain alone) at the same time.
describe('finding where an address is handled', () => {
  const ENGINE_MS = 80;
  const API_MS = 300;
  let apiAnswer: string;
  let engineAnswer: string | 'hang';
  let apiAsked: AbortSignal[];

  beforeEach(() => {
    vi.useFakeTimers();
    apiAnswer = 'other';
    engineAnswer = 'other';
    apiAsked = [];
    engine = (cmd) => {
      if (cmd === 'mail_enabled') return true;
      if (cmd !== 'mail_route') return null;
      if (engineAnswer === 'hang') return new Promise(() => {});
      return new Promise((resolve) => setTimeout(() => resolve(engineAnswer), ENGINE_MS));
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: { signal?: AbortSignal }) =>
          new Promise((resolve, reject) => {
            apiAsked.push(init.signal!);
            init.signal!.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
            setTimeout(
              () => resolve(new Response(JSON.stringify({ route: apiAnswer }), { status: 200 })),
              API_MS,
            );
          }),
      ),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const timed = async (address: string) => {
    const started = Date.now();
    let took = -1;
    const route = findMailRoute(address).then((answer) => {
      took = Date.now() - started;
      return answer;
    });
    await vi.advanceTimersByTimeAsync(20_000);
    return { route: await route, took };
  };

  it('is decided by the engine saying Forward Email, without waiting for the API', async () => {
    engineAnswer = 'forwardemail';
    const { route, took } = await timed('kim@forwarded.example');
    expect(route).toBe('forwardemail');
    expect(took).toBeLessThanOrEqual(ENGINE_MS);
    // the API's request was let go
    expect(apiAsked).toHaveLength(1);
    expect(apiAsked[0].aborted).toBe(true);
  });

  it('is decided by the API saying Forward Email, without waiting for a stuck engine', async () => {
    engineAnswer = 'hang';
    apiAnswer = 'forwardemail';
    const { route, took } = await timed('kim@behindfilter.example');
    expect(route).toBe('forwardemail');
    expect(took).toBeLessThanOrEqual(API_MS);
  });

  it('waits for both otherwise, as long as the slower one and no longer', async () => {
    const { route, took } = await timed('kim@elsewhere.example');
    expect(route).toBe('other');
    // one after another this was ENGINE_MS + API_MS
    expect(took).toBeLessThanOrEqual(Math.max(ENGINE_MS, API_MS));
  });

  it("keeps the rule: the engine's answer, or the API's where the engine had none", async () => {
    engineAnswer = 'unknown';
    expect((await timed('kim@one.example')).route).toBe('other');
    apiAnswer = 'unknown';
    engineAnswer = 'other';
    expect((await timed('kim@two.example')).route).toBe('other');
    engineAnswer = 'unknown';
    expect((await timed('kim@three.example')).route).toBe('unknown');
  });

  it('asks nobody for a provider known by its domain, or a domain asked about a moment ago', async () => {
    expect((await timed('ada@gmail.com')).took).toBe(0);
    await timed('kim@elsewhere.example');
    const again = await timed('bo@elsewhere.example');
    expect(again).toEqual({ route: 'other', took: 0 });
    expect(only('mail_route')).toHaveLength(1);
    expect(apiAsked).toHaveLength(1);
  });

  it('stops both when cancelled', async () => {
    const abort = new AbortController();
    const asking = findMailRoute('kim@elsewhere.example', { signal: abort.signal });
    await vi.advanceTimersByTimeAsync(10);
    abort.abort();
    await expect(asking).rejects.toMatchObject({ name: 'AbortError' });
    expect(apiAsked[0].aborted).toBe(true);
  });

  it('sends the domain nowhere when cancelled before it starts', async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(
      findMailRoute('kim@elsewhere.example', { signal: abort.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(findMailSettings(KIM, { signal: abort.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(apiAsked).toHaveLength(0);
    expect(only('mail_route')).toHaveLength(0);
    expect(only('mail_autoconfig')).toHaveLength(0);
  });
});

describe('signing in to a custom server', () => {
  const imap = {
    host: 'imap.bigmail.example',
    port: 993,
    security: 'tls' as const,
    username: KIM,
    password: 'correct horse',
  };

  it('waits for the incoming server only, and saves just that', async () => {
    await signInWithImap(KIM, imap, { staySignedIn: true });
    expect(calls.map((c) => c.cmd)).toEqual(['mail_test']);
    expect(h.add).toHaveBeenCalledWith(KIM, { kind: 'imap', imap }, true);
    expect(h.setActive).toHaveBeenCalledWith(KIM);
  });

  it('saves nothing when the incoming server refuses the sign-in', async () => {
    engine = (cmd) => {
      if (cmd === 'mail_test') throw new MailEngineError('auth', 'Invalid credentials');
      return null;
    };
    await expect(signInWithImap(KIM, imap, { staySignedIn: true })).rejects.toMatchObject({
      kind: 'auth',
    });
    expect(h.add).not.toHaveBeenCalled();
  });
});
