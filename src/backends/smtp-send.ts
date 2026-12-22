/**
 * Send a composed message through an account's own outgoing server, and keep
 * the copy for Sent.
 */

import { i18n } from '../utils/i18n';
import { buildMimeMessage, type BuiltMessage, type OutgoingEmail } from '../utils/mime-message';
import { MailEngineError } from './imap-engine';
import { smtpSend } from './smtp-engine';
import { smtpSettingsFor } from './smtp-account';
import { imapSettingsFor } from './imap-account';
import { getMailBackend } from './index';
import { ImapBackend } from './imap';
import { headerBytes, parseHeaderBlock } from './imap-mapping';

/** Build the message and hand it to the account's outgoing server. */
export async function sendThroughSmtp(
  account: string,
  email: OutgoingEmail,
): Promise<BuiltMessage> {
  let built: BuiltMessage;
  try {
    built = buildMimeMessage(email);
  } catch (err) {
    // Nothing a retry would change.
    throw new MailEngineError(
      'input',
      (err as Error)?.message || i18n.t('ui.utils.backends.messageNotBuilt'),
    );
  }
  try {
    await smtpSend(account, { from: built.from, recipients: built.recipients, raw: built.raw });
  } catch (err) {
    // The engine keeps addresses out of its messages; say which one here.
    // "recipient" is a refusal for good. "busy" with a recipient is one for
    // now (greylisting, a full mailbox), which the outbox tries again.
    if (err instanceof MailEngineError && typeof err.recipient === 'number') {
      const address = built.recipients[err.recipient];
      const forNow = err.kind === 'busy';
      if (address && (forNow || err.kind === 'recipient')) {
        throw new MailEngineError(
          err.kind,
          `The server ${forNow ? 'did not take' : 'refused'} ${address}${forNow ? ' for now' : ''}: ${err.message}`,
          err.recipient,
        );
      }
    }
    throw err;
  }
  return built;
}

// Gmail and Microsoft 365 (Exchange, Outlook.com) file everything sent
// through their servers in Sent themselves. A second copy from here would
// show every message twice. Exchange files its copy a moment after the send,
// so the search in appendSentCopy can miss it; these hosts skip the copy. That
// is their own Sent, so it only counts when the mailbox is there too.
const SERVERS_KEEP_SENT = [
  /(^|\.)(gmail\.com|googlemail\.com)$/i,
  /(^|\.)(office365\.com|outlook\.com)$/i,
];

export function serverKeepsSentCopy(account: string): boolean {
  const smtp = smtpSettingsFor(account);
  const imap = imapSettingsFor(account);
  return Boolean(
    smtp && imap && SERVERS_KEEP_SENT.some((host) => host.test(smtp.host) && host.test(imap.host)),
  );
}

/**
 * Save a sent message into the Sent folder of an account on a custom IMAP
 * server. `built` is the message as it was sent, when this app sent it.
 */
export async function appendSentCopy(
  account: string,
  folder: string,
  email: OutgoingEmail,
  built?: BuiltMessage | null,
): Promise<void> {
  if (serverKeepsSentCopy(account)) return;
  const backend = getMailBackend(account);
  if (!(backend instanceof ImapBackend)) {
    throw new Error(i18n.t('ui.utils.backends.notConnected'));
  }
  const message = built ?? buildMimeMessage(email);
  // Other servers that file their own copy do it before the send is
  // answered, so it is there to find by its Message-ID.
  if (await alreadyFiled(backend, folder, message.sentCopy)) return;
  await backend.appendMessage(folder, message.sentCopy, ['\\Seen']);
}

async function alreadyFiled(backend: ImapBackend, folder: string, raw: Uint8Array) {
  try {
    const { messageId } = await parseHeaderBlock(headerBytes(raw));
    return Boolean(messageId) && (await backend.hasMessageId(folder, messageId as string));
  } catch {
    // Not knowing is not a reason to lose the copy.
    return false;
  }
}

/**
 * Whether the app has to read Sent again after the outbox sent a message.
 * The Forward Email socket reports the new copy by itself. A custom IMAP
 * server is only watched for its inbox. Another account's Sent folder loads
 * fresh when the user switches to it, so only the one on screen counts.
 */
export function sentNeedsReadingAgain(
  sent: { sentAccount?: string | null; savedSent?: boolean } | null | undefined,
  activeAccount: string | null | undefined,
): boolean {
  const account = String(sent?.sentAccount || '').toLowerCase();
  if (!account || !sent?.savedSent) return false;
  if (account !== String(activeAccount || '').toLowerCase()) return false;
  return Boolean(imapSettingsFor(account));
}
