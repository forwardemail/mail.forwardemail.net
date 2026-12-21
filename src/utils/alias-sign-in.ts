import { Remote } from './remote';
import { buildAliasAuthHeader } from './auth.ts';
import { Local, Session, Accounts } from './storage';
import { i18n } from './i18n';
import { isDemoMode, cleanupDemoAccount } from './demo-mode';
import { cleanImapSettings, type ImapSettings } from '../backends/imap-account';
import { closeMailAccount, testImapSettings } from '../backends/imap-engine';
import { closeSmtpAccount } from '../backends/smtp-engine';
import {
  OAUTH_SERVERS,
  davAccessFor,
  rememberAccessToken,
  startOAuthSignIn,
  type OAuthProvider,
} from '../backends/oauth';
import { resetMailBackend } from '../backends';
import { findMailRoute } from '../backends/autoconfig';
import { terminalEngine } from '../backends/engine-bridge';
import { hasDataKey } from './crypto-store.js';

const LOGIN_FOLDERS_TIMEOUT_MS = 120_000;

/**
 * The address with an internationalized domain in its ASCII form
 * (user@præstehaven.dk becomes user@xn--prstehaven-e6a.dk), which is the
 * name the API knows the domain by. Chromium's email field already hands
 * over this form and WebKit's does not, so without this the same mailbox
 * signed in under two names depending on the browser, each with its own
 * cache and settings. The part before the @ is left alone.
 */
export const withAsciiDomain = (email: string): string => {
  const at = email.lastIndexOf('@');
  if (at < 1 || at === email.length - 1) return email;
  const domain = email.slice(at + 1);
  if (!/[^\u0020-\u007E]/.test(domain)) return email;
  try {
    const host = new URL(`http://${domain}`).hostname;
    return host ? `${email.slice(0, at)}@${host}` : email;
  } catch {
    return email;
  }
};

/**
 * A password that was not sent, because its address is not on Forward Email
 * ("other") or because where it is could not be found out ("unknown").
 */
export class NotOnForwardEmailError extends Error {
  kind: 'other' | 'unknown';
  domain: string;
  constructor(kind: 'other' | 'unknown', domain: string) {
    super(
      kind === 'other'
        ? i18n.t('ui.messages.aliasSignIn.notOnForwardEmail', { domain })
        : i18n.t('ui.messages.aliasSignIn.couldNotCheckHost', { domain }),
    );
    this.name = 'NotOnForwardEmailError';
    this.kind = kind;
    this.domain = domain;
  }
}

/**
 * Throws unless the address's mail is on Forward Email. Every password on
 * its way to Forward Email passes this first (signInWithAliasPassword), so
 * one for Gmail or any other provider never leaves for our servers,
 * whichever form or code it was typed into.
 */
export async function assertOnForwardEmail(email: string): Promise<void> {
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  const route = await findMailRoute(email);
  if (route !== 'forwardemail') throw new NotOnForwardEmailError(route, domain);
}

/**
 * Verify an alias email and password against the API, then store them as the
 * active account. Shared by the sign-in form and the account setup QR codes so
 * both go through one credential check and one storage path. Throws the
 * request error when the credentials are rejected.
 */
export async function signInWithAliasPassword(
  typedEmail: string,
  password: string,
  { staySignedIn }: { staySignedIn: boolean },
): Promise<void> {
  const email = withAsciiDomain(typedEmail);
  await assertOnForwardEmail(email);
  // Bound to the account being signed in, so a wrong password or a sign-in
  // rate limit is not taken as the signed-in account's session ending or as
  // the backend struggling.
  const result = await Remote.request(
    'Folders',
    {},
    {
      method: 'GET',
      authHeader: buildAliasAuthHeader(`${email}:${password}`),
      bypassCircuit: true,
      timeout: LOGIN_FOLDERS_TIMEOUT_MS,
    },
  );

  if (!result) throw new Error(i18n.t('ui.messages.aliasSignIn.loginFailed'));

  // If the user was in demo mode, clean up all demo state before setting up
  // the real account, so the demo account and its cache do not linger.
  if (isDemoMode()) {
    await cleanupDemoAccount();
  }

  Accounts.init();
  Accounts.add(email, { aliasAuth: `${email}:${password}` }, staySignedIn);
  Accounts.setActive(email);

  // Store preference for next login
  Local.set('signMe', staySignedIn ? '1' : '0');
  // setActive already placed the credentials. Writing them again here keeps
  // the API layer working if the account list could not be updated, but
  // without "Stay signed in" the password must stay in this tab only.
  const store = staySignedIn ? Local : Session;
  store.set('email', email);
  store.set('alias_auth', `${email}:${password}`);
  Local.remove('api_token');
  Local.remove('locale');
}

