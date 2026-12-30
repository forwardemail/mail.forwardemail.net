import './polyfills';
import * as mailboxActions from './stores/mailboxActions';
import { createStarfield } from './utils/starfield';
import { Local, Accounts, hasStoredSession, reconcileOrphanedAccountData } from './utils/storage';
import { imapSettingsFor } from './backends/imap-account';
import { preconnectApi } from './utils/api-preconnect';
import { keyboardShortcuts, TAB_SHORTCUTS } from './utils/keyboard-shortcuts';
import { i18n } from './utils/i18n';
import type { Loose } from './types/loose';
import type { ToastHost } from './types/toast';
import type { MailTemplate } from './utils/templates';
import { saveTemplate } from './stores/templatesStore';
import { noteBoot, noteSignIn } from './stores/firstRun';
import FirstRun from './svelte/FirstRun.svelte';
import { createToastHost } from './svelte/toastsHost';
import { installTooltipLayer } from './utils/tooltip-layer';
import Login from './svelte/Login.svelte';
import Settings from './svelte/Settings.svelte';
import Passphrase from './svelte/PassphraseModal.svelte';
import Mailbox from './svelte/Mailbox.svelte';
import Profile from './svelte/Profile.svelte';
import PageRails from './svelte/components/PageRails.svelte';
import AiChatPanel from './svelte/components/AiChatPanel.svelte';
import Diagnostics from './svelte/Diagnostics.svelte';
import Calendar from './svelte/Calendar.svelte';
import Contacts from './svelte/Contacts.svelte';
import Tasks from './svelte/Tasks.svelte';
import Compose from './svelte/Compose.svelte';
import { mailService } from './stores/mailService';
import { setTasksPageActive } from './stores/tasksStore';
import { mailboxStore } from './stores/mailboxStore';
import {
  effectiveTextSize,
  effectiveTheme,
  getEffectiveSettingValue,
} from './stores/settingsStore';
import { layoutPreviewEnabled } from './stores/layoutPreview';
import {
  closeTab,
  activateTab,
  getNextTabId,
  getPrevTabId,
  getTabIdByIndex,
  resetTabs,
  activeTabId,
  openMessageTab,
} from './stores/tabStore';
import { writable, get } from 'svelte/store';
import { mount, unmount } from 'svelte';
import LockScreen from './svelte/LockScreen.svelte';
// Design system styles. fe-tokens.css is the canonical token layer and must
// load first; tokens.css and main.css both map onto it.
// Brand mono face. Loaded eagerly rather than through font-loader.js because
// --type-label is the design system's most-used element, so a swap after first
// paint would flash across the whole UI. wght.css is the normal-weight subset
// set (no italic); unicode-range means only the Latin file is fetched in
// practice. Bundled locally: the CSP allows font-src 'self' data: only.
import '@fontsource-variable/jetbrains-mono/wght.css';
import './styles/fe-tokens.css';
import './styles/base.css';
import './styles/tokens.css';
import './styles/components/index.css';
import './styles/pages/index.css';
import './styles/main.css';
import './styles/native-feel.css';
import './styles/layout-preview.css';

// Initialize error logger for feedback system
import './utils/error-logger';
import { sendSyncTask, terminateSyncWorker } from './utils/sync-worker-client.js';
import {
  canUseServiceWorker,
  getOS,
  isTauri,
  isTauriDesktop,
  isTauriMacOS,
  isTauriMobile,
  nativePlatform,
} from './utils/platform.js';
import { initOsTextScale, setChosenTextScale } from './utils/os-text-scale';
import { checkClearManifest } from './utils/clear-manifest';
import { installKeyboardViewport, installViewportGuard } from './utils/viewport-guard';
import { openComposeWindow, initComposeWindowListener } from './utils/compose-window';
import {
  isLockEnabled,
  isUnlocked,
  isVaultConfigured,
  isVaultLocked,
  wasUnlockedThisSession,
  lock as lockCryptoStore,
  restoreSessionCredentials,
  restoreSessionDek,
  copyPlainCredentialsToSession,
} from './utils/crypto-store.js';
import {
  canRouteAsSignedIn,
  createAuthRecoveryPolicy,
  type AuthFailureSource,
} from './utils/auth-recovery';
import { initDbCryptoBridge } from './utils/db-crypto-bridge.js';
import {
  start as startInactivityTimer,
  pause as pauseInactivityTimer,
  resume as resumeInactivityTimer,
  lockIfDue as lockAppIfDue,
} from './utils/inactivity-timer.js';
import { startOutboxProcessor, processOutbox, cancelQueuedSend } from './utils/outbox-service';
import { cancelPendingSend, forgetPendingSend } from './utils/pending-send';
import {
  adoptPendingSend,
  startPendingSendController,
  syncPendingSends,
} from './utils/pending-send-controller';
import { capabilitiesFor } from './backends/capabilities';
import { closeAllMailAccounts } from './backends/imap-engine';
import { closeAllSmtpAccounts } from './backends/smtp-engine';
import { closeAllDavAccounts } from './backends/dav-engine';
import { sentNeedsReadingAgain } from './backends/smtp-send';
import { forgetAllAccessTokens } from './backends/oauth';
import { repliedMessageToArchive, type RepliedMessageTarget } from './utils/answered-flag';
import { isActiveAccount } from './utils/account-scope';
import { initMutationQueue, processMutationQueue } from './utils/mutation-queue';
import { initNetworkStatus } from './utils/network-status';
import { syncPendingDrafts, deleteDraft } from './utils/draft-service';
import { setIndexToasts, searchStore } from './stores/searchStore';
import { setDemoToasts } from './utils/demo-mode';
import { setSignInToasts } from './utils/alias-sign-in';
import { setNotificationToasts } from './utils/notification-manager';
import { bindExternalLinkInterceptor } from './utils/external-links.js';
import { bindEdgeSwipeBack } from './utils/mobile-edge-swipe';
import { onBackButton } from './utils/tauri-bridge.js';
import { syncShellBackground } from './utils/shell-background.js';
import { installPasteNormalizer } from './utils/paste-normalizer';
import { installNativeFeel } from './utils/native-feel';
import { setOverlayTitleBar } from './utils/titlebar';
// Database initialization with recovery support
import {
  initializeDatabase,
  setRecoveryCallbacks,
  setTerminateWorkersCallback,
  terminateDbWorker,
} from './utils/db';
import { appReady, markBootstrapReady, markAppReady } from './utils/bootstrap-ready.js';
import {
  configureNotificationOpen,
  consumeNotificationTargetFromUrl,
  deepLinkToTarget,
  flushPendingNotificationOpen,
  openNotificationTarget,
} from './utils/notification-open';
import { installRuntimeErrorNotifier } from './utils/runtime-error-notifier';
import { initPerfObservers } from './utils/perf-logger.ts';
import { attemptRecovery } from './utils/db-recovery';
import { parseMailto, mailtoToPrefill, shareToPrefill } from './utils/mailto';
import {
  detectRecoveryBoot,
  markRendererRecovered,
  recordBoot,
  trackPageVisibility,
  withoutLinkedMessage,
} from './utils/boot-history';
import { selectedFolder, folders } from './stores/folderStore';
import {
  messageBody,
  selectedMessage,
  attachments,
  searchResults,
  searchActive,
  searching,
  messages,
  page,
  hasNextPage,
  filteredMessages,
  loading,
  messageLoading,
} from './stores/messageStore';
import { canFindInMessage, openFind } from './utils/find-in-message';
import { undoLastMove } from './utils/undo-move';
import { resetReaderZoom, stepReaderZoom, zoomLabel } from './utils/reader-zoom';
import {
  threadingEnabled,
  sidebarOpen,
  showFilters,
  query,
  unreadOnly,
  hasAttachmentsOnly,
  listDensity,
  resolveListDensity,
} from './stores/viewStore';
import {
  selectedConversationIds,
  selectedConversationCount,
  filteredConversations,
} from './stores/conversationStore';

// Ensure hidden views don't block interaction
const style = document.createElement('style');
style.textContent = `
  #login-wrapper[style*="display: none"],
  #login-wrapper[style*="display: none"] *,
  #mailbox-root[style*="display: none"],
  #mailbox-root[style*="display: none"] *,
  #settings-root[style*="display: none"],
  #settings-root[style*="display: none"] *,
  #calendar-root[style*="display: none"],
  #calendar-root[style*="display: none"] *,
  #contacts-root[style*="display: none"],
  #contacts-root[style*="display: none"] *,
  #tasks-root[style*="display: none"],
  #tasks-root[style*="display: none"] *,
  #profile-root[style*="display: none"],
  #profile-root[style*="display: none"] * {
    pointer-events: none !important;
    visibility: hidden !important;
  }

  /* Ensure compose modal is always visible and clickable when present */
  #compose-root {
    pointer-events: auto !important;
    position: relative;
    z-index: 9999;
  }

  #compose-root .fe-modal-backdrop {
    display: flex !important;
    visibility: visible !important;
    opacity: 1 !important;
  }

  #compose-root .fe-modal {
    display: flex !important;
    flex-direction: column !important;
    visibility: visible !important;
    opacity: 1 !important;
  }
`;
document.head.append(style);

// Register tab shortcuts early (before component mount) so Settings.svelte sees them
if (isTauriDesktop) {
  keyboardShortcuts.addShortcuts(TAB_SHORTCUTS);
}

// Calendar, Contacts, and Compose are statically imported (see top of file)
// to prevent Svelte 5 runtime state fragmentation.  Dynamic imports combined
// with Vite's manualChunks caused each chunk to receive its own copy of
// Svelte's internal init_operations() state, leaving next_sibling_getter
// uninitialised and crashing bits-ui floating-layer components.
// See: https://github.com/sveltejs/svelte/issues/15960
//      https://github.com/huntabyte/bits-ui/issues/1465
//      https://github.com/huntabyte/shadcn-svelte/issues/1961

function detectRoute() {
  const route = routeForPath();
  // Plainly signed out (nothing of a session stored at all): the sign-in page
  // at once. A page in a protected route was drawn empty for as long as the
  // app took to start (seconds on a slow phone) and only then sent to it.
  // Anything stored, readable now or not, is decided at bootstrap as before.
  if (PROTECTED_ROUTES.has(route) && !hasStoredSession()) {
    // A notification's target in the URL is queued first: the address is
    // replaced whole below, and it opens once the account is signed in.
    consumeNotificationTargetFromUrl();
    try {
      history.replaceState({ route: 'login' }, '', '/');
    } catch {
      // A sandboxed frame: the address stays, the page is the sign-in page.
    }
    return 'login';
  }
  return route;
}

function routeForPath() {
  const parameters = new URLSearchParams(globalThis.location.search);
  const isAddingAccount = parameters.get('add_account') === 'true';

  if (globalThis.location.pathname === '/login') {
    return 'login';
  }

  if (globalThis.location.pathname.startsWith('/calendar')) {
    return 'calendar';
  }

  if (globalThis.location.pathname.startsWith('/contacts')) {
    return 'contacts';
  }

  if (globalThis.location.pathname.startsWith('/tasks')) {
    return 'tasks';
  }

  if (globalThis.location.pathname.startsWith('/mailbox/profile')) {
    return 'profile';
  }

  if (globalThis.location.pathname.startsWith('/mailbox/settings')) {
    return 'settings';
  }

  // Hidden diagnostics page — auth-independent so users locked out at login
  // can still produce a support report. Not linked from the main UI.
  if (globalThis.location.pathname.startsWith('/mailbox/diagnostics')) {
    return 'diagnostics';
  }

  if (globalThis.location.pathname.startsWith('/mailbox')) {
    return 'mailbox';
  }

  // For root path, check if user is authenticated
  if (globalThis.location.pathname === '/' || globalThis.location.pathname === '') {
    // If adding account, always show login regardless of auth status
    if (isAddingAccount) {
      return 'login';
    }

    return isSignedIn() ? 'mailbox' : 'login';
  }

  return 'login';
}

const PROTECTED_ROUTES = new Set([
  'mailbox',
  'settings',
  'profile',
  'calendar',
  'contacts',
  'tasks',
]);

// api_key is included because getAuthHeader falls back to it when alias_auth
// is absent, and QR pairing can import an account that authenticates only by
// API key. Recognising fewer credential shapes here than the API layer does
// stranded such an account on the login screen right after a successful pair.
const hasReadableCredentials = () =>
  Boolean(
    Local.get('authToken') ||
    Local.get('alias_auth') ||
    Local.get('api_key') ||
    // An account on a custom IMAP server signs in with its server settings.
    imapSettingsFor(Local.get('email')),
  );

// A locked vault cannot answer "is this session signed in?", and treating that
// silence as a no is what made an app-locked phone look signed out after it
// slept. See readSessionStatus in auth-recovery.
const isSignedIn = () => canRouteAsSignedIn({ hasReadableCredentials, isVaultLocked });

const routeStore = writable(detectRoute());
const currentRoute = () => get(routeStore);

let composeVisible = false;
let composeMinimized = false;
let composeCompact = false;
let unsubscribeComposeVisibility: (() => void) | null = null;
let unsubscribeComposeMinimized: (() => void) | null = null;
let unsubscribeComposeCompact: (() => void) | null = null;

const ACCOUNT_KEY_ROUTES = new Set([
  'mailbox',
  'settings',
  'calendar',
  'contacts',
  'tasks',
  'profile',
]);

const updateShortcutState = (route?: string) => {
  const activeRoute = route || currentRoute();
  const inMailbox = activeRoute === 'mailbox';
  const inSettings = activeRoute === 'settings';
  const inCalendar = activeRoute === 'calendar';
  const inContacts = activeRoute === 'contacts';
  const composeOpen = composeVisible && !composeMinimized && inMailbox;
  // Allow keyboard shortcuts when compose is in compact mode (user can interact with mailbox)
  const composeBlocking = composeOpen && !composeCompact;

  keyboardShortcuts.setEnabled(inMailbox && !composeBlocking);
  // The account keys also work on the pages beside the mailbox, which all
  // follow an account switch.
  keyboardShortcuts.setEveryPageEnabled(ACCOUNT_KEY_ROUTES.has(activeRoute) && !composeBlocking);

  if (composeOpen) {
    keyboardShortcuts.setContext('compose');
  } else if (inMailbox) {
    keyboardShortcuts.setContext('list');
  } else if (inSettings) {
    keyboardShortcuts.setContext('settings');
  } else if (inCalendar) {
    keyboardShortcuts.setContext('calendar');
  } else if (inContacts) {
    keyboardShortcuts.setContext('contacts');
  } else if (activeRoute === 'tasks') {
    keyboardShortcuts.setContext('tasks');
  } else {
    keyboardShortcuts.setContext('default');
  }
};

// Assembled in pieces over this file, so it is not modelled
const viewModel: Loose = {
  // Keep a mailboxView-compatible object for backwards compatibility during migration
  mailboxView: {
    // State stores
    storageUsed: mailboxActions.storageUsed,
    storageTotal: mailboxActions.storageTotal,
    localUsage: mailboxActions.localUsage,
    localQuota: mailboxActions.localQuota,
    indexCount: mailboxActions.indexCount,
    indexSize: mailboxActions.indexSize,
    syncPending: mailboxActions.syncPending,
    bodyIndexingEnabled: mailboxActions.bodyIndexingEnabled,
    starredOnly: mailboxActions.starredOnly,
    layoutMode: mailboxActions.layoutMode,
    threadingEnabled,
    selectedConversationIds,
    selectedConversation: mailboxActions.selectedConversation,
    selectedMessage,
    messageBody,
    attachments,
    searchResults,
    searchActive,
    searching,
    accounts: mailboxActions.accounts,
    currentAccount: mailboxActions.currentAccount,
    accountMenuOpen: mailboxActions.accountMenuOpen,
    sidebarOpen,
    mobileReader: mailboxActions.mobileReader,
    showFilters,
    selectedConversationCount,
    bulkMoveOpen: mailboxActions.bulkMoveOpen,
    availableMoveTargets: mailboxActions.availableMoveTargets,
    availableLabels: mailboxActions.availableLabels,
    query,
    unreadOnly,
    hasAttachmentsOnly,
    messages,
    page,
    hasNextPage,
    filteredMessages,
    filteredConversations,
    loading,
    messageLoading,

    // Actions
    load: async () => mailboxActions.load(),
    loadMessages: async () => mailboxActions.loadMessages(),
    toggleRead: async (message: Loose) => mailboxActions.toggleRead(message),
    archiveMessage: async (message: Loose) => mailboxActions.archiveMessage(message),
    deleteMessage: async (message: Loose, options: Loose) =>
      mailboxActions.deleteMessage(message, options),
    toggleStar: async (message: Loose) => mailboxActions.toggleStar(message),
    replyTo: async (message: Loose) => mailboxActions.replyTo(message),
    replyAll: async (message: Loose) => mailboxActions.replyAll(message),
    forwardMessage: async (message: Loose) => mailboxActions.forwardMessage(message),
    onSearch: async (term: string) => mailboxActions.onSearch(term),
    getSelectedConversations: () => mailboxActions.getSelectedConversations(),
    getSelectedMessagesFromConversations: () =>
      mailboxActions.getSelectedMessagesFromConversations(),
    bulkMoveTo: async (target: Loose) => mailboxActions.bulkMoveTo(target),
    contextMoveTo: async (message: Loose, target: Loose) =>
      mailboxActions.contextMoveTo(message, target),
    contextLabel: async (message: Loose, label: Loose, options: Loose) =>
      mailboxActions.contextLabel(message, label, options),
    createLabel: async (name: Loose, color: Loose) => mailboxActions.createLabel(name, color),
    updateLabel: async (keyword: Loose, updates: Loose) =>
      mailboxActions.updateLabel(keyword, updates),
    deleteLabel: async (keyword: Loose) => mailboxActions.deleteLabel(keyword),
    loadLabels: async () => mailboxActions.loadLabels(),
    rebuildFullSearchIndex: async () => mailboxActions.rebuildFullSearchIndex(),
    rebuildSearchFromCache: async () => mailboxActions.rebuildSearchFromCache(),
    toggleBodyIndexing() {
      mailboxActions.toggleBodyIndexing();
    },
    toggleAccountMenu() {
      mailboxActions.toggleAccountMenu();
    },
    toggleBulkMove() {
      mailboxActions.toggleBulkMove();
    },
    addAccount() {
      mailboxActions.addAccount();
    },
    switchAccount: async (acct: Loose) => mailboxActions.switchAccount(acct),
    signOut: async () => mailboxActions.signOut(),
    setLayoutMode: async (mode: string) => mailboxActions.setLayoutMode(mode),
    moveTarget: selectedFolder, // Alias for compatibility
    downloadOriginal: async (message: Loose) => mailboxActions.downloadOriginal(message),
    viewOriginal: async (message: Loose) => mailboxActions.viewOriginal(message),
  },
  // Keep settingsModal for compatibility
  settingsModal: (() => {
    const visibleStore = writable(false);
    return {
      visible(value?: boolean) {
        if (value !== undefined) {
          visibleStore.set(value);
        }

        return get(visibleStore);
      },
      open() {
        visibleStore.set(true);
      },
      storageUsed: mailboxActions.storageUsed,
      storageTotal: mailboxActions.storageTotal,
      localUsage: mailboxActions.localUsage,
      localQuota: mailboxActions.localQuota,
      indexCount: mailboxActions.indexCount,
      indexSize: mailboxActions.indexSize,
      syncPending: mailboxActions.syncPending,
      bodyIndexingEnabled: mailboxActions.bodyIndexingEnabled,
      rebuildIndex: async () => mailboxActions.rebuildFullSearchIndex(),
      toggleBodyIndexing() {
        mailboxActions.toggleBodyIndexing();
      },
    };
  })(),
  route: routeStore,
  currentRoute,
};

