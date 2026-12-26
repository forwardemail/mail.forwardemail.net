import { db } from './db';
import { Local } from './storage';
import { isActiveAccount } from './account-scope.ts';
import { Remote, getRequestTimeout } from './remote';
import {
  accountRequestOptions,
  missingSenderMessage,
  resolveSenderAuth,
  senderRequestOptions,
} from './send-as';
import { writable } from 'svelte/store';
import { resolveSentFolderForAccount, saveSentCopy } from './sent-copy.js';
import { imapSettingsFor } from '../backends/imap-account';
import { MISSING_OUTGOING_SERVER, transportFor } from '../backends/smtp-account';
import { appendSentCopy, sendThroughSmtp } from '../backends/smtp-send';
import { warn } from './logger.ts';
import { isDemoMode, showDemoBlockedToast } from './demo-mode';
import { isOnline } from './network-status';
import { exponentialBackoff } from './backoff.js';
import { markOriginalAnswered } from './answered-flag.ts';
import { createMessageId, isEmailAlreadyExistsError } from './message-id.ts';
import { withNamedLock } from './sync-core.js';
import { getAuthHeaderForAccount } from './auth';

/**
 * Outbox Service
 *
 * Manages offline email sending with automatic retry and exponential backoff.
 *
 * Status flow: pending -> sending -> sent | failed
 *              scheduled -> sending -> sent | failed
 * On failure: retries with exponential backoff up to MAX_RETRIES
 * After MAX_RETRIES: status becomes 'failed' and requires manual retry
 *
 * Scheduled emails are handed to the server at schedule time (see
 * scheduleEmail): the API holds any message whose Date header is in the future
 * and releases it itself, so delivery does not depend on this client running.
 * The local row is then only a receipt used for display, cancellation and the
 * Sent copy. If the handoff cannot happen (offline, server error) the row falls
 * back to the older client-side behaviour of sending when the time arrives.
 */

// Configuration
const MAX_RETRIES = 5;
const BASE_BACKOFF_MS = 5000; // 5 seconds
const MAX_BACKOFF_MS = 5 * 60 * 1000; // 5 minutes
const OUTBOX_PREFIX = 'outbox_';

// How long to wait before asking the server again about a scheduled email it
// has accepted but not released yet.
const SERVER_SCHEDULE_RECHECK_MS = 60 * 1000;

/**
 * Longest lead time the API accepts for a future Date header. The server
 * rejects anything beyond this, so the composer checks it before we bother the
 * network.
 */
export const MAX_SCHEDULE_LEAD_MS = 30 * 24 * 60 * 60 * 1000;

const formatRfc3339 = (value) => {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
};

/**
 * Build the /v1/emails request body from a stored email payload.
 *
 * The Date header doubles as the delivery time: the API holds anything dated in
 * the future and releases it then, so sendAt goes out as `date`. Fields we
 * prefixed with an underscore are internal bookkeeping and must not leave the
 * client.
 */
function buildSendPayload(emailData, sendAt) {
  const payload = { ...emailData };
  delete payload._replyToMessageId;
  delete payload._replyToMessageFolder;
  delete payload._replyToAccount;
  if (sendAt) {
    const scheduledDate = formatRfc3339(sendAt);
    if (scheduledDate && !payload.date) payload.date = scheduledDate;
  }
  return payload;
}

/**
 * True when a failed request may still have been carried out: no answer came
 * back, or one from a proxy or a server that broke down on the way.
 */
export function mayHaveBeenAccepted(err) {
  const status = Number(err?.status) || 0;
  return err?.isClientTimeout === true || !status || status >= 500;
}

/**
 * Look for an email on the server by its Message-ID. The server only refuses
 * a repeat with the same Date as well, and it dates a normal send itself, so
 * an item marked `unconfirmed` is looked up before it is posted again.
 */
async function findAcceptedEmail(item, requestOptions) {
  const messageId = String(item?.emailData?.messageId || '').replace(/^<|>$/g, '');
  if (!messageId) return null;
  const emails = await Remote.request(
    'EmailStatus',
    {},
    {
      ...requestOptions,
      method: 'GET',
      bypassCircuit: true,
      pathOverride: `/v1/emails?sort=-created_at&q=${encodeURIComponent(messageId)}`,
    },
  );
  if (!Array.isArray(emails)) throw new Error('Could not check whether the email was sent');
  return emails.find((email) => String(email?.messageId || '').includes(messageId)) || null;
}

// Outbox state store
export const outboxCount = writable(0);
export const outboxProcessing = writable(false);

// Track if processor is running
let processorRunning = false;
// A call while a run is under way: the run read the queue before it, and an
// email queued since (the second of several spam reports) waited for the
// next interval. The run goes through the queue once more when it ends.
let processAgain = false;
let processorInterval = null;

function getAccount() {
  return Local.get('email') || 'default';
}

// Claiming an item for sending and cancelling it (Undo send) take turns per
// item, in this tab through the chain and across tabs through the Web Lock.
// The processor works from a list read before it started, so without this an
// item undone while the list was being worked through was still sent.
const itemLockChains = new Map();

function withOutboxItemLock(account, id, fn) {
  const key = `${account}\u0000${id}`;
  const locked = () => withNamedLock(`outbox-item:${key}`, fn);
  const run = (itemLockChains.get(key) || Promise.resolve()).then(locked, locked);
  const tail = run.then(
    () => {},
    () => {},
  );
  itemLockChains.set(key, tail);
  tail.then(() => {
    if (itemLockChains.get(key) === tail) itemLockChains.delete(key);
  });
  return run;
}

