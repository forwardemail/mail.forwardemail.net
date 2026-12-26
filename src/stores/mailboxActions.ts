import { isRealQuota } from '../utils/format-storage';
import { writable, derived, get, type Writable } from 'svelte/store';
import Dexie from 'dexie';
import type { Loose } from '../types/loose';
import type { ToastHost } from '../types/toast';
import type { Message, PgpSignatureCheck } from '../types';
import { Local, Session, Accounts } from '../utils/storage';
import { imapSettingsFor } from '../backends/imap-account';
import { withDeadline } from '../utils/with-deadline';
import { db } from '../utils/db';
import { pgpPlaintextMayPersist } from '../utils/pgp-plaintext-policy';
import { mailboxStore } from './mailboxStore';
import { searchStore } from './searchStore';
import {
  syncSettings,
  clearSettings,
  applySettings,
  createLabel as createSettingsLabel,
  updateLabel as updateSettingsLabel,
  deleteLabel as deleteSettingsLabel,
  settingsActions,
  LocalSettings,
  bodyIndexing,
  loadProfileName,
  loadProfileImage,
  settingsLabels,
  fetchLabelsWithSource,
  fetchAccountData,
  effectiveLayoutMode,
  setSettingValue,
  getEffectiveSettingValue,
} from './settingsStore';
import { resolveSpamReportAddress, buildSpamReportEmail } from '../utils/spam-report.js';
import { saveDraft } from '../utils/draft-service';
import { AiError, aiText } from '../utils/ai/client';
import {
  draftReplyWithAi,
  findReplyDraft,
  replyDraftId,
  type ReplyDraftDeps,
} from '../utils/ai/reply-draft';
import { draftAllForReview, type ReviewResult } from '../utils/ai/review-drafts';
import { awaitsReview, reviewLabelOf, setReviewLabelRemover } from '../utils/ai/review-label';
import { normalizeLayoutMode } from './settingsRegistry';
import { getMessageApiId } from '../utils/sync-helpers';
import { attachmentToBase64 } from '../utils/mime-utils.js';
import { generateAttachmentName, isPgpEncrypted } from './mail-service-helpers';
import {
  getSafeFilename,
  looksLikeHtml,
  looksLikeRawMessage,
  isEncryptedByMailbox,
  normalizeHeaders,
  buildOriginalViewerPage,
  buildServerDraftPrefill,
} from './mailbox-actions-helpers';
import { startInitialSync, queueBodiesForFolder } from '../utils/sync-controller';
import { resetSyncWorkerReady, revokeSyncWorkerAuth } from '../utils/sync-worker-client.js';
import { isDemoBlockedError, isDemoMode } from '../utils/demo-mode';
import {
  clearMailServiceState,
  decryptRawMessage,
  decryptedAttachments,
  decryptedBody,
} from './mailService';
import { setAppNavigate } from '../utils/app-navigate';
import { resetFilters } from './filtersStore';
import {
  normalizeEmail,
  dedupeAddresses,
  displayAddresses,
  extractAddressList,
  getReplyToList,
} from '../utils/address.ts';
import { validateLabelName } from '../utils/label-validation.ts';
import { resolveSearchBodyIndexing } from '../utils/search-body-indexing.js';
import { LABEL_PALETTE, canonicalizeLabelKeyword } from '../utils/labels.js';
import { isHiddenLabel } from '../utils/label-filters';
import {
  processMutationQueue,
  queueMutation,
  queueOrRevertFailedChange,
  supersedeQueuedMutations,
} from '../utils/mutation-queue';
import { getCatchallCredentialFor, listCatchallAddresses } from '../utils/catchall-credentials';
import { listIdentities } from '../utils/identities';
import {
  getMailBackend,
  requireMailBackend,
  resetMailBackend,
  type MailBackend,
} from '../backends';
import { closeMailAccount } from '../backends/imap-engine';
import { flushBackgroundAccounts } from '../backends/mail-background';
import { closeSmtpAccount } from '../backends/smtp-engine';
import { closeDavAccount } from '../backends/dav-engine';
import { resetCalendarBackend } from '../backends/calendar';
import { resetContactsBackend } from '../backends/contacts';
import { forgetAccessToken } from '../backends/oauth';
import { config } from '../config';
import { createInboxUpdater } from '../utils/websocket-updater';
import { getWebSocketManager } from '../utils/websocket-manager.js';
import { i18n } from '../utils/i18n';
import {
  isTauri,
  isTauriDesktop,
  isTauriMacOS,
  isTauriMobile,
  swReadyWithTimeout,
} from '../utils/platform.js';
import { downloadFile } from '../utils/download';
import { warn } from '../utils/logger.ts';
import { sanitizeHtml } from '../utils/sanitize.js';
import { resetTabs } from './tabStore';
import { parseReferences } from '../utils/threading';
import { loadAccountColors } from './accountLook';
import { isOnline } from '../utils/network-status';
import { DRAWER_MAX_WIDTH, getLayoutWidth } from '../utils/viewport-guard';
import { sidebarOpen, filterByLabel } from './viewStore';
import { isMemoryConstrained } from '../utils/memory-profile';
import { isRecoveryBoot } from '../utils/boot-history';
import {
  accountOfMessage,
  isActiveAccount,
  sameAccount,
  sameMessage,
} from '../utils/account-scope';

/**
 * Additional mailbox actions that were in MailboxView
 * These complement the core actions in mailboxStore
 */

// Additional state stores
export const storageUsed = writable(0);
export const storageTotal = writable(0);
export const localUsage = writable(0);
export const localQuota = writable(0);
export const indexCount = writable(0);
export const indexSize = writable(0);
export const syncPending = writable(0);

// Sync progress state
export const syncProgress = writable({
  active: false,
  stage: '', // 'metadata' | 'bodies'
  folder: '',
  current: 0,
  total: 0,
  message: '',
});
export const initialSyncStarted = writable(false);

// Index progress state
export const indexProgress = writable({
  active: false,
  current: 0,
  total: 0,
  message: '',
});

export const bodyIndexingEnabled = writable(resolveSearchBodyIndexing());
// Accounts, labels and conversations are loosely shaped records
export const accounts: Writable<Loose[]> = writable([]);
export const currentAccount = writable(Local.get('email') || '');
export const accountMenuOpen = writable(false);
export const mobileReader = writable(false);
export const bulkMoveOpen = writable(false);
export const availableMoveTargets: Writable<Loose[]> = writable([]);
export const availableLabels: Writable<Loose[]> = writable([]);
export const selectedConversation: Writable<Loose> = writable(null);
export const starredOnly = mailboxStore.state.starredOnly;
export const layoutMode = derived(effectiveLayoutMode, ($mode) => normalizeLayoutMode($mode));

// Navigation reference (set by main.js)
let navigateRef: ((path: string, options?: { replace?: boolean }) => void) | null = null;
export const setNavigate = (fn: NonNullable<typeof navigateRef>) => {
  navigateRef = fn;
  setAppNavigate(fn);
};

export { DRAWER_MAX_WIDTH };

// The mailbox chrome that belongs to the account being left: its menus, the
// open reader, its label filter (label ids are per account) and, where the
// sidebar covers the list, the drawer the switch was picked from.
const resetMailboxChromeForAccountChange = () => {
  accountMenuOpen.set(false);
  bulkMoveOpen.set(false);
  mobileReader.set(false);
  filterByLabel.set([]);
  if (typeof window !== 'undefined' && getLayoutWidth() <= DRAWER_MAX_WIDTH) {
    sidebarOpen.set(false);
  }
};

// Toast reference (set by main.js)
let toastsRef: ToastHost | null = null;
export const setToasts = (toasts: ToastHost | null) => {
  toastsRef = toasts;
};
let missingMessageIdToastShown = false;
// messageKey: the full text, one per action, under ui.messages.mailboxActions
const showMissingMessageIdToast = (messageKey: string) => {
  if (missingMessageIdToastShown) return;
  toastsRef?.show?.(i18n.t(`ui.messages.mailboxActions.${messageKey}`), 'error');
  missingMessageIdToastShown = true;
};

let loadPromise: Promise<void> | null = null;
let loadAccount: string | null = null;
let loadGeneration = 0;
let inboxUpdater: ReturnType<typeof createInboxUpdater> | null = null;

// Compose modal reference (set by main.js)
let composeModalRef: Loose = null;
export const setComposeModal = (modal: Loose) => {
  composeModalRef = modal;
};

const getUserEmails = () => {
  const emails = new Set();
  const primary = Local.get('email');
  if (primary) emails.add(normalizeEmail(primary));

  const aliasAuth = Local.get('alias_auth');
  if (aliasAuth && aliasAuth.includes(':')) {
    emails.add(normalizeEmail(aliasAuth.split(':')[0]));
  }

  const acctList = get(accounts) || [];
  acctList.forEach((acct) => {
    if (acct?.email) emails.add(normalizeEmail(acct.email));
  });

  // The other addresses the account being viewed sends from: a reply to
  // mail sent to one of them goes out from it, and it is not copied on a
  // reply to all.
  for (const identity of listIdentities(primary)) emails.add(normalizeEmail(identity.email));

  return emails;
};

/**
 * The user's own address to reply to or forward a message from:
 *   1. the message's own From, when the user sent it (an account signed in
 *      here, or an address on a catch-all domain sent from before), so a
 *      reply from Sent keeps its From;
 *   2. an account signed in on this device, in To or Cc;
 *   3. X-Original-To or Delivered-To, when the user can send as it (mail that
 *      reached the user by Bcc, a list, or a catch-all);
 *   4. an address in To or Cc on a domain with a saved catch-all password,
 *      such as contact@ for mail sent to contact@. Addresses sent from before
 *      come first; with several others and none sent from before, the choice
 *      is not guessed (a colleague on the same domain is also in To);
 *   5. otherwise the account the message is in (in All inboxes, its own
 *      and not the one on screen).
 * Compose sends with the catch-all password for a catch-all address.
 */
export const pickOwnAddress = (msg: Record<string, unknown>): string => {
  const selfEmails = getUserEmails();
  const emailsIn = (fields: string[]): string[] =>
    fields
      .flatMap((field) => extractAddressList(msg as never, field))
      .map((addr) => normalizeEmail(addr))
      .filter(Boolean);
  const remembered = new Set(listCatchallAddresses());
  const canSendAs = (email: string) =>
    selfEmails.has(email) || Boolean(getCatchallCredentialFor(email));
  const recipients = emailsIn(['to', 'cc']);
  const catchall = recipients.filter((email) => getCatchallCredentialFor(email));
  return (
    emailsIn(['from']).find((email) => selfEmails.has(email) || remembered.has(email)) ||
    recipients.find((email) => selfEmails.has(email)) ||
    emailsIn(['x-original-to', 'delivered-to']).find(canSendAs) ||
    catchall.find((email) => remembered.has(email)) ||
    (catchall.length === 1 ? catchall[0] : '') ||
    (typeof msg?.account === 'string' && selfEmails.has(normalizeEmail(msg.account))
      ? msg.account
      : '') ||
    get(currentAccount) ||
    Local.get('email') ||
    ''
  );
};

const ownAccountOf = (msg: Record<string, unknown> | null | undefined): string | undefined =>
  typeof msg?.account === 'string' && msg.account ? msg.account : undefined;

type AddressRow = ReturnType<typeof extractAddressList>[number];

export const computeReplyTargets = (
  msg: Loose = {},
  options: { replyAll?: boolean; fromAddress?: string } = {},
) => {
  const { replyAll = false, fromAddress = '' } = options;
  const selfEmails = getUserEmails();
  // The address being replied from counts as the user's own too, so an
  // alias a reply is sent from is not copied on it.
  if (fromAddress) selfEmails.add(normalizeEmail(fromAddress));
  const isSelf = (addr: AddressRow) => selfEmails.has(normalizeEmail(addr));

  const replyToList = extractAddressList(msg, 'replyTo').length
    ? extractAddressList(msg, 'replyTo')
    : extractAddressList(msg, 'reply_to');
  const fromList = extractAddressList(msg, 'from');
  const toList = extractAddressList(msg, 'to').length
    ? extractAddressList(msg, 'to')
    : extractAddressList(msg, 'recipients');
  const ccList = extractAddressList(msg, 'cc');

  const nonMeReplyTo = replyToList.filter((a) => !isSelf(a));
  const nonMeFrom = fromList.filter((a) => !isSelf(a));
  const nonMeTo = toList.filter((a) => !isSelf(a));
  const nonMeCc = ccList.filter((a) => !isSelf(a));

  // Check if the message was sent by the current user. Address-matching alone
  // is not enough: a message genuinely received in the Inbox can have a From
  // (and To) that happens to match one of the user's own configured accounts
  // (e.g. a system notification sent from/to a support@ alias the user also
  // manages elsewhere) without being a copy of something this account sent —
  // in that case Reply-To must still win. Only apply the "own message"
  // override when we know the folder and it looks like Sent, or when we
  // don't know the folder at all (preserves the original sent-copy fix for
  // callers that don't pass folder info).
  const folderStr = String(msg?.folder || '');
  const knownFolder = folderStr.trim().length > 0;
  const looksLikeSentFolder = /sent/i.test(folderStr);
  const isOwnMessage =
    fromList.length > 0 &&
    fromList.every((a) => isSelf(a)) &&
    (!knownFolder || looksLikeSentFolder);

  // For simple reply, prioritize the sender — but if the message is from
  // yourself (sent copy), reply to the original TO recipients instead.
  const pickReplyAnchor = () => {
    if (isOwnMessage) {
      return nonMeTo[0] || toList[0] || nonMeReplyTo[0] || replyToList[0];
    }
    // Anyone else comes before the user. A support form sends from support@
    // to the customer with a copy to support@, or from the customer with
    // support@ as Reply-To; the customer is the one to answer either way.
    return (
      nonMeReplyTo[0] || nonMeFrom[0] || nonMeTo[0] || replyToList[0] || fromList[0] || toList[0]
    );
  };

  let toRecipients: AddressRow[] = [];
  if (replyAll) {
    if (isOwnMessage) {
      // Replying to own message: TO recipients are the primary targets
      toRecipients.push(...nonMeTo);
      if (!toRecipients.length) toRecipients.push(...toList);
    } else {
      // Step 1: Add the sender (prefer reply-to, fallback to from)
      if (nonMeReplyTo.length) {
        toRecipients.push(...nonMeReplyTo);
      } else if (nonMeFrom.length) {
        toRecipients.push(...nonMeFrom);
      }
      // Step 2: Add all non-self TO recipients
      toRecipients.push(...nonMeTo);
    }
  } else {
    // For simple reply, always include the anchor (even if it's yourself)
    const anchor = pickReplyAnchor();
    if (anchor) toRecipients = [anchor];
  }

  // For reply all, include non-self CC only
  let ccRecipients = replyAll ? dedupeAddresses(nonMeCc) : [];

  return {
    to: dedupeAddresses(toRecipients),
    cc: ccRecipients,
    anchor: pickReplyAnchor() || '',
  };
};

export const setLayoutMode = (mode: string) => {
  return setSettingValue('layout_mode', mode, { account: Local.get('email') || 'default' });
};

/**
 * Load initial mailbox data
 */
