<script lang="ts">
  import { titlebarOverlay } from '../utils/titlebar';
  import { onMount, onDestroy, tick } from 'svelte';
  import { readable, type Readable, type Unsubscriber } from 'svelte/store';
  import { Local, clearAccountPgpData } from '../utils/storage';
  import { keyboardShortcuts } from '../utils/keyboard-shortcuts';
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
  import SignatureEditor from './components/SignatureEditor.svelte';
  import RecipientKeysCard from './components/RecipientKeysCard.svelte';
  import { forceDeleteAllDatabases } from '../utils/db-recovery.js';
  import { closeDatabase, terminateDbWorker } from '../utils/db-worker-client.js';
  import { deactivateDemoMode, isDemoBlockedError } from '../utils/demo-mode.js';
  import { refreshSyncWorkerPgpKeys, unlockPgpKey } from '../utils/sync-worker-client.js';
  import { initPerfObservers } from '../utils/perf-logger.ts';
  import {
    mailService,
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
  import * as Card from '$lib/components/ui/card';
  import * as Alert from '$lib/components/ui/alert';
  import * as Select from '$lib/components/ui/select';
  import * as Dialog from '$lib/components/ui/dialog';
  import * as Tabs from '$lib/components/ui/tabs';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import { Separator } from '$lib/components/ui/separator';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import Plus from '@lucide/svelte/icons/plus';
  import Info from '@lucide/svelte/icons/info';
  import User from '@lucide/svelte/icons/user';
  import Pencil from '@lucide/svelte/icons/pencil';
  import QrCodeIcon from '@lucide/svelte/icons/qr-code';
  import X from '@lucide/svelte/icons/x';
  import { readTrustedImageSenders, untrustImageSender } from '../utils/remote-image-trust';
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
    resolveAssetForPlatform,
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
    localSettingsVersion,
    getSettingDefinition,
    SETTING_SCOPES,
    settingsActions,
  } from '../stores/settingsStore';
  import { t } from '../utils/i18n';
  import LanguagePicker from './components/LanguagePicker.svelte';
  import type { MessageFormat, NotificationPreview } from '../stores/settingsRegistry';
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
    show?: (message: string, type?: string) => void;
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
  let composePlainDefault = $state(false);
  let attachmentReminderEnabled = $state(false);
  let layoutPreviewEnabled = $state(false);
  let tooltipShortcutsEnabled = $state(true);
  let defaultReplyAll = $state(false);
  let sendAndArchiveDefault = $state(false);
  let signatureEnabled = $state(false);
  let signatureText = $state('');
  let signatureHtmlValue = $state('');
  let signatureSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let undoSendDelay = $state('0');
  let markReadDelay = $state('0');
  let readerAdvance = $state<string>(DEFAULT_READER_ADVANCE);
  let readerHeaderActions = $state<ReaderHeaderAction[]>([...DEFAULT_READER_HEADER_ACTIONS]);
  let messageViewCustomizeOpen = $state(false);
  let archiveFolder = $state('');
  let sentFolder = $state('');
  let draftsFolder = $state('');
  let trashFolder = $state('');
  let junkFolder = $state('');
  // The folder Auto-detect resolves to, so the picker and copy can name it.
  let detectedJunkFolder = $state<string | null>(null);
  const junkFolderLabel = $derived(junkFolder || detectedJunkFolder || 'Spam');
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
  let messageFormat = $state<MessageFormat>('html');
  const messageFormatOptions: { value: MessageFormat; label: string; description: string }[] = [
    {
      value: 'html',
      label: 'Formatted (Recommended)',
      description:
        'Show emails as the sender designed them. Emails sent as plain text are shown as plain text.',
    },
    {
      value: 'text-first',
      label: 'Plain text when available',
      description:
        "Show the sender's plain-text version when the email includes one, and the formatted email otherwise.",
    },
    {
      value: 'text',
      label: 'Plain text only',
      description:
        'Always show plain text. Formatting, styles, images and remote content are never loaded; links still work. Emails without a plain-text version are converted.',
    },
  ];
  // Notification privacy (Privacy & Security): what a new-mail alert shows.
  let previewUnlocked = $state<NotificationPreview>('sender_subject');
  let previewLocked = $state<NotificationPreview>('none');
  let appLockOn = $state(false);
  // FCM and APNs alerts for a closed app are drawn by the system from the
  // server's push, so this setting cannot change them.
  let serverDrawnPush = $state(false);
  const previewOptions: { value: NotificationPreview; label: string; example: string }[] = [
    {
      value: 'full',
      label: 'Sender, subject and preview',
      example: 'Alex Rivera · Lunch on Friday? · Are you free at noon…',
    },
    {
      value: 'sender_subject',
      label: 'Sender and subject',
      example: 'Alex Rivera · Lunch on Friday?',
    },
    { value: 'sender', label: 'Sender only', example: 'Alex Rivera' },
    { value: 'none', label: 'Nothing, just "New email"', example: 'New email' },
  ];
  const previewRows = $derived([
    {
      id: 'notification_preview_unlocked',
      label: 'While unlocked',
      value: previewUnlocked,
      hint: appLockOn
        ? 'When the app is open and unlocked.'
        : 'Applies to every notification, because App Lock is off.',
    },
    {
      id: 'notification_preview_locked',
      label: 'While locked',
      value: previewLocked,
      hint: appLockOn
        ? 'When App Lock has locked the app, or the app is closed.'
        : 'Takes effect when you turn on App Lock above.',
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
      toasts?.show?.(`${label}: ${option?.label || value}`, 'success');
    } catch (err) {
      showMutationError(err, 'Failed to update notification privacy');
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
    { label: string; key?: string; keys?: string[]; originalKey?: string }[]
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
    if (!def) return { label: 'Unclassified', variant: 'device' };
    if (def.scope === SETTING_SCOPES.ACCOUNT) {
      return { label: 'Synced', variant: 'account' };
    }
    if (def.scope === SETTING_SCOPES.DEVICE) {
      return { label: 'Device only', variant: 'device' };
    }
    const isOverridden = Boolean(hybridOverrides?.[id]);
    return isOverridden
      ? { label: 'Device override', variant: 'device' }
      : { label: 'Synced default', variant: 'account' };
  };

  const getScopeTooltip = (id: string) => {
    const def = getSettingDefinition(id);
    if (!def) return 'Scope not classified yet.';
    if (def.scope === SETTING_SCOPES.ACCOUNT) {
      return 'Synced: stored with your account and available on your other devices.';
    }
    if (def.scope === SETTING_SCOPES.DEVICE) {
      return 'Device only: stored on this device and not synced.';
    }
    if (def.scope === SETTING_SCOPES.HYBRID) {
      return hybridOverrides?.[id]
        ? 'Device override: this device uses a local value instead of the synced default.'
        : 'Synced default: saved with your account unless you override it on this device.';
    }
    return 'Scope not classified yet.';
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
  let desktopPrimaryAsset = $state<any>(null);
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
        desktopPrimaryAsset = resolveAssetForPlatform(rel.assets, plat);
      } catch (err) {
        desktopError = err instanceof Error ? err.message : 'Failed to fetch the latest release';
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
          updateCheckResult = `You're on the latest version (v${result.currentVersion || result.latestVersion})`;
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
            updateCheckResult = `Update available: v${result.version}. Downloading…`;
            try {
              await downloadAndInstall(result, ({ downloaded, contentLength }) => {
                if (contentLength) {
                  const pct = Math.floor((downloaded / contentLength) * 100);
                  updateCheckResult = `Downloading v${result.version}… ${pct}%`;
                }
              });
              updateCheckResult = `Update v${result.version} installed. Restarting…`;
            } catch (err) {
              // updater-bridge throws friendly messages (e.g. the "move to
              // Applications" guidance for a bad install location).
              updateCheckResult = err instanceof Error ? err.message : 'Update failed to install';
            }
          } else if (installedVersion) {
            updateCheckResult = `You're on the latest version (v${installedVersion})`;
          } else {
            updateCheckResult = "You're on the latest version";
          }
        } catch {
          updateCheckResult = 'Could not check for updates';
        }
      }
    } catch {
      updateCheckResult = 'Could not check for updates';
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
  const operatorHelp = [
    { label: 'from:alice', note: 'Filter sender' },
    { label: 'to:bob', note: 'Filter recipient (to/cc/bcc)' },
    { label: 'subject:invoice', note: 'Subject contains' },
    { label: 'has:attachment', note: 'Only messages with attachments' },
    { label: 'is:unread', note: 'Unread only (is:read also works)' },
    { label: 'label:work', note: 'Filter by label' },
    { label: 'in:all', note: 'Search across folders' },
    { label: 'before:2024-01-01', note: 'Date filters (after/on supported)' },
    { label: 'size:>5MB', note: 'Size filters (>, <, >=, <=)' },
    { label: '"exact phrase"', note: 'Quotes for phrase search' },
    { label: '(from:alice AND has:attachment)', note: 'Use AND/OR/NOT and parentheses' },
  ];

  let feedbackModalOpen = $state(false);

  const allSections = [
    { id: 'general', label: 'General' },
    { id: 'server', label: 'Servers' },
    { id: 'appearance', label: 'Appearance' },
    { id: 'privacy', label: 'Privacy & Security' },
    { id: 'folders', label: 'Folders & Labels' },
    { id: 'filters', label: 'Filters' },
    { id: 'calendar', label: 'Calendar' },
    { id: 'search', label: 'Search' },
    { id: 'ai', label: 'AI Assistant' },
    { id: 'advanced', label: 'Advanced' },
    { id: 'shortcuts', label: 'Keyboard Shortcuts' },
    { id: 'help', label: 'About & Help' },
  ];

  // The sections a link can open (#server, #calendar...). Built from the list
  // above so a new section can be linked to: Servers and Calendar were left
  // out of a hand-kept copy, and their links opened General.
  const sectionIds = new Set(allSections.map((sec) => sec.id));

  const formatStorageValue = (bytes = 0) => {
    if (!bytes) return '0 GB';
    const gb = bytes / 1024 / 1024 / 1024;
    if (gb >= 1) {
      const rounded = gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10;
      return `${rounded} GB`;
    }
    const mb = bytes / 1024 / 1024;
    return `${Math.round(mb)} MB`;
  };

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
      effectiveTheme.subscribe((v: string) => {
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
    await fetchSettings();
    if (generation !== loadGeneration) return;
    const currentAcct = getAccountId();
    apiKey = Local.get('api_key') || '';
    theme = getEffectiveSettingValue('theme', { account: currentAcct }) || 'system';
    layoutModeChoice = getEffectiveSettingValue('layout_mode', { account: currentAcct }) || 'full';
    listDensity = getEffectiveSettingValue('list_density', { account: currentAcct }) || 'compact';
    layoutPreviewEnabled = Boolean(
      getEffectiveSettingValue('layout_preview', { account: currentAcct }),
    );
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
    const sig = LocalSettings.getSignature();
    signatureEnabled = sig.enabled;
    signatureText = sig.text;
    signatureHtmlValue = sig.html;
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
    archiveFolder = getEffectiveSettingValue('archive_folder', { account: currentAcct }) || '';
    sentFolder = getEffectiveSettingValue('sent_folder', { account: currentAcct }) || '';
    draftsFolder = getEffectiveSettingValue('drafts_folder', { account: currentAcct }) || '';
    trashFolder = getEffectiveSettingValue('trash_folder', { account: currentAcct }) || '';
    junkFolder = getEffectiveSettingValue('junk_folder', { account: currentAcct }) || '';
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

    fontChoice = getEffectiveSettingValue('font', { account: currentAcct }) || 'system';
    currentFontFamily = getFontFamily(fontChoice);
    availableFonts = getFonts();
    externalBrowserOverride = (
      getEffectiveSettingValue('external_browser_override', { account: currentAcct }) || ''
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
      setError('Please enter both a name and query.');
      return;
    }
    savingSearch = true;
    try {
      await searchStore.actions.saveSearch(newSavedSearchName.trim(), newSavedSearchQuery.trim());
      await searchStore.actions.refreshSavedSearches();
      newSavedSearchName = '';
      newSavedSearchQuery = '';
      setSuccess('Saved search added.');
    } catch (err) {
      setError((err as Error)?.message || 'Failed to save search.');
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
      setSuccess('Saved search deleted.');
    } catch (err) {
      setError((err as Error)?.message || 'Failed to delete saved search.');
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
      setError((err as Error)?.message || 'Failed to load labels.');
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
      labelModalError = validation.error;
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
          labelModalError = res?.error || 'Failed to update label.';
          return;
        }
      } else if (labelModalMode === 'adopt') {
        const res = await adoptDiscoveredLabel(labelModalKeyword, {
          name: validation.value,
          color: (labelModalColor || '').trim() || undefined,
        });
        if (!res?.success) {
          if (res?.blocked) return;
          labelModalError = res?.error || 'Failed to add label.';
          return;
        }
      } else {
        const res = await createMailboxLabel(
          validation.value,
          (labelModalColor || '').trim() || undefined,
        );
        if (!res?.success) {
          if (res?.blocked) return;
          labelModalError = res?.error || 'Failed to create label.';
          return;
        }
      }
      closeLabelModal();
    } catch (err) {
      if (!isDemoBlockedError(err)) {
        labelModalError = (err as Error)?.message || 'Unable to save label.';
      }
    } finally {
      labelModalSaving = false;
    }
  };

  const deleteLabel = async (label: LabelItem) => {
    const key = getLabelKey(label);
    if (!key) return;
    const labelName = label?.name || key;
    if (!confirm(`Delete label "${labelName}"?`)) return;
    labelsDeleting = key;
    try {
      const res = await deleteMailboxLabel(key);
      if (!res?.success) {
        if (res?.blocked) return;
        setError(res?.error || 'Failed to delete label.');
        return;
      }
    } catch (err) {
      setMutationError(err, 'Failed to delete label.');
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
      if (added) setSuccess(added === 1 ? 'Added 1 label.' : `Added ${added} labels.`);
    } catch (err) {
      setMutationError(err, 'Failed to add labels.');
    } finally {
      discoveredAddingAll = false;
    }
  };

  const removeDiscovered = async (label: DiscoveredLabel) => {
    const key = label?.id;
    if (!key) return;
    if (
      !confirm(
        `Remove "${key}" from every message that carries it? Other clients or the API can add it again later.`,
      )
    )
      return;
    discoveredRemoving = key;
    try {
      const res = await removeDiscoveredLabel(key);
      if (!res?.success && res?.error) setError(res.error);
    } catch (err) {
      setMutationError(err, 'Failed to remove label.');
    } finally {
      discoveredRemoving = '';
    }
  };

  const deleteFolderFromSettings = async (folder: {
    path: string;
    label: string;
    count: number | null;
  }) => {
    if (!folder?.path) return;
    const n = folder.count ?? 0;
    const warning =
      n > 0
        ? `Delete "${folder.label}" and its ${n} message${n === 1 ? '' : 's'}? This cannot be undone.`
        : `Delete "${folder.label}"? This cannot be undone.`;
    if (!confirm(warning)) return;
    folderDeleting = folder.path;
    try {
      await mailboxStore.actions.deleteFolder?.(folder.path);
      setSuccess('Folder deleted.');
    } catch (err) {
      setMutationError(err, 'Failed to delete folder.');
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
      debugPerfEnabled ? 'Performance tracing enabled' : 'Performance tracing disabled',
      'info',
    );
  };

  const saveTheme = async () => {
    try {
      await setSettingValue('theme', theme, { account: getAccountId() });
      applyTheme?.(theme);
      toasts?.show?.('Theme updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save theme');
    }
  };

  const saveTooltipShortcuts = async () => {
    try {
      await setSettingValue('tooltip_shortcuts', tooltipShortcutsEnabled, {
        account: getAccountId(),
      });
      toasts?.show?.(
        tooltipShortcutsEnabled
          ? 'Tooltips show keyboard shortcuts'
          : 'Tooltips no longer show keyboard shortcuts',
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to save tooltip setting');
    }
  };

  const saveLayoutPreview = async () => {
    try {
      await setSettingValue('layout_preview', layoutPreviewEnabled, { account: getAccountId() });
      toasts?.show?.(
        layoutPreviewEnabled ? 'Layout preview enabled' : 'Layout preview disabled',
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to save layout preview');
    }
  };

  const saveDensity = async () => {
    try {
      await setSettingValue('list_density', listDensity, { account: getAccountId() });
      applyDensity?.(listDensity);
      toasts?.show?.('Density updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save density');
    }
  };

  const saveLayoutMode = async () => {
    try {
      await setLayoutMode?.(layoutModeChoice);
      toasts?.show?.('Layout updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save layout');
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
      toasts?.show?.('Font updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to load font');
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
          ? 'External browser override saved'
          : 'External links will use the system default browser',
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to save browser override');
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
      toasts?.show?.('Enter a valid email address for spam reports', 'error');
      return;
    }
    try {
      // Store the default as empty so future default changes apply automatically.
      // A custom mail server has no default, so its address is stored as typed.
      const stored = !onCustomServer && trimmed === DEFAULT_SPAM_REPORT_ADDRESS ? '' : trimmed;
      await setSettingValue('spam_report_address', stored, { account: getAccountId() });
      spamReportAddress = trimmed;
      toasts?.show?.(
        none ? 'Spam will not be reported to anyone' : `Spam reports will be sent to ${trimmed}`,
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to save spam report address');
    }
  };

  const toggleSpamReportDelete = () => {
    try {
      setSettingValue('spam_report_delete', spamReportDelete, { account: getAccountId() });
      toasts?.show?.(
        spamReportDelete
          ? 'Reported spam will be deleted'
          : `Reported spam will be moved to ${junkFolderLabel}`,
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to update spam report setting');
    }
  };

  const resetSpamReportAddress = async () => {
    spamReportAddress = onCustomServer ? '' : DEFAULT_SPAM_REPORT_ADDRESS;
    await saveSpamReportAddress();
  };

  const saveSignatureEnabled = () => {
    LocalSettings.setSignature({ enabled: signatureEnabled });
    toasts?.show?.(`Signature ${signatureEnabled ? 'enabled' : 'disabled'}`, 'success');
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
      toasts?.show?.('Signature saved', 'success');
    }, 600);
  };

  const saveUndoSendDelay = async () => {
    try {
      await setSettingValue('undo_send_delay', Number(undoSendDelay) || 0, {
        account: getAccountId(),
      });
      toasts?.show?.('Undo send updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save undo send');
    }
  };

  const markReadOptions = [
    { value: '0', label: 'Immediately' },
    { value: '2000', label: 'After 2 seconds' },
    { value: '5000', label: 'After 5 seconds' },
    { value: '-1', label: 'Never' },
  ];

  const saveMarkReadDelay = async () => {
    try {
      await setSettingValue('mark_read_delay', Number(markReadDelay) || 0, {
        account: getAccountId(),
      });
      toasts?.show?.('Mark as read updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save mark as read');
    }
  };

  const saveReaderAdvance = async () => {
    try {
      await setSettingValue('reader_advance', normalizeReaderAdvance(readerAdvance), {
        account: getAccountId(),
      });
      toasts?.show?.('Reading preference updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save reading preference');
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
      toasts?.show?.('Quick actions updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save quick actions');
    }
  };

  const saveComposePlainDefault = async () => {
    try {
      await setSettingValue('compose_plain_default', composePlainDefault, {
        account: getAccountId(),
      });
      toasts?.show?.('Composer default updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save composer default');
    }
  };

  const saveUseSystemGpg = async () => {
    const wanted = useSystemGpg;
    // Turning it on asks in a native dialog, which the user can decline
    const on = await setSystemGpgEnabled(getAccountId(), wanted);
    useSystemGpg = on;
    if (wanted && !on) {
      toasts?.show?.('YubiKey / smartcard decryption was not turned on', 'info');
      return;
    }
    // As when keys are removed: what the token decrypted is not kept
    if (!useSystemGpg) void forgetDecryptedMessages(getAccountId());
    toasts?.show?.(
      useSystemGpg ? 'YubiKey / smartcard decryption on' : 'YubiKey / smartcard decryption off',
      'success',
    );
  };

  const saveAttachmentReminder = async () => {
    try {
      await settingsActions.setAttachmentReminder(attachmentReminderEnabled);
      toasts?.show?.(
        attachmentReminderEnabled ? 'Attachment reminder enabled' : 'Attachment reminder disabled',
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to save attachment reminder setting');
    }
  };

  const saveDefaultReplyAll = async () => {
    try {
      await setSettingValue('default_reply_all', defaultReplyAll, {
        account: getAccountId(),
      });
      toasts?.show?.(
        defaultReplyAll ? 'Reply All set as default' : 'Reply set as default',
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to save reply default');
    }
  };

  const saveSendAndArchiveDefault = async () => {
    try {
      await setSettingValue('send_and_archive_default', sendAndArchiveDefault, {
        account: getAccountId(),
      });
      toasts?.show?.(
        sendAndArchiveDefault ? 'Send & Archive set as default' : 'Send set as default',
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to save send default');
    }
  };

  const toggleNotifyAppUpdates = () => {
    try {
      setSettingValue('notify_app_updates', notifyAppUpdates, { account: getAccountId() });
      toasts?.show?.(
        notifyAppUpdates
          ? 'You will be notified when the app updates'
          : 'App update notifications turned off',
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to update notification setting');
    }
  };

  const toggleBlockRemoteImages = () => {
    try {
      setSettingValue('block_remote_images', blockRemoteImages, { account: getAccountId() });
      toasts?.show?.(
        blockRemoteImages
          ? 'Remote images will be blocked for privacy'
          : 'Remote images will load automatically',
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to update image blocking setting');
    }
  };

  const toggleStripLinkTracking = () => {
    try {
      setSettingValue('strip_link_tracking', stripLinkTracking, { account: getAccountId() });
      toasts?.show?.(
        stripLinkTracking
          ? 'Tracking parameters will be removed from links you open'
          : 'Links will open exactly as written',
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to update link tracking setting');
    }
  };

  const toggleBlockTrackingPixels = () => {
    try {
      setSettingValue('block_tracking_pixels', blockTrackingPixels, { account: getAccountId() });
      toasts?.show?.(
        blockTrackingPixels
          ? 'Tracking pixels will be blocked'
          : 'Tracking pixels will load (not recommended)',
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to update tracking pixel setting');
    }
  };

  const saveMessageFormat = () => {
    try {
      setSettingValue('message_format', messageFormat, { account: getAccountId() });
      const option = messageFormatOptions.find((o) => o.value === messageFormat);
      toasts?.show?.(
        `Messages: ${option?.label.replace(' (Recommended)', '') || 'Formatted'}`,
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to update message format');
    }
  };

  const toggleHideCompletedTodos = () => {
    try {
      setSettingValue('hide_completed_todos', hideCompletedTodosValue, {
        account: getAccountId(),
      });
      toasts?.show?.(
        hideCompletedTodosValue
          ? 'Completed todos will be hidden in the calendar'
          : 'Completed todos will be shown in the calendar',
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to update completed todos setting');
    }
  };

  const toggleStartWeekOnSunday = () => {
    try {
      setSettingValue('start_week_on_sunday', startWeekOnSundayValue, {
        account: getAccountId(),
      });
      toasts?.show?.(
        startWeekOnSundayValue ? 'Week now starts on Sunday' : 'Week now starts on Monday',
        'success',
      );
    } catch (err) {
      showMutationError(err, 'Failed to update week start setting');
    }
  };

  const saveArchiveFolder = async () => {
    try {
      await setSettingValue('archive_folder', archiveFolder || null, { account: getAccountId() });
      toasts?.show?.('Archive folder updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save archive folder');
    }
  };

  const saveSentFolder = async () => {
    try {
      await setSettingValue('sent_folder', sentFolder || null, { account: getAccountId() });
      toasts?.show?.('Sent folder updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save sent folder');
    }
  };

  const saveDraftsFolder = async () => {
    try {
      await setSettingValue('drafts_folder', draftsFolder || null, { account: getAccountId() });
      toasts?.show?.('Drafts folder updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save drafts folder');
    }
  };

  const saveTrashFolder = async () => {
    try {
      await setSettingValue('trash_folder', trashFolder || null, { account: getAccountId() });
      toasts?.show?.('Trash folder updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save trash folder');
    }
  };

  const saveJunkFolder = async () => {
    try {
      await setSettingValue('junk_folder', junkFolder || null, { account: getAccountId() });
      toasts?.show?.('Spam folder updated', 'success');
    } catch (err) {
      showMutationError(err, 'Failed to save spam folder');
    }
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

  const KEY_STORE_UNAVAILABLE =
    'Your saved keys could not be read: the system keychain did not answer when the app started. Restart the app and try again.';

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
      setError('Sign in with an email address to make a key for it.');
      return;
    }
    if (genPassphrase.length < MIN_PASSPHRASE_LENGTH) {
      setError(`Use a passphrase of at least ${MIN_PASSPHRASE_LENGTH} characters.`);
      return;
    }
    if (genPassphrase !== genPassphraseConfirm) {
      setError('The passphrases do not match.');
      return;
    }
    generatingKey = true;
    try {
      const pair = await generatePgpKeyPair({
        name: genName,
        email,
        passphrase: genPassphrase,
      });
      const name = `${email} (${pair.fingerprint.slice(-8)})`;
      const keys = [...pgpKeys, { name, value: pair.privateKey }];
      if (!Local.set(`pgp_keys_${email}`, JSON.stringify(keys))) {
        setError(KEY_STORE_UNAVAILABLE);
        return;
      }
      pgpKeys = keys;
      persistStoredPgpPassphrases({ ...loadStoredPgpPassphrases(), [name]: genPassphrase });
      saveRecipientKey(
        {
          email,
          armored: pair.publicKey,
          fingerprint: pair.fingerprint,
          label: 'Your key',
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
      setSuccess('Key created. Share the public key so others can encrypt to you.');
    } catch (err) {
      setError((err as Error)?.message || 'Could not create a key.');
    } finally {
      generatingKey = false;
    }
  };

  const downloadGeneratedPublicKey = () => {
    if (!generatedKey) return;
    downloadFile(generatedKey.publicKey, `${generatedKey.email}.pub.asc`, 'application/pgp-keys');
  };

  const downloadRevocationCertificate = () => {
    if (!generatedKey) return;
    downloadFile(
      generatedKey.revocationCertificate,
      `${generatedKey.email}.revocation.asc`,
      'application/pgp-keys',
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

  const removeKey = async (key: { name: string; value: string }) => {
    const currentAcct = activeEmail || getAliasEmail() || Local.get('email') || '';
    pgpKeys = pgpKeys.filter((k) => k !== key);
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
    setSuccess('Encryption key removed.');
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
        setError('Please provide a name and key.');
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
            ? 'Please provide a PGP private key, not a public key.'
            : checkResult?.error || 'Please provide a valid PGP private key.',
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
          setError(unlockResult?.error || 'That passphrase could not unlock this private key.');
          return;
        }
      }

      const previousKey = editingIndex >= 0 ? pgpKeys[editingIndex] : null;
      const keys = [...pgpKeys];
      if (editingIndex >= 0) {
        keys[editingIndex] = { name, value };
      } else {
        keys.push({ name, value });
      }
      const currentAcct = activeEmail || getAliasEmail() || Local.get('email') || '';
      if (!Local.set(`pgp_keys_${currentAcct}`, JSON.stringify(keys))) {
        setError(KEY_STORE_UNAVAILABLE);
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
          ? 'Encryption key saved and unlocked locally.'
          : 'Encryption key saved locally. If it is passphrase-protected, you will be prompted when opening an encrypted message.',
      );
    } catch (err) {
      setError(
        (err as Error)?.message ||
          'Could not validate the key right now. Please try again in a moment.',
      );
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
      hadKeys ? 'Saved encryption keys cleared.' : 'No encryption keys are saved on this device.',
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
      setError('Failed to load cache statistics');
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
      setSuccess('Search index rebuilt.');
      toasts?.show?.('Search index rebuilt', 'success');
    } catch (err) {
      setError((err as Error)?.message || 'Failed to rebuild index.');
      toasts?.show?.((err as Error)?.message || 'Failed to rebuild index.', 'error');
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
      toasts?.show?.('Health check complete', 'success');
    } catch (err) {
      setError((err as Error)?.message || 'Failed to check index health');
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
      setSuccess('Index rebuilt from cache');
      toasts?.show?.('Index rebuilt from cache', 'success');
    } catch (err) {
      setError((err as Error)?.message || 'Failed to rebuild from cache');
      toasts?.show?.((err as Error)?.message || 'Failed to rebuild from cache', 'error');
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
        ? 'Body indexing enabled. Rebuild your search index to apply this change.'
        : 'Body indexing disabled.',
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
      setSuccess('Keyboard shortcuts reset to defaults.');
      toasts?.show?.('Keyboard shortcuts reset to defaults', 'success');
    } catch (err) {
      setError((err as Error)?.message || 'Failed to reset shortcuts.');
      toasts?.show?.((err as Error)?.message || 'Failed to reset shortcuts.', 'error');
    }
  };

  const cancelRebind = () => {
    keyboardShortcuts.stopCapture();
    capturingKey = null;
  };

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
        setSuccess('Shortcut updated.');
        toasts?.show?.('Shortcut updated', 'success');
      } catch (err) {
        capturingKey = null;
        setError((err as Error)?.message || 'Failed to update shortcut.');
        toasts?.show?.((err as Error)?.message || 'Failed to update shortcut.', 'error');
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

      setSuccess('Cache cleared. Reloading...');
      toasts?.show?.('Cache cleared. Reloading...', 'success');
      setTimeout(() => {
        window.location.reload();
      }, 500);
    } catch (err) {
      setError((err as Error)?.message || 'Failed to clear cache.');
      toasts?.show?.((err as Error)?.message || 'Failed to clear cache.', 'error');
      clearingCache = false;
    }
  };

  const forceResetStorage = async () => {
    clearAlerts();
    const confirmed = window.confirm(
      'Reset the service worker and clear ALL local data (local storage + IndexedDB)? This will log you out and cannot be undone.',
    );
    if (!confirmed || resettingStorage) return;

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
      setSuccess('Service worker reset and local data cleared. Redirecting to login...');
      toasts?.show?.(
        'Service worker reset and local data cleared. Redirecting to login...',
        'success',
      );
      setTimeout(() => {
        window.location.replace('/');
      }, 1000);
    } catch (err) {
      setError((err as Error)?.message || 'Failed to force reset storage.');
      toasts?.show?.((err as Error)?.message || 'Failed to force reset storage.', 'error');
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
        {isTauriMobile ? 'Add from another device' : 'Sync to another device'}
      </Card.Title>
      <Card.Description>
        {isTauriMobile
          ? 'Scan a code from Forward Email on your computer to bring over your accounts, PGP keys and settings.'
          : 'Show a QR code that moves your accounts, PGP keys and settings to your phone. It is under your accounts in General.'}
      </Card.Description>
    </Card.Header>
    <Card.Content>
      <Button variant="outline" onclick={showDeviceSync} data-testid="device-sync-link">
        {isTauriMobile ? 'Open Add from another device' : 'Open Sync to another device'}
      </Button>
    </Card.Content>
  </Card.Root>
{/snippet}

{#snippet spamReportingCard()}
  <Card.Root>
    <Card.Header>
      <Card.Title>Spam reporting</Card.Title>
      <Card.Description>
        {onCustomServer
          ? 'What the Report spam action does with a message.'
          : 'Where the Report spam action sends reported emails.'}
      </Card.Description>
    </Card.Header>
    <Card.Content class="space-y-4">
      <div class="flex gap-2">
        <Input
          type="email"
          placeholder={onCustomServer
            ? 'No address: report to nobody'
            : DEFAULT_SPAM_REPORT_ADDRESS}
          bind:value={spamReportAddress}
        />
        <Button variant="ghost" onclick={saveSpamReportAddress}>Save</Button>
        {#if onCustomServer ? spamReportAddress.trim() : spamReportAddress.trim() !== DEFAULT_SPAM_REPORT_ADDRESS}
          <Button variant="ghost" onclick={resetSpamReportAddress}>
            {onCustomServer ? 'Clear' : 'Reset'}
          </Button>
        {/if}
      </div>
      {#if onCustomServer}
        <p class="text-sm text-muted-foreground">
          Choosing <strong>Report spam</strong> on a message moves it to your {junkFolderLabel}
          folder, which is what most mail servers learn from. Nothing is sent to Forward Email or anyone
          else. If your mail provider has an address for spam reports, enter it here and the original
          email is also forwarded there through your own outgoing server, with no copy kept in Sent.
        </p>
      {:else}
        <p class="text-sm text-muted-foreground">
          Choosing <strong>Report spam</strong> on a message forwards the original email (including
          full headers) as an attachment to this address, then moves the message to your {junkFolderLabel}
          folder. Reports go to {DEFAULT_SPAM_REPORT_ADDRESS} by default, which helps Forward Email improve
          spam detection for everyone. No copy is kept in your Sent folder.
        </p>
      {/if}
      <label class="flex items-center gap-3">
        <Checkbox bind:checked={spamReportDelete} onCheckedChange={toggleSpamReportDelete} />
        <span>Delete reported messages instead of moving them to {junkFolderLabel}</span>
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
    aria-label="Back"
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
          {sections.find((s) => s.id === section)?.label || 'Select section'}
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
            } else {
              section = target;
            }
          }}
        />

        <Card.Root>
          <Card.Header>
            <Card.Title class="flex items-center gap-2">
              Your accounts
              <Tooltip.Provider>
                <Tooltip.Root>
                  <Tooltip.Trigger
                    aria-label="Accounts are stored on this device only and are not synced."
                  >
                    <Info class="h-4 w-4 text-muted-foreground" />
                  </Tooltip.Trigger>
                  <Tooltip.Content>
                    Accounts are stored on this device only and are not synced.
                  </Tooltip.Content>
                </Tooltip.Root>
              </Tooltip.Provider>
            </Card.Title>
            <Card.Description>Manage linked mailboxes and identities.</Card.Description>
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
                        ? 'Active account'
                        : `Added ${new Date(account.addedAt).toLocaleDateString()}`}
                    </div>
                  </div>
                </div>
                {#if account.email === $currentAccount}
                  <Button variant="destructive" size="sm" onclick={signOut}>Sign out</Button>
                {:else}
                  <Button variant="ghost" size="sm" onclick={() => switchAccount(account)}>
                    Switch to
                  </Button>
                {/if}
              </div>
            {/each}
            <Button variant="outline" class="mt-4" onclick={() => navigate?.('/?add_account=true')}>
              <Plus class="mr-2 h-4 w-4" />
              Add account
            </Button>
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
                  Add from another device
                </Card.Title>
                <Card.Description>
                  Scan the Sync to another device code from Forward Email on your computer to bring
                  over your accounts (Forward Email or any other provider), PGP keys and settings.
                  Either QR code shown with an alias password signs in too.
                </Card.Description>
              </Card.Header>
              <Card.Content>
                <Button onclick={() => (pairingScannerOpen = true)}>Scan a code</Button>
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
              <Card.Title>Notifications</Card.Title>
              <Card.Description>Choose which system notifications this app shows.</Card.Description>
            </Card.Header>
            <Card.Content class="space-y-4">
              <NewMailNotificationSettings {toasts} {isTauri} />
              <label class="flex items-center gap-3">
                <Checkbox
                  bind:checked={notifyAppUpdates}
                  onCheckedChange={toggleNotifyAppUpdates}
                />
                <span>Notify when the app updates</span>
              </label>
              <p class="text-sm text-muted-foreground">
                Shows a system notification when a new version of the app is available or installed.
                Turning this off does not affect new mail notifications.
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
                Delete account
              </Card.Title>
            </Card.Header>
            <Card.Content>
              <p class="mb-4 text-sm text-muted-foreground">
                Permanently delete your Forward Email account and all of its data. This opens your
                account settings on forwardemail.net to confirm and complete deletion. This is
                different from signing out and cannot be undone.
              </p>
              <Button variant="destructive" onclick={() => openExternal(ACCOUNT_DELETE_URL)}>
                <ExternalLink class="mr-2 h-4 w-4" />
                Delete account
              </Button>
            </Card.Content>
          </Card.Root>
        {/if}

        {#if accountCapabilities.quota && storageTotalValue > 0}
          <Card.Root>
            <Card.Header>
              <Card.Title>Storage</Card.Title>
            </Card.Header>
            <Card.Content>
              <div class="space-y-2">
                <div class="flex justify-between text-sm">
                  <span>Storage</span>
                  <span>{storagePercentValue()}%</span>
                </div>
                <div class="h-2 w-full overflow-hidden bg-secondary">
                  <div
                    class="h-full bg-primary transition-all"
                    style="width: {storagePercentValue()}%"
                  ></div>
                </div>
                <div class="text-xs text-muted-foreground">
                  {formatStorageValue(storageUsedValue)} of {formatStorageValue(storageTotalValue)}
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
                  Increase storage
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
            <div class="flex flex-wrap gap-4">
              <label class="flex items-center gap-2">
                <input
                  type="radio"
                  name="theme"
                  value="system"
                  bind:group={theme}
                  onchange={saveTheme}
                  class="accent-primary"
                />
                <span>{$t('settingsNav.themeAuto')}</span>
              </label>
              <label class="flex items-center gap-2">
                <input
                  type="radio"
                  name="theme"
                  value="light"
                  bind:group={theme}
                  onchange={saveTheme}
                  class="accent-primary"
                />
                <span>{$t('settingsNav.themeLight')}</span>
              </label>
              <label class="flex items-center gap-2">
                <input
                  type="radio"
                  name="theme"
                  value="dark"
                  bind:group={theme}
                  onchange={saveTheme}
                  class="accent-primary"
                />
                <span>{$t('settingsNav.themeDark')}</span>
              </label>
            </div>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>{$t('settingsNav.layout')}</Card.Title>
          </Card.Header>
          <Card.Content class="space-y-3">
            <div class="flex flex-col gap-2">
              <label class="flex items-center gap-2">
                <input
                  type="radio"
                  name="layout"
                  value="full"
                  bind:group={layoutModeChoice}
                  onchange={saveLayoutMode}
                  class="accent-primary"
                />
                <span>Full Screen (Recommended)</span>
              </label>
              <label class="flex items-center gap-2">
                <input
                  type="radio"
                  name="layout"
                  value="classic"
                  bind:group={layoutModeChoice}
                  onchange={saveLayoutMode}
                  class="accent-primary"
                />
                <span>Classic View (vertical split)</span>
              </label>
            </div>
            <p class="text-sm text-muted-foreground">
              Full Screen: compact layout with full-screen reader; Classic: side-by-side message
              list and reader.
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
                  <span class="block font-medium">Customize message view</span>
                  <span class="block text-sm text-muted-foreground">
                    Customize the quick action buttons that appear when viewing a message.
                    {#if layoutPreviewEnabled}
                      With the layout preview on, the three-pane view shows the first three and
                      keeps the rest in the message's "…" menu.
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
                  aria-label="Quick actions"
                  data-testid="reader-header-actions-setting"
                >
                  {#each READER_HEADER_ACTIONS as action (action.id)}
                    <label class="flex items-center gap-3">
                      <Checkbox
                        checked={readerHeaderActions.includes(action.id)}
                        onCheckedChange={(checked) =>
                          toggleReaderHeaderAction(action.id, checked === true)}
                        aria-label={action.label}
                        data-testid={`reader-header-action-${action.id}`}
                      />
                      <span>{action.label}</span>
                    </label>
                  {/each}
                </div>
              {/if}
            </div>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Density</Card.Title>
          </Card.Header>
          <Card.Content class="space-y-3">
            <div class="flex flex-col gap-2">
              <label class="flex items-center gap-2">
                <input
                  type="radio"
                  name="density"
                  value="compact"
                  bind:group={listDensity}
                  onchange={saveDensity}
                  class="accent-primary"
                />
                <span>Compact (Recommended)</span>
              </label>
              <label class="flex items-center gap-2">
                <input
                  type="radio"
                  name="density"
                  value="comfortable"
                  bind:group={listDensity}
                  onchange={saveDensity}
                  class="accent-primary"
                />
                <span>Comfortable</span>
              </label>
              <label class="flex items-center gap-2">
                <input
                  type="radio"
                  name="density"
                  value="power"
                  bind:group={listDensity}
                  onchange={saveDensity}
                  class="accent-primary"
                />
                <span>Power User</span>
              </label>
            </div>
            <p class="text-sm text-muted-foreground">
              Controls how tall message list rows are. Power User shows one line per message and
              tightens the folder list, like Thunderbird's table view. Phones always use Comfortable
              so rows stay large enough to tap.
            </p>
          </Card.Content>
        </Card.Root>

        <!-- A desktop look: the phone apps have their own layout. -->
        {#if !isTauriMobile}
          <Card.Root>
            <Card.Header>
              <Card.Title>Layout preview</Card.Title>
            </Card.Header>
            <Card.Content class="space-y-3">
              <label class="flex items-center gap-3">
                <Checkbox
                  bind:checked={layoutPreviewEnabled}
                  onCheckedChange={saveLayoutPreview}
                  data-testid="layout-preview-toggle"
                />
                <span>Use the new desktop look</span>
              </label>
              <p class="text-sm text-muted-foreground">
                Rounded controls, sender avatars, account and app rails, and a single toolbar in
                place of the top bar. Applies to this device only. Turn it off to go back to the
                classic layout.
              </p>
            </Card.Content>
          </Card.Root>
        {/if}

        <Card.Root>
          <Card.Header>
            <Card.Title>Reading</Card.Title>
          </Card.Header>
          <Card.Content class="space-y-2">
            <Label for="mark-read-select">Mark as read</Label>
            <Select.Root type="single" bind:value={markReadDelay} onValueChange={saveMarkReadDelay}>
              <Select.Trigger id="mark-read-select" class="w-full">
                {markReadOptions.find((option) => option.value === markReadDelay)?.label ||
                  'Immediately'}
              </Select.Trigger>
              <Select.Content>
                {#each markReadOptions as option (option.value)}
                  <Select.Item value={option.value}>{option.label}</Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
            <p class="text-sm text-muted-foreground">
              Choose when a message you open is marked as read. With Never, it stays unread until
              you mark it read.
            </p>

            <Label for="reader-advance-select" class="pt-2">After archive, delete or move</Label>
            <Select.Root type="single" bind:value={readerAdvance} onValueChange={saveReaderAdvance}>
              <Select.Trigger
                id="reader-advance-select"
                class="w-full"
                data-testid="reader-advance-select"
              >
                {READER_ADVANCE_OPTIONS.find((option) => option.value === readerAdvance)?.label ||
                  READER_ADVANCE_OPTIONS[0].label}
              </Select.Trigger>
              <Select.Content>
                {#each READER_ADVANCE_OPTIONS as option (option.value)}
                  <Select.Item value={option.value}>{option.label}</Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
            <p class="text-sm text-muted-foreground">
              What the reader shows once the message you had open is gone. With "Go back to the
              message list", no message is opened for you, so nothing is marked read that you did
              not choose.
            </p>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Message format</Card.Title>
            <Card.Description>How emails are shown when you open them.</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-3">
            <div class="flex flex-col gap-3" role="radiogroup" aria-label="Message format">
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
              A message shown as plain text has a bar above it to show that message with formatting.
            </p>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Composer defaults</Card.Title>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={composePlainDefault}
                onCheckedChange={saveComposePlainDefault}
              />
              <span>Use plain text by default</span>
            </label>
            <p class="text-sm text-muted-foreground">
              We'll remember this for new messages. You can still switch formats while composing.
            </p>
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={attachmentReminderEnabled}
                onCheckedChange={saveAttachmentReminder}
              />
              <span>Remind me about attachments</span>
            </label>
            <p class="text-sm text-muted-foreground">
              Get a reminder if you mention attachments but forget to add them.
            </p>
            <label class="flex items-center gap-3">
              <Checkbox bind:checked={defaultReplyAll} onCheckedChange={saveDefaultReplyAll} />
              <span>Reply All by default</span>
            </label>
            <p class="text-sm text-muted-foreground">
              Use Reply All as the default reply action instead of Reply.
            </p>
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={sendAndArchiveDefault}
                onCheckedChange={saveSendAndArchiveDefault}
              />
              <span>Send & Archive by default</span>
            </label>
            <p class="text-sm text-muted-foreground">
              When replying, the primary send button will archive the conversation after sending.
            </p>
            <div class="space-y-2">
              <Label for="undo-send-select">Undo send</Label>
              <Select.Root
                type="single"
                bind:value={undoSendDelay}
                onValueChange={saveUndoSendDelay}
              >
                <Select.Trigger id="undo-send-select" class="w-full">
                  {undoSendDelay === '0' ? 'Off' : `${Number(undoSendDelay) / 1000} seconds`}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="0">Off</Select.Item>
                  <Select.Item value="5000">5 seconds</Select.Item>
                  <Select.Item value="10000">10 seconds</Select.Item>
                  <Select.Item value="30000">30 seconds</Select.Item>
                </Select.Content>
              </Select.Root>
              <p class="text-sm text-muted-foreground">
                Hold sent messages briefly so you can undo. Longer delays give more time to cancel.
              </p>
            </div>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Signature</Card.Title>
            <Card.Description>
              Added to new messages, replies, and forwards. Stored on this device.
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox bind:checked={signatureEnabled} onCheckedChange={saveSignatureEnabled} />
              <span>Include my signature</span>
            </label>
            <div class="space-y-2">
              <Label for="signature-textarea">Signature</Label>
              <SignatureEditor
                html={signatureHtmlValue}
                text={signatureText}
                onChange={saveSignatureValue}
              />
            </div>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Font</Card.Title>
            <Card.Description>
              Choose a custom font for better readability. System default is fastest.
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <div class="space-y-2">
              <Label for="font-select">Typeface</Label>
              <Select.Root type="single" bind:value={fontChoice} onValueChange={() => saveFont()}>
                <Select.Trigger class="w-full" style="font-family: {currentFontFamily}">
                  {availableFonts.find((f) => f.key === fontChoice)?.name || 'System Default'}
                </Select.Trigger>
                <Select.Content>
                  {#each availableFonts as font}
                    <Select.Item value={font.key}>{font.name}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
            {#if fontLoading}
              <p class="text-sm text-fg-link">Loading font...</p>
            {/if}
            {#if fontChoice !== 'system'}
              <div class="border border-border p-3" style="font-family: {currentFontFamily}">
                The quick brown fox jumps over the lazy dog.
                <strong>Bold text</strong> and regular text for email reading.
                <br />
                <span class="text-sm text-muted-foreground">
                  Numbers: 0123456789 | Symbols: @#$%&*
                </span>
              </div>
            {/if}
          </Card.Content>
        </Card.Root>

        {#if supportsBrowserOverrideSetting}
          <Card.Root>
            <Card.Header>
              <Card.Title>External Links</Card.Title>
              <Card.Description>
                On Windows, you can choose a browser command for web links opened from the desktop
                app. Leave this blank to use the Windows default browser.
              </Card.Description>
            </Card.Header>
            <Card.Content class="space-y-4">
              <div class="space-y-2">
                <Label for="external-browser-override">Preferred browser command</Label>
                <Input
                  id="external-browser-override"
                  bind:value={externalBrowserOverride}
                  placeholder="Examples: firefox, chrome, msedge, or C:\\Program Files\\Mozilla Firefox\\firefox.exe"
                  autocomplete="off"
                  autocapitalize="off"
                  spellcheck={false}
                  onblur={() => saveExternalBrowserOverride()}
                />
              </div>
              <p class="text-sm text-muted-foreground">
                If the chosen browser cannot be launched, Forward Email falls back to the system
                default browser so links still open.
              </p>
              <div class="flex flex-wrap gap-2">
                <Button type="button" onclick={() => saveExternalBrowserOverride()}>Save</Button>
                <Button
                  type="button"
                  variant="outline"
                  onclick={() => clearExternalBrowserOverride()}
                  disabled={!externalBrowserOverride.trim()}
                >
                  Clear override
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
            <Card.Title>Notification privacy</Card.Title>
            <Card.Description>
              What notifications on this device show about new mail. Someone nearby can read a
              notification without opening the app. With "Nothing", calendar, contact and folder
              notifications leave out their details too.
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
                  {row.hint} Looks like:
                  <span class="text-foreground" data-testid={`${row.id}-example`}>
                    {previewOptions.find((option) => option.value === value)?.example}
                  </span>
                </p>
              </div>
            {/each}
            {#if appLockOn && previewRank(previewLocked) < previewRank(previewUnlocked)}
              <p class="text-sm text-muted-foreground" data-testid="notification-privacy-mismatch">
                Locked notifications show more than unlocked ones. Usually the locked choice is the
                same or stricter.
              </p>
            {/if}
            {#if serverDrawnPush}
              <p class="text-sm text-muted-foreground" data-testid="notification-privacy-push-note">
                Push alerts the system draws on its own, while the app is closed or in the
                background, show what the server sends: the sender and subject, whatever you choose
                here. Alerts the app shows follow this setting.
              </p>
            {/if}
          </Card.Content>
        </Card.Root>

        <RecipientKeysCard onToast={(message, type) => toasts?.show?.(message, type)} />

        <Card.Root>
          <Card.Header>
            <Card.Title>PGP encryption</Card.Title>
            {#if aliasEmail}
              <Card.Description>Signed in as <strong>{aliasEmail}</strong></Card.Description>
            {/if}
          </Card.Header>
          <Card.Content class="space-y-4">
            <div class="flex items-center justify-between">
              <span class="text-sm text-muted-foreground">PGP encryption keys</span>
              <div class="flex gap-1">
                <Button variant="ghost" size="sm" onclick={openGenerateKey}>Create key</Button>
                <Button variant="ghost" size="sm" onclick={openNewKey}>Add key</Button>
              </div>
            </div>
            <div class="space-y-2">
              {#if pgpKeys.length === 0}
                <p class="text-sm text-muted-foreground">No keys added yet.</p>
              {/if}
              {#each pgpKeys as key, index (index)}
                <div class="flex items-center justify-between border border-border p-2">
                  <span class="font-medium">{key.name || 'Key'}</span>
                  <div class="flex gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      onclick={() => editKey(key)}
                      aria-label="Edit key"
                      data-tooltip="Edit key"
                    >
                      <Pencil class="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      onclick={() => removeKey(key)}
                      aria-label="Remove key"
                      data-tooltip="Remove key"
                    >
                      <X class="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              {/each}
            </div>
            {#if isTauriDesktop && gpgAvailable}
              <label class="flex items-center gap-3" data-testid="pgp-use-system-gpg">
                <Checkbox bind:checked={useSystemGpg} onCheckedChange={saveUseSystemGpg} />
                <span>Use a YubiKey or smartcard (GnuPG)</span>
              </label>
              <p class="text-sm text-muted-foreground">
                Decrypt with the key on your YubiKey or another OpenPGP card through GnuPG on this
                computer, instead of adding a private key here. You will be asked for the card's PIN
                when needed; it is not saved.
              </p>
            {/if}
            {#if genFormVisible}
              <div class="space-y-3 border border-border p-4" data-testid="pgp-generate-form">
                <p class="text-sm">
                  Creates a key for <strong>{aliasEmail || Local.get('email') || ''}</strong>. It is
                  stored on this device only.
                </p>
                <Input type="text" placeholder="Your name (optional)" bind:value={genName} />
                <Input
                  type="password"
                  placeholder={`Passphrase (at least ${MIN_PASSPHRASE_LENGTH} characters)`}
                  autocomplete="new-password"
                  bind:value={genPassphrase}
                />
                <Input
                  type="password"
                  placeholder="Repeat the passphrase"
                  autocomplete="new-password"
                  bind:value={genPassphraseConfirm}
                />
                <div class="flex gap-2">
                  <Button variant="ghost" onclick={cancelGenerateKey}>Cancel</Button>
                  <Button onclick={generateKey} disabled={generatingKey}>
                    {generatingKey ? 'Creating…' : 'Create key'}
                  </Button>
                </div>
                <p class="text-xs text-muted-foreground">
                  The passphrase protects the private key if it is ever copied off this device.
                  Losing it, and this device, means losing the key.
                </p>
              </div>
            {/if}
            {#if generatedKey}
              <div class="space-y-2 border border-border p-4" data-testid="pgp-generated-key">
                <p class="text-sm">
                  Key created for <strong>{generatedKey.email}</strong>
                </p>
                <p class="font-mono text-xs break-all text-muted-foreground">
                  {generatedKey.fingerprint.replace(/(.{4})/g, '$1 ').trim()}
                </p>
                <div class="flex flex-wrap gap-2">
                  <Button variant="outline" size="sm" onclick={downloadGeneratedPublicKey}>
                    Download public key
                  </Button>
                  <Button variant="outline" size="sm" onclick={downloadRevocationCertificate}>
                    Download revocation certificate
                  </Button>
                  <Button variant="ghost" size="sm" onclick={() => (generatedKey = null)}>
                    Done
                  </Button>
                </div>
                <p class="text-xs text-muted-foreground">
                  Send the public key to people who should be able to encrypt to you. Keep the
                  revocation certificate somewhere safe: it is how you tell others to stop using
                  this key if you lose it.
                </p>
              </div>
            {/if}
            {#if keyFormVisible}
              <div class="space-y-3 border border-border p-4">
                <Input
                  type="text"
                  placeholder="Key name (e.g., Personal)"
                  bind:value={editingKeyName}
                />
                <Textarea
                  rows={6}
                  placeholder="PGP private key (ASCII armor)"
                  bind:value={editingKeyValue}
                />
                <Input
                  type="password"
                  placeholder="Private key passphrase (optional)"
                  bind:value={editingKeyPassphrase}
                />
                <div class="flex gap-2">
                  <Button variant="ghost" onclick={cancelKeyForm}>Cancel</Button>
                  <Button onclick={saveKey} disabled={savingKey}>
                    {savingKey ? 'Saving…' : 'Save key'}
                  </Button>
                </div>
                <p class="text-xs text-muted-foreground">
                  Stored locally only. If your private key is passphrase-protected, enter that
                  passphrase here so encrypted messages can be unlocked immediately after you save
                  the key.
                </p>
              </div>
            {/if}
            <Button variant="ghost" onclick={requestClearData}>Clear saved data</Button>
            <p class="text-xs text-muted-foreground">
              Removes the keys and passphrases saved on this device for this account, and the
              messages decrypted with them. You stay signed in.
            </p>
          </Card.Content>
        </Card.Root>

        {@render deviceSyncLink()}

        <Card.Root>
          <Card.Header>
            <Card.Title>Privacy</Card.Title>
            <Card.Description>Control how external content is handled in emails.</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={blockRemoteImages}
                onCheckedChange={toggleBlockRemoteImages}
              />
              <span>Block all external images by default</span>
            </label>
            <p class="text-sm text-muted-foreground">
              Loading a remote image tells the sender when you read the email and your IP address.
              You can still load images for one email, or always for a sender.
            </p>
            {#if trustedImageSenders.length > 0}
              <div class="space-y-1">
                <p class="text-sm font-medium">Images always load from</p>
                <ul class="space-y-1">
                  {#each trustedImageSenders as sender (sender)}
                    <li class="flex items-center justify-between gap-2 text-sm">
                      <span class="truncate">{sender}</span>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Stop loading images from ${sender}`}
                        onclick={() => {
                          trustedImageSenders = untrustImageSender(sender, getAccountId());
                        }}
                        data-tooltip={`Stop loading images from ${sender}`}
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
              <span>Block tracking pixels</span>
            </label>
            <p class="text-sm text-muted-foreground">
              Blocks tiny invisible images used to track email opens.
            </p>
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={stripLinkTracking}
                onCheckedChange={toggleStripLinkTracking}
              />
              <span>Remove tracking from links</span>
            </label>
            <p class="text-sm text-muted-foreground">
              Removes parameters such as utm_source and fbclid from links before they open. Other
              parts of the link are left alone.
            </p>
            <p class="text-sm text-muted-foreground">
              To show emails as plain text, with no styles, images or remote content, choose a
              message format under Appearance.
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
            <Card.Title>Special Folders</Card.Title>
            <Card.Description>
              Configure which folders to use for archiving, sending, drafting, trashing, and spam
              messages.
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <div class="space-y-2">
              <Label for="archive-folder">Archive folder</Label>
              <Select.Root
                type="single"
                bind:value={archiveFolder}
                onValueChange={() => saveArchiveFolder()}
              >
                <Select.Trigger class="w-full">
                  {archiveFolder || 'Auto-detect (Archive)'}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="">Auto-detect (Archive)</Select.Item>
                  {#each availableFolders as folder}
                    <Select.Item value={folder}>{folder}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
            <div class="space-y-2">
              <Label for="sent-folder">Sent folder</Label>
              <Select.Root
                type="single"
                bind:value={sentFolder}
                onValueChange={() => saveSentFolder()}
              >
                <Select.Trigger class="w-full">
                  {sentFolder || 'Auto-detect (Sent)'}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="">Auto-detect (Sent)</Select.Item>
                  {#each availableFolders as folder}
                    <Select.Item value={folder}>{folder}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
            <div class="space-y-2">
              <Label for="drafts-folder">Drafts folder</Label>
              <Select.Root
                type="single"
                bind:value={draftsFolder}
                onValueChange={() => saveDraftsFolder()}
              >
                <Select.Trigger class="w-full">
                  {draftsFolder || 'Auto-detect (Drafts)'}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="">Auto-detect (Drafts)</Select.Item>
                  {#each availableFolders as folder}
                    <Select.Item value={folder}>{folder}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
            <div class="space-y-2">
              <Label for="trash-folder">Trash folder</Label>
              <Select.Root
                type="single"
                bind:value={trashFolder}
                onValueChange={() => saveTrashFolder()}
              >
                <Select.Trigger class="w-full">
                  {trashFolder || 'Auto-detect (Trash)'}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="">Auto-detect (Trash)</Select.Item>
                  {#each availableFolders as folder}
                    <Select.Item value={folder}>{folder}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
            <div class="space-y-2">
              <Label for="junk-folder">Spam folder</Label>
              <Select.Root
                type="single"
                bind:value={junkFolder}
                onValueChange={() => saveJunkFolder()}
              >
                <Select.Trigger class="w-full">
                  {junkFolder || `Auto-detect (${detectedJunkFolder || 'Spam'})`}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="">Auto-detect ({detectedJunkFolder || 'Spam'})</Select.Item>
                  {#each availableFolders as folder}
                    <Select.Item value={folder}>{folder}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>
            <p class="text-sm text-muted-foreground">
              Leave as "Auto-detect" to automatically find folders by standard names.
            </p>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Your folders</Card.Title>
            <Card.Description>
              Delete custom folders. System folders (Inbox, Sent, Drafts, Trash, and the like) can't
              be removed.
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
                        {folder.count}
                        {folder.count === 1 ? 'message' : 'messages'}
                      </div>
                    {/if}
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    onclick={() => deleteFolderFromSettings(folder)}
                    disabled={folderDeleting === folder.path}
                    aria-label={`Delete folder ${folder.label}`}
                    data-tooltip={`Delete folder ${folder.label}`}
                  >
                    <X class="h-4 w-4" />
                  </Button>
                </div>
              {/each}
            {:else}
              <p class="text-sm text-muted-foreground">No custom folders.</p>
            {/if}
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Labels</Card.Title>
            <Card.Description>Manage labels for this account.</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <div class="flex items-center justify-between">
              <span class="text-sm text-muted-foreground">Your labels</span>
              <Button variant="ghost" size="sm" onclick={openCreateLabelModal}>Add label</Button>
            </div>
            <div class="space-y-2">
              {#if labelsLoading}
                <p class="text-sm text-muted-foreground">Loading labels...</p>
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
                          Keyword: <code class="bg-muted px-1">{getLabelKey(label)}</code>
                        </div>
                      </div>
                    </div>
                    <div class="flex gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        onclick={() => openEditLabelModal(label)}
                        aria-label="Edit label"
                        data-tooltip="Edit label"
                      >
                        <Pencil class="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        onclick={() => deleteLabel(label)}
                        disabled={labelsDeleting === getLabelKey(label)}
                        aria-label="Delete label"
                        data-tooltip="Delete label"
                      >
                        <X class="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                {/each}
              {:else}
                <p class="text-sm text-muted-foreground">No labels yet.</p>
              {/if}
            </div>
            {#if discoveredLabels.length}
              <div class="space-y-2 pt-2">
                <div class="flex items-center justify-between">
                  <div>
                    <span class="text-sm text-muted-foreground">Found in mail</span>
                    <p class="text-xs text-muted-foreground">
                      Keywords on your messages that are not in your labels yet, set by another
                      client, a filter, or the API. Add one to give it a name and color here.
                    </p>
                  </div>
                  {#if discoveredLabels.length > 1}
                    <Button
                      variant="ghost"
                      size="sm"
                      onclick={adoptAllDiscoveredLabels}
                      disabled={discoveredAddingAll}
                    >
                      {discoveredAddingAll ? 'Adding...' : 'Add all'}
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
                          Keyword: <code class="bg-muted px-1">{label.id}</code>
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
                        Add
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        onclick={() => removeDiscovered(label)}
                        disabled={discoveredRemoving === label.id || discoveredAddingAll}
                        aria-label="Remove from messages"
                        title="Remove from messages"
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
            <Card.Title>Week</Card.Title>
            <Card.Description>Choose which day the calendar week begins on.</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={startWeekOnSundayValue}
                onCheckedChange={toggleStartWeekOnSunday}
              />
              <span>Start week on Sunday</span>
            </label>
            <p class="text-sm text-muted-foreground">
              When enabled, week and month views begin on Sunday. Otherwise they begin on Monday.
            </p>
          </Card.Content>
        </Card.Root>
        <Card.Root>
          <Card.Header>
            <Card.Title>Tasks</Card.Title>
            <Card.Description>Control how tasks appear in your calendar.</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={hideCompletedTodosValue}
                onCheckedChange={toggleHideCompletedTodos}
              />
              <span>Hide completed todos</span>
            </label>
            <p class="text-sm text-muted-foreground">
              Completed tasks will be hidden from the calendar view. You can still find them via the
              calendar event details.
            </p>
          </Card.Content>
        </Card.Root>
      {/if}

      {#if section === 'search'}
        <Card.Root>
          <Card.Header>
            <Card.Title>Search Indexing</Card.Title>
            <Card.Description>
              Control how your mailbox content is indexed for search.
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox checked={bodyIndexingLocal} onCheckedChange={toggleBodyIndexingOption} />
              <span>Index message bodies</span>
            </label>
            <p class="text-sm text-muted-foreground">
              When enabled, message content is indexed for full-text search.
              {#if isMemoryConstrained}
                On phones and tablets it is off unless you turn it on: message text makes up most of
                the index, and the memory it takes can make the app reload.
              {/if}
            </p>
            <div class="bg-muted p-3 text-sm">
              <div>Indexed messages: {indexCountValue || 0}</div>
              <div>Index size: {Math.round(indexSizeValue / 1024 / 1024) || 0} MB</div>
            </div>
            <div class="flex gap-2">
              <Button variant="outline" onclick={openRebuildConfirm} disabled={rebuildingIndex}>
                Rebuild search index
              </Button>
              <Button variant="ghost" onclick={resetSectionChanges}>Reset</Button>
            </div>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Index health</Card.Title>
            <Card.Description>Monitor the health of your search index.</Card.Description>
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
                  Healthy
                {:else}
                  <AlertTriangle class="h-4 w-4" />
                  {searchHealth.needsRebuild ? 'Needs Rebuild' : 'Partial'}
                {/if}
              </div>
              <div class="mt-2 text-sm text-muted-foreground">
                <div>Messages in cache: {searchHealth.messagesCount || 0}</div>
                <div>Messages indexed: {searchHealth.indexCount || 0}</div>
                {#if searchHealth.divergence > 0}
                  <div>Missing from index: {searchHealth.divergence}</div>
                {/if}
                {#if lastHealthCheck}
                  <div>Last checked: {lastHealthCheck.toLocaleTimeString()}</div>
                {/if}
              </div>
            </div>
            <div class="flex gap-2">
              <Button variant="outline" onclick={runHealthCheck} disabled={checkingHealth}>
                {checkingHealth ? 'Checking...' : 'Check health'}
              </Button>
              {#if searchHealth.needsRebuild || searchHealth.divergence > 0}
                <Button
                  variant="outline"
                  onclick={runRebuildFromCache}
                  disabled={rebuildingFromCache}
                >
                  {rebuildingFromCache ? 'Rebuilding...' : 'Rebuild from cache'}
                </Button>
              {/if}
            </div>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Saved searches</Card.Title>
            <Card.Description>Quickly re-run your frequent queries.</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <div class="space-y-3">
              <div class="space-y-2">
                <Label for="search-name">Name</Label>
                <Input
                  id="search-name"
                  placeholder="e.g. Invoices with attachments"
                  bind:value={newSavedSearchName}
                />
              </div>
              <div class="space-y-2">
                <Label for="search-query">Query</Label>
                <Input
                  id="search-query"
                  placeholder="e.g. subject:invoice has:attachment"
                  bind:value={newSavedSearchQuery}
                />
              </div>
              <div class="flex gap-2">
                <Button variant="outline" onclick={saveSavedSearch} disabled={savingSearch}>
                  {savingSearch ? 'Saving...' : 'Save search'}
                </Button>
                <Button
                  variant="ghost"
                  onclick={() => {
                    newSavedSearchName = '';
                    newSavedSearchQuery = '';
                  }}
                >
                  Clear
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
                      {deletingSearch === saved.name ? '...' : 'Delete'}
                    </Button>
                  </div>
                {/each}
              </div>
            {:else}
              <p class="text-sm text-muted-foreground">No saved searches yet.</p>
            {/if}
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <div class="flex items-center justify-between">
              <Card.Title>Search operators</Card.Title>
              <Button variant="ghost" size="sm" onclick={() => (showOperators = !showOperators)}>
                {showOperators ? 'Hide' : 'Show'}
              </Button>
            </div>
            <Card.Description>Quick reference for advanced search syntax.</Card.Description>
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

      {#if section === 'advanced'}
        <Card.Root>
          <Card.Header>
            <Card.Title>Database Information</Card.Title>
            <Card.Description>View technical details about your local database.</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-2 text-sm">
            <div><strong>Database Version:</strong> {databaseVersion || '—'}</div>
            <div><strong>Total Records:</strong> {databaseRecordCount || 0}</div>
            <div><strong>Queued Actions:</strong> {syncPendingValue || 0}</div>
          </Card.Content>
        </Card.Root>

        {#if accountCapabilities.quota}
          <Card.Root>
            <Card.Header>
              <Card.Title>Mailbox Storage</Card.Title>
              <Card.Description>
                {onCustomServer
                  ? 'Storage used on your mail server.'
                  : 'Server-side storage used by this alias.'}
              </Card.Description>
            </Card.Header>
            <Card.Content class="space-y-4">
              {#if storageTotalValue > 0}
                <div class="space-y-2 text-sm">
                  <div>
                    <strong>Used:</strong>
                    {formatStorageValue(storageUsedValue)} / {formatStorageValue(storageTotalValue)} ({storagePercentValue()}%)
                  </div>
                  <div>
                    <strong>Available:</strong>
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
                        ? 'Mailbox storage almost full. Delete emails or empty Trash to free up space.'
                        : 'Mailbox storage almost full! Consider upgrading your plan.'}
                    </Alert.Description>
                  </Alert.Root>
                {/if}
              {:else}
                <p class="text-sm text-muted-foreground">
                  {onCustomServer
                    ? 'Your mail server does not report a storage limit.'
                    : 'Storage information unavailable'}
                </p>
              {/if}
            </Card.Content>
          </Card.Root>
        {/if}

        <Card.Root>
          <Card.Header>
            <Card.Title>Local Cache</Card.Title>
            <Card.Description>Data cached on this device for offline access.</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            {#if loadingCacheStats}
              <p class="text-sm text-muted-foreground">Loading statistics...</p>
            {:else if storageInfo}
              <div class="space-y-2 text-sm">
                <div>
                  <strong>Cache Usage:</strong>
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
              <p class="text-sm text-muted-foreground">Unable to load cache information</p>
            {/if}
            <Button variant="outline" onclick={loadCacheStatistics} disabled={loadingCacheStats}>
              {loadingCacheStats ? 'Loading...' : 'Refresh Statistics'}
            </Button>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Performance Tracing</Card.Title>
            <Card.Description>Enable detailed performance logging for debugging.</Card.Description>
          </Card.Header>
          <Card.Content>
            <label class="flex items-center gap-3">
              <Checkbox checked={debugPerfEnabled} onCheckedChange={togglePerfLogging} />
              <span>Enable performance logs</span>
            </label>
            <p class="mt-2 text-sm text-muted-foreground">
              When enabled, console shows [perf] entries for request and message load stages.
            </p>
          </Card.Content>
        </Card.Root>

        <Card.Root class="border-destructive">
          <Card.Header>
            <Card.Title class="text-destructive">Danger Zone</Card.Title>
            <Card.Description>
              Use these options if you're experiencing issues with the app.
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <div>
              <Button variant="outline" onclick={clearCacheAndReload} disabled={clearingCache}>
                {clearingCache ? 'Clearing...' : 'Clear Cache & Reload'}
              </Button>
              <p class="mt-1 text-xs text-muted-foreground">
                Clears cached app files and reloads. You'll stay logged in.
              </p>
            </div>
            <div>
              <Button variant="destructive" onclick={forceResetStorage} disabled={resettingStorage}>
                {resettingStorage ? 'Resetting...' : 'Complete Reset'}
              </Button>
              <p class="mt-1 text-xs text-muted-foreground">
                <strong>WARNING:</strong> Clears all local data and logs you out.
              </p>
            </div>
          </Card.Content>
        </Card.Root>
      {/if}

      {#if section === 'shortcuts'}
        {#if isTauriDesktop}
          <GlobalShortcutSettings onToast={(message, type) => toasts?.show?.(message, type)} />
        {/if}
        <Card.Root class="hidden md:block">
          <Card.Header class="flex flex-row items-start justify-between gap-4">
            <div>
              <Card.Title>Keyboard shortcuts</Card.Title>
              <Card.Description>
                Customize or review the shortcuts available throughout the app.
              </Card.Description>
            </div>
            <Button variant="outline" size="sm" onclick={resetShortcuts}>Reset to defaults</Button>
          </Card.Header>
          <Card.Content class="space-y-4">
            <label class="flex items-center gap-3">
              <Checkbox
                bind:checked={tooltipShortcutsEnabled}
                onCheckedChange={saveTooltipShortcuts}
                data-testid="tooltip-shortcuts-toggle"
              />
              <span>Show keyboard shortcuts in tooltips</span>
            </label>
            <div class="max-h-[600px] overflow-y-auto border border-border">
              <div
                class="sticky top-0 grid grid-cols-[1fr_auto] gap-4 border-b border-border bg-muted p-3 font-semibold"
              >
                <span>Action</span>
                <span>Shortcut</span>
              </div>
              {#each shortcutsList as shortcut}
                <div
                  class="grid grid-cols-[1fr_auto] items-center gap-4 border-b border-border p-3 last:border-b-0"
                >
                  <span>{shortcut.label}</span>
                  {#if capturingKey === shortcut.originalKey}
                    <div class="flex items-center gap-2">
                      <code class="animate-pulse bg-muted px-2 py-1 text-sm">
                        Press a key… (Esc to cancel)
                      </code>
                      <Button variant="ghost" size="sm" onclick={cancelRebind}>Cancel</Button>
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
                        Edit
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
            <Card.Title>{isTauriDesktop ? 'Desktop App' : 'Download Desktop App'}</Card.Title>
            <Card.Description>
              {#if isTauriDesktop}
                You're running the native desktop app. Other platforms and the latest installers are
                available below.
              {:else}
                Install the native desktop app for faster startup, system notifications, and offline
                support. After installing, the app updates itself automatically.
              {/if}
            </Card.Description>
          </Card.Header>
          <Card.Content class="space-y-3">
            {#if desktopLoading}
              <div class="text-sm text-muted-foreground">Loading latest release…</div>
            {:else if desktopError || !desktopRelease}
              <div class="space-y-2 text-sm">
                <div class="text-muted-foreground">Couldn't auto-detect the latest release.</div>
                <Button
                  variant="outline"
                  href={DESKTOP_RELEASES_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink class="mr-2 h-4 w-4" />
                  View all downloads on GitHub
                </Button>
              </div>
            {:else}
              {#if desktopPrimaryAsset}
                <Button
                  href={desktopPrimaryAsset.url}
                  download={desktopPrimaryAsset.name}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Download class="mr-2 h-4 w-4" />
                  Download for {desktopPlatform?.label ?? 'your platform'}
                </Button>
                <div class="text-xs text-muted-foreground">
                  Version {desktopRelease.version}
                  {#if desktopPrimaryAsset.size}
                    · {formatAssetSize(desktopPrimaryAsset.size)}
                  {/if}
                  · {desktopPrimaryAsset.format.toUpperCase()}
                </div>
              {:else}
                <div class="text-sm text-muted-foreground">
                  We couldn't pick an installer for your platform automatically. Use the options
                  below.
                </div>
              {/if}

              {#if desktopPlatform?.os === 'mac'}
                <p class="text-xs text-muted-foreground">
                  Open the DMG and drag Forward Email to your Applications folder.
                </p>
              {:else if desktopPlatform?.os === 'windows'}
                <p class="text-xs text-muted-foreground">
                  Run the installer and follow the prompts. Windows may ask you to confirm.
                </p>
              {:else if desktopPlatform?.os === 'linux'}
                <p class="text-xs text-muted-foreground">
                  Make the AppImage executable (<code>chmod +x</code>) and run it, or install the
                  <code>.deb</code>
                  / <code>.rpm</code> with your package manager.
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
                {otherPlatformsOpen ? 'Hide other platforms' : 'Other platforms'}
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
                      View full release notes on GitHub →
                    </a>
                  </div>
                </div>
              {/if}
            {/if}
          </Card.Content>
        </Card.Root>

        {@render deviceSyncLink()}

        <Card.Root>
          <Card.Header>
            <Card.Title>Send Feedback</Card.Title>
            <Card.Description>Report bugs, request features, or ask questions.</Card.Description>
          </Card.Header>
          <Card.Content>
            <Button onclick={() => (feedbackModalOpen = true)}>
              <MessageSquare class="mr-2 h-4 w-4" />
              Send Feedback
            </Button>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Documentation & Resources</Card.Title>
            <Card.Description>
              Learn more about features and how to use the webmail client.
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
                  FAQ
                </a>
              </li>
              <li>
                <a
                  href="https://forwardemail.net/guides"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-fg-link hover:underline"
                >
                  Guides
                </a>
              </li>
              <li>
                <a
                  href="https://forwardemail.net/help"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-fg-link hover:underline"
                >
                  Help & Support
                </a>
              </li>
              <li>
                <a
                  href="https://forwardemail.net/email-api"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-fg-link hover:underline"
                >
                  Email API Documentation
                </a>
              </li>
              <li>
                <a
                  href="https://forwardemail.net/privacy"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-fg-link hover:underline"
                >
                  Privacy Policy
                </a>
              </li>
            </ul>
          </Card.Content>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Community & Contact</Card.Title>
            <Card.Description>Connect with us and the community.</Card.Description>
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
                  Matrix Chat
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
            <Card.Title>Version Information</Card.Title>
          </Card.Header>
          <Card.Content class="text-sm space-y-2">
            <div><strong>App Version:</strong> {appVersion}</div>
            <div><strong>Database Schema:</strong> v{databaseVersion}</div>
            <div class="pt-2">
              <Button
                variant="outline"
                size="sm"
                disabled={checkingForUpdates}
                onclick={handleCheckForUpdates}
              >
                {checkingForUpdates ? 'Checking…' : 'Check for Updates'}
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
                Run diagnostics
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

<Dialog.Root bind:open={pgpClearConfirmVisible}>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>Remove saved PGP keys?</Dialog.Title>
      <Dialog.Description>
        Every PGP key and passphrase saved on this device for this account is removed, with the
        decrypted copies of encrypted messages. Keep a copy of any key you still need. You stay
        signed in.
      </Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (pgpClearConfirmVisible = false)}>Cancel</Button>
      <Button variant="destructive" onclick={clearData}>Remove keys</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={rebuildConfirmVisible}>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>Rebuild index?</Dialog.Title>
      <Dialog.Description>
        This can take several minutes depending on mailbox size.
      </Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="ghost" onclick={closeRebuildConfirm}>Cancel</Button>
      <Button onclick={confirmRebuildIndex} disabled={rebuildingIndex}>Rebuild</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

{#if feedbackModalOpen}
  <FeedbackModal onClose={() => (feedbackModalOpen = false)} />
{/if}