const CLAIMABLE = new Set(['pending', 'scheduled']);

/**
 * How an item authenticates (see resolveSenderAuth in send-as.ts).
 *
 * An item lives in the outbox of the account it was composed in, but may go
 * out as another account signed in on this device, or as an address on a
 * domain with a saved catch-all password (both picked in the compose From
 * menu). The API only accepts a From address with that alias's own
 * credentials or the catch-all password, so the send uses them. Null when
 * they are unavailable: signed out, removed, or locked behind App Lock.
 */
function senderFor(item) {
  return resolveSenderAuth(item?.sendAs, item?.account || getAccount());
}

/** A catch-all login can only send, so it cannot look for an earlier attempt. */
function canLookUpSend(item) {
  return senderFor(item)?.kind !== 'catchall';
}

/**
 * What becomes of an item when it is not known whether its send went through:
 * it waits for the user, and Retry looks it up on the server first. With a
 * catch-all login the message is all there is to go by.
 */
function unansweredSend(item) {
  return {
    status: 'failed',
    unconfirmed: canLookUpSend(item),
    lastError: UNCONFIRMED_SEND_MESSAGE,
  };
}

function requestOptionsFor(item) {
  const sender = senderFor(item);
  return sender ? senderRequestOptions(sender) : null;
}

/**
 * The account a queued item goes out as, and so whose server sends it: the
 * Forward Email API, or that account's own outgoing server
 * (src/backends/smtp-account.ts).
 */
function sendingAccountFor(item) {
  return item?.sendAs || item?.account || getAccount();
}

function transportForItem(item) {
  return transportFor(sendingAccountFor(item));
}

/** True for an address that would send with a catch-all password. */
function sendsWithCatchall(sendAs, account) {
  return resolveSenderAuth(sendAs, account)?.kind === 'catchall';
}

/**
 * Calculate exponential backoff delay (shared formula — see ./backoff.js)
 */
function calculateBackoff(retryCount) {
  return exponentialBackoff(retryCount, { baseMs: BASE_BACKOFF_MS, maxMs: MAX_BACKOFF_MS });
}

/**
 * Queue an email for sending
 * @param {Object} emailData - Email payload (from, to, cc, bcc, subject, html/text, attachments)
 * @param {Object} [options] - Queue options
 * @param {boolean} [options.skipProcess] - Skip immediate processing
 * @param {number} [options.sendAt] - Timestamp for scheduled send (optional)
 * @param {number} [options.holdUntil] - Undo-send: keep the row until this time, then send it as a normal message (no future Date header)
 * @param {boolean} [options.undoHold] - This row is an undo-send hold
 * @param {string} [options.id] - Stable id, so the pending-send queue and this row match
 * @param {string} [options.account] - Account that owns the row (default: the active one)
 * @param {string} [options.serverId] - Server ID for scheduled emails already submitted to server
 * @param {boolean} [options.serverScheduled] - The server already holds this email and will send it
 * @param {boolean} [options.unconfirmed] - An earlier attempt got no answer; the server may have it
 * @param {boolean} [options.timedOut] - That attempt ran out of time: keep it for the user to retry
 * @param {string|null} [options.sendAs] - Address whose login sends it
 * @param {string|null} [options.draftId] - Draft kept for this message
 * @param {string|null} [options.serverDraftId] - Its copy on the server
 * @param {string|null} [options.sourceMessageId] - Message the draft was opened from
 * @returns {Promise<any>} The queued outbox record
 */
