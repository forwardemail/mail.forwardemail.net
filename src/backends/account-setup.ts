/**
 * Finishing the set-up of an account on a custom server, after sign-in.
 *
 * Signing in waits only for the incoming mail server, so the inbox opens as
 * soon as it accepts the password. The rest is found here afterwards, while
 * the user is already reading mail, and shown by AccountSetupCard:
 *
 * - Sending: the outgoing server that came with the looked-up settings is
 *   tried with the same password and saved if it accepts it.
 * - Calendar and Contacts: a provider known by its mail server (iCloud,
 *   Fastmail, Yahoo, and Gmail's contacts) has its own servers tried with
 *   the same password, and what it does not offer (Outlook and Proton, and
 *   Gmail's calendar) is left alone. Otherwise dav_autoconfig is asked (DNS only). When the
 *   incoming server the user signed in to is itself Forward Email's, its
 *   CalDAV and CardDAV hosts are tried with the same password and saved if
 *   they accept it: same provider, same password. A domain can receive
 *   through Forward Email (MX) and still keep its mailbox elsewhere, so the
 *   MX alone is not enough to send that password to Forward Email; such a
 *   suggestion is only offered, like an address found in the domain's SRV
 *   records, and nothing is signed in to without the user's OK.
 *
 * Nothing here is asked of Forward Email for an account that is not on it.
 */

import { i18n } from '../utils/i18n';
import { writable } from 'svelte/store';
import { Accounts, Local } from '../utils/storage';
import { normalizeAccount } from '../utils/account-scope';
import { imapSettingsFor } from './imap-account';
import {
  cleanSmtpSettings,
  saveSmtpSettings,
  smtpSettingsFor,
  type SmtpSettings,
} from './smtp-account';
import { testSmtpSettings } from './smtp-engine';
import { mailCertFor, saveDavServer, storedDavServerFor, type DavKind } from './dav-account';
import { findDavServers, testDavServer } from './dav-engine';
import { davErrorText } from './dav-errors';
import { imapSignInErrorText } from './imap-errors';
import { providerForHost } from './providers';
import { MailEngineError } from './engine-bridge';
import {
  accessTokenFor,
  DAV_OVER_OAUTH,
  OAUTH_SERVERS,
  oauthLinkFor,
  rememberAccessToken,
  startOAuthSignIn,
  type OAuthProvider,
} from './oauth';

export type SetupKind = 'smtp' | DavKind;

export type SetupState =
  /** Saved and in use. */
  | { state: 'done'; host: string }
  | { state: 'checking'; host?: string }
  /** Found in the domain's DNS records, waiting for the user's OK. */
  | { state: 'found'; url: string }
  /** A suggestion did not work; the user can set it up in Settings. */
  | { state: 'failed'; host: string; message: string }
  /** Nothing saved and nothing found. */
  | { state: 'missing' }
  /** The account's provider has none for mail apps: nothing to set up. */
  | { state: 'none' };

export type AccountSetup = Record<SetupKind, SetupState>;

type Progress = Partial<Record<SetupKind, SetupState>>;

/** What was found or tried for each account since the app opened. */
export const setupProgress = writable<Record<string, Progress>>({});

const SMTP_CHECK_MAX_MS = 10_000;
const DISMISSED = 'server_setup_dismissed';

/** Forward Email's own hosts end in this. */
const FORWARD_EMAIL_HOST = /(^|\.)forwardemail\.net$/i;

/**
 * True when the account's incoming server is Forward Email's, so its calendar
 * and contacts hosts belong to the provider that already has the password.
 */
function mailIsOnForwardEmail(account: string): boolean {
  const host = imapSettingsFor(account)?.host?.trim().replace(/\.$/, '');
  return Boolean(host && FORWARD_EMAIL_HOST.test(host));
}

const keyOf = (account: string) => normalizeAccount(account) || account.toLowerCase();

function progressSet(account: string, kind: SetupKind, state: SetupState | null) {
  const key = keyOf(account);
  setupProgress.update((all) => {
    const mine = { ...(all[key] || {}) };
    if (state) mine[kind] = state;
    else delete mine[kind];
    return { ...all, [key]: mine };
  });
}

const hostOf = (value: string) => {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
};

/**
 * Where each part of an account's set-up stands: what is saved, else what
 * the run after sign-in found or tried, else missing.
 */
