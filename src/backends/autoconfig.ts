/**
 * Suggested server settings for an email address.
 *
 * A provider known by the address domain is filled in from the provider list
 * (providers.ts) with no request. Otherwise the mail engine does the looking
 * (src-tauri/src/mail/autoconfig.rs). It is given the address and nothing
 * else, and asks the domain's own settings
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

// Answers are kept for a few minutes, so the form's first step, the
// settings lookup and the set-up after sign-in (or Settings' "Look up
// servers") ask once. "Not known" and "nothing found" are never kept.
const KEPT_MS = 5 * 60_000;
type Kept<T> = Map<string, { value: T; at: number }>;
const routes: Kept<MailRoute> = new Map();
const suggestions: Kept<MailSuggestion> = new Map();
onMailEngineReset(() => {
  routes.clear();
  suggestions.clear();
});
function keptFor<T>(kept: Kept<T>, key: string): T | undefined {
  const entry = kept.get(key);
  if (entry && Date.now() - entry.at < KEPT_MS) return entry.value;
  kept.delete(key);
  return undefined;
}

/**
 * The work, unless the user cancels first: then an AbortError right away.
 * (A request to the engine cannot be called back; its answer is dropped.)
 */
function unlessAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason ?? new DOMException('Cancelled', 'AbortError'));
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * Look up the settings for an address. Resolves with null when nothing is
 * published for it. Rejects with a MailEngineError when the lookup could not
 * be run (not a full address, or too many lookups in a minute), and with an
 * AbortError when the signal is aborted first.
 *
 * A provider known by the address domain (providers.ts) is filled in at
 * once, with nothing looked up.
 */
export async function findMailSettings(
  email: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<MailSuggestion | null> {
  const address = String(email || '').trim();
  const known = providerForAddress(address);
  // Proton Mail has no IMAP server on the internet, only its Bridge app on
  // this computer. (A phone has no Bridge, so it is looked up there.)
  if (known?.servers && !(known.password === 'bridge' && isTauriMobile)) {
    const imap = { ...known.servers.imap, username: address };
    const smtp = { ...known.servers.smtp, username: address };
    return { source: 'provider', imap, smtp, signInWith: providerFor(imap.host) };
  }
  const kept = keptFor(suggestions, address);
  if (kept) return kept;
  // Cancelled before it started: the address is not sent anywhere.
  if (signal?.aborted) throw signal.reason;
  const answer = await unlessAborted(
    invokeEngine<Record<string, unknown> | null>('mail_autoconfig', { email: address }),
    signal,
  );
  if (!answer) return null;
  const imap = cleanServer(answer.imap);
  const smtp = cleanServer(answer.smtp);
  if (!imap && !smtp) return null;
  const source = SOURCES.includes(answer.source as SuggestionSource)
    ? (answer.source as SuggestionSource)
    : 'dns';
  const found: MailSuggestion = { source, imap, smtp, signInWith: providerFor(imap?.host) };
  suggestions.set(address, { value: found, at: Date.now() });
  return found;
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
 *
 * 2 and 3 are asked at the same time, and the first to say Forward Email
 * decides it; otherwise both answers are waited for and taken in that order.
 */
export type MailRoute = 'forwardemail' | 'other' | 'unknown';

const asRoute = (answer: unknown): MailRoute =>
  answer === 'forwardemail' || answer === 'other' ? answer : 'unknown';

async function askForwardEmail(domain: string, signal: AbortSignal): Promise<MailRoute> {
  const giveUp = new AbortController();
  const stop = () => giveUp.abort();
  const timer = setTimeout(stop, 10_000);
  signal.addEventListener('abort', stop, { once: true });
  try {
    const response = await fetch(
      `${config.apiBase}/v1/mail-route?domain=${encodeURIComponent(domain)}`,
      // (no cookies or stored sign-in go with it, nothing follows a redirect
      // to another host, and no cache answers in the API's place)
      {
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: giveUp.signal,
      },
    );
    if (!response.ok) return 'unknown';
    return asRoute(((await response.json()) as { route?: unknown } | null)?.route);
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

async function askEngine(address: string): Promise<MailRoute> {
  if (!(await mailEngineEnabled())) return 'unknown';
  try {
    return asRoute(await invokeEngine<unknown>('mail_route', { email: address }));
  } catch {
    // too many lookups in a minute, or no answer: the API still decides
    return 'unknown';
  }
}

async function decideRoute(
  address: string,
  domain: string,
  signal?: AbortSignal,
): Promise<MailRoute> {
  // Whichever is still asking once the route is decided, or the user
  // cancels, is stopped.
  const leftover = new AbortController();
  const stop = () => leftover.abort();
  signal?.addEventListener('abort', stop, { once: true });
  const engine = askEngine(address);
  const api = askForwardEmail(domain, leftover.signal);
  const sure = (answer: Promise<MailRoute>) =>
    answer.then((route) => (route === 'forwardemail' ? route : new Promise<never>(() => {})));
  const both = Promise.all([engine, api]).then(([fromEngine, fromApi]) =>
    fromApi === 'forwardemail' || fromEngine === 'unknown' ? fromApi : fromEngine,
  );
  try {
    return await Promise.race([sure(engine), sure(api), both]);
  } finally {
    leftover.abort();
    signal?.removeEventListener('abort', stop);
  }
}

export async function findMailRoute(
  email: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<MailRoute> {
  const address = String(email || '').trim();
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  if (!domain || !address.includes('@')) return 'unknown';

  const kept = keptFor(routes, domain);
  if (kept) return kept;

  if (providerForAddress(address)) {
    routes.set(domain, { value: 'other', at: Date.now() });
    return 'other';
  }
  // Cancelled before it started: the domain is not sent anywhere.
  if (signal?.aborted) throw signal.reason;
  const route = await unlessAborted(decideRoute(address, domain, signal), signal);
  if (route !== 'unknown') routes.set(domain, { value: route, at: Date.now() });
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