export const load = async () => {
  const nextAccount = Local.get('email') || 'default';
  initialSyncStarted.set(true);
  if (loadPromise && loadAccount === nextAccount) {
    return loadPromise;
  }
  const thisGeneration = ++loadGeneration;
  loadAccount = nextAccount;
  loadPromise = (async () => {
    await loadAccounts();
    if (thisGeneration !== loadGeneration) return;

    // Sync settings in background — don't block the load chain on network.
    // Cache is applied synchronously by fetchSettings(); the network refresh
    // updates stores when it arrives but doesn't gate folder/message display.
    const settingsPromise = syncSettings().catch((err) => {
      warn('syncSettings background refresh failed', err);
    });

    // loadMessages needs a selected folder. When the cache already supplied one
    // (account switch, warm start), start it now instead of waiting on the
    // network folder fetch, which on a slow link held the list empty for as long
    // as that request took. Otherwise loadFolders sets it first.
    //
    // A cold launch starts with no folders in the store, so read them from the
    // cache here. Without this the cached mail stayed hidden behind the network
    // folder fetch on every launch, not just on an account switch.
    if (!get(mailboxStore.state.folders)?.length) {
      await mailboxStore.actions.hydrateFoldersFromCache?.(nextAccount);
      if (thisGeneration !== loadGeneration) return;
    }
    const earlyMessages =
      get(mailboxStore.state.selectedFolder) && get(mailboxStore.state.folders)?.length
        ? mailboxStore.actions.loadMessages({ preferCache: true })
        : null;
    earlyMessages?.catch?.(() => {});

    const foldersResult = await mailboxStore.actions.loadFolders().then(
      (): { status: string; reason?: unknown } => ({ status: 'fulfilled' }),
      (err) => ({ status: 'rejected', reason: err }),
    );
    if (thisGeneration !== loadGeneration) return;

    // If loadFolders() failed and we have no folders, bail with error state
    if (foldersResult.status === 'rejected') {
      const hasFolders = get(mailboxStore.state.folders)?.length > 0;
      if (!hasFolders) {
        mailboxStore.state.loading.set(false);
        mailboxStore.state.error.set(i18n.t('ui.messages.mailboxActions.failedToLoadFolders'));
        warn('load() bailing: loadFolders failed with no cached folders', foldersResult.reason);
        return;
      }
      warn('loadFolders failed but using cached folders', foldersResult.reason);
    }

    const bodyIndexingValue = get(bodyIndexing);
    bodyIndexingEnabled.set(Boolean(bodyIndexingValue));
    searchStore.actions.setIncludeBody(Boolean(bodyIndexingValue)).catch(() => {});

    // Run loadLabels and loadMessages in parallel — labels only affect the
    // filter dropdown, not message rendering. No reason to serialize them.
    const [labelsResult, messagesResult] = await Promise.allSettled([
      loadLabels(),
      earlyMessages || mailboxStore.actions.loadMessages({ preferCache: true }),
    ]);
    if (labelsResult.status === 'rejected') {
      warn('[load] loadLabels failed, continuing without labels', labelsResult.reason);
    }
    if (messagesResult.status === 'rejected') {
      warn('[load] loadMessages failed', messagesResult.reason);
    }
    if (thisGeneration !== loadGeneration) return;

    // Backstop for the skeleton. Every list load clears `loading` when it
    // settles, but one that was superseded (an account switch reset the
    // in-flight request) or cut short leaves it set; with an empty list and
    // nothing in flight, nothing would ever clear it and the inbox sat on its
    // skeleton for good. Settle it here and offer Retry instead.
    const listStuck = () =>
      get(mailboxStore.state.loading) &&
      !(get(mailboxStore.state.messages) || []).length &&
      !mailboxStore.actions.hasInFlightMessageLoad?.();
    if (listStuck() && get(mailboxStore.state.selectedFolder)) {
      warn('[load] list still loading with nothing in flight; loading it again');
      await mailboxStore.actions.loadMessages().catch(() => {});
      if (thisGeneration !== loadGeneration) return;
    }
    if (listStuck()) {
      mailboxStore.state.loading.set(false);
      if (!get(mailboxStore.state.error)) {
        mailboxStore.state.error.set(i18n.t('errors.loadMessages'));
      }
    }

    // Incrementally index any new labels from the freshly loaded messages
    const loadedMsgs = get(mailboxStore.state.messages) || [];
    mergeNewLabels(loadedMsgs, nextAccount).catch(() => {});

    const folders = get(mailboxStore.state.folders) || [];
    // Demo mode is a sandboxed, fully local experience — its folders/messages
    // come from the in-memory demo interceptor, not a real backend. Running the
    // background metadata/body sync there spins the sync worker against fake
    // data and, worse, re-renders the message list mid-interaction (the
    // "Syncing <folder>" progress churn). That churn is a real source of
    // flakiness in interaction e2e on slow runners (selection/toast races) and
    // serves no purpose in demo, so skip it entirely.
    if (folders.length && !isDemoMode()) {
      startInitialSync(nextAccount, folders, {
        wantBodies: false,
        folder: get(mailboxStore.state.selectedFolder),
      });
      // A phone warms fewer bodies at launch: each is downloaded, parsed and
      // sealed in the same web process the app runs in. None after the page
      // kept dying at launch (isRecoveryBoot): bodies still load when opened.
      if (isRecoveryBoot() && !recoveryPrefetchSkipped) {
        recoveryPrefetchSkipped = true;
      } else {
        queueBodiesForFolder('INBOX', nextAccount, { bodyLimit: isMemoryConstrained ? 25 : 100 });
      }
    }

    // Start the multi-account WebSocket updater if not already running.
    // Unlike the old single-account model, we do NOT destroy and recreate
    // on every load() — the manager keeps connections for all accounts alive.
    if (!inboxUpdater) {
      inboxUpdater = createInboxUpdater();
      inboxUpdater.start();
    } else {
      // Reconcile connections in case accounts changed
      const mgr = getWebSocketManager();
      mgr.reconcile();
    }

    // An account on another provider signed in before the app knew its
    // provider's contacts and calendar servers gets them now (once a session).
    if (imapSettingsFor(nextAccount)) {
      import('../backends/account-setup')
        .then(({ connectKnownProviderDav }) => connectKnownProviderDav(nextAccount))
        .catch(() => {});
    }

    // Show this account's last-known storage immediately, then refresh live.
    seedStorageStats(nextAccount);
    updateStorageStats(nextAccount);

    // Prefetch adjacent accounts' INBOX in the SW background
    prefetchAdjacentAccounts(nextAccount);

    // Ensure settings network refresh finishes (best effort, non-blocking for UI)
    await settingsPromise;

    // Retry storage stats with a forced fetch if the first attempt yielded no total.
    // This handles the case where the initial fetchAccountData returned cached/stale
    // data that lacked quota fields, or the request was still in-flight from
    // syncSettings and resolved with partial data.
    if (!get(storageTotal)) {
      updateStorageStats(nextAccount, { force: true });
    }
  })();
  try {
    return await loadPromise;
  } finally {
    if (loadPromise && loadAccount === nextAccount) {
      loadPromise = null;
      loadAccount = null;
    }
  }
};

/**
 * Prefetch adjacent accounts' INBOX via the service worker.
 * Runs after the active account finishes loading so the SW can
 * cache the first page of metadata for instant account switching.
 */
function prefetchAdjacentAccounts(activeAccount: string) {
  if (!isOnline() || !('serviceWorker' in navigator)) return;
  const allAccounts = Accounts.getAll();
  if (allAccounts.length <= 1) return;

  // Delay prefetch to avoid competing with the active account's initial sync
  setTimeout(async () => {
    try {
      // Use a timeout so this doesn't hang forever on platforms where the
      // SW never activates (Chrome OS Flex, storage quota issues, etc.)
      const reg = await swReadyWithTimeout(5000);
      if (!reg?.active) return;

      for (const acct of allAccounts) {
        if (acct.email === activeAccount) continue;
        const authToken = acct.aliasAuth || (acct.apiKey ? `${acct.apiKey}:` : '');
        if (!authToken) continue;
        reg.active.postMessage({
          type: 'startSync',
          accountId: acct.email,
          folderId: 'INBOX',
          apiBase: config.apiBase,
          authToken,
          pageSize: 50,
          maxMessages: 50,
          fetchBodies: false,
        });
      }
    } catch (err) {
      warn('[prefetchAdjacentAccounts] failed', err);
    }
  }, 5000);
}

// A message no longer on the server. There is nothing left to change.
const isMessageGone = (err: Loose) =>
  err?.status === 404 || /not (found|exist)/i.test(err?.message || '');

// Sends a flag or label change to one message as the account it was made in,
// even when the user has switched accounts since. A change to the same
// message still waiting in the offline queue would be sent after this one and
// undo it, so that entry is dropped first. When the account has no usable
// credentials right now the change is queued instead and this returns false.
// `send` makes the change on the account's mail backend.
const sendMessageUpdate = async ({ account, apiId, type, send, payload }: Loose) => {
  await supersedeQueuedMutations({ account, messageIds: [apiId], type }).catch(() => []);
  const backend = getMailBackend(account);
  if (!backend || !backend.isReady()) {
    await queueMutation(type, payload, { account });
    return false;
  }
  await send(backend);
  return true;
};

/**
 * Toggle read/unread status for a message
 */
export const toggleRead = async (msg: Loose) => {
  if (!msg?.id) return;
  // The account this change belongs to (a row of All inboxes names its own),
  // kept for the whole call so a switch while it is in flight cannot send or
  // queue it as another account.
  const account = accountOfMessage(msg);

  const isUnread = msg.is_unread;
  const newFlags = isUnread
    ? [...(msg.flags || []), '\\Seen']
    : (msg.flags || []).filter((f: Loose) => f !== '\\Seen');

  // Optimistic update
  const messages = get(mailboxStore.state.messages);
  const nextUnread = !isUnread;
  // update(), not set() of the list read above: it builds on a removal still
  // waiting for its frame, which that list predates.
  mailboxStore.state.messages.update((list) =>
    list.map((m) =>
      sameMessage(m, msg)
        ? { ...m, is_unread: nextUnread, is_unread_index: nextUnread ? 1 : 0, flags: newFlags }
        : m,
    ),
  );
  mailboxStore.actions.addPendingFlagMutation(msg.id, {
    is_unread: nextUnread,
    is_unread_index: nextUnread ? 1 : 0,
    flags: newFlags,
    account,
  });

  // Invalidate in-memory folder cache so stale flags don't survive into
  // the next loadMessages() cycle triggered by a WebSocket sync refresh.
  mailboxStore.actions.invalidateFolderInMemCache?.(account, msg.folder);

  const apiId = getMessageApiId(msg);
  if (!apiId) {
    warn('toggleRead failed: missing message id');
    mailboxStore.state.messages.set(messages);
    showMissingMessageIdToast('missingIdReadStatus');
    return;
  }

  // Update IDB cache immediately (optimistic)
  await db.messages
    .where('[account+id]')
    .equals([account, msg.id])
    .modify({ is_unread: nextUnread, is_unread_index: nextUnread ? 1 : 0, flags: newFlags })
    .catch(() => {});

  mailboxStore.actions.updateFolderUnreadCounts();

  // Sync to server or queue for later. isUnread/flags are the PRE-toggle
  // values — kept as-is (not the new nextUnread/newFlags) so a permanently
  // failed mutation can restore exactly this state.
  const mutationPayload = {
    messageId: apiId,
    internalId: msg.id,
    subject: msg.subject,
    isUnread: isUnread,
    flags: msg.flags || [],
    folder: msg.folder,
  };

  if (!isOnline()) {
    await queueMutation('toggleRead', mutationPayload, { account });
    return;
  }

  try {
    const sent = await sendMessageUpdate({
      account,
      apiId,
      type: 'toggleRead',
      send: (backend: MailBackend) =>
        backend.changeFlags(apiId, {
          flags: newFlags,
          ...(isUnread ? { add: ['\\Seen'] } : { remove: ['\\Seen'] }),
        }),
      payload: mutationPayload,
    });
    // The server has the change, so the next unread count includes it
    if (sent) mailboxStore.actions.settleUnreadChange?.(msg.id, account);
  } catch (err) {
    if (isMessageGone(err)) {
      mailboxStore.actions.settleUnreadChange?.(msg.id, account);
      return;
    }
    warn('toggleRead failed, queuing for retry', err);
    await queueMutation('toggleRead', mutationPayload, { account });
  }
};

/**
 * Toggle star/flag on a message
 */
export const toggleStar = async (msg: Loose) => {
  if (!msg?.id) return;
  const account = accountOfMessage(msg);

  const isStarred = msg.is_starred || (msg.flags || []).includes('\\Flagged');
  const newFlags = new Set(msg.flags || []);

  if (isStarred) {
    newFlags.delete('\\Flagged');
  } else {
    newFlags.add('\\Flagged');
  }

  // Optimistic update in message list and selected message
  const messages = get(mailboxStore.state.messages);
  const newFlagsArr = Array.from(newFlags) as string[];
  mailboxStore.state.messages.update((list) =>
    list.map((m) =>
      sameMessage(m, msg) ? { ...m, is_starred: !isStarred, flags: newFlagsArr } : m,
    ),
  );
  mailboxStore.actions.addPendingFlagMutation(msg.id, {
    is_starred: !isStarred,
    flags: newFlagsArr,
    account,
  });

  // Invalidate in-memory folder cache so stale flags don't survive into
  // the next loadMessages() cycle triggered by a WebSocket sync refresh.
  mailboxStore.actions.invalidateFolderInMemCache?.(account, msg.folder);

  const currentSelected = get(mailboxStore.state.selectedMessage);
  if (sameMessage(currentSelected, msg)) {
    mailboxStore.state.selectedMessage.set({
      ...currentSelected!,
      is_starred: !isStarred,
      flags: newFlagsArr,
    });
  }

  const apiId = getMessageApiId(msg);
  if (!apiId) {
    warn('toggleStar failed: missing message id');
    mailboxStore.state.messages.set(messages);
    if (sameMessage(currentSelected, msg)) {
      mailboxStore.state.selectedMessage.set(currentSelected);
    }
    showMissingMessageIdToast('missingIdStar');
    return;
  }

  // Update IDB cache immediately (optimistic)
  await db.messages
    .where('[account+id]')
    .equals([account, msg.id])
    .modify({ flags: Array.from(newFlags), is_starred: !isStarred })
    .catch(() => {});

  // Sync to server or queue for later. isStarred/flags are the PRE-toggle
  // values — kept as-is (not the new state) so a permanently failed mutation
  // can restore exactly this state.
  const mutationPayload = {
    messageId: apiId,
    internalId: msg.id,
    subject: msg.subject,
    isStarred: isStarred,
    flags: msg.flags || [],
    folder: msg.folder,
  };

  if (!isOnline()) {
    await queueMutation('toggleStar', mutationPayload, { account });
    return;
  }

  try {
    await sendMessageUpdate({
      account,
      apiId,
      type: 'toggleStar',
      send: (backend: MailBackend) =>
        backend.changeFlags(apiId, {
          flags: newFlagsArr,
          ...(isStarred ? { remove: ['\\Flagged'] } : { add: ['\\Flagged'] }),
        }),
      payload: mutationPayload,
    });
  } catch (err) {
    warn('toggleStar failed, queuing for retry', err);
    await queueMutation('toggleStar', mutationPayload, { account });
  }
};

/**
 * Archive a message
 */
export const archiveMessage = async (msg: Loose) => {
  return mailboxStore.actions.archiveMessage(msg);
};

/**
 * Delete a message
 */
export const deleteMessage = async (msg: Loose, options = {}) => {
  return mailboxStore.actions.deleteMessage(msg, options);
};

/**
 * Validate and sanitize cached body content
 * Returns sanitized content or empty string if content is corrupted
 */
const validateCachedBody = (content: Loose) => {
  if (!content || typeof content !== 'string') return '';

  // Only "repair" content that is genuinely double-encoded — i.e. the HTML tags
  // themselves were entity-escaped, so the body is escaped source like
  // "&lt;div&gt;...&lt;/div&gt;" with no real tags. In that case decoding the
  // entities recovers the original markup.
  //
  // We must NOT touch real HTML that merely *contains* entities. A normal email
  // body routinely has "&gt;" (from a ">" in the visible text after HTML
  // serialization), "&lt;email@addr&gt;", "&nbsp;", etc. Flattening such a body
  // via textContent would strip every tag, line break, and inline image —
  // exactly the "quoted reply collapses into a wall of text" bug.
  const hasRealHtmlTags = /<[a-zA-Z!/]/.test(content);
  const looksDoubleEncoded = /&lt;[a-zA-Z/!]|&amp;lt;/.test(content);

  if (!hasRealHtmlTags && looksDoubleEncoded) {
    warn('[validateCachedBody] Detected double-encoded HTML in cached body, decoding');
    try {
      // Use DOMParser instead of textarea.innerHTML to safely decode HTML entities
      // textarea.innerHTML is vulnerable to XSS if content contains script-like patterns
      if (typeof DOMParser !== 'undefined') {
        const doc = new DOMParser().parseFromString(content, 'text/html');
        const unescaped = doc.body?.textContent || '';
        // Only accept the decode if it actually revealed real HTML markup
        if (unescaped && /<[a-zA-Z!/]/.test(unescaped)) {
          return unescaped;
        }
      }
    } catch {
      // Fall through and return the content untouched
    }
    // Could not decode into real HTML — return as-is rather than destroying it
    warn('[validateCachedBody] Could not decode double-encoded cache, leaving as-is');
    return content;
  }

  return content;
};

/**
 * Strip quote-collapse markup (fe-quote-wrapper, fe-quote-toggle) that
 * processQuotedContent adds for the viewing UI. The store's messageBody
 * contains this processed HTML, but replies/forwards need the raw body.
 */
export const stripQuoteCollapseMarkup = (html: string) => {
  if (!html || !html.includes('fe-quote-wrapper')) return html;
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    // Remove all toggle buttons
    doc.querySelectorAll('.fe-quote-toggle').forEach((el) => el.remove());
    // Unwrap fe-quote-content divs (move children up)
    doc.querySelectorAll('.fe-quote-content').forEach((el) => {
      while (el.firstChild) el.parentNode!.insertBefore(el.firstChild, el);
      el.remove();
    });
    // Unwrap fe-quote-wrapper divs (move children up)
    doc.querySelectorAll('.fe-quote-wrapper').forEach((el) => {
      while (el.firstChild) el.parentNode!.insertBefore(el.firstChild, el);
      el.remove();
    });
    return doc.body.innerHTML;
  } catch {
    return html;
  }
};

/**
 * Get the body for a message - checks store first, then fetches from cache
 */