// Tooltips are drawn once, above every pane (utils/tooltip-layer.ts).
installTooltipLayer();

const toastsRoot = document.querySelector('#toasts-root');
const toasts: ToastHost = toastsRoot
  ? createToastHost(toastsRoot)
  : {
      show() {},
      dismiss() {},
      items: {
        subscribe: (run: (value: unknown[]) => Loose) => run([]) || (() => {}),
      },
    };

globalThis.addEventListener('outbox-sent', (event) => {
  const detail = (event as CustomEvent)?.detail || {};
  const subject = detail.subject;
  if (!detail.quiet)
    toasts.show(
      subject
        ? i18n.t('ui.messages.main.messageSentSubject', { subject })
        : i18n.t('ui.messages.main.messageSent'),
      'success',
    );
  // A custom IMAP server does not say that the Sent copy arrived.
  if (sentNeedsReadingAgain(detail, Local.get('email'))) {
    void refreshSentFolderAfterSend();
  }
});

const undoSendToasts = new Map<string, number>();

function dismissUndoToast(id: string) {
  const toastId = undoSendToasts.get(id);
  if (toastId != null) toasts?.dismiss?.(toastId);
  undoSendToasts.delete(id);
}

globalThis.addEventListener('pending-send-committed', (event) => {
  const record = (event as CustomEvent)?.detail;
  if (!record?.id) return;
  dismissUndoToast(record.id);
  if (record.archive) {
    archiveRepliedMessage(record).catch(() => {});
  }
  void refreshSentFolderAfterSend(undefined, { account: record.account });
});

globalThis.addEventListener('pending-send-failed', (event) => {
  const detail = (event as CustomEvent)?.detail || {};
  const record = detail.record;
  if (record?.id) dismissUndoToast(record.id);
  const subject = String(record?.subject || i18n.t('ui.messages.main.untitledMessage')).slice(
    0,
    40,
  );
  const reason = typeof detail.error === 'string' ? detail.error.slice(0, 180) : '';
  // While it is still being retried, saying it is in Drafts invites sending
  // it a second time by hand.
  if (detail.willRetry) {
    toasts.show(
      `${i18n.t('ui.messages.main.notSentYetRetrying', { subject })}${reason ? ` ${reason}` : ''}`,
      'warning',
    );
    return;
  }
  const hasDraft = Boolean(record?.draftId || record?.serverDraftId);
  toasts.show(
    `${i18n.t('ui.messages.main.couldNotSend', { subject })}${hasDraft ? ` ${i18n.t('ui.messages.main.stillInDrafts')}` : ''}${reason ? ` ${reason}` : ''}`,
    'error',
  );
});

globalThis.addEventListener('mutation-queue-failed', () => {
  toasts.show(i18n.t('ui.messages.main.changesNotSynced'), 'error');
});

// A specific mutation (delete/move/star/read/label) is confirmed permanently
// failed — roll back its local IDB/store change so this client converges
// back to server truth instead of staying silently out of sync with it.
globalThis.addEventListener('mailbox-mutation-permanently-failed', (event) => {
  mailboxStore.actions.revertFailedMutation((event as CustomEvent).detail);
});

// A queued move reached an IMAP server, which gave the message a new id.
globalThis.addEventListener('mailbox-ids-remapped', (event) => {
  const detail = (event as CustomEvent).detail || {};
  void mailboxStore.actions.applyIdRemap?.(detail.account, detail.remap);
});

// Decides whether an auth failure is real or just the vault being locked.
// Shared by the failure handlers and the mobile resume gate so both agree on
// when the app can authenticate at all.
const authRecoveryPolicy = createAuthRecoveryPolicy({
  isLockEnabled,
  isVaultConfigured,
  isUnlocked,
});

// App Lock seals the saved passwords. The mail engine keeps its own copy of
// each custom server's password, and connections signed in with it, so those
// go too. Unlocking signs in again the first time an account is used.
globalThis.addEventListener('fe:vault-locked', () => {
  void closeAllMailAccounts();
  void closeAllSmtpAccounts();
  void closeAllDavAccounts();
  forgetAllAccessTokens();
});

// Manual lock button — dispatched from Mailbox.svelte sidebar
globalThis.addEventListener('fe:lock-app', () => {
  if (!isLockEnabled() || !isVaultConfigured()) {
    return;
  }

  lockCryptoStore();
  pauseInactivityTimer();
  showLockScreen().then(() => {
    resumeInactivityTimer();
  });
});

// Set up mailboxActions references
mailboxActions.setToasts(toasts);
setIndexToasts(toasts);
setDemoToasts(toasts);
setSignInToasts(toasts);
setNotificationToasts(toasts);
viewModel.toasts = toasts;
viewModel.mailboxView.toasts = toasts;

// Answer the desktop renderer watchdog (src-tauri/src/renderer_watchdog.rs).
// Rust pings this every few seconds; if the WebKit content process has died
// the calls stop arriving and Rust reloads the window. The first answer after
// such a reload comes back flagged so the user learns why the page blinked.
// Installed here, after the toast host exists, and kept free of anything
// that could throw: a page that never answers is reloaded once and then
// left alone, so this handler must be the most reliable code in the file.
if (isTauriDesktop) {
  (globalThis as { __feHeartbeat?: (seq: number) => void }).__feHeartbeat = (seq) => {
    import('./utils/tauri-bridge.js')
      .then(({ invoke }) => invoke('renderer_heartbeat', { seq }))
      .then((reply) => {
        if ((reply as { reloaded?: boolean } | undefined)?.reloaded) {
          toasts.show(i18n.t('ui.messages.main.pageReloaded'), 'info');
        }
      })
      .catch(() => {
        // Never let a failed heartbeat surface; silence is the signal.
      });
  };
}

// Hidden-window timing, for choosing the backgroundThrottling setting. Off
// unless the debug_background_timing flag is set; see background-timing.ts.
if (isTauriDesktop) {
  import('./utils/background-timing')
    .then(({ startBackgroundTiming }) =>
      startBackgroundTiming((line) => {
        import('./utils/tauri-bridge.js')
          .then(({ writeLogLine }) => writeLogLine(line, 'background-timing'))
          .catch(() => {});
      }),
    )
    .catch(() => {});
}

// The iOS app reloads the page when iOS ends its web content process (usually
// for memory; see SceneDelegate.swift), then reports it here: say why the page
// blinked, and leave a line in the diagnostics log.
// The native side also leaves a mark in sessionStorage, read here in case its
// event came before this listener (a page slow to load).
const RENDERER_RECOVERED_KEY = 'fe_renderer_recovered';
const reportRendererRecovery = () => {
  try {
    sessionStorage.removeItem(RENDERER_RECOVERED_KEY);
  } catch {
    // storage unavailable
  }
  console.warn('[renderer] the web content process was ended; the page was reloaded');
  // The page reload history in diagnostics counts these
  markRendererRecovered();
  try {
    toasts.show(i18n.t('ui.messages.main.appReloadedAfterSystemClosed'), 'info');
  } catch {
    // the toast host is not up yet
  }
};
globalThis.addEventListener('fe:renderer-recovered', reportRendererRecovery);
try {
  const recoveredAt = Number(sessionStorage.getItem(RENDERER_RECOVERED_KEY));
  if (recoveredAt && Date.now() - recoveredAt < 60_000) reportRendererRecovery();
} catch {
  // storage unavailable
}

// Reconcile push registrations for ALL signed-in accounts.
// Despite the name kept for call-site compatibility, syncPushNotifications()
// now registers the device token for every account, not just the active one.
const syncPushForActiveAccount = () => {
  // macOS is included: its plugin answers "unsupported" unless the build is
  // signed for APNs, and syncPushNotifications then returns quietly. The
  // browser build keeps its Web Push subscription current (only once the
  // user has allowed notifications). Windows and Linux apps have no remote
  // push; their WebSocket covers notifications while they run.
  if (isTauri && !isTauriMobile && !isTauriMacOS) return;

  import('./utils/push-notifications.js')
    .then(({ syncPushNotifications }) => syncPushNotifications())
    .catch((error) => {
      console.warn('[main] Push notification sync failed:', error);
    });
};

// The same after a sign-in, except that this device registers for the account
// again instead of trusting the registration stored before: the server deletes
// an alias's push registrations when its password changes.
const syncPushAfterSignIn = () => {
  if (isTauri && !isTauriMobile && !isTauriMacOS) return;

  const email = Local.get('email') || '';
  import('./utils/push-notifications.js')
    .then(({ refreshAccountPushOnNextSync, syncPushNotifications }) => {
      refreshAccountPushOnNextSync(email);
      return syncPushNotifications();
    })
    .catch((error) => {
      console.warn('[main] Push notification sync failed:', error);
    });
};

const loginRoot = document.querySelector('#login-root');
const loginWrapper = document.querySelector<HTMLElement>('.fe-login-shell');
if (loginRoot) {
  mount(Login, {
    target: loginRoot,
    props: {
      onSuccess(path = '/mailbox') {
        mailboxActions.resetSessionState?.();
        syncPushAfterSignIn();
        noteSignIn();
        if (viewModel.navigate) {
          // Replace the login history entry so users cannot swipe back to it
          viewModel.navigate(path, { replace: true });
        } else {
          globalThis.location.replace(path);
        }
        // A notification opened before signing in (its target was kept from
        // the address) opens now, after the mailbox it lands in.
        queueMicrotask(() => void flushPendingNotificationOpen());
      },
    },
  });
}

const settingsRoot = document.querySelector<HTMLElement>('#settings-root');
const profileRoot = document.querySelector<HTMLElement>('#profile-root');
// Settings is mounted once and only hidden between visits, so views inside it
// that mirror server state (Filters) watch this to reload when shown again.
const settingsActive = writable(currentRoute() === 'settings');
// The page on screen, for the rails that every page but the mailbox shares.
const pageRoute = writable(currentRoute());
const pageRailsRoot = document.querySelector('#page-rails-root');
if (pageRailsRoot) {
  mount(PageRails, {
    target: pageRailsRoot,
    props: {
      route: pageRoute,
      navigate: (path: string) => viewModel.navigate?.(path),
      applyTheme,
    },
  });
}

// The AI Assistant's panel and floating button: once for every page, in a
// layer above the composer. It draws nothing until an account turns the chat on.
const aiDockRoot = document.querySelector('#ai-dock-root');
if (aiDockRoot) mount(AiChatPanel, { target: aiDockRoot });

// The setup and tour after the first sign-in on this device, and the tour
// again from About & Help.
const firstRunRoot = document.querySelector('#first-run-root');
if (firstRunRoot) {
  noteBoot();
  mount(FirstRun, {
    target: firstRunRoot,
    props: {
      route: pageRoute,
      navigate: (path: string) => viewModel.navigate?.(path),
      applyTheme,
      notify: (message: string, action: { label: string; callback: () => void }) =>
        toasts?.show?.(message, 'info', { duration: 0, action }),
    },
  });
}

if (settingsRoot) {
  mount(Settings, {
    target: settingsRoot,
    props: {
      navigate: (path: string) => viewModel.navigate?.(path),
      active: settingsActive,
      storageUsed: viewModel.mailboxView.storageUsed,
      storageTotal: viewModel.mailboxView.storageTotal,
      localUsage: viewModel.mailboxView.localUsage,
      localQuota: viewModel.mailboxView.localQuota,
      syncPending: viewModel.mailboxView.syncPending,
      indexCount: viewModel.mailboxView.indexCount,
      indexSize: viewModel.mailboxView.indexSize,
      bodyIndexingEnabled: viewModel.mailboxView.bodyIndexingEnabled,
      rebuildIndex:
        viewModel.mailboxView.rebuildFullSearchIndex?.bind(viewModel.mailboxView) ||
        viewModel.mailboxView.rebuildSearchFromCache?.bind(viewModel.mailboxView) ||
        (async () => {
          console.warn('rebuildIndex not available');
        }),
      toggleBodyIndexing: viewModel.mailboxView.toggleBodyIndexing.bind(viewModel.mailboxView),
      toasts,
      applyTheme,
      applyFont,
      applyDensity,
    },
  });
}

// Diagnostics page — mounted lazily on first navigation. Auth-independent
// so it works when login or sync is broken (the times we most need it).
const diagnosticsRoot = document.querySelector('#diagnostics-root') as HTMLElement | null;
let _diagnosticsApp: ReturnType<typeof mount> | null = null;
function mountDiagnostics() {
  if (_diagnosticsApp || !diagnosticsRoot) return;
  _diagnosticsApp = mount(Diagnostics, {
    target: diagnosticsRoot,
    props: {
      // Signed in with readable credentials: send through our own composer.
      // Signed out or locked, the page falls back to the share sheet.
      openComposer(prefill: Record<string, unknown>) {
        if (!hasReadableCredentials()) return false;
        if (!isTauriDesktop && !composeMounted) return false;
        const { composeModal } = viewModel.mailboxView as {
          composeModal?: { open?: (prefill: Record<string, unknown>) => void };
        };
        if (!composeModal?.open) return false;
        composeModal.open(prefill);
        return true;
      },
    },
  });
}

let _profileApp = null;
const profileActive = writable(currentRoute() === 'profile');
if (profileRoot) {
  _profileApp = mount(Profile, {
    target: profileRoot,
    props: {
      navigate: (path: string) => viewModel.navigate?.(path),
      active: profileActive,
    },
  });
}

const calendarRoot = document.querySelector<HTMLElement>('#calendar-root');
let _calendarApp: unknown = null;
let calendarApi: {
  reload?: () => void;
  prefillQuickEvent?: (email?: string) => void;
  applyRemoteChange?: (detail: { type?: string; payload?: unknown }) => void;
} = {
  reload() {},
  prefillQuickEvent() {},
};

const calendarActive = writable(currentRoute() === 'calendar');

// Flag set after bootstrap() completes.  routeStore.subscribe fires
// immediately on subscription (before bootstrap), so without this guard
// mountCalendar/mountContacts would run on the login page and crash.
let _bootstrapComplete = false;

// Flag to track whether background services (sync, outbox, keyboard shortcuts,
// etc.) have been started.  They are deferred until the first authenticated
// mailbox route to avoid errors on the login page, but must only start once.
let _backgroundServicesStarted = false;

// The Tasks page loads Calendar too: task reminders are scheduled from what
// Calendar reads.
const loadsCalendar = (route: string) => route === 'calendar' || route === 'tasks';

// Calendar is now statically imported — mount synchronously.
function mountCalendar() {
  if (_calendarApp || !calendarRoot) {
    return;
  }

  try {
    _calendarApp = mount(Calendar, {
      target: calendarRoot,
      props: {
        navigate: (path: string) => viewModel.navigate?.(path),
        toasts,
        active: calendarActive,
        registerApi(api: typeof calendarApi) {
          if (api) {
            calendarApi = api;
            if (loadsCalendar(currentRoute())) {
              calendarApi.reload?.();
            }
          }
        },
      },
    });
  } catch (err) {
    console.error('Failed to mount calendar component', err);
  }
}

viewModel.calendarView = {
  load() {
    calendarApi.reload?.();
  },
  prefillQuickEvent(email?: string) {
    calendarApi.prefillQuickEvent?.(email);
  },
};

const contactsRoot = document.querySelector<HTMLElement>('#contacts-root');
let contactsApi: { reload?: () => void } = {
  reload() {},
};

// Contacts is now statically imported — mount synchronously.
function mountContacts() {
  if (!contactsRoot) {
    return;
  }

  // Guard: only mount once (successful mount sets dataset.mounted)
  if (contactsRoot.dataset.mounted) {
    return;
  }

  try {
    contactsRoot.dataset.mounted = '1';
    mount(Contacts, {
      target: contactsRoot,
      props: {
        navigate: (path: string) => viewModel.navigate?.(path),
        toasts,
        registerApi(api: typeof contactsApi) {
          if (api) {
            contactsApi = api;
            if (currentRoute() === 'contacts') {
              contactsApi.reload?.();
            }
          }
        },
      },
    });
  } catch (err) {
    console.error('Failed to mount contacts component', err);
  }
}

// The Tasks page. It shows one column on a phone or in a narrow window.
const tasksRoot = document.querySelector('#tasks-root') as HTMLElement | null;
function mountTasks() {
  if (!tasksRoot || tasksRoot.dataset.mounted) return;
  try {
    tasksRoot.dataset.mounted = '1';
    mount(Tasks, {
      target: tasksRoot,
      props: {
        navigate: (path: string) => viewModel.navigate?.(path),
        toasts,
      },
    });
  } catch (err) {
    delete tasksRoot.dataset.mounted;
    console.error('Failed to mount tasks component', err);
  }
}

