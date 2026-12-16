/**
 * Handing accounts to the phone for its own look at the inbox while the app
 * is in the background (src/backends/mail-background.ts). The engine is
 * stood in for; what it is sent is what the phone would store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  phone: true,
  accounts: [] as Array<Record<string, unknown>>,
  readable: true,
  rules: {
    mutedAccounts: [] as string[],
    quietHours: { enabled: false, from: '22:00', to: '07:00' },
  },
  lock: false,
  locked: 'none',
  unlocked: 'full',
  local: {} as Record<string, string>,
}));

vi.mock('../../src/utils/platform.js', () => ({
  isTauri: true,
  get isTauriMobile() {
    return h.phone;
  },
}));
vi.mock('../../src/utils/storage', () => ({
  Local: {
    get: (key: string) => h.local[key] ?? null,
    set: (key: string, value: string) => {
      h.local[key] = value;
    },
  },
  Accounts: {
    getAll: () => h.accounts,
    isReadable: () => h.readable,
  },
}));
vi.mock('../../src/utils/notification-rules', () => ({
  loadNotificationRules: () => h.rules,
}));
vi.mock('../../src/utils/notification-manager.js', () => ({
  backgroundPreviewLevel: () => (h.lock ? h.locked : h.unlocked),
}));

import { setMailEngineForTests } from '../../src/backends/engine-bridge';
import {
  backgroundAnnounces,
  backgroundConfig,
  backgroundStatus,
  DEFAULT_BACKGROUND_OPTIONS,
  flushBackgroundAccounts,
  loadBackgroundOptions,
  setBackgroundOptions,
  setBackgroundMode,
  syncBackgroundAccounts,
} from '../../src/backends/mail-background';

const IMAP = {
  host: 'imap.example.org',
  port: 993,
  security: 'tls',
  username: 'alice@example.org',
  password: 'app password',
};

type Call = { cmd: string; args: Record<string, unknown> };
let calls: Call[] = [];
let phoneMode = 'off';

const setVisibility = (state: 'hidden' | 'visible') =>
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  phoneMode = 'off';
  h.phone = true;
  h.readable = true;
  h.lock = false;
  h.local = {};
  h.rules = { mutedAccounts: [], quietHours: { enabled: false, from: '22:00', to: '07:00' } };
  h.accounts = [
    { email: 'alice@example.org', kind: 'imap', imap: IMAP },
    {
      email: 'bob@example.com',
      kind: 'imap',
      imap: {
        host: 'imap.gmail.com',
        port: 993,
        security: 'tls',
        username: 'bob@example.com',
        password: '',
        auth: 'xoauth2',
      },
      oauth: { provider: 'google', refreshToken: 'refresh-1' },
    },
    {
      email: 'dave@example.net',
      kind: 'imap',
      imap: { ...IMAP, username: 'dave@example.net' },
    },
    // A Forward Email account: the server tells the phone about its mail.
    { email: 'carol@forwardemail.example', aliasAuth: 'x' },
  ];
  setMailEngineForTests(async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'mail_background_status') {
      return { mode: phoneMode, modes: ['periodic', 'watch'], notifications: true, lastCheck: 0 };
    }
    if (cmd === 'mail_background_set') phoneMode = String(args.mode);
    return undefined;
  });
});

afterEach(() => {
  setMailEngineForTests(null);
  setVisibility('visible');
  vi.useRealTimers();
});

const sets = () => calls.filter((call) => call.cmd === 'mail_background_set');

describe('the accounts handed to the phone', () => {
  it('are the ones on other providers, each with what signs it in', async () => {
    const config = JSON.parse(await backgroundConfig());
    // Not bob, who signed in through his provider's page and has no
    // password, and not carol, whose mail the server announces.
    expect(config.accounts).toEqual([
      { email: 'alice@example.org', imap: IMAP },
      { email: 'dave@example.net', imap: { ...IMAP, username: 'dave@example.net' } },
    ]);
    expect(config.preview).toBe('full');
    expect(config.quiet).toBeUndefined();
  });

  it('leave out a muted account, so its password is not kept for nothing', async () => {
    h.rules.mutedAccounts = ['alice@example.org'];
    const config = JSON.parse(await backgroundConfig());
    expect(config.accounts.map((a: { email: string }) => a.email)).toEqual(['dave@example.net']);
  });

  it('carry the quiet hours and the level for a locked app when App Lock is on', async () => {
    h.rules.quietHours = { enabled: true, from: '21:30', to: '06:45' };
    h.lock = true;
    const config = JSON.parse(await backgroundConfig());
    expect(config.quiet).toEqual({ from: '21:30', to: '06:45' });
    expect(config.preview).toBe('none');
  });
});

describe('turning it on and off', () => {
  it('hands the accounts over with the mode, and nothing for off', async () => {
    await setBackgroundMode('watch');
    expect(sets()[0].args.mode).toBe('watch');
    expect(JSON.parse(String(sets()[0].args.config)).accounts).toHaveLength(2);

    await setBackgroundMode('off');
    expect(sets()[1].args).toEqual({ mode: 'off', config: '' });
  });

  it('reports what the phone says, and nothing outside the phone apps', async () => {
    phoneMode = 'periodic';
    expect(await backgroundStatus()).toEqual({
      mode: 'periodic',
      modes: ['periodic', 'watch'],
      notifications: true,
      lastCheck: 0,
    });
    h.phone = false;
    expect(await backgroundStatus()).toBeNull();
  });
});

describe('keeping the phone up to date', () => {
  it('hands the accounts over again once they changed, when a mode is on', async () => {
    phoneMode = 'periodic';
    syncBackgroundAccounts();
    syncBackgroundAccounts();
    await vi.advanceTimersByTimeAsync(2000);
    // One hand-over for the burst, in the mode the phone already had.
    expect(sets()).toHaveLength(1);
    expect(sets()[0].args.mode).toBe('periodic');

    // An account signs out: the next hand-over no longer has it.
    h.accounts = h.accounts.filter((a) => a.email !== 'alice@example.org');
    syncBackgroundAccounts();
    await vi.advanceTimersByTimeAsync(2000);
    const emails = JSON.parse(String(sets()[1].args.config)).accounts.map(
      (a: { email: string }) => a.email,
    );
    expect(emails).toEqual(['dave@example.net']);
  });

  it('is done before a sign-out goes on, and turns off with the last account', async () => {
    phoneMode = 'watch';
    h.accounts = h.accounts.filter((a) => a.email !== 'alice@example.org');
    // No timer: signing out may reload the page before one would run.
    await flushBackgroundAccounts();
    expect(sets()).toHaveLength(1);
    expect(JSON.parse(String(sets()[0].args.config)).accounts).toHaveLength(1);

    // The last account on another provider signs out: nothing stays on the
    // phone, and nothing runs.
    h.accounts = h.accounts.filter((a) => a.kind !== 'imap');
    await flushBackgroundAccounts();
    expect(sets()[1].args).toEqual({ mode: 'off', config: '' });
    expect(phoneMode).toBe('off');
  });

  it('does not hand over an empty list when the app locks while it reads the accounts', async () => {
    phoneMode = 'periodic';
    const lockAfter = vi.spyOn(JSON, 'stringify').mockImplementationOnce((value) => {
      h.readable = false;
      lockAfter.mockRestore();
      return JSON.stringify(value);
    });
    await flushBackgroundAccounts();
    expect(sets()).toHaveLength(0);
  });

  it('hands nothing over while the mode is off', async () => {
    syncBackgroundAccounts();
    await vi.advanceTimersByTimeAsync(2000);
    expect(sets()).toHaveLength(0);
  });

  it('leaves what the phone has alone while the app is locked', async () => {
    phoneMode = 'watch';
    // Locked, the account list reads as empty. Handing that over would take
    // the accounts away from the phone.
    h.readable = false;
    h.accounts = [];
    syncBackgroundAccounts();
    await vi.advanceTimersByTimeAsync(2000);
    // The phone is asked what is on, and told nothing.
    expect(sets()).toHaveLength(0);
  });

  it('does nothing outside the phone apps', async () => {
    h.phone = false;
    syncBackgroundAccounts();
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(0);
  });
});

describe('what the user can set', () => {
  it('starts from looks every fifteen minutes that go easier on a low battery', async () => {
    expect(loadBackgroundOptions()).toEqual({
      interval: 15,
      battery: true,
      threshold: 20,
      low: 'slower',
    });
    // And the phone is handed them with the accounts.
    expect(JSON.parse(await backgroundConfig()).options).toEqual(DEFAULT_BACKGROUND_OPTIONS);
  });

  it('is saved on this device and handed to the phone at once when a mode is on', async () => {
    await setBackgroundMode('watch');
    const saved = await setBackgroundOptions({
      interval: 60,
      battery: true,
      threshold: 30,
      low: 'pause',
    });
    expect(loadBackgroundOptions()).toEqual(saved);
    expect(sets()).toHaveLength(2);
    expect(sets()[1].args.mode).toBe('watch');
    expect(JSON.parse(String(sets()[1].args.config)).options).toEqual({
      interval: 60,
      battery: true,
      threshold: 30,
      low: 'pause',
    });
  });

  it('is only saved while the mode is off, for when it is turned on', async () => {
    await setBackgroundOptions({ ...DEFAULT_BACKGROUND_OPTIONS, battery: false });
    expect(sets()).toHaveLength(0);
    await setBackgroundMode('periodic');
    expect(JSON.parse(String(sets()[0].args.config)).options.battery).toBe(false);
  });

  it('falls back to the defaults for anything it does not offer', async () => {
    h.local.mail_background_options = JSON.stringify({
      interval: 1,
      battery: 'yes',
      threshold: 99,
      low: 'never',
    });
    expect(loadBackgroundOptions()).toEqual(DEFAULT_BACKGROUND_OPTIONS);
    h.local.mail_background_options = 'not json';
    expect(loadBackgroundOptions()).toEqual(DEFAULT_BACKGROUND_OPTIONS);
  });

  it('reports what the battery makes of it', async () => {
    setMailEngineForTests(async () => ({
      mode: 'watch',
      modes: ['periodic', 'watch'],
      notifications: true,
      lastCheck: 0,
      batteryLevel: 12,
      charging: false,
      batterySaver: true,
      low: true,
      paused: false,
      minutes: 60,
      connected: false,
    }));
    expect(await backgroundStatus()).toMatchObject({
      batteryLevel: 12,
      charging: false,
      batterySaver: true,
      low: true,
      paused: false,
      minutes: 60,
      connected: false,
    });
  });
});

describe('who draws the notification', () => {
  it('is the phone once a mode is on and the app is off the screen', async () => {
    setVisibility('hidden');
    expect(backgroundAnnounces()).toBe(false);
    await setBackgroundMode('periodic');
    expect(backgroundAnnounces()).toBe(true);
    // On screen, the page announces new mail itself.
    setVisibility('visible');
    expect(backgroundAnnounces()).toBe(false);
    setVisibility('hidden');
    await setBackgroundMode('off');
    expect(backgroundAnnounces()).toBe(false);
  });
});
