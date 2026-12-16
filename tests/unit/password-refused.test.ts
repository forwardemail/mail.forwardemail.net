/**
 * When a custom server stops accepting the saved password.
 *
 * Every failed sign-in counts against the account on the server, and many
 * parts of the app ask the engine on their own. Once the server refuses the
 * password, nothing signs in with that same password again until the user
 * gives a new one (or asks to try again), and the mailbox says so. The new
 * password is saved without signing out, so the mail on the device stays.
 *
 * The engine answers from a script; the account records are a plain array.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { get } from 'svelte/store';

const h = vi.hoisted(() => ({
  accounts: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../src/utils/storage', () => {
  const setField = (email: string, field: string, value: unknown) => {
    const record = h.accounts.find((a) => a.email === email);
    if (!record) return false;
    if (value) record[field] = structuredClone(value);
    else delete record[field];
    return true;
  };
  return {
    Local: { get: () => null, set: () => {}, remove: () => {} },
    Accounts: {
      getAll: () => h.accounts,
      setField,
      setSmtp: (email: string, smtp: unknown) => setField(email, 'smtp', smtp),
    },
  };
});
vi.mock('../../src/utils/platform.js', () => ({
  isTauriDesktop: true,
  isTauriMobile: false,
}));

import {
  MailEngineError,
  clearPasswordRefusal,
  mailCommand,
  passwordRefused,
  setMailEngineForTests,
} from '../../src/backends/imap-engine';
import { updateImapPassword } from '../../src/backends/password-update';
import PasswordRefusedCard from '../../src/svelte/components/PasswordRefusedCard.svelte';

const ADA = 'ada@own.example';
const imap = {
  host: 'mail.own.example',
  port: 993,
  security: 'tls',
  username: ADA,
  password: 'old password',
};

type Call = { cmd: string; args: Record<string, unknown> };
let calls: Call[];
/** The password the server takes right now. */
let serverPassword: string;
const only = (cmd: string) => calls.filter((c) => c.cmd === cmd);

const passwordOf = (args: Record<string, unknown>) =>
  (args.imap as { password?: string } | undefined)?.password;

beforeEach(() => {
  h.accounts = [{ email: ADA, kind: 'imap', imap: { ...imap } }];
  calls = [];
  serverPassword = 'new password';
  setMailEngineForTests(async (cmd, args = {}) => {
    calls.push({ cmd, args });
    if (cmd === 'mail_open' || cmd === 'mail_test') {
      if (passwordOf(args) !== serverPassword) {
        throw new MailEngineError('auth', 'AUTHENTICATIONFAILED Invalid credentials');
      }
      return cmd === 'mail_open' ? 'mail-1' : null;
    }
    return [];
  });
});
afterEach(() => setMailEngineForTests(null));

describe('a refused password', () => {
  it('is tried once, and then nothing signs in with it again', async () => {
    for (let i = 0; i < 5; i += 1) {
      await expect(mailCommand(ADA, 'imap_folders')).rejects.toMatchObject({ kind: 'auth' });
    }
    expect(only('mail_open')).toHaveLength(1);
    expect(get(passwordRefused)[ADA]).toEqual({
      host: 'mail.own.example',
      message: expect.stringContaining('Invalid credentials'),
    });
  });

  it('is remembered when it stops working after the account was opened', async () => {
    clearPasswordRefusal(ADA);
    let changedElsewhere = false;
    setMailEngineForTests(async (cmd, args = {}) => {
      calls.push({ cmd, args });
      if (cmd === 'mail_open') return 'mail-1';
      // Changed on the provider's website: the engine's next sign-in, after
      // the connection dropped, is refused.
      if (changedElsewhere) {
        throw new MailEngineError('auth', 'AUTHENTICATIONFAILED Invalid credentials');
      }
      return [];
    });
    await expect(mailCommand(ADA, 'imap_folders')).resolves.toEqual([]);
    changedElsewhere = true;
    for (let i = 0; i < 5; i += 1) {
      await expect(mailCommand(ADA, 'imap_folders')).rejects.toMatchObject({ kind: 'auth' });
    }
    expect(only('imap_folders')).toHaveLength(2);
    expect(only('mail_open')).toHaveLength(1);
    expect(get(passwordRefused)[ADA]?.host).toBe('mail.own.example');
  });

  it('gets one more try when the user asks for it', async () => {
    await mailCommand(ADA, 'imap_folders').catch(() => {});
    clearPasswordRefusal(ADA);
    await mailCommand(ADA, 'imap_folders').catch(() => {});
    expect(only('mail_open')).toHaveLength(2);
  });

  it('is not held against a server that is only busy', async () => {
    setMailEngineForTests(async (cmd, args = {}) => {
      calls.push({ cmd, args });
      if (cmd === 'mail_open') throw new MailEngineError('busy', 'Too many connections');
      return [];
    });
    await mailCommand(ADA, 'imap_folders').catch(() => {});
    await mailCommand(ADA, 'imap_folders').catch(() => {});
    expect(only('mail_open')).toHaveLength(2);
    expect(get(passwordRefused)[ADA]).toBeUndefined();
  });
});

