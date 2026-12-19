/**
 * Accounts signed in through their provider's own sign-in page (OAuth).
 *
 * Gmail and Microsoft 365 take no password over IMAP. The mail engine opens
 * the provider's page in the user's browser (src-tauri/src/mail/oauth.rs) and
 * hands back two tokens. The long-lived one is saved on the account record,
 * where a password would be. The short-lived one signs in to IMAP and SMTP,
 * lasts about an hour, and is only ever kept in memory.
 */

import { i18n } from '../utils/i18n';
import { Accounts } from '../utils/storage';
import { normalizeAccount } from '../utils/account-scope';
import { invokeEngine, MailEngineError, onMailEngineReset } from './engine-bridge';
import type { ImapSettings, MailSecurity } from './imap-account';

export type OAuthProvider = 'google' | 'microsoft';

interface ServerPreset {
  label: string;
  imap: { host: string; port: number; security: MailSecurity };
  smtp: { host: string; port: number; security: MailSecurity };
}

/** Where each provider's mail servers are. Nobody should have to type these. */
export const OAUTH_SERVERS: Record<OAuthProvider, ServerPreset> = {
  google: {
    label: 'Google',
    imap: { host: 'imap.gmail.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.gmail.com', port: 465, security: 'tls' },
  },
  microsoft: {
    label: 'Microsoft',
    imap: { host: 'outlook.office365.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.office365.com', port: 587, security: 'starttls' },
  },
};

export const isOAuthProvider = (value: unknown): value is OAuthProvider =>
  value === 'google' || value === 'microsoft';

/** What is saved for an account signed in this way. */
export interface OAuthLink {
  provider: OAuthProvider;
  refreshToken: string;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string | null;
  /** Seconds until the access token stops working. */
  expiresIn: number;
  email?: string | null;
}

/**
 * What a sign-in is for. Mail is the account's own sign-in (`oauth` on the
 * record). Calendar and contacts can have one of their own (`davOAuth`): an
 * account that signs in to mail with an app password still needs Google's
 * page for its calendar, which takes no password from apps.
 */
export type OAuthUse = 'mail' | 'dav';

/**
 * Providers whose mail can only be reached through their sign-in page. Mail
 * goes over IMAP and SMTP with a password wherever the provider allows one
 * (Gmail with an app password); Outlook.com turned passwords off for IMAP and
 * SMTP, so its mail signs in there. A provider's sign-in page is otherwise
 * used only for what has no password way in: Google's calendars and contacts
 * (DAV_OVER_OAUTH).
 */
export const MAIL_NEEDS_OAUTH: ReadonlySet<OAuthProvider> = new Set(['microsoft']);

/** The providers to offer a sign-in page to for mail, of those available. */
export const mailOAuthProviders = (available: OAuthProvider[]): OAuthProvider[] =>
  available.filter((provider) => MAIL_NEEDS_OAUTH.has(provider));

/** What each provider gives calendars and contacts to, on its own sign-in page. */
export const DAV_OVER_OAUTH: Record<OAuthProvider, { calendar?: string; contacts?: string }> = {
  google: {
    // Google has no .well-known discovery for these, so their fixed addresses.
    calendar: 'https://apidata.googleusercontent.com/caldav/v2/{email}/user',
    contacts: 'https://www.googleapis.com/carddav/v1/principals/{email}/lists/default/',
  },
  // Outlook.com and Microsoft 365 have no CalDAV or CardDAV (Graph only).
  microsoft: {},
};

const readLink = (account: string | null | undefined, field: 'oauth' | 'davOAuth') => {
  const wanted = normalizeAccount(account);
  if (!wanted) return null;
  let accounts: Array<Record<string, unknown>> = [];
  try {
    accounts = Accounts.getAll() || [];
  } catch {
    return null;
  }
  const link = accounts.find((a) => normalizeAccount(a?.email as string) === wanted)?.[field] as
    Partial<OAuthLink> | undefined;
  if (!link || !isOAuthProvider(link.provider) || typeof link.refreshToken !== 'string') {
    return null;
  }
  return link.refreshToken ? { provider: link.provider, refreshToken: link.refreshToken } : null;
};

/**
 * The saved sign-in of an account, or null when it signs in with a password.
 * For calendar and contacts, their own sign-in, else the mail one (a Google
 * account signed in through Google's page was asked for all three at once).
 */
export function oauthLinkFor(account?: string | null, use: OAuthUse = 'mail'): OAuthLink | null {
  if (use === 'dav') return readLink(account, 'davOAuth') ?? readLink(account, 'oauth');
  return readLink(account, 'oauth');
}