export function setupFor(account: string, progress: Record<string, Progress>): AccountSetup {
  const mine = progress[keyOf(account)] || {};
  const smtp = smtpSettingsFor(account);
  const state = (kind: SetupKind, saved: string | null): SetupState => {
    if (saved) return { state: 'done', host: saved };
    const tried = mine[kind];
    return tried && tried.state !== 'done' ? tried : { state: 'missing' };
  };
  const dav = (kind: DavKind) => {
    const stored = storedDavServerFor(account, kind);
    return stored ? hostOf(stored.url) : null;
  };
  return {
    smtp: state('smtp', smtp ? smtp.host : null),
    calendar: state('calendar', dav('calendar')),
    contacts: state('contacts', dav('contacts')),
  };
}

/** True when the run after sign-in did anything for this account in this session. */
export const ranThisSession = (account: string, progress: Record<string, Progress>) =>
  Object.keys(progress[keyOf(account)] || {}).length > 0;

function dismissedList(): string[] {
  try {
    const list = JSON.parse(Local.get(DISMISSED) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export const isSetupDismissed = (account: string) => dismissedList().includes(keyOf(account));

export function dismissSetup(account: string): void {
  const key = keyOf(account);
  const list = dismissedList();
  if (!list.includes(key)) Local.set(DISMISSED, JSON.stringify([...list, key]));
  // Read again by the card.
  setupProgress.update((all) => ({ ...all }));
}

/** An outgoing server works when it accepts the sign-in within ten seconds. */
async function outgoingServerWorks(smtp: SmtpSettings): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(i18n.t('ui.utils.backends.smtpTimeout')), SMTP_CHECK_MAX_MS);
  });
  try {
    return await Promise.race([testSmtpSettings(smtp).then(() => null), tooSlow]);
  } catch (error) {
    return imapSignInErrorText(error);
  } finally {
    clearTimeout(timer);
  }
}

const sameHost = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

async function finishSending(
  account: string,
  suggested: (Pick<SmtpSettings, 'host' | 'port' | 'security'> & { username?: string }) | undefined,
) {
  if (smtpSettingsFor(account)) return;
  const imap = imapSettingsFor(account);
  const candidate =
    suggested && imap?.password
      ? cleanSmtpSettings({
          ...suggested,
          username: suggested.username || imap.username,
          password: imap.password,
          // One certificate usually serves every port of a host (Proton
          // Bridge does this), so a certificate trusted for incoming mail is
          // trusted for sending on the same host. The engine still accepts
          // only that exact certificate.
          ...(imap.trustedCert && sameHost(suggested.host, imap.host)
            ? { trustedCert: imap.trustedCert }
            : {}),
        })
      : null;
  if (!candidate) {
    progressSet(account, 'smtp', { state: 'missing' });
    return;
  }
  progressSet(account, 'smtp', { state: 'checking', host: candidate.host });
  const problem = await outgoingServerWorks(candidate);
  if (problem) {
    progressSet(account, 'smtp', { state: 'failed', host: candidate.host, message: problem });
    return;
  }
  if (!saveSmtpSettings(account, candidate)) {
    progressSet(account, 'smtp', {
      state: 'failed',
      host: candidate.host,
      message: i18n.t('ui.utils.backends.unlockToSaveSettings'),
    });
    return;
  }
  progressSet(account, 'smtp', { state: 'done', host: candidate.host });
}

/**
 * Sign in to a calendar or contacts server with the incoming mail username
 * and password, and save it if it has what was asked for. Used after sign-in
 * for Forward Email's hosts, and by the card's "Turn on" for an address found
 * in DNS. Resolves with true when it was saved.
 */
export async function turnOnDavServer(
  account: string,
  kind: DavKind,
  url: string,
): Promise<boolean> {
  const imap = imapSettingsFor(account);
  const host = hostOf(url);
  if (!imap?.password) {
    progressSet(account, kind, {
      state: 'failed',
      host,
      message: i18n.t('ui.utils.backends.noPassword'),
    });
    return false;
  }
  progressSet(account, kind, { state: 'checking', host });
  let saveUrl = url;
  try {
    const trustedCert = mailCertFor(url, imap);
    const found = await testDavServer({
      url,
      username: imap.username,
      password: imap.password,
      ...(trustedCert ? { trustedCert } : {}),
    });
    if (found.url) saveUrl = found.url;
    if (!found[kind === 'calendar' ? 'calendars' : 'contacts']) {
      progressSet(account, kind, {
        state: 'failed',
        host,
        message:
          kind === 'calendar'
            ? i18n.t('ui.utils.backends.noCalendars')
            : i18n.t('ui.utils.backends.noAddressBook'),
      });
      return false;
    }
  } catch (error) {
    progressSet(account, kind, { state: 'failed', host, message: davErrorText(error, kind) });
    return false;
  }
  // No password is kept for it: it follows the incoming mail password.
  if (!saveDavServer(account, kind, { url: saveUrl, username: imap.username })) {
    progressSet(account, kind, {
      state: 'failed',
      host,
      message: i18n.t('ui.utils.backends.unlockToSaveSettings'),
    });
    return false;
  }
  progressSet(account, kind, { state: 'done', host });
  return true;
}

