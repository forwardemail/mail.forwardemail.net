/**
 * The bridge to the Rust mail engine (src-tauri/src/mail).
 *
 * Rust issues a handle when an account signs in and every other command takes
 * that handle. The handle lives for the life of the app process, so it is
 * opened again after a restart, and after Rust forgets it.
 */

import { i18n } from '../utils/i18n';
import { writable } from 'svelte/store';
import {
  invokeAskingForLocal,
  invokeEngine,
  MailEngineError,
  onMailEngineReset,
} from './engine-bridge';
import { syncBackgroundAccounts } from './mail-background';
import { imapSettingsFor, type ImapSettings } from './imap-account';
import { forgetAccessToken, withCredentials } from './oauth';

export {
  invokeEngine,
  MailEngineError,
  mailEngineAvailable,
  onMailEngineReset,
  setMailEngineForTests,
} from './engine-bridge';

/** Check settings by signing in and out again. Nothing is kept. */
export function testImapSettings(imap: ImapSettings): Promise<void> {
  return invokeAskingForLocal<void>('mail_test', { imap });
}

const handles = new Map<string, Promise<string>>();
onMailEngineReset(() => {
  handles.clear();
  refusals.clear();
  passwordRefused.set({});
});

/**
 * Accounts whose server refused the saved password, by lower-cased address.
 *
 * Every failed sign-in counts against the account on the server, and many
 * parts of the app ask the engine on their own (the inbox watcher, the timer
 * that checks for mail, prefetching bodies, notifications). Without this,
 * each of them signed in again after a password change, every few seconds,
 * until the provider locked the account or a fail2ban rule blocked the
 * address. Once refused, nothing signs in again with that same password: the
 * account waits until the user gives a new one, or asks to try again.
 */
const refusals = new Map<string, { settings: string; message: string }>();

export interface PasswordRefusal {
  host: string;
  message: string;
}

/** What the mailbox shows: accounts waiting for a new password. */
export const passwordRefused = writable<Record<string, PasswordRefusal>>({});

const settingsKey = (imap: ImapSettings) =>
  JSON.stringify([imap.host, imap.port, imap.security, imap.username, imap.password]);

function noteRefusal(key: string, imap: ImapSettings, message: string) {
  refusals.set(key, { settings: settingsKey(imap), message });
  passwordRefused.update((all) => ({ ...all, [key]: { host: imap.host, message } }));
}

/** Let the account sign in again: after a new password, or when asked to try again. */
export function clearPasswordRefusal(account: string): void {
  const key = account.toLowerCase();
  if (!refusals.delete(key)) return;
  passwordRefused.update((all) => {
    const { [key]: _gone, ...rest } = all;
    return rest;
  });
}

function handleFor(account: string): Promise<string> {
  const key = account.toLowerCase();
  let pending = handles.get(key);
  if (!pending) {
    const imap = imapSettingsFor(account);
    if (!imap) {
      return Promise.reject(
        new MailEngineError('auth', i18n.t('ui.utils.backends.noSavedSettings')),
      );
    }
    const refused = refusals.get(key);
    if (refused) {
      // Settings saved since (a new password, another server) get one try.
      if (refused.settings === settingsKey(imap)) {
        return Promise.reject(new MailEngineError('auth', refused.message));
      }
      clearPasswordRefusal(account);
    }
    // An account signed in through its provider's page has no password: a
    // current access token goes in its place.
    pending = withCredentials(account, imap).then((settings) =>
      invokeEngine<string>('mail_open', { imap: settings }),
    );
    handles.set(key, pending);
    // Signed in, perhaps with a new password: the phone's own background
    // look is handed the accounts as they are now (mail-background.ts).
    void pending.then(syncBackgroundAccounts, () => {});
    // A failed sign-in is not kept as the handle, so the next call tries
    // again; a refused password is remembered so that nothing does.
    pending.catch((err) => {
      if (handles.get(key) === pending) handles.delete(key);
      // A token sign-in gets a new token and one more try in mailCommand;
      // only a refused password is held back here.
      if (err instanceof MailEngineError && err.kind === 'auth' && imap.auth !== 'xoauth2') {
        noteRefusal(key, imap, err.message);
      }
    });
  }
  return pending;
}

/** The engine's handle for an account, signing in first when needed. */
export const mailHandleFor = (account: string): Promise<string> => handleFor(account);

/** The account a handle was issued for, or null for one this page did not open. */
export async function accountForMailHandle(handle: string): Promise<string | null> {
  for (const [account, pending] of handles) {
    if ((await pending.catch(() => null)) === handle) return account;
  }
  return null;
}

/** Run an engine command as an account, signing in first when needed. */
export async function mailCommand<T>(
  account: string,
  cmd: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const key = account.toLowerCase();
  for (let attempt = 0; ; attempt += 1) {
    const pending = handleFor(account);
    try {
      const handle = await pending;
      return await invokeEngine<T>(cmd, { ...args, handle });
    } catch (err) {
      const kind = err instanceof MailEngineError ? err.kind : '';
      // Rust no longer knows the handle (the app process restarted under a
      // page that did not). Sign in again once.
      const stale = kind === 'handle';
      // An access token lasts about an hour. The server refuses an old one
      // the next time the connection is made: get a new one and sign in again.
      const imap = kind === 'auth' ? imapSettingsFor(account) : null;
      const expired = kind === 'auth' && imap?.auth === 'xoauth2';
      // The password worked when the account was opened, and the server
      // refused it on a later sign-in (it was changed elsewhere). The engine
      // keeps that refusal; remember it here too, so the mailbox asks for the
      // new password and nothing asks the engine with this handle again.
      if (kind === 'auth' && imap && !expired) {
        if (handles.get(key) === pending) handles.delete(key);
        noteRefusal(key, imap, (err as MailEngineError).message);
        throw err;
      }
      if ((!stale && !expired) || attempt > 0) throw err;
      if (expired) forgetAccessToken(account);
      if (handles.get(key) === pending) handles.delete(key);
    }
  }
}

/** Sign an account out of the engine, which drops its password from memory. */
export async function closeMailAccount(account: string): Promise<void> {
  const key = account.toLowerCase();
  const pending = handles.get(key);
  if (!pending) return;
  handles.delete(key);
  try {
    const handle = await pending;
    await invokeEngine<void>('mail_close', { handle });
  } catch {
    // Nothing to close.
  }
  // Signed out or given another password: the phone's background look must
  // not keep the old one.
  syncBackgroundAccounts();
}

/** Sign every account out of the engine. For when the app locks. */
export async function closeAllMailAccounts(): Promise<void> {
  await Promise.all([...handles.keys()].map((account) => closeMailAccount(account)));
}