// Calendar had a Tasks tab at this address before tasks had a page of their
// own. Bookmarks and links to it open the page.
const isOldTasksLink = () =>
  currentRoute() === 'calendar' && globalThis.location.hash.toLowerCase() === '#tasks';
const openOldTasksLink = () => {
  if (isOldTasksLink()) viewModel.navigate('/tasks', { replace: true });
};
globalThis.addEventListener('hashchange', openOldTasksLink);

// Wire WebSocket CustomEvents to the Calendar API.
// The websocket-updater dispatches these events when CalDAV changes arrive.
// We listen here because calendarApi is only available in main.ts scope.
// Contacts.svelte listens for its own fe:contacts-changed and
// fe:contact-changed events; a second listener here reloaded it twice.
// Store references for cleanup on sign-out.
const _feCalendarChanged = () => {
  calendarApi.reload?.();
};

const _feCalendarEventChanged = (event: Event) => {
  // websocket-updater dispatches `{ type, payload }` for calendar event
  // notifications. If the calendar component exposes applyRemoteChange,
  // hand the typed detail to it so it can merge a single change without
  // a full re-fetch (e.g. delete a known event from local state). Older
  // dispatches (no detail) and the create/update fallback still trigger
  // a full reload via the component's internal handling.
  const detail = (event as CustomEvent<{ type?: string; payload?: unknown }>).detail;
  if (detail && typeof detail === 'object' && calendarApi.applyRemoteChange) {
    calendarApi.applyRemoteChange(detail);
    return;
  }
  calendarApi.reload?.();
};

const _feMailServiceToast = (event: Event) => {
  const detail = (event as CustomEvent<{ message?: string; type?: string }>).detail;
  const message = typeof detail?.message === 'string' ? detail.message : '';
  const type = typeof detail?.type === 'string' ? detail.type : 'error';
  if (message) {
    toasts?.show?.(message, type);
  }
};

// Wire the `fe:new-release` CustomEvent (dispatched by websocket-updater's
// releaseWatcher) to the updater modules.  This follows the same pattern
// used for CalDAV/CardDAV events above — websocket-updater dispatches,
// main.ts routes to the appropriate consumer.
let _handleNewReleaseTauri: ((e: Event) => void) | null = null;
let _handleNewReleaseWeb: ((e: Event) => void) | null = null;

globalThis.addEventListener('fe:calendar-changed', _feCalendarChanged);
globalThis.addEventListener('fe:calendar-event-changed', _feCalendarEventChanged);
globalThis.addEventListener('fe:mail-service-toast', _feMailServiceToast);

export function cleanupCustomEventListeners() {
  globalThis.removeEventListener('fe:calendar-changed', _feCalendarChanged);
  globalThis.removeEventListener('fe:calendar-event-changed', _feCalendarEventChanged);
  globalThis.removeEventListener('fe:mail-service-toast', _feMailServiceToast);
  if (_handleNewReleaseTauri) {
    globalThis.removeEventListener('fe:new-release', _handleNewReleaseTauri);
    _handleNewReleaseTauri = null;
  }

  if (_handleNewReleaseWeb) {
    globalThis.removeEventListener('fe:new-release', _handleNewReleaseWeb);
    _handleNewReleaseWeb = null;
  }
}

const composeRoot = document.querySelector('#compose-root');
let _composeApp = null;
// Set once Compose mounts; the diagnostics page sends through it when it can
let composeMounted = false;
let composeApi: Loose = {
  open() {},
  close() {},
  forward() {},
  reply() {},
  setContacts() {},
  isVisible: () => false,
  isMinimized: () => false,
  setToList() {},
  saveDraft() {},
};

const passphraseRoot = document.querySelector('#passphrase-root');
let passphraseApi: Loose = {
  async open() {
    throw new Error('Passphrase modal not available');
  },
  close() {},
};

const mailboxRoot = document.querySelector<HTMLElement>('#mailbox-root');
let _mailboxApp = null;
let mailboxApi: Loose = null;

const composeMailboxView = writable<Loose>(null);

// After a successful send, surface the message in the Sent folder promptly
// instead of waiting for the periodic background sync (reported: "send an email,
// then go to Sent and have to wait for the sync"). When the MessageCreate
// response is available (sentRaw), do an OPTIMISTIC insert so the message shows
// instantly regardless of backend indexer lag; the sync below reconciles it to
// the authoritative copy by id. Then invalidate the Sent cache, kick an
// immediate metadata sync, and reload if it's currently on screen. Best-effort —
// never let this interfere with the send result.
// ── Undo Send ────────────────────────────────────────────────────────────
// Compose writes the message to the pending-send queue (and the outbox) the
// moment Send is pressed, then closes. The queue lives in the main window:
// a late timer, the window coming back, or the next launch submits anything
// overdue. Undo removes that row and reopens the composer. The draft is
// still there — it is deleted only after the server accepts the send.
interface UndoSendResult extends RepliedMessageTarget {
  undoSend?: boolean;
  outboxId?: string;
  undoWindowMs?: number;
  subject?: string;
  archive?: boolean;
  pendingSend?: {
    id: string;
    account: string;
    dueAt: number;
    subject: string;
    emailData?: Record<string, unknown>;
    draftId?: string | null;
    serverDraftId?: string | null;
    sourceMessageId?: string | null;
    archive?: boolean;
    replyToMessageId?: string | null;
    replyToMessageFolder?: string | null;
    sendAs?: string | null;
    createdAt: number;
    phase: 'held' | 'submitting';
  };
}

// "Send & Archive" archives the message the reply answered, for the account
// it was written in. It used to archive whatever the main window had
// selected when the send finished, which after an account switch or a new
// selection was some other message.
function archiveRepliedMessage(target: RepliedMessageTarget | undefined) {
  const message = repliedMessageToArchive(target, {
    isActive: (account) => isActiveAccount(account),
    messages: (get(mailboxStore.state.messages) || []) as Array<{ id?: unknown; folder?: unknown }>,
    selected: get(selectedMessage) as { id?: unknown; folder?: unknown } | null,
  });
  if (!message) {
    if (target?.replyToMessageId) {
      console.warn('[main] Not archiving the replied message: its account is not on screen');
    }
    return Promise.resolve();
  }
  return mailboxActions.archiveMessage(message);
}

function outboxDataToPrefill(data: Record<string, unknown>): Record<string, unknown> {
  // buildPayload formats `from` as `"Name" <email>`; hand back just the bare
  // address so a re-send doesn't double-wrap it.
  const rawFrom = typeof data.from === 'string' ? data.from : '';
  const fromEmail = /<([^>]+)>/.exec(rawFrom)?.[1] || rawFrom;
  const html = typeof data.html === 'string' ? data.html : '';
  const text = typeof data.text === 'string' ? data.text : '';
  const raw = typeof data.raw === 'string' ? data.raw : '';
  return {
    encrypt: /^Content-Type:\s*multipart\/encrypted/im.test(raw) || undefined,
    to: data.to,
    cc: data.cc,
    bcc: data.bcc,
    subject: data.subject,
    html: html || undefined,
    text: text || undefined,
    body: !html && text ? text : undefined,
    from: fromEmail || undefined,
    inReplyTo: data.inReplyTo,
    references: data.references,
    replyToMessageId: data._replyToMessageId,
    replyToMessageFolder: data._replyToMessageFolder,
    attachments: data.attachments,
  };
}

async function reopenComposeFromOutbox(item: {
  emailData?: Record<string, unknown>;
  draftId?: string | null;
  serverDraftId?: string | null;
  sourceMessageId?: string | null;
  account: string;
  heldAt?: number;
}) {
  const data = item?.emailData;
  if (!data) return;
  // The draft was kept (it goes only once the send is confirmed), so the
  // composer picks it up again. Without its ids the next autosave wrote a
  // second draft and left this one behind.
  const prefill: Record<string, unknown> = {
    ...outboxDataToPrefill(data),
    account: item.account,
    heldAt: item.heldAt,
  };
  if (item.draftId) prefill.draftId = item.draftId;
  if (item.serverDraftId) prefill.serverDraftId = item.serverDraftId;
  if (item.sourceMessageId) prefill.sourceMessageId = item.sourceMessageId;
  try {
    if (isTauriDesktop) {
      openComposeWindow({ action: 'open', prefill });
    } else {
      (composeApi.open as (p?: Record<string, unknown>) => void)(prefill);
    }
  } catch (err) {
    console.warn('[main] Failed to reopen composer after undo', err);
  }
}

function handleUndoSend(result: UndoSendResult) {
  const outboxId = result?.outboxId || result?.pendingSend?.id;
  if (!outboxId) return;
  const windowMs = Number(result?.undoWindowMs) || 5000;
  const subject = (result?.subject || result?.pendingSend?.subject || '(No subject)').slice(0, 40);
  // The outbox the item went into, should the user switch before undoing.
  const outboxAccount =
    result?.ownerAccount || result?.pendingSend?.account || Local.get('email') || 'default';

  // The compose window may not share storage with this one (WebView2). Adopt
  // the record it handed us so this window's queue owns the deadline.
  const pending = result?.pendingSend;
  if (pending?.id) {
    void adoptPendingSend({ ...pending, id: outboxId, account: pending.account || outboxAccount });
  } else {
    void startPendingSendController().then(() => syncPendingSends());
  }

  const undo = async () => {
    dismissUndoToast(outboxId);
    try {
      // The outbox row decides. Removing it, under the lock a send claims it
      // with, is what stops the message; the queue record alone does not.
      const held: Loose = cancelPendingSend(outboxId);
      const { cancelled, item }: Loose = await cancelQueuedSend(outboxId, {
        account: outboxAccount,
      });
      if (cancelled) {
        // Also when the queue had already started on it: with the row gone
        // that attempt sends nothing, and the record must not bring it back.
        forgetPendingSend(outboxId);
      } else if (item || !held?.emailData) {
        // Claimed or sent already, or removed somewhere else. Reopening the
        // composer here would have the message both sent and back on screen.
        if (item || !held) toasts?.show?.(i18n.t('ui.messages.main.messageAlreadySent'), 'info');
        return;
      }
      const source = item || held;
      const emailData = item?.emailData || held?.emailData;
      if (emailData) {
        await reopenComposeFromOutbox({
          emailData,
          draftId: source?.draftId,
          serverDraftId: source?.serverDraftId,
          sourceMessageId: source?.sourceMessageId,
          account: outboxAccount,
          heldAt: pending?.createdAt,
        });
      }
    } catch (err) {
      console.warn('[main] Undo send failed', err);
    }
  };

  const toastId =
    toasts?.show?.(i18n.t('ui.messages.main.sendingSubject', { subject }), 'info', {
      duration: windowMs,
      action: { label: i18n.t('ui.messages.common.undo'), callback: () => void undo() },
    }) ?? null;
  if (toastId != null) undoSendToasts.set(outboxId, toastId);
}

async function refreshSentFolderAfterSend(
  sentRaw?: unknown,
  sender: { account?: string | null; sentFolder?: string | null } = {},
) {
  try {
    const acct = Local.get('email') || 'default';
    const sentFolder = mailboxStore.actions.getSentFolderPath?.() as string | undefined;
    if (!sentFolder) return;
    if (sentRaw) await mailboxStore.actions.applyOptimisticSentMessage?.(sentRaw, sender);
    // The optimistic record carries in_reply_to/references, so rebuilding the
    // reply index now (instead of waiting out its 60s TTL) makes the thread
    // count and reply arrow reflect the reply that was just sent.
    try {
      await mailboxStore.actions.refreshReplyTargets?.({ force: true });
    } catch (error) {
      console.warn('[main] Failed to refresh reply targets after send:', error);
    }
    const upper = sentFolder.toUpperCase();
    mailboxStore.actions.invalidateFolderInMemCache?.(acct, sentFolder);
    const sentFolderRec = (get(mailboxStore.state.folders) || []).find(
      (f) => f?.path?.toUpperCase?.() === upper,
    );
    if (sentFolderRec) {
      const { startInitialSync } = await import('./utils/sync-controller.js');
      startInitialSync(acct, [sentFolderRec], { wantBodies: false });
    }
    if (get(mailboxStore.state.selectedFolder) === sentFolder) {
      await mailboxStore.actions.loadMessages?.();
    }
    mailboxStore.actions.updateFolderUnreadCounts?.();
  } catch (err) {
    console.warn('[main] Failed to refresh Sent folder after send:', err);
  }
}

// Compose is now statically imported — mount synchronously.
if (composeRoot) {
  try {
    _composeApp = mount(Compose, {
      target: composeRoot,
      props: {
        toasts,
        mailboxView: composeMailboxView,
        onAddAccount: () => mailboxActions.addAccount(),
        onSetUpSending: () =>
          (viewModel as unknown as { navigate: (path: string) => void }).navigate(
            '/mailbox/settings#server',
          ),
        onManageTemplates: () =>
          (viewModel as unknown as { navigate: (path: string) => void }).navigate(
            '/mailbox/settings#templates',
          ),
        onSent(rawResult?: unknown) {
          const result = (rawResult || {}) as {
            archive?: boolean;
            queued?: boolean;
            sendNow?: boolean;
            sentCopy?: unknown;
            account?: string | null;
            sentFolder?: string | null;
          } & UndoSendResult;
          // Undo-send owns its own archive + eventual Sent refresh (deferred
          // until the window passes), so handle it before the normal paths.
          if (result?.undoSend) {
            handleUndoSend(result);
            return;
          }
          // Queued for an account's own outgoing server: send it now.
          if (result?.sendNow) void processOutbox();
          if (result?.archive) {
            archiveRepliedMessage(result).catch((error) => {
              console.error('[Compose] Failed to archive after send:', error);
            });
          }
          // A queued (offline) send isn't in Sent yet — the outbox surfaces it
          // when it actually goes out, so only refresh on a real send.
          if (!result?.queued) {
            refreshSentFolderAfterSend(result?.sentCopy, {
              account: result?.account,
              sentFolder: result?.sentFolder,
            });
          }
        },
        registerApi(api: typeof composeApi) {
          if (api) {
            composeApi = api;
            if (unsubscribeComposeVisibility) {
              unsubscribeComposeVisibility();
              unsubscribeComposeVisibility = null;
            }

            if (api.visibility?.subscribe) {
              unsubscribeComposeVisibility = api.visibility.subscribe((isVisible: boolean) => {
                composeVisible = Boolean(isVisible);
                if (!composeVisible) {
                  composeMinimized = false;
                }

                updateShortcutState();
              });
            }

            if (unsubscribeComposeMinimized) {
              unsubscribeComposeMinimized();
              unsubscribeComposeMinimized = null;
            }

            if (api.minimized?.subscribe) {
              unsubscribeComposeMinimized = api.minimized.subscribe((isMinimized: boolean) => {
                composeMinimized = Boolean(isMinimized);
                updateShortcutState();
              });
            } else if (api.isMinimized) {
              composeMinimized = Boolean(api.isMinimized());
              updateShortcutState();
            }

            if (unsubscribeComposeCompact) {
              unsubscribeComposeCompact();
              unsubscribeComposeCompact = null;
            }

            if (api.compact?.subscribe) {
              unsubscribeComposeCompact = api.compact.subscribe((isCompact: boolean) => {
                composeCompact = Boolean(isCompact);
                updateShortcutState();
              });
            }
          }
        },
      },
    });
    composeMounted = true;
  } catch (err) {
    console.error('Failed to mount compose component', err);
  }
}

if (passphraseRoot) {
  mount(Passphrase, {
    target: passphraseRoot,
    props: {
      registerApi(api: typeof passphraseApi) {
        if (api) {
          passphraseApi = api;
          viewModel.pgpPassphraseModal = passphraseApi;
          viewModel.mailboxView.passphraseModal = passphraseApi;
          mailService.setPassphraseModal(passphraseApi);
        }
      },
    },
  });
}

const mailboxActive = writable(currentRoute() === 'mailbox');
if (mailboxRoot) {
  _mailboxApp = mount(Mailbox, {
    target: mailboxRoot,
    props: {
      mailboxView: viewModel.mailboxView,
      mailboxStore,
      navigate: (path: string) => viewModel.navigate?.(path),
      active: mailboxActive,
      applyTheme,
      registerApi(api: typeof mailboxApi) {
        if (api) {
          mailboxApi = api;
        }
      },
    },
  });

  // Initialize desktop-only systems (tabs + compose window listener)
  if (isTauriDesktop) {
    resetTabs('INBOX');
    initComposeWindowListener();

    // Keep dock/taskbar badge in sync with INBOX unread count
    folders.subscribe((list) => {
      const inbox = list.find((f) => f.path?.toUpperCase?.() === 'INBOX');
      const count = inbox?.count ?? 0;
      import('./utils/notification-manager.js')
        .then(({ setBadgeCount }) => setBadgeCount(count))
        .catch(() => {});
    });
  }

  // Tauri: intercept all external link clicks app-wide and route them
  // through the shared helper. WRY doesn't reliably support target="_blank"
  // for external links, so explicit opener calls remain the safest behavior.
  if (isTauri) {
    bindExternalLinkInterceptor({
      navigate: (nextPath: string) => viewModel.navigate(nextPath),
      log(...args: unknown[]) {
        console.warn('[main]', ...args);
      },
    } as Parameters<typeof bindExternalLinkInterceptor>[0]);
  }
}

const updateRouteVisibility = (route: string) => {
  if (loginWrapper) {
    loginWrapper.style.display = route === 'login' ? 'block' : 'none';
  }

  if (mailboxRoot) {
    mailboxRoot.style.display = route === 'mailbox' ? 'block' : 'none';
  }

  if (settingsRoot) {
    settingsRoot.style.display = route === 'settings' ? 'block' : 'none';
  }

  if (calendarRoot) {
    calendarRoot.style.display = route === 'calendar' ? 'block' : 'none';
  }

  if (contactsRoot) {
    contactsRoot.style.display = route === 'contacts' ? 'block' : 'none';
  }

  if (tasksRoot) {
    tasksRoot.style.display = route === 'tasks' ? 'block' : 'none';
  }

  if (profileRoot) {
    profileRoot.style.display = route === 'profile' ? 'block' : 'none';
  }

  if (diagnosticsRoot) {
    diagnosticsRoot.style.display = route === 'diagnostics' ? 'block' : 'none';
  }
};

