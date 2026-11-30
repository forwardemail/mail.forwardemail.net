/**
 * Compose warns, above the message, when the account it sends from has no
 * outgoing server yet. In the main window that is read from the account
 * list. A desktop compose window on Windows cannot read it (WebView2 keeps
 * storage per window), so the main window hands over the list when it opens.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  accounts: [] as Array<Record<string, unknown>> | null,
}));

vi.mock('../../src/utils/storage', () => ({
  Local: { get: () => null },
  Accounts: {
    getAll: () => {
      if (h.accounts === null) throw new Error('not readable in this window');
      return h.accounts;
    },
  },
}));

import {
  listAccountsWithoutOutgoing,
  needsOutgoingServer,
  setAccountsWithoutOutgoing,
} from '../../src/backends/smtp-account';

const imap = { host: 'mail.example.org', port: 993, security: 'tls', username: 'u', password: 'p' };
const smtp = { ...imap, host: 'smtp.example.org', port: 465 };

beforeEach(() => {
  setAccountsWithoutOutgoing([]);
  h.accounts = [
    { email: 'kim@example.org', kind: 'imap', imap },
    { email: 'lee@example.org', kind: 'imap', imap, smtp },
    { email: 'bob@forwardemail.net', aliasAuth: 'bob@forwardemail.net:pw' },
  ];
});

describe('an account that cannot send yet', () => {
  it('is one on a custom server with no outgoing server', () => {
    expect(needsOutgoingServer('kim@example.org')).toBe(true);
    expect(needsOutgoingServer('lee@example.org')).toBe(false);
    expect(needsOutgoingServer('bob@forwardemail.net')).toBe(false);
    expect(listAccountsWithoutOutgoing()).toEqual(['kim@example.org']);
  });

  it('is known in a compose window that cannot read the accounts, from the main window', () => {
    const handedOver = listAccountsWithoutOutgoing();
    h.accounts = null;
    setAccountsWithoutOutgoing(handedOver);
    expect(needsOutgoingServer('KIM@example.org')).toBe(true);
    expect(needsOutgoingServer('lee@example.org')).toBe(false);
  });

  it('stops being one as soon as this window can see a saved outgoing server', () => {
    setAccountsWithoutOutgoing(['kim@example.org']);
    (h.accounts as Array<Record<string, unknown>>)[0].smtp = smtp;
    expect(needsOutgoingServer('kim@example.org')).toBe(false);
  });
});
