/**
 * What the sign-in form knows about common mail providers.
 *
 * Most of them refuse the account's normal password over IMAP and want an
 * app password made on their website, and people only find that out from a
 * failed sign-in. Knowing the provider from the address alone (nothing is
 * looked up, so nothing leaves the device) lets the form say so before the
 * first try, link to the page where one is made, and fill in the servers.
 *
 * Google and Microsoft sign in through their own page (oauth.ts) where this
 * build can; their entries here cover the app-password route.
 *
 * Servers, ports and steps are from each provider's own help pages, checked
 * December 2026. Proton Bridge's ports are its defaults; the user can change
 * them in Bridge, and then edits the server fields.
 */

import type { MailSuggestion, SuggestedServer } from './autoconfig';
import { mailText } from './mail-text';
import type { OAuthProvider } from './oauth';

export interface MailProvider {
  id: string;
  label: string;
  /** Address domains the provider hosts. */
  domains: string[];
  /** Its incoming server, to recognise it from a lookup or a typed host. */
  imapHost: string;
  password: {
    /**
     * app: an app password made on the provider's site.
     * bridge: the password a local bridge app shows.
     * normal: the account password, once IMAP is switched on.
     */
    kind: 'app' | 'bridge' | 'normal';
    /** What to do: the key of its message under mail.providers in the locales. */
    text: string;
    url?: string;
    /** The link's words: the key under mail.providerLinks. */
    link?: string;
  };
  imap?: SuggestedServer;
  smtp?: SuggestedServer;
  /** Signs in through its own page where this build can (oauth.ts). */
  oauth?: OAuthProvider;
  /** The servers are on this computer (a bridge app). */
  local?: boolean;
  /**
   * What works here besides mail, said before signing in so nobody finds a
   * gap only after connecting. Left out where it has not been checked.
   */
  offers?: {
    /**
     * dav: calendar and contacts through the provider's CalDAV and CardDAV
     * servers, with the same password. later: the provider has them, but
     * not in a way this app can use yet. none: the provider has none for
     * other apps.
     */
    extras: 'dav' | 'later' | 'none';
    /** Key under mail.offers.business: limits on work and school accounts. */
    business?: string;
  };
}

const server = (host: string, port: number, security: 'tls' | 'starttls'): SuggestedServer => ({
  host,
  port,
  security,
  username: '',
});

export const PROVIDERS: MailProvider[] = [
  {
    id: 'icloud',
    label: 'iCloud Mail',
    domains: ['icloud.com', 'me.com', 'mac.com'],
    imapHost: 'imap.mail.me.com',
    password: {
      kind: 'app',
      text: 'icloud',
      url: 'https://account.apple.com',
      link: 'apple',
    },
    imap: server('imap.mail.me.com', 993, 'tls'),
    smtp: server('smtp.mail.me.com', 587, 'starttls'),
    offers: { extras: 'dav' },
  },
  {
    id: 'yahoo',
    label: 'Yahoo Mail',
    domains: ['yahoo.com', 'ymail.com', 'rocketmail.com'],
    imapHost: 'imap.mail.yahoo.com',
    password: {
      kind: 'app',
      text: 'yahoo',
      url: 'https://login.yahoo.com/account/security',
      link: 'yahoo',
    },
    imap: server('imap.mail.yahoo.com', 993, 'tls'),
    smtp: server('smtp.mail.yahoo.com', 465, 'tls'),
  },
  {
    id: 'aol',
    label: 'AOL Mail',
    domains: ['aol.com', 'aim.com'],
    imapHost: 'imap.aol.com',
    password: {
      kind: 'app',
      text: 'aol',
      url: 'https://login.aol.com/myaccount/security',
      link: 'aol',
    },
    imap: server('imap.aol.com', 993, 'tls'),
    smtp: server('smtp.aol.com', 465, 'tls'),
  },
  {
    id: 'fastmail',
    label: 'Fastmail',
    domains: ['fastmail.com', 'fastmail.fm'],
    imapHost: 'imap.fastmail.com',
    password: {
      kind: 'app',
      text: 'fastmail',
      url: 'https://app.fastmail.com/settings/security',
      link: 'fastmail',
    },
    imap: server('imap.fastmail.com', 993, 'tls'),
    smtp: server('smtp.fastmail.com', 465, 'tls'),
    offers: { extras: 'dav' },
  },
  {
    id: 'zoho',
    label: 'Zoho Mail',
    domains: ['zoho.com', 'zohomail.com'],
    imapHost: 'imap.zoho.com',
    password: {
      kind: 'normal',
      text: 'zoho',
      url: 'https://accounts.zoho.com/home#security/app_password',
      link: 'zoho',
    },
    imap: server('imap.zoho.com', 993, 'tls'),
    smtp: server('smtp.zoho.com', 465, 'tls'),
  },
  {
    id: 'gmx-com',
    label: 'GMX',
    domains: ['gmx.com', 'gmx.us'],
    imapHost: 'imap.gmx.com',
    password: {
      kind: 'normal',
      text: 'gmxCom',
      url: 'https://support.gmx.com/security/2fa/application-specific-passwords.html',
      link: 'howTo',
    },
    imap: server('imap.gmx.com', 993, 'tls'),
    smtp: server('mail.gmx.com', 587, 'starttls'),
  },
  {
    id: 'gmx-net',
    label: 'GMX',
    domains: ['gmx.net', 'gmx.de', 'gmx.at', 'gmx.ch'],
    imapHost: 'imap.gmx.net',
    password: {
      kind: 'app',
      text: 'gmxNet',
      url: 'https://hilfe.gmx.net/account/logindaten/app-passwort.html',
      link: 'howTo',
    },
    imap: server('imap.gmx.net', 993, 'tls'),
    smtp: server('mail.gmx.net', 587, 'starttls'),
  },
  {
    id: 'proton',
    label: 'Proton Mail Bridge',
    domains: ['proton.me', 'protonmail.com', 'protonmail.ch', 'pm.me'],
    imapHost: '127.0.0.1',
    password: {
      kind: 'bridge',
      text: 'proton',
    },
    imap: server('127.0.0.1', 1143, 'starttls'),
    smtp: server('127.0.0.1', 1025, 'starttls'),
    local: true,
    // Bridge carries mail only.
    offers: { extras: 'none' },
  },
  {
    id: 'google',
    label: 'Gmail',
    domains: ['gmail.com', 'googlemail.com'],
    imapHost: 'imap.gmail.com',
    password: {
      kind: 'app',
      text: 'google',
      url: 'https://myaccount.google.com/apppasswords',
      link: 'google',
    },
    oauth: 'google',
    // Google's CalDAV and CardDAV take only its own sign-in, with calendar
    // and contacts permissions this app does not ask for yet.
    offers: { extras: 'later', business: 'google' },
  },
  {
    id: 'microsoft',
    label: 'Outlook.com',
    domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com'],
    imapHost: 'outlook.office365.com',
    password: {
      kind: 'app',
      text: 'microsoft',
    },
    oauth: 'microsoft',
    // Microsoft has no CalDAV or CardDAV; its calendars and contacts are
    // only in Microsoft Graph.
    offers: { extras: 'later', business: 'microsoft' },
  },
];

