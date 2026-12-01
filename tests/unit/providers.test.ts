/**
 * The providers the sign-in form recognises from an address alone, so it can
 * say before the first try that an app password is needed, and where.
 */
import { describe, expect, it } from 'vitest';
import {
  authFailureHint,
  PROVIDERS,
  providerForAddress,
  providerForHost,
  suggestionFromPreset,
} from '../../src/backends/providers';

describe('recognising a provider', () => {
  it('goes by the address domain, without regard to case', () => {
    expect(providerForAddress('Ada@ICloud.com')?.id).toBe('icloud');
    expect(providerForAddress('ada@me.com')?.id).toBe('icloud');
    expect(providerForAddress('bo@gmx.de')?.imapHost).toBe('imap.gmx.net');
    expect(providerForAddress('bo@gmx.com')?.imapHost).toBe('imap.gmx.com');
    expect(providerForAddress('kim@smallshop.example')).toBeNull();
    expect(providerForAddress('not an address')).toBeNull();
  });

  it('knows a custom domain by its incoming server, but not a server on this computer', () => {
    expect(providerForHost('IMAP.fastmail.com')?.id).toBe('fastmail');
    expect(providerForHost('127.0.0.1')).toBeNull();
    expect(providerForHost('')).toBeNull();
  });
});

describe('what the form says', () => {
  it('links only to https pages, and says why a password was refused', () => {
    for (const provider of PROVIDERS) {
      if (provider.password.url) expect(provider.password.url).toMatch(/^https:\/\//);
      expect(authFailureHint(provider).length).toBeGreaterThan(10);
    }
    expect(authFailureHint(providerForAddress('a@yahoo.com')!)).toMatch(/app password/);
    expect(authFailureHint(providerForAddress('a@proton.me')!)).toMatch(/Bridge/);
  });

  it('fills the servers in from a preset, Proton Bridge on this computer', () => {
    expect(suggestionFromPreset(providerForAddress('a@proton.me'))).toMatchObject({
      source: 'provider',
      imap: { host: '127.0.0.1', port: 1143, security: 'starttls' },
      smtp: { host: '127.0.0.1', port: 1025 },
    });
    // Gmail has no preset here: its sign-in page sets it up.
    expect(suggestionFromPreset(providerForAddress('a@gmail.com'))).toBeNull();
  });
});
