/**
 * On the desktop app, an email frame with the app's own origin could reach
 * the mail engine. Where an account has given the engine a password, email
 * frames are opaque whatever the once-per-session probe said, because a probe
 * that ran out of time on a busy start used to give them that origin.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  desktop: true,
  phone: false,
  accounts: [] as Array<Record<string, unknown>>,
  locked: false,
}));

vi.mock('../../src/utils/platform.js', () => ({
  get isTauri() {
    return h.desktop || h.phone;
  },
  get isTauriDesktop() {
    return h.desktop;
  },
  nativePlatform: 'macos',
}));
vi.mock('../../src/utils/storage', () => ({
  Accounts: {
    getAll: () => {
      if (h.locked) throw new Error('locked');
      return h.accounts;
    },
  },
  Local: { get: () => null },
}));

import { emailFrameMustBeOpaque } from '../../src/utils/frame-isolation-probe';

const SERVER = {
  host: 'mail.smallshop.example',
  port: 993,
  security: 'tls',
  username: 'kim@smallshop.example',
  password: 'correct horse',
};

beforeEach(() => {
  h.desktop = true;
  h.phone = false;
  h.accounts = [];
  h.locked = false;
});

describe('emailFrameMustBeOpaque', () => {
  it('is false with only Forward Email accounts, which give the engine nothing', () => {
    h.accounts = [{ email: 'ada@forwardemail.example', alias_auth: 'ada:pw' }];
    expect(emailFrameMustBeOpaque()).toBe(false);
  });

  it('is true with an account on a custom mail server', () => {
    h.accounts = [
      { email: 'ada@forwardemail.example', alias_auth: 'ada:pw' },
      { email: 'kim@smallshop.example', kind: 'imap', imap: SERVER },
    ];
    expect(emailFrameMustBeOpaque()).toBe(true);
  });

  it('is true for a Forward Email account that sends through its own outgoing server', () => {
    h.accounts = [
      {
        email: 'ada@forwardemail.example',
        alias_auth: 'ada:pw',
        smtp: { ...SERVER, host: 'smtp.smallshop.example', port: 465 },
      },
    ];
    expect(emailFrameMustBeOpaque()).toBe(true);
  });

  it('is false in a browser, where an email frame never has the page origin', () => {
    h.desktop = false;
    h.accounts = [{ email: 'kim@smallshop.example', kind: 'imap', imap: SERVER }];
    expect(emailFrameMustBeOpaque()).toBe(false);
  });

  it('is true in the phone apps too, which have the mail engine', () => {
    h.desktop = false;
    h.phone = true;
    expect(emailFrameMustBeOpaque()).toBe(false);
    h.accounts = [{ email: 'kim@smallshop.example', kind: 'imap', imap: SERVER }];
    expect(emailFrameMustBeOpaque()).toBe(true);
  });

  it('is false while the accounts cannot be read, when no email is shown', () => {
    h.locked = true;
    expect(emailFrameMustBeOpaque()).toBe(false);
  });
});