export const getMessageBodyForReply = async (msg: Loose) => {
  const msgId = getMessageApiId(msg);
  if (!msgId) return '';

  // Check if this is the currently selected message - use store value if so
  const selectedMessage = get(mailboxStore.state.selectedMessage);
  const selectedId = getMessageApiId(selectedMessage as Loose);
  const storeBody = get(mailboxStore.state.messageBody);

  if (
    selectedId &&
    selectedId === msgId &&
    storeBody &&
    sameAccount(accountOfMessage(selectedMessage), accountOfMessage(msg))
  ) {
    // Store body has processQuotedContent markup — strip it for reply/forward
    return validateCachedBody(stripQuoteCollapseMarkup(storeBody));
  }

  // Otherwise fetch from the database cache
  const account = accountOfMessage(msg);
  try {
    const cached = await db.messageBodies.get([account, msgId]);
    if (cached?.body) {
      const validated = validateCachedBody(cached.body);
      if (!validated && cached.body) {
        // Cache was corrupted, delete it so it gets re-fetched next time
        try {
          await db.messageBodies.delete([account, msgId]);
        } catch {
          // Ignore deletion errors
        }
      }
      return validated;
    }
    if (cached?.textContent) return validateCachedBody(cached.textContent);
  } catch (err) {
    warn('[getMessageBodyForReply] Failed to fetch message body from cache:', err);
  }

  // If not in cache, return empty string (caller will use snippet as fallback)
  // No network fetch to keep replies instant
  return '';
};

/**
 * Format a date for reply/forward attribution
 */
