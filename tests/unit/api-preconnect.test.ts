/**
 * Every launch used to open a connection to the Forward Email API from a
 * static <link rel="preconnect">, even when no account used it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ anyForwardEmail: true }));

vi.mock('../../src/backends/imap-account', async (importOriginal) => ({
  // (the real check of whether the saved list can be read)
  ...(await importOriginal<typeof import('../../src/backends/imap-account')>()),
  anyForwardEmailAccount: () => h.anyForwardEmail,
}));

import { preconnectApi } from '../../src/utils/api-preconnect';

// Where storage.js keeps the signed-in accounts.
const ACCOUNTS_KEY = 'webmail_accounts';

const links = () =>
  [...document.head.querySelectorAll('link[rel="preconnect"], link[rel="dns-prefetch"]')].map(
    (l) => `${l.getAttribute('rel')} ${l.getAttribute('href')}`,
  );

beforeEach(() => {
  document.head.innerHTML = '';
  h.anyForwardEmail = true;
  localStorage.clear();
});

describe('preconnectApi', () => {
  it('does not touch the API when every account is on a custom mail server', () => {
    h.anyForwardEmail = false;
    expect(preconnectApi()).toBe(false);
    expect(links()).toEqual([]);
  });

  it('warms up the API origin for the sign-in page or a Forward Email account', () => {
    expect(preconnectApi()).toBe(true);
    expect(links()).toEqual([
      'preconnect https://api.forwardemail.net',
      'dns-prefetch https://api.forwardemail.net',
    ]);
  });

  // With App Lock on, the saved account list is sealed until the PIN is
  // entered, and reads as empty: nobody signed in, so the sign-in page's
  // connection was opened even when every account was on another server.
  it('waits while the account list is sealed, and connects once it can be read', () => {
    localStorage.setItem(ACCOUNTS_KEY, '\x00ENC\x01c2VhbGVkIGFjY291bnRz');
    expect(preconnectApi()).toBe(false);
    expect(links()).toEqual([]);

    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify([{ email: 'ada@forwardemail.example' }]));
    expect(preconnectApi()).toBe(true);
    expect(links()).toHaveLength(2);
  });

  it('adds each hint once', () => {
    preconnectApi();
    preconnectApi();
    expect(links()).toHaveLength(2);
  });
});
