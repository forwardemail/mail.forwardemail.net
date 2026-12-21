/**
 * The large mail providers, known from the address domain alone.
 *
 * Most people with these addresses only find out from a failed sign-in that
 * an app password is needed, so a refused password gets a word on what to
 * use instead. Their mail servers are fixed and published, so the form is
 * filled from here with nothing looked up (findMailSettings in
 * autoconfig.ts). This is the one list of them on the app's side; the mail
 * engine knows Google Workspace and Microsoft 365 by a custom domain's mail
 * exchanger (known_provider in src-tauri/src/mail/autoconfig.rs).
 */

import { mailText } from './mail-text';
import type { MailSecurity } from './imap-account';

export interface ServerPreset {
  host: string;
  port: number;
  security: MailSecurity;
}

export interface MailProvider {
  id: string;
  label: string;
  /** Address domains the provider hosts. */
  domains: string[];
  /** Where its mail servers are, when not under one of those domains. */
  hosts?: string[];
  /**
   * app: wants an app password made on the provider's site.
   * imap: IMAP has to be switched on in its settings first.
   * bridge: the password a local bridge app shows.
   * oauth: takes no password from mail apps, only its own sign-in page.
   */
  password: 'app' | 'imap' | 'bridge' | 'oauth';
  /**
   * Its calendar (CalDAV) and contacts (CardDAV) servers, which take the
   * same username and password as its mail ({email} stands for the address).
   * null: it offers none to mail apps with a password (Microsoft has no such
   * servers; Proton's bridge is mail only), or not that one (Google's
   * calendar takes only its own sign-in; its contacts take an app password,
   * as tried on a real phone). Left out: not known. Few providers publish
   * these in DNS, where they are otherwise looked up.
   */
  dav?: { calendar: string | null; contacts: string | null } | null;
  /**
   * Its IMAP and SMTP servers, as the provider's own help pages give them.
   * Left out where they could not be checked there: those are looked up.
   */
  servers?: { imap: ServerPreset; smtp: ServerPreset };
}

const tls = (host: string, port: number): ServerPreset => ({ host, port, security: 'tls' });
const starttls = (host: string, port: number): ServerPreset => ({
  host,
  port,
  security: 'starttls',
});