export async function queueEmail(emailData, options = {}) {
  // Block sending in demo mode
  if (isDemoMode()) {
    showDemoBlockedToast('send email');
    const err = new Error('Demo mode: sending is disabled');
    err.isDemo = true;
    throw err;
  }

  const account = options.account || getAccount();
  const {
    skipProcess = false,
    sendAt = null,
    holdUntil = null,
    undoHold = false,
    serverId = null,
    serverScheduled = false,
    unconfirmed = false,
    timedOut = false,
    sendAs = null,
    draftId = null,
    serverDraftId = null,
    sourceMessageId = null,
    quiet = false,
  } = options || {};
  const id =
    typeof options.id === 'string' && /^outbox_[A-Za-z0-9_]+$/.test(options.id)
      ? options.id
      : `${OUTBOX_PREFIX}${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const now = Date.now();

  // Undo-send holds the message on this device until the window ends, then
  // posts it as a normal send. sendAt is a server-side schedule (the API
  // delays anything with a future Date) and must not be set for a hold —
  // a late timer would otherwise ask the server to delay the message again.
  const holdAt = Number(holdUntil) || 0;
  const isHeld = Boolean(undoHold) || holdAt > now;
  const isScheduled = !isHeld && sendAt && sendAt > now;

  const record = {
    id,
    account,
    status: isScheduled ? 'scheduled' : 'pending',
    retryCount: 0,
    // The server may still be working on an attempt that got no answer, and
    // would not list it yet.
    nextRetryAt: isScheduled
      ? sendAt
      : isHeld && holdAt > now
        ? holdAt
        : unconfirmed
          ? now + calculateBackoff(0)
          : now,
    sendAt: isHeld ? null : sendAt || null,
    undoHold: isHeld,
    draftId: draftId || null,
    serverDraftId: serverDraftId || null,
    sourceMessageId: sourceMessageId || null,
    // Sent on the user's behalf by another action, which says so itself (a
    // spam report): no "Message sent" of its own.
    quiet: Boolean(quiet),
    serverId: serverId || null, // Store server ID for scheduled emails
    // True once the server has accepted the email and owns its delivery. This
    // must never be re-sent, so it is tracked separately from serverId, which
    // we might not get back.
    serverScheduled: Boolean(serverScheduled),
    unconfirmed: Boolean(unconfirmed),
    // Another signed-in account to send as; null sends as the outbox owner.
    sendAs: sendAs && sendAs !== account ? sendAs : null,
    lastError: null,
    // Every attempt carries the same Message-ID, so it can be found again.
    emailData:
      emailData.messageId || emailData.raw
        ? emailData
        : { ...emailData, messageId: createMessageId(emailData.from) },
    createdAt: now,
    updatedAt: now,
  };

  if (timedOut) Object.assign(record, unansweredSend(record));

  await db.outbox.put(record);
  await updateOutboxCount();

  // Only trigger immediate processing if not scheduled, not held, and online
  if (!skipProcess && !isScheduled && !isHeld && !unconfirmed && !timedOut && isOnline()) {
    processOutbox();
  }

  return record;
}

/**
 * Schedule an email for delivery at a future time.
 *
 * The API holds any message whose Date header is in the future and releases it
 * on its own schedule, so we hand the email over immediately instead of
 * keeping it here and racing a timer. That is what makes a scheduled send
 * arrive on time even when the app is closed or the phone is asleep.
 *
 * The local outbox row is kept as a receipt: it drives the Outbox list, carries
 * the server id so the send can be cancelled, and saves the Sent copy once the
 * server confirms delivery.
 *
 * When the handover cannot happen (offline, server error) we keep the email
 * locally with the old client-side behaviour rather than lose it.
 *
 * @param {Object} emailData - Email payload from the composer
 * @param {number} sendAt - Delivery time in ms since epoch
 * @returns {Promise<{record: Object, serverScheduled: boolean, error?: string}>}
 */
export async function scheduleEmail(emailData, sendAt, { sendAs = null } = {}) {
  if (isDemoMode()) {
    showDemoBlockedToast('schedule email');
    const err = new Error('Demo mode: sending is disabled');
    err.isDemo = true;
    throw err;
  }

  const scheduledDate = formatRfc3339(sendAt);
  if (!scheduledDate) throw new Error('Invalid schedule time');
  // Read once: the user can switch accounts while the server answers, and the
  // row must stay with the account whose login can look it up and cancel it.
  const account = getAccount();

  // A catch-all login can only send: it cannot read the scheduled email back
  // or cancel it, so it stays here and sends at its time while the app runs.
  // An account with its own outgoing server has nothing to hold the message
  // for it either: an SMTP server sends what it is given straight away.
  if (
    !isOnline() ||
    sendsWithCatchall(sendAs, account) ||
    transportFor(sendAs || account) !== 'forwardemail'
  ) {
    return {
      record: await queueEmail(emailData, { account, sendAt, sendAs }),
      serverScheduled: false,
    };
  }

  const requestOptions = requestOptionsFor({ sendAs, account });
  if (!requestOptions) throw new Error(missingSenderMessage(sendAs));

  try {
    const payload = buildSendPayload(emailData, sendAt);
    const response = await Remote.request('Emails', payload, {
      ...requestOptions,
      method: 'POST',
    });
    // The email is on the server now. Even if the response was not what we
    // expected, record that it is out of our hands — sending it again would
    // deliver a duplicate, which is worse than an entry we cannot cancel.
    const record = await queueEmail(emailData, {
      account,
      sendAt,
      serverId: response?.id || null,
      serverScheduled: true,
      skipProcess: true,
      sendAs,
    });
    if (!response?.id) {
      warn('[Outbox] Scheduled email accepted without an id; it cannot be cancelled from here');
    }
    return { record, serverScheduled: true };
  } catch (err) {
    warn('[Outbox] Could not schedule on the server, falling back to local scheduling', err);
    return {
      record: await queueEmail(emailData, {
        account,
        sendAt,
        sendAs,
        unconfirmed: mayHaveBeenAccepted(err),
      }),
      serverScheduled: false,
      error: err?.message || 'Scheduling failed',
    };
  }
}

/**
 * Get all outbox items for current account
 * @param {Object} options - Filter options
 * @returns {Promise<Array>} Array of outbox records
 */
export async function listOutbox(options = {}) {
  const account = getAccount();
  let query = db.outbox.where('[account+id]').between([account, ''], [account, '\uffff']);

  const items = await query.toArray();

  // Filter by status if specified
  if (options.status) {
    return items.filter((item) => item.status === options.status);
  }

  // Sort by createdAt descending (newest first)
  return items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/**
 * Get pending items ready to retry (includes scheduled emails whose time has arrived)
 */
export async function getPendingOutbox() {
  const account = getAccount();
  const now = Date.now();

  const items = await db.outbox
    .where('[account+id]')
    .between([account, ''], [account, '\uffff'])
    .toArray();

  return items
    .filter((item) => {
      // Include pending items ready for retry
      if (item.status === 'pending' && (item.nextRetryAt || 0) <= now) {
        return true;
      }
      // Include scheduled items whose time has come. nextRetryAt is set to
      // sendAt when queued, and pushed forward while the server still has the
      // email queued, so this also paces the status re-checks.
      if (item.status === 'scheduled' && item.sendAt && item.sendAt <= now) {
        return (item.nextRetryAt || 0) <= now;
      }
      return false;
    })
    .sort((a, b) => (a.nextRetryAt || a.sendAt || 0) - (b.nextRetryAt || b.sendAt || 0));
}

/**
 * Get a single outbox item
 */
export async function getOutboxItem(id, account = getAccount()) {
  return db.outbox.get([account, id]);
}

/**
 * Send one undo-send hold now, even if its window has not been reached yet
 * (quit) and even if another account is on screen. Clears sendAt so the
 * request is not given a future Date the API would hold again.
 *
 * @returns {Promise<{ok: boolean, error?: string, permanent?: boolean, deferred?: boolean, missing?: boolean, retryInMs?: number}>}
 */
export async function commitHeldSend(account, id) {
  const owner = account || getAccount();
  // Read and released under the item lock, the one a claim and Undo take.
  // The status is never written back to pending here: doing that outside the
  // lock put an item another tab or the processor had just claimed back up
  // for a second claim, and the message was posted twice.
  const item = await withOutboxItemLock(owner, id, async () => {
    const current = await db.outbox.get([owner, id]);
    if (!current) return null;
    const now = Date.now();
    // A send that a quit or a crash cut off. The processor only recovers
    // these for the account on screen, and this one may belong to another.
    if (
      current.status === 'sending' &&
      (current.updatedAt || 0) <= now - getStaleSendingMs(current)
    ) {
      const failed = { ...unansweredSend(current), updatedAt: now };
      await db.outbox.update([owner, id], failed);
      return { ...current, ...failed };
    }
    if (!CLAIMABLE.has(current.status)) return current;
    const due = {
      nextRetryAt: now,
      sendAt: current.undoHold ? null : current.sendAt || null,
      updatedAt: now,
    };
    await db.outbox.update([owner, id], due);
    return { ...current, ...due };
  });
  if (!item) {
    return { ok: false, missing: true, permanent: true, error: 'Pending message is gone' };
  }
  if (item.status === 'sent') return { ok: true };
  if (item.status === 'failed') {
    return { ok: false, permanent: true, error: item.lastError || 'Send failed' };
  }
  if (item.status === 'sending') {
    return { ok: false, deferred: true, error: 'Send already in progress', retryInMs: 5_000 };
  }

  const result = await sendOutboxItem(item);
  if (result.success) return { ok: true };
  if (result.deferred) {
    return { ok: false, deferred: true, error: result.error, retryInMs: 5_000 };
  }
  const after = await db.outbox.get([owner, id]);
  if (after?.status === 'failed') {
    return { ok: false, permanent: true, error: after.lastError || result.error || 'Send failed' };
  }
  const retryIn = Math.max(0, (after?.nextRetryAt || 0) - Date.now());
  return {
    ok: false,
    error: result.error || after?.lastError || 'Send failed',
    retryInMs: retryIn || 15_000,
  };
}

/**
 * Update outbox count store (counts pending + scheduled items)
 */
async function updateOutboxCount() {
  try {
    const items = await listOutbox();
    // Count pending + scheduled (active items that haven't been sent yet)
    const activeCount = items.filter(
      (i) => i.status === 'pending' || i.status === 'scheduled',
    ).length;
    outboxCount.set(activeCount);
  } catch (err) {
    warn('[OutboxService] Failed to update count:', err);
  }
}

/**
 * Save a copy of sent message to Sent folder (client-side workaround)
 * Similar to saveSentCopy in Compose.svelte
 */
async function saveSentCopyToFolder(emailPayload, account, requestOptions = {}, built = null) {
  const target = account || getAccount();
  // An account on a custom IMAP server keeps its Sent copy on that server.
  // `built` is the message exactly as it was sent, when it went out by SMTP.
  if (imapSettingsFor(target)) {
    const folder = await resolveSentFolderForAccount(target);
    await appendSentCopy(target, folder, emailPayload, built);
    return null;
  }
  return saveSentCopy(emailPayload, target, null, null, requestOptions);
}

/**
 * True once the server has taken ownership of an email's delivery. Such an item
 * must never be POSTed again — that would deliver a duplicate.
 */
function isServerScheduled(item) {
  return Boolean(item?.serverScheduled || item?.serverId);
}

/**
 * Everything that has to happen locally once an email has actually gone out:
 * file the Sent copy, and flag the message it was a reply to.
 */
async function recordSentSideEffects(item, account, requestOptions, built = null) {
  // Save copy to Sent folder (client-side workaround). Skipped when the
  // payload opts out, e.g. spam reports that would put spam back in Sent.
  // The copy belongs in the Sent folder of the account it went out as. A
  // catch-all address has no mailbox (and its login cannot open one), so its
  // copy goes to the Sent folder of the account it was composed in.
  if (item.emailData?.save_sent !== false) {
    try {
      if (transportForItem(item) !== 'forwardemail') {
        // Sent through the sending account's own server: the copy is that
        // account's. On a custom IMAP server it goes to that server. A
        // Forward Email account with its own outgoing server files it
        // through the API with its own login: with none given, the request
        // would use whichever account is on screen by now, and the copy
        // landed in that account's Sent folder.
        const sending = sendingAccountFor(item);
        let options = {};
        if (!imapSettingsFor(sending)) {
          const authHeader = getAuthHeaderForAccount(sending);
          if (!authHeader) throw new Error(missingSenderMessage(sending));
          options = { authHeader };
        }
        await saveSentCopyToFolder(item.emailData, sending, options, built);
      } else {
        const sender = senderFor(item);
        if (!sender) throw new Error(missingSenderMessage(item.sendAs));
        if (sender.kind === 'account') {
          await saveSentCopyToFolder(item.emailData, item.sendAs, senderRequestOptions(sender));
        } else if (sender.kind === 'active' && requestOptions?.authHeader) {
          // The active session may be a different account. File the copy with
          // the credentials the message was actually sent with.
          await saveSentCopyToFolder(item.emailData, account, requestOptions);
        } else {
          await saveSentCopyToFolder(item.emailData, account);
        }
      }
    } catch (sentErr) {
      console.error('[Outbox] Failed to save sent copy:', sentErr);
      // Don't fail the overall send if saving to Sent fails
    }
  }

  // Mark original message as \Answered if this was a reply. Not awaited: the
  // message is sent, and a slow or failing flag change must not hold the
  // outbox row in 'sending' (it retries through the mutation queue).
  // The message answered need not be in the account whose outbox this is.
  void markOriginalAnswered(item.emailData?._replyToMessageId, {
    account: item.emailData?._replyToAccount || account,
  });
}

/**
 * Flip an outbox row to sent and tell the app about it.
 */
async function markOutboxSent(item, account) {
  await db.outbox.update([account, item.id], {
    status: 'sent',
    lastError: null,
    updatedAt: Date.now(),
  });

  try {
    window.dispatchEvent(
      new CustomEvent('outbox-sent', {
        detail: {
          id: item.id,
          account,
          subject: item?.emailData?.subject || '(No subject)',
          draftId: item.draftId || null,
          serverDraftId: item.serverDraftId || null,
          sourceMessageId: item.sourceMessageId || null,
          quiet: Boolean(item.quiet),
          // Whose Sent folder the copy went to. A custom mail server sends no
          // event for it, so the main window reads that folder again.
          sentAccount: sendingAccountFor(item),
          savedSent: item?.emailData?.save_sent !== false,
        },
      }),
    );
  } catch (err) {
    warn('[Outbox] Failed to dispatch send notification', err);
  }
}

// Server-side statuses meaning the message has left the outbound queue.
const SERVER_STATUS_DELIVERED = new Set(['sent', 'partially_sent']);
// Still waiting its turn, so there is nothing to conclude yet.
const SERVER_STATUS_WAITING = new Set(['pending', 'queued', 'deferred']);

/**
 * Reconcile a scheduled email whose delivery the server owns.
 *
 * Its send time has passed, so ask what actually became of it instead of
 * assuming success. Anything still queued is left alone and re-checked later; a
 * bounce or rejection is surfaced as a failure the user can act on.
 */
async function settleServerScheduledItem(item, account) {
  const now = Date.now();

  // With no id there is nothing to ask about. The server has the email and its
  // time has passed, so take it as delivered.
  if (!item.serverId) {
    await recordSentSideEffects(item, account);
    await markOutboxSent(item, account);
    return { success: true };
  }

  let status = null;
  try {
    const requestOptions = requestOptionsFor(item);
    if (!requestOptions) throw new Error(missingSenderMessage(item.sendAs));
    const email = await Remote.request(
      'EmailStatus',
      {},
      {
        ...accountRequestOptions(account, requestOptions),
        method: 'GET',
        pathOverride: `/v1/emails/${encodeURIComponent(item.serverId)}`,
      },
    );
    status = email?.status || null;
  } catch (err) {
    // A 404 after the send time means the record is gone — delivered and pruned,
    // or cancelled from somewhere else. Either way there is nothing to wait for.
    if (err?.status !== 404) {
      warn('[Outbox] Could not read scheduled email status', err);
      await db.outbox.update([account, item.id], {
        nextRetryAt: now + SERVER_SCHEDULE_RECHECK_MS,
        updatedAt: now,
      });
      return { success: false, deferred: true, error: 'Scheduled email status unavailable' };
    }
  }

  if (status && SERVER_STATUS_WAITING.has(status)) {
    await db.outbox.update([account, item.id], {
      nextRetryAt: now + SERVER_SCHEDULE_RECHECK_MS,
      updatedAt: now,
    });
    return { success: false, deferred: true, error: `Scheduled email is ${status}` };
  }

  if (status && !SERVER_STATUS_DELIVERED.has(status)) {
    // Bounced or rejected: that server record is finished and will never send.
    // Drop the ownership marks so a manual retry sends a fresh copy.
    await db.outbox.update([account, item.id], {
      status: 'failed',
      serverScheduled: false,
      serverId: null,
      // The server refuses a second email with the Message-ID of the first
      emailData: { ...item.emailData, messageId: createMessageId(item.emailData?.from) },
      lastError: `Delivery ${status}`,
      updatedAt: now,
    });
    return { success: false, error: `Delivery ${status}` };
  }

  await recordSentSideEffects(item, account);
  await markOutboxSent(item, account);
  return { success: true };
}

/**
 * Send a single email from outbox
 * @returns {Promise<{success: boolean, error?: string}>}
 */
async function sendOutboxItem(queuedItem) {
  let item = queuedItem;
  // Bind to the account that OWNS this item, not to whatever is active now.
  // processOutbox awaits a network send plus a 500ms pause between items, so
  // the user can switch accounts mid-drain. Reading the active account here
  // meant the rest of this function operated on the wrong one: the outbox
  // status writes silently missed their compound key (leaving the item stuck
  // in 'sending' forever), the email went out over the newly active account's
  // session, and the Sent copy was filed into that account's Sent folder.
  const account = item?.account || getAccount();
  const now = Date.now();

  // Sending authenticates as the active session, so an item belonging to
  // another account cannot be sent right now. Leave it queued rather than
  // sending it as somebody else — it drains when that account is active again.
  // An undo-send hold is the exception: switching accounts must not drop it,
  // and the owner's own credentials are used instead of the session.
  const transport = transportForItem(item);
  let requestOptions = transport === 'smtp' ? {} : requestOptionsFor(item);
  if (!isActiveAccount(account)) {
    if (!item?.undoHold) {
      return { success: false, deferred: true, error: 'Account not active' };
    }
    if (transport === 'forwardemail') {
      const header = requestOptions?.authHeader || getAuthHeaderForAccount(account);
      if (!header) {
        return { success: false, deferred: true, error: 'Account not active' };
      }
      requestOptions = { authHeader: header };
    }
  }

  // Sending as another signed-in account, or with a catch-all password, needs
  // those credentials. Without them (App Lock, signed out, password removed)
  // wait rather than fail: unlocking or saving the password brings them back.
  //
  // An account with its own outgoing server sends through that instead, with
  // the password saved with the server.
  if (transport === 'none') {
    // An account on a custom IMAP server with no outgoing server. Retrying
    // cannot help; saving one in Settings and pressing Retry does.
    const message = MISSING_OUTGOING_SERVER(sendingAccountFor(item));
    await db.outbox.update([account, item.id], {
      status: 'failed',
      lastError: message,
      updatedAt: now,
    });
    return { success: false, error: message };
  }
  if (!requestOptions) {
    await db.outbox.update([account, item.id], {
      lastError: missingSenderMessage(item.sendAs),
      nextRetryAt: now + MAX_BACKOFF_MS,
      updatedAt: now,
    });
    return { success: false, deferred: true, error: missingSenderMessage(item.sendAs) };
  }

  // The server already holds this one and sends it on its own schedule, so all
  // that is left is to find out what it did with it.
  if (isServerScheduled(item) && item.sendAt && item.sendAt <= now) {
    return settleServerScheduledItem(item, account);
  }

  // Stop and let the user check rather than risk sending it twice.
  const canLookUp = canLookUpSend(item);
  if (item.unconfirmed && transport === 'forwardemail' && !canLookUp) {
    await db.outbox.update([account, item.id], {
      status: 'failed',
      unconfirmed: false,
      lastError: UNCONFIRMED_SEND_MESSAGE,
      updatedAt: now,
    });
    return { success: false, error: UNCONFIRMED_SEND_MESSAGE };
  }

  // Claim it: only an item still waiting to go out is marked sending. One
  // undone or already sent since the list was read is left alone.
  const claimed = await withOutboxItemLock(account, item.id, async () => {
    const current = await db.outbox.get([account, item.id]);
    if (!current || !CLAIMABLE.has(current.status)) return null;
    await db.outbox.update([account, item.id], {
      status: 'sending',
      updatedAt: Date.now(),
    });
    return current;
  });
  if (!claimed) {
    return { success: false, deferred: true, error: 'No longer queued' };
  }
  item = claimed;

  try {
    const accepted =
      item.unconfirmed && transport === 'forwardemail'
        ? await findAcceptedEmail(item, accountRequestOptions(account, requestOptions))
        : null;
    if (accepted && item.sendAt) {
      const owned = {
        status: 'scheduled',
        serverId: accepted.id,
        serverScheduled: true,
        unconfirmed: false,
      };
      await db.outbox.update([account, item.id], { ...owned, updatedAt: Date.now() });
      return settleServerScheduledItem({ ...item, ...owned }, account);
    }

    const payload = buildSendPayload(item.emailData, item.sendAt);

    let built = null;
    if (accepted) {
      // It went out with an earlier attempt: only finish it here.
    } else if (transport === 'smtp') {
      // The Date header is the moment it is sent. A date held for a scheduled
      // send is only how the API is told when; here the outbox did the waiting.
      built = await sendThroughSmtp(sendingAccountFor(item), { ...payload, date: undefined });
    } else {
      await Remote.request('Emails', payload, {
        ...accountRequestOptions(account, requestOptions),
        method: 'POST',
      });
    }

    await recordSentSideEffects(
      item,
      account,
      requestOptions?.authHeader ? requestOptions : undefined,
      built,
    );
    await markOutboxSent(item, account);

    return { success: true };
  } catch (err) {
    const errorMessage = err.message || 'Send failed';
    const newRetryCount = (item.retryCount || 0) + 1;
    const status = Number(err?.status) || 0;
    const unconfirmed = canLookUp
      ? Boolean(item.unconfirmed) || mayHaveBeenAccepted(err)
      : mayHaveBeenAccepted(err) && err?.isClientTimeout !== true;

    // Gave up waiting for the server's answer: the message may well have been
    // accepted. Resending automatically is how people end up sending the same
    // email twice, so stop and let the user check Sent before retrying.
    if (err?.isClientTimeout === true) {
      await db.outbox.update([account, item.id], {
        status: 'failed',
        retryCount: newRetryCount,
        unconfirmed,
        lastError: UNCONFIRMED_SEND_MESSAGE,
        updatedAt: Date.now(),
      });
      return { success: false, error: UNCONFIRMED_SEND_MESSAGE };
    }

    // The server already has this exact email (same Message-ID, Date and
    // envelope) from an earlier attempt whose answer never reached us. It went
    // out, so finish the send instead of reporting a failure.
    if (isEmailAlreadyExistsError(err)) {
      await recordSentSideEffects(
        item,
        account,
        requestOptions?.authHeader ? requestOptions : undefined,
      );
      await markOutboxSent(item, account);
      return { success: true };
    }

    // The server rejected the message itself (bad recipient, too large, ...).
    // Retrying the identical request cannot succeed.
    if (isPermanentSendError(status)) {
      await db.outbox.update([account, item.id], {
        status: 'failed',
        retryCount: newRetryCount,
        unconfirmed,
        lastError: errorMessage,
        updatedAt: Date.now(),
      });
      return { success: false, error: errorMessage };
    }

    if (newRetryCount >= MAX_RETRIES) {
      // Max retries reached - mark as failed
      await db.outbox.update([account, item.id], {
        status: 'failed',
        retryCount: newRetryCount,
        unconfirmed,
        lastError: errorMessage,
        updatedAt: Date.now(),
      });
    } else {
      // Schedule retry with backoff
      const backoff = calculateBackoff(newRetryCount);
      await db.outbox.update([account, item.id], {
        status: 'pending',
        retryCount: newRetryCount,
        unconfirmed,
        nextRetryAt: Date.now() + backoff,
        lastError: errorMessage,
        updatedAt: Date.now(),
      });
    }

    return { success: false, error: errorMessage };
  }
}

export const UNCONFIRMED_SEND_MESSAGE =
  'The server did not confirm this message in time. It may have been sent; check Sent before retrying.';

// Longer than the send request timeout plus margin, so an item another tab is
// still sending is not mistaken for an abandoned one (a larger message is
// given longer to send, see `getRequestTimeout`)
const STALE_SENDING_MARGIN_MS = 90 * 1000;
// An SMTP send has no single timeout: connecting, handing the message over
// and waiting for the server to accept it each have their own, and a server
// may scan a large message for minutes before it answers. The engine allows
// ten minutes for the upload and ten for that answer (smtp.rs).
const SMTP_SEND_MAX_MS = 25 * 60 * 1000;
const getStaleSendingMs = (item) =>
  (transportForItem(item) === 'forwardemail'
    ? getRequestTimeout('Emails', item?.emailData)
    : SMTP_SEND_MAX_MS) + STALE_SENDING_MARGIN_MS;

/**
 * 4xx responses that mean the request itself is unacceptable. Auth failures,
 * timeouts and rate limits are not in this set: those can succeed later.
 */
function isPermanentSendError(status) {
  return status >= 400 && status < 500 && ![401, 403, 408, 425, 429].includes(status);
}

/**
 * Items left in 'sending' by a send that never finished: the app was killed
 * or the page reloaded mid-request (routine on iOS). Nothing ever picked them
 * up again, so they sat in the outbox as "sending" forever. Whether the server
 * got them is unknown, so they are surfaced as failed rather than resent.
 */
async function recoverInterruptedSends() {
  const account = getAccount();
  const now = Date.now();
  try {
    const items = await db.outbox
      .where('[account+id]')
      .between([account, ''], [account, '\uffff'])
      .toArray();
    const stale = items.filter(
      (item) => item.status === 'sending' && (item.updatedAt || 0) <= now - getStaleSendingMs(item),
    );
    for (const item of stale) {
      await db.outbox.update([account, item.id], {
        ...unansweredSend(item),
        updatedAt: Date.now(),
      });
    }
    return stale.length;
  } catch (err) {
    console.warn('[OutboxService] Could not recover interrupted sends:', err);
    return 0;
  }
}

/**
 * Process all pending outbox items
 */
export async function processOutbox() {
  if (!isOnline()) {
    return { processed: 0, sent: 0, failed: 0 };
  }

  if (processorRunning) {
    processAgain = true;
    return { processed: 0, sent: 0, failed: 0, skipped: true };
  }

  processorRunning = true;
  outboxProcessing.set(true);

  const results = { processed: 0, sent: 0, failed: 0 };

  try {
    await recoverInterruptedSends();
    const pending = await getPendingOutbox();

    for (const item of pending) {
      // Check if still online before each send
      if (!isOnline()) {
        break;
      }

      try {
        results.processed++;
        const result = await sendOutboxItem(item);

        if (result.success) {
          results.sent++;
        } else if (result.deferred) {
          // Its account stopped being active mid-drain. Not a failure: no
          // retry count was spent and the item is untouched.
          results.processed--;
        } else {
          results.failed++;
        }
      } catch (err) {
        // Individual item failure shouldn't stop processing other items
        console.error('[OutboxService] Failed to process item:', item.id, err);
        results.failed++;
      }

      // Small delay between sends to avoid overwhelming the server
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  } catch (err) {
    console.error('[OutboxService] Process error:', err);
  } finally {
    processorRunning = false;
    outboxProcessing.set(false);
    await updateOutboxCount();
  }

  if (processAgain) {
    processAgain = false;
    void processOutbox();
  }

  return results;
}

/**
 * Manually retry a specific failed item
 */
export async function retryOutboxItem(id) {
  const account = getAccount();
  const item = await db.outbox.get([account, id]);

  if (!item) {
    return { success: false, error: 'Item not found' };
  }

  // Reset for retry
  await db.outbox.update([account, id], {
    status: 'pending',
    retryCount: 0,
    nextRetryAt: Date.now(),
    lastError: null,
    updatedAt: Date.now(),
  });

  await updateOutboxCount();

  // Trigger processing
  if (isOnline()) {
    return processOutbox();
  }

  return { success: true, queued: true };
}

/**
 * Retry all failed items
 */
export async function retryAllFailed() {
  const account = getAccount();
  const failed = await listOutbox({ status: 'failed' });

  for (const item of failed) {
    await db.outbox.update([account, item.id], {
      status: 'pending',
      retryCount: 0,
      nextRetryAt: Date.now(),
      lastError: null,
      updatedAt: Date.now(),
    });
  }

  await updateOutboxCount();

  if (isOnline()) {
    return processOutbox();
  }

  return { queued: failed.length };
}

/**
 * Undo a send that is still waiting in the outbox. Takes the item away only
 * if the processor has not claimed it, so a message is never both reopened
 * in the composer and sent.
 *
 * @param {string} id - Outbox item ID
 * @param {Object} [options]
 * @param {string} [options.account] - the outbox it was queued in (default: active)
 * @returns {Promise<{cancelled: boolean, item: Object|null}>}
 */
export async function cancelQueuedSend(id, { account: forAccount } = {}) {
  const account = forAccount || getAccount();
  const result = await withOutboxItemLock(account, id, async () => {
    const item = await db.outbox.get([account, id]);
    if (!item || !CLAIMABLE.has(item.status)) return { cancelled: false, item: item || null };
    await db.outbox.delete([account, id]);
    return { cancelled: true, item };
  });
  await updateOutboxCount();
  return result;
}

/**
 * Delete an outbox item (sent or failed)
 */
export async function deleteOutboxItem(id) {
  const account = getAccount();
  await db.outbox.delete([account, id]);
  await updateOutboxCount();
}

/**
 * Cancel a scheduled email
 * Deletes from server (if submitted) and removes from local outbox
 * @param {string} id - Outbox item ID
 * @returns {Promise<{success: boolean, error?: string}>}
 */
export async function cancelScheduledEmail(id) {
  const account = getAccount();
  const item = await db.outbox.get([account, id]);

  if (!item) {
    return { success: false, error: 'Item not found' };
  }

  // If the email has a server ID, it was submitted to the server and we must cancel there first.
  // When the hand-over got no answer, the server is asked whether it has it.
  let cancelledOnServer = Boolean(item.serverId);
  if (item.serverId || item.unconfirmed) {
    try {
      const requestOptions = requestOptionsFor(item);
      if (!requestOptions) throw new Error(missingSenderMessage(item.sendAs));
      const serverId =
        item.serverId ||
        (await findAcceptedEmail(item, accountRequestOptions(account, requestOptions)))?.id;
      if (serverId) {
        cancelledOnServer = true;
        await Remote.request(
          'EmailCancel',
          {},
          {
            ...accountRequestOptions(account, requestOptions),
            method: 'DELETE',
            pathOverride: `/v1/emails/${serverId}`,
          },
        );
      }
    } catch (err) {
      // A 404 means the server has no such email any more, so there is nothing
      // left to cancel and the local row should go.
      if (err?.status !== 404) {
        console.error('[OutboxService] Failed to cancel on server:', err);
        // Do NOT remove from local if server cancellation fails - the email may still be sent
        return {
          success: false,
          error: `Failed to cancel on server: ${err.message || 'Unknown error'}. The scheduled email may still be sent.`,
        };
      }
    }
  }

  // Sent from this device: too late once the processor has claimed it.
  if (!cancelledOnServer) {
    const { cancelled } = await cancelQueuedSend(id, { account });
    return { success: cancelled };
  }

  // Cancelled on the server - now delete from local outbox
  await db.outbox.delete([account, id]);
  await updateOutboxCount();

  return { success: true };
}

/**
 * Delete all sent items (cleanup)
 */
export async function clearSentItems() {
  const account = getAccount();
  const sent = await listOutbox({ status: 'sent' });

  for (const item of sent) {
    await db.outbox.delete([account, item.id]);
  }

  return { deleted: sent.length };
}

/**
 * Start the background processor
 * Checks for pending items periodically and processes when online
 */
export function startOutboxProcessor() {
  if (processorInterval) {
    return; // Already running
  }

  // Process immediately on start
  if (isOnline()) {
    processOutbox();
  }

  // Check every 30 seconds for items ready to retry
  processorInterval = setInterval(() => {
    if (isOnline() && !processorRunning) {
      processOutbox();
    }
  }, 30000);

  // Listen for online event
  window.addEventListener('online', handleOnline);

  // Update count on start
  updateOutboxCount();
}

/**
 * Stop the background processor
 */
export function stopOutboxProcessor() {
  if (processorInterval) {
    clearInterval(processorInterval);
    processorInterval = null;
  }
  window.removeEventListener('online', handleOnline);
}

/**
 * Handle coming back online
 */
function handleOnline() {
  processOutbox();
}

/**
 * Get outbox statistics
 */
export async function getOutboxStats() {
  const items = await listOutbox();

  return {
    total: items.length,
    pending: items.filter((i) => i.status === 'pending').length,
    scheduled: items.filter((i) => i.status === 'scheduled').length,
    sending: items.filter((i) => i.status === 'sending').length,
    sent: items.filter((i) => i.status === 'sent').length,
    failed: items.filter((i) => i.status === 'failed').length,
  };
}

// Export everything as a single object for convenience
export const outboxService = {
  // Stores
  outboxCount,
  outboxProcessing,

  // Queue operations
  queueEmail,
  listOutbox,
  getOutboxItem,
  getPendingOutbox,
  commitHeldSend,

  // Send operations
  processOutbox,
  retryOutboxItem,
  retryAllFailed,

  // Cleanup
  deleteOutboxItem,
  cancelScheduledEmail,
  cancelQueuedSend,
  clearSentItems,

  // Background processor
  startOutboxProcessor,
  stopOutboxProcessor,

  // Stats
  getOutboxStats,
};