const formatAttributionDate = (date: Loose) => {
  if (!date) return '';
  const d = new Date(typeof date === 'number' ? date : date);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString(i18n.getFormattingLocale(), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
};

/**
 * Encode HTML content as base64 for the RawHtmlQuote TipTap extension.
 * This preserves original email styling (fonts, colors, spacing) by avoiding
 * TipTap's standard HTML parsing which strips inline styles.
 */
const encodeRawHtml = (value: string) => {
  if (!value) return '';
  try {
    return btoa(unescape(encodeURIComponent(value)));
  } catch {
    return '';
  }
};

/**
 * Fetch the original message's file attachments, ready to attach to a forward.
 *
 * This has to go to the network. The body cache deliberately keeps no bytes for
 * ordinary attachments — loadMessageDetail stores them with needsDownload and
 * only builds a data URL for inline parts — so there is nothing locally to
 * re-attach. Callers should therefore only reach here for a message that
 * actually reports an attachment.
 *
 * Inline parts are skipped on purpose: they are the images embedded in the
 * quoted body, and attaching them again would list the sender's logo and
 * signature graphics as files the user has to look at.
 *
 * The server's parts of a message encrypted with PGP are its ciphertext, so
 * its files come from decrypting it here. `pgpEncrypted` is only on a message
 * this device has decrypted, so the parts are looked at too. When the files cannot be had, the
 * user is told: the forward opens without them.
 */
export const getForwardAttachments = async (msg: Loose) => {
  const msgId = getMessageApiId(msg);
  if (!msgId) return [];

  const folder = msg?.folder_path || msg?.folder || '';
  const clearNotice = showDelayedNotice(i18n.t('ui.messages.mailboxActions.preparingForward'));

  try {
    const list = msg.pgpEncrypted
      ? []
      : detailAttachmentList(await fetchMessageDetail(msg, msgId, folder));
    if (msg.pgpEncrypted || list.some(isPgpVersionPart)) {
      const { raw } = await loadOriginal(msg, { decrypt: false });
      // (some mail apps give an attached .pgp file the type of that part)
      if (msg.pgpEncrypted || !raw || /^content-type:\s*multipart\/encrypted/im.test(raw)) {
        const files = await decryptedAttachments(raw, { account: accountOfMessage(msg) });
        return mapDetailAttachments(files);
      }
    }

    const forwardable = mapDetailAttachments(list);

    // Dev-only, and only on an explicit forward, so it is quiet in normal use.
    // Every step that can silently produce an empty list is visible here.
    warn('[forward] resolved attachments', {
      msgId,
      folder,
      returnedByServer: list.length,
      usable: forwardable.length,
      shapes: list.map((att) => ({
        filename: att?.filename || att?.name,
        contentType: att?.contentType,
        contentKind: Array.isArray(att?.content?.data)
          ? 'buffer-json'
          : typeof att?.content === 'string'
            ? 'string'
            : typeof att?.content,
      })),
    });

    return forwardable;
  } catch (err) {
    warn('[forwardMessage] Failed to load the original attachments:', err);
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.forwardAttachmentsMissing'), 'warning');
    return [];
  } finally {
    clearNotice();
  }
};

/**
 * Show a toast only if an operation is still running after a short delay.
 *
 * Compose cannot open until the bytes are in hand — on desktop it is a
 * separate window that gets seeded once at creation. Most fetches are quick
 * enough to pass unnoticed, so the notice waits a beat rather than flashing
 * every time, but a slow one must not leave the click looking ignored.
 * Returns the function that cancels or dismisses it.
 */
const showDelayedNotice = (message: Loose, delayMs = 600) => {
  let noticeId: Loose = null;
  const noticeTimer = setTimeout(() => {
    noticeId = toastsRef?.show?.(message, 'info', 0);
  }, delayMs);
  return () => {
    clearTimeout(noticeTimer);
    if (noticeId != null) toastsRef?.dismiss?.(noticeId);
  };
};

/**
 * Fetch the full parsed message from the server. Same call the reader makes;
 * the caller decides what to keep out of it.
 */
const fetchMessageDetail = async (
  msg: { account?: string | null },
  msgId: Loose,
  folder: Loose,
  raw = false,
) => {
  const detailRes = await requireMailBackend(accountOfMessage(msg)).requestMessage(msgId, {
    folder: folder || '',
    raw,
  });
  return detailRes?.Result || detailRes;
};

const isPgpVersionPart = (att: Loose) =>
  /^application\/pgp-encrypted\b/i.test(att?.contentType || att?.mimeType || att?.type || '');

const detailAttachmentList = (result: Loose) => {
  const list = result?.nodemailer?.attachments || result?.attachments || [];
  return Array.isArray(list) ? list : [];
};

/**
 * Map the server's attachment parts to the objects compose attaches.
 *
 * Carry everything the reader lists, which is every part the server sends.
 * An earlier version skipped anything with a Content-ID on the assumption
 * it was an embedded image, but plenty of clients stamp one on ordinary
 * attachments too — that assumption is what silently dropped the file the
 * user was trying to forward. The id is preserved instead, so parts the
 * quoted body references by cid: still resolve.
 */
const mapDetailAttachments = (list: Loose) =>
  list
    .map((att: Loose) => {
      const content = attachmentToBase64(att);
      if (!content) return null;
      const filename = att.filename || att.name || generateAttachmentName(att);
      const cid = att.cid || att.contentId;
      return {
        name: filename,
        filename,
        size: att.size || 0,
        contentType: att.contentType || att.mimeType || att.type || 'application/octet-stream',
        content,
        ...(cid ? { cid: String(cid).replace(/^<|>$/g, '') } : {}),
      };
    })
    .filter(Boolean);

const messageReportsAttachments = (msg: Loose) =>
  Boolean(msg?.has_attachment || msg?.has_attachments || msg?.hasAttachments) ||
  (Array.isArray(msg?.attachments) && msg.attachments.length > 0);

const detailHtml = (result: Loose) =>
  result?.html ||
  result?.textAsHtml ||
  result?.nodemailer?.html ||
  result?.nodemailer?.textAsHtml ||
  '';

const detailText = (result: Loose) => result?.text || result?.nodemailer?.text || '';

/**
 * Open a Drafts folder message in compose when there is no local draft record
 * for it, which is the case for drafts written by another client or through
 * the API.
 *
 * The list row on its own opens a hollow draft: it never carries the body or
 * the attachments, and its recipients are one joined string. So the body is
 * taken from the validated cache when it is there, and otherwise, or whenever
 * the message reports attachments, one detail fetch supplies the body, the
 * files and the headers together. The server id is handed to compose so its
 * autosave updates this message in place instead of creating a second draft.
 * A failed fetch still opens compose with what the row had; the user can see
 * the gap and re-attach, which beats a click that does nothing.
 */
export const openServerDraft = async (msg: Loose) => {
  if (!msg || !composeModalRef?.open) return;
  const apiId = getMessageApiId(msg);
  if (!apiId) return;
  const folder = msg?.folder_path || msg?.folder || '';
  // Read first: another account may be switched to while the draft loads
  const account = accountOfMessage(msg);

  let html = await getMessageBodyForReply(msg);
  let text = '';
  let detail = null;
  let attachments = [];
  const rowHasRecipients = Boolean(msg?.to || msg?.cc || msg?.bcc);
  const needsDetail = !html || messageReportsAttachments(msg) || !rowHasRecipients;

  if (needsDetail) {
    const clearNotice = showDelayedNotice(i18n.t('ui.messages.mailboxActions.openingDraft'));
    try {
      detail = await fetchMessageDetail(msg, apiId, folder);
      if (!html) {
        // The cache path stores already sanitized HTML; this one is fresh from
        // the server, so run it through the same sanitizer the reader uses.
        // Images are never blocked here: this is the user's own outgoing
        // draft, not an incoming message, and a placeholder would be saved
        // back into it on the next autosave.
        const raw = detailHtml(detail);
        html = raw
          ? sanitizeHtml(raw, { blockRemoteImages: false, blockTrackingPixels: false }).html
          : '';
        text = html ? '' : detailText(detail);
      }
      if (messageReportsAttachments(msg)) {
        attachments = mapDetailAttachments(detailAttachmentList(detail));
      }
    } catch (err) {
      warn('[openServerDraft] Failed to load the draft from the server:', err);
      toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.draftPartiallyLoaded'), 'warning');
    } finally {
      clearNotice();
    }
  }

  composeModalRef.open({
    ...buildServerDraftPrefill({ msg, apiId: apiId as string, detail, html, text, attachments }),
    account,
  });
};

/**
 * Render one of a message's address fields for the quote header.
 *
 * These fields are not reliably strings: depending on where the message came
 * from (list payload, detail fetch, search result) `to` can be an array of
 * {name, address} objects or a {value: [...]} wrapper. Joining that directly
 * printed "To: [object Object]" in every forwarded email.
 */
const formatQuoteAddresses = (msg: Loose, field: Loose) =>
  displayAddresses(extractAddressList(msg, field)).join(', ');

// The quote header goes into the editor as HTML. Left raw, "Jane <jane@x.com>"
// lost everything in angle brackets to the parser, and a sender's display name
// could carry markup into the user's compose.
const escapeQuoteText = (value: unknown) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/**
 * Build quoted body HTML for reply
 */
export const buildReplyQuotedBody = (msg: Loose, originalBody: Loose) => {
  const fromName = formatQuoteAddresses(msg, 'from') || 'Unknown';
  const dateStr = formatAttributionDate(msg?.date || msg?.dateMs);
  const attribution = escapeQuoteText(
    dateStr ? `On ${dateStr}, ${fromName} wrote:` : `${fromName} wrote:`,
  );
  const encoded = encodeRawHtml(originalBody);

  return `<p><br></p><p><br></p><p class="fe-reply-attribution">${attribution}</p><blockquote data-raw-html="${encoded}" data-raw-variant="reply"></blockquote>`;
};

/**
 * Build quoted body HTML for forward
 */
export const buildForwardQuotedBody = (msg: Loose, originalBody: Loose) => {
  const from = formatQuoteAddresses(msg, 'from');
  const to = formatQuoteAddresses(msg, 'to');
  const cc = formatQuoteAddresses(msg, 'cc');
  const dateStr = formatAttributionDate(msg?.date || msg?.dateMs);
  const subject = msg?.subject || '';

  const headerLines = [
    '---------- Forwarded message ---------',
    `From: ${from}`,
    `Date: ${dateStr}`,
    `Subject: ${subject}`,
    `To: ${to}`,
    // (the other recipients of the original, when it had any)
    ...(cc ? [`Cc: ${cc}`] : []),
  ]
    .map(escapeQuoteText)
    .join('<br>');

  const encoded = encodeRawHtml(originalBody);

  return `<p><br></p><p><br></p><p><br></p><p class="fe-reply-attribution">${headerLines}</p><blockquote data-raw-html="${encoded}" data-raw-variant="forward"></blockquote>`;
};

/**
 * Add RE: prefix if not already present
 */
export const addReplyPrefix = (subject: Loose) => {
  if (!subject) return 'Re: ';
  const trimmed = subject.trim();
  if (/^re:\s*/i.test(trimmed)) return trimmed;
  return `Re: ${trimmed}`;
};

/**
 * Add Fwd: prefix if not already present
 */
export const addForwardPrefix = (subject: Loose) => {
  if (!subject) return 'Fwd: ';
  const trimmed = subject.trim();
  if (/^fwd?:\s*/i.test(trimmed)) return trimmed;
  return `Fwd: ${trimmed}`;
};

/**
 * Everything about a reply but its quoted body: who it goes to, which of
 * the user's addresses it comes from, and the headers that keep it in its
 * thread. Shared by the mailbox and the desktop message tab, so a reply is
 * addressed and threaded the same wherever it is started.
 */
export const buildReplyPrefill = (msg: Loose, options: { replyAll?: boolean } = {}) => {
  // Reply from the address the message was sent to (see pickOwnAddress).
  // Using the sender's address would make the API reject the send with
  // "From header must be equal to ...".
  const replyFromAddress = pickOwnAddress(msg);
  const targets = computeReplyTargets(msg, { ...options, fromAddress: replyFromAddress });
  const headerRecord =
    msg?.nodemailer?.headers?.['message-id'] || msg?.nodemailer?.headers?.['Message-ID'];
  const headerValue = headerRecord?.value || headerRecord?.text || headerRecord;
  const headerId = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  // Only ever the message's own Message-ID. The id this app or the server
  // knows the message by means nothing to the person replied to, and as
  // In-Reply-To it breaks the thread in their mail app.
  const inReplyTo =
    msg?.message_id ||
    msg?.messageId ||
    msg?.header_message_id ||
    msg?.headerMessageId ||
    msg?.['Message-ID'] ||
    msg?.['message-id'] ||
    msg?.nodemailer?.messageId ||
    msg?.nodemailer?.message_id ||
    headerId ||
    '';

  // Build References header per RFC 2822:
  // New References = original message's References + original message's Message-ID
  const parentRefs = parseReferences(
    msg?.references ||
      msg?.References ||
      msg?.nodemailer?.references ||
      msg?.nodemailer?.headers?.references ||
      msg?.nodemailer?.headers?.References,
  );
  const normalizedInReplyTo = inReplyTo
    ? inReplyTo.startsWith('<')
      ? inReplyTo
      : `<${inReplyTo}>`
    : '';
  // Append the parent's Message-ID if not already in the chain
  const refsArray = [...parentRefs];
  if (normalizedInReplyTo && !refsArray.includes(normalizedInReplyTo)) {
    refsArray.push(normalizedInReplyTo);
  }
  const references = refsArray.join(' ');

  return {
    subject: addReplyPrefix(msg?.subject),
    from: replyFromAddress,
    // The account the message is in: its draft is kept there, and the
    // message is flagged as answered there (All inboxes: not the one on screen).
    account: ownAccountOf(msg),
    to: targets.to,
    cc: targets.cc,
    date: msg?.date || msg?.dateMs,
    // Bracketed, since an encrypted send writes it into the raw headers as is
    inReplyTo: normalizedInReplyTo,
    references,
    replyToMessageId: getMessageApiId(msg) || null,
    replyToMessageFolder: msg?.folder || null,
  };
};

/**
 * Reply to a message
 * Opens compose immediately and loads body asynchronously
 */
export const replyTo = async (msg: Loose, options = {}) => {
  if (!composeModalRef) return;
  const prefill = buildReplyPrefill(msg, options);
  const inReplyTo = prefill.inReplyTo;

  // Fetch body from cache (no network request)
  const quotedBody = getMessageBodyForReply(msg)
    .catch((err) => {
      warn('[replyTo] Failed to load body:', err);
      return '';
    })
    // Without a cached body, use the snippet (no error shown)
    .then((body) => buildReplyQuotedBody(msg, body || msg?.snippet || msg?.textContent || ''));

  // Open compose immediately with loading state
  const opening = composeModalRef.reply?.({
    ...prefill,
    html: '<p><br></p>', // Start with empty paragraph for cursor position
    bodyLoading: true, // Signal that body is loading
    quotedBody, // For a compose that updateReplyBody cannot reach
  });

  // The quote goes into the reply, which opens once the message on screen is saved
  await opening;
  composeModalRef.updateReplyBody?.(await quotedBody, { inReplyTo, focusTop: true });
};

export const replyAll = (msg: Loose) => replyTo(msg, { replyAll: true });

const replyDraftDeps: ReplyDraftDeps = {
  prefill: buildReplyPrefill as ReplyDraftDeps['prefill'],
  body: getMessageBodyForReply,
  quote: buildReplyQuotedBody,
  signature: (acct) => LocalSettings.getSignature(acct),
  listDrafts: (acct) => db.drafts.where('account').equals(acct).toArray(),
  saveDraft,
};

/**
 * "Draft reply with AI" (utils/ai/reply-draft.ts): have the account's AI
 * Assistant write a reply to the message, save it as a draft and open it in
 * compose to review. If the message already has a reply draft, that one is
 * opened and nothing is written. Never sends.
 *
 * Resolves to null when it was cancelled or the account changed meanwhile;
 * rejects with an AiError that says what went wrong.
 */
export const draftReplyWithAssistant = async (
  msg: Loose,
  { locked = false, signal }: { locked?: boolean; signal?: AbortSignal } = {},
) => {
  if (!msg || !composeModalRef?.open) return null;
  // The account the message is in writes and keeps the draft: its AI settings,
  // signature and address, also from All inboxes.
  const onScreen = Local.get('email') || 'default';
  const account = accountOfMessage(msg);
  const result = await draftReplyWithAi({ account, message: msg, locked, signal }, replyDraftDeps);
  // (another account was opened while it was written)
  if (signal?.aborted || (Local.get('email') || 'default') !== onScreen) return null;
  composeModalRef.open({ draftId: result.draftId, account });
  return result;
};

/**
 * The row with the Reply-To of the message's own headers, where the row has
 * none. The reader adds it when a message is opened; a row may lack it.
 */
const withReplyTo = async (msg: Loose) => {
  if (getReplyToList(msg).length) return msg;
  const cached = await db.messageBodies.get([accountOfMessage(msg), getMessageApiId(msg)]);
  const meta = cached?.meta;
  if (!meta) return msg;
  const replyTo = getReplyToList({
    reply_to: meta.reply_to,
    nodemailer: meta.nodemailer,
    headers: meta.headers || meta.rawHeaders,
    headerLines: meta.headerLines,
    raw: meta.raw,
  });
  return replyTo.length ? { ...msg, reply_to: replyTo } : msg;
};

/**
 * The message with its text at hand. A row of the list may never have been
 * opened here, and may lack who wrote it, so what is missing is asked for.
 * Drafting from the preview line alone would answer half a question.
 *
 * An encrypted message is read when a key unlocked or saved here opens it,
 * without asking for a passphrase. Without App Lock its text is not kept on
 * disk, so even one that was just read is decrypted again.
 */
const readForReview = async (msg: Loose) => {
  const cached = await getMessageBodyForReply(msg);
  const readable = isPgpEncrypted(cached) ? '' : cached;
  if (readable && buildReplyPrefill(msg).to.length) {
    return { message: await withReplyTo(msg), html: readable };
  }
  const load = async (raw: boolean) => {
    try {
      const folder = msg.folder_path || msg.folder;
      return await fetchMessageDetail(msg, getMessageApiId(msg), folder, raw);
    } catch (err) {
      warn('[mailboxActions] could not load a message to draft a reply', err);
      throw new AiError('empty', aiText('errors.messageNotLoaded'));
    }
  };
  const contentOf = (detail: Loose) => detailHtml(detail) || detailText(detail);
  const isEncrypted = (detail: Loose) =>
    isPgpEncrypted(contentOf(detail)) ||
    isPgpEncrypted(detail?.raw) ||
    detailAttachmentList(detail).some((att) => /pgp-encrypted/i.test(att?.contentType || ''));

  let detail = await load(Boolean(!readable && msg.pgpEncrypted));
  // Only the source holds all of an encrypted message.
  if (!readable && !detail?.raw && (isEncrypted(detail) || !contentOf(detail))) {
    detail = await load(true);
  }
  const known = Object.fromEntries(
    Object.entries(msg).filter(([, value]) => value != null && value !== ''),
  );
  const message = { ...detail, ...known };
  if (readable) return { message, html: readable };
  const encrypted = isEncrypted(detail);
  const html = encrypted
    ? await decryptedBody(String(detail?.raw || contentOf(detail)), {
        account: accountOfMessage(msg),
      })
    : sanitizeHtml(contentOf(detail)).html;
  if (html) return { message, html };
  throw encrypted
    ? new AiError('encrypted', aiText('errors.stillEncrypted'))
    : new AiError('empty', aiText('errors.messageNotLoaded'));
};

/** Why no reply is written for a message, from what this device knows of it. */
const reviewSkipReason = async (msg: Loose, lockedId: string | null) => {
  const account = accountOfMessage(msg);
  // Drafted before, perhaps on another device: the label travels, the
  // record of the draft does not.
  if (awaitsReview(msg, account)) return 'existing' as const;
  const { inReplyTo, replyToMessageId } = buildReplyPrefill(msg);
  const answers = {
    id: replyDraftId(account, inReplyTo || String(replyToMessageId || '')),
    inReplyTo,
    messageId: replyToMessageId as string | null,
  };
  if (findReplyDraft(await replyDraftDeps.listDrafts(account), answers)) {
    return 'existing' as const;
  }
  // Open in the reader, which could not decrypt it.
  return lockedId != null && msg.id === lockedId ? ('encrypted' as const) : null;
};

/**
 * "Draft for review with AI": reply drafts for these messages, saved in
 * Drafts without opening compose. Each message drafted for gets the
 * account's review label, once its draft is saved. Never sends.
 */
export const draftForReview = (
  msgs: Loose,
  {
    lockedId = null,
    signal,
    onProgress,
  }: {
    lockedId?: string | null;
    signal?: AbortSignal;
    onProgress?: (index: number, total: number) => void;
  } = {},
): Promise<ReviewResult> =>
  draftAllForReview(
    msgs,
    async (msg) => {
      const account = accountOfMessage(msg);
      const { message, html } = await readForReview(msg);
      const result = await draftReplyWithAi(
        { account, message, locked: lockedId != null && msg.id === lockedId, signal },
        { ...replyDraftDeps, body: async () => html },
      );
      if (!result.existing) {
        const label = reviewLabelOf(account);
        await contextLabel(msg, label, { action: 'add', silent: true, optional: true });
        await mergeNewLabels([{ labels: [label] }], account);
      }
      return result;
    },
    { check: (msg) => reviewSkipReason(msg, lockedId), signal, onProgress },
  );

/** Open the draft that waits for review for this message. False when there is none to find. */
export const openReviewDraft = async (msg: Loose): Promise<boolean> => {
  if (!msg || !composeModalRef?.open) return false;
  const account = accountOfMessage(msg);
  const { inReplyTo } = buildReplyPrefill(msg);
  const answers = { id: '', inReplyTo, messageId: getMessageApiId(msg) as string | null };
  const draft = findReplyDraft(await replyDraftDeps.listDrafts(account), answers);
  if (draft) {
    composeModalRef.open({ draftId: draft.id, account });
    return true;
  }
  // Written on another device: the copy on the server, if the list has it.
  const bareId = (value: unknown) => String(value || '').replace(/[<>\s]/g, '');
  const folder = getEffectiveSettingValue('drafts_folder', { account }) || 'Drafts';
  const rows = await db.messages.where('[account+folder]').equals([account, folder]).toArray();
  const row = rows.find(
    (entry: Loose) => bareId(inReplyTo) && bareId(entry.in_reply_to) === bareId(inReplyTo),
  );
  if (!row) return false;
  await openServerDraft({ ...row, account });
  return true;
};

export const forwardMessage = async (msg: Loose) => {
  if (!composeModalRef) return;

  // Try to get cached body first
  const messageBodyValue = await getMessageBodyForReply(msg);

  // Use fallback values if body is not available (same as replyTo)
  const bodyToUse = messageBodyValue || msg?.snippet || msg?.textContent || '';
  const quotedBody = buildForwardQuotedBody(msg, bodyToUse);

  // A forward carries the original's files. Only fetch when the message reports
  // some — the request pulls the whole message body, so it is not worth making
  // every plain forward wait on it. The flag is spelled differently depending
  // on where the record came from, so accept any of them.
  const hasAttachments = messageReportsAttachments(msg);
  const attachments = hasAttachments ? await getForwardAttachments(msg) : [];
  if (!hasAttachments) {
    warn('[forward] skipped the attachment fetch — no attachment flag on the record', {
      has_attachment: msg?.has_attachment,
      has_attachments: msg?.has_attachments,
      hasAttachments: msg?.hasAttachments,
      attachments: Array.isArray(msg?.attachments) ? msg.attachments.length : undefined,
    });
  }

  const forwardFromAddress = pickOwnAddress(msg);

  composeModalRef.forward?.({
    subject: addForwardPrefix(msg?.subject),
    from: forwardFromAddress,
    account: ownAccountOf(msg),
    html: quotedBody,
    attachments,
  });
};

/**
 * Search handler
 */
export const onSearch = async (term: Loose) => {
  try {
    await mailboxStore.actions.searchMessages(term);
  } catch (err) {
    warn('[mailboxActions] search failed', err);
    mailboxStore.state.query.set(term || '');
  }
};

/**
 * Load messages (wrapper)
 */
export const loadMessages = () => {
  return mailboxStore.actions.loadMessages();
};

/**
 * Get selected conversations
 */
export const getSelectedConversations = () => {
  const selectedIds = get(mailboxStore.state.selectedConversationIds);
  const conversations = get(mailboxStore.state.filteredConversations);
  return conversations.filter((c) => selectedIds.includes(c.id));
};

/**
 * Get selected messages from conversations
 */
export const getSelectedMessagesFromConversations = () => {
  const convs = getSelectedConversations();
  return convs.flatMap((c) => c.messages || []);
};

/**
 * Bulk move selected conversations
 */
export const bulkMoveTo = async (target: Loose) => {
  const messages = getSelectedMessagesFromConversations();
  if (!messages.length || !target) return;

  let successCount = 0;
  for (const msg of messages) {
    const result = await mailboxStore.actions.moveMessage(msg, target, { stayInFolder: true });
    if (result.success) successCount++;
  }

  mailboxStore.state.selectedConversationIds.set([]);
  bulkMoveOpen.set(false);

  if (successCount > 0) {
    toastsRef?.show?.(
      i18n.t('ui.messages.mailboxActions.movedMessages', { count: successCount }),
      'success',
    );
    await mailboxStore.actions.loadMessages();
  } else {
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.failedToMoveMessages'), 'error');
  }
};

/**
 * Context menu: move message
 */
export const contextMoveTo = async (msg: Loose, target: Loose) => {
  if (!msg || !target) return;
  const result = await mailboxStore.actions.moveMessage(msg, target, { stayInFolder: true });
  if (result.success) {
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.messageMoved'), 'success');
    await mailboxStore.actions.loadMessages();
  } else {
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.failedToMoveMessage'), 'error');
  }
};

// verb is 'Applied' or 'Removed'; queued says it waits to sync when online.
const labelChangeToast = (verb: string, label: string, queued: boolean) =>
  verb === 'Removed'
    ? queued
      ? i18n.t('ui.messages.mailboxActions.removedLabelQueued', { label })
      : i18n.t('ui.messages.mailboxActions.removedLabel', { label })
    : queued
      ? i18n.t('ui.messages.mailboxActions.appliedLabelQueued', { label })
      : i18n.t('ui.messages.mailboxActions.appliedLabel', { label });

/**
 * Context menu: label message (placeholder)
 */
export const contextLabel = async (msgOrLabel: Loose, labelMaybe: Loose, options: Loose = {}) => {
  const msg = labelMaybe
    ? msgOrLabel
    : msgOrLabel && msgOrLabel.id
      ? msgOrLabel
      : get(mailboxStore.state.selectedMessage);
  const label = labelMaybe || msgOrLabel;
  // (optional: the app sets this label itself, and can do without it)
  const { action = 'toggle', silent = false, optional = false } = options || {};
  if (!msg || !label) return;
  const msgId = msg?.id;
  const messageList = get(mailboxStore.state.messages) || [];
  const latest = msgId != null ? messageList.find((entry) => sameMessage(entry, msg)) : null;
  const targetMsg = latest || msg;
  // Canonicalize to the backend's stored form (lowercase) so the optimistic
  // value equals what the server persists — otherwise a "Work" tag shows now
  // but the server returns "work" on refresh and the chip mismatches/vanishes.
  const labelId = canonicalizeLabelKeyword(
    typeof label === 'object' ? label.id || label.keyword || label.value || label.name : label,
  );
  // (a row of All inboxes names its own account)
  const account = accountOfMessage(msg);
  const currentLabels = Array.isArray(targetMsg.labels)
    ? targetMsg.labels.map(canonicalizeLabelKeyword)
    : [];
  const hasLabel = currentLabels.includes(labelId);
  let nextLabels = currentLabels;
  if (action === 'add') {
    if (hasLabel) return;
    nextLabels = currentLabels.concat(labelId);
  } else if (action === 'remove') {
    if (!hasLabel) return;
    nextLabels = currentLabels.filter((l: Loose) => l !== labelId);
  } else {
    nextLabels = hasLabel
      ? currentLabels.filter((l: Loose) => l !== labelId)
      : currentLabels.concat(labelId);
  }

  // Optimistic update in memory
  const msgs = get(mailboxStore.state.messages);
  mailboxStore.state.messages.update((list) =>
    list.map((m) => (sameMessage(m, targetMsg) ? { ...m, labels: nextLabels } : m)),
  );
  const selectedMsg = get(mailboxStore.state.selectedMessage);
  if (sameMessage(selectedMsg, targetMsg)) {
    mailboxStore.state.selectedMessage.set({ ...selectedMsg!, labels: nextLabels });
  }

  const apiId = getMessageApiId(targetMsg);
  if (!apiId) {
    warn('contextLabel failed: missing message id');
    mailboxStore.state.messages.set(msgs);
    if (sameMessage(selectedMsg, targetMsg)) {
      mailboxStore.state.selectedMessage.set(selectedMsg);
    }
    if (!silent) {
      showMissingMessageIdToast('missingIdLabels');
    }
    return;
  }

  // Held over list reloads until the server reports these labels. Without it
  // a refresh inside the backend's indexing lag put the old labels back, so a
  // chip vanished and then returned with the echo.
  if (msgId != null) {
    mailboxStore.actions.addPendingFlagMutation(msgId, { labels: nextLabels, account });
  }

  // Update IDB cache immediately (optimistic)
  const candidateIds = new Set();
  const addCandidate = (value: unknown) => {
    if (value === undefined || value === null || value === '') return;
    candidateIds.add(value);
    if (typeof value === 'string' && /^\d+$/.test(value)) {
      candidateIds.add(Number(value));
    }
  };
  addCandidate(msgId);
  addCandidate(targetMsg?.uid);
  addCandidate(targetMsg?.message_id);
  addCandidate(targetMsg?.header_message_id);

  for (const candidate of candidateIds) {
    await db.messages
      .where('[account+id]')
      .equals([account, candidate])
      .modify({ labels: nextLabels })
      .catch(() => {});
  }
  // The reader puts the real subject of an encrypted message on the message
  // it has open. Without App Lock that subject may not be kept on disk
  // (pgp-plaintext-policy.ts), and the search index is on disk, so such a
  // message is indexed from its stored row, which has the placeholder.
  let toIndex: Record<string, unknown> | null = { ...targetMsg, labels: nextLabels };
  if (targetMsg.pgpEncrypted && !pgpPlaintextMayPersist()) {
    let stored: Record<string, unknown> | null = null;
    try {
      stored = (await db.messages.get([account, apiId])) || null;
    } catch {
      stored = null;
    }
    toIndex = stored ? { ...stored, labels: nextLabels } : null;
  }
  if (toIndex && isActiveAccount(account)) {
    await searchStore.actions.indexMessages([toIndex as Loose]).catch(() => {});
  }

  const labelList = get(availableLabels);
  const lbl = labelList.find(
    (l) => canonicalizeLabelKeyword(l.id || l.keyword || l.value || l.name) === labelId,
  );
  const labelName = lbl?.name || lbl?.label || lbl?.value || labelId;

  // Sync to server or queue for later. previousLabels lets a permanently
  // failed mutation restore the pre-change label set.
  const mutationPayload = {
    messageId: apiId,
    internalId: msgId,
    subject: targetMsg.subject,
    labels: nextLabels,
    previousLabels: currentLabels,
  };

  if (!isOnline()) {
    await queueMutation('label', mutationPayload, { account });
    if (!silent) {
      const verb =
        action === 'add'
          ? 'Applied'
          : action === 'remove'
            ? 'Removed'
            : hasLabel
              ? 'Removed'
              : 'Applied';
      toastsRef?.show?.(labelChangeToast(verb, labelName, false), 'success');
    }
    return;
  }

  try {
    const sent = await sendMessageUpdate({
      account,
      apiId,
      type: 'label',
      send: (backend: MailBackend) =>
        backend.changeLabels(apiId, { labels: nextLabels, previous: currentLabels }),
      payload: mutationPayload,
    });
    if (!silent) {
      const verb =
        action === 'add'
          ? 'Applied'
          : action === 'remove'
            ? 'Removed'
            : hasLabel
              ? 'Removed'
              : 'Applied';
      toastsRef?.show?.(labelChangeToast(verb, labelName, !sent), 'success');
    }
  } catch (err) {
    warn('contextLabel failed, queuing for retry', err);
    // A server that keeps no labels goes without this one: nothing to report.
    if (optional) await queueOrRevertFailedChange('label', mutationPayload, err, { account });
    else await queueMutation('label', mutationPayload, { account });
    if (!silent) {
      const verb =
        action === 'add'
          ? 'Applied'
          : action === 'remove'
            ? 'Removed'
            : hasLabel
              ? 'Removed'
              : 'Applied';
      toastsRef?.show?.(labelChangeToast(verb, labelName, true), 'success');
    }
  }
};

setReviewLabelRemover((msg, label) =>
  contextLabel(msg, label, { action: 'remove', silent: true, optional: true }),
);

// Max concurrent /v1/folders/:id detail requests when discovering label flags.
// Bounds the fan-out so label load doesn't serialize one round-trip per folder,
// while staying polite to the API.
export const FOLDER_FLAG_FETCH_CONCURRENCY = 6;

/**
 * Load labels for the current account
 */
// Accounts whose cached messages were scanned for label keywords this session
const labelScanDone = new Set<string>();
const LABEL_SCAN_LIMIT = 5000;
// Rows read per page of the label scan
const LABEL_SCAN_PAGE = 2000;
// The first mailbox load after repeated page deaths skips the launch bodies
// prefetch (see isRecoveryBoot); later loads (an account switch) do not.
let recoveryPrefetchSkipped = false;

export const loadLabels = async (options: { includeFolderFlags?: boolean } = {}) => {
  const { includeFolderFlags = false } = options;
  const account = Local.get('email') || 'default';
  const initialAccount = account;
  const labelMap = new Map();
  // Ids the account settings registry returned. These are the labels Settings
  // manages, so they are always kept.
  const registeredIds = new Set();
  // Ids seen on a real message (or folder flag list) during this pass.
  const discoveredIds = new Set();
  // Only set when the registry came from the server. A cached registry says
  // nothing about labels the server dropped, so reconciliation is skipped and
  // the cache is left exactly as it was.
  let registryAuthoritative = false;
  const palette = LABEL_PALETTE;
  const colorFor = (name = '') => {
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
      hash = (hash << 5) - hash + name.charCodeAt(i);
      hash |= 0;
    }
    const idx = Math.abs(hash) % palette.length;
    return palette[idx];
  };
  const normalizeLabel = (flag = '', folderPath = '') => {
    const raw = String(flag || '').trim();
    const id = canonicalizeLabelKeyword(raw);
    if (isHiddenLabel(id)) return null;
    const normalized = raw.replace(/^\$?label/i, '').replace(/^[\s-_]+/, '');
    const readable = normalized || raw.replace(/^[\\$]+/, '');
    const name = readable.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim() || raw;
    return {
      id,
      name,
      color: colorFor(id),
      account,
      folder: folderPath,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  };
  try {
    // Load any cached labels table first
    const cached = await db.labels
      .where('account')
      .equals(account)
      .toArray()
      .catch(() => []);
    // Ids are lowercase keywords, the same form the server stores on
    // messages. Older caches may still hold `Work` next to `work`.
    (cached || []).forEach((l: Loose) => {
      const id = canonicalizeLabelKeyword(l?.id);
      if (!id || isHiddenLabel(id)) return;
      const existing = labelMap.get(id);
      labelMap.set(id, { ...l, ...existing, id });
    });
    // Show the cached labels now. The list was left empty until the registry
    // request below returned, so every labelled row drew grey keyword chips
    // that then changed name, width and colour.
    if (labelMap.size && !(get(availableLabels) || []).length) {
      availableLabels.set(
        Array.from(labelMap.values()).filter((l) => l.id && l.name && !isHiddenLabel(l.id)),
      );
    }
  } catch (err) {
    warn('loadLabels cache failed', err);
  }

  try {
    const registry = await fetchLabelsWithSource(true, { force: true }).catch(() => ({
      labels: get(settingsLabels) || [],
      authoritative: false,
    }));
    const settingsLabelsList = registry?.labels || [];
    registryAuthoritative = Boolean(registry?.authoritative);
    if ((Local.get('email') || 'default') !== initialAccount) return;
    settingsLabelsList.forEach((lbl) => {
      const id = canonicalizeLabelKeyword(lbl.keyword || lbl.id || lbl.name);
      if (!id || isHiddenLabel(id)) return;
      registeredIds.add(id);
      const existing = labelMap.get(id);
      labelMap.set(id, {
        ...existing,
        id,
        name: lbl.name || existing?.name || id,
        color: lbl.color || existing?.color || colorFor(id),
        account,
        discovered: false,
        createdAt: existing?.createdAt || Date.now(),
        updatedAt: Date.now(),
      });
    });
  } catch (err) {
    warn('loadLabels settings labels failed', err);
  }

  // Scan cached messages for keywords when there is something to learn: either
  // nothing is known yet (first load), or the cache holds entries the registry
  // did not return and we need to know which of those are still on a message.
  //
  // The second case is self-limiting. Once the reconcile below drops the
  // entries no message carries, later loads have no unverified ids left and
  // skip the scan, so the full-table read happens once and not on every load.
  //
  // An account with no labels at all used to rescan on every load: the scan
  // found nothing, so the map stayed empty and the next load scanned again,
  // reading the whole account's cache on the main thread each time. Once per
  // session is enough, and the read is capped.
  const unverifiedIds = [...labelMap.keys()].filter((id) => !registeredIds.has(id));
  const firstScanThisSession = labelMap.size === 0 && !labelScanDone.has(account);
  if (firstScanThisSession || (registryAuthoritative && unverifiedIds.length > 0)) {
    labelScanDone.add(account);
    try {
      // The reconcile pass reads everything: it decides which unregistered
      // labels are still on a message, and a capped read would drop real ones.
      // Only the labels field, a page at a time: it is stored in the clear, so
      // nothing is decrypted, and whole rows are never copied here. Reading
      // every row of the account decrypted (twice over with two accounts) at
      // each launch was one of the spikes that ended the app's page on iOS.
      const scanLimit =
        firstScanThisSession && !unverifiedIds.length ? LABEL_SCAN_LIMIT : Number.POSITIVE_INFINITY;
      const allMessages: Array<{ labels?: unknown[] }> = [];
      for (let offset = 0; offset < scanLimit; offset += LABEL_SCAN_PAGE) {
        if ((Local.get('email') || 'default') !== initialAccount) break;
        const size = Math.min(LABEL_SCAN_PAGE, scanLimit - offset);
        const page = ((await db.messages
          .where('account')
          .equals(account)
          .offset(offset)
          .limit(size)
          .pickFields(['labels'])
          .catch(() => [])) || []) as Array<{ labels?: unknown[] }>;
        for (const row of page) if (row?.labels?.length) allMessages.push(row);
        if (page.length < size) break;
      }
      for (const msg of allMessages) {
        if ((Local.get('email') || 'default') !== initialAccount) break;
        for (const lbl of msg.labels || []) {
          const key = canonicalizeLabelKeyword(lbl);
          if (!key || isHiddenLabel(key)) continue;
          discoveredIds.add(key);
          if (!labelMap.has(key)) {
            labelMap.set(key, {
              id: key,
              name: key,
              color: colorFor(key),
              account,
              discovered: true,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            });
          }
        }
      }
    } catch (err) {
      warn('loadLabels from messages failed', err);
    }
  }

  if (includeFolderFlags) {
    try {
      let folderList = get(mailboxStore.state.folders) || [];
      if (!folderList.length) {
        await mailboxStore.actions.loadFolders();
        folderList = get(mailboxStore.state.folders) || [];
      }
      if ((Local.get('email') || 'default') !== initialAccount) return;
      // Fetch folder details with bounded concurrency instead of one
      // sequential round-trip per folder. Results are kept in folder order and
      // merged afterwards so the first-write-wins behaviour is unchanged.
      const details: Array<{ folder: (typeof folderList)[number]; flags: string[] } | null> =
        new Array(folderList.length).fill(null);
      let cursor = 0;
      const fetchNext = async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= folderList.length) return;
          const folder = folderList[idx];
          if (!folder?.id) continue;
          try {
            const detail = await requireMailBackend(initialAccount).getFolder(folder.id);
            details[idx] = { folder, flags: detail?.flags || detail?.Flags || [] };
          } catch (err) {
            warn('loadLabels folder detail failed', err);
          }
        }
      };
      const workers = Math.min(FOLDER_FLAG_FETCH_CONCURRENCY, folderList.length);
      await Promise.all(Array.from({ length: workers }, fetchNext));
      // Merge in original folder order to preserve first-write-wins per label id.
      for (const entry of details) {
        if (!entry) continue;
        (entry.flags || []).forEach((flag) => {
          const label = normalizeLabel(flag, entry.folder.path);
          if (!label) return;
          discoveredIds.add(label.id);
          if (!labelMap.has(label.id)) {
            labelMap.set(label.id, { ...label, discovered: true });
          }
        });
      }
    } catch (err) {
      warn('loadLabels from folders failed', err);
    }
  }

  if ((Local.get('email') || 'default') !== initialAccount) return;

  // Reconcile against the registry. Anything the server still knows about is
  // kept; anything else survives only while a message actually carries it.
  //
  // Without this the labels table was append-only: loadLabels seeded itself
  // from its own cache, merged the registry on top, then wrote the union back,
  // so a keyword that reached the cache once (from a message, a folder's
  // PERMANENTFLAGS, or a label deleted afterwards) reappeared in the filter
  // dropdown forever while Settings, which reads the registry alone, showed
  // nothing. That mismatch is the "phantom label" report.
  const normalized = Array.from(labelMap.values()).filter((l) => {
    if (!l.id || !l.name || isHiddenLabel(l.id)) return false;
    if (!registryAuthoritative) return true;
    return registeredIds.has(l.id) || discoveredIds.has(l.id);
  });
  availableLabels.set(normalized);
  try {
    await db.labels
      .where('account')
      .equals(account)
      .delete()
      .catch(() => {});
    if (normalized.length) {
      await db.labels.bulkPut(
        normalized.map((l) => ({
          ...l,
          account,
        })),
      );
    }
  } catch (err) {
    warn('loadLabels persist failed', err);
  }
};