/** The providers this build of the app can sign in with. */
export async function listOAuthProviders(): Promise<OAuthProvider[]> {
  try {
    const names = await invokeEngine<unknown[]>('oauth_providers', {});
    return (Array.isArray(names) ? names : []).filter(isOAuthProvider);
  } catch {
    // Not the desktop app, or an older engine: nothing to offer.
    return [];
  }
}

/**
 * Open the provider's sign-in page and wait for the user to finish there.
 * With `access`, calendar and contacts are asked for too (on top of what the
 * account already allowed).
 */
export function startOAuthSignIn(
  provider: OAuthProvider,
  access: Array<'calendar' | 'contacts' | 'mail'> = [],
): Promise<OAuthTokens> {
  return invokeEngine<OAuthTokens>(
    'oauth_sign_in',
    access.length ? { provider, access } : { provider },
  );
}

/** What a provider's sign-in can also ask for: what it serves over CalDAV and CardDAV. */
export const davAccessFor = (provider: OAuthProvider): Array<'calendar' | 'contacts'> =>
  (['calendar', 'contacts'] as const).filter((kind) => Boolean(DAV_OVER_OAUTH[provider][kind]));

// Asked for again this long before it runs out, so a token is never handed
// over with seconds to live.
const EARLY_MS = 2 * 60 * 1000;

interface Held {
  token: string;
  expiresAt: number;
}

const held = new Map<string, Held>();
const renewing = new Map<string, Promise<string>>();
onMailEngineReset(() => {
  held.clear();
  renewing.clear();
});

const key = (account: string, use: OAuthUse = 'mail') => `${account.toLowerCase()}\n${use}`;

/** Keep an access token that was just issued, so the first use needs no renewal. */
export function rememberAccessToken(
  account: string,
  tokens: OAuthTokens,
  use: OAuthUse = 'mail',
): void {
  if (!tokens?.accessToken) return;
  held.set(key(account, use), {
    token: tokens.accessToken,
    expiresAt: Date.now() + Math.max(0, Number(tokens.expiresIn) || 0) * 1000,
  });
}

/**
 * Drop the access token held for an account: the server refused it, or the
 * account is leaving. Without `use`, both.
 */
export function forgetAccessToken(account: string, use?: OAuthUse): void {
  for (const each of use ? [use] : (['mail', 'dav'] as OAuthUse[])) held.delete(key(account, each));
}

/** Drop every access token. For when the app locks. */
export function forgetAllAccessTokens(): void {
  held.clear();
}

async function renew(account: string, link: OAuthLink, field: 'oauth' | 'davOAuth', use: OAuthUse) {
  const tokens = await invokeEngine<OAuthTokens>('oauth_refresh', {
    provider: link.provider,
    refreshToken: link.refreshToken,
  });
  // Some providers replace the long-lived token each time it is used. The
  // old one then stops working, so the new one has to be saved first.
  if (tokens.refreshToken && tokens.refreshToken !== link.refreshToken) {
    const next = { provider: link.provider, refreshToken: tokens.refreshToken };
    const saved =
      field === 'oauth'
        ? Accounts.setOAuth(account, next)
        : Accounts.setField(account, field, next);
    if (!saved) {
      throw new MailEngineError('auth', i18n.t('ui.utils.backends.unlockToSaveSignIn'));
    }
  }
  rememberAccessToken(account, tokens, use);
  return tokens.accessToken;
}

/**
 * A working access token for an account. Renewed when the one in memory is
 * missing or about to run out. Rejects with kind "auth" when the saved
 * sign-in no longer works and the user has to sign in again.
 */
export function accessTokenFor(account: string, use: OAuthUse = 'mail'): Promise<string> {
  const current = held.get(key(account, use));
  if (current && current.expiresAt - EARLY_MS > Date.now()) return Promise.resolve(current.token);
  const own = use === 'dav' ? readLink(account, 'davOAuth') : null;
  const link = own ?? readLink(account, 'oauth');
  const field = own ? 'davOAuth' : 'oauth';
  if (!link) {
    return Promise.reject(new MailEngineError('auth', i18n.t('ui.utils.backends.mustSignInAgain')));
  }
  // Several commands can start at once; one renewal serves them all.
  const k = key(account, use);
  let pending = renewing.get(k);
  if (!pending) {
    pending = renew(account, link, field, use).finally(() => {
      if (renewing.get(k) === pending) renewing.delete(k);
    });
    renewing.set(k, pending);
  }
  return pending;
}

/**
 * Server settings as the engine takes them. For an account that signs in
 * with a token, the token goes where the password would be.
 */
export async function withCredentials<T extends ImapSettings>(
  account: string,
  settings: T,
): Promise<T> {
  if (settings.auth !== 'xoauth2') return settings;
  return { ...settings, password: await accessTokenFor(account) };
}