/**
 * Calendar and contacts at a provider that takes only its own sign-in page
 * for them (Google's calendar takes no app password). With `signIn`, the
 * provider's page opens in the user's browser and asks for them; otherwise
 * the account's saved sign-in is used (a Google account signed in through
 * Google's page was asked for them with its mail). Each server is checked
 * with the token and saved to sign in with one (`auth: 'bearer'`); no
 * password is kept. Resolves with the kinds turned on.
 */
export async function connectDavOverOAuth(
  account: string,
  provider: OAuthProvider,
  { signIn = true, signal }: { signIn?: boolean; signal?: AbortSignal } = {},
): Promise<DavKind[]> {
  const urls = DAV_OVER_OAUTH[provider];
  const wanted = (['calendar', 'contacts'] as DavKind[]).filter(
    (kind) => urls[kind] && !storedDavServerFor(account, kind),
  );
  if (!wanted.length) return [];
  const label = OAUTH_SERVERS[provider].label;
  let token: string;
  if (signIn) {
    const tokens = await startOAuthSignIn(provider, wanted);
    // Cancelled while its page was open: nothing it answers is saved.
    signal?.throwIfAborted();
    if (tokens.email && normalizeAccount(tokens.email) !== normalizeAccount(account)) {
      throw new MailEngineError(
        'auth',
        `You signed in to ${label} as ${tokens.email}. Sign in as ${account} instead.`,
      );
    }
    if (!tokens.refreshToken) {
      throw new MailEngineError(
        'auth',
        i18n.t('ui.utils.backends.signInNotFinished', { provider: label }),
      );
    }
    if (!Accounts.setField(account, 'davOAuth', { provider, refreshToken: tokens.refreshToken })) {
      throw new MailEngineError('auth', i18n.t('ui.utils.backends.unlockToSaveSignIn'));
    }
    rememberAccessToken(account, tokens, 'dav');
    token = tokens.accessToken;
  } else {
    token = await accessTokenFor(account, 'dav');
  }
  const turnedOn: DavKind[] = [];
  for (const kind of wanted) {
    const url = String(urls[kind]).replace('{email}', encodeURIComponent(account));
    const host = hostOf(url);
    progressSet(account, kind, { state: 'checking', host });
    try {
      const found = await testDavServer({
        url,
        username: account,
        password: token,
        auth: 'bearer',
      });
      if (!found[kind === 'calendar' ? 'calendars' : 'contacts']) {
        progressSet(account, kind, {
          state: 'failed',
          host,
          message:
            kind === 'calendar'
              ? i18n.t('ui.utils.backends.calendarAccessDenied', { provider: label })
              : i18n.t('ui.utils.backends.contactsAccessDenied', { provider: label }),
        });
        continue;
      }
      if (
        !saveDavServer(account, kind, { url: found.url || url, username: account, auth: 'bearer' })
      ) {
        progressSet(account, kind, {
          state: 'failed',
          host,
          message: i18n.t('ui.utils.backends.unlockToSaveSettings'),
        });
        continue;
      }
      progressSet(account, kind, { state: 'done', host });
      turnedOn.push(kind);
    } catch (error) {
      progressSet(account, kind, { state: 'failed', host, message: davErrorText(error, kind) });
    }
  }
  return turnedOn;
}