/**
 * Incrementally merge labels discovered in a batch of messages
 * into the availableLabels store and db.labels table.
 * Called after messages are loaded/synced to avoid a full table scan.
 */
export const mergeNewLabels = async (messages: Loose, account: Loose) => {
  if (!messages?.length) return;
  const existing = get(availableLabels) || [];
  const existingIds = new Set(existing.map((l) => canonicalizeLabelKeyword(l.id)));
  const palette = LABEL_PALETTE;
  const colorFor = (name = '') => {
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
      hash = (hash << 5) - hash + name.charCodeAt(i);
      hash |= 0;
    }
    return palette[Math.abs(hash) % palette.length];
  };
  const newLabels = [];
  for (const msg of messages) {
    for (const lbl of msg.labels || []) {
      const key = canonicalizeLabelKeyword(lbl);
      if (!key || existingIds.has(key)) continue;
      if (isHiddenLabel(key)) continue;
      existingIds.add(key);
      // Raw keyword as the name, same as the loadLabels scan and a label
      // created from Settings. Prettifying here gave the same keyword two
      // different names depending on which path found it first.
      newLabels.push({
        id: key,
        name: key,
        color: colorFor(key),
        account,
        // Discovered from a message keyword, not registered in settings.
        // loadLabels drops these again once no message carries them.
        discovered: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
  }
  if (!newLabels.length) return;
  const activeAccount = Local.get('email') || 'default';
  if (activeAccount !== account) return;
  availableLabels.set([...existing, ...newLabels]);
  try {
    await db.labels.bulkPut(newLabels);
  } catch {
    // Best effort
  }
};

/**
 * Create a label and refresh available labels
 */
export const createLabel = async (name: Loose, color = '') => {
  const validation = validateLabelName(name);
  if (!validation.ok) {
    toastsRef?.show?.(validation.error!, 'error');
    return { success: false, error: validation.error };
  }
  const trimmed = validation.value;
  try {
    const res = await createSettingsLabel({
      keyword: trimmed,
      name: trimmed,
      color: color || undefined,
    });
    if (!res?.success) {
      if (res?.blocked) return { success: false, blocked: true };
      const msg = res?.error || i18n.t('ui.messages.mailboxActions.failedToCreateLabel');
      toastsRef?.show?.(msg, 'error');
      return { success: false, error: msg };
    }
    await loadLabels();
    toastsRef?.show?.(
      i18n.t('ui.messages.mailboxActions.createdLabel', { label: trimmed }),
      'success',
    );
    return { success: true, label: res.label };
  } catch (err: Loose) {
    warn('createLabel failed', err);
    if (isDemoBlockedError(err)) return { success: false, blocked: true };
    const msg = err?.message || i18n.t('ui.messages.mailboxActions.failedToCreateLabel');
    toastsRef?.show?.(msg, 'error');
    return { success: false, error: msg };
  }
};

/**
 * Update a label and refresh available labels
 */
export const updateLabel = async (keyword: Loose, updates: Loose = {}) => {
  const name = updates?.name;
  if (name) {
    const validation = validateLabelName(name);
    if (!validation.ok) {
      toastsRef?.show?.(validation.error!, 'error');
      return { success: false, error: validation.error };
    }
  }
  try {
    const res = await updateSettingsLabel(keyword, updates);
    if (!res?.success) {
      if (res?.blocked) return { success: false, blocked: true };
      const msg = res?.error || i18n.t('ui.messages.mailboxActions.failedToUpdateLabel');
      toastsRef?.show?.(msg, 'error');
      return { success: false, error: msg };
    }
    await loadLabels();
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.labelUpdated'), 'success');
    return { success: true };
  } catch (err: Loose) {
    warn('updateLabel failed', err);
    if (isDemoBlockedError(err)) return { success: false, blocked: true };
    const msg = err?.message || i18n.t('ui.messages.mailboxActions.failedToUpdateLabel');
    toastsRef?.show?.(msg, 'error');
    return { success: false, error: msg };
  }
};

/**
 * Delete a label and refresh available labels
 */
export const deleteLabel = async (keyword: Loose) => {
  try {
    const res = await deleteSettingsLabel(keyword);
    if (!res?.success) {
      if (res?.blocked) return { success: false, blocked: true };
      const msg = res?.error || i18n.t('ui.messages.mailboxActions.failedToDeleteLabel');
      toastsRef?.show?.(msg, 'error');
      return { success: false, error: msg };
    }
    await loadLabels();
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.labelDeleted'), 'success');
    return { success: true };
  } catch (err: Loose) {
    warn('deleteLabel failed', err);
    if (isDemoBlockedError(err)) return { success: false, blocked: true };
    const msg = err?.message || i18n.t('ui.messages.mailboxActions.failedToDeleteLabel');
    toastsRef?.show?.(msg, 'error');
    return { success: false, error: msg };
  }
};

/**
 * Promote a discovered keyword (one seen on messages but absent from the
 * account label registry) into a managed label. Keeps the keyword as-is so
 * messages already carrying it match the new definition; only name and color
 * are chosen by the user.
 */
export const adoptDiscoveredLabel = async (
  keyword: string,
  options: { name?: string; color?: string; reload?: boolean } = {},
) => {
  const { name, color = '', reload = true } = options || {};
  const keywordCheck = validateLabelName(keyword);
  if (!keywordCheck.ok) {
    toastsRef?.show?.(keywordCheck.error!, 'error');
    return { success: false, error: keywordCheck.error };
  }
  const nameCheck = validateLabelName(name || keywordCheck.value);
  if (!nameCheck.ok) {
    toastsRef?.show?.(nameCheck.error!, 'error');
    return { success: false, error: nameCheck.error };
  }
  try {
    const res = await createSettingsLabel({
      keyword: keywordCheck.value,
      name: nameCheck.value,
      color: color || undefined,
    });
    if (!res?.success) {
      if (res?.blocked) return { success: false, blocked: true };
      const msg = res?.error || i18n.t('ui.messages.mailboxActions.failedToAddLabel');
      toastsRef?.show?.(msg, 'error');
      return { success: false, error: msg };
    }
    if (reload) {
      await loadLabels();
      toastsRef?.show?.(
        i18n.t('ui.messages.mailboxActions.addedLabel', { label: nameCheck.value }),
        'success',
      );
    }
    return { success: true, label: res.label };
  } catch (err: unknown) {
    warn('adoptDiscoveredLabel failed', err);
    if (isDemoBlockedError(err)) return { success: false, blocked: true };
    const msg = (err as Error)?.message || i18n.t('ui.messages.mailboxActions.failedToAddLabel');
    toastsRef?.show?.(msg, 'error');
    return { success: false, error: msg };
  }
};

// Max concurrent per-message label updates when stripping a discovered keyword.
export const DISCOVERED_LABEL_REMOVE_CONCURRENCY = 4;

/**
 * Strip a discovered keyword from every cached message that carries it. A
 * discovered label has no registry entry to delete, so removing it from the
 * messages is the only way to make it go away; loadLabels then drops it on
 * the next reconcile because nothing carries it anymore.
 *
 * Each message goes through contextLabel so the change is optimistic, cached,
 * indexed, and queued for retry when offline, exactly like a manual untag.
 */
export const removeDiscoveredLabel = async (keyword: string) => {
  const account = Local.get('email') || 'default';
  const target = canonicalizeLabelKeyword(keyword);
  if (!target) {
    return {
      success: false,
      error: i18n.t('ui.messages.mailboxActions.labelRequired'),
      removed: 0,
      failed: 0,
    };
  }
  type CachedMessage = { id?: string | number; labels?: unknown[] };
  let carriers: CachedMessage[] = [];
  try {
    const all = await db.messages
      .where('account')
      .equals(account)
      .toArray()
      .catch(() => []);
    carriers = ((all || []) as CachedMessage[]).filter((m) =>
      (m?.labels || []).some((l) => canonicalizeLabelKeyword(l) === target),
    );
  } catch (err) {
    warn('removeDiscoveredLabel scan failed', err);
  }

  let removed = 0;
  let failed = 0;
  let cursor = 0;
  const next = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= carriers.length) return;
      if ((Local.get('email') || 'default') !== account) return;
      try {
        await contextLabel(carriers[idx], target, { action: 'remove', silent: true });
        removed += 1;
      } catch (err) {
        failed += 1;
        warn('removeDiscoveredLabel message update failed', err);
      }
    }
  };
  const workers = Math.min(DISCOVERED_LABEL_REMOVE_CONCURRENCY, carriers.length);
  await Promise.all(Array.from({ length: workers }, next));

  if ((Local.get('email') || 'default') !== account) {
    return {
      success: false,
      error: i18n.t('ui.messages.mailboxActions.accountChanged'),
      removed,
      failed,
    };
  }

  if (failed === 0) {
    // Drop it eagerly so the filter dropdown updates now; the reconcile in
    // loadLabels would otherwise wait for the next authoritative registry
    // fetch, which never comes while offline.
    const remaining = ((get(availableLabels) || []) as Array<{ id?: string }>).filter(
      (l) => canonicalizeLabelKeyword(l?.id) !== target,
    );
    availableLabels.set(remaining);
    try {
      const rows = await db.labels
        .where('account')
        .equals(account)
        .toArray()
        .catch(() => []);
      for (const row of (rows || []) as Array<{ id?: string }>) {
        if (canonicalizeLabelKeyword(row?.id) !== target) continue;
        await db.labels.delete([account, row.id]).catch(() => {});
      }
    } catch (err) {
      warn('removeDiscoveredLabel cache prune failed', err);
    }
    toastsRef?.show?.(
      removed === 1
        ? i18n.t('ui.messages.mailboxActions.removedLabelFromOne')
        : i18n.t('ui.messages.mailboxActions.removedLabelFromMany', { count: removed }),
      'success',
    );
  } else {
    toastsRef?.show?.(
      i18n.t('ui.messages.mailboxActions.removedLabelPartial', { count: removed, failed }),
      'error',
    );
  }
  return { success: failed === 0, removed, failed };
};