// Forward declaration for handleHashActions
let handleHashActions: (() => void) | undefined;
const autoSyncTimer = null;
let starfieldDisposer: ReturnType<typeof initStarfield> | null = null;
let themeUnsub: (() => void) | null = null;
let systemThemeMediaQuery: MediaQueryList | null = null;
// Named handler so add/removeEventListener share the same reference.
const onSystemThemeChange = () => applyTheme();

// SPA-style navigation to avoid reload flicker
viewModel.navigate = (path: string, options?: { replace?: boolean }) => {
  if (!path || typeof path !== 'string') {
    return;
  }

  const sameOrigin = path.startsWith('/');
  if (!sameOrigin) {
    globalThis.location.href = path;
    return;
  }

  if (path === '/calendar#tasks') path = '/tasks';

  // Check auth for protected routes
  const targetRoute = path.startsWith('/mailbox/settings')
    ? 'settings'
    : path.startsWith('/mailbox/profile')
      ? 'profile'
      : path.startsWith('/mailbox')
        ? 'mailbox'
        : path.startsWith('/calendar')
          ? 'calendar'
          : path.startsWith('/contacts')
            ? 'contacts'
            : path.startsWith('/tasks')
              ? 'tasks'
              : 'login';

  if (
    (targetRoute === 'mailbox' ||
      targetRoute === 'settings' ||
      targetRoute === 'profile' ||
      targetRoute === 'calendar' ||
      targetRoute === 'contacts' ||
      targetRoute === 'tasks') &&
    !hasReadableCredentials()
  ) {
    history.replaceState({ route: 'login' }, '', '/');
    routeStore.set('login');
    return;
  }

  // An account on a custom IMAP server has Calendar and Contacts only when a
  // server for them is saved. Their links stay in place so the features can
  // be found; opening one before then goes to the Servers part of Settings,
  // where it is set up, and says why.
  if (targetRoute === 'calendar' || targetRoute === 'contacts' || targetRoute === 'tasks') {
    const offered = capabilitiesFor(Local.get('email'));
    const needsCalendar = targetRoute !== 'contacts';
    if (needsCalendar ? !offered.calendar : !offered.contacts) {
      toasts?.show?.(
        targetRoute === 'calendar'
          ? i18n.t('ui.messages.main.calendarNeedsServer')
          : targetRoute === 'tasks'
            ? i18n.t('ui.messages.main.tasksNeedsServer')
            : i18n.t('ui.messages.main.contactsNeedsServer'),
        'info',
      );
      (viewModel as unknown as { navigate: (path: string, opts?: unknown) => void }).navigate(
        '/mailbox/settings#server',
        options,
      );
      return;
    }
  }

  const useReplace = options?.replace === true;
  const stateObject = { route: targetRoute };
  const previousHash = window.location.hash;
  const previousHref = window.location.href;
  if (useReplace) {
    history.replaceState(stateObject, '', path);
  } else {
    history.pushState(stateObject, '', path);
  }

  // history.{push,replace}State doesn't fire `hashchange` even when only
  // the hash changes (per HTML spec). Components that listen for
  // hashchange (e.g. Calendar's tab section) rely on it for in-page nav,
  // so we synthesise the event here when the hash actually changed.
  if (window.location.hash !== previousHash) {
    window.dispatchEvent(
      new HashChangeEvent('hashchange', {
        oldURL: previousHref,
        newURL: window.location.href,
      }),
    );
  }

  routeStore.set(detectRoute());

  // Dispatch event for Login component to clear fields when adding account
  if (path.includes('add_account=true')) {
    globalThis.dispatchEvent(new CustomEvent('login-clear-fields'));
  }

  // Handle hash-based actions after route is set
  if (handleHashActions) {
    handleHashActions();
  }
};

// Expose navigation to child contexts
viewModel.mailboxView.navigate = viewModel.navigate;
viewModel.settingsModal.navigate = viewModel.navigate;
mailboxActions.setNavigate(viewModel.navigate);

// Mobile iOS/Android: mirror the native left-edge back gesture and Android's
// system back button. Tauri webviews can launch with a single history entry,
// so authenticated child routes need an app-owned mailbox fallback instead of
// relying on history.length.
const navigateMobileBack = () => {
  const route = currentRoute();
  if (route === 'login') return;

  if (history.length > 1) {
    history.back();
    return;
  }

  if (route !== 'mailbox') viewModel.navigate('/mailbox', { replace: true });
};

bindEdgeSwipeBack({
  isEnabled: () => {
    const route = currentRoute();
    if (route === 'login') return false;
    if (route === 'mailbox') return history.length > 1;
    return isTauriMobile || history.length > 1;
  },
  // A tablet app: an open message that covers the list has a back button, and
  // no browser around it to swipe back.
  isWideEnabled: () =>
    isTauriMobile &&
    Boolean(document.querySelector<HTMLElement>('[data-testid="reader-back"]')?.offsetParent),
  onBack: navigateMobileBack,
});

// Android's system back gesture/button arrives via the native bridge. Mailbox
// owns its own overlay-aware stack, so this shared listener only handles the
// other authenticated screens that stay mounted beside it.
if (isTauriMobile) {
  onBackButton(() => {
    if (currentRoute() !== 'mailbox') navigateMobileBack();
  }).catch((error) => {
    console.warn('[main] Native back-button listener failed:', error);
  });
}

viewModel.pgpPassphraseModal = passphraseApi;

// WebKit synthesizes a percent-encoded text/uri-list clipboard entry from
// JS-written copies that look like "scheme:value" text. Without this, copying
// "foo: bar" from the compose body and pasting into the subject inserts
// "foo:%20bar". See paste-normalizer.ts for details.
installPasteNormalizer();
installNativeFeel();

// Let CSS scope OS-specific workarounds, e.g. disabling content-visibility on
// message rows where WebView2 breaks subject truncation (see Mailbox.svelte).
document.documentElement.dataset.os = getOS();

// Block <input type="file"> clicks on Tauri desktop — WebKit's runOpenPanel
// delegate panics in WKWebView, crashing the app. All file picking is handled
// by the Tauri dialog plugin via pickFiles() in file-picker.ts instead.
if (isTauriDesktop) {
  document.addEventListener(
    'click',
    (e) => {
      const target = e.target as HTMLElement;
      if (target instanceof HTMLInputElement && target.type === 'file') {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true,
  );
}

// openComposeWindow drops forwarded attachments that are too large to survive
// the IPC hand-off to a compose window; it says so here so the user knows to
// re-attach them by hand rather than discovering the omission after sending.
globalThis.addEventListener('fe:compose-attachments-dropped', () => {
  toasts.show(i18n.t('ui.messages.main.forwardAttachmentsTooLarge'), 'warning', 8000);
});

// Compose: Tauri desktop uses separate native windows, web/mobile uses in-app modal
if (isTauriDesktop) {
  viewModel.mailboxView.composeModal = {
    async open(prefill: Loose) {
      // The menu, the tray and mailto: links still reach a locked app, and the
      // compose window has no lock screen of its own: it opens once unlocked.
      lockAppIfDue();
      await _lockScreenPromise;
      openComposeWindow({ action: 'open', prefill });
    },
    close() {},
    forward(prefill: Loose) {
      openComposeWindow({
        action: 'forward',
        prefill: {
          subject: prefill?.subject,
          from: prefill?.from,
          // (the account the message is in, which All inboxes may show from another)
          account: prefill?.account,
          html: prefill?.html,
          attachments: prefill?.attachments,
        },
      });
    },
    async reply(prefill: Loose) {
      // The compose window is a separate Tauri webview that updateReplyBody
      // can't reach, so it opens with the quoted message already in place.
      const html = await prefill?.quotedBody;
      openComposeWindow({
        action: 'reply',
        prefill: {
          subject: prefill?.subject,
          from: prefill?.from,
          // (the account the message is in, which All inboxes may show from another)
          account: prefill?.account,
          to: prefill?.to,
          cc: prefill?.cc,
          date: prefill?.date,
          html,
          inReplyTo: prefill?.inReplyTo,
          references: prefill?.references,
          // The compose window reports these back on compose:sent; they are
          // the only way the main window learns which message to flag
          // \Answered. Dropping them here left desktop replies unflagged
          // everywhere (memory, IndexedDB, and the server).
          replyToMessageId: prefill?.replyToMessageId ?? null,
          replyToMessageFolder: prefill?.replyToMessageFolder ?? null,
        },
      });
    },
    updateReplyBody() {},
    toList() {},
    setContacts() {},
    isVisible: () => false,
  };

  // Listen for compose:sent events from compose windows.
  // The compose webview can't reliably access IDB / db worker, so it
  // relays draft + source IDs back here for the main window to clean up.
  import('@tauri-apps/api/event').then(({ listen }) => {
    // "Add another account…" in a compose window's From menu: sign in here.
    listen('compose:add-account', async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().setFocus();
      } catch {
        // Focus is a nicety; the sign-in page still opens.
      }
      mailboxActions.addAccount();
    });

    // "Set up sending" in a compose window: open the server settings here.
    listen('compose:open-server-settings', async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().setFocus();
      } catch {
        // Focus is a nicety; Settings still opens.
      }
      (viewModel as unknown as { navigate: (path: string) => void }).navigate(
        '/mailbox/settings#server',
      );
    });

    // "Manage templates" in a compose window, and a template saved from one.
    listen('compose:open-templates', async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().setFocus();
      } catch {
        // Focus is a nicety; Settings still opens.
      }
      (viewModel as unknown as { navigate: (path: string) => void }).navigate(
        '/mailbox/settings#templates',
      );
    });
    listen('compose:save-template', async (event) => {
      if (!(await saveTemplate(event.payload as MailTemplate))) {
        toasts?.show?.(i18n.t('templates.saveFailed'), 'error');
      }
    });

    listen('compose:sent', async (event) => {
      const result = event.payload as
        | {
            archive?: boolean;
            queued?: boolean;
            sendNow?: boolean;
            draftId?: string;
            serverDraftId?: string;
            sourceMessageId?: string;
            sentCopyPayload?: Record<string, unknown>;
            sentCopy?: unknown;
            account?: string | null;
            sentFolder?: string | null;
            toast?: { message: string; type?: string };
            undoSend?: boolean;
            outboxId?: string;
            undoWindowMs?: number;
            subject?: string;
            ownerAccount?: string | null;
            replyToMessageId?: string | null;
            replyToMessageFolder?: string | null;
            pendingSend?: UndoSendResult['pendingSend'];
          }
        | undefined;

      // The account the compose window wrote in. Its draft, its source draft
      // message and the message it answered are that account's, whichever one
      // this window shows by now.
      const ownerAccount = result?.ownerAccount || Local.get('email') || 'default';

      // Undo-send from a compose window: the message is already in the outbox;
      // run the Undo toast + timer here. The compose window has already closed.
      if (result?.undoSend) {
        handleUndoSend(result);
        return;
      }

      // Queued for an account's own outgoing server. The compose window may
      // not use the mail engine, so the send happens here.
      if (result?.sendNow) void processOutbox();

      // Show the send/queued/scheduled toast HERE, in the main window. The
      // native compose window suppresses it on purpose: that window closes
      // ~100ms after send, so a toast shown there just flashes and vanishes
      // with the window. It hands the message to us to surface where the user
      // is actually looking.
      if (result?.toast?.message) {
        toasts?.show?.(result.toast.message, (result.toast.type as string) || 'success');
      }

      const preservedSelection = get(selectedMessage);
      const preservedSelectionId = preservedSelection?.id || null;
      const preservedFolder = preservedSelection?.folder || get(mailboxStore.state.selectedFolder);

      // Clean up local draft record (IDB)
      if (result?.draftId) {
        try {
          await deleteDraft(result.draftId, { account: ownerAccount });
        } catch (error) {
          console.warn('[main] Failed to delete local draft after send:', error);
        }
      }

      // Delete server-side draft and source draft message via API.
      // Use dynamic imports to avoid bloating the main bundle.
      const idsToDelete = new Set<string>();
      if (result?.sourceMessageId) {
        idsToDelete.add(result.sourceMessageId);
      }

      if (result?.serverDraftId && result.serverDraftId !== result.sourceMessageId) {
        idsToDelete.add(result.serverDraftId);
      }

      if (idsToDelete.size > 0) {
        try {
          const { requireMailBackend } = await import('./backends');
          const { db } = await import('./utils/db');
          const account = ownerAccount;
          for (const id of idsToDelete) {
            // Server delete (404 = already gone)
            try {
              await requireMailBackend(account).deleteMessage(id, { permanent: true });
            } catch (error) {
              const status = (error as { status?: number })?.status;
              if (status !== 404) {
                console.warn('[main] Failed to delete server draft after send:', error);
              }
            }

            // Local cache delete (best effort)
            try {
              await db.messages.where('[account+id]').equals([account, id]).delete();
            } catch {
              // Ignore — main goal was server cleanup
            }
          }
        } catch (error) {
          console.warn('[main] Draft cleanup imports failed:', error);
        }
      }

      // The native compose window now saves its own Sent copy (it has the
      // full attachment content; the main window only ever received a
      // stripped payload and produced attachment-less Sent entries). Here we
      // just do the IDB-dependent follow-ups the compose window can't.
      if (result?.sentCopyPayload) {
        // Set \Answered flag on the original message if this was a reply
        const origId = result.sentCopyPayload.replyToMessageId as string;
        if (origId) {
          try {
            const { markOriginalAnswered } = await import('./utils/answered-flag');
            await markOriginalAnswered(origId, { account: ownerAccount });
          } catch (error) {
            console.warn(String.raw`[main] Failed to set \Answered flag:`, error);
          }
        }
      }

      // Surface the just-sent message in Sent promptly (don't wait for the
      // periodic sync). Runs whether or not we archive the source; a queued
      // (offline) send isn't in Sent yet so it's skipped. Awaited because the
      // optimistic Sent record it writes is what the reply index reads, and
      // the list reload below must not race ahead of it.
      if (!result?.queued) {
        await refreshSentFolderAfterSend(result?.sentCopy, {
          account: result?.account,
          sentFolder: result?.sentFolder,
        });
      }

      if (result?.archive) {
        await archiveRepliedMessage(result).catch(() => {});
        return;
      }

      await mailboxStore.actions.loadMessages?.();
      if (preservedSelectionId && get(mailboxStore.state.selectedFolder) === preservedFolder) {
        const refreshedSelection = get(mailboxStore.state.messages).find(
          (message) => message?.id === preservedSelectionId,
        );
        if (refreshedSelection) {
          mailboxStore.actions.selectMessage?.(refreshedSelection);
        }
      }
    });
  });
} else {
  viewModel.mailboxView.composeModal = {
    open(prefill: Loose) {
      composeApi.open(prefill);
    },
    close() {
      composeApi.close();
    },
    forward(prefill: Loose) {
      composeApi.forward({
        subject: prefill?.subject,
        from: prefill?.from,
        // (the account the message is in, which All inboxes may show from another)
        account: prefill?.account,
        // forwardMessage already built the quoted body with its "Forwarded
        // message" header. The message open in the reader is no stand-in for
        // it: it has no header, and can be another message.
        html: prefill?.html,
        body: prefill?.body,
        attachments: prefill?.attachments,
      });
    },
    reply(prefill: Loose) {
      return composeApi.reply({
        subject: prefill?.subject,
        from: prefill?.from,
        // (the account the message is in, which All inboxes may show from another)
        account: prefill?.account,
        to: prefill?.to,
        cc: prefill?.cc,
        date: prefill?.date,
        // The quote comes through updateReplyBody. The message open in the
        // reader is no stand-in for it: it can be another message.
        body: prefill?.body,
        bodyLoading: prefill?.bodyLoading,
        inReplyTo: prefill?.inReplyTo,
        references: prefill?.references,
        // The message replied to, which the send marks \Answered. Without
        // these the in-page compose never flagged it, so IMAP clients
        // (Thunderbird) never showed a webmail reply.
        replyToMessageId: prefill?.replyToMessageId ?? null,
        replyToMessageFolder: prefill?.replyToMessageFolder ?? null,
      });
    },
    updateReplyBody: (body: Loose, options: Loose) => composeApi.updateReplyBody?.(body, options),
    toList(list: Loose) {
      composeApi.setToList(list);
    },
    setContacts(list: Loose) {
      composeApi.setContacts(list);
    },
    isVisible: () => composeApi.isVisible?.(),
  };
}

mailboxActions.setComposeModal(viewModel.mailboxView.composeModal);
viewModel.mailboxView.passphraseModal = viewModel.pgpPassphraseModal;
// Update Svelte compose with mailboxView ref via store
composeMailboxView.set(viewModel.mailboxView);

// Share toasts with settings
viewModel.settingsModal.toasts = viewModel.toasts;

