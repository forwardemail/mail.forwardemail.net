/**
 * A calendar or contacts server signed in to with the provider's token
 * (Google's calendar takes no app password). The token lasts an hour and the
 * engine's handle longer: refused, the token is renewed and the server opened
 * again with the new one. The engine is stood in for; dav-engine, dav-account
 * and oauth are the real code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ accounts: [] as Array<Record<string, unknown>> }));

vi.mock('../../src/utils/storage', () => ({
  Local: { get: () => null, set: vi.fn(), remove: vi.fn() },
  Accounts: {
    getAll: () => h.accounts,
    setField: vi.fn(() => true),
    setOAuth: vi.fn(() => true),
  },
}));

import { MailEngineError, setMailEngineForTests } from '../../src/backends/engine-bridge';
import { closeAllDavAccounts, davCollections } from '../../src/backends/dav-engine';
import { forgetAllAccessTokens } from '../../src/backends/oauth';

const ADA = 'ada@example.com';
type Call = { cmd: string; args: Record<string, unknown> };
let calls: Call[];
let issued: number;
let refuse: Set<string>;

beforeEach(() => {
  h.accounts = [
    {
      email: ADA,
      kind: 'imap',
      imap: { host: 'imap.gmail.com', port: 993, security: 'tls', username: ADA, password: 'app' },
      caldav: {
        url: 'https://apidata.googleusercontent.com/caldav/v2/ada%40example.com/user',
        username: ADA,
        auth: 'bearer',
      },
      davOAuth: { provider: 'google', refreshToken: 'dav-refresh' },
    },
  ];
  calls = [];
  issued = 0;
  refuse = new Set();
  forgetAllAccessTokens();
  setMailEngineForTests(async (cmd, args = {}) => {
    calls.push({ cmd, args });
    if (cmd === 'oauth_refresh') return { accessToken: `token-${(issued += 1)}`, expiresIn: 3600 };
    if (cmd === 'dav_open') {
      const dav = args.dav as { password: string };
      return {
        handle: `handle-${dav.password}`,
        calendars: true,
        contacts: false,
        calendarHome: '/caldav/v2/ada%40example.com/',
        contactsHome: null,
      };
    }
    if (cmd === 'dav_collections') {
      if (refuse.has(String(args.handle))) throw new MailEngineError('auth', 'refused');
      return [{ href: '/caldav/v2/ada%40example.com/events/', name: 'Ada' }];
    }
    return null;
  });
});
afterEach(async () => {
  await closeAllDavAccounts();
  setMailEngineForTests(null);
});

describe('a server signed in to with the provider token', () => {
  it('is opened with a token, never with the mail password', async () => {
    await davCollections(ADA, 'calendar');
    const open = calls.find((c) => c.cmd === 'dav_open')!.args.dav as Record<string, unknown>;
    expect(open).toMatchObject({ auth: 'bearer', password: 'token-1', username: ADA });
    expect(JSON.stringify(calls)).not.toContain('"app"');
  });

  it('is opened again with a new token when the old one is refused', async () => {
    await davCollections(ADA, 'calendar');
    refuse.add('handle-token-1');
    const list = await davCollections(ADA, 'calendar');
    expect(list).toHaveLength(1);
    const opens = calls.filter((c) => c.cmd === 'dav_open');
    expect(opens.map((c) => (c.args.dav as { password: string }).password)).toEqual([
      'token-1',
      'token-2',
    ]);
  });

  it('says so when even the new token is refused', async () => {
    refuse.add('handle-token-1');
    refuse.add('handle-token-2');
    await expect(davCollections(ADA, 'calendar')).rejects.toMatchObject({ kind: 'auth' });
  });
});
