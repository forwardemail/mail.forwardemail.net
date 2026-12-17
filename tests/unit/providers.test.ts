/**
 * The providers known from an address alone to refuse the normal password,
 * so a refused sign-in can say what to use instead.
 */
import { describe, expect, it } from 'vitest';
import { imapSignInErrorText } from '../../src/backends/imap-errors';
import {
  authFailureHint,
  PROVIDERS,
  providerForAddress,
  serverLabel,
} from '../../src/backends/providers';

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

describe('naming the service an account is on', () => {
  it('names a known provider by its server, whatever the address domain', () => {
    expect(serverLabel('ada@smallshop.example', 'imap.gmail.com')).toBe('Gmail');
    expect(serverLabel('ada@smallshop.example', 'Outlook.Office365.com')).toBe('Outlook.com');
    expect(serverLabel('ada@smallshop.example', 'imap.mail.me.com')).toBe('iCloud Mail');
    expect(serverLabel('ada@smallshop.example', 'imap.zoho.eu')).toBe('Zoho Mail');
  });

  it('names a known provider by the address when its server is not one of its own', () => {
    // Proton's mail comes through a bridge on this computer.
    expect(serverLabel('ada@proton.me', '127.0.0.1')).toBe('Proton Mail');
  });

  it("shows any other server's name without the imap in front", () => {
    expect(serverLabel('ada@smallshop.example', 'imap.smallshop.example')).toBe(
      'smallshop.example',
    );
    expect(serverLabel('ada@smallshop.example', 'mail2.host.example.')).toBe('host.example');
    expect(serverLabel('ada@smallshop.example', 'smallshop.example')).toBe('smallshop.example');
    // not a look-alike of a known provider
    expect(serverLabel('ada@smallshop.example', 'imap.notgmail.com')).toBe('notgmail.com');
  });

  it('says "Custom server" when there is no name to show', () => {
    expect(serverLabel('ada@smallshop.example', '192.168.1.20')).toBe('Custom server');
    expect(serverLabel('ada@smallshop.example', 'localhost')).toBe('Custom server');
    expect(serverLabel('ada@smallshop.example', '')).toBe('Custom server');
  });
});
