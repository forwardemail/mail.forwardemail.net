/**
 * Suggested server settings for an email address.
 *
 * The mail engine does the looking (src-tauri/src/mail/autoconfig.rs). It is
 * given the address and nothing else, and asks the domain's own settings
 * file, Thunderbird's public directory, and the domain's DNS records. The
 * directory is told the mail domain, never the address.
 *
 * The answer fills an editable form. Nothing is connected to until the user
 * signs in.
 */

import { config } from '../config';
import { invokeEngine, mailEngineEnabled, onMailEngineReset } from './engine-bridge';
import { providerForAddress } from './providers';
import { isTauriMobile } from '../utils/platform.js';
import { mailText } from './mail-text';
import { OAUTH_SERVERS, type OAuthProvider } from './oauth';
import type { MailSecurity } from './imap-account';

export interface SuggestedServer {
  host: string;
  port: number;
  security: MailSecurity;
  username: string;
}

export type SuggestionSource = 'domain' | 'directory' | 'provider' | 'dns';

export interface MailSuggestion {
  source: SuggestionSource;
  imap: SuggestedServer | null;
  smtp: SuggestedServer | null;
  /**
   * Set when the incoming server belongs to a provider that signs in through
   * its own page. A password typed into the form will usually be refused
   * there.
   */
  signInWith: OAuthProvider | null;
}

// What the engine's lookup may answer with.
const SOURCES: SuggestionSource[] = ['domain', 'directory', 'provider', 'dns'];

function cleanServer(input: unknown): SuggestedServer | null {
  const raw = (input || {}) as Record<string, unknown>;
  const host = String(raw.host ?? '')
    .trim()
    .toLowerCase();
  const port = Number(raw.port);
  const security = raw.security;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (security !== 'tls' && security !== 'starttls') return null;
  return { host, port, security, username: String(raw.username ?? '').trim() };
}

function providerFor(host: string | undefined): OAuthProvider | null {
  if (!host) return null;
  const match = (Object.keys(OAUTH_SERVERS) as OAuthProvider[]).find(
    (provider) => OAUTH_SERVERS[provider].imap.host === host,
  );
  return match ?? null;
}

/**
 * Look up the settings for an address. Resolves with null when nothing is
 * published for it. Rejects with a MailEngineError when the lookup could not
 * be run (not a full address, or too many lookups in a minute).
 */
export async function findMailSettings(email: string): Promise<MailSuggestion | null> {
  // Proton Mail has no IMAP server on the internet. Its Bridge app runs one
  // on this computer, with its own password, on these ports by default. (A
  // phone has no Bridge.)
  if (providerForAddress(email)?.password === 'bridge' && !isTauriMobile) {
    const username = String(email || '').trim();
    return {
      source: 'provider',
      imap: { host: '127.0.0.1', port: 1143, security: 'starttls', username },
      smtp: { host: '127.0.0.1', port: 1025, security: 'starttls', username },
      signInWith: null,
    };
  }
  const answer = await invokeEngine<Record<string, unknown> | null>('mail_autoconfig', {
    email: String(email || '').trim(),
  });
  if (!answer) return null;
  const imap = cleanServer(answer.imap);
  const smtp = cleanServer(answer.smtp);
  if (!imap && !smtp) return null;
  const source = SOURCES.includes(answer.source as SuggestionSource)
    ? (answer.source as SuggestionSource)
    : 'dns';
  return { source, imap, smtp, signInWith: providerFor(imap?.host) };
}

/**
 * Where an address's mail is handled: Forward Email, somewhere else, or not
 * known (offline, or nothing answered). Every password goes by this, so one
 * for another provider is never sent to Forward Email
 * (assertOnForwardEmail in utils/alias-sign-in.ts).
 *
 * Asked, in order, stopping at the first that says Forward Email:
 * 1. nothing, for an address at a provider known by its domain (Gmail,
 *    Outlook, iCloud and the rest of providers.ts)
 * 2. the engine, where there is one: the domain's mail exchanger, from the
 *    computer's own name resolver (mail_route)
 * 3. Forward Email's API, with the domain and nothing else. It also knows a
 *    domain of its own whose exchanger is another provider's filter, and it
 *    is the only one to ask where there is no engine (a browser without the
 *    extension, the terminal client).
 */
export type MailRoute = 'forwardemail' | 'other' | 'unknown';

const asRoute = (answer: unknown): MailRoute =>
  answer === 'forwardemail' || answer === 'other' ? answer : 'unknown';

// An answer is kept for a few minutes, so the form's first step and the
// sign-in that follows ask once. "Not known" is never kept.
const ROUTE_KEPT_MS = 5 * 60_000;
const routes = new Map<string, { route: MailRoute; at: number }>();
onMailEngineReset(() => routes.clear());

async function askForwardEmail(domain: string): Promise<MailRoute> {
  try {
    const response = await fetch(
      `${config.apiBase}/v1/mail-route?domain=${encodeURIComponent(domain)}`,
      // (no cookies or stored sign-in go with it, nothing follows a redirect
      // to another host, and no cache answers in the API's place)
      {
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) return 'unknown';
    return asRoute(((await response.json()) as { route?: unknown } | null)?.route);
  } catch {
    return 'unknown';
  }
}

export async function findMailRoute(email: string): Promise<MailRoute> {
  const address = String(email || '').trim();
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  if (!domain || !address.includes('@')) return 'unknown';

  const kept = routes.get(domain);
  if (kept && Date.now() - kept.at < ROUTE_KEPT_MS) return kept.route;

  let route: MailRoute = 'unknown';
  if (providerForAddress(address)) {
    route = 'other';
  } else {
    if (await mailEngineEnabled()) {
      try {
        route = asRoute(await invokeEngine<unknown>('mail_route', { email: address }));
      } catch {
        // too many lookups in a minute, or no answer: the API is still asked
      }
    }
    if (route !== 'forwardemail') {
      const second = await askForwardEmail(domain);
      if (second === 'forwardemail' || route === 'unknown') route = second;
    }
  }
  if (route !== 'unknown') routes.set(domain, { route, at: Date.now() });
  return route;
}

/** One line for the form saying where a suggestion came from. */
export function suggestionSourceText(suggestion: MailSuggestion, email: string): string {
  const domain = String(email || '')
    .trim()
    .split('@')
    .pop();
  const key = SOURCES.includes(suggestion.source) ? suggestion.source : 'dns';
  return mailText(`lookupSource.${key}`, { domain: domain || '' });
}