routeStore.subscribe((route) => {
  const mailboxMode =
    route === 'mailbox' ||
    route === 'settings' ||
    route === 'profile' ||
    route === 'calendar' ||
    route === 'contacts' ||
    route === 'tasks';
  document.body.classList.toggle('mailbox-mode', mailboxMode);
  document.body.classList.toggle('settings-mode', route === 'settings');
  document.body.classList.toggle('route-mailbox', route === 'mailbox');
  syncShell();
  if (route !== 'mailbox') {
    composeApi.close();
  }

  // Update active stores instead of using $set
  mailboxActive.set(route === 'mailbox');
  calendarActive.set(route === 'calendar');
  profileActive.set(route === 'profile');
  settingsActive.set(route === 'settings');
  pageRoute.set(route);
  setTasksPageActive(route === 'tasks');
  if (_bootstrapComplete && isOldTasksLink()) queueMicrotask(openOldTasksLink);
  if (mailboxMode && _bootstrapComplete) {
    // Lazily mount Calendar and Contacts on first authenticated route.
    // They are deferred to avoid Svelte 5 runtime crashes on the login page.
    mountCalendar();
    mountContacts();
    mountTasks();
    // Start background services on first authenticated route if bootstrap
    // ran on the login page (where mailboxMode was false).  These must only
    // start once — the flag prevents duplicate timers/listeners.
    if (!_backgroundServicesStarted) {
      _backgroundServicesStarted = true;
      startAutoMetadataSync();
      startOutboxProcessor();
      void startPendingSendController();
      syncPendingDrafts();
      initMutationQueue();
      globalThis.addEventListener('online', () => {
        processOutbox();
        syncPendingDrafts();
        processMutationQueue();
        globalThis.__feFlushPendingSends?.();
      });
    }

    if (starfieldDisposer) {
      starfieldDisposer();
      starfieldDisposer = null;
    }
  } else if (!mailboxMode && !starfieldDisposer) {
    // Only init starfield on non-mailbox routes (login page).
    // The extra !mailboxMode guard prevents the starfield from starting
    // when _bootstrapComplete is still false on the initial subscription
    // fire (before bootstrap runs).
    starfieldDisposer = initStarfield();
  }

  updateRouteVisibility(route);
  if (route !== 'settings') {
    viewModel.settingsModal.visible(false);
  }

  if (route === 'mailbox') {
    viewModel.mailboxView.load();
  }

  if (route === 'settings') {
    viewModel.settingsModal.open();
  }

  if (route === 'diagnostics') {
    mountDiagnostics();
  }

  if (loadsCalendar(route)) {
    viewModel.calendarView.load();
  }

  if (route === 'contacts') {
    contactsApi.reload?.();
  }
});

let _keyboardShortcutsStarted = false;

function initKeyboardShortcuts() {
  if (_keyboardShortcutsStarted) return;
  _keyboardShortcutsStarted = true;
  const handleRouteChange = (route: string) => {
    updateShortcutState(route);
  };

  routeStore.subscribe(handleRouteChange);
  updateShortcutState(currentRoute());

  // Register handlers
  // Common / message-level
  keyboardShortcuts.on('new-message', () => {
    if (currentRoute() === 'mailbox') {
      composeApi.open();
    }
  });

  keyboardShortcuts.on('reply', () => {
    const message = get(viewModel.mailboxView.selectedMessage);
    if (message) {
      viewModel.mailboxView.replyTo(message);
    } else {
      viewModel.mailboxView.toasts?.show?.(i18n.t('ui.messages.main.selectMessageToReply'), 'info');
    }
  });

  keyboardShortcuts.on('reply-all', () => {
    const message = get(viewModel.mailboxView.selectedMessage);
    if (message) {
      viewModel.mailboxView.replyAll?.(message);
    } else {
      viewModel.mailboxView.toasts?.show?.(
        i18n.t('ui.messages.main.selectMessageToReplyAll'),
        'info',
      );
    }
  });

  keyboardShortcuts.on('reply-list', () => {
    const message = get(viewModel.mailboxView.selectedMessage);
    if (message) {
      viewModel.mailboxView.replyTo(message);
    } else {
      viewModel.mailboxView.toasts?.show?.(i18n.t('ui.messages.main.selectMessageToReply'), 'info');
    }
  });

  keyboardShortcuts.on('forward', () => {
    const message = get(viewModel.mailboxView.selectedMessage);
    if (message) {
      viewModel.mailboxView.forwardMessage?.(message);
    }
  });

  keyboardShortcuts.on('save-draft', async () => {
    if (!composeApi?.isVisible?.()) {
      viewModel.mailboxView.toasts?.show?.(
        i18n.t('ui.messages.main.openComposeToSaveDraft'),
        'info',
      );
      return;
    }

    try {
      await composeApi.saveDraft?.();
    } catch (error) {
      console.error('[Shortcuts] Failed to save draft', error);
      viewModel.mailboxView.toasts?.show?.(i18n.t('ui.messages.main.failedToSaveDraft'), 'error');
    }
  });

  keyboardShortcuts.on('print', async () => {
    // (the open message on a page of its own, as the reader's Print does)
    if (currentRoute() === 'mailbox' && (await mailboxApi?.printOpenMessage?.())) return;
    try {
      globalThis.print();
    } catch {
      if (isTauri) {
        viewModel.mailboxView.toasts?.show?.(i18n.t('ui.messages.main.printNotSupported'), 'info');
      }
    }
  });

  // Receiving / navigation
  keyboardShortcuts.on('refresh', () => {
    if (currentRoute() === 'mailbox') mailboxApi?.refresh?.();
  });

  keyboardShortcuts.on('refresh-all', () => {
    mailboxApi?.refresh?.();
  });

  // G then I, T or D: the folder's message list, from any page. The reader
  // closes with it (a folder link names no message).
  const goToFolder = (path: string | null | undefined) => {
    if (path) viewModel.navigate?.(`/mailbox#${encodeURIComponent(path)}`);
  };
  keyboardShortcuts.on('go-inbox', () => goToFolder('INBOX'));
  keyboardShortcuts.on('go-sent', () => goToFolder(mailboxStore.actions.getSentFolderPath()));
  keyboardShortcuts.on('go-drafts', () =>
    goToFolder(mailboxStore.actions.getDraftsFolderPath() as string),
  );
  keyboardShortcuts.on('back-to-list', () => {
    if (currentRoute() === 'mailbox') mailboxApi?.backToList?.();
  });

  keyboardShortcuts.on('expand-thread', () => {
    if (currentRoute() !== 'mailbox') {
      return;
    }

    mailboxApi?.expandSelectedThread?.();
  });
  keyboardShortcuts.on('collapse-thread', () => {
    if (currentRoute() !== 'mailbox') {
      return;
    }

    mailboxApi?.collapseSelectedThread?.();
  });

  // Managing / marking / tags
  keyboardShortcuts.on('toggle-read', () => {
    if (currentRoute() === 'mailbox' && mailboxApi?.toggleReadSelected) {
      mailboxApi.toggleReadSelected();
      return;
    }
    const message = get(viewModel.mailboxView.selectedMessage);
    if (message) {
      viewModel.mailboxView.toggleRead(message);
    }
  });

  keyboardShortcuts.on('mark-thread-read', () => {
    if (currentRoute() !== 'mailbox') {
      return;
    }

    mailboxApi?.markSelectedThreadRead?.();
  });

  keyboardShortcuts.on('mark-folder-read', () => {
    if (currentRoute() !== 'mailbox') return;
    const folderPath = get(selectedFolder);
    if (folderPath) {
      mailboxStore.actions.markFolderAsRead(folderPath);
    }
  });

  keyboardShortcuts.on('mark-junk', () => {
    if (currentRoute() !== 'mailbox') return;
    mailboxApi?.markJunkSelected?.();
  });

  keyboardShortcuts.on('mark-not-junk', () => {
    if (currentRoute() !== 'mailbox') return;
    mailboxApi?.markNotJunkSelected?.();
  });

  keyboardShortcuts.on('star', () => {
    const message = get(viewModel.mailboxView.selectedMessage);
    if (message) {
      viewModel.mailboxView.toggleStar(message);
    }
  });

  keyboardShortcuts.on('archive', () => {
    const message = get(viewModel.mailboxView.selectedMessage);
    if (mailboxApi?.archiveSelected) {
      mailboxApi.archiveSelected();
      return;
    }

    if (message) {
      viewModel.mailboxView.archiveMessage(message);
    }
  });

  keyboardShortcuts.on('delete', () => {
    const message = get(viewModel.mailboxView.selectedMessage);
    if (mailboxApi?.deleteSelected) {
      mailboxApi.deleteSelected();
      return;
    }

    if (message) {
      viewModel.mailboxView.deleteMessage(message, { permanent: false });
    }
  });

  keyboardShortcuts.on('delete-permanent', () => {
    mailboxApi?.deleteSelected?.({ permanent: true });
  });

  keyboardShortcuts.on('next-message', () => {
    if (currentRoute() !== 'mailbox') {
      return;
    }

    mailboxApi?.selectNext?.();
  });

  keyboardShortcuts.on('previous-message', () => {
    if (currentRoute() !== 'mailbox') {
      return;
    }

    mailboxApi?.selectPrevious?.();
  });

  // Checking messages from the keyboard, as Shift+click does with the mouse
  // (the terminal client too, where Shift+click is the terminal's own)
  keyboardShortcuts.on('toggle-select', () => {
    if (currentRoute() !== 'mailbox') return;
    mailboxApi?.toggleSelectCurrent?.();
  });

  keyboardShortcuts.on('select-all', () => {
    if (currentRoute() !== 'mailbox') return;
    mailboxApi?.selectAllRows?.();
  });

  keyboardShortcuts.on('extend-selection-down', () => {
    if (currentRoute() !== 'mailbox') return;
    mailboxApi?.extendSelectionDown?.();
  });

  keyboardShortcuts.on('extend-selection-up', () => {
    if (currentRoute() !== 'mailbox') return;
    mailboxApi?.extendSelectionUp?.();
  });

  // Search
  // Note: these previously used document.querySelector('.fe-search'), a
  // class that no longer exists anywhere in the rendered markup (leftover
  // from a pre-shadcn refactor) — the selector always returned null, so
  // these silently did nothing. mailboxApi.focusSearch() uses the search
  // input's live component ref instead.
  keyboardShortcuts.on('quick-filter', () => {
    if (currentRoute() !== 'mailbox') return;
    mailboxApi?.focusSearch?.();
  });

  // Size of the message being read. The toast says where it landed, since
  // with no message open nothing else on screen changes.
  const zoomTo = (zoom: number) =>
    toasts?.show?.(
      i18n.t('ui.messages.main.messageTextZoom', { zoom: zoomLabel(zoom) }),
      'info',
      1500,
    );
  keyboardShortcuts.on('zoom-in', () => {
    if (currentRoute() === 'mailbox') zoomTo(stepReaderZoom(1));
  });
  keyboardShortcuts.on('zoom-out', () => {
    if (currentRoute() === 'mailbox') zoomTo(stepReaderZoom(-1));
  });
  keyboardShortcuts.on('zoom-reset', () => {
    if (currentRoute() === 'mailbox') zoomTo(resetReaderZoom());
  });

  keyboardShortcuts.on('undo-move', () => {
    if (currentRoute() !== 'mailbox') return;
    void undoLastMove();
  });

  // With a message open, finds text in it; otherwise searches the mailbox.
  keyboardShortcuts.on('find-in-message', () => {
    if (currentRoute() !== 'mailbox') return;
    if (canFindInMessage()) openFind();
    else mailboxApi?.focusSearch?.();
  });

  keyboardShortcuts.on('quick-filter-advanced', () => {
    if (currentRoute() !== 'mailbox') return;
    mailboxApi?.focusSearch?.();
  });

  // Help
  keyboardShortcuts.on('help', () => {
    showShortcutsHelp();
  });

  // Accounts: Ctrl+Alt+1-9 (Option+Command on a Mac) switch to the account in
  // that place in the list, top to bottom as the account rail shows them;
  // Ctrl+Alt+Down and Up go to the next and previous one, wrapping round.
  const signedInAccounts = (): { email: string }[] => {
    const listed = (get(mailboxActions.accounts) || []) as { email?: string }[];
    const list: { email?: string }[] = listed.length ? listed : Accounts.getAll();
    return list.filter((account): account is { email: string } => Boolean(account?.email));
  };
  const activeAccountIndex = (list: { email: string }[]) => {
    const active = (get(mailboxActions.currentAccount) || Accounts.getActive() || '').toLowerCase();
    return list.findIndex((account) => account.email.toLowerCase() === active);
  };
  const switchToAccount = (account: { email: string } | undefined) => {
    if (!account || !ACCOUNT_KEY_ROUTES.has(currentRoute())) return;
    Promise.resolve(mailboxActions.switchAccount(account.email)).catch((error) => {
      console.error('[Shortcuts] Account switch failed', error);
    });
  };
  for (let i = 1; i <= 9; i++) {
    keyboardShortcuts.on(`account-${i}`, () => switchToAccount(signedInAccounts()[i - 1]));
  }
  const stepAccount = (step: number) => {
    const list = signedInAccounts();
    if (list.length < 2) return;
    const from = activeAccountIndex(list);
    const index = from < 0 ? 0 : (from + step + list.length) % list.length;
    switchToAccount(list[index]);
  };
  keyboardShortcuts.on('next-account', () => stepAccount(1));
  keyboardShortcuts.on('previous-account', () => stepAccount(-1));

  // Tab shortcut handlers (desktop only — shortcuts registered at module init, handlers bound here)
  if (isTauriDesktop) {
    keyboardShortcuts.on('new-tab', () => {
      const message = get(selectedMessage);
      if (message) {
        openMessageTab(message);
      }
    });

    keyboardShortcuts.on('close-tab', () => {
      closeTab(get(activeTabId));
    });

    keyboardShortcuts.on('next-tab', () => {
      const id = getNextTabId();
      if (id) {
        activateTab(id);
      }
    });

    keyboardShortcuts.on('prev-tab', () => {
      const id = getPrevTabId();
      if (id) {
        activateTab(id);
      }
    });

    for (let i = 1; i <= 9; i++) {
      keyboardShortcuts.on(`tab-${i}`, () => {
        const id = getTabIdByIndex(i - 1);
        if (id) {
          activateTab(id);
        }
      });
    }
  }
}

function showShortcutsHelp() {
  mailboxApi?.showShortcutsHelp?.();
}

// The strips around the iOS webview are native views. They start in the
// system appearance; this keeps them on the theme the user picked and on the
// sign-in screen's own ground (see utils/shell-background.js).
function syncShell() {
  syncShellBackground({
    themeDark: document.documentElement.classList.contains('dark'),
    route: currentRoute(),
    width: window.innerWidth,
  });
}

// The sign-in ground changes at the phone width, which an iPad crosses in
// Split View.
if (isTauriMobile && nativePlatform === 'ios') {
  window.addEventListener('resize', syncShell, { passive: true });
}

function applyTheme(pref?: string) {
  const theme = pref || getEffectiveSettingValue('theme') || 'system';
  const prefersDark =
    globalThis.matchMedia && globalThis.matchMedia('(prefers-color-scheme: dark)').matches;
  const isDark = theme === 'dark' || (theme === 'system' && prefersDark);

  // For shadcn compatibility, toggle 'dark' class on <html> element
  document.documentElement.classList.toggle('dark', isDark);

  // Keep legacy body classes for backward compatibility during migration
  document.body.classList.remove('light-mode', 'dark-mode');
  document.body.classList.add(isDark ? 'dark-mode' : 'light-mode');

  syncShell();
}

/**
 * Row density, specification §2.6.
 *
 * Sets data-density on <html>. Only components that read --row-height and
 * --row-pad-y respond, so this changes list rhythm without touching forms or
 * buttons. Power density also shrinks the folder tree and makes the list
 * single-line, which needs the listDensity store as well as the attribute. Mobile is always comfortable, enforced in fe-tokens.css rather than
 * here so it holds on viewport resize without a JS round trip.
 */
function applyDensity(pref?: string) {
  const resolved = resolveListDensity(pref || getEffectiveSettingValue('list_density'));
  document.documentElement.dataset.density = resolved;
  listDensity.set(resolved);
}

/**
 * Layout preview. Sets data-layout-preview on <html>; every rule of the new
 * desktop look in styles/layout-preview.css is scoped under it, so with the
 * setting off the classic layout is untouched. Subscribed to the setting's
 * store, which covers the toggle in Settings without a callback.
 */
function applyLayoutPreview(on: boolean) {
  document.documentElement.toggleAttribute('data-layout-preview', on);
  void setOverlayTitleBar(on);
}

/**
 * Apply font to document
 * Updates CSS variables to change font throughout app
 * @param {string} fontFamily - CSS font-family value (e.g., '"Inter Variable", system-ui, sans-serif')
 */
function applyFont(fontFamily: string) {
  if (!fontFamily) {
    fontFamily = 'system-ui, -apple-system, sans-serif'; // Default
  }

  // Update CSS variables on :root
  document.documentElement.style.setProperty('--brand-font', fontFamily);

  // For headings, keep serif if system, otherwise use same font
  if (fontFamily.includes('system-ui')) {
    document.documentElement.style.setProperty('--brand-heading-font', "'Georgia', serif");
  } else {
    // Use same font for headings when custom font selected
    document.documentElement.style.setProperty('--brand-heading-font', fontFamily);
  }
}

function initStarfield() {
  const layers = [
    {
      id: 'stars',
      starCount: 180,
      speed: 0.15,
      maxRadius: 1.2,
    },
    {
      id: 'stars2',
      starCount: 120,
      speed: 0.08,
      maxRadius: 1.4,
    },
    {
      id: 'stars3',
      starCount: 80,
      speed: 0.04,
      maxRadius: 1.6,
    },
  ];

  const disposers = layers.map((layer) => createStarfield(layer.id, layer));

  return () => {
    for (const dispose of disposers) {
      dispose?.();
    }
  };
}

// ── App Lock helpers (used by bootstrap and exported for Settings) ──

/**
 * Show the lock screen overlay and wait for the user to unlock.
 * Returns a promise that resolves when unlock succeeds.
 * Guarded against concurrent calls — if a lock screen is already showing,
 * returns the existing promise instead of mounting a second component.
 */