/**
 * Update storage statistics
 */
// Last-known server storage figures are cached per account so the display is
// available immediately on load/switch and never blanks while the live
// /v1/account fetch is in flight (or if it transiently returns no quota).
const STORAGE_STATS_PREFIX = 'storage_stats_';

export const seedStorageStats = (requestedAccount?: string | null) => {
  const account = requestedAccount || Local.get('email') || 'default';
  try {
    const raw = Local.get(`${STORAGE_STATS_PREFIX}${account}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (isRealQuota(parsed?.total)) {
        storageUsed.set(parsed.used || 0);
        storageTotal.set(parsed.total);
        return;
      }
    }
  } catch {
    // ignore malformed cache
  }
  // No cached figure for this account, so clear it: we never want to show the
  // previous account's usage while the live fetch runs.
  storageUsed.set(0);
  storageTotal.set(0);
};

const customServerStorage = async (account: string) => {
  // Only the IMAP backend can say; asked for by what it offers, not its class.
  const backend = getMailBackend(account) as
    (MailBackend & { storage?: () => Promise<{ used: number; total: number } | null> }) | null;
  return backend?.isReady() && typeof backend.storage === 'function' ? backend.storage() : null;
};

export const updateStorageStats = async (requestedAccount?: string, { force = false } = {}) => {
  const account = requestedAccount || Local.get('email') || 'default';
  try {
    // An account on a custom mail server asks that server (the IMAP QUOTA
    // extension). It has no Forward Email account to ask.
    const onCustomServer = Boolean(imapSettingsFor(account));
    const custom = onCustomServer ? await customServerStorage(account) : null;
    // Get storage from Account endpoint (same as old MailboxView)
    const res = onCustomServer ? null : ((await fetchAccountData({ force })) as Loose);
    // Verify account hasn't switched while the request was in-flight
    const activeNow = Local.get('email') || 'default';
    if (activeNow !== account) return;
    const used = custom?.used || res?.storage_used || res?.storage_used_by_aliases || 0;
    const total =
      custom?.total ||
      res?.storage_quota ||
      res?.max_quota_per_alias ||
      res?.max_quota ||
      res?.max_quota_per_aliases ||
      0;
    if (onCustomServer && !total) {
      // The server sets no limit (or stopped saying): no meter, and no
      // figure left over from when it did.
      storageUsed.set(0);
      storageTotal.set(0);
      Local.remove?.(`${STORAGE_STATS_PREFIX}${account}`);
    }
    if (total && !isRealQuota(total)) {
      // A limit no mailbox has: the server sets none (Workspace pooling).
      storageUsed.set(0);
      storageTotal.set(0);
      Local.remove?.(`${STORAGE_STATS_PREFIX}${account}`);
    } else if (total) {
      storageUsed.set(used);
      storageTotal.set(total);
      try {
        Local.set(`${STORAGE_STATS_PREFIX}${account}`, JSON.stringify({ used, total }));
      } catch {
        // cache write is best-effort
      }
    }
  } catch (err) {
    warn('Account storage stats failed (non-blocking)', err);
  }

  try {
    // Get local storage stats
    if (navigator.storage && navigator.storage.estimate) {
      const estimate = await navigator.storage.estimate();
      localUsage.set(estimate.usage || 0);
      localQuota.set(estimate.quota || 0);
    }
  } catch (err) {
    warn('Local storage estimate failed', err);
  }

  try {
    // Get index stats from DB
    const messageCount = await db.messages.count().catch(() => 0);
    indexCount.set(messageCount || 0);

    // Rough estimate of index size (not precise)
    const allMessages = await db.messages
      .limit(100)
      .toArray()
      .catch(() => []);
    if (allMessages?.length) {
      const avgSize =
        allMessages.reduce((sum: Loose, m: Loose) => sum + JSON.stringify(m).length, 0) /
        allMessages.length;
      indexSize.set(Math.round(((messageCount || 0) * avgSize) / 1024)); // KB
    }
  } catch (err) {
    warn('Index stats failed', err);
  }
};

/**
 * Toggle body indexing
 */
export const toggleBodyIndexing = () => {
  const current = get(bodyIndexingEnabled);
  const next = !current;
  bodyIndexingEnabled.set(next);
  settingsActions.setBodyIndexing(next);
  searchStore.actions.setIncludeBody(next).catch(() => {
    // Search worker re-init is best-effort.
  });
  toastsRef?.show?.(
    next
      ? i18n.t('ui.messages.mailboxActions.bodyIndexingEnabled')
      : i18n.t('ui.messages.mailboxActions.bodyIndexingDisabled'),
    'info',
  );
};

/**
 * Rebuild search index (placeholder)
 */
export const rebuildFullSearchIndex = async () => {
  toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.rebuildingIndex'), 'info');
  try {
    await searchStore.actions.rebuildFromCache();
    await updateStorageStats();
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.indexRebuildComplete'), 'success');
  } catch (err) {
    warn('rebuildFullSearchIndex failed', err);
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.failedToRebuildIndex'), 'error');
  }
};

/**
 * Rebuild search from cache (placeholder)
 */
export const rebuildSearchFromCache = async () => {
  return rebuildFullSearchIndex();
};

/** Put the accounts in the order given, here and wherever they are listed. */
export const reorderAccounts = (emails: string[]): void => {
  if (!Accounts.reorder(emails)) return;
  const at = (email: string) => emails.indexOf(email);
  accounts.update((list) => [...list].sort((a, b) => at(a.email) - at(b.email)));
};

/**
 * Load accounts list
 */
export const loadAccounts = async () => {
  try {
    // Initialize the accounts system (migrates from old single-account if needed)
    Accounts.init();

    // Load accounts from local storage
    const list = Accounts.getAll();

    // Format accounts for display
    const formattedAccounts = list.map((acct) => ({
      email: acct.email,
      addedAt: acct.addedAt,
      lastActive: acct.lastActive,
    }));

    accounts.set(formattedAccounts);
    loadAccountColors(formattedAccounts.map((acct) => acct.email));

    // Set current account
    const activeEmail = Accounts.getActive() || Local.get('email');
    if (activeEmail) {
      currentAccount.set(activeEmail);
      loadProfileName(activeEmail);
      loadProfileImage(activeEmail);
    }
  } catch (err) {
    warn('loadAccounts failed', err);
  }
};

/**
 * Toggle account menu
 */
export const toggleAccountMenu = () => {
  accountMenuOpen.update((open) => !open);
};

/**
 * Toggle bulk move dropdown
 */
export const toggleBulkMove = () => {
  bulkMoveOpen.update((open) => !open);
};

/**
 * Start add-account flow by sending the user back to login
 * Keeps existing session data so multiple accounts can co-exist.
 */
export const addAccount = () => {
  accountMenuOpen.set(false);
  // Root renders the login view with add_account parameter to prevent auto-redirect
  if (navigateRef) navigateRef('/?add_account=true');
  else window.location.href = '/?add_account=true';
};

export const resetSessionState = () => {
  resetMailboxChromeForAccountChange();
  resetMailboxStateForAccount();
  mailboxStore.actions.resetForAccount?.();
  searchStore.actions.resetSearchConnection();
  resetSyncWorkerReady();
};

const clearSensitiveClientStorage = (account?: string) => {
  // Clear per-account PGP material before removing the email key
  if (account) {
    Local.remove(`pgp_passphrases_${account}`);
    Local.remove(`pgp_keys_${account}`);
  }

  // Only this account's tab-scoped keys. Clearing all of sessionStorage also
  // dropped the list of other session-only accounts in this tab, so they were
  // treated as signed out too and the last-account teardown wiped everything.
  Local.remove('alias_auth');
  Local.remove('api_key');
  Local.remove('authToken');
  Local.remove('email');
};

/**
 * Sign out of the current account.
 * If other accounts exist, switch to another account.
 * Otherwise, return to login and clear all data.
 */
export const signOut = async () => {
  const currentEmail = Local.get('email');
  accountMenuOpen.set(false);
  if (currentEmail) accountSnapshots.delete(snapshotKey(currentEmail));

  // Remove only THIS account's WebSocket connection (other accounts keep theirs).
  // If this is the LAST account, destroy the entire updater.
  if (currentEmail) {
    const mgr = getWebSocketManager();
    mgr.removeAccount(currentEmail);
  }
  const remainingWsAccounts = Accounts.getAll().filter((a) => a.email !== currentEmail);
  if (remainingWsAccounts.length === 0) {
    // Last account — full teardown
    if (inboxUpdater) inboxUpdater.destroy();
    inboxUpdater = null;

    // Clean up custom event listeners from main.ts. They are added once per
    // page load, so they stay while another account is still signed in.
    try {
      const { cleanupCustomEventListeners } = await import('../main');
      cleanupCustomEventListeners();
    } catch {
      // main module may not expose cleanup yet
    }
  }

  // Deactivate demo mode and clear its localStorage key
  try {
    const { deactivateDemoMode } = await import('../utils/demo-mode.js');
    deactivateDemoMode();
  } catch {
    // demo-mode module may not be loaded
  }

  // Remove only THIS account's push registration (other accounts keep theirs).
  // If this is the LAST account, cleanupPushNotifications() tears down everything.
  if ((isTauriMobile || isTauriMacOS || !isTauri) && currentEmail) {
    try {
      const remainingBeforeRemove = Accounts.getAll().filter((a) => a.email !== currentEmail);
      if (remainingBeforeRemove.length > 0) {
        // Other accounts remain — only deregister this one account
        const currentAccount = Accounts.getAll().find((a) => a.email === currentEmail);
        const { deregisterAccountPush } = await import('../utils/push-notifications.js');
        await deregisterAccountPush(currentEmail, currentAccount?.aliasAuth);
      } else {
        // Last account — full cleanup (native listeners, all registrations)
        const { cleanupPushNotifications } = await import('../utils/push-notifications.js');
        await cleanupPushNotifications();
      }
    } catch (err) {
      warn('Failed to clean up push registration during sign out', err);
    }
  }

  clearSensitiveClientStorage(currentEmail);

  if (currentEmail) {
    // The sync worker holds credentials per account so in-flight syncs can
    // finish under their own identity; a signed-out account's header must be
    // dropped explicitly or it stays usable for the worker's lifetime.
    revokeSyncWorkerAuth(currentEmail);
    // An account on a custom mail server: close its connection, which also
    // drops its password from the mail engine's memory.
    void closeMailAccount(currentEmail);
    void closeSmtpAccount(currentEmail);
    void closeDavAccount(currentEmail);
    resetCalendarBackend(currentEmail);
    resetContactsBackend(currentEmail);
    forgetAccessToken(currentEmail);
    resetMailBackend(currentEmail);
    // Search workers write their index on a debounce and on flush. Make them
    // forget this account first, or a later write puts back the index that
    // Accounts.remove() deletes.
    try {
      await searchStore.actions.dropAccount?.(currentEmail);
    } catch (err) {
      warn('Failed to drop the search index during sign out', err);
    }
    try {
      await Accounts.remove(currentEmail, true);
    } catch (err) {
      warn('Failed to remove account cache during sign out', err);
    }
    // Gone from this device: the phone's own background look is handed the
    // accounts that are left, so it stops signing in to this one. Waited
    // for (but not for long), because signing out of the last account
    // reloads the page.
    await Promise.race([
      flushBackgroundAccounts().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  }

  // Check if there are other accounts remaining
  const remainingAccounts = Accounts.getAll();

  if (remainingAccounts.length > 0) {
    // Switch to the first remaining account using cache-first atomic swap
    const nextAccount = remainingAccounts[0];

    if (toastsRef) {
      toastsRef.show(
        i18n.t('ui.messages.mailboxActions.signedOutSwitched', {
          email: currentEmail,
          next: nextAccount.email,
        }),
        'success',
      );
    }

    // performAccountSwitch lands on the next account's inbox. Navigating
    // first loaded the mailbox under no account at all.
    await performAccountSwitch(nextAccount.email);
  } else {
    // Show toast before clearing storage/navigation
    if (toastsRef && currentEmail) {
      toastsRef.show(
        i18n.t('ui.messages.mailboxActions.signedOut', { email: currentEmail }),
        'success',
      );
    }

    // No other accounts, clear everything and go to login
    // Close the Dexie instance inside the worker, then terminate the worker
    // so no connection holds the IndexedDB open during deletion
    try {
      const { closeDatabase, terminateDbWorker } = await import('../utils/db-worker-client.js');
      await closeDatabase();
      terminateDbWorker();
    } catch (err) {
      warn('Failed to close database', err);
    }

    // Set a flag for the fallback-recovery.js to delete IndexedDB on next page load
    // (the database may still be blocked by open connections on this page)
    localStorage.setItem('webmail_pending_idb_cleanup', '1');
    // Clear only webmail-prefixed keys (preserves third-party localStorage on same origin)
    Local.clear();
    Session.clear();
    // Re-set cleanup flag after clear (Local.clear removes it)
    localStorage.setItem('webmail_pending_idb_cleanup', '1');
    accounts.set([]);
    currentAccount.set('');

    // Clear all service worker caches on full logout (static assets only, no API data)
    try {
      const { clearAllSWCaches } = await import('../utils/sw-cache.js');
      await clearAllSWCaches();
    } catch (err) {
      warn('Failed to clear SW caches', err);
    }

    // Clear all IndexedDB databases (Dexie mail cache, etc.)
    try {
      const { forceDeleteAllDatabases } = await import('../utils/db-recovery.js');
      await forceDeleteAllDatabases();
    } catch (err) {
      warn('Failed to clear IndexedDB', err);
    }

    mailboxStore.state.selectedConversationIds.set([]);
    mailboxStore.state.selectedMessage.set(null);
    mailboxStore.state.messages.set([]);
    mailboxStore.state.folders.set([]);

    // Clear settings on full logout
    clearSettings();

    // Dispatch event to clear login form fields
    window.dispatchEvent(new CustomEvent('login-clear-fields'));

    // Hard navigation with replace to guarantee all in-memory state is cleared
    // and the current history entry is replaced (no back to stale mailbox).
    window.location.replace('/');
  }
};

/**
 * Switch account (leading-edge debounce)
 *
 * Executes immediately on first call (no delay), then suppresses rapid
 * follow-up calls within 300ms. Only the last call in a burst wins.
 */
let switchCooldownTimer: ReturnType<typeof setTimeout> | null = null;
let switchPendingEmail: string | null = null;
let switchPendingResolve: ((value?: Loose) => void) | null = null;
let switchPendingStay = false;

// The stored spelling of an account address. Links and notifications may
// carry a lowercased address for an account that was added as `Alice@...`.
const resolveAccountEmail = (email: string): string => {
  const target = String(email || '')
    .trim()
    .toLowerCase();
  const match = Accounts.getAll().find((a) => String(a.email || '').toLowerCase() === target);
  return match?.email || email;
};

const isSameAccount = (a: string, b: string): boolean =>
  String(a || '').toLowerCase() === String(b || '').toLowerCase();

/**
 * `stay` keeps the page on screen (Calendar, Contacts, Settings, Profile),
 * which then shows the account switched to. Without it the switch lands on
 * that account's inbox.
 */
/**
 * When an account was last asked for. A switch takes a moment, and All
 * inboxes opened after the request outlives it (stores/unifiedInbox.ts).
 */
export let switchRequestedAt = 0;

export const switchAccount = (accountObj: Loose, { stay = false }: { stay?: boolean } = {}) => {
  const requested = accountObj?.email || accountObj;
  if (!requested) return Promise.resolve();
  switchRequestedAt = performance.now();
  const email = resolveAccountEmail(requested);

  // If a cooldown is active, replace the pending target (trailing call wins).
  // This runs before the "already active" check: A, then B, then back to A
  // inside one burst must end on A, and A is the active account at that point
  // only because the leading call already ran.
  if (switchCooldownTimer) {
    switchPendingEmail = email;
    switchPendingStay = stay;
    return new Promise((resolve) => {
      // Resolve the previous pending caller so it doesn't hang
      if (switchPendingResolve) switchPendingResolve();
      switchPendingResolve = resolve;
    });
  }

  // Ignore if the requested account is already active
  const active = get(currentAccount) || Local.get('email') || '';
  if (isSameAccount(active, email)) return Promise.resolve();

  // Leading edge: execute immediately
  switchCooldownTimer = setTimeout(async () => {
    const pending = switchPendingEmail;
    const pendingResolve = switchPendingResolve;
    const pendingStay = switchPendingStay;
    switchCooldownTimer = null;
    switchPendingEmail = null;
    switchPendingResolve = null;
    // If the burst ended on an account other than the one now active, switch
    // to it. Comparing with the active account rather than the leading call
    // matters when the burst returns to where it started.
    const nowActive = get(currentAccount) || Local.get('email') || '';
    if (pending && !isSameAccount(pending, nowActive)) {
      try {
        await performAccountSwitch(pending, { stay: pendingStay });
      } finally {
        if (pendingResolve) pendingResolve();
      }
    } else if (pendingResolve) {
      pendingResolve();
    }
  }, 300);

  return performAccountSwitch(email, { stay });
};

/**
 * Pre-read Account B's cached data from IndexedDB before resetting stores.
 * Returns { folders, messages, settings, labels } ready for atomic swap.
 */
const preloadAccountCache = async (account: string) => {
  const [cachedFolders, cachedSettings, cachedLabels] = await Promise.all([
    db.folders
      .where('account')
      .equals(account)
      .toArray()
      .catch(() => []),
    db.settings.get(account).catch(() => null),
    db.settingsLabels.get(account).catch(() => null),
  ]);

  // Build the folder list and find INBOX
  const folderList = cachedFolders?.length
    ? mailboxStore.actions.buildFolderList?.(cachedFolders) || cachedFolders
    : [];
  const inbox = folderList.find((f) => f.path?.toUpperCase?.() === 'INBOX');
  const defaultFolder = inbox?.path || folderList[0]?.path || 'INBOX';

  // Read first page of messages for the default folder
  let cachedMessages = [];
  try {
    const range = db.messages
      .where('[account+folder+date]')
      .between(
        [account, defaultFolder, Dexie.minKey],
        [account, defaultFolder, Dexie.maxKey],
        true,
        true,
      );
    cachedMessages = await range.reverse().limit(50).toArray();
  } catch {
    // Fall back to unordered read
    try {
      cachedMessages = await db.messages
        .where('[account+folder]')
        .equals([account, defaultFolder])
        .limit(50)
        .toArray();
    } catch {
      // No cached messages available
    }
  }

  // Read cached labels
  let labelList = [];
  try {
    labelList = await db.labels.where('account').equals(account).toArray();
  } catch {
    // No cached labels
  }

  return {
    folders: folderList,
    defaultFolder,
    messages: cachedMessages,
    settings: cachedSettings?.settings || null,
    settingsLabels: cachedLabels?.labels || [],
    labels: labelList,
  };
};

// A switch made by opening a message in All inboxes: the list is of every
// account already, and a "Switched to …" notice on each message opened was
// noise (and a toast drawn on every click).
let quietSwitchTo = '';
export const switchQuietlyNextTo = (email: string) => {
  quietSwitchTo = (email || '').toLowerCase();
};

/**
 * What each account last showed in this window (its folders and the first
 * rows of its inbox), so switching to it paints at once from memory while its
 * cache and server are read behind. Kept in memory only: dropped when an
 * account signs out and when App Lock locks. All inboxes offers the rows it
 * holds for accounts not opened in this window yet (setAccountSnapshotSource).
 */
type AccountSnapshot = {
  folders: unknown[];
  messages: unknown[];
  labels?: unknown[];
  settingsLabels?: unknown[];
};
const accountSnapshots = new Map<string, AccountSnapshot>();
let snapshotSource: ((account: string) => AccountSnapshot | null) | null = null;
export const setAccountSnapshotSource = (source: typeof snapshotSource) => {
  snapshotSource = source;
};
const snapshotKey = (account: string) => String(account || '').toLowerCase();
const rememberAccount = (account: string) => {
  // (an account being signed out is not kept)
  if (!account || !Accounts.getAll().some((a) => isSameAccount(a.email, account))) return;
  const folder = String(get(mailboxStore.state.selectedFolder) || '');
  const own = (rows: unknown[]) =>
    (rows || []).filter((row) =>
      isSameAccount((row as { account?: string })?.account || account, account),
    );
  accountSnapshots.set(snapshotKey(account), {
    folders: get(mailboxStore.state.folders) || [],
    messages:
      folder.toUpperCase() === 'INBOX'
        ? own(get(mailboxStore.state.messages) || []).slice(0, 50)
        : [],
    labels: get(availableLabels) || [],
    settingsLabels: get(settingsLabels) || [],
  });
};
const recalledAccount = (account: string): AccountSnapshot | null => {
  const kept = accountSnapshots.get(snapshotKey(account)) || null;
  const offered = snapshotSource?.(account) || null;
  if (!kept && !offered) return null;
  const folders = kept?.folders?.length ? kept.folders : offered?.folders || [];
  const messages = kept?.messages?.length ? kept.messages : offered?.messages || [];
  // Only what is surely this account's, and only when there is a list to show.
  const own = messages.filter((row) =>
    isSameAccount((row as { account?: string })?.account || account, account),
  );
  if (!folders.length || !own.length) return null;
  return { ...kept, folders, messages: own };
};
if (typeof window !== 'undefined') {
  globalThis.addEventListener('fe:vault-locked', () => accountSnapshots.clear());
}

const performAccountSwitch = async (requestedEmail: string, { stay = false } = {}) => {
  // Per-account push: NO teardown on switch. All accounts keep their
  // registrations alive so push notifications arrive for every account.
  const email = resolveAccountEmail(requestedEmail);

  // What the account being left shows, to come back to it at once.
  const leaving = get(currentAccount) || Local.get('email') || '';
  if (leaving && !isSameAccount(leaving, email)) rememberAccount(leaving);
  // Use Accounts.setActive to properly switch account credentials
  const switched = Accounts.setActive(email);

  // The menu the switch was picked from closes either way.
  accountMenuOpen.set(false);

  if (!switched) {
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.failedToSwitch', { email }), 'error');
    return;
  }

  currentAccount.set(email);
  resetMailboxChromeForAccountChange();

  // PHASE 1: Pre-read Account B's cached data from IndexedDB BEFORE blanking the UI.
  // This allows an atomic swap from Account A → Account B with no blank state.
  // Bounded: IndexedDB can stall after iOS suspends the app, and an unbounded
  // wait here left the previous account on screen with nothing loading. On a
  // stall the switch continues without the cache and load() fetches.
  // Shown at once from memory when this window has seen the account (or All
  // inboxes holds its rows); its cache is read behind and fills in the rest.
  const recalled = recalledAccount(email);
  const fromCache = () =>
    withDeadline(preloadAccountCache(email), 4000, 'account cache preload').catch((err) => {
      warn('[switchAccount] cached data unavailable, loading from the network', err);
      return {
        folders: [],
        defaultFolder: 'INBOX',
        messages: [],
        settings: null,
        settingsLabels: [],
        labels: [],
      };
    });
  const cached = recalled
    ? {
        folders: recalled.folders,
        defaultFolder:
          (recalled.folders as Array<{ path?: string }>).find(
            (f) => f.path?.toUpperCase?.() === 'INBOX',
          )?.path || 'INBOX',
        messages: recalled.messages,
        settings: null,
        settingsLabels: recalled.settingsLabels || null,
        labels: recalled.labels || [],
      }
    : await fromCache();
  // A newer switch started while the cache was read: let it win.
  if ((Local.get('email') || '') !== email) return;

  // Changes queued for this account while another one was active (such as
  // \Answered on a reply sent just before switching) can go out now.
  void processMutationQueue();

  // Multi-account WebSocket: do NOT destroy the updater on account switch.
  // All accounts keep their WebSocket connections alive. Just reconcile
  // in case the account list changed.
  if (inboxUpdater) {
    const mgr = getWebSocketManager();
    mgr.reconcile();
  }

  // PHASE 2: Reset workers and internal tracking (no visible effect)
  resetSyncWorkerReady();
  clearMailServiceState();
  mailboxStore.actions.resetForAccount?.();
  mailboxStore.actions.clearFolderMessageCache?.();
  // Filters are per-alias server-side scripts, and the store caches the script
  // id. Carrying that across a switch would save one alias's rules onto another.
  resetFilters();

  // PHASE 3: Atomic swap — replace stores with cached data instead of blanking them
  initialSyncStarted.set(false);
  // Swap storage figures to the new account's last-known immediately (or clear
  // if none) so the sidebar never shows the previous account's usage; load()
  // below refreshes it live.
  seedStorageStats(email);
  availableMoveTargets.set([]);
  syncProgress.set({ active: false, stage: '', folder: '', current: 0, total: 0, message: '' });
  indexProgress.set({ active: false, current: 0, total: 0, message: '' });
  mailboxStore.state.selectedConversationIds.set([]);
  mailboxStore.state.selectedMessage.set(null);
  // The open thread is the previous account's.
  selectedConversation.set(null);
  mailboxStore.state.messageBody.set('');
  mailboxStore.state.attachments.set([]);
  mailboxStore.state.page.set(1);
  mailboxStore.state.query.set('');
  mailboxStore.state.searchResults.set([]);
  mailboxStore.state.searchActive.set(false);
  mailboxStore.state.messageLoading.set(false);
  mailboxStore.state.error.set('');
  mailboxStore.state.hasNextPage.set(false);
  mailboxStore.state.unreadOnly.set(false);
  mailboxStore.state.hasAttachmentsOnly.set(false);
  mailboxStore.state.starredOnly.set(false);

  // Swap in cached data (or empty if no cache — first time for this account)
  if (cached.folders.length) {
    mailboxStore.state.folders.set(cached.folders as Loose[]);
    mailboxStore.state.selectedFolder.set(cached.defaultFolder);
    // Cached folders do not mean cached messages. Clearing loading with an
    // empty list showed "No messages" for as long as the network took, which on
    // a slow link read as a blank page.
    mailboxStore.state.loading.set(!cached.messages.length);
  } else {
    mailboxStore.state.folders.set([]);
    mailboxStore.state.selectedFolder.set('INBOX');
    mailboxStore.state.loading.set(true);
  }
  if (cached.messages.length) {
    // Same overlay as every other list: a message archived in this account
    // before switching away still has its old cached row, or one a
    // background sync wrote while the server was still indexing the move.
    const project = mailboxStore.actions.projectRows;
    mailboxStore.state.messages.set(
      project ? project(cached.messages, cached.defaultFolder) : cached.messages,
    );
  } else {
    mailboxStore.state.messages.set([]);
  }
  if (cached.labels.length) {
    availableLabels.set(cached.labels);
  } else {
    availableLabels.set([]);
  }

  // Apply cached settings immediately (theme, layout, etc.)
  if (cached.settings) {
    applySettings(cached.settings);
  }
  // Always set settingsLabels (even if empty) to prevent the previous
  // account's labels leaking into the new account's view. Without this,
  // switching A → B (B has no labels) would keep showing A's labels.
  if (cached.settingsLabels) settingsLabels.set(cached.settingsLabels);
  else settingsLabels.set([]);

  // Reset tabs for new account (desktop only)
  if (isTauriDesktop) {
    resetTabs(cached.defaultFolder || 'INBOX');
  }

  if (quietSwitchTo && quietSwitchTo === String(email).toLowerCase()) {
    quietSwitchTo = '';
  } else {
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.switchedTo', { email }), 'info');
  }

  // Land on the new account's inbox, from the mailbox, Profile or Settings,
  // without a history entry back into the previous account's mail. The hash
  // change closes the reader and drops any message from the URL. Mailbox
  // resets its own view state (drawer, search, outbox, scroll) on the event.
  // A switch from the rails of another page stays on that page (`stay`).
  if (!stay) {
    navigateRef?.(`/mailbox#${encodeURIComponent(cached.defaultFolder || 'INBOX')}`, {
      replace: true,
    });
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('fe:account-switched', { detail: { email } }));
  }
  // Shown from memory: the account's settings and labels come from its cache.
  if (recalled) {
    void fromCache().then((stored) => {
      if ((Local.get('email') || '') !== email) return;
      if (stored.settings) applySettings(stored.settings);
      if (stored.settingsLabels?.length || !recalled.settingsLabels) {
        settingsLabels.set(stored.settingsLabels || []);
      }
      if (stored.labels?.length) availableLabels.set(stored.labels);
    });
  }

  // PHASE 4: Deferred non-blocking work
  // Reset search: drop the previous account's search worker and its index
  // now, and start this account's only after the mailbox has loaded. Doing
  // both alongside load() doubled the memory held during the switch, which on
  // iOS is when the web content process was killed (the app flashing blank,
  // then coming back to an inbox that never loaded).
  searchStore.actions.resetSearchConnection();
  // On a phone this waits for the old worker's last index write, so it is not
  // copying out its index while load() fills the new account's list.
  await searchStore.actions.terminateWorker?.();

  // PHASE 5: Full load with network refresh (non-blocking for cached accounts)
  // Note: we don't clearSettings() here because cached settings were already applied
  // above and load() -> syncSettings() will refresh from network in the background.
  try {
    await load();
  } finally {
    // Search starts once the list is up (see PHASE 4), for the account that is
    // still active by then.
    if ((Local.get('email') || '') === email) {
      searchStore.actions.ensureInitialized(email).catch(() => {});
    }
  }

  // Per-account push: syncPushNotifications reconciles ALL accounts,
  // so after switching we just ensure the new active account is covered.
  // This is a no-op if the account was already registered with the current token.
  // Not awaited: when push is not registered yet this can wait on the
  // permission prompt and the APNs/FCM token for many seconds, and whoever
  // awaits the switch (a tapped notification opening its message) must not
  // wait on that.
  if (isTauriMobile || isTauriMacOS || !isTauri) {
    import('../utils/push-notifications.js')
      .then(({ syncPushNotifications }) => syncPushNotifications())
      .catch((err) => {
        warn('Failed to sync push after account switch', err);
      });
  }
};

