<script lang="ts">
  import { formatStorage } from '../utils/format-storage';
  import { titlebarOverlay } from '../utils/titlebar';
  import { onMount, onDestroy, tick } from 'svelte';
  import { get, readable, type Readable, type Unsubscriber } from 'svelte/store';
  import { Local, clearAccountPgpData } from '../utils/storage';
  import { keyboardShortcuts, shortcutLabel } from '../utils/keyboard-shortcuts';
  import { isMemoryConstrained } from '../utils/memory-profile';
  import { getDatabaseInfo, CURRENT_SCHEMA_VERSION, db } from '../utils/db';
  import { cacheManager } from '../utils/cache-manager';
  import { unregisterServiceWorker } from '../utils/sw-cache.js';
  import AppLockSettings from './AppLockSettings.svelte';
  import DeviceSyncCard from './components/DeviceSyncCard.svelte';
  import ScanPairingCode from './components/ScanPairingCode.svelte';
  import MailtoSettings from './components/MailtoSettings.svelte';
  import BackgroundSettings from './components/BackgroundSettings.svelte';
  import GlobalShortcutSettings from './components/GlobalShortcutSettings.svelte';
  import FiltersSettings from './components/FiltersSettings.svelte';
  import IdentitiesCard from './components/IdentitiesCard.svelte';
  import AiAssistantSettings from './components/AiAssistantSettings.svelte';
  import { transportFor } from '../backends/smtp-account';
  import ConfirmRemoveDialog from './components/ConfirmRemoveDialog.svelte';
  import SignatureEditor from './components/SignatureEditor.svelte';
  import RecipientKeysCard from './components/RecipientKeysCard.svelte';
  import { forceDeleteAllDatabases } from '../utils/db-recovery.js';
  import { closeDatabase, terminateDbWorker } from '../utils/db-worker-client.js';
  import { deactivateDemoMode, isDemoBlockedError } from '../utils/demo-mode.js';
  import {
    describePgpKeys,
    refreshSyncWorkerPgpKeys,
    unlockPgpKey,
  } from '../utils/sync-worker-client.js';
  import { initPerfObservers } from '../utils/perf-logger.ts';
  import {
    mailService,
    addPgpKeyFromAccount,
    clearPgpKeyCache,
    forgetPgpPlaintext,
    invalidatePgpCachedBodies,
  } from '../stores/mailService';
  import { searchStore } from '../stores/searchStore';
  const { health: healthStore, stats: searchStatsStore } = searchStore.state;
  const { checkHealth, rebuildFromCache } = searchStore.actions;
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Textarea } from '$lib/components/ui/textarea';
  import { Label } from '$lib/components/ui/label';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { ChoiceChips } from '$lib/components/ui/choice-chips';
  import * as Card from '$lib/components/ui/card';
  import MailTransferCard from './components/MailTransferCard.svelte';
  import * as Alert from '$lib/components/ui/alert';
  import * as Select from '$lib/components/ui/select';
  import * as Dialog from '$lib/components/ui/dialog';
  import * as Tabs from '$lib/components/ui/tabs';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import { Separator } from '$lib/components/ui/separator';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import Plus from '@lucide/svelte/icons/plus';
  import Info from '@lucide/svelte/icons/info';
  import Maximize from '@lucide/svelte/icons/maximize';
  import PanelBottom from '@lucide/svelte/icons/panel-bottom';
  import PanelRight from '@lucide/svelte/icons/panel-right';
  import User from '@lucide/svelte/icons/user';
  import Pencil from '@lucide/svelte/icons/pencil';
  import QrCodeIcon from '@lucide/svelte/icons/qr-code';
  import X from '@lucide/svelte/icons/x';
  import { readTrustedImageSenders, untrustImageSender } from '../utils/remote-image-trust';
  import { sameAccount } from '../utils/account-scope';
  import { otherAccountsPgpKeys, type AccountPgpKey } from '../utils/pgp-local';
  import { generatePgpKeyPair, MIN_PASSPHRASE_LENGTH } from '../utils/pgp-keygen';
  import { saveRecipientKey } from '../utils/pgp-recipients';
  import {
    setSystemGpgEnabled,
    systemGpgAvailable,
    systemGpgEnabled,
  } from '../utils/pgp-system-gpg';
  import { downloadFile } from '../utils/download';
  import {
    DEFAULT_READER_ADVANCE,
    READER_ADVANCE_OPTIONS,
    normalizeReaderAdvance,
  } from '../utils/reader-advance';
  import {
    DEFAULT_READER_HEADER_ACTIONS,
    READER_HEADER_ACTIONS,
    normalizeReaderHeaderActions,
    type ReaderHeaderAction,
  } from '../utils/reader-header-actions';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import AlertCircle from '@lucide/svelte/icons/alert-circle';
  import CheckCircle from '@lucide/svelte/icons/check-circle';
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import Download from '@lucide/svelte/icons/download';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import { isTauri, isTauriDesktop, isTauriMacOS, isTauriMobile } from '../utils/platform.js';
  import { shouldHidePurchaseLinks } from '../utils/store-policy.js';
  import { openExternalUrl, supportsExternalBrowserOverride } from '../utils/external-links.js';

  const openExternal = async (url: string) => {
    try {
      await openExternalUrl(url, {
        log: (...args: unknown[]) => console.warn('[Settings]', ...args),
      });
    } catch (err) {
      console.warn('[Settings] opener failed:', err);
    }
  };

  // In-app account-deletion entry point. Apple Guideline 5.1.1(v) and Google
  // Play's data-deletion policy both require a discoverable in-app path to
  // delete your account; a hand-off to the web flow is permitted as long as
  // the in-app entry exists and links as directly as possible to deletion.
  // /my-account/security is where account deletion lives on forwardemail.net.
  const ACCOUNT_DELETE_URL = 'https://forwardemail.net/my-account/security';
  import {
    getLatestDesktopRelease,
    detectPlatform as detectDesktopPlatform,
    desktopChoices,
    groupAssetsByPlatform,
    formatAssetSize,
  } from '../utils/desktop-download.js';
  import {
    accounts,
    currentAccount,
    loadAccounts,
    createLabel as createMailboxLabel,
    updateLabel as updateMailboxLabel,
    deleteLabel as deleteMailboxLabel,
    loadLabels as loadMailboxLabels,
    availableLabels,
    adoptDiscoveredLabel,
    removeDiscoveredLabel,
    switchAccount,
    signOut as mailboxSignOut,
    syncProgress,
    layoutMode,
    setLayoutMode,
  } from '../stores/mailboxActions';
  import {
    settingsLabels,
    attachmentReminder,
    profileName,
    loadProfileName,
    setProfileName,
    fetchSettings,
    effectiveTheme,
    getEffectiveSettingValue,
    getMessageFormat,
    setSettingValue,
    LocalSettings,
    isSettingOverrideEnabled,
    setSettingOverrideEnabled,
    isTerminalClient,
    localSettingsVersion,
    getSettingDefinition,
    SETTING_SCOPES,
    settingsActions,
    settingsError,
    preferencesSaved,
  } from '../stores/settingsStore';
  import { TEXT_SIZES, normalizeTextSize } from '../stores/settingsRegistry';
  import { ZOOM_STEPS, readerZoom, setReaderZoom, zoomLabel } from '../utils/reader-zoom';
  import { i18n, t } from '../utils/i18n';
  import LanguagePicker from './components/LanguagePicker.svelte';
  import type { MessageFormat, NotificationPreview } from '../stores/settingsRegistry';
  import {
    DEFAULT_LIST_COUNTS,
    LIST_COUNTS,
    normalizeListCounts,
    type ListCount,
  } from '../stores/settingsRegistry';
  import { shareNotificationPreview } from '../utils/notification-manager.js';
  import { isLockEnabled } from '../utils/crypto-store.js';
  import { mailboxStore } from '../stores/mailboxStore';
  import { detectJunkFolder } from '../utils/junk-folder';
  const { folders: foldersStore } = mailboxStore.state;
  const { loadFolders } = mailboxStore.actions;
  import { validateLabelName } from '../utils/label-validation.ts';
  import { DEFAULT_SPAM_REPORT_ADDRESS, isValidReportAddress } from '../utils/spam-report.js';
  import { config } from '../config.js';
  import { getFonts, loadFont, getFontFamily } from '../utils/font-loader.js';
  import {
    LABEL_PALETTE,
    canonicalizeLabelKeyword,
    pickLabelColor as pickLabelColorFromPalette,
  } from '../utils/labels.js';
  import FeedbackModal from './FeedbackModal.svelte';
  import LabelModal from './components/LabelModal.svelte';
  import { startTour } from '../stores/firstRun';
  import TemplatesSettings from './components/TemplatesSettings.svelte';
  import GetStartedCard from './components/GetStartedCard.svelte';
  import CatchallPasswordsCard from './components/CatchallPasswordsCard.svelte';
  import UnifiedInboxSettings from './components/UnifiedInboxSettings.svelte';
  import OutgoingServerCard from './components/OutgoingServerCard.svelte';
  import ServersCard from './components/ServersCard.svelte';
  import { capabilitiesFor, capabilitiesVersion } from '../backends/capabilities';
  import { imapSettingsFor, listImapAccounts } from '../backends/imap-account';
  import PushNotificationSettings from './components/PushNotificationSettings.svelte';
  import { hasWebPushKey } from '../utils/web-push.js';
  import NewMailNotificationSettings from './components/NewMailNotificationSettings.svelte';
  import BackgroundMailSettings from './components/BackgroundMailSettings.svelte';

  // App Store and Google Play builds hide billing and sign-up links (store-policy.js).
  const hidePurchaseLinks = shouldHidePurchaseLinks();

  interface ToastApi {
    show?: (message: string, type?: string, options?: unknown) => void;
  }

  interface Props {
    navigate?: (path: string) => void;
    /** True while the settings page is on screen (it stays mounted when hidden). */
    active?: Readable<boolean>;
    storageUsed?: Readable<number> | number;
    storageTotal?: Readable<number> | number;
    localUsage?: Readable<number> | number;
    localQuota?: Readable<number> | number;
    syncPending?: Readable<number> | number;
    indexCount?: Readable<number> | number;
    indexSize?: Readable<number> | number;
    bodyIndexingEnabled?: Readable<boolean> | boolean;
    rebuildIndex?: () => Promise<void>;
    toggleBodyIndexing?: (enabled: boolean) => void;
    toasts?: ToastApi | null;
    applyTheme?: (theme: string) => void;
    applyFont?: (family: string) => void;
    applyDensity?: (density: string) => void;
  }

  let {
    navigate = () => {},
    active = readable(true),
    storageUsed,
    storageTotal,
    localUsage,
    localQuota,
    syncPending,
    indexCount,
    indexSize,
    bodyIndexingEnabled,
    rebuildIndex = async () => {},
    toggleBodyIndexing = () => {},
    toasts = null,
    applyTheme = () => {},
    applyFont = () => {},
    applyDensity = () => {},
  }: Props = $props();

  const asStore = <T,>(value: Readable<T> | T | undefined): Readable<T> =>
    value && typeof (value as Readable<T>).subscribe === 'function'
      ? (value as Readable<T>)
      : readable((value ?? 0) as T);

  const storageUsedStore = asStore(storageUsed);
  const storageTotalStore = asStore(storageTotal);
  const localUsageStore = asStore(localUsage);
  const localQuotaStore = asStore(localQuota);
  const syncPendingStore = asStore(syncPending);
  const syncProgressStore = asStore(syncProgress);
  const indexCountStore = asStore(indexCount);
  const indexSizeStore = asStore(indexSize);
  const bodyIndexingStore = asStore(bodyIndexingEnabled);
  const layoutModeStore = asStore(layoutMode);

  let apiKey = $state('');
  let theme = $state('system');
  let layoutModeChoice = $state('full');
  let listDensity = $state('compact');
  let section = $state('general');
  // Once opened, Templates stays mounted: one being written is not lost by
  // looking at another section.
  let templatesOpened = $state(false);
  $effect(() => {
    if (section === 'templates') templatesOpened = true;
  });
  let composePlainDefault = $state(false);
  let attachmentReminderEnabled = $state(false);
  let layoutPreviewEnabled = $state(false);
  let tooltipShortcutsEnabled = $state(true);
  let listLabelsEnabled = $state(true);
  let textSize = $state('1');
  let settingsSyncOn = $state(true);
  let defaultReplyAll = $state(false);
  let sendAndArchiveDefault = $state(false);
  let signatureEnabled = $state(false);
  let signatureText = $state('');
  let signatureHtmlValue = $state('');
  // Whose signature is shown: the editor reads it once, so it is made anew for another.
  let signatureAccount = $state('');
  let signatureSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let undoSendDelay = $state('0');
  let markReadDelay = $state('0');
  let readerAdvance = $state<string>(DEFAULT_READER_ADVANCE);
  let readerHeaderActions = $state<ReaderHeaderAction[]>([...DEFAULT_READER_HEADER_ACTIONS]);
  let listCounts = $state<ListCount[]>([...DEFAULT_LIST_COUNTS]);
  let messageViewCustomizeOpen = $state(false);
  let archiveFolder = $state('');
  let sentFolder = $state('');
  let draftsFolder = $state('');
  let trashFolder = $state('');
  let junkFolder = $state('');
  // The folder Auto-detect resolves to, so the picker and copy can name it.
  let detectedJunkFolder = $state<string | null>(null);
  const junkFolderLabel = $derived(junkFolder || detectedJunkFolder || $t('folders.spam'));
  let availableFolders = $state<string[]>([]);
  let deletableFolders = $state<Array<{ path: string; label: string; count: number | null }>>([]);
  let folderDeleting = $state('');
  let aliasEmail = $state('');
  let activeEmail = $state('');
  let bodyIndexingLocal = $state(true);
  let rebuildingIndex = $state(false);
  let rebuildConfirmVisible = $state(false);
  let pgpKeys = $state<{ name: string; value: string }[]>([]);
  // Desktop app: decrypt with a YubiKey / smartcard through the system gpg.
  let gpgAvailable = $state(false);
  let useSystemGpg = $state(false);
  let pairingScannerOpen = $state(false);
  let keyFormVisible = $state(false);
  // The account the open key form (add, edit or create) is for
  let keyFormAccount = '';
  let genFormVisible = $state(false);
  let genName = $state('');
  let genPassphrase = $state('');
  let genPassphraseConfirm = $state('');
  let generatingKey = $state(false);
  let generatedKey = $state<{
    email: string;
    publicKey: string;
    revocationCertificate: string;
    fingerprint: string;
  } | null>(null);
  let editingKeyName = $state('');
  let editingKeyValue = $state('');
  let editingKeyPassphrase = $state('');
  let blockRemoteImages = $state(true);
  let trustedImageSenders = $state<string[]>([]);
  let spamReportAddress = $state('');
  let spamReportDelete = $state(false);
  let notifyAppUpdates = $state(true);
  let blockTrackingPixels = $state(true);
  let stripLinkTracking = $state(false);
  let confirmOpenLinks = $state(false);
  let messageFormat = $state<MessageFormat>('html');
  const messageFormatOptions: { value: MessageFormat; label: string; description: string }[] =
    $derived([
      {
        value: 'html',
        label: $t('ui.settings.messageFormat.html.label'),
        description: $t('ui.settings.messageFormat.html.description'),
      },
      {
        value: 'text-first',
        label: $t('ui.settings.messageFormat.textFirst.label'),
        description: $t('ui.settings.messageFormat.textFirst.description'),
      },
      {
        value: 'text',
        label: $t('ui.settings.messageFormat.text.label'),
        description: $t('ui.settings.messageFormat.text.description'),
      },
    ]);
  // Notification privacy (Privacy & Security): what a new-mail alert shows.
  let previewUnlocked = $state<NotificationPreview>('sender_subject');
  let previewLocked = $state<NotificationPreview>('none');
  let appLockOn = $state(false);
  // FCM and APNs alerts for a closed app are drawn by the system from the
  // server's push, so this setting cannot change them.
  let serverDrawnPush = $state(false);
  const previewOptions: { value: NotificationPreview; label: string; example: string }[] = $derived(
    [
      {
        value: 'full',
        label: $t('ui.settings.notificationPreview.full.label'),
        example: $t('ui.settings.notificationPreview.full.example'),
      },
      {
        value: 'sender_subject',
        label: $t('ui.settings.notificationPreview.senderSubject.label'),
        example: $t('ui.settings.notificationPreview.senderSubject.example'),
      },
      {
        value: 'sender',
        label: $t('ui.settings.notificationPreview.sender.label'),
        example: $t('ui.settings.notificationPreview.sender.example'),
      },
      {
        value: 'none',
        label: $t('ui.settings.notificationPreview.none.label'),
        example: $t('ui.settings.notificationPreview.none.example'),
      },
    ],
  );
  const previewRows = $derived([
    {
      id: 'notification_preview_unlocked',
      label: $t('ui.settings.notificationPreview.whileUnlocked'),
      value: previewUnlocked,
      hint: appLockOn
        ? $t('ui.settings.notificationPreview.whileUnlockedHintLock')
        : $t('ui.settings.notificationPreview.whileUnlockedHintNoLock'),
    },
    {
      id: 'notification_preview_locked',
      label: $t('ui.settings.notificationPreview.whileLocked'),
      value: previewLocked,
      hint: appLockOn
        ? $t('ui.settings.notificationPreview.whileLockedHintLock')
        : $t('ui.settings.notificationPreview.whileLockedHintNoLock'),
    },
  ]);
  const previewRank = (value: NotificationPreview) =>
    previewOptions.findIndex((option) => option.value === value);
  const refreshAppLockOn = () => {
    appLockOn = isLockEnabled();
  };
  const savePreview = (id: string, value: NotificationPreview, label: string) => {
    try {
      setSettingValue(id, value, { account: getAccountId() });
      shareNotificationPreview();
      const option = previewOptions.find((o) => o.value === value);
      toasts?.show?.(
        i18n.t('ui.settings.notificationPreview.saved', { label, value: option?.label || value }),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.notificationPreview.failed'));
    }
  };
  let hideCompletedTodosValue = $state(false);
  let startWeekOnSundayValue = $state(true);
  let fontChoice = $state('system');
  let fontLoading = $state(false);
  let availableFonts = $state<{ key: string; name: string; family: string }[]>([]);
  let currentFontFamily = $state('system-ui, -apple-system, sans-serif');
  let externalBrowserOverride = $state('');
  const supportsBrowserOverrideSetting = supportsExternalBrowserOverride();
  let editingIndex = $state(-1);
  let error = $state('');
  let success = $state('');
  let alertClearTimer: ReturnType<typeof setTimeout> | undefined;
  let databaseVersion = $state(CURRENT_SCHEMA_VERSION);
  // Version of the running bundle; on Tauri replaced by the native binary's
  // version, which is what the stores and the updater see.
  let appVersion = $state(import.meta.env.VITE_PKG_VERSION || '0.0.0');
  let databaseRecordCount = $state(0);
  let shortcutsList = $state<
    { label: string; action?: string; key?: string; keys?: string[]; originalKey?: string }[]
  >([]);
  let capturingKey = $state<string | null>(null);
  const isMac =
    typeof navigator !== 'undefined' && navigator.platform.toUpperCase().includes('MAC');
  const buildAvailableFolders = (
    list: { path?: string; name?: string; fullName?: string; fullname?: string }[] = [],
  ) => {
    const seen = new Set<string>();
    const mapped: string[] = [];
    (list || []).forEach((folder) => {
      const path = folder?.path || folder?.name || folder?.fullName || folder?.fullname;
      if (!path || seen.has(path)) return;
      seen.add(path);
      mapped.push(path);
    });
    return mapped;
  };

  let cacheStats = $state<Record<string, unknown> | null>(null);
  let storageInfo = $state<Record<string, unknown> | null>(null);
  let loadingCacheStats = $state(false);
  let resettingStorage = $state(false);
  let debugPerfEnabled = $state(false);
  let profileNameValue = $state('');
  let lastProfileAccount = '';
  let editingProfileName = $state(false);
  let hybridOverrides = $state<Record<string, boolean>>({});
  const hybridSettingIds = ['theme', 'layout_mode', 'compose_plain_default'];

  const commitProfileName = () => {
    editingProfileName = false;
    const trimmed = (profileNameValue || '').trim();
    if (trimmed !== profileNameValue) {
      profileNameValue = trimmed;
    }
    setProfileName(trimmed, $currentAccount);
  };

  const handleProfileNameFocus = () => {
    editingProfileName = true;
  };

  const handleProfileNameKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      (event.currentTarget as HTMLElement).blur();
    }
  };

  const getAccountId = () => activeEmail || getAliasEmail() || Local.get('email') || 'default';

  const isHybridSetting = (id: string) => getSettingDefinition(id)?.scope === SETTING_SCOPES.HYBRID;

  const getScopeMeta = (id: string) => {
    const def = getSettingDefinition(id);
    if (!def) return { label: i18n.t('ui.settings.scope.unclassified'), variant: 'device' };
    if (def.scope === SETTING_SCOPES.ACCOUNT) {
      return { label: i18n.t('ui.settings.scope.synced'), variant: 'account' };
    }
    if (def.scope === SETTING_SCOPES.DEVICE) {
      return { label: i18n.t('ui.settings.scope.deviceOnly'), variant: 'device' };
    }
    const isOverridden = Boolean(hybridOverrides?.[id]);
    return isOverridden
      ? { label: i18n.t('ui.settings.scope.deviceOverride'), variant: 'device' }
      : { label: i18n.t('ui.settings.scope.syncedDefault'), variant: 'account' };
  };

  const getScopeTooltip = (id: string) => {
    const def = getSettingDefinition(id);
    if (!def) return i18n.t('ui.settings.scope.unclassifiedTooltip');
    if (def.scope === SETTING_SCOPES.ACCOUNT) {
      return i18n.t('ui.settings.scope.syncedTooltip');
    }
    if (def.scope === SETTING_SCOPES.DEVICE) {
      return i18n.t('ui.settings.scope.deviceOnlyTooltip');
    }
    if (def.scope === SETTING_SCOPES.HYBRID) {
      return hybridOverrides?.[id]
        ? i18n.t('ui.settings.scope.deviceOverrideTooltip')
        : i18n.t('ui.settings.scope.syncedDefaultTooltip');
    }
    return i18n.t('ui.settings.scope.unclassifiedTooltip');
  };

  const refreshHybridOverrides = () => {
    const acct = getAccountId();
    hybridOverrides = hybridSettingIds.reduce(
      (acc, id) => {
        acc[id] = isSettingOverrideEnabled(id, acct);
        return acc;
      },
      {} as Record<string, boolean>,
    );
  };

  const getSettingStateValue = (id: string) => {
    switch (id) {
      case 'theme':
        return theme;
      case 'layout_mode':
        return layoutModeChoice;
      case 'compose_plain_default':
        return composePlainDefault;
      default:
        return undefined;
    }
  };

  const applySettingStateValue = (id: string, value: unknown) => {
    switch (id) {
      case 'theme':
        theme = (value as string) || 'system';
        applyTheme?.(theme);
        break;
      case 'layout_mode':
        layoutModeChoice = (value as string) || 'full';
        break;
      case 'compose_plain_default':
        composePlainDefault = Boolean(value);
        break;
      default:
        break;
    }
  };

  const toggleSettingOverride = (id: string) => {
    const acct = getAccountId();
    const next = !hybridOverrides?.[id];
    const currentValue = getSettingStateValue(id);
    setSettingOverrideEnabled(id, next, { account: acct, value: currentValue });
    hybridOverrides = { ...hybridOverrides, [id]: next };
    if (!next) {
      const effective = getEffectiveSettingValue(id, { account: acct });
      applySettingStateValue(id, effective);
    }
  };
  const settingsLabelsStore = asStore(settingsLabels);
  const availableLabelsStore = asStore(availableLabels);
  let labelsLoading = $state(false);
  let labelsDeleting = $state('');
  let discoveredRemoving = $state('');
  let discoveredAddingAll = $state(false);
  const labelPalette = LABEL_PALETTE;
  let labelPaletteIndex = 0;
  let labelModalVisible = $state(false);
  let labelModalSaving = $state(false);
  let labelModalError = $state('');
  let labelModalMode = $state<'create' | 'edit' | 'adopt'>('create');
  let labelModalKeyword = $state('');
  let labelModalName = $state('');
  let labelModalColor = $state('');

  let storageUsedValue = $state(0);
  let storageTotalValue = $state(0);
  let localUsageValue = $state(0);
  let localQuotaValue = $state(0);
  let syncPendingValue = $state(0);
  let syncProgressValue = $state<Record<string, unknown>>({});
  let indexCountValue = $state(0);
  let indexSizeValue = $state(0);

  interface SearchHealth {
    healthy: boolean;
    messagesCount: number;
    indexCount: number;
    divergence: number;
    needsRebuild: boolean;
  }

  let searchHealth = $state<SearchHealth>({
    healthy: true,
    messagesCount: 0,
    indexCount: 0,
    divergence: 0,
    needsRebuild: false,
  });
  let checkingHealth = $state(false);
  let rebuildingFromCache = $state(false);
  let lastHealthCheck = $state<Date | null>(null);

  // Update check state
  let checkingForUpdates = $state(false);
  let updateCheckResult = $state('');

  // Desktop download state (browser-only, resolved lazily on first
  // view of the "About & Help" section).
  const DESKTOP_RELEASES_URL =
    'https://github.com/forwardemail/mail.forwardemail.net/releases/latest';
  let desktopRelease = $state<any>(null);
  let desktopPlatform = $state<{
    os: 'mac' | 'windows' | 'linux' | 'unknown';
    arch: 'x64' | 'arm64' | 'unknown';
    label: string;
  } | null>(null);
  let desktopAssets = $state<any[]>([]);
  let desktopAssetGroups = $state<{ mac: any[]; windows: any[]; linux: any[] }>({
    mac: [],
    windows: [],
    linux: [],
  });
  let desktopLoading = $state(false);
  let desktopError = $state('');
  let otherPlatformsOpen = $state(false);

  $effect(() => {
    // A failed lookup is tried again the next time this section opens, not
    // straight away: clearing desktopLoading re-runs this effect, which
    // would otherwise refetch in a loop while the request keeps failing.
    if (section !== 'help') {
      desktopError = '';
      return;
    }
    if (isTauriDesktop) return;
    if (desktopRelease || desktopLoading || desktopError) return;

    desktopLoading = true;
    desktopError = '';
    (async () => {
      try {
        const [rel, plat] = await Promise.all([getLatestDesktopRelease(), detectDesktopPlatform()]);
        desktopRelease = rel;
        desktopPlatform = plat;
        desktopAssetGroups = groupAssetsByPlatform(rel.assets);
        desktopAssets = desktopChoices(rel.assets, plat);
      } catch (err) {
        desktopError =
          err instanceof Error ? err.message : i18n.t('ui.settings.updates.fetchReleaseFailed');
        console.warn('[Settings] Desktop release fetch failed:', err);
      } finally {
        desktopLoading = false;
      }
    })();
  });

  async function handleCheckForUpdates() {
    checkingForUpdates = true;
    updateCheckResult = '';
    // Prefer the NATIVE app version on Tauri: it's read from the built binary
    // (Cargo.toml), so it always matches what the store shows. The build-time
    // JS constant (VITE_PKG_VERSION) can lag the native version if the frontend
    // bundle and the native shell were built out of sync, which showed a stale
    // version in the help page on mobile. Fall back to the JS constant on web.
    let installedVersion =
      import.meta.env.VITE_PKG_VERSION || import.meta.env.VITE_APP_VERSION || '';
    if (isTauri) {
      try {
        const { getAppVersion } = await import('../utils/tauri-bridge');
        const native = await getAppVersion();
        if (native) {
          installedVersion = native;
          appVersion = native;
        }
      } catch {
        // keep the build-time fallback
      }
    }

    try {
      // The terminal client checks through its own updater (src/cli/update.ts)
      // and says what to do; it never reloads into a version it does not run.
      // Set on Node's globalThis there, which is not the terminal's window.
      const terminalCheck = (globalThis as unknown as Window).__forwardemailCheckForUpdates;
      if (typeof terminalCheck === 'function') {
        const result = await terminalCheck();
        updateCheckResult = result.message;
      } else if (typeof window.__checkForWebUpdates === 'function') {
        // Use the globally exposed checkNow from web-updater (web)
        const result = await window.__checkForWebUpdates();
        if (result.upToDate) {
          updateCheckResult = i18n.t('ui.settings.updates.latestVersion', {
            version: result.currentVersion || result.latestVersion,
          });
        }
        // If not up to date, web-updater's onUpdateAvailable will auto-reload
      } else {
        // Tauri: use the updater-bridge
        try {
          const { checkForUpdates, downloadAndInstall } =
            await import('../utils/updater-bridge.js');
          const result = await checkForUpdates({ force: true });
          if (result?.available) {
            // checkForUpdates() ONLY checks — the download + install + relaunch
            // has to be triggered explicitly here, otherwise the flow dead-ends
            // at "Update available" and nothing installs. On success the app
            // relaunches, so the lines after the await never run.
            updateCheckResult = i18n.t('ui.settings.updates.available', {
              version: result.version,
            });
            try {
              await downloadAndInstall(result, ({ downloaded, contentLength }) => {
                if (contentLength) {
                  const pct = Math.floor((downloaded / contentLength) * 100);
                  updateCheckResult = i18n.t('ui.settings.updates.downloading', {
                    version: result.version,
                    percent: pct,
                  });
                }
              });
              updateCheckResult = i18n.t('ui.settings.updates.installed', {
                version: result.version,
              });
            } catch (err) {
              // updater-bridge throws friendly messages (e.g. the "move to
              // Applications" guidance for a bad install location).
              updateCheckResult =
                err instanceof Error ? err.message : i18n.t('ui.settings.updates.installFailed');
            }
          } else if (installedVersion) {
            updateCheckResult = i18n.t('ui.settings.updates.latestVersion', {
              version: installedVersion,
            });
          } else {
            updateCheckResult = i18n.t('ui.settings.updates.latest');
          }
        } catch {
          updateCheckResult = i18n.t('ui.settings.updates.checkFailed');
        }
      }
    } catch {
      updateCheckResult = i18n.t('ui.settings.updates.checkFailed');
    } finally {
      checkingForUpdates = false;
    }
  }

  interface SavedSearch {
    name: string;
    query: string;
  }

  let savedSearches = $state<SavedSearch[]>([]);
  let newSavedSearchName = $state('');
  let newSavedSearchQuery = $state('');
  let savingSearch = $state(false);
  let deletingSearch = $state('');
  let showOperators = $state(false);
  let showAdvancedCache = $state(false);
  const operatorHelp = $derived([
    { label: 'from:alice', note: $t('ui.settings.searchOperators.from') },
    { label: 'to:bob', note: $t('ui.settings.searchOperators.to') },
    { label: 'subject:invoice', note: $t('ui.settings.searchOperators.subject') },
    { label: 'has:attachment', note: $t('ui.settings.searchOperators.hasAttachment') },
    { label: 'is:unread', note: $t('ui.settings.searchOperators.isUnread') },
    { label: 'label:work', note: $t('ui.settings.searchOperators.label') },
    { label: 'in:all', note: $t('ui.settings.searchOperators.inAll') },
    { label: 'before:2024-01-01', note: $t('ui.settings.searchOperators.before') },
    { label: 'size:>5MB', note: $t('ui.settings.searchOperators.size') },
    { label: '"exact phrase"', note: $t('ui.settings.searchOperators.phrase') },
    {
      label: '(from:alice AND has:attachment)',
      note: $t('ui.settings.searchOperators.boolean'),
    },
  ]);

  let feedbackModalOpen = $state(false);

  const allSections = [
    { id: 'general', label: 'General' },
    { id: 'server', label: 'Servers' },
    { id: 'appearance', label: 'Appearance' },
    { id: 'privacy', label: 'Privacy & Security' },
    { id: 'folders', label: 'Folders & Labels' },
    { id: 'templates', label: 'Templates' },
    { id: 'filters', label: 'Filters' },
    { id: 'calendar', label: 'Calendar' },
    { id: 'search', label: 'Search' },
    { id: 'ai', label: 'AI Assistant' },
    { id: 'backup', label: 'Import & export' },
    { id: 'advanced', label: 'Advanced' },
    { id: 'shortcuts', label: 'Keyboard Shortcuts' },
    { id: 'help', label: 'About & Help' },
  ];

  // The sections a link can open (#server, #calendar...). Built from the list
  // above so a new section can be linked to: Servers and Calendar were left
  // out of a hand-kept copy, and their links opened General.
  const sectionIds = new Set(allSections.map((sec) => sec.id));

  const formatStorageValue = formatStorage;

  const storagePercentValue = () => {
    if (!storageTotalValue) return 0;
    return Math.min(100, Math.round((storageUsedValue / storageTotalValue) * 100));
  };

  let subscriptions: Unsubscriber[] = [];

  // The notification cards live inside General, so the Get Started card (and a
  // #notifications deep link) lands on General and scrolls down to them.
  let notificationsAnchor = $state<HTMLElement | null>(null);

  // Device pairing lives in General too, under the accounts. About & Help
  // links to it, as does a #device-sync link.
  let deviceSyncAnchor = $state<HTMLElement | null>(null);

  const showDeviceSync = async () => {
    section = 'general';
    history.replaceState(null, '', '#device-sync');
    await tick();
    deviceSyncAnchor?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const showNotificationSettings = async () => {
    section = 'general';
    await tick();
    notificationsAnchor?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const showSignature = async () => {
    section = 'appearance';
    await tick();
    document.querySelector('#signature')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // Settings is mounted once and only hidden between visits, so the section
  // in the link has to be read each time it is shown, not only at mount: an
  // in-app link to /mailbox/settings#privacy used to open whichever section
  // was open last (General, at first).
  const openSectionFromHash = () => {
    const hash = window.location.hash?.slice(1) || '';
    if (hash === 'security' || hash === 'accounts') {
      section = 'privacy';
    } else if (hash === 'notifications') {
      void showNotificationSettings();
    } else if (hash === 'device-sync') {
      void showDeviceSync();
    } else if (hash === 'signature') {
      void showSignature();
    } else if (sectionIds.has(hash) && section !== hash) {
      section = hash;
      if (hash === 'folders') loadLabelsList();
      if (hash === 'advanced') loadCacheStatistics();
    }
  };
  const onSettingsHashChange = () => {
    if (globalThis.location?.pathname?.startsWith('/mailbox/settings')) openSectionFromHash();
  };

  onMount(() => {
    if (isTauri) {
      import('../utils/tauri-bridge')
        .then(({ getAppVersion }) => getAppVersion())
        .then((native) => {
          if (native) appVersion = native;
        })
        .catch(() => {});
    }
    loadFromStorage();
    loadShortcuts();
    loadDatabaseInfo();

    window.addEventListener('hashchange', onSettingsHashChange);
    // App Lock is turned on and off in its own card on this page.
    globalThis.addEventListener('fe:lock-state-changed', refreshAppLockOn);

    subscriptions = [
      // Opened at a section (#privacy from "Add PGP Key", a Get Started step)
      active.subscribe((shown: boolean) => {
        if (shown) openSectionFromHash();
      }),
      currentAccount.subscribe((v: string) => {
        activeEmail = v || '';
        aliasEmail = activeEmail || getAliasEmail();
        loadLabelsList();
        loadFromStorage();
        loadFolders().catch(() => {});
        if (v && v !== lastProfileAccount) {
          lastProfileAccount = v;
          loadProfileName(v);
        }
      }),
      profileName.subscribe((name: string) => {
        if (!editingProfileName) {
          profileNameValue = name || '';
        }
      }),
      foldersStore.subscribe((list: unknown[]) => {
        const folderList = (list || []) as Array<{
          path?: string;
          name?: string;
          fullName?: string;
          fullname?: string;
          count?: number;
          totalCount?: number;
        }>;
        availableFolders = buildAvailableFolders(folderList);
        detectedJunkFolder = detectJunkFolder(folderList);
        // Custom (deletable) folders: everything the store knows about that
        // isn't a protected system/special folder. Gives mobile a way to
        // delete folders, which is otherwise right-click-only (desktop).
        deletableFolders = folderList
          .filter((f) => f?.path && !mailboxStore.actions.isSystemFolder?.(f.path))
          .map((f) => ({
            path: f.path as string,
            label: f.name || f.fullName || f.fullname || f.path || '',
            count: typeof f.totalCount === 'number' ? f.totalCount : (f.count ?? null),
          }));
      }),
      (effectiveTheme as Readable<string>).subscribe((v: string) => {
        theme = v || 'system';
        applyTheme?.(theme);
      }),
      localSettingsVersion.subscribe(() => {
        refreshHybridOverrides();
      }),
      searchStore.state.savedSearches.subscribe((list: unknown[]) => {
        savedSearches = (list || []) as SavedSearch[];
      }),
      storageUsedStore.subscribe((v: number) => (storageUsedValue = v || 0)),
      storageTotalStore.subscribe((v: number) => (storageTotalValue = v || 0)),
      localUsageStore.subscribe((v: number) => (localUsageValue = v || 0)),
      localQuotaStore.subscribe((v: number) => (localQuotaValue = v || 0)),
      syncPendingStore.subscribe((v: number) => (syncPendingValue = v || 0)),
      syncProgressStore.subscribe((v: Record<string, unknown>) => (syncProgressValue = v || {})),
      indexCountStore.subscribe((v: number) => (indexCountValue = v || 0)),
      indexSizeStore.subscribe((v: number) => (indexSizeValue = v || 0)),
      bodyIndexingStore.subscribe((v: boolean) => (bodyIndexingLocal = !!v)),
      layoutModeStore.subscribe((v: string) => (layoutModeChoice = v || 'full')),
      healthStore.subscribe((v: SearchHealth) => (searchHealth = v || searchHealth)),
      attachmentReminder.subscribe((v: boolean) => (attachmentReminderEnabled = !!v)),
    ];
  });

  onDestroy(() => {
    window.removeEventListener('hashchange', onSettingsHashChange);
    globalThis.removeEventListener('fe:lock-state-changed', refreshAppLockOn);
    flushSignatureSave();
    subscriptions.forEach((fn) => fn?.());
  });

  // Bumped by every load. onMount and the account subscription both start
  // one, and each awaits the settings fetch: without this the older one could
  // finish last and fill the page in for the account as it was before
  // (an empty key list, say, while the stored keys were there).
  let loadGeneration = 0;

  const readStoredPgpKeys = (account: string) => {
    try {
      const storedKeys = Local.get(`pgp_keys_${account}`);
      return storedKeys ? JSON.parse(storedKeys) : [];
    } catch {
      return [];
    }
  };

  const loadFromStorage = async () => {
    const generation = ++loadGeneration;
    error = '';
    success = '';
    // The key list is on this device: show it now rather than after the
    // settings fetch. Until then the card said "No keys added yet", and
    // "Clear saved data" skipped its confirmation as if there were none.
    pgpKeys = readStoredPgpKeys(getAccountId());
    useSystemGpg = systemGpgEnabled(getAccountId());
    void systemGpgAvailable().then((ok) => (gpgAvailable = ok));
    // So is the signature. Shown later, its editor could be typed in while it
    // was still empty, or still held the signature of the account before.
    flushSignatureSave();
    signatureAccount = getAccountId();
    const sig = LocalSettings.getSignature(signatureAccount);
    signatureEnabled = sig.enabled;
    signatureText = sig.text;
    signatureHtmlValue = sig.html;
    await fetchSettings();
    if (generation !== loadGeneration) return;
    // A signature saved from another device arrives with the settings: show
    // it, unless this one was edited meanwhile.
    if (
      signatureAccount === getAccountId() &&
      signatureEnabled === sig.enabled &&
      signatureText === sig.text &&
      signatureHtmlValue === sig.html
    ) {
      const kept = LocalSettings.getSignature(signatureAccount);
      signatureEnabled = kept.enabled;
      signatureText = kept.text;
      signatureHtmlValue = kept.html;
    }
    const currentAcct = getAccountId();
    textSize = String(normalizeTextSize(getEffectiveSettingValue('text_size')));
    settingsSyncOn = getEffectiveSettingValue('settings_sync') === true;
    apiKey = Local.get('api_key') || '';
    theme = (getEffectiveSettingValue('theme', { account: currentAcct }) as string) || 'system';
    layoutModeChoice =
      (getEffectiveSettingValue('layout_mode', { account: currentAcct }) as string) || 'full';
    listDensity =
      (getEffectiveSettingValue('list_density', { account: currentAcct }) as string) || 'compact';
    layoutPreviewEnabled = Boolean(
      getEffectiveSettingValue('layout_preview', { account: currentAcct }),
    );
    listLabelsEnabled = Boolean(getEffectiveSettingValue('list_labels', { account: currentAcct }));
    tooltipShortcutsEnabled = Boolean(
      getEffectiveSettingValue('tooltip_shortcuts', { account: currentAcct }),
    );
    composePlainDefault = Boolean(
      getEffectiveSettingValue('compose_plain_default', { account: currentAcct }),
    );
    defaultReplyAll = Boolean(
      getEffectiveSettingValue('default_reply_all', { account: currentAcct }),
    );
    sendAndArchiveDefault = Boolean(
      getEffectiveSettingValue('send_and_archive_default', { account: currentAcct }),
    );
    undoSendDelay = String(
      getEffectiveSettingValue('undo_send_delay', { account: currentAcct }) || 0,
    );
    markReadDelay = String(
      getEffectiveSettingValue('mark_read_delay', { account: currentAcct }) || 0,
    );
    readerAdvance = normalizeReaderAdvance(
      getEffectiveSettingValue('reader_advance', { account: currentAcct }),
    );
    readerHeaderActions = normalizeReaderHeaderActions(
      getEffectiveSettingValue('reader_header_actions', { account: currentAcct }),
    );
    listCounts = normalizeListCounts(
      getEffectiveSettingValue('list_counts', { account: currentAcct }),
    );
    archiveFolder =
      (getEffectiveSettingValue('archive_folder', { account: currentAcct }) as string) || '';
    sentFolder =
      (getEffectiveSettingValue('sent_folder', { account: currentAcct }) as string) || '';
    draftsFolder =
      (getEffectiveSettingValue('drafts_folder', { account: currentAcct }) as string) || '';
    trashFolder =
      (getEffectiveSettingValue('trash_folder', { account: currentAcct }) as string) || '';
    junkFolder =
      (getEffectiveSettingValue('junk_folder', { account: currentAcct }) as string) || '';
    bodyIndexingLocal = Boolean(
      getEffectiveSettingValue('search_body_indexing', { account: currentAcct }),
    );
    aliasEmail = getAliasEmail();
    debugPerfEnabled = Local.get('debug_perf') === '1';

    pgpKeys = readStoredPgpKeys(currentAcct);
    useSystemGpg = systemGpgEnabled(currentAcct);
    blockRemoteImages = Boolean(
      getEffectiveSettingValue('block_remote_images', { account: currentAcct }),
    );
    trustedImageSenders = readTrustedImageSenders(currentAcct);
    // No default for an account on a custom mail server: nothing of it goes
    // to Forward Email unless the user types that address in.
    spamReportAddress =
      String(
        getEffectiveSettingValue('spam_report_address', { account: currentAcct }) || '',
      ).trim() || (imapSettingsFor(currentAcct) ? '' : DEFAULT_SPAM_REPORT_ADDRESS);
    spamReportDelete =
      getEffectiveSettingValue('spam_report_delete', { account: currentAcct }) === true;
    notifyAppUpdates = getEffectiveSettingValue('notify_app_updates') !== false;
    blockTrackingPixels = Boolean(
      getEffectiveSettingValue('block_tracking_pixels', { account: currentAcct }),
    );
    stripLinkTracking = Boolean(
      getEffectiveSettingValue('strip_link_tracking', { account: currentAcct }),
    );
    confirmOpenLinks = Boolean(
      getEffectiveSettingValue('confirm_open_links', { account: currentAcct }),
    );
    messageFormat = getMessageFormat({ account: currentAcct });
    previewUnlocked = getEffectiveSettingValue('notification_preview_unlocked', {
      account: currentAcct,
    }) as NotificationPreview;
    previewLocked = getEffectiveSettingValue('notification_preview_locked', {
      account: currentAcct,
    }) as NotificationPreview;
    refreshAppLockOn();
    void import('../utils/push-notifications.js')
      .then((push) => {
        const provider = push.getPushProviderForAccount(currentAcct);
        serverDrawnPush =
          provider === 'fcm' || (provider === 'apns' && (isTauriMobile || isTauriMacOS));
      })
      .catch(() => {
        serverDrawnPush = false;
      });
    hideCompletedTodosValue = Boolean(
      getEffectiveSettingValue('hide_completed_todos', { account: currentAcct }),
    );
    startWeekOnSundayValue = Boolean(
      getEffectiveSettingValue('start_week_on_sunday', { account: currentAcct }),
    );

    fontChoice = (getEffectiveSettingValue('font', { account: currentAcct }) as string) || 'system';
    currentFontFamily = getFontFamily(fontChoice);
    availableFonts = getFonts();
    externalBrowserOverride = (
      (getEffectiveSettingValue('external_browser_override', { account: currentAcct }) as string) ||
      ''
    ).trim();

    if (fontChoice !== 'system') {
      fontLoading = true;
      loadFont(fontChoice)
        .then((family: string) => {
          currentFontFamily = family;
          applyFont(family);
        })
        .catch((err: Error) => {
          console.error('Failed to load saved font:', err);
          fontChoice = 'system';
        })
        .finally(() => {
          fontLoading = false;
        });
    } else {
      // The account shown before may have used another font.
      applyFont(currentFontFamily);
    }

    // Close the key forms only when they belong to another account. This runs
    // after the settings fetch, so a form opened while that was in flight (or
    // when the account store was set again to the same account) used to
    // vanish under the user's typing.
    if (keyFormAccount !== currentAcct) {
      keyFormVisible = false;
      genFormVisible = false;
      editingKeyName = '';
      editingKeyValue = '';
      editingIndex = -1;
    }
    section = section || 'general';
    refreshHybridOverrides();

    await loadAccounts();
    // Only initialize search store when credentials are available.
    // Settings.svelte is always mounted; on the login page this would
    // trigger sync-worker connection errors ("Missing auth header").
    // An account on a custom mail server has no API credentials but does have
    // a local search index and saved searches.
    if (
      Local.get('alias_auth') ||
      Local.get('api_key') ||
      Local.get('authToken') ||
      imapSettingsFor(Local.get('email'))
    ) {
      try {
        await searchStore.actions.ensureInitialized();
        await searchStore.actions.refreshSavedSearches();
      } catch (err) {
        console.warn('Failed to init search store', err);
      }
    }
    await loadLabelsList();
  };

  const getAliasEmail = () => {
    const aliasAuth = Local.get('alias_auth') || '';
    if (aliasAuth.includes(':')) return aliasAuth.split(':')[0];
    return Local.get('email') || aliasAuth || '';
  };

  const clearAlerts = () => {
    error = '';
    success = '';
    if (alertClearTimer) {
      clearTimeout(alertClearTimer);
      alertClearTimer = undefined;
    }
  };

  const setSuccess = (message: string) => {
    clearAlerts();
    success = message;
    alertClearTimer = setTimeout(() => {
      success = '';
    }, 4000);
  };

  const saveSavedSearch = async () => {
    clearAlerts();
    if (!newSavedSearchName.trim() || !newSavedSearchQuery.trim()) {
      setError(i18n.t('ui.settings.savedSearches.missingFields'));
      return;
    }
    savingSearch = true;
    try {
      await searchStore.actions.saveSearch(newSavedSearchName.trim(), newSavedSearchQuery.trim());
      await searchStore.actions.refreshSavedSearches();
      newSavedSearchName = '';
      newSavedSearchQuery = '';
      setSuccess(i18n.t('ui.settings.savedSearches.added'));
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.settings.savedSearches.saveFailed'));
    } finally {
      savingSearch = false;
    }
  };

  const deleteSavedSearch = async (name: string) => {
    if (!name) return;
    deletingSearch = name;
    try {
      await searchStore.actions.deleteSavedSearch(name);
      await searchStore.actions.refreshSavedSearches();
      setSuccess(i18n.t('ui.settings.savedSearches.deleted'));
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.settings.savedSearches.deleteFailed'));
    } finally {
      deletingSearch = '';
    }
  };

  const setError = (message: string) => {
    clearAlerts();
    error = message;
    alertClearTimer = setTimeout(() => {
      error = '';
    }, 5000);
  };

  const setMutationError = (err: unknown, fallback: string) => {
    if (isDemoBlockedError(err)) return;
    setError((err as Error)?.message || fallback);
  };

  const showMutationError = (err: unknown, fallback: string) => {
    if (isDemoBlockedError(err)) return;
    toasts?.show?.((err as Error)?.message || fallback, 'error');
  };

  interface LabelItem {
    keyword?: string;
    id?: string;
    name?: string;
    color?: string;
  }

  const getLabelKey = (label: LabelItem | null) => label?.keyword || label?.id || label?.name;
  const pickLabelColor = () => {
    const color = pickLabelColorFromPalette(labelPaletteIndex, labelPalette);
    labelPaletteIndex += 1;
    return color;
  };

  const labelsList = $derived(
    ($settingsLabelsStore || []).filter((label: unknown) => getLabelKey(label as LabelItem)),
  );

  interface DiscoveredLabel {
    id: string;
    name?: string;
    color?: string;
    discovered?: boolean;
  }

  // Keywords seen on messages (set by another client, a filter, or the API)
  // that have no entry in the account label registry. The mailbox filter and
  // label menus already show these; this list lets Settings manage them too.
  const discoveredLabels = $derived.by(() => {
    const registered = new Set(
      labelsList.map((l: LabelItem) => canonicalizeLabelKeyword(getLabelKey(l))),
    );
    return (($availableLabelsStore || []) as DiscoveredLabel[])
      .filter((l) => l?.discovered && l?.id && !registered.has(canonicalizeLabelKeyword(l.id)))
      .sort((a, b) => a.id.localeCompare(b.id));
  });

  const loadLabelsList = async () => {
    labelsLoading = true;
    try {
      // Fetches the registry and reconciles discovered keywords in one pass,
      // so both lists on this page are fresh.
      await loadMailboxLabels();
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.settings.labels.loadFailed'));
    } finally {
      labelsLoading = false;
    }
  };

  const openCreateLabelModal = () => {
    labelModalMode = 'create';
    labelModalKeyword = '';
    labelModalName = '';
    labelModalColor = pickLabelColor();
    labelModalError = '';
    labelModalVisible = true;
  };

  const openEditLabelModal = (label: LabelItem) => {
    const key = getLabelKey(label);
    if (!key) return;
    labelModalMode = 'edit';
    labelModalKeyword = key;
    labelModalName = label?.name || key;
    labelModalColor = label?.color || '';
    labelModalError = '';
    labelModalVisible = true;
  };

  const openAdoptLabelModal = (label: DiscoveredLabel) => {
    if (!label?.id) return;
    labelModalMode = 'adopt';
    labelModalKeyword = label.id;
    // Prefill with the keyword itself, not the display name: a cached name
    // may contain spaces, which the validator rejects.
    labelModalName = label.id;
    labelModalColor = label.color || pickLabelColor();
    labelModalError = '';
    labelModalVisible = true;
  };

  const closeLabelModal = () => {
    labelModalVisible = false;
    labelModalError = '';
  };

  const clearLabelModalError = () => {
    if (labelModalError) labelModalError = '';
  };

  const saveLabelModal = async () => {
    const name = (labelModalName || '').trim();
    const validation = validateLabelName(name);
    if (!validation.ok) {
      labelModalError = validation.error!;
      return;
    }
    labelModalSaving = true;
    labelModalError = '';
    try {
      if (labelModalMode === 'edit') {
        const res = await updateMailboxLabel(labelModalKeyword, {
          name: validation.value,
          color: (labelModalColor || '').trim() || undefined,
        });
        if (!res?.success) {
          if (res?.blocked) return;
          labelModalError = res?.error || i18n.t('ui.settings.labels.updateFailed');
          return;
        }
      } else if (labelModalMode === 'adopt') {
        const res = await adoptDiscoveredLabel(labelModalKeyword, {
          name: validation.value,
          color: (labelModalColor || '').trim() || undefined,
        });
        if (!res?.success) {
          if (res?.blocked) return;
          labelModalError = res?.error || i18n.t('ui.settings.labels.addFailed');
          return;
        }
      } else {
        const res = await createMailboxLabel(
          validation.value,
          (labelModalColor || '').trim() || undefined,
        );
        if (!res?.success) {
          if (res?.blocked) return;
          labelModalError = res?.error || i18n.t('ui.settings.labels.createFailed');
          return;
        }
      }
      closeLabelModal();
    } catch (err) {
      if (!isDemoBlockedError(err)) {
        labelModalError = (err as Error)?.message || i18n.t('ui.settings.labels.saveFailed');
      }
    } finally {
      labelModalSaving = false;
    }
  };

  // The question before a removal, and what runs once it is confirmed. The
  // action is named on the dialog's title and button.
  let confirmingRemoval = $state(false);
  let removal = $state({ action: '', question: '', run: () => {} });
  const confirmRemoval = (action: string, question: string, run: () => void) => {
    removal = { action, question, run };
    confirmingRemoval = true;
  };

  const requestDeleteLabel = (label: LabelItem) =>
    confirmRemoval(
      i18n.t('actions.delete'),
      i18n.t('ui.settings.labels.deleteConfirm', { name: label?.name || getLabelKey(label) }),
      () => void deleteLabel(label),
    );

  const deleteLabel = async (label: LabelItem) => {
    const key = getLabelKey(label);
    if (!key) return;
    labelsDeleting = key;
    try {
      const res = await deleteMailboxLabel(key);
      if (!res?.success) {
        if (res?.blocked) return;
        setError(res?.error || i18n.t('ui.settings.labels.deleteFailed'));
        return;
      }
    } catch (err) {
      setMutationError(err, i18n.t('ui.settings.labels.deleteFailed'));
    } finally {
      labelsDeleting = '';
    }
  };

  // Registers every discovered keyword as-is (name = keyword, current color).
  // Runs one at a time: each add rewrites the whole label_settings map on the
  // server, so parallel calls would clobber each other.
  const adoptAllDiscoveredLabels = async () => {
    const pending = discoveredLabels.slice();
    if (!pending.length) return;
    discoveredAddingAll = true;
    let added = 0;
    try {
      for (const label of pending) {
        const res = await adoptDiscoveredLabel(label.id, {
          name: label.id,
          color: label.color,
          reload: false,
        });
        if (res?.blocked) return;
        if (res?.success) added += 1;
      }
      await loadMailboxLabels();
      if (added) {
        setSuccess(
          added === 1
            ? i18n.t('ui.settings.labels.addedOne')
            : i18n.t('ui.settings.labels.addedMany', { count: added }),
        );
      }
    } catch (err) {
      setMutationError(err, i18n.t('ui.settings.labels.addManyFailed'));
    } finally {
      discoveredAddingAll = false;
    }
  };

  const requestRemoveDiscovered = (label: DiscoveredLabel) =>
    confirmRemoval(
      i18n.t('ui.mail.confirmRemove.remove'),
      i18n.t('ui.settings.labels.removeDiscoveredConfirm', { name: label.id }),
      () => void removeDiscovered(label),
    );

  const removeDiscovered = async (label: DiscoveredLabel) => {
    const key = label?.id;
    if (!key) return;
    discoveredRemoving = key;
    try {
      const res = await removeDiscoveredLabel(key);
      if (!res?.success && res?.error) setError(res.error);
    } catch (err) {
      setMutationError(err, i18n.t('ui.settings.labels.removeFailed'));
    } finally {
      discoveredRemoving = '';
    }
  };

  interface FolderItem {
    path: string;
    label: string;
    count: number | null;
  }

  const requestDeleteFolder = (folder: FolderItem) => {
    const n = folder.count ?? 0;
    const warning =
      n > 0
        ? i18n.t(
            n === 1
              ? 'ui.settings.folders.deleteConfirmOne'
              : 'ui.settings.folders.deleteConfirmMany',
            { name: folder.label, count: n },
          )
        : i18n.t('ui.settings.folders.deleteConfirmEmpty', { name: folder.label });
    confirmRemoval(i18n.t('actions.delete'), warning, () => void deleteFolderFromSettings(folder));
  };

  const deleteFolderFromSettings = async (folder: FolderItem) => {
    if (!folder?.path) return;
    folderDeleting = folder.path;
    try {
      await mailboxStore.actions.deleteFolder?.(folder.path);
      setSuccess(i18n.t('ui.settings.folders.deleted'));
    } catch (err) {
      setMutationError(err, i18n.t('ui.settings.folders.deleteFailed'));
    } finally {
      folderDeleting = '';
    }
  };

  const loadDatabaseInfo = async () => {
    try {
      const info = await getDatabaseInfo();
      if (info) {
        databaseVersion = info.version ?? CURRENT_SCHEMA_VERSION;
        const totalRecords = Object.values(info.counts || {}).reduce(
          (sum: number, count) => sum + (count as number),
          0,
        );
        databaseRecordCount = totalRecords;
      }
    } catch (err) {
      console.warn('Failed to load database info:', err);
    }
  };

  const togglePerfLogging = () => {
    debugPerfEnabled = !debugPerfEnabled;
    Local.set('debug_perf', debugPerfEnabled ? '1' : '0');
    if (debugPerfEnabled) {
      initPerfObservers();
    }
    toasts?.show?.(
      debugPerfEnabled
        ? i18n.t('ui.settings.advanced.perfTracingEnabled')
        : i18n.t('ui.settings.advanced.perfTracingDisabled'),
      'info',
    );
  };

  const saveTheme = async () => {
    try {
      await setSettingValue('theme', theme, { account: getAccountId() });
      applyTheme?.(theme);
      toasts?.show?.(i18n.t('ui.settings.appearance.themeUpdated'), 'success');
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.appearance.themeSaveFailed'));
    }
  };

  const saveTextSize = async () => {
    try {
      await setSettingValue('text_size', Number(textSize), { account: getAccountId() });
      toasts?.show?.(i18n.t('ui.settings.textSize.updated'), 'success');
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.textSize.saveFailed'));
    }
  };

  // All my devices, or this one only. Turned on, this device is compared with
  // the account at once (fetchSettings), which takes what the account holds
  // and saves the rest to it.
  const saveSettingsSync = async (on: boolean) => {
    settingsSyncOn = on;
    try {
      await setSettingValue('settings_sync', on, { account: getAccountId() });
      if (on) await loadFromStorage();
      toasts?.show?.(
        i18n.t(on ? 'ui.settings.sync.turnedOn' : 'ui.settings.sync.turnedOff'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.sync.saveFailed'));
    }
  };

  const saveListLabels = async (on: boolean) => {
    listLabelsEnabled = on;
    try {
      await setSettingValue('list_labels', on, { account: getAccountId() });
      toasts?.show?.(i18n.t('ui.settings.density.labelsUpdated'), 'success');
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.density.labelsSaveFailed'));
    }
  };

  const saveTooltipShortcuts = async () => {
    try {
      await setSettingValue('tooltip_shortcuts', tooltipShortcutsEnabled, {
        account: getAccountId(),
      });
      toasts?.show?.(
        tooltipShortcutsEnabled
          ? i18n.t('ui.settings.appearance.tooltipShortcutsOn')
          : i18n.t('ui.settings.appearance.tooltipShortcutsOff'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.appearance.tooltipSaveFailed'));
    }
  };

  const saveLayoutPreview = async () => {
    try {
      await setSettingValue('layout_preview', layoutPreviewEnabled, { account: getAccountId() });
      toasts?.show?.(
        layoutPreviewEnabled
          ? i18n.t('ui.settings.appearance.layoutPreviewOn')
          : i18n.t('ui.settings.appearance.layoutPreviewOff'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.appearance.layoutPreviewSaveFailed'));
    }
  };

  const toggleListCount = async (id: ListCount, on: boolean) => {
    listCounts = normalizeListCounts(
      on ? [...listCounts, id] : listCounts.filter((count) => count !== id),
    );
    try {
      await setSettingValue('list_counts', listCounts, { account: getAccountId() });
      toasts?.show?.(i18n.t('ui.settings.listCounts.updated'), 'success');
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.listCounts.saveFailed'));
    }
  };

  const saveDensity = async () => {
    try {
      await setSettingValue('list_density', listDensity, { account: getAccountId() });
      applyDensity?.(listDensity);
      toasts?.show?.(i18n.t('ui.settings.appearance.densityUpdated'), 'success');
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.appearance.densitySaveFailed'));
    }
  };

  const saveLayoutMode = async () => {
    try {
      await setLayoutMode?.(layoutModeChoice);
      toasts?.show?.(i18n.t('ui.settings.appearance.layoutUpdated'), 'success');
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.appearance.layoutSaveFailed'));
    }
  };

  const saveFont = async () => {
    fontLoading = true;
    try {
      const currentAcct = activeEmail || getAliasEmail() || Local.get('email') || '';
      const family = await loadFont(fontChoice);
      currentFontFamily = family;
      await setSettingValue('font', fontChoice, { account: currentAcct });
      applyFont(family);
      toasts?.show?.(i18n.t('ui.settings.appearance.fontUpdated'), 'success');
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.appearance.fontLoadFailed'));
      fontChoice = 'system';
      currentFontFamily = getFontFamily('system');
      applyFont(currentFontFamily);
    } finally {
      fontLoading = false;
    }
  };

  const saveExternalBrowserOverride = async () => {
    const trimmed = externalBrowserOverride.trim();
    try {
      await setSettingValue('external_browser_override', trimmed, {
        account: getAccountId(),
      });
      externalBrowserOverride = trimmed;
      toasts?.show?.(
        trimmed
          ? i18n.t('ui.settings.browser.overrideSaved')
          : i18n.t('ui.settings.browser.overrideCleared'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.browser.overrideSaveFailed'));
    }
  };

  const clearExternalBrowserOverride = async () => {
    externalBrowserOverride = '';
    await saveExternalBrowserOverride();
  };

  const saveSpamReportAddress = async () => {
    const trimmed = spamReportAddress.trim();
    // On a custom mail server an empty address is a real choice: report to nobody.
    const none = onCustomServer && !trimmed;
    if (!none && !isValidReportAddress(trimmed)) {
      toasts?.show?.(i18n.t('ui.settings.spam.invalidAddress'), 'error');
      return;
    }
    try {
      // Store the default as empty so future default changes apply automatically.
      // A custom mail server has no default, so its address is stored as typed.
      const stored = !onCustomServer && trimmed === DEFAULT_SPAM_REPORT_ADDRESS ? '' : trimmed;
      await setSettingValue('spam_report_address', stored, { account: getAccountId() });
      spamReportAddress = trimmed;
      toasts?.show?.(
        none
          ? i18n.t('ui.settings.spam.reportToNobody')
          : i18n.t('ui.settings.spam.reportsSentTo', { address: trimmed }),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.spam.addressSaveFailed'));
    }
  };

  const toggleSpamReportDelete = () => {
    try {
      setSettingValue('spam_report_delete', spamReportDelete, { account: getAccountId() });
      toasts?.show?.(
        spamReportDelete
          ? i18n.t('ui.settings.spam.reportedDeleted')
          : i18n.t('ui.settings.spam.reportedMovedTo', { folder: junkFolderLabel }),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.spam.deleteSaveFailed'));
    }
  };

  const resetSpamReportAddress = async () => {
    spamReportAddress = onCustomServer ? '' : DEFAULT_SPAM_REPORT_ADDRESS;
    await saveSpamReportAddress();
  };

  const saveSignatureEnabled = () => {
    LocalSettings.setSignature({ enabled: signatureEnabled });
    toasts?.show?.(
      signatureEnabled
        ? i18n.t('ui.settings.signature.enabled')
        : i18n.t('ui.settings.signature.disabled'),
      'success',
    );
  };

  // The rich editor fires on every keystroke, so writes are debounced and the
  // toast only follows the settled value rather than each character.
  let pendingSignatureWrite: (() => void) | null = null;

  // Runs the deferred write now. Called by the timer, and on destroy so a
  // final edit is not lost when the user leaves within the debounce window.
  const flushSignatureSave = () => {
    if (signatureSaveTimer) clearTimeout(signatureSaveTimer);
    signatureSaveTimer = null;
    const write = pendingSignatureWrite;
    pendingSignatureWrite = null;
    write?.();
  };

  const saveSignatureValue = (value: { html: string; text: string }) => {
    signatureHtmlValue = value.html;
    signatureText = value.text;
    // Captured now, not when the timer fires: an account switch inside the
    // window would otherwise store this signature under the other account.
    const account = getAccountId();
    if (signatureSaveTimer) clearTimeout(signatureSaveTimer);
    pendingSignatureWrite = () =>
      LocalSettings.setSignature({ html: value.html, text: value.text }, account);
    signatureSaveTimer = setTimeout(() => {
      flushSignatureSave();
      toasts?.show?.(i18n.t('ui.settings.signature.saved'), 'success');
    }, 600);
  };

  const saveUndoSendDelay = async () => {
    try {
      await setSettingValue('undo_send_delay', Number(undoSendDelay) || 0, {
        account: getAccountId(),
      });
      toasts?.show?.(i18n.t('ui.settings.compose.undoSendUpdated'), 'success');
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.compose.undoSendSaveFailed'));
    }
  };

  const markReadOptions = $derived([
    { value: '0', label: $t('ui.settings.markRead.immediately') },
    { value: '2000', label: $t('ui.settings.markRead.after2') },
    { value: '5000', label: $t('ui.settings.markRead.after5') },
    { value: '-1', label: $t('ui.settings.markRead.never') },
  ]);

  const saveMarkReadDelay = async () => {
    try {
      await setSettingValue('mark_read_delay', Number(markReadDelay) || 0, {
        account: getAccountId(),
      });
      toasts?.show?.(i18n.t('ui.settings.markRead.updated'), 'success');
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.markRead.saveFailed'));
    }
  };

  const saveReaderAdvance = async () => {
    try {
      await setSettingValue('reader_advance', normalizeReaderAdvance(readerAdvance), {
        account: getAccountId(),
      });
      toasts?.show?.(i18n.t('ui.settings.reading.advanceUpdated'), 'success');
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.reading.advanceSaveFailed'));
    }
  };

  const toggleReaderHeaderAction = async (id: ReaderHeaderAction, on: boolean) => {
    const next = on
      ? [...readerHeaderActions, id]
      : readerHeaderActions.filter((action) => action !== id);
    readerHeaderActions = normalizeReaderHeaderActions(next);
    try {
      await setSettingValue('reader_header_actions', readerHeaderActions, {
        account: getAccountId(),
      });
      toasts?.show?.(i18n.t('ui.settings.reading.quickActionsUpdated'), 'success');
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.reading.quickActionsSaveFailed'));
    }
  };

  const saveComposePlainDefault = async () => {
    try {
      await setSettingValue('compose_plain_default', composePlainDefault, {
        account: getAccountId(),
      });
      toasts?.show?.(i18n.t('ui.settings.compose.plainDefaultUpdated'), 'success');
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.compose.plainDefaultSaveFailed'));
    }
  };

  const saveUseSystemGpg = async () => {
    const wanted = useSystemGpg;
    // Turning it on asks in a native dialog, which the user can decline
    const on = await setSystemGpgEnabled(getAccountId(), wanted);
    useSystemGpg = on;
    if (wanted && !on) {
      toasts?.show?.(i18n.t('ui.settings.pgp.systemGpgDeclined'), 'info');
      return;
    }
    // As when keys are removed: what the token decrypted is not kept
    if (!useSystemGpg) void forgetDecryptedMessages(getAccountId());
    toasts?.show?.(
      useSystemGpg ? i18n.t('ui.settings.pgp.systemGpgOn') : i18n.t('ui.settings.pgp.systemGpgOff'),
      'success',
    );
  };

  const saveAttachmentReminder = async () => {
    try {
      await settingsActions.setAttachmentReminder(attachmentReminderEnabled);
      toasts?.show?.(
        attachmentReminderEnabled
          ? i18n.t('ui.settings.compose.attachmentReminderOn')
          : i18n.t('ui.settings.compose.attachmentReminderOff'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.compose.attachmentReminderSaveFailed'));
    }
  };

  const saveDefaultReplyAll = async () => {
    try {
      await setSettingValue('default_reply_all', defaultReplyAll, {
        account: getAccountId(),
      });
      toasts?.show?.(
        defaultReplyAll
          ? i18n.t('ui.settings.compose.replyAllDefault')
          : i18n.t('ui.settings.compose.replyDefault'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.compose.replyDefaultSaveFailed'));
    }
  };

  const saveSendAndArchiveDefault = async () => {
    try {
      await setSettingValue('send_and_archive_default', sendAndArchiveDefault, {
        account: getAccountId(),
      });
      toasts?.show?.(
        sendAndArchiveDefault
          ? i18n.t('ui.settings.compose.sendArchiveDefault')
          : i18n.t('ui.settings.compose.sendDefault'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.compose.sendDefaultSaveFailed'));
    }
  };

  const toggleNotifyAppUpdates = () => {
    try {
      setSettingValue('notify_app_updates', notifyAppUpdates, { account: getAccountId() });
      toasts?.show?.(
        notifyAppUpdates
          ? i18n.t('ui.settings.updates.notifyOn')
          : i18n.t('ui.settings.updates.notifyOff'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.updates.notifySaveFailed'));
    }
  };

  const toggleBlockRemoteImages = () => {
    try {
      setSettingValue('block_remote_images', blockRemoteImages, { account: getAccountId() });
      toasts?.show?.(
        blockRemoteImages
          ? i18n.t('ui.settings.privacy.remoteImagesBlocked')
          : i18n.t('ui.settings.privacy.remoteImagesAllowed'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.privacy.remoteImagesSaveFailed'));
    }
  };

  const toggleStripLinkTracking = () => {
    try {
      setSettingValue('strip_link_tracking', stripLinkTracking, { account: getAccountId() });
      toasts?.show?.(
        stripLinkTracking
          ? i18n.t('ui.settings.privacy.linkTrackingOn')
          : i18n.t('ui.settings.privacy.linkTrackingOff'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.privacy.linkTrackingSaveFailed'));
    }
  };

  const toggleConfirmOpenLinks = () => {
    try {
      setSettingValue('confirm_open_links', confirmOpenLinks, { account: getAccountId() });
      toasts?.show?.(
        confirmOpenLinks ? i18n.t('ui.linkConfirm.settingOn') : i18n.t('ui.linkConfirm.settingOff'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.linkConfirm.settingSaveFailed'));
    }
  };

  const toggleBlockTrackingPixels = () => {
    try {
      setSettingValue('block_tracking_pixels', blockTrackingPixels, { account: getAccountId() });
      toasts?.show?.(
        blockTrackingPixels
          ? i18n.t('ui.settings.privacy.pixelsBlocked')
          : i18n.t('ui.settings.privacy.pixelsAllowed'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.privacy.pixelsSaveFailed'));
    }
  };

  const saveMessageFormat = () => {
    try {
      setSettingValue('message_format', messageFormat, { account: getAccountId() });
      const option = messageFormatOptions.find((o) => o.value === messageFormat);
      toasts?.show?.(
        i18n.t('ui.settings.messageFormat.saved', {
          format:
            !option || option.value === 'html'
              ? i18n.t('ui.settings.messageFormat.html.short')
              : option.label,
        }),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.messageFormat.saveFailed'));
    }
  };

  const toggleHideCompletedTodos = () => {
    try {
      setSettingValue('hide_completed_todos', hideCompletedTodosValue, {
        account: getAccountId(),
      });
      toasts?.show?.(
        hideCompletedTodosValue
          ? i18n.t('ui.settings.calendar.hideTodosOn')
          : i18n.t('ui.settings.calendar.hideTodosOff'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.calendar.hideTodosSaveFailed'));
    }
  };

  const toggleStartWeekOnSunday = () => {
    try {
      setSettingValue('start_week_on_sunday', startWeekOnSundayValue, {
        account: getAccountId(),
      });
      toasts?.show?.(
        startWeekOnSundayValue
          ? i18n.t('ui.settings.calendar.weekStartsSunday')
          : i18n.t('ui.settings.calendar.weekStartsMonday'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.settings.calendar.weekStartSaveFailed'));
    }
  };

  // Saves a folder choice and gives back what the picker should show: a save
  // the server refused leaves the folder as it was.
  const saveFolderSetting = async (id: string, value: string, key: string): Promise<string> => {
    const account = getAccountId();
    try {
      if (!(await setSettingValue(id, value || null, { account }))) {
        throw new Error(get(settingsError) || '');
      }
      toasts?.show?.(i18n.t(`ui.settings.folders.${key}Updated`), 'success');
    } catch (err) {
      showMutationError(err, i18n.t(`ui.settings.folders.${key}SaveFailed`));
    }
    return (getEffectiveSettingValue(id, { account: getAccountId() }) as string) || '';
  };

  const saveArchiveFolder = async () => {
    archiveFolder = await saveFolderSetting('archive_folder', archiveFolder, 'archive');
  };

  const saveSentFolder = async () => {
    sentFolder = await saveFolderSetting('sent_folder', sentFolder, 'sent');
  };

  const saveDraftsFolder = async () => {
    draftsFolder = await saveFolderSetting('drafts_folder', draftsFolder, 'drafts');
  };

  const saveTrashFolder = async () => {
    trashFolder = await saveFolderSetting('trash_folder', trashFolder, 'trash');
  };

  const saveJunkFolder = async () => {
    junkFolder = await saveFolderSetting('junk_folder', junkFolder, 'spam');
  };

  const resetSectionChanges = () => {
    const currentSection = section;
    cancelKeyForm();
    genFormVisible = false;
    loadFromStorage();
    section = currentSection || 'general';
  };

  const openNewKey = () => {
    keyFormAccount = getAccountId();
    keyFormVisible = true;
    editingIndex = -1;
    editingKeyName = '';
    editingKeyValue = '';
    editingKeyPassphrase = '';
  };

  const keyStoreUnavailable = () => i18n.t('ui.settings.pgp.keyStoreUnavailable');

  const openGenerateKey = () => {
    keyFormAccount = getAccountId();
    keyFormVisible = false;
    genFormVisible = true;
    genName = (profileNameValue || '').trim();
    genPassphrase = '';
    genPassphraseConfirm = '';
    generatedKey = null;
  };

  const cancelGenerateKey = () => {
    genFormVisible = false;
    genPassphrase = '';
    genPassphraseConfirm = '';
  };

  // Makes a key pair for this address, saves the private key like an imported
  // one (with its passphrase, so signing works right away) and pins the public
  // key for the address itself, so encrypted mail to Sent stays readable.
  const generateKey = async () => {
    if (generatingKey) return;
    const email = (activeEmail || getAliasEmail() || Local.get('email') || '').trim();
    if (!email.includes('@')) {
      setError(i18n.t('ui.settings.pgp.signInToGenerate'));
      return;
    }
    if (genPassphrase.length < MIN_PASSPHRASE_LENGTH) {
      setError(i18n.t('ui.settings.pgp.passphraseTooShort', { count: MIN_PASSPHRASE_LENGTH }));
      return;
    }
    if (genPassphrase !== genPassphraseConfirm) {
      setError(i18n.t('ui.settings.pgp.passphraseMismatch'));
      return;
    }
    generatingKey = true;
    try {
      const pair = await generatePgpKeyPair({
        name: genName,
        email,
        passphrase: genPassphrase,
      });
      // The page moved on to another account: its keys are listed now.
      if (keyFormAccount !== getAccountId()) return cancelGenerateKey();
      const name = `${email} (${pair.fingerprint.slice(-8)})`;
      const keys = [...pgpKeys, { name, value: pair.privateKey }];
      if (!Local.set(`pgp_keys_${email}`, JSON.stringify(keys))) {
        setError(keyStoreUnavailable());
        return;
      }
      pgpKeys = keys;
      persistStoredPgpPassphrases({ ...loadStoredPgpPassphrases(), [name]: genPassphrase });
      saveRecipientKey(
        {
          email,
          armored: pair.publicKey,
          fingerprint: pair.fingerprint,
          label: i18n.t('ui.settings.pgp.yourKey'),
        },
        email,
      );
      refreshSyncWorkerPgpKeys();
      clearPgpKeyCache();
      generatedKey = {
        email,
        publicKey: pair.publicKey,
        revocationCertificate: pair.revocationCertificate,
        fingerprint: pair.fingerprint,
      };
      genFormVisible = false;
      genPassphrase = '';
      genPassphraseConfirm = '';
      setSuccess(i18n.t('ui.settings.pgp.keyCreated'));
      void offerToOtherAccounts({ name, value: pair.privateKey }, email);
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.settings.pgp.createFailed'));
    } finally {
      generatingKey = false;
    }
  };

  // The given keys and those of the other accounts signed in on this device,
  // by fingerprint: the same key can be saved under two names.
  const compareWithOtherAccounts = async (values: string[], account: string) => {
    const others = otherAccountsPgpKeys(account);
    if (!others.length) return { own: [], others: [] };
    const { keys = [] } = await describePgpKeys([...values, ...others.map(({ key }) => key.value)]);
    return {
      own: keys.slice(0, values.length),
      others: others.flatMap((other, i) => {
        const fingerprint = keys[values.length + i]?.fingerprint;
        return fingerprint ? [{ ...other, fingerprint }] : [];
      }),
    };
  };

  // The keys this account lacks, each once
  let missingKeys = $state<Array<AccountPgpKey & { fingerprint: string }>>([]);
  $effect(() => {
    if (section !== 'privacy') return;
    let stale = false;
    missingKeys = [];
    compareWithOtherAccounts(
      pgpKeys.map((key) => key.value),
      getAccountId(),
    )
      .then(({ own, others }) => {
        if (stale) return;
        const have = new Set(own.map((key) => key?.fingerprint));
        missingKeys = others.filter(
          ({ fingerprint }) => !have.has(fingerprint) && have.add(fingerprint),
        );
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  });

  const useKeyHere = async (other: AccountPgpKey) => {
    const account = getAccountId();
    const added = await addPgpKeyFromAccount(other, account);
    if (account === getAccountId()) pgpKeys = readStoredPgpKeys(account);
    if (added) setSuccess(i18n.t('ui.settings.pgp.keyAddedTo', { accounts: account }));
    else setError(keyStoreUnavailable());
  };

  // A key just saved here may also name the user's other addresses: offer it
  // to those accounts, and only to those.
  const offerToOtherAccounts = async (key: { name: string; value: string }, account: string) => {
    const others = $accounts.map(({ email }) => email).filter((e) => e && !sameAccount(e, account));
    if (!others.length || !toasts) return;
    const { keys = [] } = await describePgpKeys([key.value]).catch(() => ({ keys: [] }));
    const saved = keys[0];
    if (!saved) return;
    const theirs = (await compareWithOtherAccounts([], account).catch(() => null))?.others || [];
    const lacking = others.filter(
      (email) =>
        saved.addresses.some((address) => sameAccount(address, email)) &&
        !theirs.some((k) => k.account === email && k.fingerprint === saved.fingerprint),
    );
    if (!lacking.length) return;
    toasts.show?.(
      i18n.t('ui.settings.pgp.keyAlsoFor', { accounts: lacking.join(', ') }),
      'success',
      {
        duration: 12_000,
        action: {
          label: i18n.t('ui.settings.pgp.useInOthers'),
          callback: async () => {
            const added = [];
            for (const email of lacking) {
              if (await addPgpKeyFromAccount({ account, key }, email)) added.push(email);
            }
            if (added.length) {
              toasts?.show?.(
                i18n.t('ui.settings.pgp.keyAddedTo', { accounts: added.join(', ') }),
                'success',
              );
            }
            if (added.length < lacking.length) toasts?.show?.(keyStoreUnavailable(), 'error');
          },
        },
      },
    );
  };

  const downloadKeyFile = async (content: string, filename: string) => {
    if ((await downloadFile(content, filename, 'application/pgp-keys')) === false) {
      setError(i18n.t('ui.messages.mailService.saveFailed', { filename }));
    }
  };

  const downloadGeneratedPublicKey = () => {
    if (!generatedKey) return;
    void downloadKeyFile(generatedKey.publicKey, `${generatedKey.email}.pub.asc`);
  };

  const downloadRevocationCertificate = () => {
    if (!generatedKey) return;
    void downloadKeyFile(
      generatedKey.revocationCertificate,
      `${generatedKey.email}.revocation.asc`,
    );
  };

  const editKey = (key: { name: string; value: string }) => {
    const idx = pgpKeys.indexOf(key);
    if (idx === -1) return;
    keyFormAccount = getAccountId();
    keyFormVisible = true;
    editingIndex = idx;
    editingKeyName = key.name || '';
    editingKeyValue = key.value || '';
    editingKeyPassphrase = '';
  };

  const loadStoredPgpPassphrases = (): Record<string, string> => {
    try {
      const currentAcct = activeEmail || getAliasEmail() || Local.get('email') || '';
      const raw = Local.get(`pgp_passphrases_${currentAcct}`);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  };

  const persistStoredPgpPassphrases = (passphrases: Record<string, string>) => {
    const currentAcct = activeEmail || getAliasEmail() || Local.get('email') || '';
    const storageKey = `pgp_passphrases_${currentAcct}`;
    const filtered = Object.fromEntries(
      Object.entries(passphrases || {}).filter(
        ([name, value]) => Boolean(name) && typeof value === 'string' && value.trim().length > 0,
      ),
    );
    if (Object.keys(filtered).length > 0) {
      Local.set(storageKey, JSON.stringify(filtered));
    } else {
      Local.remove(storageKey);
    }
  };

  // The key saved here may be the only copy, so this is confirmed like
  // removing all of them.
  const requestRemoveKey = async (key: { name: string; value: string }) => {
    const compared = await Promise.race([
      compareWithOtherAccounts([key.value], getAccountId()).catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
    const fingerprint = compared?.own[0]?.fingerprint;
    const kept = new Set(
      compared?.others.filter((k) => k.fingerprint === fingerprint).map((k) => k.account),
    );
    const question = kept.size
      ? i18n.t('ui.settings.pgp.removeConfirmKept', {
          name: key.name,
          accounts: [...kept].join(', '),
        })
      : i18n.t('ui.settings.pgp.removeConfirm', { name: key.name });
    confirmRemoval(i18n.t('ui.settings.pgp.removeKey'), question, () => void removeKey(key));
  };

  const removeKey = async (key: { name: string; value: string }) => {
    const currentAcct = activeEmail || getAliasEmail() || Local.get('email') || '';
    // (by content: the list may have been read again while the question was open)
    pgpKeys = pgpKeys.filter((k) => k.name !== key.name || k.value !== key.value);
    Local.set(`pgp_keys_${currentAcct}`, JSON.stringify(pgpKeys));

    const storedPassphrases = loadStoredPgpPassphrases();
    if (key?.name) {
      delete storedPassphrases[key.name];
      persistStoredPgpPassphrases(storedPassphrases);
    }

    refreshSyncWorkerPgpKeys();
    clearPgpKeyCache();
    // The messages decrypted with it go too; ones the other keys open are
    // decrypted again when opened.
    void forgetDecryptedMessages(currentAcct);
    setSuccess(i18n.t('ui.settings.pgp.keyRemoved'));
  };

  const cancelKeyForm = () => {
    keyFormVisible = false;
    editingIndex = -1;
    editingKeyName = '';
    editingKeyValue = '';
    editingKeyPassphrase = '';
  };

  let savingKey = $state(false);

  // Every await in here can reject, not just return an error result: sync
  // worker calls time out after 30s, and iOS WKWebView is known to hang
  // workers. An unhandled rejection here used to leave the form open with no
  // feedback and wedge the page's dropdowns until a refresh, so the whole
  // flow is wrapped and always surfaces an error message instead.
  const saveKey = async () => {
    if (savingKey) return;
    savingKey = true;
    try {
      const name = (editingKeyName || '').trim();
      const value = (editingKeyValue || '').trim();
      const passphrase = (editingKeyPassphrase || '').trim();
      if (!name || !value) {
        setError(i18n.t('ui.settings.pgp.missingNameOrKey'));
        return;
      }

      const checkResult = await unlockPgpKey({
        keyName: name,
        keyValue: value,
        checkOnly: true,
      });
      if (!checkResult?.success && checkResult?.needsPassphrase === false) {
        setError(
          /no secret key packet found/i.test(checkResult?.error || '')
            ? i18n.t('ui.settings.pgp.notPrivateKey')
            : checkResult?.error || i18n.t('ui.settings.pgp.invalidPrivateKey'),
        );
        return;
      }

      if (passphrase) {
        const unlockResult = await unlockPgpKey({
          keyName: name,
          passphrase,
          keyValue: value,
          remember: false,
        });
        if (!unlockResult?.success) {
          setError(unlockResult?.error || i18n.t('ui.settings.pgp.passphraseWrong'));
          return;
        }
      }

      // The page moved on to another account: its keys are listed now.
      if (keyFormAccount !== getAccountId()) return cancelKeyForm();
      const previousKey = editingIndex >= 0 ? pgpKeys[editingIndex] : null;
      const keys = [...pgpKeys];
      if (editingIndex >= 0) {
        keys[editingIndex] = { name, value };
      } else {
        keys.push({ name, value });
      }
      const currentAcct = activeEmail || getAliasEmail() || Local.get('email') || '';
      if (!Local.set(`pgp_keys_${currentAcct}`, JSON.stringify(keys))) {
        setError(keyStoreUnavailable());
        return;
      }
      pgpKeys = keys;

      const storedPassphrases = loadStoredPgpPassphrases();
      if (previousKey?.name && previousKey.name !== name) {
        delete storedPassphrases[previousKey.name];
      }
      if (passphrase) {
        storedPassphrases[name] = passphrase;
      } else {
        delete storedPassphrases[name];
      }
      persistStoredPgpPassphrases(storedPassphrases);

      refreshSyncWorkerPgpKeys();
      clearPgpKeyCache();
      try {
        await invalidatePgpCachedBodies(currentAcct);
      } catch (err) {
        // The key is saved at this point. A failed cache invalidation only
        // means previously cached bodies get re-decrypted on next open.
        console.warn('[Settings] invalidatePgpCachedBodies failed:', err);
      }
      cancelKeyForm();
      setSuccess(
        passphrase
          ? i18n.t('ui.settings.pgp.keySavedUnlocked')
          : i18n.t('ui.settings.pgp.keySavedLocked'),
      );
      if (!previousKey) void offerToOtherAccounts({ name, value }, currentAcct);
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.settings.pgp.validateFailed'));
    } finally {
      savingKey = false;
    }
  };

  // Clears this account's saved PGP keys and passphrases, and the messages
  // decrypted with them. Only that: it used to clear all local storage, which
  // signed out every account and dropped their settings (builds before 0.15.0).
  let pgpClearConfirmVisible = $state(false);

  // What this device kept of the messages the removed keys decrypted: their
  // bodies, the protected subjects written onto their rows, and the text the
  // search index took from them. It reads every cached body and message of the
  // account, so it runs after the keys are gone, without holding up the page.
  let forgetting: Promise<void> | null = null;
  const forgetDecryptedMessages = (account: string): Promise<void> => {
    const run = async () => {
      try {
        const changed = await forgetPgpPlaintext(account);
        if (changed.length && account === getAccountId()) {
          await searchStore.actions.indexMessages(changed);
        }
      } catch (err) {
        console.warn('[Settings] could not remove decrypted messages:', err);
      }
    };
    // One at a time; a second removal waits for the first and runs again
    forgetting = (forgetting || Promise.resolve()).then(run);
    return forgetting;
  };

  const clearData = () => {
    const hadKeys = pgpKeys.length > 0;
    const currentAcct = getAccountId();
    clearAccountPgpData(currentAcct);
    pgpKeys = [];
    cancelKeyForm();
    refreshSyncWorkerPgpKeys();
    clearPgpKeyCache();
    void forgetDecryptedMessages(currentAcct);
    pgpClearConfirmVisible = false;
    setSuccess(
      hadKeys ? i18n.t('ui.settings.pgp.keysCleared') : i18n.t('ui.settings.pgp.noKeysSaved'),
    );
  };

  // Removing keys cannot be undone (a key not backed up elsewhere is gone), so
  // it is confirmed first. With none saved there is nothing to confirm.
  const requestClearData = () => {
    clearAlerts();
    if (pgpKeys.length === 0) {
      clearData();
      return;
    }
    pgpClearConfirmVisible = true;
  };

  const signOut = async () => {
    await mailboxSignOut();
  };

  const loadCacheStatistics = async () => {
    loadingCacheStats = true;
    try {
      const [stats, storage] = await Promise.all([
        cacheManager.getCacheStatistics(),
        cacheManager.getStorageInfo(),
      ]);
      cacheStats = stats;
      storageInfo = storage;
    } catch (err) {
      console.error('Failed to load cache statistics:', err);
      setError(i18n.t('ui.settings.advanced.cacheStatsFailed'));
    } finally {
      loadingCacheStats = false;
    }
  };

  const openRebuildConfirm = () => {
    clearAlerts();
    rebuildConfirmVisible = true;
  };

  const closeRebuildConfirm = () => {
    rebuildConfirmVisible = false;
  };

  const confirmRebuildIndex = async () => {
    if (rebuildingIndex) return;
    rebuildingIndex = true;
    try {
      await rebuildIndex();
      setSuccess(i18n.t('ui.settings.search.indexRebuiltDot'));
      toasts?.show?.(i18n.t('ui.settings.search.indexRebuilt'), 'success');
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.settings.search.rebuildFailed'));
      toasts?.show?.(
        (err as Error)?.message || i18n.t('ui.settings.search.rebuildFailed'),
        'error',
      );
    } finally {
      rebuildingIndex = false;
      closeRebuildConfirm();
    }
  };

  const runHealthCheck = async () => {
    if (checkingHealth) return;
    checkingHealth = true;
    clearAlerts();
    try {
      await checkHealth();
      lastHealthCheck = new Date();
      toasts?.show?.(i18n.t('ui.settings.search.healthCheckComplete'), 'success');
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.settings.search.healthCheckFailed'));
    } finally {
      checkingHealth = false;
    }
  };

  const runRebuildFromCache = async () => {
    if (rebuildingFromCache) return;
    rebuildingFromCache = true;
    clearAlerts();
    try {
      await rebuildFromCache();
      lastHealthCheck = new Date();
      setSuccess(i18n.t('ui.settings.search.rebuiltFromCache'));
      toasts?.show?.(i18n.t('ui.settings.search.rebuiltFromCache'), 'success');
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.settings.search.rebuildFromCacheFailed'));
      toasts?.show?.(
        (err as Error)?.message || i18n.t('ui.settings.search.rebuildFromCacheFailed'),
        'error',
      );
    } finally {
      rebuildingFromCache = false;
    }
  };

  const toggleBodyIndexingOption = async () => {
    const newValue = !bodyIndexingLocal;
    bodyIndexingLocal = newValue;
    toggleBodyIndexing?.(newValue);
    setSuccess(
      newValue
        ? i18n.t('ui.settings.search.bodyIndexingOn')
        : i18n.t('ui.settings.search.bodyIndexingOff'),
    );
  };

  const formatKey = (key: string | string[] | undefined) => {
    if (!key) return '';
    try {
      return keyboardShortcuts.formatKey(key);
    } catch {
      if (Array.isArray(key)) return key.join(' + ');
      return String(key || '');
    }
  };

  const loadShortcuts = () => {
    shortcutsList = keyboardShortcuts.getShortcutsList();
  };

  const resetShortcuts = () => {
    clearAlerts();
    if (capturingKey) cancelRebind();
    try {
      keyboardShortcuts.resetToDefaults();
      loadShortcuts();
      setSuccess(i18n.t('ui.settings.shortcuts.resetDoneDot'));
      toasts?.show?.(i18n.t('ui.settings.shortcuts.resetDone'), 'success');
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.settings.shortcuts.resetFailed'));
      toasts?.show?.(
        (err as Error)?.message || i18n.t('ui.settings.shortcuts.resetFailed'),
        'error',
      );
    }
  };

  const cancelRebind = () => {
    keyboardShortcuts.stopCapture();
    capturingKey = null;
  };

  // The page stays mounted when it is left, so a capture would go on and take
  // the next key pressed elsewhere.
  $effect(() => {
    if (capturingKey && (!$active || section !== 'shortcuts')) cancelRebind();
  });

  const startRebind = (shortcut: { originalKey?: string }) => {
    if (!shortcut.originalKey) return;
    clearAlerts();
    capturingKey = shortcut.originalKey;
    keyboardShortcuts.startCapture((captured: string) => {
      keyboardShortcuts.stopCapture();

      if (!capturingKey) return; // rebind was cancelled before the key landed
      const originalKey = capturingKey;

      if (captured === 'esc') {
        capturingKey = null;
        return;
      }

      try {
        keyboardShortcuts.updateShortcut(originalKey, captured);
        loadShortcuts();
        capturingKey = null;
        setSuccess(i18n.t('ui.settings.shortcuts.updatedDot'));
        toasts?.show?.(i18n.t('ui.settings.shortcuts.updated'), 'success');
      } catch (err) {
        capturingKey = null;
        setError((err as Error)?.message || i18n.t('ui.settings.shortcuts.updateFailed'));
        toasts?.show?.(
          (err as Error)?.message || i18n.t('ui.settings.shortcuts.updateFailed'),
          'error',
        );
      }
    });
  };

  let clearingCache = $state(false);
  const clearCacheAndReload = async () => {
    clearAlerts();
    if (clearingCache) return;

    clearingCache = true;
    try {
      if ('caches' in window) {
        const names = await caches.keys();
        await Promise.all(names.map((name) => caches.delete(name)));
      }

      if ('serviceWorker' in navigator) {
        const registration = await navigator.serviceWorker.getRegistration();
        if (registration) {
          await registration.update();
        }
      }

      // The HTTP cache + service worker above don't touch IndexedDB, where the
      // mailbox actually lives — so a folder emptied on the server still showed
      // stale rows after "Clear Cache" (only "Complete Reset" fixed it). Drop the
      // mail-view caches so the next load reconciles from the server. Drafts,
      // outbox, settings and the signed-in account are intentionally kept — that
      // is what separates this from a full reset.
      try {
        await Promise.all([
          db.messages.clear(),
          db.messageBodies.clear(),
          db.folders.clear(),
          db.syncManifests?.clear?.(),
          db.searchIndex.clear(),
          db.indexMeta.clear(),
        ]);
      } catch (dbErr) {
        console.warn('[Settings] Failed to clear mail cache tables:', dbErr);
      }

      setSuccess(i18n.t('ui.settings.advanced.cacheCleared'));
      toasts?.show?.(i18n.t('ui.settings.advanced.cacheCleared'), 'success');
      setTimeout(() => {
        window.location.reload();
      }, 500);
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.settings.advanced.clearCacheFailed'));
      toasts?.show?.(
        (err as Error)?.message || i18n.t('ui.settings.advanced.clearCacheFailed'),
        'error',
      );
      clearingCache = false;
    }
  };

  const requestForceReset = () => {
    clearAlerts();
    confirmRemoval(
      i18n.t('ui.settings.advanced.completeReset'),
      i18n.t('ui.settings.advanced.forceResetConfirm'),
      () => void forceResetStorage(),
    );
  };

  const forceResetStorage = async () => {
    if (resettingStorage) return;

    resettingStorage = true;
    try {
      try {
        await closeDatabase();
      } catch {
        /* ignore */
      }
      try {
        terminateDbWorker();
      } catch {
        /* ignore */
      }
      await unregisterServiceWorker();
      await forceDeleteAllDatabases();
      // Set a flag for the fallback-recovery.js to delete IndexedDB on next page load
      // (the database may still be blocked by open connections on this page)
      localStorage.setItem('webmail_pending_idb_cleanup', '1');
      // Clear ALL localStorage (not just webmail_ prefixed keys)
      localStorage.clear();
      localStorage.setItem('webmail_pending_idb_cleanup', '1');
      sessionStorage.clear();
      // Also deactivate demo mode (clears fe_demo_mode key)
      deactivateDemoMode();
      setSuccess(i18n.t('ui.settings.advanced.forceResetDone'));
      toasts?.show?.(i18n.t('ui.settings.advanced.forceResetDone'), 'success');
      setTimeout(() => {
        window.location.replace('/');
      }, 1000);
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.settings.advanced.forceResetFailed'));
      toasts?.show?.(
        (err as Error)?.message || i18n.t('ui.settings.advanced.forceResetFailed'),
        'error',
      );
    } finally {
      resettingStorage = false;
    }
  };

  // What this account's server offers. An account on a custom IMAP server has
  // no filters, calendar, storage quota or push service to configure.
  // Read again when a server is saved for the account (capabilitiesVersion).
  const accountCapabilities = $derived.by(() => {
    void $capabilitiesVersion;
    return capabilitiesFor($currentAccount || aliasEmail);
  });
  // The account's own mail server, when it is not Forward Email's. Everything
  // about that server is gathered in one section, and the cards that only
  // mean something for a Forward Email account are left out.
  const customServer = $derived(imapSettingsFor($currentAccount || aliasEmail));
  const onCustomServer = $derived(Boolean(customServer));
  // Any signed-in account on another provider, not only the one on screen:
  // the phone's background look covers them all. Read again whenever the
  // account on screen changes: this page is set up before anyone has signed
  // in, and read once it found nobody and never showed the card.
  const hasImapAccount = $derived.by(() => {
    void $currentAccount;
    void aliasEmail;
    return onCustomServer || listImapAccounts().length > 0;
  });
  // Other From addresses only mean something once the account can send.
  const accountSendsThroughOwnServer = $derived.by(() => {
    void $capabilitiesVersion;
    return transportFor($currentAccount || aliasEmail) === 'smtp';
  });
  // Each section under its name in the chosen language (settingsNav.* in the
  // locale files).
  const sections = $derived(
    allSections
      .map((sec) => ({ ...sec, label: $t(`settingsNav.${sec.id}`) }))
      .filter(
        (sec) =>
          (sec.id !== 'server' || onCustomServer) &&
          // Filters stays listed, with a line saying why it is empty.
          (sec.id !== 'filters' || accountCapabilities.filters || onCustomServer) &&
          (sec.id !== 'calendar' || accountCapabilities.calendar),
      ),
  );
  // A link or an account switch can land on a section this account lacks.
  $effect(() => {
    if (!sections.some((sec) => sec.id === section)) section = 'general';
  });
</script>

<!-- Where pairing is, from the sections people look for it in. -->
{#snippet deviceSyncLink()}
  <Card.Root>
    <Card.Header>
      <Card.Title class="flex items-center gap-2">
        <QrCodeIcon class="h-4 w-4" />
        {isTauriMobile
          ? $t('ui.settings.deviceSync.addTitle')
          : $t('ui.settings.deviceSync.syncTitle')}
      </Card.Title>
      <Card.Description>
        {isTauriMobile
          ? $t('ui.settings.deviceSync.addDescription')
          : $t('ui.settings.deviceSync.syncDescription')}
      </Card.Description>
    </Card.Header>
    <Card.Content>
      <Button variant="outline" onclick={showDeviceSync} data-testid="device-sync-link">
        {isTauriMobile
          ? $t('ui.settings.deviceSync.openAdd')
          : $t('ui.settings.deviceSync.openSync')}
      </Button>
    </Card.Content>
  </Card.Root>
{/snippet}

{#snippet spamReportingCard()}
  <Card.Root>
    <Card.Header>
      <Card.Title>{$t('ui.settings.spam.title')}</Card.Title>
      <Card.Description>
        {onCustomServer
          ? $t('ui.settings.spam.descriptionCustom')
          : $t('ui.settings.spam.description')}
      </Card.Description>
    </Card.Header>
    <Card.Content class="space-y-4">
      <div class="flex gap-2">
        <Input
          type="email"
          placeholder={onCustomServer
            ? $t('ui.settings.spam.placeholderCustom')
            : DEFAULT_SPAM_REPORT_ADDRESS}
          bind:value={spamReportAddress}
        />
        <Button variant="ghost" onclick={saveSpamReportAddress}>
          {$t('ui.settings.common.save')}
        </Button>
        {#if onCustomServer ? spamReportAddress.trim() : spamReportAddress.trim() !== DEFAULT_SPAM_REPORT_ADDRESS}
          <Button variant="ghost" onclick={resetSpamReportAddress}>
            {onCustomServer ? $t('ui.settings.common.clear') : $t('ui.settings.common.reset')}
          </Button>
        {/if}
      </div>
      {#if onCustomServer}
        <p class="text-sm text-muted-foreground">
          {$t('ui.settings.spam.choosing')}
          <strong>{$t('ui.settings.spam.reportSpam')}</strong>
          {$t('ui.settings.spam.helpCustom', { folder: junkFolderLabel })}
        </p>
      {:else}
        <p class="text-sm text-muted-foreground">
          {$t('ui.settings.spam.choosing')}
          <strong>{$t('ui.settings.spam.reportSpam')}</strong>
          {$t('ui.settings.spam.help', {
            folder: junkFolderLabel,
            address: DEFAULT_SPAM_REPORT_ADDRESS,
          })}
        </p>
      {/if}
      <label class="flex items-center gap-3">
        <Checkbox bind:checked={spamReportDelete} onCheckedChange={toggleSpamReportDelete} />
        <span>{$t('ui.settings.spam.deleteInstead', { folder: junkFolderLabel })}</span>
      </label>
    </Card.Content>
  </Card.Root>
{/snippet}

<div
  class="flex h-14 items-center gap-3 px-4"
  data-fe-page-header
  data-tauri-drag-region={$titlebarOverlay ? '' : undefined}
  style="padding-top: env(safe-area-inset-top, 0px); box-sizing: content-box;"
  data-testid="settings-header"
>
  <Button
    variant="ghost"
    size="icon"
    onclick={() => navigate('/mailbox')}
    aria-label={$t('common.back')}
    data-fe-back
  >
    <ChevronLeft class="h-5 w-5" />
  </Button>
  <div class="flex flex-col">
    <h1 class="text-lg font-semibold">{$t('actions.settings')}</h1>
    <span class="text-xs text-muted-foreground">{aliasEmail}</span>
  </div>
</div>

{#if error}
  <Alert.Root variant="destructive" class="mx-4 mt-4">
    <AlertCircle class="h-4 w-4" />
    <Alert.Description>{error}</Alert.Description>
  </Alert.Root>
{/if}
{#if success}
  <Alert.Root class="mx-4 mt-4 border-state-success bg-state-success/10 text-state-success">
    <CheckCircle class="h-4 w-4" />
    <Alert.Description>{success}</Alert.Description>
  </Alert.Root>
{/if}

<div
  class="flex min-h-0 flex-col md:flex-row"
  style="height: calc(100dvh - 3.5rem - var(--sai-top));"
>
  <!-- Sidebar -->
  <aside class="hidden w-56 shrink-0 border-r border-border p-4 md:block">
    <nav class="flex flex-col gap-1">
      {#each sections as sec}
        <button
          type="button"
          class="px-3 py-2 text-left text-sm font-medium transition-colors {section === sec.id
            ? 'bg-primary/10 text-fg-link'
            : 'text-muted-foreground hover:bg-accent hover:text-foreground'}"
          onclick={() => {
            section = sec.id;
            history.replaceState(null, '', `#${sec.id}`);
            if (sec.id === 'folders') loadLabelsList();
            if (sec.id === 'advanced') loadCacheStatistics();
          }}
        >
          {sec.label}
        </button>
      {/each}
    </nav>
  </aside>

  <!-- Mobile Section Selector -->
  <div class="w-full md:hidden">
    <div class="border-b border-border p-4">
      <Select.Root
        type="single"
        value={section}
        onValueChange={(v) => {
          section = v;
          history.replaceState(null, '', `#${v}`);
          if (v === 'folders') loadLabelsList();
          if (v === 'advanced') loadCacheStatistics();
        }}
      >
        <Select.Trigger class="w-full">
          {sections.find((s) => s.id === section)?.label || $t('ui.settings.selectSection')}
        </Select.Trigger>
        <Select.Content>
          {#each sections.filter((s) => s.id !== 'shortcuts') as sec}
            <Select.Item value={sec.id}>{sec.label}</Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
    </div>
  </div>

  <!-- Content -->
  <div class="fe-mobile-page-scroll flex-1 overflow-y-auto p-4 md:p-6">
    <div class="mx-auto max-w-4xl space-y-6">
      {#if section === 'general'}
        <GetStartedCard
          onNavigate={(target) => {
            history.replaceState(null, '', `#${target}`);
            if (target === 'notifications') {
              void showNotificationSettings();
            } else if (target === 'signature') {
              void showSignature();
            } else {
              section = target;
            }
          }}
        />

        <Card.Root>
          <Card.Header>
            <Card.Title class="flex items-center gap-2">
              {$t('ui.settings.accounts.title')}
              <Tooltip.Provider>
                <Tooltip.Root>
                  <Tooltip.Trigger tabindex={0} aria-label={$t('ui.settings.accounts.localOnly')}>
                    <Info class="h-4 w-4 text-muted-foreground" />
                  </Tooltip.Trigger>
                  <Tooltip.Content>
                    {$t('ui.settings.accounts.localOnly')}
                  </Tooltip.Content>
                </Tooltip.Root>
              </Tooltip.Provider>
            </Card.Title>
            <Card.Description>{$t('ui.settings.accounts.description')}</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-3">
            {#each $accounts as account}
              <div
                class="flex items-center justify-between gap-3 border border-border p-3 {account.email ===
                $currentAccount
                  ? 'bg-primary/5'
                  : ''}"
              >
                <!-- min-w-0 and break-all: on a phone a long address wraps
                     instead of running under the button. -->
                <div class="flex min-w-0 items-center gap-3">
                  <User class="h-5 w-5 shrink-0 text-muted-foreground" />
                  <div class="min-w-0">
                    <div class="font-medium break-all">{account.email}</div>
                    <div class="text-xs text-muted-foreground">
                      {account.email === $currentAccount
                        ? $t('ui.settings.accounts.active')
                        : $t('ui.settings.accounts.added', {
                            date: new Date(account.addedAt).toLocaleDateString(),
                          })}
                    </div>
                  </div>
                </div>
                {#if account.email === $currentAccount}
                  <Button variant="destructive" size="sm" onclick={signOut}>
                    {$t('ui.settings.accounts.signOut')}
                  </Button>
                {:else}
                  <Button variant="ghost" size="sm" onclick={() => switchAccount(account)}>
                    {$t('ui.settings.accounts.switchTo')}
                  </Button>
                {/if}
              </div>
            {/each}
            <Button variant="outline" class="mt-4" onclick={() => navigate?.('/?add_account=true')}>
              <Plus class="mr-2 h-4 w-4" />
              {$t('ui.settings.accounts.add')}
            </Button>
          </Card.Content>
        </Card.Root>

        <!--
          The settings of the mail apps are kept in the account, for every
          device signed in to it, unless this device is to keep its own.
        -->
        <Card.Root data-testid="settings-sync">
          <Card.Header>
            <Card.Title>{$t('ui.settings.sync.title')}</Card.Title>
            <Card.Description>{$t('ui.settings.sync.description')}</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-3">
            {#if accountCapabilities.settingsSync}
              <ChoiceChips
                name="settings-sync"
                label={$t('ui.settings.sync.title')}
                value={settingsSyncOn ? 'all' : 'device'}
                onchange={(value) => saveSettingsSync(value === 'all')}
                options={[
                  { value: 'all', label: $t('ui.settings.sync.all') },
                  { value: 'device', label: $t('ui.settings.sync.device') },
                ]}
              />
              {#if settingsSyncOn && !$preferencesSaved}
                <p class="text-sm text-muted-foreground" data-testid="settings-sync-pending">
                  {$t('ui.settings.sync.pending')}
                </p>
              {/if}
            {:else}
              <p class="text-sm text-muted-foreground">{$t('ui.settings.sync.unavailable')}</p>
            {/if}
            <p class="text-sm text-muted-foreground">{$t('ui.settings.sync.help')}</p>
          </Card.Content>
        </Card.Root>

        <!--
          QR device pairing, right under the accounts it moves. Desktop and
          webmail send; the phone apps receive, so each side gets only the
          half it can actually perform. Every signed-in account can go, on
          Forward Email or any other provider. iOS scans through the bundled
          jsQR decoder, since WebKit has no BarcodeDetector.
        -->
        <div bind:this={deviceSyncAnchor} id="device-sync" class="scroll-mt-4">
          {#if isTauriMobile}
            <Card.Root>
              <Card.Header>
                <Card.Title class="flex items-center gap-2">
                  <QrCodeIcon class="h-4 w-4" />
                  {$t('ui.settings.deviceSync.addTitle')}
                </Card.Title>
                <Card.Description>
                  {$t('ui.settings.deviceSync.addMobileDescription')}
                </Card.Description>
              </Card.Header>
              <Card.Content>
                <Button onclick={() => (pairingScannerOpen = true)}>
                  {$t('ui.settings.deviceSync.scan')}
                </Button>
              </Card.Content>
            </Card.Root>
          {:else}
            <DeviceSyncCard account={aliasEmail || Local.get('email') || ''} signedIn={$accounts} />
          {/if}
        </div>

        <UnifiedInboxSettings onToast={(message, type) => toasts?.show?.(message, type)} />

        {#if !onCustomServer}
          <CatchallPasswordsCard onToast={(message, type) => toasts?.show?.(message, type)} />
        {/if}

        {#if $currentAccount && !onCustomServer}
          <OutgoingServerCard
            account={$currentAccount}
            onToast={(message, type) => toasts?.show?.(message, type)}
          />
        {/if}

        <div bind:this={notificationsAnchor} class="scroll-mt-4 space-y-6">
          {#if accountCapabilities.serverPush && (isTauriMobile || isTauriMacOS || (!isTauri && hasWebPushKey()))}
            <PushNotificationSettings {toasts} {openExternal} />
          {/if}

          <Card.Root>
            <Card.Header>
              <Card.Title>{$t('ui.settings.notifications.title')}</Card.Title>
              <Card.Description>{$t('ui.settings.notifications.description')}</Card.Description>
            </Card.Header>
            <Card.Content class="space-y-4">
              <NewMailNotificationSettings {toasts} {isTauri} />
              <label class="flex items-center gap-3">
                <Checkbox
                  bind:checked={notifyAppUpdates}
                  onCheckedChange={toggleNotifyAppUpdates}
                />
                <span>{$t('ui.settings.notifications.appUpdates')}</span>
              </label>
              <p class="text-sm text-muted-foreground">
                {$t('ui.settings.notifications.appUpdatesHelp')}
              </p>
            </Card.Content>
          </Card.Root>

          {#if isTauriMobile && hasImapAccount}
            <BackgroundMailSettings {toasts} />
          {/if}
        </div>

        {#if !onCustomServer}
          <!-- In-app account deletion (App Store 5.1.1(v) / Google Play). Distinct
             from "Sign out", which only removes the account from this device. -->
          <Card.Root>
            <Card.Header>
              <Card.Title class="flex items-center gap-2">
                <AlertTriangle class="h-5 w-5 text-destructive" />
                {$t('ui.settings.deleteAccount.title')}
              </Card.Title>
            </Card.Header>
            <Card.Content>
              <p class="mb-4 text-sm text-muted-foreground">
                {$t('ui.settings.deleteAccount.description')}
              </p>
              <Button variant="destructive" onclick={() => openExternal(ACCOUNT_DELETE_URL)}>
                <ExternalLink class="mr-2 h-4 w-4" />
                {$t('ui.settings.deleteAccount.title')}
              </Button>
            </Card.Content>
          </Card.Root>
        {/if}

        {#if accountCapabilities.quota && storageTotalValue > 0}
          <Card.Root>
            <Card.Header>
              <Card.Title>{$t('settings.storage')}</Card.Title>
            </Card.Header>
            <Card.Content>
              <div class="space-y-2">
                <div class="flex justify-between text-sm">
                  <span>{$t('settings.storage')}</span>
                  <span>{storagePercentValue()}%</span>
                </div>
                <div class="h-2 w-full overflow-hidden bg-secondary">
                  <div
                    class="h-full bg-primary transition-all"
                    style="width: {storagePercentValue()}%"
                  ></div>
                </div>
                <div class="text-xs text-muted-foreground">
                  {$t('ui.settings.storage.usedOfTotal', {
                    used: formatStorageValue(storageUsedValue),
                    total: formatStorageValue(storageTotalValue),
                  })}
                </div>
              </div>
              <!-- App Store and Google Play builds may not link to outside purchases.
                   A custom mail server's storage is not Forward Email's to sell. -->
              {#if !hidePurchaseLinks && accountCapabilities.storagePlan}
                <Button
                  variant="outline"
                  class="mt-4"
                  onclick={() => openExternal('https://forwardemail.net/my-account/billing')}
                >
                  {$t('ui.settings.storage.increase')}
                </Button>
              {/if}
            </Card.Content>
          </Card.Root>
        {/if}
      {/if}

      {#if section === 'appearance'}
        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('language.label')}</Card.Title>
          </Card.Header>
          <Card.Content class="space-y-3">
            <LanguagePicker
              variant="select"
              testId="settings-language"
              class="h-9 w-full max-w-sm border border-input bg-background px-3 text-sm"
            />
            <p class="text-sm text-muted-foreground">{$t('language.description')}</p>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('settingsNav.theme')}</Card.Title>
          </Card.Header>
          <Card.Content class="space-y-3">
            <ChoiceChips
              name="theme"
              label={$t('settingsNav.theme')}
              bind:value={theme}
              onchange={saveTheme}
              options={[
                { value: 'system', label: $t('settingsNav.themeAuto') },
                { value: 'light', label: $t('settingsNav.themeLight') },
                { value: 'dark', label: $t('settingsNav.themeDark') },
              ]}
            />
          </Card.Content>
        </Card.Root>

        <!--
          The text of the app itself, and of the messages read in it (which
          Ctrl and + or - also change in the desktop app). Both are for this
          device: a phone and a large screen want different sizes. Not in the
          terminal client, where the terminal sets the size of every cell.
        -->
        {#if !isTerminalClient()}
          <Card.Root data-testid="text-size">
            <Card.Header>
              <Card.Title>{$t('ui.settings.textSize.title')}</Card.Title>
            </Card.Header>
            <Card.Content class="space-y-3">
              <p class="text-sm font-medium">{$t('ui.settings.textSize.app')}</p>
              <ChoiceChips
                name="text-size"
                label={$t('ui.settings.textSize.app')}
                bind:value={textSize}
                onchange={saveTextSize}
                options={TEXT_SIZES.map((size) => ({
                  value: String(size),
                  label: zoomLabel(size),
                }))}
              />
              <p class="text-sm text-muted-foreground">{$t('ui.settings.textSize.appHelp')}</p>
              <p class="pt-2 text-sm font-medium">{$t('ui.settings.textSize.messages')}</p>
              <ChoiceChips
                name="message-size"
                label={$t('ui.settings.textSize.messages')}
                value={String($readerZoom)}
                onchange={(value) => setReaderZoom(Number(value))}
                options={ZOOM_STEPS.map((size) => ({
                  value: String(size),
                  label: zoomLabel(size),
                }))}
              />
              <p class="text-sm text-muted-foreground">{$t('ui.settings.textSize.messagesHelp')}</p>
            </Card.Content>
          </Card.Root>
        {/if}

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('settingsNav.layout')}</Card.Title>
          </Card.Header>
          <Card.Content class="space-y-3">
            <ChoiceChips
              name="layout"
              label={$t('settingsNav.layout')}
              bind:value={layoutModeChoice}
              onchange={saveLayoutMode}
              options={(
                [
                  ['full', Maximize],
                  ['classic', PanelRight],
                  ['horizontal', PanelBottom],
                ] as [string, typeof Maximize][]
              ).map(([mode, icon]) => ({
                value: mode,
                label: $t(`ui.settings.layout.${mode}`),
                icon,
                attrs: { 'data-layout-option': mode },
              }))}
            />
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.layout.help')}
              {$t('ui.settings.layout.helpHorizontal')}
            </p>

            <div class="border-t border-border pt-3 space-y-3">
              <button
                type="button"
                class="w-full flex items-center justify-between gap-2 text-left"
                onclick={() => (messageViewCustomizeOpen = !messageViewCustomizeOpen)}
                aria-expanded={messageViewCustomizeOpen}
                aria-controls="customize-message-view"
                data-testid="customize-message-view-toggle"
              >
                <span>
                  <span class="block font-medium">{$t('ui.settings.layout.customizeTitle')}</span>
                  <span class="block text-sm text-muted-foreground">
                    {$t('ui.settings.layout.customizeDescription')}
                    {#if layoutPreviewEnabled}
                      {$t('ui.settings.layout.customizePreviewNote')}
                    {/if}
                  </span>
                </span>
                <ChevronDown
                  class="h-4 w-4 shrink-0 transition-transform {messageViewCustomizeOpen
                    ? 'rotate-180'
                    : ''}"
                />
              </button>
              {#if messageViewCustomizeOpen}
                <div
                  id="customize-message-view"
                  class="grid grid-cols-1 sm:grid-cols-2 gap-2"
                  role="group"
                  aria-label={$t('ui.settings.layout.quickActions')}
                  data-testid="reader-header-actions-setting"
                >
                  {#each READER_HEADER_ACTIONS as action (action.id)}
                    <label class="flex items-center gap-3">
                      <Checkbox
                        checked={readerHeaderActions.includes(action.id)}
                        onCheckedChange={(checked) =>
                          toggleReaderHeaderAction(action.id, checked === true)}
                        aria-label={$t(`ui.utils.readerHeaderActions.${action.id}`)}
                        data-testid={`reader-header-action-${action.id}`}
                      />
                      <span>{$t(`ui.utils.readerHeaderActions.${action.id}`)}</span>
                    </label>
                  {/each}
                </div>
              {/if}
            </div>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.density.title')}</Card.Title>
          </Card.Header>
          <Card.Content class="space-y-3">
            <ChoiceChips
              name="density"
              label={$t('ui.settings.density.title')}
              bind:value={listDensity}
              onchange={saveDensity}
              options={['compact', 'comfortable', 'power'].map((value) => ({
                value,
                label: $t(`ui.settings.density.${value}`),
              }))}
            />
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.density.help')}
            </p>
            <label class="flex items-center gap-2">
              <Checkbox
                checked={listLabelsEnabled}
                onCheckedChange={(checked) => saveListLabels(checked === true)}
                data-testid="list-labels-toggle"
              />
              <span>{$t('ui.settings.density.labels')}</span>
            </label>
          </Card.Content>
        </Card.Root>

        <!-- Under the message list of a desktop: a phone has no room for it. -->
        {#if !isTauriMobile}
          <Card.Root>
            <Card.Header>
              <Card.Title>{$t('ui.settings.listCounts.title')}</Card.Title>
            </Card.Header>
            <Card.Content class="space-y-3">
              <div class="flex flex-wrap gap-x-5 gap-y-2" data-testid="list-counts-options">
                {#each LIST_COUNTS as id (id)}
                  <label class="flex items-center gap-2">
                    <Checkbox
                      checked={listCounts.includes(id)}
                      onCheckedChange={(checked) => toggleListCount(id, checked === true)}
                      aria-label={$t(`ui.settings.listCounts.${id}`)}
                      data-testid={`list-count-${id}`}
                    />
                    <span>{$t(`ui.settings.listCounts.${id}`)}</span>
                  </label>
                {/each}
              </div>
              <p class="text-sm text-muted-foreground">
                {$t('ui.settings.listCounts.help')}
              </p>
            </Card.Content>
          </Card.Root>
        {/if}

        <!-- A desktop look: the phone apps have their own layout. -->
        {#if !isTauriMobile}
          <Card.Root>
            <Card.Header>
              <Card.Title>{$t('ui.settings.layoutPreview.title')}</Card.Title>
            </Card.Header>
            <Card.Content class="space-y-3">
              <label class="flex items-center gap-3">
                <Checkbox
                  bind:checked={layoutPreviewEnabled}
                  onCheckedChange={saveLayoutPreview}
                  data-testid="layout-preview-toggle"
                />
                <span>{$t('ui.settings.layoutPreview.toggle')}</span>
              </label>
              <p class="text-sm text-muted-foreground">
                {$t('ui.settings.layoutPreview.help')}
              </p>
            </Card.Content>
          </Card.Root>
        {/if}

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.reading.title')}</Card.Title>
          </Card.Header>
          <Card.Content class="space-y-2">
            <Label for="mark-read-select">{$t('ui.settings.reading.markAsRead')}</Label>
            <Select.Root type="single" bind:value={markReadDelay} onValueChange={saveMarkReadDelay}>
              <Select.Trigger id="mark-read-select" class="w-full">
                {markReadOptions.find((option) => option.value === markReadDelay)?.label ||
                  $t('ui.settings.markRead.immediately')}
              </Select.Trigger>
              <Select.Content>
                {#each markReadOptions as option (option.value)}
                  <Select.Item value={option.value}>{option.label}</Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.reading.markAsReadHelp')}
            </p>

            <Label for="reader-advance-select" class="pt-2">
              {$t('ui.settings.reading.advanceLabel')}
            </Label>
            <Select.Root type="single" bind:value={readerAdvance} onValueChange={saveReaderAdvance}>
              <Select.Trigger
                id="reader-advance-select"
                class="w-full"
                data-testid="reader-advance-select"
              >
                {$t(
                  `ui.utils.readerAdvance.${
                    (
                      READER_ADVANCE_OPTIONS.find((option) => option.value === readerAdvance) ||
                      READER_ADVANCE_OPTIONS[0]
                    ).value
                  }`,
                )}
              </Select.Trigger>
              <Select.Content>
                {#each READER_ADVANCE_OPTIONS as option (option.value)}
                  <Select.Item value={option.value}>
                    {$t(`ui.utils.readerAdvance.${option.value}`)}
                  </Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.reading.advanceHelp')}
            </p>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.messageFormat.title')}</Card.Title>
            <Card.Description>{$t('ui.settings.messageFormat.description')}</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-3">
            <div
              class="flex flex-col gap-3"
              role="radiogroup"
              aria-label={$t('ui.settings.messageFormat.title')}
            >
              {#each messageFormatOptions as option (option.value)}
                <label class="flex items-start gap-2">
                  <input
                    type="radio"
                    name="message-format"
                    value={option.value}
                    bind:group={messageFormat}
                    onchange={saveMessageFormat}
                    class="mt-1 accent-primary"
                  />
                  <span>
                    <span class="block">{option.label}</span>
                    <span class="block text-sm text-muted-foreground">{option.description}</span>
                  </span>
                </label>
              {/each}
            </div>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.messageFormat.help')}
            </p>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.compose.title')}</Card.Title>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={composePlainDefault}
                onCheckedChange={saveComposePlainDefault}
              />
              <span>{$t('ui.settings.compose.plainDefault')}</span>
            </label>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.compose.plainDefaultHelp')}
            </p>
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={attachmentReminderEnabled}
                onCheckedChange={saveAttachmentReminder}
              />
              <span>{$t('ui.settings.compose.attachmentReminder')}</span>
            </label>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.compose.attachmentReminderHelp')}
            </p>
            <label class="flex items-center gap-3">
              <Checkbox bind:checked={defaultReplyAll} onCheckedChange={saveDefaultReplyAll} />
              <span>{$t('ui.settings.compose.replyAll')}</span>
            </label>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.compose.replyAllHelp')}
            </p>
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={sendAndArchiveDefault}
                onCheckedChange={saveSendAndArchiveDefault}
              />
              <span>{$t('ui.settings.compose.sendArchive')}</span>
            </label>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.compose.sendArchiveHelp')}
            </p>
            <div class="space-y-2">
              <Label for="undo-send-select">{$t('ui.settings.compose.undoSend')}</Label>
              <Select.Root
                type="single"
                bind:value={undoSendDelay}
                onValueChange={saveUndoSendDelay}
              >
                <Select.Trigger id="undo-send-select" class="w-full">
                  {undoSendDelay === '0'
                    ? $t('ui.settings.compose.undoSendOff')
                    : $t('ui.settings.compose.seconds', { count: Number(undoSendDelay) / 1000 })}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="0">{$t('ui.settings.compose.undoSendOff')}</Select.Item>
                  <Select.Item value="5000">
                    {$t('ui.settings.compose.seconds', { count: 5 })}
                  </Select.Item>
                  <Select.Item value="10000">
                    {$t('ui.settings.compose.seconds', { count: 10 })}
                  </Select.Item>
                  <Select.Item value="30000">
                    {$t('ui.settings.compose.seconds', { count: 30 })}
                  </Select.Item>
                </Select.Content>
              </Select.Root>
              <p class="text-sm text-muted-foreground">
                {$t('ui.settings.compose.undoSendHelp')}
              </p>
            </div>
          </Card.Content>
        </Card.Root>

        <Card.Root id="signature">
          <Card.Header>
            <Card.Title>{$t('ui.settings.signature.title')}</Card.Title>
            <Card.Description>
              {$t('ui.settings.signature.description')}
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox bind:checked={signatureEnabled} onCheckedChange={saveSignatureEnabled} />
              <span>{$t('ui.settings.signature.include')}</span>
            </label>
            <div class="space-y-2">
              <Label for="signature-textarea">{$t('ui.settings.signature.title')}</Label>
              {#key signatureAccount}
                <SignatureEditor
                  html={signatureHtmlValue}
                  text={signatureText}
                  onChange={saveSignatureValue}
                />
              {/key}
            </div>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.font.title')}</Card.Title>
            <Card.Description>
              {$t('ui.settings.font.description')}
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <div class="space-y-2">
              <Label for="font-select">{$t('ui.settings.font.typeface')}</Label>
              <Select.Root type="single" bind:value={fontChoice} onValueChange={() => saveFont()}>
                <Select.Trigger class="w-full" style="font-family: {currentFontFamily}">
                  {availableFonts.find((f) => f.key === fontChoice)?.name ||
                    $t('ui.settings.font.systemDefault')}
                </Select.Trigger>
                <Select.Content>
                  {#each availableFonts as font}
                    <Select.Item value={font.key}>{font.name}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
            {#if fontLoading}
              <p class="text-sm text-fg-link">{$t('ui.settings.font.loading')}</p>
            {/if}
            {#if fontChoice !== 'system'}
              <div class="border border-border p-3" style="font-family: {currentFontFamily}">
                {$t('ui.settings.font.sample')}
                <strong>{$t('ui.settings.font.sampleBold')}</strong>
                {$t('ui.settings.font.sampleRegular')}
                <br />
                <span class="text-sm text-muted-foreground">
                  {$t('ui.settings.font.sampleChars')}
                </span>
              </div>
            {/if}
          </Card.Content>
        </Card.Root>

        {#if supportsBrowserOverrideSetting}
          <Card.Root>
            <Card.Header>
              <Card.Title>{$t('ui.settings.browser.title')}</Card.Title>
              <Card.Description>
                {$t('ui.settings.browser.description')}
              </Card.Description>
            </Card.Header>
            <Card.Content class="space-y-4">
              <div class="space-y-2">
                <Label for="external-browser-override">{$t('ui.settings.browser.label')}</Label>
                <Input
                  id="external-browser-override"
                  bind:value={externalBrowserOverride}
                  placeholder={$t('ui.settings.browser.placeholder')}
                  autocomplete="off"
                  autocapitalize="off"
                  spellcheck={false}
                  onblur={() => saveExternalBrowserOverride()}
                />
              </div>
              <p class="text-sm text-muted-foreground">
                {$t('ui.settings.browser.help')}
              </p>
              <div class="flex flex-wrap gap-2">
                <Button type="button" onclick={() => saveExternalBrowserOverride()}>
                  {$t('ui.settings.common.save')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onclick={() => clearExternalBrowserOverride()}
                  disabled={!externalBrowserOverride.trim()}
                >
                  {$t('ui.settings.browser.clear')}
                </Button>
              </div>
            </Card.Content>
          </Card.Root>
        {/if}
      {/if}

      {#if section === 'privacy'}
        <!-- Default Email App (mailto handler) -->
        <MailtoSettings />
        <BackgroundSettings onToast={(message, type) => toasts?.show?.(message, type)} />

        <!-- App Lock section - above PGP encryption -->
        <AppLockSettings />

        <Card.Root data-testid="notification-privacy">
          <Card.Header>
            <Card.Title>{$t('ui.settings.notificationPreview.title')}</Card.Title>
            <Card.Description>
              {$t('ui.settings.notificationPreview.description')}
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-5">
            {#each previewRows as row (row.id)}
              {@const value = row.value}
              <div class="space-y-2">
                <Label for={`${row.id}-select`}>{row.label}</Label>
                <Select.Root
                  type="single"
                  {value}
                  onValueChange={(next) => {
                    const level = next as NotificationPreview;
                    if (row.id === 'notification_preview_locked') previewLocked = level;
                    else previewUnlocked = level;
                    savePreview(row.id, level, row.label);
                  }}
                >
                  <Select.Trigger id={`${row.id}-select`} class="w-full">
                    {previewOptions.find((option) => option.value === value)?.label}
                  </Select.Trigger>
                  <Select.Content>
                    {#each previewOptions as option (option.value)}
                      <Select.Item value={option.value}>{option.label}</Select.Item>
                    {/each}
                  </Select.Content>
                </Select.Root>
                <p class="text-sm text-muted-foreground">
                  {row.hint}
                  {$t('ui.settings.notificationPreview.looksLike')}
                  <span class="text-foreground" data-testid={`${row.id}-example`}>
                    {previewOptions.find((option) => option.value === value)?.example}
                  </span>
                </p>
              </div>
            {/each}
            {#if appLockOn && previewRank(previewLocked) < previewRank(previewUnlocked)}
              <p class="text-sm text-muted-foreground" data-testid="notification-privacy-mismatch">
                {$t('ui.settings.notificationPreview.mismatch')}
              </p>
            {/if}
            {#if serverDrawnPush}
              <p class="text-sm text-muted-foreground" data-testid="notification-privacy-push-note">
                {$t('ui.settings.notificationPreview.pushNote')}
              </p>
            {/if}
          </Card.Content>
        </Card.Root>

        <RecipientKeysCard onToast={(message, type) => toasts?.show?.(message, type)} />

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.pgp.title')}</Card.Title>
            {#if aliasEmail}
              <Card.Description>
                {$t('ui.settings.pgp.signedInAs')} <strong>{aliasEmail}</strong>
              </Card.Description>
            {/if}
          </Card.Header>
          <Card.Content class="space-y-4">
            <div class="flex items-center justify-between">
              <span class="text-sm text-muted-foreground">{$t('ui.settings.pgp.keysLabel')}</span>
              <div class="flex gap-1">
                <Button variant="ghost" size="sm" onclick={openGenerateKey}>
                  {$t('ui.settings.pgp.createKey')}
                </Button>
                <Button variant="ghost" size="sm" onclick={openNewKey}>
                  {$t('ui.settings.pgp.addKey')}
                </Button>
              </div>
            </div>
            <div class="space-y-2">
              {#if pgpKeys.length === 0}
                <p class="text-sm text-muted-foreground">{$t('ui.settings.pgp.noKeys')}</p>
              {/if}
              {#each pgpKeys as key, index (index)}
                <div class="flex items-center justify-between border border-border p-2">
                  <span class="font-medium">{key.name || $t('ui.settings.pgp.key')}</span>
                  <div class="flex gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      onclick={() => editKey(key)}
                      aria-label={$t('ui.settings.pgp.editKey')}
                      data-tooltip={$t('ui.settings.pgp.editKey')}
                    >
                      <Pencil class="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      onclick={() => requestRemoveKey(key)}
                      aria-label={$t('ui.settings.pgp.removeKey')}
                      data-tooltip={$t('ui.settings.pgp.removeKey')}
                    >
                      <X class="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              {/each}
              {#each missingKeys as other (other.fingerprint)}
                <div
                  class="flex items-center justify-between gap-2 border border-dashed border-border p-2"
                  data-testid="pgp-other-account-key"
                >
                  <span class="min-w-0 break-words text-muted-foreground">
                    {$t('ui.settings.pgp.keyInAccount', {
                      name: other.key.name || $t('ui.settings.pgp.key'),
                      owner: other.account,
                    })}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    class="shrink-0"
                    aria-label={`${$t('ui.settings.pgp.useHereToo')}: ${other.key.name || $t('ui.settings.pgp.key')}`}
                    onclick={() => useKeyHere(other)}
                  >
                    {$t('ui.settings.pgp.useHereToo')}
                  </Button>
                </div>
              {/each}
            </div>
            {#if isTauriDesktop && gpgAvailable}
              <label class="flex items-center gap-3" data-testid="pgp-use-system-gpg">
                <Checkbox bind:checked={useSystemGpg} onCheckedChange={saveUseSystemGpg} />
                <span>{$t('ui.settings.pgp.useSystemGpg')}</span>
              </label>
              <p class="text-sm text-muted-foreground">
                {$t('ui.settings.pgp.useSystemGpgHelp')}
              </p>
            {/if}
            {#if genFormVisible}
              <div class="space-y-3 border border-border p-4" data-testid="pgp-generate-form">
                <p class="text-sm">
                  {$t('ui.settings.pgp.createsKeyFor')}
                  <strong>{aliasEmail || Local.get('email') || ''}</strong>{$t(
                    'ui.settings.pgp.createsKeyForSuffix',
                  )}
                </p>
                <Input
                  type="text"
                  placeholder={$t('ui.settings.pgp.yourNamePlaceholder')}
                  bind:value={genName}
                />
                <Input
                  type="password"
                  placeholder={$t('ui.settings.pgp.passphrasePlaceholder', {
                    count: MIN_PASSPHRASE_LENGTH,
                  })}
                  autocomplete="new-password"
                  bind:value={genPassphrase}
                />
                <Input
                  type="password"
                  placeholder={$t('ui.settings.pgp.repeatPassphrase')}
                  autocomplete="new-password"
                  bind:value={genPassphraseConfirm}
                />
                <div class="flex gap-2">
                  <Button variant="ghost" onclick={cancelGenerateKey}>{$t('common.cancel')}</Button>
                  <Button onclick={generateKey} disabled={generatingKey}>
                    {generatingKey
                      ? $t('ui.settings.pgp.creating')
                      : $t('ui.settings.pgp.createKey')}
                  </Button>
                </div>
                <p class="text-xs text-muted-foreground">
                  {$t('ui.settings.pgp.passphraseHelp')}
                </p>
              </div>
            {/if}
            {#if generatedKey}
              <div class="space-y-2 border border-border p-4" data-testid="pgp-generated-key">
                <p class="text-sm">
                  {$t('ui.settings.pgp.keyCreatedFor')} <strong>{generatedKey.email}</strong>
                </p>
                <p class="font-mono text-xs break-all text-muted-foreground">
                  {generatedKey.fingerprint.replace(/(.{4})/g, '$1 ').trim()}
                </p>
                <div class="flex flex-wrap gap-2">
                  <Button variant="outline" size="sm" onclick={downloadGeneratedPublicKey}>
                    {$t('ui.settings.pgp.downloadPublicKey')}
                  </Button>
                  <Button variant="outline" size="sm" onclick={downloadRevocationCertificate}>
                    {$t('ui.settings.pgp.downloadRevocation')}
                  </Button>
                  <Button variant="ghost" size="sm" onclick={() => (generatedKey = null)}>
                    {$t('ui.settings.common.done')}
                  </Button>
                </div>
                <p class="text-xs text-muted-foreground">
                  {$t('ui.settings.pgp.generatedHelp')}
                </p>
              </div>
            {/if}
            {#if keyFormVisible}
              <div class="space-y-3 border border-border p-4">
                <Input
                  type="text"
                  placeholder={$t('ui.settings.pgp.keyNamePlaceholder')}
                  bind:value={editingKeyName}
                />
                <Textarea
                  rows={6}
                  placeholder={$t('ui.settings.pgp.privateKeyPlaceholder')}
                  bind:value={editingKeyValue}
                />
                <Input
                  type="password"
                  placeholder={$t('ui.settings.pgp.keyPassphrasePlaceholder')}
                  bind:value={editingKeyPassphrase}
                />
                <div class="flex gap-2">
                  <Button variant="ghost" onclick={cancelKeyForm}>{$t('common.cancel')}</Button>
                  <Button onclick={saveKey} disabled={savingKey}>
                    {savingKey ? $t('ui.settings.pgp.saving') : $t('ui.settings.pgp.saveKey')}
                  </Button>
                </div>
                <p class="text-xs text-muted-foreground">
                  {$t('ui.settings.pgp.keyFormHelp')}
                </p>
              </div>
            {/if}
            <Button variant="ghost" onclick={requestClearData}>
              {$t('ui.settings.pgp.clearData')}
            </Button>
            <p class="text-xs text-muted-foreground">
              {$t('ui.settings.pgp.clearDataHelp')}
            </p>
          </Card.Content>
        </Card.Root>

        {@render deviceSyncLink()}

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.privacy.title')}</Card.Title>
            <Card.Description>{$t('ui.settings.privacy.description')}</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={blockRemoteImages}
                onCheckedChange={toggleBlockRemoteImages}
              />
              <span>{$t('ui.settings.privacy.blockImages')}</span>
            </label>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.privacy.blockImagesHelp')}
            </p>
            {#if trustedImageSenders.length > 0}
              <div class="space-y-1">
                <p class="text-sm font-medium">{$t('ui.settings.privacy.trustedSenders')}</p>
                <ul class="space-y-1">
                  {#each trustedImageSenders as sender (sender)}
                    <li class="flex items-center justify-between gap-2 text-sm">
                      <span class="truncate">{sender}</span>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={$t('ui.settings.privacy.untrustSender', { sender })}
                        onclick={() => {
                          trustedImageSenders = untrustImageSender(sender, getAccountId());
                        }}
                        data-tooltip={$t('ui.settings.privacy.untrustSender', { sender })}
                      >
                        <X class="h-4 w-4" />
                      </Button>
                    </li>
                  {/each}
                </ul>
              </div>
            {/if}
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={blockTrackingPixels}
                onCheckedChange={toggleBlockTrackingPixels}
              />
              <span>{$t('ui.settings.privacy.blockPixels')}</span>
            </label>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.privacy.blockPixelsHelp')}
            </p>
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={stripLinkTracking}
                onCheckedChange={toggleStripLinkTracking}
              />
              <span>{$t('ui.settings.privacy.stripLinks')}</span>
            </label>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.privacy.stripLinksHelp')}
            </p>
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={confirmOpenLinks}
                onCheckedChange={toggleConfirmOpenLinks}
                data-testid="confirm-open-links"
              />
              <span>{$t('ui.linkConfirm.setting')}</span>
            </label>
            <p class="text-sm text-muted-foreground">
              {$t('ui.linkConfirm.settingHelp')}
            </p>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.privacy.plainTextHint')}
            </p>
          </Card.Content>
        </Card.Root>

        {#if !onCustomServer}
          {@render spamReportingCard()}
        {/if}
      {/if}

      {#if section === 'server' && customServer}
        {#if $currentAccount}
          <ServersCard
            account={$currentAccount}
            incoming={customServer}
            onToast={(message, type) => toasts?.show?.(message, type)}
          />
          {#if accountSendsThroughOwnServer}
            <IdentitiesCard
              account={$currentAccount}
              onToast={(message, type) => toasts?.show?.(message, type)}
            />
          {/if}
        {/if}

        {@render spamReportingCard()}
      {/if}

      {#if section === 'filters' && (accountCapabilities.filters || onCustomServer)}
        <FiltersSettings
          visible={$active}
          account={activeEmail || Local.get('email') || ''}
          folders={availableFolders.map((path) => ({ path, label: path }))}
          archiveFolder={String(mailboxStore.actions.getArchiveFolderPath() || '')}
          labels={labelsList.map((l: LabelItem) => ({
            keyword: getLabelKey(l) as string,
            name: l.name || (getLabelKey(l) as string),
          }))}
          onToast={(message, type) => toasts?.show?.(message, type)}
        />
      {/if}

      {#if section === 'folders'}
        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.folders.specialTitle')}</Card.Title>
            <Card.Description>
              {$t('ui.settings.folders.specialDescription')}
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <div class="space-y-2">
              <Label for="archive-folder">{$t('ui.settings.folders.archiveLabel')}</Label>
              <Select.Root
                type="single"
                bind:value={archiveFolder}
                onValueChange={() => saveArchiveFolder()}
              >
                <Select.Trigger class="w-full">
                  {archiveFolder ||
                    $t('ui.settings.folders.autoDetect', { folder: $t('folders.archive') })}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="">
                    {$t('ui.settings.folders.autoDetect', { folder: $t('folders.archive') })}
                  </Select.Item>
                  {#each availableFolders as folder}
                    <Select.Item value={folder}>{folder}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
            <div class="space-y-2">
              <Label for="sent-folder">{$t('ui.settings.folders.sentLabel')}</Label>
              <Select.Root
                type="single"
                bind:value={sentFolder}
                onValueChange={() => saveSentFolder()}
              >
                <Select.Trigger class="w-full">
                  {sentFolder ||
                    $t('ui.settings.folders.autoDetect', {
                      folder: $t('ui.settings.folders.sentName'),
                    })}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="">
                    {$t('ui.settings.folders.autoDetect', {
                      folder: $t('ui.settings.folders.sentName'),
                    })}
                  </Select.Item>
                  {#each availableFolders as folder}
                    <Select.Item value={folder}>{folder}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
            <div class="space-y-2">
              <Label for="drafts-folder">{$t('ui.settings.folders.draftsLabel')}</Label>
              <Select.Root
                type="single"
                bind:value={draftsFolder}
                onValueChange={() => saveDraftsFolder()}
              >
                <Select.Trigger class="w-full">
                  {draftsFolder ||
                    $t('ui.settings.folders.autoDetect', { folder: $t('folders.drafts') })}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="">
                    {$t('ui.settings.folders.autoDetect', { folder: $t('folders.drafts') })}
                  </Select.Item>
                  {#each availableFolders as folder}
                    <Select.Item value={folder}>{folder}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
            <div class="space-y-2">
              <Label for="trash-folder">{$t('ui.settings.folders.trashLabel')}</Label>
              <Select.Root
                type="single"
                bind:value={trashFolder}
                onValueChange={() => saveTrashFolder()}
              >
                <Select.Trigger class="w-full">
                  {trashFolder ||
                    $t('ui.settings.folders.autoDetect', { folder: $t('folders.trash') })}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="">
                    {$t('ui.settings.folders.autoDetect', { folder: $t('folders.trash') })}
                  </Select.Item>
                  {#each availableFolders as folder}
                    <Select.Item value={folder}>{folder}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
            <div class="space-y-2">
              <Label for="junk-folder">{$t('ui.settings.folders.spamLabel')}</Label>
              <Select.Root
                type="single"
                bind:value={junkFolder}
                onValueChange={() => saveJunkFolder()}
              >
                <Select.Trigger class="w-full">
                  {junkFolder ||
                    $t('ui.settings.folders.autoDetect', {
                      folder: detectedJunkFolder || $t('folders.spam'),
                    })}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="">
                    {$t('ui.settings.folders.autoDetect', {
                      folder: detectedJunkFolder || $t('folders.spam'),
                    })}
                  </Select.Item>
                  {#each availableFolders as folder}
                    <Select.Item value={folder}>{folder}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.folders.autoDetectHelp')}
            </p>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.folders.yourTitle')}</Card.Title>
            <Card.Description>
              {$t('ui.settings.folders.yourDescription')}
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-2">
            {#if deletableFolders.length}
              {#each deletableFolders as folder (folder.path)}
                <div class="flex items-center justify-between border border-border p-2">
                  <div class="min-w-0">
                    <div class="truncate font-medium">{folder.label}</div>
                    {#if folder.count != null}
                      <div class="text-xs text-muted-foreground">
                        {$t(
                          folder.count === 1
                            ? 'ui.settings.folders.messageCountOne'
                            : 'ui.settings.folders.messageCountMany',
                          { count: folder.count },
                        )}
                      </div>
                    {/if}
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    onclick={() => requestDeleteFolder(folder)}
                    disabled={folderDeleting === folder.path}
                    aria-label={$t('ui.settings.folders.deleteFolder', { name: folder.label })}
                    data-tooltip={$t('ui.settings.folders.deleteFolder', { name: folder.label })}
                  >
                    <X class="h-4 w-4" />
                  </Button>
                </div>
              {/each}
            {:else}
              <p class="text-sm text-muted-foreground">{$t('ui.settings.folders.noCustom')}</p>
            {/if}
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.labels.title')}</Card.Title>
            <Card.Description>{$t('ui.settings.labels.description')}</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <div class="flex items-center justify-between">
              <span class="text-sm text-muted-foreground">{$t('ui.settings.labels.yours')}</span>
              <Button variant="ghost" size="sm" onclick={openCreateLabelModal}>
                {$t('ui.settings.labels.add')}
              </Button>
            </div>
            <div class="space-y-2">
              {#if labelsLoading}
                <p class="text-sm text-muted-foreground">{$t('ui.settings.labels.loading')}</p>
              {:else if labelsList && labelsList.length}
                {#each labelsList as label (getLabelKey(label))}
                  <div class="flex items-center justify-between border border-border p-2">
                    <div class="flex items-center gap-3">
                      <div
                        class="h-4 w-4"
                        style="background: {label.color || 'var(--fg-muted)'}"
                      ></div>
                      <div>
                        <div class="font-medium">{label.name || getLabelKey(label)}</div>
                        <div class="text-xs text-muted-foreground">
                          {$t('ui.settings.labels.keyword')}
                          <code class="bg-muted px-1">{getLabelKey(label)}</code>
                        </div>
                      </div>
                    </div>
                    <div class="flex gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        onclick={() => openEditLabelModal(label)}
                        aria-label={$t('ui.settings.labels.edit')}
                        data-tooltip={$t('ui.settings.labels.edit')}
                      >
                        <Pencil class="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        onclick={() => requestDeleteLabel(label)}
                        disabled={labelsDeleting === getLabelKey(label)}
                        aria-label={$t('ui.settings.labels.delete')}
                        data-tooltip={$t('ui.settings.labels.delete')}
                      >
                        <X class="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                {/each}
              {:else}
                <p class="text-sm text-muted-foreground">{$t('ui.settings.labels.none')}</p>
              {/if}
            </div>
            {#if discoveredLabels.length}
              <div class="space-y-2 pt-2">
                <div class="flex items-center justify-between">
                  <div>
                    <span class="text-sm text-muted-foreground">
                      {$t('ui.settings.labels.foundInMail')}
                    </span>
                    <p class="text-xs text-muted-foreground">
                      {$t('ui.settings.labels.foundInMailHelp')}
                    </p>
                  </div>
                  {#if discoveredLabels.length > 1}
                    <Button
                      variant="ghost"
                      size="sm"
                      onclick={adoptAllDiscoveredLabels}
                      disabled={discoveredAddingAll}
                    >
                      {discoveredAddingAll
                        ? $t('ui.settings.labels.adding')
                        : $t('ui.settings.labels.addAll')}
                    </Button>
                  {/if}
                </div>
                {#each discoveredLabels as label (label.id)}
                  <div
                    class="flex items-center justify-between border border-dashed border-border p-2"
                  >
                    <div class="flex items-center gap-3">
                      <div
                        class="h-4 w-4"
                        style="background: {label.color || 'var(--fg-muted)'}"
                      ></div>
                      <div>
                        <div class="font-medium">{label.id}</div>
                        <div class="text-xs text-muted-foreground">
                          {$t('ui.settings.labels.keyword')}
                          <code class="bg-muted px-1">{label.id}</code>
                        </div>
                      </div>
                    </div>
                    <div class="flex gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        onclick={() => openAdoptLabelModal(label)}
                        disabled={discoveredAddingAll}
                      >
                        {$t('ui.settings.labels.adopt')}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        onclick={() => requestRemoveDiscovered(label)}
                        disabled={discoveredRemoving === label.id || discoveredAddingAll}
                        aria-label={$t('ui.settings.labels.removeFromMessages')}
                        title={$t('ui.settings.labels.removeFromMessages')}
                      >
                        <X class="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                {/each}
              </div>
            {/if}
          </Card.Content>
        </Card.Root>
      {/if}

      {#if section === 'calendar' && accountCapabilities.calendar}
        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.calendar.weekTitle')}</Card.Title>
            <Card.Description>{$t('ui.settings.calendar.weekDescription')}</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={startWeekOnSundayValue}
                onCheckedChange={toggleStartWeekOnSunday}
              />
              <span>{$t('ui.settings.calendar.startSunday')}</span>
            </label>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.calendar.startSundayHelp')}
            </p>
          </Card.Content>
        </Card.Root>
        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.calendar.tasksTitle')}</Card.Title>
            <Card.Description>{$t('ui.settings.calendar.tasksDescription')}</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={hideCompletedTodosValue}
                onCheckedChange={toggleHideCompletedTodos}
              />
              <span>{$t('ui.settings.calendar.hideTodos')}</span>
            </label>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.calendar.hideTodosHelp')}
            </p>
          </Card.Content>
        </Card.Root>
      {/if}

      {#if section === 'search'}
        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.search.indexingTitle')}</Card.Title>
            <Card.Description>
              {$t('ui.settings.search.indexingDescription')}
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox checked={bodyIndexingLocal} onCheckedChange={toggleBodyIndexingOption} />
              <span>{$t('ui.settings.search.indexBodies')}</span>
            </label>
            <p class="text-sm text-muted-foreground">
              {$t('ui.settings.search.indexBodiesHelp')}
              {#if isMemoryConstrained}
                {$t('ui.settings.search.indexBodiesMobileNote')}
              {/if}
            </p>
            <div class="bg-muted p-3 text-sm">
              <div>{$t('ui.settings.search.indexedMessages', { count: indexCountValue || 0 })}</div>
              <div>
                {$t('ui.settings.search.indexSize', {
                  size: Math.round(indexSizeValue / 1024 / 1024) || 0,
                })}
              </div>
            </div>
            <div class="flex gap-2">
              <Button variant="outline" onclick={openRebuildConfirm} disabled={rebuildingIndex}>
                {$t('ui.settings.search.rebuildIndex')}
              </Button>
              <Button variant="ghost" onclick={resetSectionChanges}>
                {$t('ui.settings.common.reset')}
              </Button>
            </div>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.search.healthTitle')}</Card.Title>
            <Card.Description>{$t('ui.settings.search.healthDescription')}</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <div class="p-3 {searchHealth.healthy ? 'bg-state-success/10' : 'bg-state-caution/10'}">
              <div
                class="flex items-center gap-2 font-semibold {searchHealth.healthy
                  ? 'text-state-success'
                  : 'text-state-caution'}"
              >
                {#if searchHealth.healthy}
                  <CheckCircle class="h-4 w-4" />
                  {$t('ui.settings.search.healthy')}
                {:else}
                  <AlertTriangle class="h-4 w-4" />
                  {searchHealth.needsRebuild
                    ? $t('ui.settings.search.needsRebuild')
                    : $t('ui.settings.search.partial')}
                {/if}
              </div>
              <div class="mt-2 text-sm text-muted-foreground">
                <div>
                  {$t('ui.settings.search.messagesInCache', {
                    count: searchHealth.messagesCount || 0,
                  })}
                </div>
                <div>
                  {$t('ui.settings.search.messagesIndexed', {
                    count: searchHealth.indexCount || 0,
                  })}
                </div>
                {#if searchHealth.divergence > 0}
                  <div>
                    {$t('ui.settings.search.missingFromIndex', { count: searchHealth.divergence })}
                  </div>
                {/if}
                {#if lastHealthCheck}
                  <div>
                    {$t('ui.settings.search.lastChecked', {
                      time: lastHealthCheck.toLocaleTimeString(),
                    })}
                  </div>
                {/if}
              </div>
            </div>
            <div class="flex gap-2">
              <Button variant="outline" onclick={runHealthCheck} disabled={checkingHealth}>
                {checkingHealth
                  ? $t('ui.settings.search.checking')
                  : $t('ui.settings.search.checkHealth')}
              </Button>
              {#if searchHealth.needsRebuild || searchHealth.divergence > 0}
                <Button
                  variant="outline"
                  onclick={runRebuildFromCache}
                  disabled={rebuildingFromCache}
                >
                  {rebuildingFromCache
                    ? $t('ui.settings.search.rebuilding')
                    : $t('ui.settings.search.rebuildFromCache')}
                </Button>
              {/if}
            </div>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.savedSearches.title')}</Card.Title>
            <Card.Description>{$t('ui.settings.savedSearches.description')}</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <div class="space-y-3">
              <div class="space-y-2">
                <Label for="search-name">{$t('ui.settings.savedSearches.name')}</Label>
                <Input
                  id="search-name"
                  placeholder={$t('ui.settings.savedSearches.namePlaceholder')}
                  bind:value={newSavedSearchName}
                />
              </div>
              <div class="space-y-2">
                <Label for="search-query">{$t('ui.settings.savedSearches.query')}</Label>
                <Input
                  id="search-query"
                  placeholder={$t('ui.settings.savedSearches.queryPlaceholder')}
                  bind:value={newSavedSearchQuery}
                />
              </div>
              <div class="flex gap-2">
                <Button variant="outline" onclick={saveSavedSearch} disabled={savingSearch}>
                  {savingSearch
                    ? $t('ui.settings.savedSearches.saving')
                    : $t('ui.settings.savedSearches.save')}
                </Button>
                <Button
                  variant="ghost"
                  onclick={() => {
                    newSavedSearchName = '';
                    newSavedSearchQuery = '';
                  }}
                >
                  {$t('ui.settings.common.clear')}
                </Button>
              </div>
            </div>
            {#if savedSearches && savedSearches.length}
              <div class="space-y-2">
                {#each savedSearches as saved}
                  <div class="flex items-center justify-between border border-border p-2">
                    <div>
                      <div class="font-medium">{saved.name}</div>
                      <div class="text-xs text-muted-foreground">{saved.query}</div>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onclick={() => deleteSavedSearch(saved.name)}
                      disabled={deletingSearch === saved.name}
                    >
                      {deletingSearch === saved.name ? '...' : $t('actions.delete')}
                    </Button>
                  </div>
                {/each}
              </div>
            {:else}
              <p class="text-sm text-muted-foreground">{$t('ui.settings.savedSearches.none')}</p>
            {/if}
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <div class="flex items-center justify-between">
              <Card.Title>{$t('ui.settings.searchOperators.title')}</Card.Title>
              <Button variant="ghost" size="sm" onclick={() => (showOperators = !showOperators)}>
                {showOperators
                  ? $t('ui.settings.searchOperators.hide')
                  : $t('ui.settings.searchOperators.show')}
              </Button>
            </div>
            <Card.Description>{$t('ui.settings.searchOperators.description')}</Card.Description>
          </Card.Header>
          {#if showOperators}
            <Card.Content>
              <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {#each operatorHelp as op}
                  <div class="border border-border bg-muted/50 p-2">
                    <code class="rounded bg-muted px-1 text-sm">{op.label}</code>
                    <div class="mt-1 text-xs text-muted-foreground">{op.note}</div>
                  </div>
                {/each}
              </div>
            </Card.Content>
          {/if}
        </Card.Root>
      {/if}

      {#if section === 'ai' && ($currentAccount || aliasEmail)}
        <AiAssistantSettings
          account={$currentAccount || aliasEmail}
          onToast={(message, type) => toasts?.show?.(message, type)}
        />
      {/if}

      {#if templatesOpened}
        <div class={section === 'templates' ? 'space-y-6' : 'hidden'}>
          <TemplatesSettings
            account={$currentAccount || aliasEmail}
            onToast={(message, type) => toasts?.show?.(message, type)}
          />
        </div>
      {/if}

      {#if section === 'backup'}
        <MailTransferCard
          account={$currentAccount || aliasEmail}
          folders={($foldersStore || []).map((f) => f.path).filter(Boolean)}
          onImported={() => {
            loadFolders?.();
            mailboxStore.actions.loadMessages?.({ preferCache: false });
          }}
        />
      {/if}

      {#if section === 'advanced'}
        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.advanced.dbTitle')}</Card.Title>
            <Card.Description>{$t('ui.settings.advanced.dbDescription')}</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-2 text-sm">
            <div>
              <strong>{$t('ui.settings.advanced.dbVersion')}</strong>
              {databaseVersion || '—'}
            </div>
            <div>
              <strong>{$t('ui.settings.advanced.totalRecords')}</strong>
              {databaseRecordCount || 0}
            </div>
            <div>
              <strong>{$t('ui.settings.advanced.queuedActions')}</strong>
              {syncPendingValue || 0}
            </div>
          </Card.Content>
        </Card.Root>

        {#if accountCapabilities.quota}
          <Card.Root>
            <Card.Header>
              <Card.Title>{$t('ui.settings.advanced.mailboxStorageTitle')}</Card.Title>
              <Card.Description>
                {onCustomServer
                  ? $t('ui.settings.advanced.mailboxStorageCustom')
                  : $t('ui.settings.advanced.mailboxStorageAlias')}
              </Card.Description>
            </Card.Header>
            <Card.Content class="space-y-4">
              {#if storageTotalValue > 0}
                <div class="space-y-2 text-sm">
                  <div>
                    <strong>{$t('ui.settings.advanced.used')}</strong>
                    {formatStorageValue(storageUsedValue)} / {formatStorageValue(storageTotalValue)} ({storagePercentValue()}%)
                  </div>
                  <div>
                    <strong>{$t('ui.settings.advanced.available')}</strong>
                    {formatStorageValue(storageTotalValue - storageUsedValue)}
                  </div>
                </div>
                <div class="h-2 w-full overflow-hidden bg-secondary">
                  <div
                    class="h-full bg-primary transition-all"
                    style="width: {storagePercentValue()}%"
                  ></div>
                </div>
                {#if storagePercentValue() > 90}
                  <Alert.Root variant="destructive">
                    <AlertTriangle class="h-4 w-4" />
                    <!-- App Store and Google Play builds may not suggest buying more. -->
                    <Alert.Description>
                      {hidePurchaseLinks || !accountCapabilities.storagePlan
                        ? $t('ui.settings.advanced.storageFull')
                        : $t('ui.settings.advanced.storageFullUpgrade')}
                    </Alert.Description>
                  </Alert.Root>
                {/if}
              {:else}
                <p class="text-sm text-muted-foreground">
                  {onCustomServer
                    ? $t('ui.settings.advanced.noStorageLimit')
                    : $t('ui.settings.advanced.storageUnavailable')}
                </p>
              {/if}
            </Card.Content>
          </Card.Root>
        {/if}

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.advanced.localCacheTitle')}</Card.Title>
            <Card.Description>{$t('ui.settings.advanced.localCacheDescription')}</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            {#if loadingCacheStats}
              <p class="text-sm text-muted-foreground">{$t('ui.settings.advanced.loadingStats')}</p>
            {:else if storageInfo}
              <div class="space-y-2 text-sm">
                <div>
                  <strong>{$t('ui.settings.advanced.cacheUsage')}</strong>
                  {storageInfo.usageFormatted || '—'} / {storageInfo.quotaFormatted || '—'} ({(
                    storageInfo.percentage as number
                  )?.toFixed(1) || 0}%)
                </div>
              </div>
              <div class="h-2 w-full overflow-hidden bg-secondary">
                <div
                  class="h-full bg-primary transition-all"
                  style="width: {(storageInfo.percentage as number) || 0}%"
                ></div>
              </div>
            {:else}
              <p class="text-sm text-muted-foreground">
                {$t('ui.settings.advanced.cacheUnavailable')}
              </p>
            {/if}
            <Button variant="outline" onclick={loadCacheStatistics} disabled={loadingCacheStats}>
              {loadingCacheStats
                ? $t('ui.settings.advanced.loading')
                : $t('ui.settings.advanced.refreshStats')}
            </Button>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.advanced.perfTitle')}</Card.Title>
            <Card.Description>{$t('ui.settings.advanced.perfDescription')}</Card.Description>
          </Card.Header>
          <Card.Content>
            <label class="flex items-center gap-3">
              <Checkbox checked={debugPerfEnabled} onCheckedChange={togglePerfLogging} />
              <span>{$t('ui.settings.advanced.perfToggle')}</span>
            </label>
            <p class="mt-2 text-sm text-muted-foreground">
              {$t('ui.settings.advanced.perfHelp')}
            </p>
          </Card.Content>
        </Card.Root>

        <Card.Root class="border-destructive">
          <Card.Header>
            <Card.Title class="text-destructive">
              {$t('ui.settings.advanced.dangerTitle')}
            </Card.Title>
            <Card.Description>
              {$t('ui.settings.advanced.dangerDescription')}
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <div>
              <Button variant="outline" onclick={clearCacheAndReload} disabled={clearingCache}>
                {clearingCache
                  ? $t('ui.settings.advanced.clearing')
                  : $t('ui.settings.advanced.clearCache')}
              </Button>
              <p class="mt-1 text-xs text-muted-foreground">
                {$t('ui.settings.advanced.clearCacheHelp')}
              </p>
            </div>
            <div>
              <Button variant="destructive" onclick={requestForceReset} disabled={resettingStorage}>
                {resettingStorage
                  ? $t('ui.settings.advanced.resetting')
                  : $t('ui.settings.advanced.completeReset')}
              </Button>
              <p class="mt-1 text-xs text-muted-foreground">
                <strong>{$t('ui.settings.advanced.warning')}</strong>
                {$t('ui.settings.advanced.completeResetHelp')}
              </p>
            </div>
          </Card.Content>
        </Card.Root>
      {/if}

      {#if section === 'shortcuts'}
        {#if isTauriDesktop}
          <GlobalShortcutSettings onToast={(message, type) => toasts?.show?.(message, type)} />
        {/if}
        <!-- Shown on every screen size: a link to #shortcuts on a phone (or a
             phone with a keyboard) showed an empty page. -->
        <Card.Root>
          <Card.Header class="flex flex-row items-start justify-between gap-4">
            <div>
              <Card.Title>{$t('ui.settings.shortcuts.title')}</Card.Title>
              <Card.Description>
                {$t('ui.settings.shortcuts.description')}
              </Card.Description>
            </div>
            <Button variant="outline" size="sm" onclick={resetShortcuts}>
              {$t('ui.settings.shortcuts.resetToDefaults')}
            </Button>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={tooltipShortcutsEnabled}
                onCheckedChange={saveTooltipShortcuts}
                data-testid="tooltip-shortcuts-toggle"
              />
              <span>{$t('ui.settings.shortcuts.showInTooltips')}</span>
            </label>
            <div class="max-h-[600px] overflow-y-auto border border-border">
              <div
                class="sticky top-0 grid grid-cols-[1fr_auto] gap-4 border-b border-border bg-muted p-3 font-semibold"
              >
                <span>{$t('ui.settings.shortcuts.action')}</span>
                <span>{$t('ui.settings.shortcuts.shortcut')}</span>
              </div>
              {#each shortcutsList as shortcut}
                <div
                  class="grid grid-cols-[1fr_auto] items-center gap-4 border-b border-border p-3 last:border-b-0"
                >
                  <span>{shortcutLabel(shortcut, $t)}</span>
                  {#if capturingKey === shortcut.originalKey}
                    <div class="flex items-center gap-2">
                      <code class="animate-pulse bg-muted px-2 py-1 text-sm">
                        {$t('ui.settings.shortcuts.pressKey')}
                      </code>
                      <Button variant="ghost" size="sm" onclick={cancelRebind}>
                        {$t('common.cancel')}
                      </Button>
                    </div>
                  {:else}
                    <div class="flex items-center gap-2">
                      <code class="bg-muted px-2 py-1 text-sm">
                        {formatKey(shortcut.key || shortcut.keys || shortcut.originalKey) || '—'}
                      </code>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={capturingKey !== null}
                        onclick={() => startRebind(shortcut)}
                      >
                        {$t('ui.settings.common.edit')}
                      </Button>
                    </div>
                  {/if}
                </div>
              {/each}
            </div>
          </Card.Content>
        </Card.Root>
      {/if}

      {#if section === 'help'}
        <Card.Root>
          <Card.Header>
            <Card.Title>
              {isTauriDesktop
                ? $t('ui.settings.desktop.titleInstalled')
                : $t('ui.settings.desktop.titleDownload')}
            </Card.Title>
            <Card.Description>
              {#if isTauriDesktop}
                {$t('ui.settings.desktop.installedDescription')}
              {:else}
                {$t('ui.settings.desktop.downloadDescription')}
              {/if}
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-3">
            {#if desktopLoading}
              <div class="text-sm text-muted-foreground">{$t('ui.settings.desktop.loading')}</div>
            {:else if desktopError || !desktopRelease}
              <div class="space-y-2 text-sm">
                <div class="text-muted-foreground">{$t('ui.settings.desktop.detectFailed')}</div>
                <Button
                  variant="outline"
                  href={DESKTOP_RELEASES_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink class="mr-2 h-4 w-4" />
                  {$t('ui.settings.desktop.viewAll')}
                </Button>
              </div>
            {:else}
              {#each desktopAssets as asset (asset.name)}
                <Button
                  href={asset.url}
                  download={asset.name}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Download class="mr-2 h-4 w-4" />
                  {$t('ui.settings.desktop.downloadFor', {
                    platform: asset.label ?? $t('ui.settings.desktop.yourPlatform'),
                  })}
                </Button>
                <div class="text-xs text-muted-foreground">
                  {$t('ui.settings.desktop.version', { version: desktopRelease.version })}
                  {#if asset.size}
                    · {formatAssetSize(asset.size)}
                  {/if}
                  · {asset.format.toUpperCase()}
                </div>
              {:else}
                <div class="text-sm text-muted-foreground">
                  {$t('ui.settings.desktop.noInstaller')}
                </div>
              {/each}

              {#if desktopPlatform?.os === 'mac'}
                <p class="text-xs text-muted-foreground">
                  {$t('ui.settings.desktop.macHelp')}
                </p>
              {:else if desktopPlatform?.os === 'windows'}
                <p class="text-xs text-muted-foreground">
                  {$t('ui.settings.desktop.windowsHelp')}
                </p>
              {:else if desktopPlatform?.os === 'linux'}
                <p class="text-xs text-muted-foreground">
                  {$t('ui.settings.desktop.linuxHelpStart')}<code>chmod +x</code>{$t(
                    'ui.settings.desktop.linuxHelpMiddle',
                  )}
                  <code>.deb</code>
                  / <code>.rpm</code>
                  {$t('ui.settings.desktop.linuxHelpEnd')}
                </p>
              {/if}

              <button
                type="button"
                class="flex items-center gap-1 text-xs text-fg-link hover:underline"
                onclick={() => (otherPlatformsOpen = !otherPlatformsOpen)}
                aria-expanded={otherPlatformsOpen}
              >
                <ChevronDown
                  class="h-3 w-3 transition-transform {otherPlatformsOpen ? 'rotate-180' : ''}"
                />
                {otherPlatformsOpen
                  ? $t('ui.settings.desktop.hideOther')
                  : $t('ui.settings.desktop.other')}
              </button>

              {#if otherPlatformsOpen}
                <div class="space-y-3 border-t border-border pt-3">
                  {#each [{ key: 'mac', label: 'macOS' }, { key: 'windows', label: 'Windows' }, { key: 'linux', label: 'Linux' }] as group (group.key)}
                    {@const entries = desktopAssetGroups[group.key as 'mac' | 'windows' | 'linux']}
                    {#if entries.length > 0}
                      <div>
                        <div class="mb-1 text-xs font-semibold uppercase text-muted-foreground">
                          {group.label}
                        </div>
                        <ul class="space-y-1 text-sm">
                          {#each entries as asset (asset.name)}
                            <li>
                              <a
                                href={asset.url}
                                download={asset.name}
                                target="_blank"
                                rel="noopener noreferrer"
                                class="text-fg-link hover:underline"
                              >
                                {asset.name}
                              </a>
                              {#if asset.size}
                                <span class="text-xs text-muted-foreground">
                                  ({formatAssetSize(asset.size)})
                                </span>
                              {/if}
                            </li>
                          {/each}
                        </ul>
                      </div>
                    {/if}
                  {/each}
                  <div class="pt-1 text-xs">
                    <a
                      href={desktopRelease.htmlUrl || DESKTOP_RELEASES_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      class="text-fg-link hover:underline"
                    >
                      {$t('ui.settings.desktop.releaseNotes')}
                    </a>
                  </div>
                </div>
              {/if}
            {/if}
          </Card.Content>
        </Card.Root>

        {@render deviceSyncLink()}

        {#if !isTerminalClient()}
          <Card.Root>
            <Card.Header>
              <Card.Title>{$t('firstRun.tour')}</Card.Title>
              <Card.Description>{$t('firstRun.helpText')}</Card.Description>
            </Card.Header>
            <Card.Content>
              <Button variant="outline" onclick={startTour} data-testid="replay-tour">
                {$t('firstRun.takeTour')}
              </Button>
            </Card.Content>
          </Card.Root>
        {/if}

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.feedback.title')}</Card.Title>
            <Card.Description>{$t('ui.settings.feedback.description')}</Card.Description>
          </Card.Header>
          <Card.Content>
            <Button onclick={() => (feedbackModalOpen = true)}>
              <MessageSquare class="mr-2 h-4 w-4" />
              {$t('ui.settings.feedback.title')}
            </Button>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.docs.title')}</Card.Title>
            <Card.Description>
              {$t('ui.settings.docs.description')}
            </Card.Description>
          </Card.Header>
          <Card.Content>
            <ul class="list-inside list-disc space-y-1 text-sm">
              <li>
                <a
                  href="https://forwardemail.net/faq"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-fg-link hover:underline"
                >
                  {$t('ui.settings.docs.faq')}
                </a>
              </li>
              <li>
                <a
                  href="https://forwardemail.net/guides"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-fg-link hover:underline"
                >
                  {$t('ui.settings.docs.guides')}
                </a>
              </li>
              <li>
                <a
                  href="https://forwardemail.net/help"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-fg-link hover:underline"
                >
                  {$t('ui.settings.docs.help')}
                </a>
              </li>
              <li>
                <a
                  href="https://forwardemail.net/email-api"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-fg-link hover:underline"
                >
                  {$t('ui.settings.docs.api')}
                </a>
              </li>
              <li>
                <a
                  href="https://forwardemail.net/privacy"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-fg-link hover:underline"
                >
                  {$t('ui.settings.docs.privacy')}
                </a>
              </li>
            </ul>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.community.title')}</Card.Title>
            <Card.Description>{$t('ui.settings.community.description')}</Card.Description>
          </Card.Header>
          <Card.Content>
            <ul class="list-inside list-disc space-y-1 text-sm">
              <li>
                <a
                  href="https://github.com/forwardemail"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-fg-link hover:underline"
                >
                  GitHub
                </a>
              </li>
              <li>
                <a
                  href="https://matrix.to/#/#forward-email:matrix.org"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-fg-link hover:underline"
                >
                  {$t('ui.settings.community.matrix')}
                </a>
              </li>
              <li>
                <a
                  href="https://x.com/fwdemail"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-fg-link hover:underline"
                >
                  X (Twitter)
                </a>
              </li>
            </ul>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('ui.settings.version.title')}</Card.Title>
          </Card.Header>
          <Card.Content class="text-sm space-y-2">
            <div><strong>{$t('ui.settings.version.app')}</strong> {appVersion}</div>
            <div><strong>{$t('ui.settings.version.schema')}</strong> v{databaseVersion}</div>
            <div class="pt-2">
              <Button
                variant="outline"
                size="sm"
                disabled={checkingForUpdates}
                onclick={handleCheckForUpdates}
              >
                {checkingForUpdates ? $t('common.checking') : $t('ui.settings.version.check')}
              </Button>
              {#if updateCheckResult}
                <span class="ml-2 text-xs text-muted-foreground">{updateCheckResult}</span>
              {/if}
            </div>
            <!--
              The diagnostics page is otherwise only reachable from the About
              dialog, which opens from a native menu event and so does not
              exist on mobile. Without this there is no way to reach it on a
              phone, which is where it is needed most.
            -->
            <div class="pt-2">
              <button
                type="button"
                class="text-fg-link hover:underline"
                onclick={() => {
                  globalThis.history.pushState(
                    { route: 'diagnostics', fromApp: true },
                    '',
                    '/mailbox/diagnostics',
                  );
                  globalThis.dispatchEvent(new PopStateEvent('popstate'));
                }}
              >
                {$t('ui.settings.version.diagnostics')}
              </button>
            </div>
          </Card.Content>
        </Card.Root>
      {/if}
    </div>
  </div>
</div>

{#if pairingScannerOpen}
  <ScanPairingCode
    onCancel={() => (pairingScannerOpen = false)}
    onDone={(result) => {
      pairingScannerOpen = false;
      // Deliberately NOT location.reload(). A hard reload straight after the
      // credential writes froze the app on iOS (tao stopped processing input
      // after the custom-scheme reload) and can race WKWebView's lazy
      // localStorage persistence, landing a freshly paired phone on the login
      // screen. Normal sign-in and account switching never reload either;
      // pairing uses the same in-app paths.
      if (result.account) {
        const account = result.account;
        // Signed in with the credentials in the code: register this device
        // for the account again rather than trust the registration stored
        // before (the switch syncs push, unless the account is already
        // active)
        void import('../utils/push-notifications.js')
          .then(({ refreshAccountPushOnNextSync, syncPushNotifications }) => {
            refreshAccountPushOnNextSync(account);
            return syncPushNotifications();
          })
          .catch(() => {});
        void switchAccount(account);
        globalThis.history.pushState({}, '', '/mailbox');
        globalThis.dispatchEvent(new PopStateEvent('popstate'));
      } else {
        // Same-account import: keys and settings changed in place.
        refreshSyncWorkerPgpKeys();
        localSettingsVersion.update((n) => n + 1);
      }
    }}
  />
{/if}

<LabelModal
  visible={labelModalVisible}
  mode={labelModalMode}
  keyword={labelModalKeyword}
  bind:name={labelModalName}
  bind:color={labelModalColor}
  palette={labelPalette}
  error={labelModalError}
  saving={labelModalSaving}
  onClose={closeLabelModal}
  onSave={saveLabelModal}
  onClearError={clearLabelModalError}
/>

<ConfirmRemoveDialog
  bind:open={confirmingRemoval}
  title={removal.action}
  consequence={removal.question}
  note=""
  confirmLabel={removal.action}
  onConfirm={() => removal.run()}
/>

<Dialog.Root bind:open={pgpClearConfirmVisible}>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>{$t('ui.settings.pgp.clearConfirmTitle')}</Dialog.Title>
      <Dialog.Description>
        {$t('ui.settings.pgp.clearConfirmDescription')}
      </Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (pgpClearConfirmVisible = false)}>
        {$t('common.cancel')}
      </Button>
      <Button variant="destructive" onclick={clearData}>{$t('ui.settings.pgp.removeKeys')}</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={rebuildConfirmVisible}>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>{$t('ui.settings.search.rebuildConfirmTitle')}</Dialog.Title>
      <Dialog.Description>
        {$t('ui.settings.search.rebuildConfirmDescription')}
      </Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="ghost" onclick={closeRebuildConfirm}>{$t('common.cancel')}</Button>
      <Button onclick={confirmRebuildIndex} disabled={rebuildingIndex}>
        {$t('ui.settings.search.rebuild')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

{#if feedbackModalOpen}
  <FeedbackModal onClose={() => (feedbackModalOpen = false)} />
{/if}