let _lockScreenPromise: Promise<void> | null = null;
async function showLockScreen(): Promise<void> {
  if (_lockScreenPromise) {
    return _lockScreenPromise;
  }

  _lockScreenPromise = new Promise((resolve) => {
    const lockOverlay = document.querySelector('#app-lock-overlay') as HTMLElement | null;
    if (!lockOverlay) {
      _lockScreenPromise = null;
      resolve();
      return;
    }

    lockOverlay.style.display = 'block';
    // Mounted synchronously from a static import. A lazy chunk here left a
    // visible gap between the shell painting and the lock covering it.
    const comp = mount(LockScreen, { target: lockOverlay });
    hideBootLockCover();
    lockOverlay.addEventListener(
      'unlock',
      () => {
        unmount(comp);
        lockOverlay.style.display = 'none';
        _lockScreenPromise = null;
        // While the app sat locked, background loads (websocket ticks,
        // sync completions) read IndexedDB without the key, so sealed
        // messages landed in the in-memory list and LRU cache as empty
        // shells (no subject or sender). Drop that cache and re-read the
        // current folder now that the key is back; without this the
        // blank rows stick around until the user re-selects the folder.
        try {
          mailboxStore.actions.clearFolderMessageCache?.();
          void mailboxStore.actions.loadMessages?.()?.catch?.(() => {});
        } catch {
          // Refresh is best-effort; re-selecting the folder recovers too.
        }

        // Everything that could not authenticate while the vault was shut.
        // The mobile resume burst skips itself when it lands on a locked
        // app, and the visibility handler that normally revives the
        // WebSockets has already been and gone, so unlocking is the only
        // point left to run this. Without it the app sits unlocked with
        // dead sockets and a queue that has not drained.
        try {
          // Skipped at launch while the accounts could not be read.
          preconnectApi();
          processMutationQueue();
          syncPushForActiveAccount();
          globalThis.dispatchEvent(new CustomEvent('fe:force-reconnect'));
        } catch (err) {
          console.warn('[app-lock] post-unlock resume failed:', err);
        }

        // Search indexing is deferred while the vault is locked (the cache is
        // unreadable then). Pick it up now that the key is back — after
        // bootstrap has settled the account and database on a cold start.
        void appReady
          .then(() => searchStore.actions.resumeAfterUnlock?.())
          .catch((err: unknown) => {
            console.warn('[app-lock] search resume after unlock failed:', err);
          });

        resolve();

        // A notification tapped while the app was locked opens now.
        queueMicrotask(() => void flushPendingNotificationOpen());
      },
      { once: true },
    );
  });
  return _lockScreenPromise;
}

// The static cover index.html paints on a locked cold start, before any
// bundle runs. Hidden as soon as the real lock screen mounts, and dropped
// entirely (with the overlay it sits in) when bootstrap decides no lock is
// due after all, which happens when that script's cheap check and the
// real one disagree (a corrupt pref, a session stash that still restores).
function hideBootLockCover(): void {
  const cover = document.getElementById('app-lock-boot');
  if (cover) cover.style.display = 'none';
  document.documentElement.classList.remove('app-lock-boot');
}

function settleBootLockCover(): void {
  hideBootLockCover();
  if (_lockScreenPromise) return;
  const lockOverlay = document.querySelector('#app-lock-overlay') as HTMLElement | null;
  if (lockOverlay) lockOverlay.style.display = 'none';
}

// True when the cold-start path below will end up showing the lock screen.
// Used to mount it at the very top of bootstrap so the PIN pad is on screen
// while the rest of boot (clear-manifest fetch, DB init) runs behind it.
// Settings > Appearance > Text size, now and whenever it is changed
effectiveTextSize.subscribe(setChosenTextScale);

function lockScreenDueAtBoot(): boolean {
  return isLockEnabled() && isVaultConfigured() && !isUnlocked() && !wasUnlockedThisSession();
}

/**
 * Start the inactivity timer that re-locks the app.
 * Safe to call multiple times — restarts the timer each time.
 * Exported so AppLockSettings can start it when the user first enables lock.
 */
export function startAppLockTimer() {
  startInactivityTimer(() => {
    lockCryptoStore();
    pauseInactivityTimer();
    showLockScreen().then(() => {
      resumeInactivityTimer();
    });
  });
}