/**
 * Fetch cached message content for downloads/views
 */
async function getMessageContent(msg: Loose) {
  if (!msg?.id) {
    return null;
  }
  const account = accountOfMessage(msg);
  try {
    const body = await db.messageBodies.get([account, msg.id]);
    if (body?.body || body?.textContent || body?.raw) {
      return body;
    }
  } catch (err) {
    warn('getMessageContent failed', err);
  }
  return null;
}

function openInNewTab(content: string | ArrayBuffer, mime = 'text/html') {
  if (isTauri) {
    openInNewTabTauri(content, mime).catch((err) => {
      console.warn('[openInNewTab] Tauri open failed:', err);
      toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.unableToOpenOriginal'), 'error');
    });
    return true;
  }

  try {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener,noreferrer');
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return true;
  } catch (err) {
    console.error('openInNewTab failed', err);
    return false;
  }
}

async function openInNewTabTauri(content: string | ArrayBuffer, mime: string) {
  const { writeFile } = await import('@tauri-apps/plugin-fs');
  const { tempDir, join } = await import('@tauri-apps/api/path');
  const { openPath } = await import('@tauri-apps/plugin-opener');

  // Filename pattern must stay in sync with the opener scope in
  // src-tauri/capabilities/default.json — the Tauri opener plugin only
  // allows opening files under $TEMP/forwardemail-original-*.{html,txt,eml}.
  const ext = mime === 'text/html' ? 'html' : mime === 'message/rfc822' ? 'eml' : 'txt';
  const tmp = await tempDir();
  // Use `join` rather than string concatenation — on Windows, `tempDir()`
  // does not always return a trailing separator, which previously yielded
  // a malformed path like `C:\Users\...\Tempforwardemail-original-…`.
  // The file holds the raw (and any decrypted) message and the temp directory
  // may be shared with other users (e.g. /tmp on Linux), so the name is not
  // guessable and only the owner can read it.
  // (crypto.randomUUID is missing from older WebKit versions)
  const id =
    typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join('');
  const filePath = await join(tmp, `forwardemail-original-${id}.${ext}`);

  const data =
    typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
  await writeFile(filePath, data, { createNew: true, mode: 0o600 });
  await openPath(filePath);
}