let toasts: { show(message: string, type?: string): unknown } | null = null;
/** Called from main.ts after the toast host is created. */
export function setSignInToasts(host: typeof toasts): void {
  toasts = host;
}

/**
 * Whether a password for another provider may be saved on this computer.
 * Everywhere but the terminal client that is the user's choice. The terminal
 * client keeps what it saves in a file, so it saves such a password only
 * sealed: by App Lock, or with a key the system's keychain holds
 * (src/cli/engine.ts). On a computer with neither (a server reached over SSH)
 * the account stays for this session and the user is told why.
 */
async function keptOnThisComputer(staySignedIn: boolean): Promise<boolean> {
  const terminal = terminalEngine();
  if (!staySignedIn || !terminal || hasDataKey()) return staySignedIn;
  if (await terminal.sealStorage()) return true;
  toasts?.show(i18n.t('ui.termimap.sessionOnly'), 'info');
  return false;
}

/**
 * Sign in to an account on a custom IMAP server. The settings are checked by
 * signing in to the server, then stored on the account record. Throws the
 * engine's error (a MailEngineError with a `kind`) when the check fails.
 *
 * Only the incoming server is waited for, so the inbox opens as soon as it
 * accepts the password. The outgoing, calendar and contacts servers are
 * found afterwards by finishAccountSetup (src/backends/account-setup.ts).
 */
export async function signInWithImap(
  email: string,
  settings: ImapSettings,
  { staySignedIn, signal }: { staySignedIn: boolean; signal?: AbortSignal },
): Promise<void> {
  const imap = cleanImapSettings(settings);
  if (!email || !imap) throw new Error(i18n.t('ui.messages.aliasSignIn.fillInServer'));

  await testImapSettings(imap);
  // Cancelled while the server was being reached: nothing is saved.
  signal?.throwIfAborted();
  const kept = await keptOnThisComputer(staySignedIn);

  if (isDemoMode()) {
    await cleanupDemoAccount();
  }

  // A connection opened with older settings for this address must not be reused.
  await closeMailAccount(email);
  await closeSmtpAccount(email);
  resetMailBackend(email);

  Accounts.init();
  if (!Accounts.add(email, { kind: 'imap', imap }, kept)) {
    throw new Error(i18n.t('ui.messages.aliasSignIn.accountNotSaved'));
  }
  Accounts.setActive(email);

  Local.set('signMe', staySignedIn ? '1' : '0');
  const store = kept ? Local : Session;
  store.set('email', email);
  Local.remove('locale');
}

/**
 * Sign in to Gmail or Microsoft 365 through the provider's own sign-in page.
 * The page opens in the user's browser and this waits for them to finish
 * there. Throws the engine's error (a MailEngineError with a `kind`) when the
 * sign-in is declined, times out, or the mail server refuses the token.
 */
export async function signInWithOAuth(
  provider: OAuthProvider,
  { staySignedIn, signal }: { staySignedIn: boolean; signal?: AbortSignal },
): Promise<string> {
  // One consent for mail, calendar and contacts where the provider serves
  // them over CalDAV and CardDAV (Google); the user can untick any of them.
  // Google's sign-in asks for no mail by itself (Gmail takes an app password),
  // so mail is named for it.
  const access = [...(provider === 'google' ? (['mail'] as const) : []), ...davAccessFor(provider)];
  const tokens = await startOAuthSignIn(provider, access);
  const email = String(tokens.email || '').trim();
  if (!email || !tokens.refreshToken) {
    throw new Error(`${OAUTH_SERVERS[provider].label} did not say which account signed in.`);
  }
  const servers = OAUTH_SERVERS[provider];
  const signIn = { username: email, password: '', auth: 'xoauth2' as const };
  const imap = { ...servers.imap, ...signIn };
  const smtp = { ...servers.smtp, ...signIn };

  // Checked against the mail server with the token just issued.
  await testImapSettings({ ...imap, password: tokens.accessToken });
  // Cancelled while waiting for the provider's page: nothing is saved.
  signal?.throwIfAborted();
  const kept = await keptOnThisComputer(staySignedIn);

  if (isDemoMode()) {
    await cleanupDemoAccount();
  }

  await closeMailAccount(email);
  await closeSmtpAccount(email);
  resetMailBackend(email);

  Accounts.init();
  const saved = Accounts.add(
    email,
    { kind: 'imap', imap, smtp, oauth: { provider, refreshToken: tokens.refreshToken } },
    kept,
  );
  if (!saved) throw new Error(i18n.t('ui.messages.aliasSignIn.accountNotSaved'));
  rememberAccessToken(email, tokens);
  Accounts.setActive(email);

  Local.set('signMe', staySignedIn ? '1' : '0');
  const store = kept ? Local : Session;
  store.set('email', email);
  Local.remove('locale');
  return email;
}