describe('a new password', () => {
  it('is checked with the server, saved, and lets the account sign in again', async () => {
    await mailCommand(ADA, 'imap_folders').catch(() => {});
    await updateImapPassword(ADA, 'new password');

    expect(only('mail_test').map((c) => passwordOf(c.args))).toEqual(['new password']);
    expect((h.accounts[0].imap as { password: string }).password).toBe('new password');
    expect(get(passwordRefused)[ADA]).toBeUndefined();
    await expect(mailCommand(ADA, 'imap_folders')).resolves.toEqual([]);
    expect(only('mail_open').map((c) => passwordOf(c.args))).toEqual([
      'old password',
      'new password',
    ]);
  });

  it('saves nothing when the server refuses it too', async () => {
    await expect(updateImapPassword(ADA, 'still wrong')).rejects.toMatchObject({ kind: 'auth' });
    expect((h.accounts[0].imap as { password: string }).password).toBe('old password');
  });

  it('goes to the outgoing server too when it shared the old one', async () => {
    h.accounts[0].smtp = { ...imap, host: 'smtp.own.example', port: 465 };
    await updateImapPassword(ADA, 'new password');
    expect((h.accounts[0].smtp as { password: string }).password).toBe('new password');
  });

  it('leaves an outgoing server with a password of its own alone', async () => {
    h.accounts[0].smtp = { ...imap, host: 'smtp.own.example', password: 'smtp only' };
    await updateImapPassword(ADA, 'new password');
    expect((h.accounts[0].smtp as { password: string }).password).toBe('smtp only');
  });
});

describe('the card in the mailbox', () => {
  let card: ReturnType<typeof mount> | null = null;
  let signedIn = 0;
  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await tick();
    flushSync();
  };
  const show = async () => {
    card = mount(PasswordRefusedCard, {
      target: document.body,
      props: { account: ADA, onSignedIn: () => (signedIn += 1) },
    });
    await settle();
  };
  const el = (id: string) => document.querySelector(`[data-testid="${id}"]`);

  beforeEach(() => {
    signedIn = 0;
  });
  afterEach(() => {
    if (card) unmount(card);
    card = null;
    document.body.innerHTML = '';
  });

  it('stays hidden while the password works', async () => {
    await show();
    expect(el('password-refused')).toBeNull();
  });

  it('asks for the new password and saves it without signing out', async () => {
    await mailCommand(ADA, 'imap_folders').catch(() => {});
    await show();
    expect(el('password-refused')?.textContent).toContain('mail.own.example');

    (el('password-refused-enter') as HTMLButtonElement).click();
    await settle();
    const input = document.getElementById('password-refused-input') as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    input.value = 'new password';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    (input.form as HTMLFormElement).requestSubmit();
    await settle();

    expect((h.accounts[0].imap as { password: string }).password).toBe('new password');
    expect(signedIn).toBe(1);
    expect(el('password-refused')).toBeNull();
  });

  it('says so, and keeps the form open, when the new one is refused too', async () => {
    await mailCommand(ADA, 'imap_folders').catch(() => {});
    await show();
    (el('password-refused-enter') as HTMLButtonElement).click();
    await settle();
    const input = document.getElementById('password-refused-input') as HTMLInputElement;
    input.value = 'still wrong';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    (input.form as HTMLFormElement).requestSubmit();
    await settle();

    expect(document.getElementById('password-refused-error')?.textContent).toContain(
      'did not accept',
    );
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(signedIn).toBe(0);
  });
});
