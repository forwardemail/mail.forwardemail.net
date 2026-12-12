/**
 * Every launch used to open a connection to the Forward Email API from a
 * static <link rel="preconnect">, even when no account used it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ anyForwardEmail: true }));

vi.mock('../../src/backends/imap-account', () => ({
  anyForwardEmailAccount: () => h.anyForwardEmail,
}));

import { preconnectApi } from '../../src/utils/api-preconnect';

const links = () =>
  [...document.head.querySelectorAll('link[rel="preconnect"], link[rel="dns-prefetch"]')].map(
    (l) => `${l.getAttribute('rel')} ${l.getAttribute('href')}`,
  );

beforeEach(() => {
  document.head.innerHTML = '';
  h.anyForwardEmail = true;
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

  it('adds each hint once', () => {
    preconnectApi();
    preconnectApi();
    expect(links()).toHaveLength(2);
  });
});
