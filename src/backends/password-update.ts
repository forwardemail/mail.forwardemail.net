/**
 * Giving a custom-server account a new password, without signing out.
 *
 * Signing out throws away the account's local copy of its mail, so asking
 * the user to do that because their password changed (or an app password
 * was revoked) costs them a full download. This checks the new password
 * against the incoming server, saves it, and drops every connection that
 * still holds the old one.
 */

import { i18n } from '../utils/i18n';
import { Accounts } from '../utils/storage';
import { normalizeAccount } from '../utils/account-scope';
import { imapSettingsFor } from './imap-account';
import { clearPasswordRefusal, closeMailAccount, testImapSettings } from './imap-engine';
import { saveSmtpSettings, smtpSettingsFor } from './smtp-account';
import { closeSmtpAccount } from './smtp-engine';
import { closeDavAccount } from './dav-engine';

/**
 * Check `password` with the account's incoming server and save it. Throws the
 * engine's error (kind "auth" for a refused password) and saves nothing when
 * the server does not accept it.
 *
 * The outgoing server gets the new password too when it used the same one as
 * the incoming server, which is how it was set up after sign-in. Calendar and
 * contacts servers saved without a password of their own follow the incoming
 * one already; their open connections are closed so the next request uses it.
 */
export async function updateImapPassword(account: string, password: string): Promise<void> {
  const imap = imapSettingsFor(account);
  if (!imap) throw new Error(i18n.t('ui.utils.backends.noSavedSettingsPeriod'));
  if (imap.auth === 'xoauth2') throw new Error(i18n.t('ui.utils.backends.signsInThroughProvider'));
  if (!password) throw new Error(i18n.t('ui.utils.backends.enterPassword'));

  const next = { ...imap, password };
  await testImapSettings(next);

  const email = findRecordEmail(account);
  if (!email || !Accounts.setField(email, 'imap', next)) {
    throw new Error(i18n.t('ui.utils.backends.passwordNotSaved'));
  }
  const smtp = smtpSettingsFor(account);
  if (smtp && smtp.auth !== 'xoauth2' && smtp.password === imap.password) {
    saveSmtpSettings(account, { ...smtp, password });
  }

  clearPasswordRefusal(account);
  await Promise.all([
    closeMailAccount(account),
    closeSmtpAccount(account),
    closeDavAccount(account),
  ]);
}

/** The address as the account record spells it. */
function findRecordEmail(account: string): string | null {
  const wanted = normalizeAccount(account);
  const all = (Accounts.getAll() || []) as Array<{ email?: string }>;
  return all.find((a) => normalizeAccount(a?.email) === wanted)?.email || null;
}