async function bootstrap() {
  const root = document.querySelector('#rl-app');
  if (!root) {
    return;
  }

  // Shortcuts are registered before anything is awaited. The mailbox can be
  // on screen before bootstrap finishes (the demo account, a cached list),
  // and a key pressed then did nothing: on a slow machine the first arrow
  // keys in the terminal client were lost. They are only enabled on the
  // mailbox (updateShortcutState), so the sign-in page is unaffected.
  initKeyboardShortcuts();

  // Only when a Forward Email account (or the sign-in page) will use the API.
  preconnectApi();

  // A web notification opened in a new window carries its target in the URL.
  // Read it before anything below rewrites the URL (the sign-in and App Lock
  // redirects replace it whole); it is only queued, and opens once ready.
  consumeNotificationTargetFromUrl();

  // App Lock first. The script in index.html already painted a static
  // cover; mounting the real lock screen now, before the clear-manifest fetch
  // and database init, means the PIN pad is usable as early as possible. The
  // same promise is awaited further down where the route depends on it.
  if (lockScreenDueAtBoot()) {
    pauseInactivityTimer();
    void showLockScreen();
  }

  // Follow the OS text size before the first paint of real content, so text
  // does not visibly resize a moment after the app appears. No-op off iOS.
  // Note this load for the diagnostics report, which counts reloads that
  // followed a page dying on screen (iOS renderer kills, watchdog reloads).
  recordBoot();
  trackPageVisibility();
  // The page keeps dying soon after it loads (see isCrashLoop). iOS reloads
  // the same URL, so a launch that opened a heavy message opened it again and
  // died again: land on its folder instead, and let the launch skip warm-up
  // work (see isRecoveryBoot).
  // Only in the mobile apps: elsewhere the on-screen marker is shared between
  // windows and tabs, and a page ends there only when it is closed.
  if (isTauriMobile && detectRecoveryBoot()) {
    try {
      const hash = /^\/mailbox\/?$/.test(location.pathname)
        ? withoutLinkedMessage(location.hash)
        : location.hash;
      if (hash !== location.hash) {
        history.replaceState(null, '', `${location.pathname}${location.search}${hash}`);
      }
    } catch {
      // the link opens as usual
    }
    console.warn('[boot] the page ended soon after loading more than once; starting lighter');
  }

  try {
    initOsTextScale();
  } catch {
    /* text stays at the default scale */
  }

  // Repair a layout viewport that came back wider than the phone (after the
  // WebContent process was killed and the page reloaded), which otherwise
  // renders the desktop layout on a phone. No-op off the mobile apps.
  try {
    installViewportGuard();
  } catch {
    /* the native side repairs the viewport as well */
  }

  // Keep dialogs above the on-screen keyboard (see installKeyboardViewport).
  try {
    installKeyboardViewport();
  } catch {
    /* dialogs fall back to the full layout viewport */
  }

  // Theme and density come from localStorage synchronously. Applying them
  // here, rather than after i18n and database init below, means the first
  // visible frame is not drawn in the light theme or at the wrong row height.
  try {
    applyTheme(getEffectiveSettingValue('theme') as string);
    applyDensity(getEffectiveSettingValue('list_density') as string);
    threadingEnabled.set(getEffectiveSettingValue('conversation_view') !== false);
    layoutPreviewEnabled.subscribe(applyLayoutPreview);
  } catch (error) {
    console.warn('[bootstrap] Early theme/density apply failed:', error);
  }

  // Show the app before anything async. Until this class lands the whole
  // body is visibility:hidden, so an await before it is a blank screen,
  // on every launch and every iOS renderer reload.
  root.classList.add('ready');

  // Check if this web client needs a forced reset before any initialization.
  // The apps bundle the manifest with the build, so the check can never fire
  // there and would only delay startup.
  if (!isTauri) await checkClearManifest();

  // Request durable IndexedDB storage (best-effort, non-blocking). Without this,
  // some engines — notably Linux WebKitGTK under the tauri:// origin — can evict
  // the cache, and the offline mutation queue with it, under storage pressure,
  // silently losing queued user actions (moves/deletes/sends). Fire-and-forget
  // so it never delays boot; failures are an optimization miss, not fatal.
  try {
    if (navigator.storage?.persist) {
      void navigator.storage
        .persisted()
        .then((already) => (already ? null : navigator.storage.persist()))
        .catch(() => {});
    }
  } catch {
    /* best-effort */
  }

  try {
    // In development, aggressively cleanup any stale workers/service workers
    // This prevents old code from holding stale database connections
    // which causes version mismatches when code changes during HMR
    if (import.meta.env.DEV) {
      // Terminate web workers (sync, search, db)
      try {
        terminateSyncWorker();
        searchStore.actions.terminateWorker();
        terminateDbWorker();
      } catch {
        // Ignore errors if workers don't exist yet
      }

      // Unregister any service workers (they shouldn't exist in dev mode,
      // but might be stale from when PWA was enabled)
      if ('serviceWorker' in navigator) {
        try {
          const registrations = await navigator.serviceWorker.getRegistrations();
          if (registrations.length > 0) {
            await Promise.all(registrations.map(async (reg) => reg.unregister()));
          }
        } catch {
          // ignore service worker cleanup failures in dev
        }
      }

      // Brief delay to ensure workers are fully terminated before database init
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    markBootstrapReady();

    // Signal to fallback recovery UI that the app has bootstrapped successfully.
    // From here on the index.html fatal overlay stands down for runtime errors
    // (it checks window.__appBootstrapped); the error logger keeps recording
    // them and this notifier surfaces them as a throttled toast instead of a
    // page-covering panel.
    if (typeof globalThis.__markAppBootstrapped === 'function') {
      globalThis.__markAppBootstrapped();
    }
    installRuntimeErrorNotifier(toasts);

    // Initialize i18n first
    await i18n.init();
    initPerfObservers();

    // Eagerly load libsodium on Tauri to avoid first-use latency
    if (globalThis.__TAURI_INTERNALS__) {
      import('./utils/crypto-store.js').then((m) => m.getSodium()).catch(() => {});
    }

    // Initialize database with recovery callbacks
    // This happens early to ensure the database is ready before any stores try to use it

    // Set up worker termination callback for database recovery
    // This ensures all workers are terminated before database deletion to prevent blocked connections
    setTerminateWorkersCallback(() => {
      terminateSyncWorker();
      searchStore.actions.terminateWorker();
      terminateDbWorker();
    });

    setRecoveryCallbacks({
      onRecoveryStart(error: Loose) {
        console.warn('[DB] Database recovery started due to:', error?.message);
        // Show a non-dismissible toast during recovery
        toasts?.show?.(i18n.t('ui.messages.main.updatingLocalDatabase'), 'info', 0);
      },
      onRecoveryComplete() {
        // Dismiss the recovery toast and show success
        toasts?.dismiss?.();
        toasts?.show?.(i18n.t('ui.messages.main.localDatabaseUpdated'), 'success');
      },
      onRecoveryFailed(error: Loose) {
        console.error('[DB] Database recovery failed:', error?.message);
        toasts?.dismiss?.();
        toasts?.show?.(i18n.t('ui.messages.main.localDatabaseStuck'), 'error', 0, {
          label: i18n.t('ui.messages.main.resetAndReload'),
          callback: async () => {
            try {
              const regs = await navigator.serviceWorker?.getRegistrations?.();
              if (Array.isArray(regs)) {
                await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
              }
            } catch {
              /* best-effort — proceed to reload regardless */
            }
            window.location.reload();
          },
        });
      },
    });

    // Initialize database with automatic recovery.
    //
    // The local database is a CACHE, not a boot dependency. Don't let a slow or
    // hung db init block the rest of bootstrap — in particular `_bootstrapComplete`
    // (which gates lazily mounting Calendar/Contacts) and markAppReady(). Two
    // real cases stall it: the db worker can take many seconds to time out under
    // CI/cold load before falling back to the main thread (seen on macOS too, not
    // just Linux — see WORKER_INIT_TIMEOUT_MS in db-worker-client), and WebKitGTK
    // can stall IndexedDB indefinitely. Either way the UI
    // must still boot. Race the init against a short ceiling; if the real init
    // resolves later the cache simply attaches then, and the read/write paths
    // already tolerate a not-yet-ready cache (they fall through to the network /
    // demo interceptor).
    // Restore the in-memory DEK from the session stash BEFORE the crypto
    // bridge pushes config to the engine. On an SPA reload the session can be
    // "unlocked" (wasUnlockedThisSession) while the DEK is gone. If the bridge
    // ran first it would compute isUnlocked() === false and push a fail-closed
    // {required: true, no key} config, which makes the engine reject sensitive
    // writes (DbLockedError) and return stripped records (blank rows) until a
    // later restore. Doing it here means the first config push already carries
    // the key. Best-effort: if it can't restore, the lock screen shows later.
    if (isLockEnabled() && isVaultConfigured() && wasUnlockedThisSession() && !isUnlocked()) {
      try {
        await restoreSessionDek();
      } catch (err) {
        console.warn('[bootstrap] session DEK restore failed:', err);
      }
    }

    // Register the at-rest encryption config provider BEFORE the database
    // initializes: the db client re-applies it after every (re)init, so the
    // engine knows to fail closed while the vault is locked and receives the
    // key as soon as the vault unlocks.
    initDbCryptoBridge().catch((err) => {
      console.error('[bootstrap] db crypto bridge init failed:', err);
    });

    const dbResult = (await Promise.race([
      initializeDatabase(),
      new Promise((resolve) => setTimeout(() => resolve({ success: false, timedOut: true }), 4000)),
    ])) as { success: boolean; error?: unknown; recovered?: boolean; timedOut?: boolean };
    if (dbResult.timedOut) {
      console.warn('[DB] Database init slow; continuing boot — cache will attach when ready');
    } else if (!dbResult.success) {
      console.error('[DB] Database initialization failed:', dbResult.error);
      // Show a persistent error toast
      toasts?.show?.(i18n.t('ui.messages.main.localStorageUnavailable'), 'warning', 10_000);
    } else if (dbResult.recovered) {
      // Database was recovered - user's cached data was cleared
      toasts?.show?.(i18n.t('ui.messages.main.localCacheCleared'), 'info', 8000);
    }

    if (dbResult.success) {
      reconcileOrphanedAccountData().catch((error) => {
        console.warn('[DB] Account reconciliation failed:', error);
      });

      // Backwards-compatible fix: if the user is stuck with both a demo
      // account and a real account in the Accounts list, silently remove
      // the demo account and deactivate demo mode so the real account
      // takes over cleanly.
      try {
        const { isDemoMode, cleanupDemoAccount } = await import('./utils/demo-mode.js');
        const { DEMO_EMAIL } = await import('./utils/demo-data.js');
        const allAccounts = Accounts.getAll();
        const hasDemoAccount = allAccounts.some((a) => a.email === DEMO_EMAIL);
        const hasRealAccount = allAccounts.some((a) => a.email !== DEMO_EMAIL);
        if ((hasDemoAccount && hasRealAccount) || (hasDemoAccount && !isDemoMode())) {
          console.info('[bootstrap] Cleaning up stale demo account');
          await cleanupDemoAccount({ preserveCredentials: true });
          // If a real account exists, make sure it is the active one
          const remaining = Accounts.getAll();
          if (remaining.length > 0 && Accounts.getActive() === DEMO_EMAIL) {
            Accounts.setActive(remaining[0].email);
          }
        }
      } catch (error) {
        console.warn('[bootstrap] Demo cleanup failed:', error);
      }
    }

    let route = currentRoute();
    const parameters = new URLSearchParams(globalThis.location.search);
    const isAddingAccount = parameters.get('add_account') === 'true';

    // Check auth before showing anything. A locked vault is not an answer here,
    // so the decision is deferred until after the lock screen below.
    if (PROTECTED_ROUTES.has(route) && !isSignedIn()) {
      // Use navigate instead of full page reload to prevent flicker
      routeStore.set('login');
      history.replaceState({ route: 'login' }, '', '/');
      route = 'login';
    } else if (route === 'mailbox' && globalThis.location.pathname === '/' && !isAddingAccount) {
      // Update URL to /mailbox when user is authenticated and on root path
      // But skip this if we're adding an account
      // Preserve any hash that may have been set by the Mailbox component's
      // initial folder setup (e.g., #INBOX) during the async bootstrap gap.
      const currentHash = globalThis.location.hash || '';
      // Merge with existing state to preserve folder info set by Mailbox component
      const existingState = history.state || {};
      history.replaceState({ ...existingState, route: 'mailbox' }, '', '/mailbox' + currentHash);
    }

    // Handle ?email= query parameter for account switching.
    //
    // Deferred while the vault is locked: the account list decrypts to nothing
    // then, so every account looks unknown and this would send the user to the
    // add-account form for an account they are already signed into.
    const applyEmailParameter = () => {
      const emailParameter = parameters.get('email');
      if (!emailParameter || route === 'login') return;

      const allAccounts = Accounts.getAll();
      const activeEmail = Accounts.getActive();
      const normalizedEmail = emailParameter.trim().toLowerCase();
      const matchedAccount = allAccounts.find((a) => a.email.toLowerCase() === normalizedEmail);

      if (matchedAccount) {
        // Already logged in with this account — switch to it if not already active
        if (activeEmail?.toLowerCase() !== normalizedEmail) {
          mailboxActions.switchAccount(normalizedEmail);
        }

        // Clean up URL — remove query params, go to /mailbox
        history.replaceState({ route: 'mailbox' }, '', '/mailbox');
        route = 'mailbox';
        routeStore.set('mailbox');
      } else {
        // Not logged in with this account — go to add-account login with email prefilled
        history.replaceState(
          { route: 'login' },
          '',
          `/?add_account=true&email=${encodeURIComponent(emailParameter)}`,
        );
        route = 'login';
        routeStore.set('login');
        globalThis.dispatchEvent(
          new CustomEvent('login-prefill-email', { detail: emailParameter }),
        );
      }
    };

    const vaultWasLocked = isVaultLocked();
    if (!vaultWasLocked) applyEmailParameter();

    const mailboxMode =
      route === 'mailbox' ||
      route === 'settings' ||
      route === 'profile' ||
      route === 'calendar' ||
      route === 'contacts' ||
      route === 'tasks';
    document.body.classList.toggle('mailbox-mode', mailboxMode);
    updateRouteVisibility(route);

    // ── App Lock: show lock screen if enabled and vault is locked ──
    // Skip if the user already unlocked in this tab session (survives page
    // reloads within the same tab but not new tabs or tab close).  The DEK
    // is lost on reload but the session flag lets us silently re-prompt via
    // the inactivity timer path rather than blocking the UI on every navigation.
    if (isLockEnabled() && isVaultConfigured() && !isUnlocked() && !wasUnlockedThisSession()) {
      pauseInactivityTimer(); // Prevent timer from firing while lock screen is showing
      await showLockScreen();
      // OpenVault() already calls restoreSessionCredentials() after
      // successful unlock, so credentials are ready now.
      // Re-check auth: on cold start the route was set to 'login' because
      // encrypted credentials couldn't be read before unlock. Now that the
      // vault is open, credentials are in sessionStorage — redirect to mailbox.
      if (route === 'login' && hasReadableCredentials()) {
        route = 'mailbox';
        routeStore.set('mailbox');
        history.replaceState({ route: 'mailbox' }, '', '/mailbox');
      }
    } else if (isLockEnabled() && isVaultConfigured() && wasUnlockedThisSession()) {
      // Session was previously unlocked but the in-memory DEK is gone (page
      // reload). Restore it from the session stash so the encrypted cache
      // stays readable, falling back to the lock screen if the stash is
      // missing (without the DEK the at-rest-encrypted cache is unreadable).
      const restored = await restoreSessionDek();
      if (!restored) {
        pauseInactivityTimer();
        await showLockScreen();
      }
      // restoreSessionDek/openVault handle restoreSessionCredentials(); keep
      // this as a belt-and-braces fallback for pre-encryption sessions.
      restoreSessionCredentials();
      // Same cold-start redirect as above — credentials are now decrypted.
      if (route === 'login' && hasReadableCredentials()) {
        route = 'mailbox';
        routeStore.set('mailbox');
        history.replaceState({ route: 'mailbox' }, '', '/mailbox');
      }
    }
    // Whatever the branches above decided, the static cold-start cover is
    // done: either the real lock screen took over or no lock was due.
    settleBootLockCover();

    if (!isLockEnabled()) {
      // No app lock — credentials are stored as plaintext in localStorage.
      // Ensure sessionStorage has a copy of each tab-scoped key.  The browser
      // can clear sessionStorage under memory pressure or after a crash,
      // leaving Local.get() with no session copy and causing silent 401s.
      // Credentials are skipped when localStorage holds another account's.
      copyPlainCredentialsToSession();
    }

    // The vault was shut when the guards above ran, so "is this session signed
    // in?" and "which account is this?" had no readable answer. Unlocking has
    // put the credentials back, so settle both now. Doing it here rather than
    // guessing earlier is what stops a phone waking from sleep on the sign-in
    // page with perfectly good credentials sitting on disk.
    if (vaultWasLocked) {
      applyEmailParameter();

      if (PROTECTED_ROUTES.has(route) && !hasReadableCredentials()) {
        routeStore.set('login');
        history.replaceState({ route: 'login' }, '', '/');
        route = 'login';
        document.body.classList.remove('mailbox-mode');
        updateRouteVisibility('login');
      }
    }

    // Signal that auth credentials are available and components can
    // safely issue API requests.
    markAppReady();

    // Notification taps (and forwardemail:// links) that arrived during boot
    // or behind the lock screen are held until here: signed in, unlocked, and
    // the account settled. See utils/notification-open.ts.
    configureNotificationOpen({
      // lockAppIfDue() last: when a lock is due it locks now, and the tap
      // opens once the app is unlocked.
      isReady: () =>
        !_lockScreenPromise && !isVaultLocked() && hasReadableCredentials() && !lockAppIfDue(),
      switchAccount: (email: string) => mailboxActions.switchAccount(email),
      navigate: (path: string) => {
        const current = `${window.location.pathname}${window.location.hash}`;
        (viewModel as unknown as { navigate: (next: string) => void }).navigate(path);
        // navigate() only announces a changed hash. Tapping the notification
        // for the message the URL already names must still open it (it may
        // have been closed since without the URL changing).
        if (current === path) {
          window.dispatchEvent(
            new HashChangeEvent('hashchange', {
              oldURL: window.location.href,
              newURL: window.location.href,
            }),
          );
        }
      },
    });

    // macOS self-heal: refresh LaunchServices once per app version so it
    // forgets stale bundles from a broken 0.10.17–0.10.21 install. No-op on
    // non-macOS. See docs/desktop-postmortem-macos-entitlements-2026-05-19.md
    import('./utils/self-heal-macos.js')
      .then(({ runMacOSSelfHeal }) => runMacOSSelfHeal())
      .catch((err) => {
        console.warn('[bootstrap] self-heal init failed:', err);
      });

    // Start inactivity timer if app lock is enabled (re-locks after idle)
    if (isLockEnabled() && isVaultConfigured()) {
      startAppLockTimer();
    }

    viewModel.settingsModal.applyTheme = applyTheme;
    viewModel.settingsModal.applyFont = applyFont;
    viewModel.settingsModal.applyDensity = applyDensity;
    applyDensity();
    themeUnsub?.();
    themeUnsub = effectiveTheme.subscribe((value) => {
      applyTheme((value || 'system') as string);
    });

    // Listen for OS-level light/dark mode changes so the app reacts
    // immediately when the system theme switches (e.g. macOS auto
    // appearance schedule). Attach the listener exactly once per
    // module load — bootstrap may run multiple times (account switch,
    // app-lock unlock) and the previous code re-attached with a fresh
    // arrow on every call, leaking listeners and breaking remove via
    // a mismatched reference.
    if (!systemThemeMediaQuery && globalThis.matchMedia) {
      systemThemeMediaQuery = globalThis.matchMedia('(prefers-color-scheme: dark)');
      systemThemeMediaQuery.addEventListener('change', onSystemThemeChange);
    }

    // Apply saved font preference
    const currentAcct = Local.get('email') || 'default';
    const savedFont = getEffectiveSettingValue('font', { account: currentAcct });
    if (savedFont && savedFont !== 'system') {
      // Import and apply font loader
      import('./utils/font-loader.js')
        .then(({ loadFont }) => {
          loadFont(savedFont as string)
            .then(applyFont)
            .catch((error) => {
              console.warn('[bootstrap] Failed to load saved font:', error);
            });
        })
        .catch((error) => {
          console.warn('[bootstrap] Failed to import font-loader:', error);
        });
    }

    // Svelte compose handles its own editor initialization
    if (route === 'mailbox') {
      viewModel.mailboxView.load();
    }

    if (route === 'settings') {
      viewModel.settingsModal.open();
    }

    if (loadsCalendar(route)) {
      viewModel.calendarView.load();
    }

    if (route === 'contacts') {
      contactsApi.reload?.();
    }

    // (again: it was tried at load, when the app may still have been locked)
    if (route === 'tasks') {
      setTasksPageActive(false);
      setTasksPageActive(true);
    }

    if (isOldTasksLink()) queueMicrotask(openOldTasksLink);

    // Mark bootstrap complete so routeStore.subscribe can mount components
    // on subsequent route changes (e.g. navigating to calendar/contacts).
    _bootstrapComplete = true;
    // The terminal client's tests wait for this before typing (src/cli/app.ts).
    globalThis.dispatchEvent(new CustomEvent('fe:bootstrap-complete'));

    // Mount Calendar and Contacts lazily on first authenticated route.
    //
    // Re-check the CURRENT route, not the bootstrap-time `mailboxMode`: the user
    // may have entered the app (demo entry → mailbox/calendar) WHILE bootstrap
    // was still in its async db-init phase, and those route changes were gated
    // out of routeStore.subscribe by `_bootstrapComplete` being false. Using the
    // stale `mailboxMode` (which is `login` on the initial page load) would skip
    // the mount entirely, leaving e.g. the Calendar view blank after navigating
    // to it during bootstrap.
    const liveRoute = currentRoute();
    const liveMailboxMode =
      liveRoute === 'mailbox' ||
      liveRoute === 'settings' ||
      liveRoute === 'profile' ||
      liveRoute === 'calendar' ||
      liveRoute === 'contacts' ||
      liveRoute === 'tasks';

    if (liveMailboxMode) {
      mountCalendar();
      mountContacts();
      mountTasks();
      // Dispose starfield if it was started (e.g. from the initial
      // routeStore.subscribe fire before _bootstrapComplete was set).
      if (starfieldDisposer) {
        starfieldDisposer();
        starfieldDisposer = null;
      }
    }

    if (!starfieldDisposer && !liveMailboxMode) {
      starfieldDisposer = initStarfield();
    }

    // Initialize verified network status (replaces unreliable navigator.onLine)
    // This runs regardless of route so the offline banner works everywhere.
    initNetworkStatus();

    // Start background services when the user is authenticated and on a
    // mailbox-related route.  Running these on the login page causes console
    // errors because auth headers are missing.  The _backgroundServicesStarted
    // flag ensures they only start once; if bootstrap runs on the login page
    // the routeStore.subscribe handler will start them on the first
    // post-login route change instead.  Use the live route (see mount note
    // above) so services still start when the user entered the app during the
    // async bootstrap phase.
    if (liveMailboxMode && !_backgroundServicesStarted) {
      _backgroundServicesStarted = true;
      startAutoMetadataSync();

      // Start outbox processor for offline email queue with retry
      startOutboxProcessor();
      void startPendingSendController();
      syncPendingDrafts();
      initMutationQueue();

      globalThis.addEventListener('online', () => {
        processOutbox(); // New outbox service
        syncPendingDrafts();
        processMutationQueue();
        globalThis.__feFlushPendingSends?.();
      });
    }

    // ── Auth failure handling ─────────────────────────────────────────
    // fe:auth-failed  — WebSocket auth failure (close code 4401/4403)
    // fe:auth-expired — consecutive HTTP 401s detected by Remote.request()
    //
    // Both events trigger the same recovery: clear stale credentials,
    // stop background services, and redirect to login so the user can
    // re-authenticate.  A guard prevents double-firing within 5 seconds.
    let _authRecoveryInProgress = false;

    const handleAuthRecovery = (reason: string) => {
      if (_authRecoveryInProgress) {
        return;
      }

      _authRecoveryInProgress = true;

      console.warn(`[auth] Forced re-auth triggered (${reason})`);
      toasts?.show?.(i18n.t('ui.messages.main.sessionExpired'), 'error', 4000);

      // Both copies have to go. Local.get() re-copies from localStorage into
      // sessionStorage on the next read (see storage.js), so clearing only the
      // session copy would leave the auth guard seeing valid credentials and
      // no redirect would happen. Because this is destructive, the callers
      // below must be sure the failure is real before getting here.
      Local.remove('alias_auth');
      Local.remove('api_key');
      Local.remove('authToken');
      try {
        sessionStorage.removeItem('webmail_alias_auth');
        sessionStorage.removeItem('webmail_api_key');
        sessionStorage.removeItem('webmail_authToken');
      } catch {
        // ignore
      }

      // Short delay so the toast is visible before navigation
      setTimeout(() => {
        // SPA navigation to login — avoids full page reload
        history.replaceState({ route: 'login' }, '', '/');
        routeStore.set('login');
        updateRouteVisibility('login');
        document.body.classList.remove('mailbox-mode');
        // Dispatch event for Login component to clear fields
        globalThis.dispatchEvent(new CustomEvent('login-clear-fields'));
        _authRecoveryInProgress = false;
      }, 1500);
    };

    const onAuthFailure = (source: AuthFailureSource) => {
      const verdict = authRecoveryPolicy.evaluate(source);
      if (verdict === 'recover') {
        handleAuthRecovery(source);
        return;
      }
      console.warn(`[auth] Auth failure from ${source} not acted on: ${verdict}`);
    };

    globalThis.addEventListener('fe:auth-failed', () => onAuthFailure('websocket'));
    globalThis.addEventListener('fe:auth-expired', () => onAuthFailure('http-401'));

    // Register account-switch handler for notification click routing.
    // When a notification for a non-active account is clicked, the
    // notification-bridge dispatches this event to switch accounts first.
    globalThis.addEventListener('app:switch-account', (event: Event) => {
      const email = (event as CustomEvent)?.detail?.email;
      if (email && typeof email === 'string') {
        mailboxActions.switchAccount(email);
      }
    });

    // Register deep-link and single-instance event handlers BEFORE
    // initTauriBridge() so they are ready when pending cold-start URLs
    // are drained.  The tauri-bridge dispatches 'app:deep-link' and
    // 'app:single-instance' CustomEvents on window.
    globalThis.addEventListener('app:deep-link', (event: Event) => {
      const url = (event as CustomEvent)?.detail?.url;
      if (!url || typeof url !== 'string') {
        return;
      }

      const trimmed = url.trim();

      // Handle mailto: deep links → open Compose with prefilled fields
      if (trimmed.toLowerCase().startsWith('mailto:')) {
        const parsed = parseMailto(trimmed);
        if (viewModel?.mailboxView?.composeModal?.open) {
          viewModel.mailboxView.composeModal.open(mailtoToPrefill(parsed));
        }

        return;
      }

      // Handle forwardemail:// deep links → navigate to the path
      if (trimmed.toLowerCase().startsWith('forwardemail://')) {
        // Links into a mailbox, the calendar or contacts (notification taps,
        // among others) go through the notification router: on a cold start
        // this link is drained during boot, before App Lock is unlocked and
        // the account is loaded, and navigating then was undone by both.
        const target = deepLinkToTarget(trimmed);
        if (target) {
          openNotificationTarget(target);
          return;
        }
        const path = trimmed.replace(/^forwardemail:\/\//i, '/');
        if (viewModel?.navigate && /^\/[a-z]/.test(path)) {
          viewModel.navigate(path);
        }
      }
    });

    // Handle single-instance events (second app launch with mailto: arg)
    // When the user clicks a mailto: link while the app is already running,
    // Tauri sends the URL via the single-instance plugin.
    globalThis.addEventListener('app:single-instance', (event: Event) => {
      const args = (event as CustomEvent)?.detail?.args;
      if (!Array.isArray(args)) {
        return;
      }

      for (const arg of args) {
        if (typeof arg === 'string' && arg.toLowerCase().startsWith('mailto:')) {
          const parsed = parseMailto(arg);
          if (viewModel?.mailboxView?.composeModal?.open) {
            viewModel.mailboxView.composeModal.open(mailtoToPrefill(parsed));
          }

          break;
        }
      }
    });

    // Tauri-specific native integrations (desktop + mobile)
    if (isTauri) {
      import('./utils/tauri-bridge.js').then(({ initTauriBridge, onShareReceived }) => {
        initTauriBridge();
        // Handle Android share intents → open Compose with shared content
        onShareReceived((data: Loose) => {
          if (!viewModel?.mailboxView?.composeModal?.open) return false;
          viewModel.mailboxView.composeModal.open(shareToPrefill(data));
          return true;
        });
      });
      import('./utils/updater-bridge.js').then(({ initAutoUpdater, handleWsNewRelease }) => {
        // Previously called with no callbacks, so the background updater
        // installed silently AND swallowed every failure (a bad install
        // location, a download error) with zero user feedback — the app would
        // just never update and nobody knew why. Announce the install (still
        // automatic) and, crucially, surface errors via a toast.
        initAutoUpdater({
          onUpdateAvailable: (info: { version?: string }) => {
            toasts.show(
              i18n.t('ui.messages.main.installingUpdate', { version: info?.version ?? '' }),
              'info',
            );
            return true;
          },
          onError: (err: { message?: string }) => {
            toasts.show(err?.message || i18n.t('ui.messages.main.updateFailedToInstall'), 'error');
          },
        } as Parameters<typeof initAutoUpdater>[0]);
        // Route fe:new-release events from the releaseWatcher to the Tauri updater
        _handleNewReleaseTauri = (event: Event) => {
          handleWsNewRelease((event as CustomEvent)?.detail);
        };

        globalThis.addEventListener('fe:new-release', _handleNewReleaseTauri);
      });
      import('./utils/notification-bridge.js').then(
        ({ initNotificationChannels, initTauriNotificationClickHandler }) => {
          initNotificationChannels();
          initTauriNotificationClickHandler();
        },
      );
      // Initialize background service for app lifecycle management (tray keep-alive,
      // foreground/background detection, push token management)
      import('./utils/background-service.js').then(
        ({ initBackgroundService, onResume, onBackground }) => {
          initBackgroundService();
          // A phone app back in front: its IMAP connections may have been
          // closed behind it (the engine reconnects after a while away), and
          // the webview heard nothing while it was paused, so the open folder
          // is read again rather than showing the list from before.
          let awaySince = 0;
          let lastResumeRead = 0;
          onBackground(() => {
            awaySince = Date.now();
          });
          if (isTauriMobile) {
            onResume(() => {
              const away = awaySince ? Date.now() - awaySince : 0;
              awaySince = 0;
              if (!authRecoveryPolicy.canAuthenticate()) return;
              void import('./backends/engine-wake')
                .then(async ({ engineResumed }) => {
                  await engineResumed(away);
                  if (currentRoute() !== 'mailbox' || Date.now() - lastResumeRead < 5000) return;
                  lastResumeRead = Date.now();
                  await mailboxStore.actions.loadMessages?.({ refresh: true });
                })
                .catch(() => {
                  // Still offline, or the engine could not start again: the
                  // next sync or resume reads the folder.
                });
            });
          }
          // Hidden webviews suspend timers. Coming back submits any undo-send
          // whose window already elapsed; hiding the window does not cancel it.
          onResume(() => {
            globalThis.__feFlushPendingSends?.();
          });
          // On mobile, sync and process queued mutations when the app resumes
          if (isTauriMobile) {
            onResume(() => {
              // Nothing here can authenticate while the vault is locked, and the
              // screen coming back on is exactly when it is. Firing anyway sends
              // a burst of unauthenticated requests from behind the lock screen.
              // The unlock path re-syncs on its own, so skipping is safe.
              if (!authRecoveryPolicy.canAuthenticate()) return;
              processMutationQueue();
              import('./utils/sync-controller.js').then(({ resumeSync }) => resumeSync());
              syncPushForActiveAccount();
              globalThis.dispatchEvent(new CustomEvent('fe:force-reconnect'));
            });
          }
        },
      );
      // Defer the boot-time push sync until well after page load. Invoking a
      // mobile plugin command (unified-push get_state) while wry's native
      // onPageLoaded callback is still running can deadlock the main thread
      // on the runtime plugin mutex and trip a 10s input ANR on Android.
      // Push registration is not latency sensitive, so waiting is free.
      const schedulePushSync = () => setTimeout(syncPushForActiveAccount, 3000);
      // Notification taps are read from the native queue independently of
      // registration (which can take seconds, or never run while signed out),
      // so a tap that launched the app is not lost. Deferred past page load
      // for the same onPageLoaded reason as above, but not by much: this is
      // what the user is waiting on.
      if (isTauriMobile || isTauriMacOS) {
        const scheduleTapHandling = () =>
          setTimeout(() => {
            import('./utils/push-notifications.js')
              .then(({ initPushTapHandling }) => initPushTapHandling())
              .catch((error) => console.warn('[main] Push tap handling failed:', error));
          }, 500);
        if (document.readyState === 'complete') {
          scheduleTapHandling();
        } else {
          window.addEventListener('load', scheduleTapHandling, { once: true });
        }
      }
      if (document.readyState === 'complete') {
        schedulePushSync();
      } else {
        window.addEventListener('load', schedulePushSync, { once: true });
      }
    }

    if (canUseServiceWorker() && import.meta.env.PROD) {
      // Register after page load to avoid competing with critical resources.
      // If the load event already fired (bootstrap is async and may finish
      // after load), register immediately.
      if (document.readyState === 'complete') {
        registerServiceWorker();
      } else {
        window.addEventListener('load', () => {
          registerServiceWorker();
        });
      }
    }

    // Web auto-updater: check GitHub releases + listen for newRelease WebSocket events
    //
    // All update channels (WS, GitHub poll, SW detection, visibility, manual)
    // funnel through a single performAppUpdate() to guarantee:
    //   - Dedup: only one reload can happen at a time
    //   - Draft-safe: saves any in-progress compose before reloading
    //   - Toast + push notification: always shown before reload
    //   - SW cache flush: triggers registration.update() + SKIP_WAITING
    //
    // Not in the terminal client: it updates its own executable or package
    // (src/cli/update.ts). A reload there restarts the same code, so this
    // announced "Updated to vX" while `forwardemail --version` still printed
    // the old version, and it reloaded again for every check.
    const isTerminalClient =
      (globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean }).__FORWARDEMAIL_TERMINAL__ === true;
    if (!isTauri && !isTerminalClient && import.meta.env.PROD) {
      let _updateInProgress = false;

      /**
       * Centralized update handler.  Every detection channel calls this.
       * Saves draft → shows toast → sends push notification → flushes SW → reloads.
       */
      async function performAppUpdate(version?: string) {
        if (_updateInProgress) {
          return;
        }

        _updateInProgress = true;

        const label = version ? `v${version}` : 'latest';
        console.info(`[update] Performing app update to ${label}`);

        // 1. Save draft if the composer has unsaved content
        try {
          if (composeApi?.isVisible?.()) {
            console.info('[update] Saving draft before reload');
            await composeApi.saveDraft?.();
          }
        } catch (error) {
          console.warn('[update] Failed to save draft before reload:', error);
        }

        // 2. Show toast so the user knows what's happening
        try {
          toasts?.show?.(i18n.t('ui.messages.main.updatingTo', { version: label }), 'info', 0);
        } catch {
          // Toast system may not be ready
        }

        // 3. Send push notification so the user sees it even if the tab is in
        // the background. Skipped when the user turned off app update
        // notifications; new mail notifications are unaffected.
        try {
          if (getEffectiveSettingValue('notify_app_updates') !== false) {
            const { notify } = await import('./utils/notification-bridge.js');
            await notify({
              title: i18n.t('ui.messages.main.appUpdatedTitle'),
              body: i18n.t('ui.messages.main.appUpdatedBody', { version: label }),
              tag: 'app-update',
            });
          }
        } catch {
          // Notification permission may not be granted — that's fine
        }

        // 4. Wait for the new service worker to take over. Its precache serves
        // index.html, so reloading under the old worker boots the old bundle
        // (and the old version in Settings) again.
        try {
          const { waitForServiceWorkerUpdate } = await import('./utils/web-updater.js');
          await waitForServiceWorkerUpdate(globalThis.__swRegistration);
        } catch {
          // SW may not be available
        }

        // 5. Reload after a short delay so the toast is visible
        setTimeout(() => {
          globalThis.location.reload();
        }, 1200);
      }

      // Expose globally so registerServiceWorker() and Settings can use it
      globalThis.__performAppUpdate = performAppUpdate;

      import('./utils/web-updater.js').then(
        ({ start: startWebUpdater, handleWsNewRelease, checkNow }) => {
          startWebUpdater({
            onUpdateAvailable(info: Loose) {
              performAppUpdate(info?.newVersion);
            },
          });

          // Expose checkNow globally so Settings can call it
          globalThis.__checkForWebUpdates = checkNow;

          // Route fe:new-release events from the releaseWatcher to the web updater
          _handleNewReleaseWeb = (event: Event) => {
            handleWsNewRelease((event as CustomEvent)?.detail);
          };

          globalThis.addEventListener('fe:new-release', _handleNewReleaseWeb);
        },
      );

      // The browser extension (mail on any provider in webmail) is released
      // with the app. One from a store is updated by the browser, and applied
      // here when the user says so; one loaded from a download is pointed to
      // the newer download. Nothing is asked of a browser without it.
      import('./utils/extension-update').then(
        ({ offerExtensionUpdate, onExtensionUpdateReady, applyExtensionUpdate }) => {
          const open = (url: string) => void globalThis.open(url, '_blank', 'noopener');
          void offerExtensionUpdate({ toasts, open }).catch(() => {});
          onExtensionUpdateReady((version) => {
            toasts.show(i18n.t('ui.messages.main.extensionReady', { version }), 'info', {
              duration: 0,
              action: {
                label: i18n.t('ui.messages.main.updateNow'),
                callback: () =>
                  void applyExtensionUpdate().then(() =>
                    setTimeout(() => globalThis.location.reload(), 1500),
                  ),
              },
            });
          });
        },
      );
    }

    // NOTE: We intentionally do NOT auto-register as the browser's mailto:
    // handler here.  Chromium checks its internal protocol handler BEFORE
    // the OS default, so auto-registering the web app would prevent the
    // desktop app from ever receiving mailto: links from the browser.
    // Instead, the user explicitly opts in via Settings > Default Email App
    // or the one-time MailtoPrompt banner.  See mailto-handler.js.

    // Deep-link and single-instance listeners are registered earlier
    // (before initTauriBridge) so they are ready for cold-start URLs.
  } catch (error: Loose) {
    console.error('[main] bootstrap failed', error);

    // Show the fallback recovery UI so user can clear cache and reload
    const fallback = document.querySelector<HTMLElement>('#fe-fallback-recovery');
    if (fallback) {
      fallback.style.display = 'block';
    }

    // Track the error
    if (globalThis.gtag) {
      globalThis.gtag('event', 'exception', {
        description: `Bootstrap failed: ${error?.message || 'unknown'}`,
        fatal: true,
      });
    }
  }
}

// Handle database error messages from service worker or sync-shim
function setupServiceWorkerDbErrorHandler() {
  // Shared handler for dbError messages from any sync back-end
  const handleDbError = async (data: Loose) => {
    if (data?.type !== 'dbError') {
      return;
    }

    console.error('[Sync -> Main] Database error:', data);

    // If the error is recoverable, attempt recovery
    if (data.recoverable) {
      const error = new Error(data.error);
      error.name = data.errorName;

      toasts?.show?.(i18n.t('ui.messages.main.fixingLocalStorage'), 'info', 0);

      const result = await attemptRecovery(error);
      toasts?.dismiss?.();

      if (result.recovered) {
        toasts?.show?.(i18n.t('ui.messages.main.localStorageFixed'), 'success');
        // Reload the page to reinitialize everything with the fresh database
        setTimeout(() => {
          globalThis.location.reload();
        }, 1500);
      } else {
        toasts?.show?.(i18n.t('ui.messages.main.couldNotFixStorage'), 'error', 10_000);
      }
    } else {
      toasts?.show?.(i18n.t('ui.messages.main.localStorageError'), 'warning');
    }
  };

  // Listen from service worker (web)
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', async (event) => {
      // A web notification was clicked while this window was open
      // (notificationclick in public/sw-sync.js).
      if (event.data?.type === 'notification-click') {
        openNotificationTarget(event.data.target);
        return;
      }
      // The browser replaced the Web Push subscription; register the new one.
      if (event.data?.type === 'push-subscription-changed') {
        import('./utils/push-notifications.js')
          .then(({ handleWebPushSubscriptionChange }) => handleWebPushSubscriptionChange())
          .catch((error) => console.warn('[main] Web Push re-registration failed:', error));
        return;
      }
      handleDbError(event.data);
    });
  }

  // Listen from sync-shim (Tauri desktop / mobile)
  globalThis.addEventListener('sync-shim-message', (event) => {
    handleDbError((event as CustomEvent).detail);
  });
}

