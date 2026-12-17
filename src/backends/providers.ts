/**
 * A word after a refused password, for providers known to refuse the
 * account's normal password over IMAP.
 *
 * Most people with these addresses only find out from a failed sign-in that
 * an app password is needed. The provider is known from the address domain
 * alone, so nothing is looked up. This fills nothing in: the servers come
 * from the lookup (autoconfig.ts) or from the user.
 */

import { mailText } from './mail-text';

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
}

export const PROVIDERS: MailProvider[] = [
  {
    id: 'icloud',
    label: 'iCloud Mail',
    domains: ['icloud.com', 'me.com', 'mac.com'],
    password: 'app',
  },
  {
    id: 'yahoo',
    label: 'Yahoo Mail',
    domains: ['yahoo.com', 'ymail.com', 'rocketmail.com'],
    password: 'app',
  },
  { id: 'aol', label: 'AOL Mail', domains: ['aol.com', 'aim.com'], password: 'app' },
  { id: 'fastmail', label: 'Fastmail', domains: ['fastmail.com', 'fastmail.fm'], password: 'app' },
  {
    id: 'zoho',
    label: 'Zoho Mail',
    domains: ['zoho.com', 'zohomail.com'],
    hosts: ['zoho.eu', 'zoho.in', 'zoho.com.au'],
    password: 'imap',
  },
  {
    id: 'gmx',
    label: 'GMX',
    domains: ['gmx.com', 'gmx.us', 'gmx.net', 'gmx.de', 'gmx.at', 'gmx.ch'],
    password: 'imap',
  },
  {
    id: 'proton',
    label: 'Proton Mail',
    domains: ['proton.me', 'protonmail.com', 'protonmail.ch', 'pm.me'],
    password: 'bridge',
  },
  { id: 'google', label: 'Gmail', domains: ['gmail.com', 'googlemail.com'], password: 'app' },
  {
    id: 'microsoft',
    label: 'Outlook.com',
    domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com'],
    hosts: ['office365.com'],
    password: 'oauth',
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
  const under = (domain: string) => server === domain || server.endsWith(`.${domain}`);
  const known =
    PROVIDERS.find((p) => [...p.domains, ...(p.hosts ?? [])].some(under)) ??
    providerForAddress(address);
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