async function finishCalendarsAndContacts(account: string) {
  // Done at sign-in: connectKnownProviderDav leaves the account alone, so a
  // server the user removes later stays removed.
  const tried = knownDavTried();
  if (!tried.includes(keyOf(account))) {
    Local.set(KNOWN_DAV_TRIED, JSON.stringify([...tried, keyOf(account)]));
  }
  const wanted = (['calendar', 'contacts'] as DavKind[]).filter(
    (kind) => !storedDavServerFor(account, kind),
  );
  if (!wanted.length) return;
  for (const kind of wanted) progressSet(account, kind, { state: 'checking' });
  // Signed in through the provider's page: its calendar and contacts were
  // asked for with the mail, and are signed in to with the same grant.
  const link = imapSettingsFor(account)?.auth === 'xoauth2' ? oauthLinkFor(account, 'dav') : null;
  if (link) {
    let turnedOn: DavKind[];
    try {
      turnedOn = await connectDavOverOAuth(account, link.provider, { signIn: false });
    } catch {
      // No token: the mail sign-in says so, there is nothing to set up here.
      for (const kind of wanted) progressSet(account, kind, { state: 'none' });
      return;
    }
    for (const kind of wanted) {
      if (!turnedOn.includes(kind) && !DAV_OVER_OAUTH[link.provider][kind]) {
        progressSet(account, kind, { state: 'none' });
      }
    }
    return;
  }
  // A provider known by the server the account signed in to. Its calendar
  // and contacts servers take the same password (same provider, as with
  // Forward Email's above), so they are tried and turned on. Where it has
  // none, or they do not take the password, nothing is offered: there is
  // nothing for the user to set up.
  const provider = providerForHost(imapSettingsFor(account)?.host);
  if (provider && provider.dav !== undefined) {
    await Promise.all(
      wanted.map(async (kind) => {
        const url = provider.dav?.[kind]?.replace('{email}', encodeURIComponent(account));
        if (!url || !(await turnOnDavServer(account, kind, url))) {
          progressSet(account, kind, { state: 'none' });
        }
      }),
    );
    return;
  }
  const suggestion = await findDavServers(account).catch(() => null);
  await Promise.all(
    wanted.map(async (kind) => {
      const url = suggestion?.[kind];
      if (!url) {
        progressSet(account, kind, { state: 'missing' });
      } else if (suggestion.source === 'provider' && mailIsOnForwardEmail(account)) {
        await turnOnDavServer(account, kind, url);
      } else {
        progressSet(account, kind, { state: 'found', url });
      }
    }),
  );
}

// Accounts already given their provider's servers this way (or tried), so
// a server the user removed in Settings is not put back.
const KNOWN_DAV_TRIED = 'known_provider_dav_tried';
const knownDavTried = (): string[] => {
  try {
    const list = JSON.parse(Local.get(KNOWN_DAV_TRIED) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};

/**
 * For an account signed in before its provider's calendar and contacts
 * servers were known to the app (Gmail's contacts, iCloud, Fastmail, Yahoo),
 * try them once with the mail password, without the set-up card: those
 * accounts never had Contacts turned on, and nothing said why. Once per
 * account, ever. Resolves with the kinds turned on.
 */
export async function connectKnownProviderDav(account: string): Promise<DavKind[]> {
  const key = keyOf(account);
  const tried = knownDavTried();
  if (tried.includes(key)) return [];
  const imap = imapSettingsFor(account);
  const provider = providerForHost(imap?.host);
  if (!imap?.password || !provider?.dav) return [];
  Local.set(KNOWN_DAV_TRIED, JSON.stringify([...tried, key]));
  const turnedOn: DavKind[] = [];
  for (const kind of ['calendar', 'contacts'] as DavKind[]) {
    const url = provider.dav[kind]?.replace('{email}', encodeURIComponent(account));
    if (!url || storedDavServerFor(account, kind)) continue;
    try {
      const found = await testDavServer({ url, username: imap.username, password: imap.password });
      if (!found[kind === 'calendar' ? 'calendars' : 'contacts']) continue;
      if (saveDavServer(account, kind, { url: found.url || url, username: imap.username })) {
        turnedOn.push(kind);
      }
    } catch {
      // Not offered with this password: left as it was, as after sign-in.
    }
  }
  return turnedOn;
}

/**
 * Run after a sign-in to a custom server, without waiting on it. Resolves
 * when every part has settled; it never rejects.
 */
export async function finishAccountSetup(
  account: string,
  {
    suggestedSmtp,
    showCard = true,
  }: {
    suggestedSmtp?: Pick<SmtpSettings, 'host' | 'port' | 'security'> & { username?: string };
    /** False from Settings: a lookup there does not bring the closed card back. */
    showCard?: boolean;
  } = {},
): Promise<void> {
  if (!imapSettingsFor(account)) return;
  // A new sign-in shows the card again, even if it was closed before.
  const key = keyOf(account);
  const list = dismissedList();
  if (showCard && list.includes(key)) {
    Local.set(DISMISSED, JSON.stringify(list.filter((a) => a !== key)));
  }
  await Promise.all([
    finishSending(account, suggestedSmtp).catch(() => {
      progressSet(account, 'smtp', { state: 'missing' });
    }),
    finishCalendarsAndContacts(account).catch(() => {}),
  ]);
}