function getServiceWorkerUrl() {
  let baseUrl = import.meta.env.BASE_URL || '/';
  if (!baseUrl.endsWith('/')) {
    baseUrl += '/';
  }

  return new URL('sw.js', `${globalThis.location.origin}${baseUrl}`).toString();
}

// Service worker registration
async function registerServiceWorker() {
  // Set up database error handler first
  setupServiceWorkerDbErrorHandler();

  try {
    const swUrl = getServiceWorkerUrl();

    const registration = await navigator.serviceWorker.register(swUrl, {
      updateViaCache: 'none', // Always check for updates
    });

    // Expose registration globally for cache clearing
    globalThis.__swRegistration = registration;

    // Detect when a new SW is installed and trigger the centralized update handler.
    // This covers the case where a deploy pushes new assets and the SW precache
    // manifest changes — workbox detects the diff and installs a new SW.
    registration.addEventListener('updatefound', () => {
      const newWorker = registration.installing;
      if (!newWorker) {
        return;
      }

      newWorker.addEventListener('statechange', () => {
        if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
          // New SW installed while an existing one controls the page.
          // Tell it to activate immediately; controllerchange will handle reload.
          console.info('[SW] New service worker installed, activating');
          newWorker.postMessage({ type: 'SKIP_WAITING' });
        }
      });
    });

    // Auto-reload when a new SW takes control (covers skipWaiting activation).
    // Only reload if there was already a controller — avoids reloading on first
    // SW installation when the page had no controller yet.
    // Funnels through performAppUpdate() for draft-save, toast, and push notification.
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) {
        return;
      }

      // Use the centralized handler if available, otherwise fall back to raw reload
      if (typeof globalThis.__performAppUpdate === 'function') {
        globalThis.__performAppUpdate();
      } else {
        globalThis.location.reload();
      }
    });

    // Periodically check for SW updates so long-lived tabs pick up new releases.
    // Check every 60s for the first 5 minutes (fast catch-up after deploy),
    // then every 15 minutes thereafter.
    let swCheckCount = 0;
    const swUpdateInterval = setInterval(() => {
      registration.update().catch(() => {});
      swCheckCount++;
      if (swCheckCount >= 5) {
        clearInterval(swUpdateInterval);
        setInterval(
          () => {
            registration.update().catch(() => {});
          },
          15 * 60 * 1000,
        );
      }
    }, 60 * 1000);
  } catch (error: Loose) {
    // SW registration failed - app works fine without it
    console.warn('[SW] Service worker registration failed:', error.message);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap);
} else {
  bootstrap();
}

globalThis.addEventListener('popstate', () => {
  const route = detectRoute();
  // Same rule as the bootstrap guard: a locked vault cannot tell us whether the
  // user is signed in, and a back gesture over the lock screen must not be
  // answered with a sign-out.
  const hasAuth = isSignedIn();
  const isProtected = PROTECTED_ROUTES.has(route);

  if (isProtected && !hasAuth) {
    // User pressed back into a protected route after signing out — redirect to login
    history.replaceState({ route: 'login' }, '', '/');
    routeStore.set('login');
    return;
  }

  if (route === 'login' && hasAuth) {
    // User pressed back into login while still authenticated — redirect to mailbox
    history.replaceState({ route: 'mailbox' }, '', '/mailbox');
    routeStore.set('mailbox');
    return;
  }

  // Only update the route store if the route actually changed.
  // For same-route popstate events (e.g., folder hash changes within /mailbox),
  // skip the set to avoid re-triggering load() and other side effects.
  if (route !== currentRoute()) {
    routeStore.set(route);
  }
});

// Handle hash-based deep links (e.g., /mailbox#compose=user@example.com or /mailbox#INBOX/12345)
// Hash links arrive from other apps, bookmarks and hand edits. A malformed
// percent-escape must not throw out of the hashchange handler.
const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

handleHashActions = function () {
  const hash = globalThis.location.hash || '';
  // ── mailto: handler deep-link ──────────────────────────────────────────
  // The mailto-handler.js registers: {origin}/#compose?mailto=%s
  // Browsers replace %s with the percent-encoded mailto: URI, producing
  // hashes like: #compose?mailto=mailto%3Auser%40example.com%3Fsubject%3DHello
  // Handle this format FIRST because it would otherwise fall through the
  // #compose= / #mailto= checks (the fourth character is '?' not '=').
  if (hash.startsWith('#compose?mailto=')) {
    const raw = hash.slice('#compose?mailto='.length);
    // The browser percent-encodes the entire mailto: URI when substituting
    // %s, so a single decodeURIComponent recovers the original RFC 6068 URL.
    const mailtoUrl = safeDecode(raw).trim();
    if (mailtoUrl) {
      const current = currentRoute();
      if (current !== 'mailbox') {
        routeStore.set('mailbox');
      }

      setTimeout(() => {
        const parsed = parseMailto(mailtoUrl);
        viewModel.mailboxView.composeModal.open(mailtoToPrefill(parsed));
      }, 0);
    }

    history.replaceState({ route: currentRoute() }, '', globalThis.location.pathname);
  } else if (hash.startsWith('#compose=') || hash.startsWith('#mailto=')) {
    const rawValue = hash.startsWith('#compose=')
      ? safeDecode(hash.replace('#compose=', ''))
      : safeDecode(hash.replace('#mailto=', ''));
    const value = (rawValue || '').trim();
    if (value) {
      const current = currentRoute();
      if (current !== 'mailbox') {
        routeStore.set('mailbox');
      }

      setTimeout(() => {
        const isMailto =
          value.toLowerCase().startsWith('mailto:') ||
          value.includes('?') ||
          hash.startsWith('#mailto=');
        if (isMailto) {
          const parsed = parseMailto(value);
          viewModel.mailboxView.composeModal.open(mailtoToPrefill(parsed));
        } else {
          // Pass the recipient through open(prefill) — NOT the separate toList()
          // call, which is a no-op on desktop where compose is a separate Tauri
          // window (the window can't be reached after it spawns). prefill.to
          // populates the To field in both the in-app modal and the desktop window.
          viewModel.mailboxView.composeModal.open({ to: [value] });
        }
      }, 0);
    }

    // Clear hash to avoid repeat
    history.replaceState({ route: currentRoute() }, '', globalThis.location.pathname);
  } else if (hash.startsWith('#addevent=')) {
    const addr = safeDecode(hash.replace('#addevent=', ''));
    // Only set route if not already on calendar
    const current = currentRoute();
    if (current !== 'calendar') {
      routeStore.set('calendar');
    }

    // Use setTimeout to ensure the route and calendar are ready
    setTimeout(() => {
      if (viewModel.calendarView.prefillQuickEvent) {
        viewModel.calendarView.prefillQuickEvent(addr);
      }
    }, 0);
    // Clear hash to avoid repeat
    history.replaceState({ route: currentRoute() }, '', globalThis.location.pathname);
  } else if (hash.startsWith('#search=')) {
    const term = safeDecode(hash.replace('#search=', ''));
    // Only set route if not already on mailbox
    const current = currentRoute();
    if (current !== 'mailbox') {
      routeStore.set('mailbox');
    }

    setTimeout(() => {
      if (typeof viewModel.mailboxView.onSearch === 'function') {
        viewModel.mailboxView.onSearch(term);
        // page is a writable store, not a function, so reset it via .set(1).
        // Calling it as page(1) threw "page is not a function" and aborted
        // the whole search-from-URL flow (e.g. Contacts "view emails").
        viewModel.mailboxView.page?.set?.(1);
        viewModel.mailboxView.loadMessages?.();
      }
    }, 0);
    // Clear hash to avoid repeat
    history.replaceState({ route: currentRoute() }, '', globalThis.location.pathname);
  } else if (hash.length > 1 && hash.includes('/')) {
    // Message deep link: #FOLDER/MESSAGE_ID (e.g., #INBOX/12345)
    // This is handled by Mailbox.svelte's onMount, just ensure we're on mailbox route
    const current = currentRoute();
    if (current !== 'mailbox') {
      routeStore.set('mailbox');
    }
    // Don't clear hash for message links - Mailbox.svelte will handle navigation
  }
};

globalThis.addEventListener('hashchange', handleHashActions);
handleHashActions();

function getPrefetchFolders() {
  const account = Local.get('email') || 'default';
  const extra = getEffectiveSettingValue('prefetch_folders', { account });
  const list = Array.isArray(extra) ? extra : [];
  const folders = ['INBOX', ...list];
  return [...new Set(folders.filter(Boolean))];
}

async function runMetadataSync() {
  const folders = getPrefetchFolders();
  for (const folder of folders) {
    try {
      await sendSyncTask({
        type: 'metadata',
        folder,
        account: Local.get('email'),
        pageSize: 200,
      });
    } catch {
      // ignore metadata sync failures
    }
  }
}

function startAutoMetadataSync() {
  if (autoSyncTimer) {
    clearInterval(autoSyncTimer);
  }

  if (get(mailboxActions.initialSyncStarted)) {
    return;
  }

  // Disabled automatic interval sync - only sync on startup and manual refresh
  // autoSyncTimer = setInterval(() => {
  //   if (currentRoute() === 'mailbox') {
  //     runMetadataSync('interval');
  //   }
  // }, AUTO_SYNC_INTERVAL);

  if (currentRoute() === 'mailbox') {
    (runMetadataSync as (reason?: string) => Promise<void>)('startup');
  }
}
