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

import { writable } from 'svelte/store';
import { Local } from '../utils/storage';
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
    timer = setTimeout(
      () => resolve('The outgoing server did not answer in time.'),
      SMTP_CHECK_MAX_MS,
    );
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
      message: 'The settings could not be saved. Unlock the app and try again.',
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
      message: 'This account has no password to sign in with. Set the server up in Settings.',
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
            ? 'The server has no calendars for this account.'
            : 'The server has no address book for this account.',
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
      message: 'The settings could not be saved. Unlock the app and try again.',
    });
    return false;
  }
  progressSet(account, kind, { state: 'done', host });
  return true;
}

async function finishCalendarsAndContacts(account: string) {
  const wanted = (['calendar', 'contacts'] as DavKind[]).filter(
    (kind) => !storedDavServerFor(account, kind),
  );
  if (!wanted.length) return;
  for (const kind of wanted) progressSet(account, kind, { state: 'checking' });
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
