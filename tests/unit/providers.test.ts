/**
 * The providers the sign-in form recognises from an address alone, so it can
 * say before the first try that an app password is needed, and where.
 */
import { describe, expect, it } from 'vitest';
import { imapSignInErrorText } from '../../src/backends/imap-errors';
import {
  authFailureHint,
  offersText,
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

describe('what works besides mail', () => {
  it('is said before signing in, with the limits on work accounts', () => {
    expect(offersText(providerForAddress('a@icloud.com')!)).toEqual([
      expect.stringMatching(/Calendar and contacts work here too/),
    ]);
    const outlook = offersText(providerForAddress('a@outlook.com')!);
    expect(outlook[0]).toMatch(/Outlook\.com calendars and contacts are not supported yet/);
    expect(outlook[1]).toMatch(/IT admin may need to approve/);
    expect(offersText(providerForAddress('a@proton.me')!)[0]).toMatch(/Only mail works here/);
    // Not checked for this provider, so nothing is claimed.
    expect(offersText(providerForAddress('a@yahoo.com')!)).toEqual([]);
  });

  it('tells a blocked work account apart from a wrong password', () => {
    expect(imapSignInErrorText({ kind: 'admin', message: 'AADSTS90094' })).toMatch(
      /organisation has to approve this app/,
    );
    expect(
      imapSignInErrorText({
        kind: 'smtp_off',
        message: '535 5.7.139 SmtpClientAuthentication is disabled for the Tenant',
      }),
    ).toMatch(/turned off sending from mail apps/);
  });
});