export const PROVIDERS: MailProvider[] = [
  {
    id: 'icloud',
    label: 'iCloud Mail',
    domains: ['icloud.com', 'me.com', 'mac.com'],
    password: 'app',
    dav: { calendar: 'https://caldav.icloud.com', contacts: 'https://contacts.icloud.com' },
    // support.apple.com/102525
    servers: { imap: tls('imap.mail.me.com', 993), smtp: starttls('smtp.mail.me.com', 587) },
  },
  {
    id: 'yahoo',
    label: 'Yahoo Mail',
    domains: [
      'yahoo.com',
      'ymail.com',
      'rocketmail.com',
      'yahoo.co.uk',
      'yahoo.ca',
      'yahoo.fr',
      'yahoo.de',
      'yahoo.it',
      'yahoo.es',
      'yahoo.com.au',
      'yahoo.co.in',
      'yahoo.com.br',
    ],
    password: 'app',
    dav: {
      calendar: 'https://caldav.calendar.yahoo.com',
      contacts: 'https://carddav.address.yahoo.com',
    },
    // help.yahoo.com/kb/SLN4075.html
    servers: { imap: tls('imap.mail.yahoo.com', 993), smtp: tls('smtp.mail.yahoo.com', 465) },
  },
  { id: 'aol', label: 'AOL Mail', domains: ['aol.com', 'aim.com'], password: 'app' },
  {
    id: 'fastmail',
    label: 'Fastmail',
    domains: ['fastmail.com', 'fastmail.fm'],
    password: 'app',
    dav: { calendar: 'https://caldav.fastmail.com', contacts: 'https://carddav.fastmail.com' },
    // fastmail.com/help/articles/1500000278342
    servers: { imap: tls('imap.fastmail.com', 993), smtp: tls('smtp.fastmail.com', 465) },
  },
  {
    id: 'zoho',
    label: 'Zoho Mail',
    domains: ['zoho.com', 'zohomail.com'],
    hosts: ['zoho.eu', 'zoho.in', 'zoho.com.au'],
    password: 'imap',
    // help.zoho.com, "Server Settings for IMAP"
    servers: { imap: tls('imap.zoho.com', 993), smtp: tls('smtp.zoho.com', 465) },
  },
  // GMX has two services with servers of their own: gmx.net for Germany,
  // Austria and Switzerland, gmx.com for everywhere else.
  {
    id: 'gmx',
    label: 'GMX',
    domains: ['gmx.net', 'gmx.de', 'gmx.at', 'gmx.ch'],
    password: 'imap',
    // hilfe.gmx.net/pop-imap/imap/imap-serverdaten.html
    servers: { imap: tls('imap.gmx.net', 993), smtp: starttls('mail.gmx.net', 587) },
  },
  {
    id: 'gmx-com',
    label: 'GMX',
    domains: ['gmx.com', 'gmx.us'],
    password: 'imap',
    // support.gmx.com/pop-imap/imap/server.html
    servers: { imap: tls('imap.gmx.com', 993), smtp: starttls('mail.gmx.com', 587) },
  },
  {
    id: 'proton',
    label: 'Proton Mail',
    domains: ['proton.me', 'protonmail.com', 'protonmail.ch', 'pm.me'],
    password: 'bridge',
    dav: null,
    // Proton Mail Bridge on this computer, on its default ports
    // (proton.me/support/port-already-occupied-error)
    servers: {
      imap: starttls('127.0.0.1', 1143),
      smtp: starttls('127.0.0.1', 1025),
    },
  },
  {
    id: 'google',
    label: 'Gmail',
    domains: ['gmail.com', 'googlemail.com'],
    password: 'app',
    dav: {
      calendar: null,
      contacts: 'https://www.googleapis.com/carddav/v1/principals/{email}/lists/default/',
    },
    // Google Workspace Admin Help, "Set up Gmail with a third-party email
    // client" (465 with SSL)
    servers: { imap: tls('imap.gmail.com', 993), smtp: tls('smtp.gmail.com', 465) },
  },
  {
    id: 'microsoft',
    label: 'Outlook.com',
    domains: [
      'outlook.com',
      'hotmail.com',
      'live.com',
      'msn.com',
      'hotmail.co.uk',
      'hotmail.fr',
      'hotmail.de',
      'hotmail.it',
      'hotmail.es',
      'live.co.uk',
      'live.fr',
      'live.de',
      'live.ca',
      'outlook.fr',
      'outlook.de',
      'outlook.es',
      'outlook.it',
    ],
    hosts: ['office365.com'],
    password: 'oauth',
    dav: null,
    // The servers its own sign-in page connects to (Exchange Online, "POP3
    // and IMAP4 in Exchange Online"). Outlook.com's help page gives the same
    // IMAP server.
    servers: {
      imap: tls('outlook.office365.com', 993),
      smtp: starttls('smtp.office365.com', 587),
    },
  },
];

/** The provider that hosts an address, going by its domain alone. */
export function providerForAddress(address: string): MailProvider | null {
  const domain =
    String(address || '')
      .trim()
      .toLowerCase()
      .split('@')[1] || '';
  if (!domain) return null;
  return PROVIDERS.find((p) => p.domains.includes(domain)) ?? null;
}

/** The provider a mail server belongs to, going by the server's name. */
export function providerForHost(host: string | null | undefined): MailProvider | null {
  const server = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  if (!server) return null;
  const under = (domain: string) => server === domain || server.endsWith(`.${domain}`);
  return PROVIDERS.find((p) => [...p.domains, ...(p.hosts ?? [])].some(under)) ?? null;
}

/**
 * What to call the service an account's mail is on, shown under its address:
 * the provider when its server is a known one ("Gmail" for a company address
 * hosted there too), and otherwise the server's own name without the "imap."
 * in front. A server with no name to show (an IP address, this computer) is
 * a "Custom server".
 */
export function serverLabel(address: string, host: string): string {
  const server = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  const known = providerForHost(server) ?? providerForAddress(address);
  if (known) return known.label;
  const name = server.replace(/^(imap4?|mail|mx|pop3?)\d*\./, '');
  const named = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name) && !/^[\d.]+$/.test(name);
  return named ? name : 'Custom server';
}

/** Added to "the server did not accept that username and password". */
export function authFailureHint(provider: MailProvider): string {
  const key = {
    app: 'needsApp',
    imap: 'needsImap',
    bridge: 'needsBridge',
    oauth: 'needsOAuth',
  }[provider.password];
  return mailText(`providers.${key}`, { provider: provider.label });
}