const resetMailboxStateForAccount = () => {
  mailboxStore.actions.clearFolderMessageCache?.();
  initialSyncStarted.set(false);
  availableLabels.set([]);
  availableMoveTargets.set([]);
  syncProgress.set({
    active: false,
    stage: '',
    folder: '',
    current: 0,
    total: 0,
    message: '',
  });
  indexProgress.set({
    active: false,
    current: 0,
    total: 0,
    message: '',
  });
  mailboxStore.state.selectedConversationIds.set([]);
  mailboxStore.state.selectedMessage.set(null);
  // The open thread is the previous account's.
  selectedConversation.set(null);
  mailboxStore.state.messageBody.set('');
  mailboxStore.state.messages.set([]);
  mailboxStore.state.folders.set([]);
  mailboxStore.state.attachments.set([]);
  mailboxStore.state.selectedFolder.set('');
  mailboxStore.state.page.set(1);
  mailboxStore.state.query.set('');
  mailboxStore.state.searchResults.set([]);
  mailboxStore.state.searchActive.set(false);
  mailboxStore.state.loading.set(true);
  mailboxStore.state.messageLoading.set(false);
  mailboxStore.state.error.set('');
  mailboxStore.state.hasNextPage.set(false);
  mailboxStore.state.unreadOnly.set(false);
  mailboxStore.state.hasAttachmentsOnly.set(false);
  mailboxStore.state.starredOnly.set(false);
};

const fetchRawOriginal = async (msg: Loose) => {
  const apiId = getMessageApiId(msg);
  if (!apiId) return null;
  const folder = msg?.folder_path || msg?.folder || msg?.path || '';
  try {
    const res = await requireMailBackend(accountOfMessage(msg)).requestMessage(apiId, {
      folder: folder || '',
      raw: true,
      responseAs: 'text',
    });
    const body = res?.Result || res || null;
    // The API answers raw=true with the message record as JSON, the RFC 822
    // source in its `raw` field. Read as text, that JSON would otherwise be
    // taken for the source itself.
    if (typeof body === 'string' && body.trimStart().startsWith('{')) {
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        // not JSON after all: an RFC 822 message
      }
    }
    return body;
  } catch (err) {
    warn('[viewOriginal] raw fetch failed', err);
    return null;
  }
};

/**
 * Check the signature on a signed-only (multipart/signed) PGP message.
 *
 * The check needs the raw source, which the reader does not otherwise fetch,
 * so this costs one extra request and only for messages that declare a PGP
 * signature. The result is recorded on the cached row like the one from a
 * decrypt. Returns null when the message carries no signature that vouches for
 * what the reader shows (a result recorded earlier is taken back), and
 * undefined when it could not be checked.
 */
export const verifySignedMessage = async (
  msg: Message | null,
): Promise<PgpSignatureCheck | null | undefined> => {
  if (!msg) return undefined;
  const account = accountOfMessage(msg);
  // The keys checked against are those of the account on screen: a switch
  // during the check makes its answer worthless.
  const onScreen = Local.get('email') || 'default';
  const res = await fetchRawOriginal(msg);
  const raw = typeof res === 'string' ? res : res?.raw;
  // (what decrypting an encrypted message found about its signature stands)
  if (!raw || typeof raw !== 'string' || isPgpEncrypted(raw)) return undefined;
  // With the YubiKey option on, the keys are in the user's GnuPG keyring, not
  // the app: ask gpg first, and the app's keys when gpg does not know the
  // signer or does not trust the key.
  let signature: PgpSignatureCheck | null = null;
  // gpg found the signature invalid. It is handed the signed part as text, so
  // a body with bytes that are not UTF-8 no longer matches what was signed.
  // The app's check against a key the user pinned for this sender decides.
  let gpgSaysInvalid: PgpSignatureCheck | null = null;
  const { systemGpgEnabled, verifyWithSystemGpg } = await import('../utils/pgp-system-gpg');
  if (systemGpgEnabled(account)) {
    const { splitSignedMime } = await import('../utils/pgp-signed-parts');
    const parts = await splitSignedMime(raw);
    if (parts) {
      const checked = await verifyWithSystemGpg(parts);
      if (checked?.status === 'invalid') gpgSaysInvalid = checked;
      else if (checked && checked.status !== 'unverified') signature = checked;
    }
  }
  if (!signature) {
    const { requestPgpSignatureCheck } = await import('../utils/sync-worker-client.js');
    let result;
    try {
      result = await requestPgpSignatureCheck({ raw });
    } catch {
      result = null;
    }
    const own =
      result?.success && result.signature ? (result.signature as PgpSignatureCheck) : null;
    // Only a signature the app verified itself outweighs gpg's "invalid"
    signature = gpgSaysInvalid && own?.status !== 'verified' ? gpgSaysInvalid : own;
    if (!signature && result?.reason !== 'not_signed') return undefined;
  }
  if ((Local.get('email') || 'default') !== onScreen) return undefined;
  const apiId = getMessageApiId(msg as Loose);
  if (apiId) {
    db.messages
      .where('[account+id]')
      .equals([account, apiId])
      .modify({ pgpSignature: signature })
      .catch(() => {});
  }
  return signature;
};

// Two accounts can each hold a message with the same id (All inboxes)
const signatureChecksInFlight = new Set<string>();

/** Check the signature of the message open in the reader, and show the result there. */
export const checkOpenSignature = async (msg: Message): Promise<void> => {
  const key = `${accountOfMessage(msg)}::${msg.id}`;
  if (signatureChecksInFlight.has(key)) return;
  signatureChecksInFlight.add(key);
  try {
    const signature = await verifySignedMessage(msg);
    if (signature === undefined) return;
    const shown = get(mailboxStore.state.selectedMessage) as Message | null;
    if (!shown || !sameMessage(shown, msg) || shown.pgpEncrypted) return;
    if (signature || shown.pgpSignature) {
      mailboxStore.state.selectedMessage.set({ ...shown, pgpSignature: signature });
    }
  } finally {
    signatureChecksInFlight.delete(key);
  }
};

/**
 * A message's source (RFC 822) as the server stores it, and for one
 * encrypted with PGP its source decrypted on this device (decryptedSource):
 * the cached copy when it has one, else the server's. `fetched` says the
 * server was asked; `content` is the cached body.
 */
const loadOriginal = async (target: Loose, { decrypt = true } = {}) => {
  const content = await getMessageContent(target);
  const meta = content?.meta || {};
  // (a phone's cache keeps no raw message, see slimBodyMeta; a locked PGP
  //  body keeps its ciphertext beside meta)
  let raw =
    [
      meta.raw,
      meta.Raw,
      meta.eml,
      meta.rawEml,
      meta.original,
      meta.originalMessage,
      meta.rawMessage,
      content?.raw,
    ].find(looksLikeRawMessage) || '';
  let serverHeaders = null;
  let fetched = false;
  if (!raw) {
    fetched = true;
    const res = await fetchRawOriginal(target);
    const text = typeof res === 'string' ? res : res?.raw || res?.eml;
    if (looksLikeRawMessage(text)) {
      raw = text;
      serverHeaders = typeof res === 'object' ? res.headers || null : null;
      // Kept for next time (not on a phone, whose cache keeps no raw messages)
      if (!isMemoryConstrained)
        try {
          const account = accountOfMessage(target);
          const cached = await db.messageBodies
            .where('[account+id]')
            .equals([account, target.id])
            .first();
          if (cached && !cached.raw) {
            await db.messageBodies.put({
              ...cached,
              meta: { ...(cached.meta || {}), raw, headers: serverHeaders },
            });
          }
        } catch (err) {
          warn('[original] failed to persist raw to cache', err);
        }
    }
  }
  // The header lines as written; the parsed ones when there is no source
  const headers =
    normalizeHeaders(null, raw) ||
    normalizeHeaders(
      meta.headers ||
        meta.Headers ||
        meta.rawHeaders ||
        meta.RawHeaders ||
        meta.nodemailer?.headers ||
        serverHeaders,
    );
  const decryptedRaw =
    decrypt && raw && isPgpEncrypted(raw)
      ? await decryptRawMessage(raw, { account: accountOfMessage(target) }).catch(() => '')
      : '';
  return { raw, headers, decryptedRaw, content, fetched };
};

export const downloadOriginal = async (msg: Loose) => {
  const target = msg || get(mailboxStore.state.selectedMessage);
  if (!target) {
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.originalNotAvailableToDownload'), 'error');
    return;
  }
  // A body that was never cached (one still encrypted, or not opened on
  // this device) is no reason to give up: the server has the original. An
  // encrypted one is downloaded as it reads, decrypted here, when it can be;
  // View original offers both.
  const { raw, decryptedRaw } = await loadOriginal(target);
  let eml: string | Uint8Array = decryptedRaw || raw;
  // Saved byte for byte where the server allows it, so a message in an
  // 8-bit charset other than UTF-8 is not damaged by a round trip as text.
  const backend = requireMailBackend(accountOfMessage(target));
  const apiId = getMessageApiId(target);
  // (From the API only when the text here is missing or lost bytes on its way
  // as text, shown by replacement characters: no second request otherwise.)
  const asText =
    backend.kind !== 'imap' && typeof eml === 'string' && eml !== '' && !eml.includes('\uFFFD');
  if (!decryptedRaw && apiId && !asText && typeof backend.sourceBytes === 'function') {
    eml = await backend.sourceBytes(apiId).catch(() => eml);
  }
  if (!eml) {
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.originalNotAvailableToDownload'), 'error');
    return;
  }
  const saved = await downloadFile(
    eml,
    getSafeFilename(
      decryptedRaw ? `${target?.subject || 'message'}-decrypted` : target?.subject,
      'eml',
    ),
    'message/rfc822',
  );
  if (saved === false) {
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.unableToDownloadOriginal'), 'error');
  }
};

/**
 * Where Report spam sends a message of `account`, or '' when it is sent
 * nowhere (an account on a custom mail server with no address set).
 */
export const getSpamReportAddress = (account: string) =>
  resolveSpamReportAddress(getEffectiveSettingValue('spam_report_address', { account }), {
    customServer: Boolean(imapSettingsFor(account)),
  });

/** Reported spam moves to Junk unless the user opted to delete it instead. */
export const shouldDeleteReportedSpam = (account: string) =>
  getEffectiveSettingValue('spam_report_delete', { account }) === true;

/**
 * Forwards a message to the configured spam report address as an .eml
 * attachment and queues it through the outbox. The caller is responsible
 * for moving the message to Junk (or deleting it) afterwards so it can reuse
 * the existing move and delete flows (selection advance, toasts, reload).
 *
 * Returns { address } on success, throws when the report cannot be built.
 */
export const reportSpamMessage = async (msg: Loose) => {
  const target = msg || get(mailboxStore.state.selectedMessage);
  if (!target) return null;

  // Reported by the account the message is in (All inboxes: its own), to the
  // address that account reports to.
  const owner = accountOfMessage(target);
  const address = getSpamReportAddress(owner);
  // Nowhere to report to: the caller still moves the message to Junk.
  if (!address) return { address: null };

  // The source keeps the full headers. One a mailbox encrypted as it stored
  // it is attached decrypted, as it was delivered: the abuse team, and our
  // servers that read a report of mail they delivered, can read nothing else
  // of it. One its sender encrypted was delivered that way, and goes as is.
  const { raw, decryptedRaw, content } = await loadOriginal(target).catch(() => ({
    raw: '',
    decryptedRaw: '',
    content: null,
  }));
  const eml = decryptedRaw && isEncryptedByMailbox(raw) ? decryptedRaw : raw;

  const fallbackText =
    content?.textContent ||
    (typeof content?.body === 'string' && !looksLikeHtml(content.body) ? content.body : '') ||
    target?.preview ||
    '';

  if (!eml && !fallbackText) {
    throw new Error(i18n.t('ui.messages.mailboxActions.originalNotAvailableToReport'));
  }

  const payload = buildSpamReportEmail({
    reportAddress: address,
    fromAddress: owner === 'default' ? '' : owner,
    message: target,
    eml: eml || null,
    fallbackText,
  });

  const { queueEmail } = await import('../utils/outbox-service.js');
  // Quiet: "Reported to … and moved to Spam", with its Undo, is the notice.
  // "Message sent: Fwd: …" took its place a moment later.
  await queueEmail(payload, {
    quiet: true,
    sendAs: isActiveAccount(owner) ? null : owner,
  } as Loose);
  return { address };
};

export const viewOriginal = async (msg: Loose) => {
  const target = msg || get(mailboxStore.state.selectedMessage);
  if (!target) {
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.originalNotAvailable'), 'error');
    return;
  }
  // As for downloadOriginal: without a cached body, the server's copy.
  const { raw, headers, decryptedRaw, content, fetched } = await loadOriginal(target);
  // What the cache holds, for a message whose source could not be had (the
  // server out of reach) or an encrypted one that could not be decrypted
  // whole here (opened with a key this session no longer has)
  const decrypted =
    !decryptedRaw && (!raw || isPgpEncrypted(raw))
      ? content?.textContent || (typeof content?.body === 'string' ? content.body : '')
      : '';

  // The server copy was the last chance at the source. Nothing at all to
  // show is one error; a cached part alone says the rest is missing.
  if (!raw && !decrypted) {
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.originalNotAvailable'), 'error');
    return;
  }
  if (fetched && !raw) {
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.originalPartiallyLoaded'), 'warning');
  }

  // The terminal client has no browser tab to open the viewer page in; it
  // shows the original itself (src/cli/original.ts).
  if ((globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean }).__FORWARDEMAIL_TERMINAL__) {
    window.dispatchEvent(
      new CustomEvent('fe:view-original', {
        detail: {
          raw,
          headers,
          decryptedRaw,
          decrypted,
          subject: target?.subject || '',
        },
      }),
    );
    return;
  }

  const isLightMode =
    typeof document !== 'undefined' && document.body.classList.contains('light-mode');
  const viewerPage = buildOriginalViewerPage({
    raw,
    headers,
    decryptedRaw,
    decrypted,
    subject: target?.subject || '',
    isLightMode,
    translate: (key) => i18n.t(key),
  });
  const ok = openInNewTab(viewerPage, 'text/html');
  if (!ok) {
    toastsRef?.show?.(i18n.t('ui.messages.mailboxActions.unableToOpenOriginal'), 'error');
  }
};

// Export everything as a single object for convenience
export const mailboxActions = {
  load,
  toggleRead,
  archiveMessage,
  deleteMessage,
  replyTo,
  forwardMessage,
  onSearch,
  loadMessages,
  toggleStar,
  getSelectedConversations,
  getSelectedMessagesFromConversations,
  bulkMoveTo,
  contextMoveTo,
  contextLabel,
  computeReplyTargets,
  replyAll,
  updateStorageStats,
  toggleBodyIndexing,
  rebuildFullSearchIndex,
  rebuildSearchFromCache,
  loadAccounts,
  addAccount,
  switchAccount,
  signOut,
  toggleAccountMenu,
  toggleBulkMove,
  setNavigate,
  setToasts,
  setComposeModal,
  setLayoutMode,
  layoutMode,
  starredOnly,
  downloadOriginal,
  viewOriginal,
  openServerDraft,
};
