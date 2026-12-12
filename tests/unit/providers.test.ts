/**
 * The providers known from an address alone to refuse the normal password,
 * so a refused sign-in can say what to use instead.
 */
import { describe, expect, it } from 'vitest';
import { imapSignInErrorText } from '../../src/backends/imap-errors';
import { authFailureHint, PROVIDERS, providerForAddress } from '../../src/backends/providers';

describe('recognising a provider', () => {
  it('goes by the address domain, without regard to case', () => {
    expect(providerForAddress('Ada@ICloud.com')?.id).toBe('icloud');
    expect(providerForAddress('ada@me.com')?.id).toBe('icloud');
    expect(providerForAddress('bo@gmx.de')?.id).toBe('gmx');
    expect(providerForAddress('kim@smallshop.example')).toBeNull();
    expect(providerForAddress('not an address')).toBeNull();
  });
});

describe('after a refused password', () => {
  it('says what that provider wants instead', () => {
    for (const provider of PROVIDERS) {
      expect(authFailureHint(provider)).not.toMatch(/^mail\./);
      expect(authFailureHint(provider)).toContain(
        provider.password === 'bridge' ? 'Bridge' : provider.label,
      );
    }
    expect(authFailureHint(providerForAddress('a@yahoo.com')!)).toMatch(/app password/);
    expect(authFailureHint(providerForAddress('a@zoho.com')!)).toMatch(/IMAP is turned on/);
    expect(authFailureHint(providerForAddress('a@proton.me')!)).toMatch(/Bridge/);
    expect(authFailureHint(providerForAddress('a@hotmail.com')!)).toMatch(/its own page/);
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