const domainOf = (address: string) =>
  String(address || '')
    .trim()
    .toLowerCase()
    .split('@')[1] || '';

/** The provider that hosts an address, going by its domain alone. */
export function providerForAddress(address: string): MailProvider | null {
  const domain = domainOf(address);
  if (!domain) return null;
  return PROVIDERS.find((p) => p.domains.includes(domain)) ?? null;
}

/**
 * The provider whose incoming server this is. A custom domain hosted by
 * iCloud or Fastmail is only known this way, after the lookup. A local
 * address says nothing about who runs it, so it matches nobody.
 */
export function providerForHost(host: string): MailProvider | null {
  const wanted = String(host || '')
    .trim()
    .toLowerCase();
  if (!wanted || wanted === '127.0.0.1' || wanted === 'localhost') return null;
  return PROVIDERS.find((p) => p.imapHost === wanted) ?? null;
}

/** What the form says about passwords for a provider, before signing in. */
export function passwordHint(provider: MailProvider): string {
  return mailText(`providers.${provider.password.text}`);
}

/** The words of the link to where the password is made. */
export function passwordLinkText(provider: MailProvider): string {
  return provider.password.link ? mailText(`providerLinks.${provider.password.link}`) : '';
}

/** Added to "the server did not accept that username and password". */
export function authFailureHint(provider: MailProvider): string {
  switch (provider.password.kind) {
    case 'app':
      return mailText('providers.needsApp', { provider: provider.label });
    case 'bridge':
      return mailText('providers.needsBridge');
    default:
      return passwordHint(provider);
  }
}

/**
 * What works with this provider besides mail, and any limits on work
 * accounts, as lines for the form. Empty when that has not been checked.
 */
export function offersText(provider: MailProvider): string[] {
  if (!provider.offers) return [];
  const lines = [mailText(`offers.${provider.offers.extras}`, { provider: provider.label })];
  if (provider.offers.business) lines.push(mailText(`offers.business.${provider.offers.business}`));
  return lines;
}

/** A provider's built-in settings in the shape a lookup answers with. */
export function suggestionFromPreset(provider: MailProvider | null): MailSuggestion | null {
  if (!provider?.imap) return null;
  return {
    source: 'provider',
    imap: provider.imap,
    smtp: provider.smtp ?? null,
    signInWith: provider.oauth ?? null,
  };
}
