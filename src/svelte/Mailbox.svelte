<script lang="ts">
  import { formatStorage } from '../utils/format-storage';
  import { derived, readable, get, writable } from 'svelte/store';
  import type { Readable, Unsubscriber, Writable } from 'svelte/store';
  import type { Message } from '../types/message';
  import type { Folder } from '../types/folder';
  import { tick, onMount, onDestroy, untrack } from 'svelte';

  // Store subscriptions managed in onMount/onDestroy to avoid $effect loops
  let mailboxSubscriptions: Unsubscriber[] = [];
  import { mailService, getPgpKeysVersion, pgpKeysVersion } from '../stores/mailService';
  import { isTauri } from '../utils/platform.js';
  import { shouldHidePurchaseLinks } from '../utils/store-policy.js';
  import { searchStore } from '../stores/searchStore';
  import { getPendingDeleteIds, getPendingFlagMutations } from '../stores/mailboxStore';
  import { Remote } from '../utils/remote';
  import { getMailBackend, requireMailBackend } from '../backends';
  import { isDemoBlockedError, isDemoMode, showDemoBlockedToast } from '../utils/demo-mode';
  import { evaluateEdgeSwipe, isEdgeSwipeStart } from '../utils/mobile-edge-swipe';
  import { db } from '../utils/db';
  import { sendSyncRequest } from '../utils/sync-worker-client.js';
  import { Local } from '../utils/storage';
  import { appReady } from '../utils/bootstrap-ready.js';
  import { formatCompactDate, formatReaderDate } from '../utils/date';
  import { i18n, locale, t } from '../utils/i18n';
  import {
    extractAddressList,
    displayAddresses,
    getReplyToList,
    extractDisplayName,
    normalizeEmail,
    recipientsToList,
  } from '../utils/address.ts';
  import { truncatePreview } from '../utils/preview';
  import {
    highlightSegments,
    highlightTerms,
    type HighlightField,
  } from '../utils/search-highlight';
  import { describeFolderRetention } from '../utils/retention';
  import { validateLabelName } from '../utils/label-validation.ts';
  import DOMPurify from 'dompurify';
  import { htmlToPlainText, restoreBlockedImages, sanitizeQuotedHtml } from '../utils/sanitize.js';
  import { printMessage } from '../utils/print-message';
  import { trustImageSender } from '../utils/remote-image-trust';
  import { linkToOpen } from '../utils/tracking-params';
  import PgpBadges from './components/PgpBadges.svelte';
  import SenderWarningBanner from './components/SenderWarningBanner.svelte';
  import AccountSetupCard from './components/AccountSetupCard.svelte';
  import PasswordRefusedCard from './components/PasswordRefusedCard.svelte';
  import UnsubscribeButton from './components/UnsubscribeButton.svelte';
  import FindBar from './components/FindBar.svelte';
  import { blockSender } from '../stores/filtersStore';
  import { isPgpSignedNodemailer } from '../utils/pgp-signed-parts';
  import UserX from '@lucide/svelte/icons/user-x';
  import Printer from '@lucide/svelte/icons/printer';
  import {
    LABEL_PALETTE,
    pickLabelColor as pickLabelColorFromPalette,
    canonicalizeLabelKeyword,
  } from '../utils/labels.js';
  import { processQuotedContent, initQuoteToggles } from '../utils/quote-collapse.js';
  import {
    activateOnKeys,
    storeToStore,
    storeToWritableStore,
    chooseStore,
    chooseWritableStore,
    accountMessageKey,
    dedupeMessages as dedupeMessagesHelper,
    resolveDeleteTargets as resolveDeleteTargetsHelper,
    readerDeleteTargets,
    readerActionTarget,
    nextCandidate as nextCandidateHelper,
    openConversation,
    getVisibleFolders,
  } from './mailbox/utils/mailbox-helpers.js';
  import {
    getFromDisplay,
    getToDisplay,
    getConversationFromDisplay,
    getConversationToDisplay,
    getConversationFromName,
    getConversationToName,
    getMessageFromName,
    getMessageToName,
    getProfileInitials,
    getInitials,
    getAvatarColor,
  } from './mailbox/utils/avatar-helpers.js';
  import { getMailedBy, getSignedBy, getSecurityParts } from './mailbox/utils/security-helpers.js';
  import { createPerfTracer } from '../utils/perf-logger.ts';
  import { isLockEnabled, isVaultConfigured } from '../utils/crypto-store.js';
  import {
    getMessageApiId,
    messageDateMs,
    normalizeMessageForCache,
  } from '../utils/sync-helpers.ts';
  import { flagChangeBody } from '../utils/message-changes';
  import { queueOrRevertFailedChange, supersedeQueuedMutations } from '../utils/mutation-queue';
  import { getAuthHeaderForAccount } from '../utils/auth';
  import {
    accountOfMessage,
    isActiveAccount,
    sameAccount,
    sameMessage,
  } from '../utils/account-scope';
  import { prefetchMessages } from '../utils/sync-controller.js';
  import { getSyncSettings } from '../utils/sync-settings.js';
  import { parseMailto, mailtoToPrefill } from '../utils/mailto';
  import MailtoPrompt from './components/MailtoPrompt.svelte';
  import { aiDock } from '../stores/aiDock';
  import AiSummaryCard from './components/AiSummaryCard.svelte';
  import AddToTaskPopover from './components/AddToTaskPopover.svelte';
  import ReaderTaskStrip from './components/ReaderTaskStrip.svelte';
  import { hydrateTasks, tasksByEmail, tasksForMessage } from '../stores/tasksStore';
  import { messageIdOf } from '../utils/tasks/task-email';
  import type { TaskItem } from '../utils/tasks/task-model';
  import AiCatchUp from './components/AiCatchUp.svelte';
  import { isTauriMobile, isTouchPrimary, nativePlatform } from '../utils/platform.js';
  import { getLayoutWidth, onLayoutWidthChange } from '../utils/viewport-guard';
  import { openExternalUrl } from '../utils/external-links.js';
  import LinkConfirmDialog from './components/LinkConfirmDialog.svelte';
  import { thumbnailSrc } from '../utils/attachment-thumbnail';
  import { onBackButton, triggerHaptic } from '../utils/tauri-bridge.js';
  import {
    outboxCount,
    outboxProcessing,
    listOutbox,
    deleteOutboxItem,
    cancelScheduledEmail,
    getOutboxStats,
    retryOutboxItem,
    UNCONFIRMED_SEND_MESSAGE,
  } from '../utils/outbox-service';
  import {
    syncProgress,
    indexProgress,
    reportSpamMessage,
    shouldDeleteReportedSpam,
    checkOpenSignature,
    toggleStar,
    openServerDraft,
    draftReplyWithAssistant,
    draftForReview,
    openReviewDraft,
    initialSyncStarted,
    DRAWER_MAX_WIDTH,
  } from '../stores/mailboxActions';
  import {
    profileName,
    profileImage,
    loadProfileName,
    loadProfileImage,
    effectiveTheme,
    getEffectiveSettingValue,
    getMessageFormat,
    messageViewFor,
    setSettingValue,
    localSettingsVersion,
    fetchAccountData,
  } from '../stores/settingsStore';
  import { hasAnsweredFlag } from '../utils/threading';
  import {
    folders as foldersStore,
    selectedFolder as selectedFolderStore,
    expandedFolders as expandedFoldersStore,
    folderContextMenu as folderContextMenuStore,
    folderOperationInProgress as folderOperationInProgressStore,
  } from '../stores/folderStore';
  import {
    messages as messagesStoreBase,
    selectedMessage as selectedMessageStore,
    messageBody as messageBodyStore,
    attachments as attachmentsStore,
    searchResults as searchResultsStore,
    searchActive as searchActiveFallbackStore,
    searching as searchingFallbackStore,
    filteredMessages as filteredMessagesStore,
    listFolder,
    loading as loadingStore,
    messageLoading as messageLoadingStore,
    page as pageStore,
    hasNextPage as hasNextPageStore,
  } from '../stores/messageStore';
  import {
    threadingEnabled as threadingEnabledStore,
    sidebarOpen as sidebarOpenStore,
    showFilters as showFiltersFallbackStore,
    sortOrder as sortOrderStore,
    query as queryStore,
    unreadOnly as unreadOnlyStore,
    hasAttachmentsOnly as hasAttachmentsOnlyStore,
    filterByLabel as filterByLabelStore,
    listDensity as listDensityStore,
  } from '../stores/viewStore';
  import {
    selectedConversationIds as selectedConversationIdsStore,
    selectedConversationCount as selectedConversationCountStore,
    filteredConversations as filteredConversationsStore,
  } from '../stores/conversationStore';
  import { loadWholeConversation } from '../utils/conversation-fill';
  import FolderContextMenu from './components/FolderContextMenu.svelte';
  import FolderActionModal from './components/FolderActionModal.svelte';
  import LabelChip from './components/LabelChip.svelte';
  import RowStatusIcons from './components/RowStatusIcons.svelte';
  import { filterDownloadableAttachments, hasAttachments } from '../utils/attachment-flags';
  import LabelModal from './components/LabelModal.svelte';
  import KeyboardShortcutsModal from './components/KeyboardShortcutsModal.svelte';

  // shadcn components
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Badge } from '$lib/components/ui/badge';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Separator } from '$lib/components/ui/separator';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import * as Dialog from '$lib/components/ui/dialog';

  // Lucide icons
  import Menu from '@lucide/svelte/icons/menu';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import { titlebarOverlay } from '../utils/titlebar';
  import { layoutPreviewEnabled } from '../stores/layoutPreview';
  import { withShortcut } from '../stores/shortcutTooltips';
  import { undoActionToCarry } from '../utils/undo-move';
  import { accountServiceLabel } from '../backends/imap-account';
  import AccountRail from './components/AccountRail.svelte';
  import UnifiedInbox from './components/UnifiedInbox.svelte';
  import {
    closeUnified,
    loadMoreUnified,
    openUnified,
    refreshUnified,
    unifiedAccounts,
    unifiedAvailable,
    unifiedList,
    unifiedLoading,
    unifiedOpen,
    unifiedTree,
    keepUnifiedTreeFor,
    unifiedOutlivesSwitch,
  } from '../stores/unifiedInbox';
  import { otherAccountFolders } from '../stores/folderStore';
  import { listOverride } from '../stores/messageStore';
  import { unifiedRowKey, unifiedUnread } from '../utils/unified-inbox';
  import AppRail from './components/AppRail.svelte';
  import LanguagePicker from './components/LanguagePicker.svelte';
  import { accountColor, accountsText } from '../stores/accountLook';
  import { inkOn } from '../utils/account-colors';
  import { accountInitials, cachedInboxUnread } from '../utils/account-unread';
  import PanelLeft from '@lucide/svelte/icons/panel-left';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Search from '@lucide/svelte/icons/search';
  import Inbox from '@lucide/svelte/icons/inbox';
  import Mails from '@lucide/svelte/icons/mails';
  import Send from '@lucide/svelte/icons/send';
  import FileEdit from '@lucide/svelte/icons/file-edit';
  import Clock from '@lucide/svelte/icons/clock';
  import File from '@lucide/svelte/icons/file';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Archive from '@lucide/svelte/icons/archive';
  import FolderIcon from '@lucide/svelte/icons/folder';
  import FolderOpen from '@lucide/svelte/icons/folder-open';
  import FolderPlus from '@lucide/svelte/icons/folder-plus';
  import Reply from '@lucide/svelte/icons/reply';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import { AiError, isAiAbort } from '../utils/ai/client';
  import { REVIEW_LIMIT } from '../utils/ai/review-drafts';
  import { awaitsReview } from '../utils/ai/review-label';
  import { aiConfigVersion, aiFeatureOn } from '../utils/ai/config';
  import ReplyAll from '@lucide/svelte/icons/reply-all';
  import Forward from '@lucide/svelte/icons/forward';
  import Eye from '@lucide/svelte/icons/eye';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Download from '@lucide/svelte/icons/download';
  import Star from '@lucide/svelte/icons/star';
  import Bookmark from '@lucide/svelte/icons/bookmark';
  import Plus from '@lucide/svelte/icons/plus';
  import Check from '@lucide/svelte/icons/check';
  import CheckSquare from '@lucide/svelte/icons/check-square';
  import Square from '@lucide/svelte/icons/square';
  import LogOut from '@lucide/svelte/icons/log-out';
  import MailIcon from '@lucide/svelte/icons/mail';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import MoreHorizontal from '@lucide/svelte/icons/more-horizontal';
  import Tag from '@lucide/svelte/icons/tag';
  import FolderInput from '@lucide/svelte/icons/folder-input';
  import X from '@lucide/svelte/icons/x';
  import Paperclip from '@lucide/svelte/icons/paperclip';
  import ImageIcon from '@lucide/svelte/icons/image';
  import User from '@lucide/svelte/icons/user';
  import BookUser from '@lucide/svelte/icons/book-user';
  import CalendarIcon from '@lucide/svelte/icons/calendar';
  import ListTodo from '@lucide/svelte/icons/list-todo';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import MessageSquareReply from '@lucide/svelte/icons/message-square-reply';
  import MailSearch from '@lucide/svelte/icons/mail-search';
  import ListFilter from '@lucide/svelte/icons/list-filter';
  import Filter from '@lucide/svelte/icons/filter';
  import MailboxIcon from '@lucide/svelte/icons/mailbox';
  import ShieldAlert from '@lucide/svelte/icons/shield-alert';
  import Lock from '@lucide/svelte/icons/lock';
  import Sun from '@lucide/svelte/icons/sun';
  import Moon from '@lucide/svelte/icons/moon';
  import WifiOff from '@lucide/svelte/icons/wifi-off';
  import MailOpen from '@lucide/svelte/icons/mail-open';
  import { normalizeReaderAdvance } from '../utils/reader-advance';
  import { floatingMenu } from '../utils/floating-menu';
  import {
    DEFAULT_READER_HEADER_ACTIONS,
    READER_HEADER_ACTIONS,
    normalizeReaderHeaderActions,
    visibleReaderHeaderActions,
    type ReaderHeaderAction,
  } from '../utils/reader-header-actions';
  import EyeOff from '@lucide/svelte/icons/eye-off';
  import StarOff from '@lucide/svelte/icons/star-off';
  import EllipsisVertical from '@lucide/svelte/icons/ellipsis-vertical';
  import { setLayoutMode as setLayoutModeAction } from '../stores/mailboxActions';
  import MessageTableHeader from './components/MessageTableHeader.svelte';
  import ViewMenu from './components/ViewMenu.svelte';
  import {
    LIST_VIEW_KEY,
    columnDef,
    formatSize,
    gridTemplate,
    headerColumnNames,
    headerOfColumn,
    loadColumns,
    saveColumns,
    tableMinWidth,
    type ColumnState,
  } from '../utils/message-columns';
  import { headerValueOf, headerValuesVersion, loadHeaderValues } from '../utils/header-values';
  import { decodeMimeHeader as decodeHeaderText } from '../utils/mime-utils';
  import {
    addressNames,
    isSortOrder,
    nextSortOrder,
    parseSortOrder,
    sortValue,
    type SortField,
  } from '../utils/sort-order';
  import { sortParamForOrder } from '../stores/mailbox-store-helpers';
  import EmailIframe from './components/EmailIframe.svelte';
  import AboutDialog from './AboutDialog.svelte';
  import TabBar from './components/TabBar.svelte';
  import MobileTabBar from './components/MobileTabBar.svelte';
  import MobileSearchOverlay from './components/MobileSearchOverlay.svelte';
  import MessageTab from './components/MessageTab.svelte';
  import CalendarInviteCard from './components/CalendarInviteCard.svelte';
  import GetStartedCard from './components/GetStartedCard.svelte';
  import {
    isCalendarAttachment,
    fetchAttachmentText,
    parseIcs,
    type ParsedInvite,
  } from '../utils/ics-parser';
  import {
    updateMailboxTabFolder,
    activeTabId,
    activeTab,
    openMessageTab,
  } from '../stores/tabStore';
  import { isTauriDesktop } from '../utils/platform.js';
  import { normalizeListCounts } from '../stores/settingsRegistry';
  import { capabilitiesFor, capabilitiesVersion } from '../backends/capabilities';
  import {
    messageMatchesHint,
    openTargetInNewTab,
    takeNotificationMessageHint,
    type NotificationMessageHint,
  } from '../utils/notification-open';
  import { onlineStatus, checkConnectivity } from '../utils/network-status';

  // App Store and Google Play builds hide billing and sign-up links (store-policy.js).
  const hidePurchaseLinks = shouldHidePurchaseLinks();

  const isBodyPrefetchEnabled = () => getEffectiveSettingValue('cache_prefetch_enabled') !== false;

  const isDefaultReplyAll = () => Boolean(getEffectiveSettingValue('default_reply_all'));

  interface MailboxApi {
    open?: () => void;
    refresh?: () => void;
    [action: string]: ((...args: any[]) => unknown) | undefined;
  }

  // Messages, conversations, labels and outbox items as the stores hold them.
  type Row = any;
  type FolderRow = Folder & { level?: number };
  // Both are read defensively: main.ts builds them and not every member exists.
  type MailboxView = any;
  type MailboxStore = any;

  interface Props {
    mailboxView?: MailboxView;
    mailboxStore?: MailboxStore;
    navigate?: (path: string) => void;
    active?: boolean | Readable<boolean>;
    applyTheme?: (theme: string) => void;
    registerApi?: (api: MailboxApi | null) => void;
  }

  let {
    mailboxView,
    mailboxStore,
    navigate = (path: string) => (window.location.href = path),
    active = true,
    applyTheme = () => {},
    registerApi = () => {},
  }: Props = $props();

  // Handle active as either a boolean or a store
  let isActive = $state(typeof active === 'boolean' ? active : true);
  let activeUnsub: (() => void) | null = null;

  // Handle draft message deletion event - refresh message list when a draft is discarded
  const handleDraftMessageDeleted = (event: CustomEvent<{ messageId: string }>) => {
    const { messageId } = event.detail;
    if (!messageId) return;
    // Tombstone the id BEFORE any refetch so a server-side propagation lag
    // can't re-add it to the list when loadMessages runs below.
    (
      mailboxStore as { actions: { addPendingDeletes?: (ids: string[]) => void } }
    )?.actions?.addPendingDeletes?.([messageId]);
    // Remove the message from the current message list in the store
    messagesStore.update((list: Message[]) => {
      const filtered = list.filter((m) => m.id !== messageId);
      return filtered.length !== list.length ? filtered : list;
    });
    // Clear selection if the deleted message was selected
    const currentSelected = get(selectedMessageStore);
    if (currentSelected?.id === messageId) {
      selectedMessageStore.set(null);
    }
    const currentFolder = get(selectedFolderStore);
    if (currentFolder && source.actions?.loadMessages) {
      source.actions.loadMessages();
    }
    // Update folder badge counts after draft removal
    mailboxStore.actions.updateFolderUnreadCounts();
  };

  onMount(() => {
    if (active && typeof active === 'object' && 'subscribe' in active) {
      activeUnsub = (active as Readable<boolean>).subscribe((val: boolean) => {
        isActive = val;
      });
    }
    window.addEventListener('draft-message-deleted', handleDraftMessageDeleted as EventListener);
  });

  onDestroy(() => {
    if (activeUnsub) activeUnsub();
    window.removeEventListener('draft-message-deleted', handleDraftMessageDeleted as EventListener);
    if (menuUnlisten) menuUnlisten();
    if (checkMailUnlisten) checkMailUnlisten();
    if (mobileBackUnlisten) mobileBackUnlisten();
  });
  let actionMenuOpen = $state(false);
  // On small screens the reader menu submenus render inline (accordion)
  // instead of as side flyouts, which would overflow the viewport.
  let actionMenuMobile = $state(false);
  let showEmailDetails = $state(false);
  let showAllRecipients = $state(false) as boolean;
  let showAllCc = $state(false) as boolean;
  let showAllOutboxRecipients = $state(false) as boolean;
  let attachmentStripExpanded = $state(true);

  // Observables → stores
  const fallbackState = {
    folders: foldersStore,
    selectedFolder: selectedFolderStore,
    messages: messagesStoreBase,
    selectedMessage: selectedMessageStore,
    searchResults: searchResultsStore,
    searchActive: searchActiveFallbackStore,
    searching: searchingFallbackStore,
    threadingEnabled: threadingEnabledStore,
    loading: loadingStore,
    page: pageStore,
    hasNextPage: hasNextPageStore,
    query: queryStore,
    unreadOnly: unreadOnlyStore,
    hasAttachmentsOnly: hasAttachmentsOnlyStore,
    filterByLabel: filterByLabelStore,
    messageBody: messageBodyStore,
    attachments: attachmentsStore,
    messageLoading: messageLoadingStore,
    selectedConversationIds: selectedConversationIdsStore,
    selectedConversationCount: selectedConversationCountStore,
    sidebarOpen: sidebarOpenStore,
    showFilters: showFiltersFallbackStore,
    sortOrder: sortOrderStore,
    filteredMessages: filteredMessagesStore,
    filteredConversations: filteredConversationsStore,
    expandedFolders: expandedFoldersStore,
    folderContextMenu: folderContextMenuStore,
    folderOperationInProgress: folderOperationInProgressStore,
  };
  const source = mailboxStore || { state: fallbackState };
  let folders = storeToStore(source.state?.folders, []) as Readable<FolderRow[]>;
  let selectedFolder = storeToWritableStore(source.state?.selectedFolder, '') as Writable<string>;
  let skipFolderUrlUpdate = false; // Flag to prevent URL update during popstate handling
  let skipFilterUrlUpdate = true; // Start true to prevent URL updates during initialization
  let urlStateInitialized = false; // Track if URL state system is ready
  let tabSwitchInProgress = false; // Use replaceState instead of pushState during tab switches

  // When becoming active (e.g., navigating back from Settings), ensure a folder is selected
  // and re-load the selected message if PGP keys changed (e.g., user just added a key).
  let wasActive = isActive;
  let lastPgpKeysVersion = getPgpKeysVersion();
  let pgpReloadPending = false;
  $effect(() => {
    if (isActive && !wasActive) {
      const folder = get(selectedFolder);
      if (!folder) {
        mailboxStore?.actions?.selectFolder?.('INBOX');
      }

      // If PGP keys changed while we were away (Settings), flag for reload.
      // The actual reload happens in a separate $effect after loadMessage is defined.
      const currentPgpVersion = getPgpKeysVersion();
      if (currentPgpVersion !== lastPgpKeysVersion) {
        lastPgpKeysVersion = currentPgpVersion;
        pgpReloadPending = true;
      }
    }
    wasActive = isActive;
  });

  // URL state management helpers
  interface UrlFilterState {
    q?: string;
    sort?: string;
    unread?: boolean;
    attachments?: boolean;
    starred?: boolean;
  }

  const serializeFilterState = (): string => {
    const params = new URLSearchParams();
    const currentQuery = get(query) || '';
    const currentSort = get(sortOrder);
    const currentUnread = get(unreadOnly);
    const currentAttachments = get(hasAttachmentsOnly);
    const currentStarred = get(source.state?.starredOnly) || false;

    if (currentQuery) params.set('q', currentQuery);
    if (currentSort && currentSort !== 'newest') params.set('sort', currentSort);
    if (currentUnread) params.set('unread', '1');
    if (currentAttachments) params.set('attachments', '1');
    if (currentStarred) params.set('starred', '1');

    const str = params.toString();
    return str ? `?${str}` : '';
  };

  const parseFilterState = (queryString: string): UrlFilterState => {
    const params = new URLSearchParams(queryString);
    return {
      q: params.get('q') || undefined,
      sort: params.get('sort') || undefined,
      unread: params.get('unread') === '1',
      attachments: params.get('attachments') === '1',
      starred: params.get('starred') === '1',
    };
  };

  // The mailbox stays mounted under Settings, Profile and the other pages,
  // whose hash (#privacy, #general) names a section, not a folder. Read as one,
  // opening Settings at Privacy ("Add PGP Key") selected a folder "privacy"
  // behind it and asked the server for its messages. These are the paths
  // main.ts routes to the mailbox (`/` signed in, until it becomes /mailbox).
  const onMailboxRoute = () => {
    const path = globalThis.location?.pathname || '';
    if (path === '/' || path === '') return true;
    return (
      path.startsWith('/mailbox') && !/^\/mailbox\/(?:settings|profile|diagnostics)/.test(path)
    );
  };

  const buildHashUrl = (folder: string, messageId?: string | null): string => {
    let hash = `#${encodeURIComponent(folder)}`;
    if (messageId) {
      hash += `/${encodeURIComponent(messageId)}`;
    }
    hash += serializeFilterState();
    return hash;
  };

  // Mailbox history entries name the account they were made under. After a
  // switch, back can reach entries of the account left, whose folders and
  // message ids mean nothing (or something else) to the new one.
  const historyAccount = () =>
    String(get(currentAccount) || Local.get('email') || '').toLowerCase();
  const hashState = <T extends Record<string, unknown>>(state: T) => ({
    ...state,
    account: historyAccount(),
  });

  const updateUrlWithFilters = () => {
    if (skipFilterUrlUpdate || skipFolderUrlUpdate || !urlStateInitialized || !isActive) return;
    const folder = get(selectedFolder);
    if (!folder) return;
    const currentMessage = get(source.state?.selectedMessage as Writable<Row>);
    const hash = buildHashUrl(folder, currentMessage?.id);
    history.replaceState(hashState({ folder, messageId: currentMessage?.id }), '', hash);
  };

  const restoreFilterState = (filterState: UrlFilterState) => {
    skipFilterUrlUpdate = true;
    const hasFilters =
      filterState.q || filterState.unread || filterState.attachments || filterState.starred;
    try {
      // Set sort order first (affects how results are displayed)
      if (filterState.sort && isSortOrder(filterState.sort)) {
        sortOrder.set(filterState.sort as any);
      }
      // Set boolean filters
      if (filterState.unread !== undefined) {
        unreadOnly.set(filterState.unread);
      }
      if (filterState.attachments !== undefined) {
        hasAttachmentsOnly.set(filterState.attachments);
      }
      if (filterState.starred !== undefined && source.state?.starredOnly?.set) {
        source.state.starredOnly.set(filterState.starred);
      }
      // Set query and trigger search if present
      if (filterState.q !== undefined) {
        query.set(filterState.q);
      }
      // Trigger search/filter refresh after a short delay to apply all filters
      if (hasFilters) {
        setTimeout(() => {
          // Trigger search with current query (will apply all active filters)
          mailboxStore?.actions?.searchMessages?.(filterState.q || '');
        }, 100);
      }
    } finally {
      // Use setTimeout to allow store updates to propagate before re-enabling URL updates
      setTimeout(() => {
        skipFilterUrlUpdate = false;
      }, 150);
    }
  };
  let storageUsed = storeToStore(mailboxView?.storageUsed, 0) as Readable<number>;
  let storageTotal = storeToStore(mailboxView?.storageTotal, 0) as Readable<number>;
  let query = chooseWritableStore(source.state?.query, mailboxView?.query, '') as Writable<string>;
  let unreadOnly = chooseWritableStore(
    source.state?.unreadOnly,
    mailboxView?.unreadOnly,
    false,
  ) as Writable<boolean>;
  let hasAttachmentsOnly = chooseWritableStore(
    source.state?.hasAttachmentsOnly,
    mailboxView?.hasAttachmentsOnly,
    false,
  ) as Writable<boolean>;
  let filterByLabel = chooseWritableStore(
    source.state?.filterByLabel,
    mailboxView?.filterByLabel,
    [],
  ) as Writable<string[]>;
  let starredOnly = chooseWritableStore(
    source.state?.starredOnly,
    mailboxView?.starredOnly,
    false,
  ) as Writable<boolean>;
  let threadingEnabled = chooseWritableStore(
    source.state?.threadingEnabled,
    mailboxView?.threadingEnabled,
    true,
  ) as Writable<boolean>;
  let messagesStore = storeToWritableStore(source.state?.messages, []) as Writable<Row[]>;

  // ── Sidebar resize state ──────────────────────────────────────────
  const SIDEBAR_MIN = 160;
  const SIDEBAR_MAX = 480;
  const SIDEBAR_DEFAULT = 240;
  let sidebarWidth = $state(
    Math.max(
      SIDEBAR_MIN,
      Math.min(SIDEBAR_MAX, Number(localStorage.getItem('fe:sidebar-width')) || SIDEBAR_DEFAULT),
    ),
  );
  let sidebarBottomCollapsed = $state(
    localStorage.getItem('fe:sidebar-bottom-collapsed') === 'true',
  );
  let isSidebarResizing = $state(false);
  let sidebarRef: HTMLElement | null = null;

  // Right to left (Arabic, Hebrew) the panes are mirrored: the sidebar is on
  // the right, and dragging its edge to the left widens it.
  const isRtl = () => document.documentElement.dir === 'rtl';

  function startSidebarResize(e: MouseEvent) {
    e.preventDefault();
    isSidebarResizing = true;
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    function onMove(ev: MouseEvent) {
      const delta = (ev.clientX - startX) * (isRtl() ? -1 : 1);
      sidebarWidth = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, startWidth + delta));
    }
    function onUp() {
      isSidebarResizing = false;
      localStorage.setItem('fe:sidebar-width', String(sidebarWidth));
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    }
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  function handleSidebarResizerKeydown(e: KeyboardEvent) {
    const narrower = isRtl() ? 'ArrowRight' : 'ArrowLeft';
    const wider = isRtl() ? 'ArrowLeft' : 'ArrowRight';
    if (e.key === narrower) {
      sidebarWidth = Math.max(SIDEBAR_MIN, sidebarWidth - 20);
      localStorage.setItem('fe:sidebar-width', String(sidebarWidth));
    } else if (e.key === wider) {
      sidebarWidth = Math.min(SIDEBAR_MAX, sidebarWidth + 20);
      localStorage.setItem('fe:sidebar-width', String(sidebarWidth));
    }
  }

  function toggleSidebarBottom() {
    sidebarBottomCollapsed = !sidebarBottomCollapsed;
    localStorage.setItem('fe:sidebar-bottom-collapsed', String(sidebarBottomCollapsed));
  }

  // Card view vs classic row layout toggle
  let cardView = $state(
    localStorage.getItem('fe:card-view') !== 'false', // default to card view (true)
  );
  function toggleCardView() {
    cardView = !cardView;
    localStorage.setItem('fe:card-view', String(cardView));
  }
  // Power density is one line per message, so card rows render as classic
  // rows while it is on. The stored card-view choice is left alone and comes
  // back when the density changes.
  const powerDensity = $derived.by(() => $listDensityStore === 'power' && !isMobile);
  // Table view (desktop): one line per message in columns the user picks,
  // orders, resizes and sorts by, as in Thunderbird. Phones keep the cards.
  let tableViewOn = $state(localStorage.getItem(LIST_VIEW_KEY) === 'table');
  const tableView = $derived.by(() => tableViewOn && !isMobile);
  // One span whose text changes, so a count that moves between unread and
  // total does not swap nodes in the list header.
  const listTitleCount = $derived.by(() =>
    $unifiedOpen
      ? $unifiedAccounts.length === 1
        ? $t('ui.mail.unified.oneAccount')
        : $t('ui.mail.unified.manyAccounts', { count: $unifiedAccounts.length })
      : layoutPreview && !outboxSelected && selectedFolderUnread > 0
        ? $t('sidebar.unreadCount', { count: selectedFolderUnread.toLocaleString() })
        : selectedFolderTotalCount != null
          ? `(${selectedFolderTotalCount.toLocaleString()})`
          : '',
  );
  // A send error the app wrote itself, in the reader's language; one from the
  // server is shown as it came.
  const outboxErrorText = (message: string) =>
    message === UNCONFIRMED_SEND_MESSAGE ? $t('ui.mail.outbox.unconfirmed') : message;
  // The bulk-action bar: the reader toolbar's size on desktop, a full touch
  // target on phones.
  const bulkButton = $derived.by(
    () =>
      `inline-flex items-center justify-center hover:bg-accent hover:text-accent-foreground active:bg-accent ${isMobile ? 'h-11 w-11' : 'h-9 w-9'}`,
  );
  const bulkIcon = $derived.by(() => (isMobile ? 'h-5 w-5' : 'h-4 w-4'));
  function toggleTableView() {
    tableViewOn = !tableViewOn;
    localStorage.setItem(LIST_VIEW_KEY, tableViewOn ? 'table' : 'list');
  }
  let tableColumns = $state<ColumnState[]>(loadColumns());
  const tableGrid = $derived(gridTemplate(tableColumns));
  const tableWidth = $derived(tableMinWidth(tableColumns));
  const tableHeaders = $derived(headerColumnNames(tableColumns));
  // Header columns: their values for the rows of the list.
  $effect(() => {
    if (!tableView || !tableHeaders.length) return;
    const account = String($currentAccount || Local.get('email') || '');
    const folder = String($selectedFolder || '');
    if ($unifiedOpen) {
      // All inboxes: each account is asked for its own messages' headers.
      const byAccount = new Map<string, Array<string | number>>();
      for (const row of ($filteredMessages || []).slice(0, 200) as Array<{
        id?: string | number;
        account?: string;
      }>) {
        if (!row.account || row.id == null) continue;
        byAccount.set(row.account, [...(byAccount.get(row.account) || []), row.id]);
      }
      const timer = setTimeout(() => {
        for (const [owner, rowIds] of byAccount)
          void loadHeaderValues(owner, folder, rowIds, tableHeaders);
      }, 250);
      return () => clearTimeout(timer);
    }
    const ids = (
      ($threadingEnabled
        ? ($filteredConversations || []).map(
            (c: { messages?: Array<{ id?: unknown }>; id?: unknown }) =>
              c.messages?.[c.messages.length - 1]?.id ?? c.id,
          )
        : ($filteredMessages || []).map((m: { id?: unknown }) => m.id)) as Array<string | number>
    ).filter((id) => id != null);
    const timer = setTimeout(() => void loadHeaderValues(account, folder, ids, tableHeaders), 250);
    return () => clearTimeout(timer);
  });
  const tableShows = $derived(new Set(tableColumns.map((column) => column.id)));
  function setTableColumns(next: ColumnState[]) {
    tableColumns = next;
    saveColumns(next);
  }
  // All inboxes in the table: the Account column joins the columns the first
  // time. After that it is moved, resized or removed like any other, in the
  // one set of columns every list shares.
  const ACCOUNT_COLUMN_OFFERED_KEY = 'fe:unified-account-column';
  $effect(() => {
    if (!$unifiedOpen || !tableView) return;
    try {
      if (localStorage.getItem(ACCOUNT_COLUMN_OFFERED_KEY)) return;
      localStorage.setItem(ACCOUNT_COLUMN_OFFERED_KEY, '1');
    } catch {
      return;
    }
    if (!tableColumns.some((column) => column.id === 'account')) {
      setTableColumns([...tableColumns, { id: 'account' }]);
    }
  });
  const rowCardView = $derived(cardView && !powerDensity && !tableView);
  // View menu: how the list draws messages, and where the reader goes.
  const listStyle = $derived(tableView ? 'table' : cardView ? 'cards' : 'lines');
  function setListStyle(style: 'cards' | 'lines' | 'table') {
    if ((style === 'table') !== tableViewOn) toggleTableView();
    if (style !== 'table' && (style === 'cards') !== cardView) toggleCardView();
  }
  // The reader beside the list (right) or under it (below, as Thunderbird's
  // "Wide" layout); "off" opens a message in place of the list.
  // It is the layout setting (Settings > Appearance > Layout), so the choice
  // here and the one there are the same one.
  const readerBelow = $derived.by(() => layoutModeValue === 'horizontal');
  const readerPane = $derived.by(() =>
    layoutModeValue === 'full' ? 'off' : readerBelow ? 'below' : 'right',
  );
  function setReaderPane(place: 'right' | 'below' | 'off') {
    const mode = place === 'off' ? 'full' : place === 'below' ? 'horizontal' : 'classic';
    if (layoutModeValue !== mode) {
      Promise.resolve(setLayoutModeAction(mode)).catch(() => {});
    }
  }
  let searchActiveStore = storeToStore(source.state?.searchActive, false) as Readable<boolean>;
  // Set when a load gives up with nothing to show (e.g. folders timed out on a
  // slow link). Without surfacing it the list just read as empty.
  let listError = storeToStore(source.state?.error, '') as Readable<string>;
  const retryListLoad = () => {
    source.state?.error?.set?.('');
    source.state?.loading?.set?.(true);
    mailboxView?.load?.();
  };
  let searchingStore = storeToStore(source.state?.searching, false) as Readable<boolean>;
  let filteredConversations = storeToStore(source.state?.filteredConversations, []) as Readable<
    Row[]
  >;
  let filteredMessages = storeToStore(source.state?.filteredMessages, []) as Readable<Row[]>;
  let selectedConversationIds = chooseStore(
    source.state?.selectedConversationIds,
    mailboxView?.selectedConversationIds,
    [],
  ) as Writable<string[]>;
  let selectedConversation = chooseWritableStore(
    source.state?.selectedConversation,
    mailboxView?.selectedConversation,
    null,
  ) as Writable<Row>;
  let selectedMessage = chooseStore(
    source.state?.selectedMessage,
    mailboxView?.selectedMessage,
    null,
  ) as Writable<Row>;
  // Derived IDs for active-message highlighting — using $derived ensures
  // Svelte 5 re-evaluates {#each} item classes when the selection changes.
  const activeMsgId = $derived($selectedMessage?.id ?? null);
  // All inboxes: two accounts can each have a message with the same id.
  // Rows are told apart by their account, and only the open one's is marked.
  const activeMsgAccount = $derived(String($selectedMessage?.account || '').toLowerCase());
  const isOpenAccount = (msg: { account?: string | null }) =>
    !$unifiedOpen ||
    !activeMsgAccount ||
    String(msg?.account || '').toLowerCase() === activeMsgAccount;
  const listKeyOf = (msg: { id?: unknown; account?: string | null }) =>
    $unifiedOpen ? unifiedRowKey(msg as never) : msg.id;
  // What a checked row is remembered by. (A conversation's id names its account.)
  const selectionIdOf = (item: Row) =>
    item?.id === undefined || item?.id === null || $threadingEnabled ? item?.id : listKeyOf(item);
  // An account's two letters, read once per account and not once per row.
  const accountLettersCache = new Map<string, string>();
  const accountLetters = (email: string) => {
    const key = email.toLowerCase();
    let letters = accountLettersCache.get(key);
    if (letters === undefined) {
      letters = accountInitials(email, Local.get(`profile_name_${key}`) || '');
      accountLettersCache.set(key, letters);
    }
    return letters;
  };
  // A message the store opened by itself (the first one in a folder just
  // opened) comes with no conversation, so the row holding it is the open one.
  const activeConvId = $derived.by(() => {
    if ($selectedConversation?.id) return $selectedConversation.id;
    if (!activeMsgId) return null;
    const holds = (list: unknown) => Array.isArray(list) && list.some((m) => m?.id === activeMsgId);
    const conv = ($filteredConversations || []).find(
      (c: { messages?: unknown; previewMessages?: unknown }) =>
        holds(c?.messages) || holds(c?.previewMessages),
    );
    return conv?.id ?? null;
  });
  // The checked rows as a Set. Each row reads its own state from it once
  // ({@const} in the row), so checking a message re-renders that row only;
  // before, every row scanned the whole selection several times per change.
  const selectedIdSet = $derived(new Set(($selectedConversationIds || []) as string[]));

  let messageBody = chooseStore(
    source.state?.messageBody,
    mailboxView?.messageBody,
    '',
  ) as Writable<string>;
  // Settings > Appearance > Layout preview. The new desktop look, off by
  // default. Styles live in styles/layout-preview.css under the
  // data-layout-preview attribute main.ts sets; this flag covers the markup
  // that only exists in the preview.
  const layoutPreview = $derived($layoutPreviewEnabled);
  // Settings > Appearance > Message format, read reactively: re-evaluates when
  // localSettingsVersion bumps, so a change re-renders open messages.
  const messageFormat = $derived.by(() => {
    void $localSettingsVersion;
    return getMessageFormat();
  });
  // The open message's own plain-text part, kept with its id so a body that
  // is cleared or replaced elsewhere never shows another message's text.
  let messageTextPart = $state<{ id: string; text: string }>({ id: '', text: '' });
  // "Show formatting" / "Show plain text" for one message. Switching another
  // message replaces it.
  let formatOverride = $state<{ id: string; format: 'html' | 'text' } | null>(null);
  const readerFormat = $derived.by(() => {
    const id = String($selectedMessage?.id ?? '');
    if (formatOverride && formatOverride.id === id) {
      return formatOverride.format;
    }
    return messageFormat;
  });
  const readerView = $derived.by(() => {
    const id = String($selectedMessage?.id ?? '');
    const text = messageTextPart.id === id && $messageBody ? messageTextPart.text : '';
    return messageViewFor(readerFormat, text);
  });
  const showReaderFormatting = () => {
    formatOverride = { id: String($selectedMessage?.id ?? ''), format: 'html' };
  };
  const showReaderPlainText = () => {
    formatOverride = { id: String($selectedMessage?.id ?? ''), format: 'text' };
  };
  let attachments = chooseStore(
    source.state?.attachments,
    mailboxView?.attachments,
    [],
  ) as Writable<Row[]>;
  // Listed under the open message (inline images too when it shows as text).
  const readerAttachments = $derived(
    filterDownloadableAttachments($attachments, { plainText: readerView.plainText }),
  );
  let parsedInvite = $state<ParsedInvite | null>(null);
  let inviteToken = 0;
  // Parsed invites by message and attachment, so returning to a message
  // shows its card with the body instead of popping it in afterwards.
  const parsedInviteCache = new Map<string, ParsedInvite | null>();
  // Keyed by value: the effect below re-ran, re-fetched and re-parsed on every
  // new selectedMessage object for the same message (mark read, flag and WS
  // patches), and the card flickered with each new invite object.
  const inviteSource = $derived.by(() => {
    const msgId = $selectedMessage?.id ?? null;
    const atts = ($attachments as Array<Record<string, unknown>>) || [];
    const ics = atts.find((a) => isCalendarAttachment(a));
    const href = (ics?.href as string) || '';
    return msgId && href ? `${msgId}\n${href}` : '';
  });
  $effect(() => {
    const key = inviteSource;
    inviteToken += 1;
    const token = inviteToken;
    if (!key) {
      // While the next body loads the card keeps its place, hidden, so the
      // body does not shift up and back down. It goes once that body is in.
      if ($messageBody) parsedInvite = null;
      return;
    }
    if (parsedInviteCache.has(key)) {
      parsedInvite = parsedInviteCache.get(key) ?? null;
      return;
    }
    const href = key.slice(key.indexOf('\n') + 1);
    fetchAttachmentText(href)
      .then((text) => {
        const invite = text ? parseIcs(text) : null;
        if (parsedInviteCache.size > 50) parsedInviteCache.clear();
        parsedInviteCache.set(key, invite);
        if (token !== inviteToken) return;
        parsedInvite = invite;
      })
      .catch(() => {
        if (token === inviteToken) parsedInvite = null;
      });
  });
  let hasBlockedImages = writable(false);
  let trackingPixelCount = writable(0);
  let blockedImageCount = writable(0);
  let pgpLocked = writable(false);
  let pgpHasKeys = writable(false);
  const folderLoading = chooseStore(
    source.state?.loading,
    mailboxView?.loading,
    false,
  ) as Readable<boolean>;
  // (All inboxes: the list is loading while its accounts are first read. A
  // refresh behind rows already shown is not "loading": it would hold back
  // the older mail asked for by scrolling to the end.)
  // (a search there is loading until an account has found something)
  let loading = derived(
    [
      folderLoading,
      unifiedOpen,
      unifiedLoading,
      unifiedList,
      searchActiveStore,
      searchingStore,
      searchResultsStore,
    ],
    ([$folder, $unified, $unifiedBusy, $list, $searched, $searching, $results]) => {
      if (!$unified) return Boolean($folder);
      return $searched ? $searching && !$results.length : $unifiedBusy && !$list.rows.length;
    },
  );
  let messageLoading = chooseStore(
    source.state?.messageLoading,
    mailboxView?.messageLoading,
    false,
  ) as Writable<boolean>;
  // Delayed skeleton: only show after SKELETON_DELAY_MS to reduce flicker on fast loads
  const SKELETON_DELAY_MS = 200;
  let showSkeleton = $state(false);
  let skeletonTimeoutId: ReturnType<typeof setTimeout> | null = null;
  $effect(() => {
    const isLoading = $messageLoading;
    if (isLoading) {
      // Start delay timer - only show skeleton if loading takes too long
      skeletonTimeoutId = setTimeout(() => {
        showSkeleton = true;
      }, SKELETON_DELAY_MS);
    } else {
      // Loading finished - clear timer and hide skeleton immediately
      if (skeletonTimeoutId) {
        clearTimeout(skeletonTimeoutId);
        skeletonTimeoutId = null;
      }
      showSkeleton = false;
    }
    return () => {
      if (skeletonTimeoutId) {
        clearTimeout(skeletonTimeoutId);
        skeletonTimeoutId = null;
      }
    };
  });
  let page = chooseWritableStore(source.state?.page, mailboxView?.page, 1) as Writable<number>;
  const folderHasNextPage = chooseStore(
    source.state?.hasNextPage,
    mailboxView?.hasNextPage,
    false,
  ) as Readable<boolean>;
  let hasNextPage = derived(
    [folderHasNextPage, unifiedOpen, unifiedList, searchActiveStore],
    ([$folder, $unified, $list, $searched]) =>
      $unified ? $list.hasMore && !$searched : Boolean($folder),
  );
  let accounts = storeToStore(mailboxView?.accounts, []) as Readable<Row[]>;
  let currentAccount = storeToStore(mailboxView?.currentAccount, '') as Readable<string>;
  // What this account's server offers. An account on a custom IMAP server has
  // mail only, so the links to Contacts, Calendar and Tasks are left out.
  // Read again when a server is saved for the account (capabilitiesVersion).
  const accountCapabilities = $derived.by(() => {
    void $capabilitiesVersion;
    return capabilitiesFor($currentAccount || Local.get('email'));
  });
  // The storage meter links to Forward Email billing, except in store builds
  // and for an account whose storage is on its own mail server.
  const noBillingLink = $derived(hidePurchaseLinks || !accountCapabilities.storagePlan);
  let accountMenuOpen = storeToStore(mailboxView?.accountMenuOpen, false) as Writable<boolean>;
  let sidebarOpen = chooseWritableStore(
    source.state?.sidebarOpen,
    mailboxView?.sidebarOpen,
    true,
  ) as Writable<boolean>;
  let mobileReader = storeToStore(mailboxView?.mobileReader, false) as Writable<boolean>;
  let readerClosing = $state(false);
  let layoutModeStore = storeToStore(mailboxView?.layoutMode, 'full') as Readable<string>;
  let showFiltersStore = chooseWritableStore(
    source.state?.showFilters,
    mailboxView?.showFilters,
    false,
  ) as Writable<boolean>;
  let sortOrder = chooseWritableStore(
    source.state?.sortOrder,
    mailboxView?.sortOrder,
    'newest',
  ) as Writable<string>;
  let selectedConversationCount = chooseStore(
    source.state?.selectedConversationCount,
    mailboxView?.selectedConversationCount,
    0,
  ) as Readable<number>;
  let bulkMoveOpen = chooseWritableStore(
    source.state?.bulkMoveOpen,
    mailboxView?.bulkMoveOpen,
    false,
  ) as Writable<boolean>;
  let bulkLabelOpen = $state(false);
  let bulkMoreOpen = $state(false);
  let availableMoveTargets = chooseStore(
    source.state?.availableMoveTargets,
    mailboxView?.availableMoveTargets,
    [],
  ) as Readable<Folder[]>;
  let availableLabels = chooseStore(
    source.state?.availableLabels,
    mailboxView?.availableLabels,
    [],
  ) as Readable<Row[]>;
  let profileNameStore = storeToStore(profileName, '') as Readable<string>;
  let profileImageStore = storeToStore(profileImage, '') as Readable<string>;

  // Folder management state
  let expandedFolders = storeToStore(source.state?.expandedFolders, new Set()) as Readable<
    Set<string>
  >;
  let folderContextMenu = storeToStore(source.state?.folderContextMenu, null) as Writable<Row>;
  let folderOperationInProgress = storeToStore(
    source.state?.folderOperationInProgress,
    false,
  ) as Readable<boolean>;

  // Performance: Track last selected message to prevent unnecessary reloads
  // (by accountMessageKey, as is the one being loaded)
  let lastSelectedMessageId: string | null = null;
  let messageLoadInProgress = false;
  let messageLoadSequence = 0;
  let messageLoadAbort: AbortController | null = null;
  let activeMessageLoad = 0;
  let activeMessageId: string | null = null;
  let savedSearchesStore = storeToStore(searchStore?.state?.savedSearches, []) as Readable<Row[]>;
  const availableMoveTargetsFromStore = $derived(
    $folders ? $folders.filter((f: { path?: string }) => f.path && f.path !== $selectedFolder) : [],
  );
  const availableLabelsFromStore = $derived($availableLabels || []);
  // Key by the canonical (lowercased) keyword so a message's server-normalized
  // keyword (e.g. "work") matches its case-preserved definition (e.g. "Work").
  const labelMap = $derived(
    new Map(
      (availableLabelsFromStore || []).map(
        (l: { id?: string; keyword?: string; value?: string; name?: string }) => [
          canonicalizeLabelKeyword(l.id || l.keyword || l.value || l.name),
          l,
        ],
      ),
    ),
  );
  const labelPalette = LABEL_PALETTE;
  let labelPaletteIndex = 0;
  const layoutModeValue = $derived($layoutModeStore || 'full');
  const isProductivityLayout = $derived(layoutModeValue === 'full');
  // (An earlier version kept "below" beside the layout, on this device.)
  if (localStorage.getItem('fe:reader-below')) {
    const wasBelow = localStorage.getItem('fe:reader-below') === 'true';
    localStorage.removeItem('fe:reader-below');
    if (wasBelow && untrack(() => layoutModeValue) === 'classic') setReaderPane('below');
  }
  let lastLayoutMode = $state('full');
  // Share of the list + reader width the message list takes in the classic
  // layout. Saved so it is the same after a restart or an app update.
  const VERTICAL_SPLIT_KEY = 'fe:reader-split';
  const VERTICAL_SPLIT_MIN = 0.25;
  const VERTICAL_SPLIT_MAX = 0.75;
  const VERTICAL_SPLIT_DEFAULT = 0.45;
  const clampVerticalSplit = (value: number) =>
    Math.min(VERTICAL_SPLIT_MAX, Math.max(VERTICAL_SPLIT_MIN, value));
  const readSavedVerticalSplit = () => {
    try {
      const saved = Number(localStorage.getItem(VERTICAL_SPLIT_KEY));
      return saved > 0 ? clampVerticalSplit(saved) : VERTICAL_SPLIT_DEFAULT;
    } catch {
      return VERTICAL_SPLIT_DEFAULT;
    }
  };
  const saveVerticalSplit = () => {
    try {
      localStorage.setItem(VERTICAL_SPLIT_KEY, verticalSplit.toFixed(3));
    } catch {
      // Storage can be full or blocked; the width then lasts for this session.
    }
  };
  let verticalSplit = $state(readSavedVerticalSplit());
  let resizingVertical = $state(false);
  let messagesPaneEl: HTMLElement | null = $state(null);
  let readerPaneEl: HTMLElement | null = $state(null);
  // Last anchor row id for shift+click range selection. Updated on plain
  // and cmd/ctrl+click; range select then spans from anchor to clicked row
  // in the currently visible list order.
  let lastSelectionAnchorId: string | null = $state(null);
  // The row a Shift+Arrow selection has reached (the other end from the
  // anchor), so the reader pane does not have to follow it.
  let selectionCursorId: string | null = $state(null);

  // Classic layout mode (vertical split) on desktop - switches to fullscreen at 900px
  const isVerticalDesktop = $derived.by(() => !isProductivityLayout && !isClassicMobileViewport());
  // The reader under the list (View > Reading pane > Below): the same split,
  // across the window, with its own saved height.
  const splitBelow = $derived(isVerticalDesktop && readerBelow);
  const BELOW_SPLIT_KEY = 'fe:below-split';
  const readSavedBelowSplit = () => {
    try {
      const saved = Number(localStorage.getItem(BELOW_SPLIT_KEY));
      return saved > 0 ? clampVerticalSplit(saved) : 0.45;
    } catch {
      return 0.45;
    }
  };
  let belowSplit = $state(readSavedBelowSplit());
  const saveBelowSplit = () => {
    try {
      localStorage.setItem(BELOW_SPLIT_KEY, belowSplit.toFixed(3));
    } catch {
      // Storage can be full or blocked; the height then lasts for this session.
    }
  };
  const shellStyle = $derived.by(() => {
    const styles = [`--fe-sidebar-width: ${sidebarWidth}px`];
    if (isVerticalDesktop) {
      const split = splitBelow ? belowSplit : verticalSplit;
      styles.push(
        `--fe-message-fr: ${split.toFixed(3)}fr`,
        `--fe-reader-fr: ${(1 - split).toFixed(3)}fr`,
      );
    }
    return styles.join('; ');
  });

  const startVerticalResize = (event: MouseEvent) => {
    if (!isVerticalDesktop) return;
    resizingVertical = true;
    window.addEventListener('mousemove', onVerticalResize);
    window.addEventListener('mouseup', stopVerticalResize);
    window.addEventListener('mouseleave', stopVerticalResize);
    event.preventDefault();
  };

  const onVerticalResize = (event: MouseEvent) => {
    if (!resizingVertical || !messagesPaneEl || !readerPaneEl || !isVerticalDesktop) return;
    const messagesRect = messagesPaneEl.getBoundingClientRect();
    const readerRect = readerPaneEl.getBoundingClientRect();
    if (splitBelow) {
      const height = readerRect.bottom - messagesRect.top;
      if (height <= 0) return;
      const from = Math.min(Math.max(event.clientY - messagesRect.top, 0), height);
      belowSplit = clampVerticalSplit(from / height);
      return;
    }
    const rtl = isRtl();
    const total = rtl ? messagesRect.right - readerRect.left : readerRect.right - messagesRect.left;
    if (total <= 0) return;
    const from = rtl ? messagesRect.right - event.clientX : event.clientX - messagesRect.left;
    const offset = Math.min(Math.max(from, 0), total);
    const ratio = offset / total;
    verticalSplit = clampVerticalSplit(ratio);
  };

  const stopVerticalResize = () => {
    if (!resizingVertical) return;
    resizingVertical = false;
    if (splitBelow) saveBelowSplit();
    else saveVerticalSplit();
    window.removeEventListener('mousemove', onVerticalResize);
    window.removeEventListener('mouseup', stopVerticalResize);
    window.removeEventListener('mouseleave', stopVerticalResize);
  };
  // Removed - was causing loops (mobileReader sync)

  let contextMenuVisible = $state(false);
  let contextMenuX = $state(0);
  let contextMenuY = $state(0);
  let contextMenuMessage = $state<Row>(null);
  let contextMenuConversation = $state<Row>(null);
  let contextMenuFlipX = $state(false);
  let contextMenuFlipY = $state(false);
  let contextMenuEl: HTMLElement | null = $state(null);
  let contextMoveOpen = $state(false);
  let contextLabelOpen = $state(false);
  let contextSubmenusEnabled = $state(true);
  // Mobile renders context submenus inline (accordion) instead of side
  // flyouts, which cut off at the viewport edge on small screens.
  let contextMenuIsMobile = $state(false);
  let contextSubmenuFlipX = $state(false);
  let contextSubmenuFlipY = $state(false);
  let contextSubmenuShiftY = $state(0);
  let contextSubmenuMaxHeight = $state(0);
  let contextMoveSubmenuEl = $state<HTMLElement | null>(null);
  let contextLabelSubmenuEl = $state<HTMLElement | null>(null);

  // Confirmation dialogs
  let aboutDialogOpen = $state(false);
  let confirmDialogVisible = $state(false);
  let confirmDialogTitle = $state('');
  let confirmDialogMessage = $state('');
  let confirmDialogAction = $state<(() => void) | null>(null);
  let confirmDialogDanger = $state(false);

  // Outbox state
  let outboxSelected = $state(false);
  let outboxItems = $state<Row[]>([]);
  let outboxStats = $state({ pending: 0, sending: 0, failed: 0, sent: 0 });
  let selectedOutboxItem = $state<Row>(null);
  let previousFolder: string | null = null;

  // Swipes on rows, pull to refresh and swipes in the reader. Gated on the
  // phone width alone, a phone turned sideways and every tablet had none.
  // A mouse sends no touches, so this only matters where a finger does.
  const touchPrimary = isTouchPrimary();
  const swipesEnabled = () => touchPrimary || window.innerWidth <= 640;

  // Pull-to-refresh state
  const pullStartMaxOffset = 80;
  let pullToRefreshActive = $state(false);
  let pullDistance = $state(0);
  let pullStartY = 0;
  let isPulling = $state(false);
  // True while a released pull animates back to rest (see handlePullEnd).
  let pullSettling = $state(false);
  let pullSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let isRefreshing = $state(false);
  let refreshAnimating = $state(false);
  let refreshAnimationTimer: ReturnType<typeof setTimeout> | null = null;

  // Swipe gesture state for email list. A touch only becomes a swipe once it
  // moves sideways: until then the row it started on is kept outside Svelte
  // state (swipeCandidateId), so a tap (checking a message, opening one)
  // changes nothing on the row. Marking the row as swiped on touchstart gave
  // every tap a compositor layer (will-change: transform) that was dropped
  // again 200ms later; on iOS that layer churn, on top of the selection
  // change, is where WebKit's content process went down.
  let swipeCandidateId: string | null = null;
  let swipeItemId = $state<string | null>(null);
  let swipeDistance = $state(0);
  let swipeStartX = 0;
  let swipeStartY = 0;
  let swiping = $state(false);
  let swipeStartTime = 0;
  let swipeVelocity = 0;
  let swipeAnimating = $state(false);
  let swipeThresholdCrossed = false;
  // A finger that moved sideways on a row was not tapping it. Android sends no
  // click for that; an iPhone still does after a short drag, and the row that
  // was nudged and let go opened. The click comes right after the touch, so
  // one that comes later (a mouse) is not held back.
  let swipeMoved = false;
  let ignoreRowClickUntil = 0;

  // Reader swipe navigation state
  let readerSwipeStartX = 0;
  let readerSwipeStartY = 0;
  let readerSwipeDistance = $state(0);
  let readerSwiping = $state(false);
  let readerSwipeDirection = $state<string | null>(null);
  let iframeEdgeBackGesture = false;

  // Drag and drop state
  let draggedItem = $state.raw<Row>(null);
  // Set to the full multi-select group when the user drags a row that's
  // part of an active multi-selection. Single-row drags hold a one-item
  // array. The drop handler iterates this list so shift-click + drag
  // moves the entire set in one gesture.
  let draggedItems = $state.raw<Row[]>([]);
  let dragOverFolder = $state<string | null>(null);
  let dragEnterCounter = 0;
  let dragScrollInterval: ReturnType<typeof setInterval> | null = null;

  async function loadOutboxItems() {
    try {
      outboxItems = await listOutbox();
      if (selectedOutboxItem) {
        selectedOutboxItem = outboxItems.find((it) => it.id === selectedOutboxItem?.id) || null;
      }
      outboxStats = await getOutboxStats();
    } catch {}
  }

  async function handleDeleteOutbox(item: Row) {
    const isScheduled = item.status === 'scheduled';
    const title = isScheduled
      ? i18n.t('ui.mail.mailbox.outbox.cancelTitle')
      : i18n.t('ui.mail.mailbox.outbox.deleteTitle');
    const message = isScheduled
      ? i18n.t('ui.mail.mailbox.outbox.cancelMessage')
      : i18n.t('ui.mail.mailbox.outbox.deleteMessage');

    showConfirmDialog(
      title,
      message,
      async () => {
        try {
          if (isScheduled) {
            // Use cancelScheduledEmail for scheduled items - handles server cancellation
            const result = await cancelScheduledEmail(item.id);
            if (!result.success) {
              showToast(result.error || i18n.t('ui.mail.mailbox.outbox.cancelFailed'), 'error');
              return;
            }
          } else {
            await deleteOutboxItem(item.id);
          }
          await loadOutboxItems();

          // Clear selection if we deleted the selected item
          if (selectedOutboxItem?.id === item.id) {
            selectedOutboxItem = null;
          }
        } catch (err) {
          console.error('[Mailbox] Failed to delete outbox item:', err);
          showToast(i18n.t('ui.mail.mailbox.outbox.deleteFailed'), 'error');
        }
      },
      true, // danger styling
    );
  }

  function formatScheduledTime(timestamp: number | string | Date) {
    if (!timestamp) return $t('outbox.scheduled');
    const date = new Date(timestamp);
    const now = new Date();
    const isToday = date.toDateString() === now.toDateString();
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const isTomorrow = date.toDateString() === tomorrow.toDateString();

    const timeStr = date.toLocaleTimeString(i18n.getFormattingLocale(), {
      hour: 'numeric',
      minute: '2-digit',
    });

    if (isToday) {
      return $t('ui.mail.mailbox.outbox.todayAt', { time: timeStr });
    } else if (isTomorrow) {
      return $t('ui.mail.mailbox.outbox.tomorrowAt', { time: timeStr });
    } else {
      return date.toLocaleDateString(i18n.getFormattingLocale(), {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
    }
  }

  function selectOutbox() {
    closeUnified();
    closeDrawer();
    outboxSelected = true;
    selectedOutboxItem = null;
    loadOutboxItems();
    if (isProductivityLayout) {
      closeReaderFullscreen({ updateUrl: false }); // Outbox has separate URL handling
    }
    // Close compose view if open
    if (mailboxView?.composeModal?.close) {
      mailboxView.composeModal.close();
    }
  }

  function selectOutboxItem(item: Row) {
    selectedOutboxItem = item;
    // Open mobile reader if on mobile, in productivity layout, or classic at narrow width
    if (isProductivityLayout || isClassicMobileViewport()) {
      mobileReader.set?.(true);
      if (mailboxView?.mobileReader?.set) {
        mailboxView.mobileReader.set(true);
      }
    }
  }

  // Outbox refresh moved to manual trigger (was causing loops)
  let searchSuggestionsVisible = $state(false);
  // null (not undefined) to match the Input component's `ref = $bindable(null)`
  // fallback — Svelte rejects bind:ref to an undefined value with a fallback.
  let searchInputEl: HTMLInputElement | null = $state(null);
  let selectionMode = $state(false);
  // The checkboxes go away again with the last selected row: unchecked by
  // hand, or archived, deleted or moved by an action on the selection.
  $effect(() => {
    if (selectionMode && !($selectedConversationIds || []).length) selectionMode = false;
  });
  // Escape lets go of the checked rows (however they were checked), after
  // closing a menu that is open over the list.
  $effect(() => {
    if (!selectionMode && !($selectedConversationIds || []).length) return;
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('input, textarea, [contenteditable="true"], [role="dialog"]')) return;
      if ($bulkMoveOpen || bulkLabelOpen || bulkMoreOpen || sortMenuOpen || labelMenuOpen) {
        bulkMoveOpen?.set?.(false);
        bulkLabelOpen = false;
        bulkMoreOpen = false;
        sortMenuOpen = false;
        labelMenuOpen = false;
        return;
      }
      clearSelection();
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  });
  let sortMenuOpen = $state(false);
  let labelMenuOpen = $state(false);
  let readerMoveOpen = $state(false);
  let readerMoveMenuFlip = $state(false);
  let readerMoveBtnEl: HTMLElement | undefined = $state();
  let readerHeaderMoveOpen = $state(false);
  let readerLabelMenuOpen = $state(false);
  let readerLabelMenuFlip = $state(false);
  let readerLabelBtnEl: HTMLElement | undefined = $state();
  let readerTransitionCount = $state(0);
  let labelModalVisible = $state(false);
  let labelModalSaving = $state(false);
  let labelModalError = $state('');
  let labelFormName = $state('');
  let labelFormColor = $state('');
  let shortcutsHelpOpen = $state(false);

  $effect(() => {
    if (sortMenuOpen) {
      tick().then(() => {
        positionDropdown('[data-sort-toggle] > button', '[data-sort-toggle] > div:last-child');
      });
    }
  });

  $effect(() => {
    if (labelMenuOpen) {
      tick().then(() => {
        positionDropdown('[data-labels-toggle] > button', '[data-labels-dropdown]');
      });
    }
  });

  const readerTransitioning = $derived(readerTransitionCount > 0);

  const holdReaderTransition = () => {
    readerTransitionCount += 1;
    return () => {
      readerTransitionCount = Math.max(0, readerTransitionCount - 1);
    };
  };

  // Track expanded conversations in memory only (no persistence)
  // Store-backed so Svelte reacts immediately without waiting for other state changes
  const expandedConversations = writable(new Set());

  // Track which individual thread messages are expanded (Gmail-like independent expand/collapse)
  const expandedThreadMessages = writable(new Set());

  // Cache message bodies for thread messages (Gmail-like - keeps bodies loaded when expanded)
  // Map of accountMessageKey -> { body: string, attachments: array, loading: boolean }
  // (All inboxes: two accounts can each have a message with the same id)
  const threadMessageBodies = writable(new Map());
  // Bodies are processed HTML, often with inline images as data URLs, and
  // this map used to keep every one ever expanded until the account changed.
  // Over a long session that is hundreds of megabytes sitting in the
  // renderer. Keep the most recent ones and drop the rest, except bodies of
  // messages that are still expanded on screen.
  const MAX_THREAD_BODIES = 40;
  const withThreadBody = (map: Map<string, unknown>, id: string, value: unknown) => {
    const next = new Map(map);
    next.delete(id);
    next.set(id, value);
    if (next.size > MAX_THREAD_BODIES) {
      const expanded = get(expandedThreadMessages);
      for (const key of next.keys()) {
        if (next.size <= MAX_THREAD_BODIES) break;
        if (key !== id && !expanded.has(key)) next.delete(key);
      }
    }
    return next;
  };

  // In the threaded view the message being left may stay expanded. Its body
  // moves to the thread cache so its article keeps showing it, rather than
  // falling back to the snippet and loading it again. Runs before anything
  // clears the reader body.
  const stashLeavingThreadBody = (next: Message | undefined) => {
    const leaving = get(selectedMessage) as Message | null;
    const leavingId = leaving?.id && accountMessageKey(leaving);
    const leavingBody = get(messageBody);
    if (
      !leavingId ||
      leavingId === accountMessageKey(next as Message) ||
      !leavingBody ||
      !get(expandedThreadMessages).has(leavingId) ||
      get(threadMessageBodies).get(leavingId)?.body
    ) {
      return;
    }
    const leavingAttachments = get(attachments) || [];
    threadMessageBodies.update((map) =>
      withThreadBody(map, leavingId, {
        body: leavingBody,
        attachments: leavingAttachments,
        trackingPixels: get(trackingPixelCount),
        blockedImages: get(blockedImageCount),
        loading: false,
      }),
    );
  };

  // Load and cache a thread message body
  const loadThreadMessageBody = async (msg: Row) => {
    if (!msg?.id) return;
    const key = accountMessageKey(msg);

    const loadAccount = Local.get('email') || 'default';

    const bodies = get(threadMessageBodies);
    const known = bodies.get(key);
    if (known && !known.loading && !known.error) {
      return; // Already loaded
    }

    // Mark as loading
    threadMessageBodies.update((map) =>
      withThreadBody(map, key, { body: '', attachments: [], loading: true }),
    );

    try {
      await mailService.loadMessageDetail(msg, {
        onBody: (body, extras) => {
          if ((Local.get('email') || 'default') !== loadAccount) return;
          // Process quoted content for collapsible display
          const processedBody = processQuotedContent(body, { collapseByDefault: true });
          threadMessageBodies.update((map) =>
            withThreadBody(map, key, {
              ...(map.get(key) || {}),
              body: processedBody,
              textPart: extras?.textPart || '',
              loading: false,
            }),
          );
          // Initialize quote toggles after next tick
          tick().then(() => {
            const container = document.querySelector<HTMLElement>(`[data-message-id="${msg.id}"]`);
            if (container) initQuoteToggles(container);
          });
        },
        onTextPart:
          messageFormat === 'html'
            ? undefined
            : (textPart) => {
                if ((Local.get('email') || 'default') !== loadAccount) return;
                threadMessageBodies.update((map) =>
                  withThreadBody(map, key, { ...(map.get(key) || {}), textPart }),
                );
              },
        onAttachments: (atts) => {
          if ((Local.get('email') || 'default') !== loadAccount) return;
          threadMessageBodies.update((map) =>
            withThreadBody(map, key, { ...(map.get(key) || {}), attachments: atts || [] }),
          );
        },
        onImageStatus: (status) => {
          if ((Local.get('email') || 'default') !== loadAccount) return;
          threadMessageBodies.update((map) =>
            withThreadBody(map, key, {
              ...(map.get(key) || {}),
              trackingPixels: status.trackingPixelCount || 0,
              blockedImages: status.blockedRemoteImageCount || 0,
            }),
          );
        },
      });
      // (a failed request ends without a body, and without throwing)
      if (get(threadMessageBodies).get(key)?.loading) throw new Error('No message body');
    } catch (err) {
      if ((Local.get('email') || 'default') !== loadAccount) return;
      console.warn('[loadThreadMessageBody] Failed to load body for message:', msg.id, err);
      threadMessageBodies.update((map) =>
        withThreadBody(map, key, { body: '', attachments: [], loading: false, error: true }),
      );
    }
  };

  // Show the blocked images of an expanded message that is not the open one
  const loadThreadMessageImages = (id: string, { includeTrackingPixels = false } = {}) => {
    threadMessageBodies.update((map) => {
      const entry = map.get(id);
      if (!entry?.body) return map;
      return withThreadBody(map, id, {
        ...entry,
        body: restoreBlockedImages(entry.body, { includeTrackingPixels }),
        trackingPixels: includeTrackingPixels ? 0 : entry.trackingPixels,
        blockedImages: 0,
      });
    });
  };

  // Reference to message list container for scrolling. $state so the infinite-
  // scroll $effect re-binds the observer when the element (re)mounts.
  let messageListWrapper = $state<HTMLElement | undefined>();
  // Note: messageBodyContainer removed - email body now rendered in EmailIframe
  let outboxMessageBodyContainer: HTMLElement | undefined;
  let infiniteScrollSentinel = $state<HTMLElement | undefined>();
  let menuUnlisten: (() => void) | null = null;
  let checkMailUnlisten: (() => void) | null = null;
  let mobileBackUnlisten: (() => void) | null = null;

  // Unified breakpoint constants for consistent responsive behavior
  const BREAKPOINT_MOBILE = 640; // phones
  const BREAKPOINT_CLASSIC_MOBILE = 900; // classic layout switches to fullscreen at this width
  const BREAKPOINT_TABLET = 1024; // tablets
  // Reactive viewport width for proper layout updates on resize
  // getLayoutWidth: window.innerWidth, except on a phone whose layout viewport
  // came back wider than the screen (see viewport-guard.ts)
  let viewportWidth = $state(getLayoutWidth());
  const isMobileViewport = () => viewportWidth <= BREAKPOINT_MOBILE;
  const isClassicMobileViewport = () => viewportWidth <= BREAKPOINT_CLASSIC_MOBILE;
  const isTabletViewport = () =>
    viewportWidth > BREAKPOINT_MOBILE && viewportWidth <= BREAKPOINT_TABLET;
  const isMobile = $derived(viewportWidth <= BREAKPOINT_MOBILE);
  // Where the sidebar is a drawer over the list (mailbox.css max-width: 820px).
  const isDrawerViewport = () => viewportWidth <= DRAWER_MAX_WIDTH;
  // Compose is in the sidebar, and on phones in the tab bar. Wider than a
  // phone with the sidebar shut (an iPad in portrait, where it is shut for
  // the list, or a desktop that hid it), there was none, so the header has it.
  const showHeaderCompose = $derived(!isMobile && !$sidebarOpen);
  // The preview drops the top bar and moves its contents into the panes.
  // Only above the drawer breakpoint: below it the sidebar is an overlay and
  // the top bar is the only way to open it.
  const nativeShell = $derived(layoutPreview && viewportWidth > DRAWER_MAX_WIDTH);
  // A large folder's first sync, shown at the foot of the sidebar until done.
  const firstSyncShown = $derived(
    $syncProgress.active && $syncProgress.stage === 'backfill' && $syncProgress.total > 0,
  );
  const firstSyncPercent = $derived(
    firstSyncShown
      ? Math.min(100, Math.floor(($syncProgress.current / $syncProgress.total) * 100))
      : 0,
  );
  // True once macOS has given the window an overlay title bar. The pane
  // headers are then what the window is dragged by.
  const dragRegion = $derived(nativeShell && $titlebarOverlay ? '' : undefined);
  // The list toolbar goes away only once the list has settled as empty with
  // no filter or search on (a search that finds nothing kept moving the
  // search field under the caret). The preview needs the same answer in a
  // second place, to decide which row carries the sidebar toggle.
  const listToolbarVisible = $derived.by(() =>
    Boolean(
      $searchActiveStore ||
      $filteredConversations.length ||
      $filteredMessages.length ||
      !showEmptyState ||
      $unreadOnly ||
      $hasAttachmentsOnly ||
      $starredOnly ||
      ($filterByLabel && $filterByLabel.length),
    ),
  );
  // Layout preview with the list filling the window: the search sits in the
  // middle of the title row instead of in a full-width band of its own.
  const searchInTitleRow = $derived(nativeShell && isProductivityLayout && listToolbarVisible);
  const selectedFolderUnread = $derived.by(
    () => Number((visibleFolders || []).find((f) => f.path === $selectedFolder)?.count) || 0,
  );
  // The list title in the preview reads as the sidebar does ("Inbox"), not as
  // the IMAP path ("INBOX").
  // A system folder (Inbox, Drafts, Sent...) is named in the chosen language.
  // English keeps the name the server gives it, as every other folder does in
  // any language. A folder's icon says which system folder it is.
  const SYSTEM_FOLDER_KEYS: Record<string, string> = {
    inbox: 'folders.inbox',
    drafts: 'folders.drafts',
    sent: 'folders.sent',
    'sent mail': 'folders.sent',
    'sent items': 'folders.sent',
    archive: 'folders.archive',
    junk: 'folders.spam',
    spam: 'folders.spam',
    trash: 'folders.trash',
    deleted: 'folders.trash',
    flagged: 'folders.starred',
  };
  const folderDisplayName = (folder: Row, language: string) => {
    const key = language !== 'en' && SYSTEM_FOLDER_KEYS[String(folder?.icon || '').toLowerCase()];
    return key ? i18n.t(key) : folder?.name || folder?.path;
  };
  const selectedFolderLabel = $derived.by(
    () =>
      folderDisplayName(
        (visibleFolders || []).find((f) => f.path === $selectedFolder),
        $locale,
      ) || $selectedFolder,
  );
  const closeDrawer = () => {
    if (isDrawerViewport() && get(sidebarOpen)) sidebarOpen.set(false);
  };
  // Check both messages and conversations to avoid flicker from debounced conversations
  const listIsEmpty = $derived(
    $threadingEnabled
      ? !$filteredConversations.length && !$filteredMessages.length
      : !$filteredMessages.length,
  );
  const syncingSelectedFolder = $derived(
    $syncProgress.active &&
      !$searchActiveStore &&
      (!$syncProgress.folder || $syncProgress.folder === $selectedFolder),
  );

  // Folder change tracking removed (was causing loops) - skeleton shown via $loading instead

  // Delayed empty state: only show after settling to avoid flicker
  const EMPTY_STATE_DELAY_MS = 600;
  let showEmptyState = $state(false);
  // Reported by GetStartedCard; swaps the Inbox Zero copy for a welcome while
  // the setup checklist is showing.
  let getStartedVisible = $state(false);
  let emptyStateTimeoutId: ReturnType<typeof setTimeout> | null = null;
  $effect(() => {
    const shouldBeEmpty =
      listIsEmpty && !$loading && !syncingSelectedFolder && !messageLoadInProgress;
    if (shouldBeEmpty) {
      // Delay showing empty state to allow debounced data to settle
      if (!emptyStateTimeoutId) {
        emptyStateTimeoutId = setTimeout(() => {
          showEmptyState = true;
        }, EMPTY_STATE_DELAY_MS);
      }
    } else {
      // Immediately hide empty state when we have data or are loading
      if (emptyStateTimeoutId) {
        clearTimeout(emptyStateTimeoutId);
        emptyStateTimeoutId = null;
      }
      showEmptyState = false;
    }
  });

  // Show skeleton when loading or when list appears empty but we haven't settled yet.
  // Delayed by LIST_SKELETON_DELAY_MS so fast IDB/mem-cache reads can populate messages
  // before the skeleton ever renders — eliminates flicker on folder switching.
  const LIST_SKELETON_DELAY_MS = 150;
  const wantListSkeleton = $derived(
    listIsEmpty && ($loading || syncingSelectedFolder || !showEmptyState),
  );
  let showListSkeleton = $state(false);
  let listSkeletonTimeoutId: ReturnType<typeof setTimeout> | null = null;
  $effect(() => {
    if (wantListSkeleton) {
      if (!listSkeletonTimeoutId) {
        listSkeletonTimeoutId = setTimeout(() => {
          showListSkeleton = true;
        }, LIST_SKELETON_DELAY_MS);
      }
    } else {
      if (listSkeletonTimeoutId) {
        clearTimeout(listSkeletonTimeoutId);
        listSkeletonTimeoutId = null;
      }
      showListSkeleton = false;
    }
  });

  const isMessageStarred = (item: Row) => {
    if (!item) return false;
    if (item.is_starred) return true;
    if (Array.isArray(item.flags) && item.flags.includes('\\Flagged')) return true;
    if (Array.isArray(item.messages)) {
      return item.messages.some((m: Row) => isMessageStarred(m));
    }
    return false;
  };

  const PREVIEWABLE_IMAGE_TYPES = new Set([
    'image/gif',
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
    'image/bmp',
    'image/apng',
    'image/avif',
  ]);

  const PREVIEWABLE_EXTENSIONS = new Set([
    'gif',
    'png',
    'jpeg',
    'jpg',
    'webp',
    'bmp',
    'apng',
    'avif',
  ]);

  const isPreviewableImage = (att: Row) => {
    const type = (att?.contentType || att?.mimeType || att?.type || '').toLowerCase();
    if (PREVIEWABLE_IMAGE_TYPES.has(type)) return true;
    const name = (att?.name || att?.filename || '').toLowerCase();
    const ext = name.includes('.') ? name.split('.').pop() : '';
    return ext ? PREVIEWABLE_EXTENSIONS.has(ext) : false;
  };

  // Full-size image preview. Renders att.href, which is already a data: URL on
  // every path that sets it, so nothing is fetched or decoded to open this and
  // there is no object URL to revoke. Attachments that arrive without an href
  // (the message-detail path marks those needsDownload) keep the old
  // click-to-download behavior rather than showing a broken frame.
  // Structural, not the declared Attachment interface: the runtime objects that
  // sanitizeAttachments produces carry name/href, which that interface does not
  // yet describe.
  type PreviewAttachment = {
    name?: string;
    filename?: string;
    href?: string;
    size?: number;
    contentType?: string;
    mimeType?: string;
    type?: string;
  };

  let previewImages = $state<PreviewAttachment[]>([]);
  let previewIndex = $state(0);
  let previewMessage = $state<Message | null>(null);
  let previewOpen = $state(false);
  const previewCurrent = $derived<PreviewAttachment | null>(previewImages[previewIndex] || null);

  const openImagePreview = (
    list: PreviewAttachment[],
    att: PreviewAttachment,
    message: Message | null,
  ) => {
    const images = (list || []).filter((a) => isPreviewableImage(a) && a.href);
    const idx = images.indexOf(att);
    if (idx === -1) return;
    previewImages = images;
    previewIndex = idx;
    previewMessage = message;
    previewOpen = true;
  };

  const downloadPreviewImage = () => {
    if (!previewCurrent || !previewMessage) return;
    mailService.downloadAttachment(previewCurrent, previewMessage);
  };

  const stepImagePreview = (delta: number) => {
    if (previewImages.length < 2) return;
    previewIndex = (previewIndex + delta + previewImages.length) % previewImages.length;
  };

  const handlePreviewKeydown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      stepImagePreview(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      stepImagePreview(1);
    }
  };

  /**
   * Sanitize outbox HTML preview to prevent XSS.
   * Outbox items may contain user-composed HTML that has not been
   * server-sanitized, so we must run DOMPurify before rendering.
   */
  // Create a DOMPurify instance with the hook pre-registered so it isn't
  // added repeatedly on every call to sanitizeOutboxHtml.
  const outboxPurify = DOMPurify();
  outboxPurify.addHook('afterSanitizeAttributes', (node) => {
    // Strip all on* event handler attributes (covers onerror, onload, onclick, etc.)
    for (const attr of [...node.attributes]) {
      if (attr.name.startsWith('on')) node.removeAttribute(attr.name);
    }
    // Ensure links open safely in new tab
    if (node.tagName === 'A') {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });

  // The queued message renders in the app's own DOM and can carry a forwarded
  // or quoted message from someone else, so it also gets the quoted-message
  // treatment (sanitizeQuotedHtml): no remote loads the user did not allow,
  // and nothing positioned over the app.
  const sanitizeOutboxHtml = (html: string): string => {
    if (!html) return '';
    return outboxPurify.sanitize(sanitizeQuotedHtml(html), {
      USE_PROFILES: { html: true },
      ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|ftp):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i,
      FORBID_TAGS: [
        'script',
        'style',
        'iframe',
        'object',
        'embed',
        'form',
        'input',
        'textarea',
        'select',
        'button',
      ],
    });
  };

  const formatAttachmentSize = (bytes: number) => {
    if (!bytes) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  // Print the open message on a page of its own (utils/print-message.ts):
  // the toolbar's printer, the "…" menu and Ctrl+P. As the reader shows it:
  // formatted or as text, with the pictures it loaded.
  const printOpenMessage = async () => {
    const msg = get(selectedMessage);
    // (nothing to print from a terminal: its print controls are hidden too)
    if (!msg || navigator.userAgent.includes('ForwardEmailCLI')) return false;
    const html = get(messageBody) || '';
    if (!html && !readerView.text) {
      showToast(i18n.t('ui.mail.mailbox.print.waitLoad'), 'info');
      return true;
    }
    const fromList = extractAddressList(msg, 'from');
    try {
      await printMessage(
        {
          subject: msg.subject,
          from: fromList.length ? displayAddresses(fromList).join(', ') : msg.from,
          to: recipientsList.join(', '),
          cc: ccList.join(', '),
          date: msg.date,
          html,
          plainText: readerView.plainText,
          text: readerView.plainText ? readerView.text || htmlToPlainText(html) : '',
          attachments: readerAttachments.map((att) => ({
            name: att.name || att.filename || '',
            size: formatAttachmentSize(att.size),
          })),
          account: accountOfMessage(msg),
        },
        // (the apps cannot open a tab of their own: they print from a frame)
        { useTab: !isTauri },
      );
    } catch (err) {
      console.error('[Mailbox] Print failed', err);
      showToast(i18n.t('ui.mail.mailbox.print.failed'), 'error');
    }
    return true;
  };

  let isDarkMode = $state(false);

  // Network status tracking for offline banner
  // Uses verified network status instead of raw navigator.onLine (unreliable on Linux,
  // corporate/VPN networks, and after sleep/resume — see discussion #489).
  let isOffline = $state(false);
  let checkingConnectivity = $state(false);
  $effect(() => {
    const unsub = onlineStatus.subscribe((online) => {
      isOffline = !online;
    });
    return unsub;
  });

  const updateThemeState = () => {
    if (typeof document === 'undefined') return;
    isDarkMode = document.body.classList.contains('dark-mode');
  };

  const toggleTheme = async () => {
    const next = isDarkMode ? 'light' : 'dark';
    applyTheme(next);
    updateThemeState();
    try {
      await setSettingValue('theme', next, { account: $currentAccount || Local.get('email') });
    } catch {
      // Ignore remote sync failures; local theme already applied.
    }
  };

  const profileInitials = $derived(getProfileInitials($profileNameStore));
  let showHeaderShortcuts = $state(typeof window !== 'undefined' ? window.innerWidth > 900 : true);

  // Whether to show the lock button. isLockEnabled()/isVaultConfigured() read
  // localStorage directly, so calling them inline in the markup would evaluate
  // once at mount and never again — and this component stays mounted while the
  // user is in Settings turning app lock on. Mirror them into state instead and
  // refresh when crypto-store reports a change.
  let lockUiVisible = $state(isLockEnabled() && isVaultConfigured());
  $effect(() => {
    const refreshLockUi = () => {
      lockUiVisible = isLockEnabled() && isVaultConfigured();
    };
    refreshLockUi();
    globalThis.addEventListener('fe:lock-state-changed', refreshLockUi);
    return () => globalThis.removeEventListener('fe:lock-state-changed', refreshLockUi);
  });

  // Layout preview: inbox unread per account, for the badges on the account
  // rail. The account on screen counts from its live folder list; the others
  // from their cached folder rows, read again when the list of accounts or
  // the current one changes, when the window gets focus, and every minute.
  let otherAccountUnread: Record<string, number> = $state({});
  const currentInboxUnread = $derived.by(() => {
    const inbox = ($folders || []).find(
      (f: { path?: string }) => f.path?.toUpperCase?.() === 'INBOX',
    ) as { count?: number } | undefined;
    return typeof inbox?.count === 'number' ? inbox.count : 0;
  });
  const accountRailUnread = $derived(
    $currentAccount
      ? { ...otherAccountUnread, [$currentAccount]: currentInboxUnread }
      : otherAccountUnread,
  );
  // All inboxes: the same counts, added up for the accounts it includes.
  const unifiedUnreadCount = $derived(unifiedUnread(accountRailUnread, $unifiedAccounts));

  // All inboxes: the sidebar lists every included account, each with its own
  // folders (as Thunderbird's unified folders do), so it does not read as the
  // one account on screen. The account on screen shows its live folders; the
  // others what their cache last held. A folder opens in its own account.
  const UNIFIED_COLLAPSED_KEY = 'fe:unified-sidebar-collapsed';
  let unifiedCollapsedSaved = $state<string[] | null>(
    (() => {
      try {
        const list = JSON.parse(localStorage.getItem(UNIFIED_COLLAPSED_KEY) || 'null');
        return Array.isArray(list) ? list : null;
      } catch {
        return null;
      }
    })(),
  );
  // Until the user opens or closes one, many accounts start closed, all but
  // the current one: thirty with ten folders each are no list to look through.
  const unifiedCollapsed = $derived(
    unifiedCollapsedSaved ??
      ($unifiedAccounts.length > 5
        ? $unifiedAccounts
            .filter((a) => !sameAccount(a, $currentAccount))
            .map((a) => a.toLowerCase())
        : []),
  );
  const toggleUnifiedAccount = (account: string) => {
    const key = account.toLowerCase();
    unifiedCollapsedSaved = unifiedCollapsed.includes(key)
      ? unifiedCollapsed.filter((a) => a !== key)
      : [...unifiedCollapsed, key];
    try {
      localStorage.setItem(UNIFIED_COLLAPSED_KEY, JSON.stringify(unifiedCollapsedSaved));
    } catch {
      // private mode: kept for this visit only
    }
  };
  const unifiedFoldersOf = (account: string) =>
    sameAccount(account, $currentAccount)
      ? $folders
      : $otherAccountFolders[account.toLowerCase()] || [];

  // A kind of folder, for mail that may be of several accounts (All inboxes):
  // each message goes to the folder of that kind in its own account.
  type MoveTarget = string | { role: 'archive' | 'trash' | 'spam' | 'inbox' };
  const ARCHIVE = { role: 'archive' } as const;
  const SPAM = { role: 'spam' } as const;
  const folderFor = (msg: { account?: string | null }, target: MoveTarget): string =>
    typeof target === 'string'
      ? target
      : mailboxStore.actions.folderByRole(accountOfMessage(msg), target.role);

  // All inboxes: where the messages given can be moved. Those of one account
  // go to any of its folders. Messages of several go to a kind of folder
  // every account has, each to its own account's.
  const moveFoldersIn = (targets: Array<{ account?: string | null }>): Row[] => {
    const owners = new Set(targets.map((m) => accountOfMessage(m).toLowerCase()));
    if (owners.size > 1) {
      return [
        { path: $t('folders.archive'), target: ARCHIVE },
        { path: $t('folders.spam'), target: SPAM },
        { path: $t('folders.trash'), target: { role: 'trash' } as const },
      ];
    }
    const account = targets[0] ? accountOfMessage(targets[0]) : $currentAccount;
    return unifiedFoldersOf(account)
      .filter((f: { path?: string }) => f.path && String(f.path).toUpperCase() !== 'INBOX')
      .map((f: { path: string }) => ({ path: f.path, target: f.path as MoveTarget }));
  };
  // A dragged message drops only on a folder of its own account.
  let dragOverAccount = $state('');
  const acceptsDrop = (account: string) =>
    Boolean(draggedItem) &&
    (draggedItems.length ? draggedItems : [draggedItem]).every((item) =>
      sameAccount(accountOfMessage(item as { account?: string }), account),
    );

  // The folder opens in its own account and the sidebar stays as it is, every
  // account with its folders: picking one does not leave that view.
  const openUnifiedFolder = async (account: string, path: string) => {
    if (account !== $currentAccount) {
      keepUnifiedTreeFor(account);
      await mailboxView?.switchAccount?.(account);
    }
    handleSelectFolder(path);
  };
  const showUnified = () => {
    clearTimeout(searchDebounceTimer!);
    openUnified();
    // (on a phone: out of the drawer, and of the reader it was opened over)
    collapseSidebarForMobile();
  };
  $effect(() => {
    // The classic account menu shows the All inboxes count only while open.
    if (!nativeShell && !($accountMenuOpen && $unifiedAvailable)) return;
    const others = ($accounts || [])
      .map((a: { email?: string }) => a?.email || '')
      .filter((email: string) => email && email !== $currentAccount);
    if (!others.length) {
      otherAccountUnread = {};
      return;
    }
    let cancelled = false;
    const refresh = () => {
      cachedInboxUnread(others)
        .then((counts) => {
          if (!cancelled) otherAccountUnread = counts;
        })
        .catch(() => {});
    };
    refresh();
    const timer = setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  });
  // Profile loading moved to onMount subscription

  // Track next page prefetch status for smart pagination
  let nextPagePrefetched = $state(false);
  let prefetchingNextPage = $state(false);
  const operatorSuggestions = [
    { label: 'from:', value: 'from:', type: 'operator' },
    { label: 'to:', value: 'to:', type: 'operator' },
    { label: 'subject:', value: 'subject:', type: 'operator' },
    { label: 'has:attachment', value: 'has:attachment', type: 'operator' },
    { label: 'is:unread', value: 'is:unread', type: 'operator' },
    { label: 'in:all', value: 'in:all', type: 'operator' },
    { label: 'before:2024-01-01', value: 'before:2024-01-01', type: 'operator' },
    { label: 'size:>5MB', value: 'size:>5MB', type: 'operator' },
  ];
  const labelSuggestions = $derived(
    (availableLabelsFromStore || [])
      .slice(0, 8)
      .map(
        (l: {
          name?: string;
          label?: string;
          value?: string;
          id?: string;
          keyword?: string;
          color?: string;
        }) => ({
          label: (l.name || l.label || l.value)!,
          value: `label:${l.id || l.keyword || l.value || l.name}`,
          color: l.color,
          type: 'label',
        }),
      ),
  );
  const savedSearchSuggestions = $derived(
    ($savedSearchesStore || []).map((s: { name: string; query: string }) => ({
      label: s.name,
      value: s.query,
      type: 'saved',
    })) || [],
  );
  const searchSuggestionItems = $derived([
    ...savedSearchSuggestions,
    ...operatorSuggestions,
    ...labelSuggestions,
  ]);
  const filteredSuggestions = $derived(
    ($query || '').trim()
      ? searchSuggestionItems.filter((item: Row) =>
          item.label.toLowerCase().includes(($query || '').toLowerCase()),
        )
      : searchSuggestionItems,
  );

  // Reset showEmailDetails and scroll reader to top when message changes
  let lastSelectedMsgId = '';
  $effect(() => {
    const msgId = $selectedMessage?.id || '';
    if ($selectedMessage && msgId !== lastSelectedMsgId) {
      lastSelectedMsgId = msgId;
      showEmailDetails = false;
      showAllRecipients = false;
      showAllCc = false;
      // Scroll reader pane to top so the metadata header is visible
      if (readerPaneEl) {
        readerPaneEl.scrollTop = 0;
      }
    }
  });

  // Reset outbox recipient expansion when item changes - guard to prevent loop
  let lastOutboxItemId = '';
  $effect(() => {
    const itemId = selectedOutboxItem?.id || '';
    if (selectedOutboxItem && itemId !== lastOutboxItemId) {
      lastOutboxItemId = itemId;
      showAllOutboxRecipients = false;
    }
  });

  // Helper to split comma-separated email strings
  const splitEmailString = (list: unknown) =>
    Array.isArray(list) ? list.flatMap((item) => recipientsToList(item)) : [];

  // Compute recipients list for condensed display
  const recipientsList = $derived(
    $selectedMessage
      ? splitEmailString(
          extractAddressList($selectedMessage, 'to').length
            ? extractAddressList($selectedMessage, 'to')
            : extractAddressList($selectedMessage, 'recipients'),
        )
      : [],
  );

  const displayedRecipients = $derived(
    showAllRecipients === true || recipientsList.length <= 5
      ? recipientsList
      : recipientsList.slice(0, 5),
  );

  const remainingRecipientsCount = $derived(Math.max(0, recipientsList.length - 5));

  // Compute CC list for condensed display
  const ccList = $derived(
    $selectedMessage ? splitEmailString(extractAddressList($selectedMessage, 'cc')) : [],
  );

  const displayedCc = $derived(
    showAllCc === true || ccList.length <= 5 ? ccList : ccList.slice(0, 5),
  );

  const remainingCcCount = $derived(Math.max(0, ccList.length - 5));

  // Compute outbox recipients list for truncation
  const outboxRecipientsList = $derived(splitEmailString(selectedOutboxItem?.emailData?.to || []));
  const displayedOutboxRecipients = $derived(
    showAllOutboxRecipients === true || outboxRecipientsList.length <= 5
      ? outboxRecipientsList
      : outboxRecipientsList.slice(0, 5),
  );
  const remainingOutboxRecipientsCount = $derived(Math.max(0, outboxRecipientsList.length - 5));

  // The rest of the open conversation that the list has not loaded yet,
  // asked of the server in the background while the folder has more pages.
  let wholeThread = $state.raw<{ id: string; messages: Message[] } | null>(null);
  // (an id, so the rows changing during a sync does not start it again)
  const openThreadId = $derived($threadingEnabled ? $selectedConversation?.id || null : null);
  $effect(() => {
    const id = openThreadId;
    if (!id || !$hasNextPage) return;
    const known = untrack(
      () => $selectedConversation?.previewMessages || $selectedConversation?.messages || [],
    );
    const subject = String(known[0]?.subject || '');
    if (known.length < 2 && !/^\s*(re|fwd?|aw|sv|vs)\s*:/i.test(subject)) return;
    if (untrack(() => wholeThread?.id) === id) return;
    let current = true;
    void loadWholeConversation(known, {
      // (All inboxes: the conversation can be another account's)
      account: accountOfMessage(known[0]),
      folder: untrack(() => $selectedFolder),
      isCurrent: () => current,
    }).then((messages) => {
      if (current && messages.length > known.length) wholeThread = { id, messages };
    });
    return () => {
      current = false;
    };
  });
  const threadMessages = $derived.by(() => {
    if (!($threadingEnabled && $selectedConversation)) {
      return $selectedMessage ? [$selectedMessage] : [];
    }
    const base = $selectedConversation.previewMessages || $selectedConversation.messages || [];
    if (wholeThread?.id !== $selectedConversation.id) return base;
    // The list's own rows stay (they carry the latest read and star state)
    const shown = new Set(base.map((m: Row) => String(m.id)));
    const more = wholeThread!.messages.filter((m) => !shown.has(String(m.id)));
    if (!more.length) return base;
    const when = (m: Row) => Number(m?.dateMs ?? Date.parse(String(m?.date))) || 0;
    return [...base, ...more].sort((a, b) => when(a) - when(b));
  });
  // An encrypted message's real subject is known only to the open message
  // (set when it is decrypted). The conversation is built from the list rows,
  // which keep the sender's placeholder unless App Lock lets the real subject
  // be stored, so the open message's subject comes first.
  const threadSubject = $derived(
    $selectedMessage?.pgpEncrypted && $selectedMessage.subject
      ? $selectedMessage.subject
      : $threadingEnabled && $selectedConversation
        ? $selectedConversation.displaySubject ||
          $selectedConversation.subject ||
          $selectedMessage?.subject
        : $selectedMessage?.subject,
  );
  const isThreaded = $derived(threadMessages.length > 1);

  // The sort menu: each field once, with the direction it sorts in. Picking
  // the field it already sorts by reverses it, like its column's header.
  const SORT_MENU_FIELDS: SortField[] = [
    'date',
    'subject',
    'sender',
    'recipient',
    'size',
    'starred',
    'unread',
    'attachment',
  ];
  const SORT_FIELD_LABELS: Partial<Record<SortField, string>> = {
    date: 'columns.date',
    subject: 'columns.subject',
    sender: 'columns.sender',
    recipient: 'columns.recipient',
    cc: 'columns.cc',
    replyTo: 'columns.replyTo',
    size: 'columns.size',
    starred: 'columns.star',
    unread: 'columns.unread',
    attachment: 'columns.attachment',
    answered: 'columns.answered',
    labels: 'columns.labels',
    folder: 'columns.folder',
    account: 'columns.account',
    count: 'columns.count',
  };
  const getSortLabel = (value: string) => {
    const spec = parseSortOrder(value) || { field: 'date' as SortField, desc: true };
    const arrow = spec.desc ? '↓' : '↑';
    return `${$t(SORT_FIELD_LABELS[spec.field] || 'columns.date')} ${arrow}`;
  };
  const sortByField = (field: SortField) => setSortOrder(nextSortOrder($sortOrder, field));
  const buildFilterLabel = (
    unreadOnly: boolean,
    attachmentsOnly: boolean,
    labelFilters: string[],
    labelMapData: Row,
    starred = false,
  ) => {
    const parts = [];
    if (unreadOnly) parts.push($t('list.unread'));
    if (starred) parts.push($t('folders.starred'));
    if (attachmentsOnly) parts.push($t('ui.mail.mailbox.filters.attachments'));
    if (labelFilters && labelFilters.length > 0) {
      labelFilters.forEach((labelId: string) => {
        const label = labelMapData?.get?.(labelId);
        const labelName = label?.name || label?.label || label?.value || labelId;
        parts.push(labelName);
      });
    }
    if (!parts.length) return $t('actions.filters');
    return parts.join(' + ');
  };
  const filterLabel = $derived(
    buildFilterLabel($unreadOnly, $hasAttachmentsOnly, $filterByLabel, labelMap, $starredOnly),
  );
  const pickLabelColor = () => {
    const color = pickLabelColorFromPalette(labelPaletteIndex, labelPalette);
    labelPaletteIndex += 1;
    return color;
  };

  // The new look keeps storage in the account rail's menu, and brings the
  // sidebar meter back only once the mailbox is nearly full (as Settings warns).
  const storageUsedPercent = $derived(
    $storageTotal > 0 ? Math.min(100, Math.round((($storageUsed || 0) / $storageTotal) * 100)) : 0,
  );
  const storageNearlyFull = $derived(storageUsedPercent > 90);
  const accountRailStorage = $derived(
    $storageTotal > 0
      ? {
          used: formatStorage($storageUsed || 0),
          total: formatStorage($storageTotal),
          percent: storageUsedPercent,
          href: noBillingLink ? undefined : 'https://forwardemail.net/my-account/billing',
        }
      : undefined,
  );

  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  const onSearch = (val: string) => {
    // Update query immediately for UI feedback, but debounce actual search
    if (query && typeof query.set === 'function') {
      query.set(val || '');
    }
    // Close fullscreen reader when search is initiated so user sees results list
    if (val && val.trim()) {
      closeReaderFullscreen({ updateUrl: false });
    }
    clearTimeout(searchDebounceTimer!);
    searchDebounceTimer = setTimeout(() => {
      mailboxView?.onSearch?.(val);
    }, 200);
  };
  const applySuggestion = (value: string) => {
    const base = ($query || '').trim();
    const next = base ? `${base} ${value}` : value;
    onSearch(next);
    setTimeout(() => {
      searchInputEl?.focus?.();
    }, 0);
  };
  let suggestionHideTimer: ReturnType<typeof setTimeout> | null = null;
  const showSuggestions = () => {
    if (suggestionHideTimer) {
      clearTimeout(suggestionHideTimer);
      suggestionHideTimer = null;
    }
    searchSuggestionsVisible = true;
  };
  const hideSuggestions = () => {
    suggestionHideTimer = setTimeout(() => {
      searchSuggestionsVisible = false;
      suggestionHideTimer = null;
    }, 120);
  };
  // The sidebar's Starred entry: a search, since starred mail is in any folder.
  const STARRED_SEARCH = 'is:starred in:all';
  const showingStarred = $derived(String($query || '').trim() === STARRED_SEARCH);
  const hasStarredFolder = $derived(
    ($folders || []).some((f: { specialUse?: string | null }) => f.specialUse === '\\Flagged'),
  );
  const showStarred = () => {
    closeUnified();
    outboxSelected = false;
    selectedOutboxItem = null;
    collapseSidebarForMobile();
    onSearch(STARRED_SEARCH);
  };

  // A phone leaves the search for the folder picked (the search has its own
  // screen there); with a search field on screen the search carries over.
  const leavesSearch = () => {
    const ends = isMobile && Boolean(activeSearchQuery);
    if (ends) clearTimeout(searchDebounceTimer!);
    return ends;
  };
  const handleSelectFolder = (path: string) => {
    closeUnified({ keepTree: true });
    outboxSelected = false;
    selectedOutboxItem = null;
    // Reset selection tracking so the auto-selected first message in the new
    // folder is not mistaken for a stale re-click (fixes folder-switch desync
    // where highlight stayed on the old message and clicking the first message
    // in the new folder appeared to do nothing).
    lastSelectedMessageId = null;
    updateSelectedConversation(null);
    collapseSidebarForMobile();
    if (isProductivityLayout) {
      closeReaderFullscreen({ updateUrl: false }); // URL updated by folder subscription
    }
    if (mailboxStore?.actions?.selectFolder) {
      mailboxStore.actions.selectFolder(path, { endSearch: leavesSearch() });
    } else {
      mailboxView?.selectFolder?.(path);
    }
    // Update the active tab's folder label (desktop only)
    if (isTauriDesktop) updateMailboxTabFolder(path);
    // URL will be updated by the selectedFolder subscription
  };
  const updateSelectedConversation = (conv: Row) => {
    if (selectedConversation && typeof selectedConversation.set === 'function') {
      selectedConversation.set(conv);
    } else if (mailboxView?.selectedConversation?.set) {
      mailboxView.selectedConversation.set(conv);
    }
  };

  // Prefetch adjacent messages for faster navigation
  const prefetchAdjacentMessages = (currentItem: Row) => {
    if (!isBodyPrefetchEnabled()) return;
    if (!currentItem?.id) return;

    const list = $threadingEnabled ? $filteredConversations : $filteredMessages;
    if (!list || !list.length) return;

    // Find current index
    const currentIndex = list.findIndex((item) => item.id === currentItem.id);
    if (currentIndex === -1) return;

    // Get adjacent items (2 before, 3 after for forward navigation preference)
    const adjacentItems = [];
    for (
      let i = Math.max(0, currentIndex - 2);
      i <= Math.min(list.length - 1, currentIndex + 3);
      i++
    ) {
      if (i !== currentIndex) {
        adjacentItems.push(list[i]);
      }
    }

    // Extract messages from conversations if in threading mode
    const messagesToPrefetch: Row[] = [];
    adjacentItems.forEach((item) => {
      if ($threadingEnabled && item.messages) {
        // Prefetch the last message of each conversation (most recent)
        const lastMsg = item.messages.slice(-1)[0];
        if (lastMsg) messagesToPrefetch.push(lastMsg);
      } else {
        messagesToPrefetch.push(item);
      }
    });

    // Warm the bodies of the adjacent messages so opening the next/previous one
    // is instant. This is silent and off-main-thread: the sync worker writes
    // db.messageBodies directly (deduped against already-cached bodies) and
    // never touches the reader's render path, so it can't desync header/body.
    const ids = messagesToPrefetch.map((m) => getMessageApiId(m)).filter(Boolean);
    if (!ids.length) return;
    const folder = get(selectedFolder);
    if (!folder) return;
    const account = currentItem.account || Local.get('email');
    prefetchMessages(folder, account, ids);
  };
  const openReaderFullscreen = () => {
    if (mailboxView?.mobileReader?.set) {
      mailboxView.mobileReader.set(true);
    } else if (typeof mailboxView?.mobileReader === 'function') {
      mailboxView.mobileReader(true);
    }
    mobileReader.set?.(true);
  };
  const closeReaderFullscreen = ({ clearSelection = false, updateUrl = true } = {}) => {
    readerMoveOpen = false;
    readerHeaderMoveOpen = false;

    const finishClose = () => {
      if (mailboxView?.mobileReader?.set) {
        mailboxView.mobileReader.set(false);
      } else if (typeof mailboxView?.mobileReader === 'function') {
        mailboxView.mobileReader(false);
      }
      mobileReader.set?.(false);
      readerClosing = false;

      if (clearSelection) {
        source.state?.selectedMessage?.set?.(null);
        updateSelectedConversation(null);
      }
      if (updateUrl) {
        const folder = get(selectedFolder);
        if (folder) {
          // Back to the list's entry when the message's was pushed here, else
          // replace it: a new entry made back (the iOS edge swipe, the
          // browser) open the message that was just closed.
          // Phones only: on a desktop each message opened has its own entry,
          // and going back from there would reopen the one before.
          if (isDrawerViewport() && messageHistoryPushed && history.state?.messageId) {
            messageHistoryPushed = false;
            history.back();
          } else {
            history.replaceState(hashState({ folder }), '', buildHashUrl(folder, null));
          }
        }
      }
    };

    // On mobile, animate the reader sliding out before removing it
    if (isMobileViewport() && get(mobileReader)) {
      readerClosing = true;
      setTimeout(finishClose, 250); // match CSS animation duration
    } else {
      finishClose();
    }
  };

  // Guard to prevent repeated closeReaderFullscreen calls
  let closedReaderForNoSelection = false;
  $effect(() => {
    if (isProductivityLayout && $mobileReader && !readerTransitioning) {
      const hasReaderSelection = outboxSelected ? !!selectedOutboxItem : !!$selectedMessage;
      if (!hasReaderSelection && !closedReaderForNoSelection) {
        closedReaderForNoSelection = true;
        closeReaderFullscreen({ updateUrl: false }); // URL already reflects state
      } else if (hasReaderSelection) {
        closedReaderForNoSelection = false;
      }
    }
  });

  // One history entry for the full-screen reader, however many messages are
  // swiped through in it: back returns to the list, not to each message.
  // True while the entry on top of history is one this view pushed for an
  // open message, so closing the message can go back to the list's entry.
  let messageHistoryPushed = false;
  // Whether the address shows a message (#FOLDER/ID). A message opened from a
  // notification or a link gets no entry of its own and carries no messageId
  // in its state, so the state alone cannot answer this.
  const urlShowsMessage = () => {
    const hash = (window.location.hash || '').slice(1);
    const query = hash.indexOf('?');
    return (query > 0 ? hash.slice(0, query) : hash).indexOf('/') > 0;
  };
  const writeMessageHistory = (
    state: { messageId: unknown; folder: unknown; of?: unknown },
    hash: string,
  ) => {
    // On a desktop the full-screen reader is a layout choice, and each message
    // opened keeps its history entry as before.
    if (get(mobileReader) && isDrawerViewport() && urlShowsMessage()) {
      history.replaceState(hashState(state), '', hash);
    } else {
      history.pushState(hashState(state), '', hash);
      messageHistoryPushed = true;
    }
  };
  const selectConversation = (conv: Row, { updateUrl = true } = {}) => {
    // Close action menu when selecting a new conversation
    actionMenuOpen = false;

    const lastMessage = conv?.previewMessages?.slice?.(-1)?.[0] || conv?.messages?.slice?.(-1)?.[0];
    const markThreadRead = () => markConversationRead(conv);

    // Performance: Prevent reload if same message already selected
    if (
      lastSelectedMessageId === accountMessageKey(lastMessage) &&
      $selectedMessage?.id === lastMessage?.id &&
      // (All inboxes: the same id in another account is another message)
      isOpenAccount(lastMessage)
    ) {
      // A message the store opened by itself on a folder switch has no
      // conversation yet. The click selects it, so the row's actions and the
      // thread work, without loading the email again.
      if ($selectedConversation?.id !== conv?.id) updateSelectedConversation(conv);
      // Already selected - skip reload but still handle UI state
      if (isProductivityLayout || isClassicMobileViewport()) {
        // Selected behind the closed reader (a search) and only now shown
        const wasOpen = isOpenInReader(lastMessage?.id);
        openReaderFullscreen();
        if (!wasOpen) {
          markReadOnOpen(lastMessage, markThreadRead);
          // The store may have selected it on its own (the next message after
          // a delete): opened now, it gets its address, so Back closes it.
          const folder = get(selectedFolder);
          if (updateUrl && lastMessage?.id && folder) {
            writeMessageHistory(
              { messageId: lastMessage.id, folder },
              buildHashUrl(folder, lastMessage.id),
            );
          }
        }
      }
      return;
    }

    // Allow switching while a message load is in flight.

    lastSelectedMessageId = accountMessageKey(lastMessage);

    // Clear body/attachments BEFORE updating selectedMessage to prevent stale content
    // from the previous message flashing with the new message's subject/sender.
    stashLeavingThreadBody(lastMessage);
    source.state?.messageBody?.set?.('');
    source.state?.attachments?.set?.([]);
    updateSelectedConversation(conv);
    if (source.state?.selectedMessage) {
      mailboxStore.state.selectedMessage.set(lastMessage);
    }
    mailboxView?.selectConversation?.(conv);

    // Set mobile reader on mobile screens, in productivity layout, or classic at narrow width
    if (isProductivityLayout || isClassicMobileViewport()) {
      openReaderFullscreen();
    }

    // The newest message opens expanded, as in Gmail. Without this the
    // thread opened with every message collapsed, its body loaded but not
    // shown until clicked, and expanding then built a fresh frame. Set here,
    // in the click handler, not in an effect (the old auto-expand looped).
    if (lastMessage?.id) expandedThreadMessages.set(new Set([accountMessageKey(lastMessage)]));

    // Reset loading state before loading new message to prevent skeleton flicker
    source.state?.messageLoading?.set?.(false);
    loadMessage(lastMessage);

    // Mark all messages in the thread as read when opening a conversation
    // (this replaces the read of the last message that loadMessage set up)
    if (conv?.messages?.length > 1) {
      markReadOnOpen(lastMessage, markThreadRead);
    }

    // Prefetch adjacent conversations in the background
    prefetchAdjacentMessages(conv);

    // Update URL hash for deep linking (e.g., #INBOX/12345?q=search&sort=newest)
    const folder = get(selectedFolder);
    if (updateUrl && lastMessage?.id && folder) {
      const hash = buildHashUrl(folder, lastMessage.id);
      writeMessageHistory({ messageId: lastMessage.id, folder }, hash);
    }
  };
  // Auto-select conversation removed (was causing loops) - user must click to select
  // `inPlace`: the reader moves by itself (past a deleted message, or within a
  // conversation), which stays in the reader on desktop too.
  const selectMessage = (msg: Row, { updateUrl = true, inPlace = false } = {}) => {
    // Desktop: open message in its own tab (Thunderbird-style)
    if (isTauriDesktop && msg?.id && !inPlace) {
      openMessageTab(msg);
      // Desktop returns here before the shared prefetch call below, so warm the
      // neighbours' bodies on this path too — otherwise desktop never prefetches.
      prefetchAdjacentMessages(msg);
      return;
    }

    // Close action menu when selecting a new message
    actionMenuOpen = false;

    // Performance: Prevent reload if same message already selected
    if (
      lastSelectedMessageId === accountMessageKey(msg) &&
      $selectedMessage?.id === msg?.id &&
      // (All inboxes: the same id in another account is another message)
      isOpenAccount(msg)
    ) {
      // Already selected - skip reload but still handle UI state
      if (isProductivityLayout || isClassicMobileViewport()) {
        // Selected behind the closed reader (a search) and only now shown
        const wasOpen = isOpenInReader(msg?.id);
        openReaderFullscreen();
        if (!wasOpen) markReadOnOpen(msg);
      }
      return;
    }

    // Allow switching while a message load is in flight.

    lastSelectedMessageId = accountMessageKey(msg);

    // The reader shows the selected conversation's thread whenever there is
    // one. A message opened on its own (a notification, a link, a message
    // the list has not loaded) left the previous thread selected, and the
    // reader kept showing that thread instead of the message.
    const conversation = get(selectedConversation) as {
      messages?: Array<{ id?: unknown }>;
      previewMessages?: Array<{ id?: unknown }>;
    } | null;
    const threadMessages = conversation?.previewMessages || conversation?.messages || [];
    if (conversation && !threadMessages.some((m) => String(m?.id) === String(msg?.id))) {
      updateSelectedConversation(null);
    }

    mailboxView?.selectMessage?.(msg);
    // Clear body/attachments BEFORE updating selectedMessage to prevent stale content
    // from the previous message flashing with the new message's subject/sender.
    // loadMessage() will populate the body from cache or network.
    stashLeavingThreadBody(msg);
    source.state?.messageBody?.set?.('');
    source.state?.attachments?.set?.([]);
    source.state?.selectedMessage?.set?.(msg);
    // Reset loading state to prevent skeleton flicker for cached messages.
    source.state?.messageLoading?.set?.(false);
    if (isProductivityLayout || isClassicMobileViewport()) {
      openReaderFullscreen();
    }
    loadMessage(msg);

    // Prefetch adjacent messages in the background
    prefetchAdjacentMessages(msg);

    // Update URL hash for deep linking (e.g., #INBOX/12345?q=search&sort=newest)
    const folder = get(selectedFolder);
    if (updateUrl && msg?.id && folder) {
      const hash = buildHashUrl(folder, msg.id);
      writeMessageHistory(
        { messageId: msg.id, folder, ...($unifiedOpen ? { of: msg.account } : {}) },
        hash,
      );
    }
  };
  const toggleThreadMessage = (msg: Row) => {
    if (!msg?.id) return;
    const key = accountMessageKey(msg);

    // Gmail-like behavior: toggle expansion independently without affecting other messages
    const wasExpanded = $expandedThreadMessages.has(key);

    expandedThreadMessages.update((set) => {
      const next = new Set(set);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });

    // When expanding, load the message body into cache
    if (!wasExpanded) {
      loadThreadMessageBody(msg);
    }
  };

  // Expand all messages in a thread
  const expandAllThreadMessages = () => {
    if (!threadMessages?.length) return;
    expandedThreadMessages.update(() => {
      return new Set(threadMessages.map(accountMessageKey));
    });
    // Load the bodies a few at a time: a thread of hundreds asked for them
    // all at once and starved the open message's own requests.
    const queue = [...threadMessages];
    const next = async () => {
      for (let msg = queue.shift(); msg; msg = queue.shift()) await loadThreadMessageBody(msg);
    };
    for (let i = 0; i < 4; i += 1) void next();
  };

  // Collapse all messages in a thread
  const collapseAllThreadMessages = () => {
    expandedThreadMessages.set(new Set());
  };

  // Thread auto-expand removed (was causing loops) - user must click to expand
  const expandConversation = (id: string) => {
    if (!id) return;
    expandedConversations.update((set) => {
      if (set.has(id)) return set;
      const next = new Set(set);
      next.add(id);
      return next;
    });
  };
  const collapseConversation = (id: string) => {
    if (!id) return;
    expandedConversations.update((set) => {
      if (!set.has(id)) return set;
      const next = new Set(set);
      next.delete(id);
      return next;
    });
  };
  const hasUserReplied = (conv: Row) => Boolean(conv?.hasReply);
  const refresh = () => {
    if (outboxSelected) void loadOutboxItems();
    // All inboxes: every account is asked again, each through its own server.
    if ($unifiedOpen) void refreshUnified();
    if (mailboxStore?.actions?.loadMessages) mailboxStore.actions.loadMessages();
    else mailboxView?.loadMessages?.();
  };
  const triggerRefreshAnimation = () => {
    refreshAnimating = true;
    if (refreshAnimationTimer) clearTimeout(refreshAnimationTimer);
    refreshAnimationTimer = setTimeout(() => {
      refreshAnimating = false;
    }, 650);
  };
  const handleRefreshClick = () => {
    triggerRefreshAnimation();
    refresh();
  };
  onDestroy(() => {
    if (refreshAnimationTimer) {
      clearTimeout(refreshAnimationTimer);
      refreshAnimationTimer = null;
    }
  });
  const toggleFilters = () =>
    source.state?.showFilters?.update?.((v: boolean) => !v) || mailboxView?.toggleFilters?.();
  const toggleSidebar = () => {
    const current = get(sidebarOpen);
    sidebarOpen.set(!current);
  };
  const toggleUnread = () =>
    source.state?.unreadOnly?.update?.((v: boolean) => !v) || mailboxView?.toggleUnreadFilter?.();
  const toggleHasAttachments = () =>
    source.state?.hasAttachmentsOnly?.update?.((v: boolean) => !v) ||
    mailboxView?.toggleAttachmentFilter?.();
  const setUnreadOnly = (next: boolean) => {
    if (source.state?.unreadOnly?.set) {
      mailboxStore.state.unreadOnly.set(next);
    } else if (mailboxView?.unreadOnly?.set) {
      mailboxView.unreadOnly.set(next);
    }
  };
  const setHasAttachmentsOnly = (next: boolean) => {
    if (source.state?.hasAttachmentsOnly?.set) {
      mailboxStore.state.hasAttachmentsOnly.set(next);
    } else if (mailboxView?.hasAttachmentsOnly?.set) {
      mailboxView.hasAttachmentsOnly.set(next);
    }
  };
  const toggleFilterByLabel = (labelId: string) => {
    const current = $filterByLabel || [];
    const next = current.includes(labelId)
      ? current.filter((id) => id !== labelId)
      : [...current, labelId];
    if (source.state?.filterByLabel?.set) {
      mailboxStore.state.filterByLabel.set(next);
    } else if (mailboxView?.filterByLabel?.set) {
      mailboxView.filterByLabel.set(next);
    }
  };
  const setSortOrder = (order: string) => {
    if (mailboxStore?.actions?.setSortOrder) {
      mailboxStore.actions.setSortOrder(order);
    } else if (source.state?.sortOrder?.set) {
      mailboxStore.state.sortOrder.set(order);
    } else if (mailboxView?.sortOrder?.set) {
      mailboxView.sortOrder.set(order);
    }
  };
  const closeFilters = () => {
    source.state?.showFilters?.set?.(false);
    mailboxView?.showFilters?.set?.(false);
  };
  // The conversation the reader shows, or null when the selected one is a
  // different, older thread (see openConversation).
  const readerConversation = (): Row =>
    $threadingEnabled ? openConversation($selectedConversation, $selectedMessage) : null;
  const getActiveMessage = (): Row =>
    readerActionTarget({
      conversation: readerConversation(),
      selectedMessage: $selectedMessage,
      listFolder: $listFolder,
      isInSent: (m: Row) => isSentFolder(m.folder),
    });
  const selectByOffset = (offset: number) => {
    const list = ($threadingEnabled ? $filteredConversations : $filteredMessages) || [];
    if (!list.length) return;
    let idx = $threadingEnabled
      ? list.findIndex((item) => item.id === $selectedConversation?.id)
      : list.findIndex((item) => sameMessage(item, $selectedMessage));
    // With no message open (back in the list), go on from the row that has
    // the keyboard focus.
    if (idx === -1) {
      const focusedId = document.activeElement
        ?.closest?.('[data-conversation-row]')
        ?.getAttribute('data-row-key');
      if (focusedId) idx = list.findIndex((item) => String(selectionIdOf(item)) === focusedId);
    }
    if (idx === -1) idx = offset > 0 ? -1 : list.length;
    const nextIndex = Math.min(Math.max(idx + offset, 0), list.length - 1);
    const target = list[nextIndex];
    if (!target) return;
    if ($threadingEnabled) {
      selectConversation(target);
    } else {
      selectMessage(target);
    }
  };
  // Settings > Appearance > Reading > After archive, delete or move.
  const readerAdvance = () => normalizeReaderAdvance(getEffectiveSettingValue('reader_advance'));
  const nextCandidate = () => {
    const list = ($threadingEnabled ? $filteredConversations : $filteredMessages) || [];
    return nextCandidateHelper({
      list: list as never[],
      threadingEnabled: $threadingEnabled,
      selectedConversation: $selectedConversation,
      selectedMessage: $selectedMessage,
      advance: readerAdvance(),
    });
  };
  // With "Go back to the message list" chosen there is no next message to
  // open: Full Screen and phones return to the list, Classic empties the
  // reading pane. Called before the message is removed, so the store does
  // not pick a neighbour for the reader either.
  const leaveReaderForList = () => {
    if (readerAdvance() !== 'list') return;
    if (isProductivityLayout || $mobileReader) {
      closeReaderFullscreen({ clearSelection: true });
      return;
    }
    mailboxStore?.state?.selectedMessage?.set?.(null);
    mailboxStore?.state?.selectedConversation?.set?.(null);
    mailboxStore?.state?.messageBody?.set?.('');
    mailboxStore?.state?.attachments?.set?.([]);
  };
  // Before removing several messages at once: if the open message is among
  // them, open the nearest row that stays (below first, then above), or clear
  // the reader when none does. Without this the reader kept showing a message
  // that had left the list.
  const advancePastRemoved = (removed: Message[]) => {
    if (!removed?.length) return;
    // (All inboxes: the same id in another account is another message)
    const removedKeys = new Set(removed.map(accountMessageKey));
    const isRemoved = (m: Row) => removedKeys.has(accountMessageKey(m));
    const openId = $selectedMessage?.id;
    const openConv = $selectedConversation;
    const isOpenRemoved =
      (openId && isRemoved($selectedMessage)) ||
      (openConv?.messages?.length && openConv.messages.every(isRemoved));
    if (!isOpenRemoved) return;
    // A search can select a message behind the closed reader. Removing it
    // from the list must not open a neighbour or add a history entry.
    if ((isProductivityLayout || isClassicMobileViewport()) && !get(mobileReader)) {
      source.state?.selectedMessage?.set?.(null);
      updateSelectedConversation(null);
      return;
    }
    const list = ($threadingEnabled ? $filteredConversations : $filteredMessages) || [];
    const stays = (item: Row) =>
      item?.messages?.length ? item.messages.some((m: Row) => !isRemoved(m)) : !isRemoved(item);
    const currentId = selectionIdOf($threadingEnabled ? openConv : $selectedMessage);
    const idx = list.findIndex((item) => selectionIdOf(item) === currentId);
    const advance = readerAdvance();
    let next: Row = null;
    const below = () => {
      for (let i = idx + 1; i < list.length && !next; i++) if (stays(list[i])) next = list[i];
    };
    const above = () => {
      for (let i = idx - 1; i >= 0 && !next; i--) if (stays(list[i])) next = list[i];
    };
    if (advance === 'above') {
      above();
      below();
    } else if (advance !== 'list') {
      below();
      above();
    }
    if (!next && advance === 'list') {
      leaveReaderForList();
      return;
    }
    if (!next) {
      mailboxStore?.state?.selectedMessage?.set?.(null);
      mailboxStore?.state?.selectedConversation?.set?.(null);
      return;
    }
    if ($threadingEnabled) selectConversation(next);
    else selectMessage(next, { inPlace: true });
  };

  const selectNextWithinConversation = () => {
    // Navigate to next message within an expanded conversation
    if (!$threadingEnabled || !$selectedConversation) return false;

    const conv = $selectedConversation;
    const isExpanded = $expandedConversations.has(conv.id);

    if (!isExpanded || !conv.messages || conv.messages.length <= 1) return false;

    const currentMsgId = $selectedMessage?.id;
    const currentIdx = conv.messages.findIndex((m: Row) => m.id === currentMsgId);

    // If we can move to next message in conversation
    if (currentIdx >= 0 && currentIdx < conv.messages.length - 1) {
      selectMessage(conv.messages[currentIdx + 1], { inPlace: true });
      return true;
    }

    return false;
  };

  const selectPreviousWithinConversation = () => {
    // Navigate to previous message within an expanded conversation
    if (!$threadingEnabled || !$selectedConversation) return false;

    const conv = $selectedConversation;
    const isExpanded = $expandedConversations.has(conv.id);

    if (!isExpanded || !conv.messages || conv.messages.length <= 1) return false;

    const currentMsgId = $selectedMessage?.id;
    const currentIdx = conv.messages.findIndex((m: Row) => m.id === currentMsgId);

    // If we can move to previous message in conversation
    if (currentIdx > 0) {
      selectMessage(conv.messages[currentIdx - 1], { inPlace: true });
      return true;
    }

    return false;
  };

  const selectNext = () => {
    // First try to navigate within the conversation
    if (selectNextWithinConversation()) return;
    // Otherwise navigate between conversations/messages
    selectByOffset(1);
  };

  const selectPrevious = () => {
    // First try to navigate within the conversation
    if (selectPreviousWithinConversation()) return;
    // Otherwise navigate between conversations/messages
    selectByOffset(-1);
  };
  const archiveSelected = async () => {
    const selectedMessages = getSelectedMessagesFromConversations();
    let targets = selectedMessages;

    const openConv = readerConversation();
    if (!targets.length && openConv?.messages?.length) {
      targets = openConv.messages;
    }

    if (!targets.length) {
      const activeMsg = getActiveMessage();
      targets = activeMsg ? [activeMsg] : [];
    }

    targets = dedupeMessagesHelper(targets);
    if (!targets.length) return;
    const fallback = nextCandidate();
    const releaseReaderHold = isProductivityLayout && fallback ? holdReaderTransition() : null;
    if (isDemoMode()) {
      await archiveMessages(targets, { reload: false });
      releaseReaderHold?.();
      return;
    }
    try {
      // Select next message immediately (before the async operation)
      if (fallback) {
        if ($threadingEnabled) selectConversation(fallback);
        else selectMessage(fallback, { inPlace: true });
      } else {
        leaveReaderForList();
      }
      if (selectedMessages.length) clearSelection();
      const archived = await archiveMessages(targets, { reload: false });
      if (!archived.success) return;
      showMoveToast(
        targets.length > 1
          ? i18n.t('ui.mail.mailbox.toasts.archivedMessages', { count: targets.length })
          : i18n.t('list.archived'),
        'success',
      );
    } catch (err) {
      console.warn('archiveSelected failed', err);
      showMutationError(err, i18n.t('ui.mail.mailbox.toasts.archiveFailed'));
    } finally {
      releaseReaderHold?.();
    }
  };
  const deleteSelected = async () => {
    const targets = readerDeleteTargets({
      conversation: readerConversation(),
      selectedMessage: $selectedMessage,
      listFolder: $listFolder,
      isInTrash,
    });
    if (!targets.length) return;
    const fallback = nextCandidate();

    const releaseReaderHold = isProductivityLayout && fallback ? holdReaderTransition() : null;
    if (isDemoMode()) {
      // Demo mutations are preflighted by the store and can be blocked, so
      // keep the current message until the delete is confirmed.
      const result = await deleteMessages(targets);
      if (!result?.blocked && fallback) {
        if ($threadingEnabled) selectConversation(fallback);
        else selectMessage(fallback, { inPlace: true });
      }
      releaseReaderHold?.();
      return;
    }
    try {
      // Select the next message immediately, same as archive, so the reader
      // moves on while the delete syncs in the background.
      if (fallback) {
        if ($threadingEnabled) selectConversation(fallback);
        else selectMessage(fallback, { inPlace: true });
      } else {
        leaveReaderForList();
      }
      await deleteMessages(targets);
    } finally {
      releaseReaderHold?.();
    }
  };

  const reportSpamSelected = async () => {
    const msg = getActiveMessage();
    if (!msg) return;
    let address;
    try {
      const result = await reportSpamMessage(msg);
      if (!result) return;
      address = result.address;
    } catch (err) {
      showMutationError(err, i18n.t('ui.mail.mailbox.toasts.reportSpamFailed'));
      return;
    }
    // Reuse the standard move and delete flows so selection advance and
    // demo-mode preflight behave exactly like a normal move or delete.
    if (folderFor(msg, SPAM) && !shouldDeleteReportedSpam(accountOfMessage(msg))) {
      await moveReaderTo(SPAM, { successToast: spamReportedText(address, false) });
      return;
    }
    await deleteSelected();
    showMoveToast(spamReportedText(address, true), 'success');
  };

  // With no report address (a custom mail server, unless one is set) the
  // message is only moved or deleted, and the toast must not claim more.
  const spamReportedText = (address: string | null, deleted: boolean) => {
    const key = `${address ? 'reported' : 'plain'}One${deleted ? 'Deleted' : 'Moved'}`;
    return i18n.t(`ui.mail.mailbox.spam.${key}`, { address, folder: spamFolderName });
  };

  // Archive, Report spam and Delete in the reader's toolbar move it on to the
  // next message, so the second click of a double click went to that one and
  // two messages went. That second click is let go, as is a press for a
  // message an earlier press is still at work on (a report is sent before
  // the message moves). The next message is not held up: a guard for every
  // message ignored its presses until the move before came back from the
  // server, and Report spam seemed to do nothing.
  const readerActionsRunning = new Set<string>();
  const readerAction =
    (action: () => unknown) =>
    async (event?: MouseEvent): Promise<void> => {
      const id = getActiveMessage()?.id;
      if ((event?.detail ?? 0) > 1 || !id || readerActionsRunning.has(id)) return;
      readerActionsRunning.add(id);
      try {
        await action();
      } finally {
        readerActionsRunning.delete(id);
      }
    };
  const archiveFromReader = readerAction(() => archiveSelected());
  const reportSpamFromReader = readerAction(() => reportSpamSelected());
  const deleteFromReader = readerAction(() => deleteSelected());

  // The parsed message the API returned for the open message, once loaded
  const readerNodemailer = $derived(
    ($selectedMessage as { nodemailer?: unknown } | null)?.nodemailer ?? null,
  );

  // When a message was received, for the reader. A row that came without a
  // date (a search hit, a message opened from a link) is dated from the other
  // fields the server sends, or from the Date header of the message once it
  // has loaded, so the details never show an empty date.
  const messageDate = (message: Row) =>
    message?.date ||
    message?.dateMs ||
    messageDateMs(message || {}) ||
    (message as { nodemailer?: { date?: string } } | null)?.nodemailer?.date ||
    null;

  // Block sender: a filter that files the sender's future mail into Junk,
  // after the user confirms. The open message moves there too.
  let blockSenderTarget = $state<Message | null>(null);
  let blockingSender = $state(false);
  const blockSenderAddress = $derived(
    blockSenderTarget ? normalizeEmail(blockSenderTarget.from || '') : '',
  );

  // The Junk folder of the account the message is in
  const blockSenderFolder = $derived(blockSenderTarget ? folderFor(blockSenderTarget, SPAM) : '');
  const blockSenderFolderName = $derived.by(() => {
    if (!blockSenderTarget || !blockSenderFolder) return '';
    const folder = unifiedFoldersOf(accountOfMessage(blockSenderTarget)).find(
      (f: { path?: string; name?: string }) => f.path === blockSenderFolder,
    );
    return folder?.name || blockSenderFolder;
  });

  const confirmBlockSender = async () => {
    const msg = blockSenderTarget;
    const address = blockSenderAddress;
    const spamFolder = blockSenderFolder;
    const spamName = blockSenderFolderName;
    if (!msg || !address || blockingSender) return;
    if (isDemoMode()) {
      blockSenderTarget = null;
      showDemoBlockedToast(i18n.t('reader.blockSender'));
      return;
    }
    blockingSender = true;
    try {
      const result = await blockSender(address, spamFolder, accountOfMessage(msg));
      if (!result.ok) {
        showToast(result.message, 'error');
        return;
      }
      blockSenderTarget = null;
      const summary = result.already
        ? i18n.t('ui.mail.mailbox.block.already', { address })
        : i18n.t('ui.mail.mailbox.block.done', { address, folder: spamName });
      // Only the message the block was asked from, and only if it is still open
      const stillOpen = sameMessage(getActiveMessage(), msg);
      if (stillOpen && !readerIsSpamOrJunk && spamFolder) {
        await moveReaderTo(SPAM, { successToast: summary });
      } else {
        showToast(summary, 'success');
      }
    } catch (err) {
      showMutationError(err, i18n.t('ui.mail.mailbox.block.failed'));
    } finally {
      blockingSender = false;
    }
  };

  const markNotSpam = async () => {
    if (!inboxFolderPath) {
      showToast(i18n.t('ui.mail.mailbox.toasts.inboxNotFound'), 'error');
      return;
    }
    const selectedMessages = getSelectedMessagesFromConversations();
    if (selectedMessages.length) {
      await bulkMoveTo(inboxFolderPath);
      return;
    }
    const msg = getActiveMessage();
    if (!msg) return;
    await moveReaderTo(inboxFolderPath);
  };

  // The Report spam key (J): the same as the Report spam button, for the
  // checked messages or else the open one. It sends the report and then moves
  // (or deletes) as the button does. Mail already in Spam has no Report spam
  // button, and the key leaves it alone too.
  const markJunkSelected = async () => {
    if (listIsSpamOrJunk) return;
    const selectedMessages = getSelectedMessagesFromConversations();
    if (selectedMessages.length) {
      await reportSpamTargets(selectedMessages);
      return;
    }
    if (readerIsSpamOrJunk) return;
    await reportSpamFromReader();
  };

  onMount(() => {
    updateThemeState();

    // Close sidebar by default on mobile
    if (isMobileViewport()) {
      sidebarOpen.set(false);
    }

    const themeUnsub = effectiveTheme.subscribe((value) => {
      applyTheme((value as string) || 'system');
      updateThemeState();
    });

    // Handle hash-based message deep linking with filter state
    // Format: #FOLDER/MESSAGE_ID?q=search&sort=newest&unread=1&attachments=1&starred=1
    const parseHashUrl = () => {
      const hash = window.location.hash || '';
      if (hash.length > 1) {
        const hashContent = hash.slice(1); // Remove leading #

        // Split hash from query parameters
        const queryIndex = hashContent.indexOf('?');
        const pathPart = queryIndex > 0 ? hashContent.slice(0, queryIndex) : hashContent;
        const queryPart = queryIndex > 0 ? hashContent.slice(queryIndex + 1) : '';
        const filterState = parseFilterState(queryPart);

        // A hand-edited or truncated link (e.g. "#INBOX%E0") must not throw
        // out of hash routing; fall back to the raw text.
        const decode = (value: string) => {
          try {
            return decodeURIComponent(value);
          } catch {
            return value;
          }
        };
        const slashIndex = pathPart.indexOf('/');
        if (slashIndex > 0) {
          // Format: #FOLDER/MESSAGE_ID?params
          const folder = decode(pathPart.slice(0, slashIndex));
          const messageId = decode(pathPart.slice(slashIndex + 1));
          return { folder, messageId, filterState };
        } else {
          // Format: #FOLDER?params (folder only)
          const folder = decode(pathPart);
          return { folder, messageId: null, filterState };
        }
      }
      return null;
    };

    // Bumped by every navigation, so a slow open-by-id for an earlier link
    // cannot replace what the user opened since.
    let messageNavigation = 0;

    const openListedMessage = (msg: { id?: unknown }) => {
      if (get(threadingEnabled)) {
        const conv = get(filteredConversations).find((c) =>
          c.messages?.some((m: Row) => String(m.id) === String(msg.id)),
        );
        if (conv) {
          selectConversation(conv, { updateUrl: false });
          return;
        }
      }
      selectMessage(msg, { updateUrl: false });
    };

    // Open the message a notification names by subject and sender: the newest
    // unread one in its folder (an older read one with the same subject, say
    // yesterday's digest, is not it). Mail from temporary storage reaches the
    // list a little after the app connects, so keep looking for a while, but
    // stop once the user opens something or leaves the folder.
    const openHintedMessage = (hint: NotificationMessageHint, navigation: number) => {
      const sameFolder = (a: unknown, b: unknown) =>
        String(a ?? '').toUpperCase() === String(b ?? '').toUpperCase();
      let attempts = 0;
      const look = () => {
        if (!isActive || navigation !== messageNavigation) return;
        if (get(selectedMessage) || attempts++ >= 60) return;
        const folder = get(selectedFolder);
        if (!sameFolder(folder, hint.folder)) {
          // still switching to it, or the user went elsewhere
          if (attempts > 4) return;
        } else if (!get(loading)) {
          type Listed = {
            id?: unknown;
            folder?: unknown;
            is_unread?: unknown;
            subject?: unknown;
            from?: unknown;
            dateMs?: unknown;
            date?: unknown;
          };
          const matches = ((get(messagesStore) || []) as Listed[]).filter(
            (m) =>
              m?.is_unread && sameFolder(m.folder ?? folder, folder) && messageMatchesHint(m, hint),
          );
          if (matches.length) {
            const newest = matches.reduce((a, b) =>
              (Number(b?.dateMs ?? b?.date) || 0) > (Number(a?.dateMs ?? a?.date) || 0) ? b : a,
            );
            openListedMessage(newest);
            return;
          }
        }
        setTimeout(look, 500);
      };
      look();
    };
    const navigateToMessage = (
      linkFolder: string,
      messageId: string | null,
      filterState?: UrlFilterState,
    ) => {
      const navigation = ++messageNavigation;
      let folder = linkFolder;
      // Restore filter state from URL
      if (filterState) {
        restoreFilterState(filterState);
      }

      // Match the folder the way IMAP does for INBOX (a link may say inbox)
      // and to the path the account actually uses for it.
      // A link may also name the folder by its id.
      const knownFolders = (get(folders) || []) as Array<{
        path?: string;
        id?: unknown;
        _id?: unknown;
      }>;
      const matched =
        knownFolders.find((f) => f.path === folder) ||
        knownFolders.find((f) => f.path?.toUpperCase?.() === String(folder).toUpperCase()) ||
        knownFolders.find((f) => String(f.id ?? f._id ?? '') === String(folder));
      if (matched?.path) folder = matched.path;
      else if (String(folder).toUpperCase() === 'INBOX') folder = 'INBOX';

      // Ensure we're on the right folder
      const currentFolder = get(selectedFolder);
      if (currentFolder !== folder) {
        mailboxStore?.actions?.selectFolder?.(folder);
      }

      // If no messageId, just navigate to folder (clear selection)
      if (!messageId) {
        source.state?.selectedMessage?.set?.(null);
        updateSelectedConversation(null);
        closeReaderFullscreen({ updateUrl: false }); // URL already correct from popstate/navigation
        // A notification for mail that had no id yet (delivered to temporary
        // storage) names its subject and sender instead.
        const hint = takeNotificationMessageHint();
        if (hint) openHintedMessage(hint, navigation);
        return;
      }

      // Wait for messages to load then select
      const trySelect = () => {
        // All inboxes: the rows on screen are every account's, and the
        // history entry names the account of the message it shows.
        const unified = get(unifiedOpen);
        const currentMessages = unified ? get(filteredMessages) : get(messagesStore);
        const owner = unified ? String(history.state?.of || '') : '';
        const msg = currentMessages.find(
          (m) =>
            String(m.id) === String(messageId) &&
            (!owner || sameAccount((m as { account?: string }).account, owner)),
        );
        if (msg) {
          openListedMessage(msg);
          return true;
        }
        return false;
      };

      // The message may not be in the list: it is past the first page, or it
      // arrived after the list was fetched (a notification tap is usually for
      // the newest mail, which the server indexes a little after delivery).
      // Open it by id instead of leaving the user on the folder, which is
      // what a tapped notification used to do.
      const account = Local.get('email') || '';
      const openById = async () => {
        // (All inboxes: a message not among its rows is not asked of the
        // account on screen, which may not be the one it is in.)
        if (get(unifiedOpen)) return;
        try {
          const res = await requireMailBackend(account || 'default').requestMessage(messageId, {
            folder: folder,
            raw: false,
          });
          const raw = res?.Result || res;
          if (!raw || typeof raw !== 'object' || !isActive) return;
          // Still the same account and nothing else was opened meanwhile.
          if (navigation !== messageNavigation) return;
          if ((Local.get('email') || '') !== account) return;
          if (trySelect()) return;
          const envelope = normalizeMessageForCache(
            raw,
            (raw as { folder_path?: string }).folder_path || folder,
            account || undefined,
          );
          if (!envelope?.id) return;
          selectMessage(envelope, { updateUrl: false });
        } catch (err) {
          console.warn('[mailbox] could not open linked message', err);
        }
      };

      // Try immediately, then as the list loads; give up on the list once it
      // has finished loading without the message (or after ~6 seconds) and
      // fetch the message itself.
      if (!trySelect()) {
        let attempts = 0;
        const maxAttempts = 30;
        const intervalId = setInterval(() => {
          attempts++;
          if (navigation !== messageNavigation) {
            clearInterval(intervalId);
            return;
          }
          if (trySelect()) {
            clearInterval(intervalId);
            return;
          }
          const listSettled = !get(loading) && attempts >= 3;
          if (listSettled || attempts >= maxAttempts) {
            clearInterval(intervalId);
            void openById();
          }
        }, 200);
      }
    };

    // Handle browser back/forward navigation
    const handleLocationChange = () => {
      if (!onMailboxRoute()) return;
      messageHistoryPushed = false;
      // Back (the iOS edge swipe, Android, the browser) leaves the drawer and
      // the search screen, which belong to the view being left.
      closeDrawer();
      mobileSearchOpen = false;
      const entryAccount = String(history.state?.account || '').toLowerCase();
      if (entryAccount && entryAccount !== historyAccount()) {
        history.replaceState(hashState({ folder: 'INBOX' }), '', buildHashUrl('INBOX', null));
      }
      const parsed = parseHashUrl();
      // Prevent URL update during popstate handling
      skipFolderUrlUpdate = true;
      try {
        if (parsed) {
          navigateToMessage(parsed.folder, parsed.messageId, parsed.filterState);
        } else {
          // No hash - go to default folder (INBOX). Selecting the folder on
          // screen again starts its list over at the first page.
          const defaultFolder = 'INBOX';
          if (String(get(selectedFolder) || '').toUpperCase() !== defaultFolder) {
            mailboxStore?.actions?.selectFolder?.(defaultFolder);
          }
          source.state?.selectedMessage?.set?.(null);
          updateSelectedConversation(null);
          closeReaderFullscreen({ updateUrl: false }); // popstate already has correct URL
        }
      } finally {
        skipFolderUrlUpdate = false;
      }
    };

    window.addEventListener('popstate', handleLocationChange);
    window.addEventListener('hashchange', handleLocationChange);

    // Handle initial hash URL on page load (a sibling page's hash is its own)
    const initialHash = onMailboxRoute() ? parseHashUrl() : null;
    if (initialHash) {
      // Use setTimeout to ensure messages have started loading
      skipFolderUrlUpdate = true;
      setTimeout(() => {
        if (!isActive) {
          skipFolderUrlUpdate = false;
          return;
        }
        navigateToMessage(initialHash.folder, initialHash.messageId, initialHash.filterState);
        skipFolderUrlUpdate = false;
      }, 100);
    } else {
      // No hash - set URL to current folder after it's loaded
      setTimeout(() => {
        if (!isActive) return;
        const folder = get(selectedFolder);
        if (folder) {
          if (onMailboxRoute()) {
            history.replaceState(hashState({ folder }), '', buildHashUrl(folder, null));
          }
        } else {
          // Suppress the subscribe's URL update — we'll replaceState ourselves
          skipFolderUrlUpdate = true;
          mailboxStore?.actions?.selectFolder?.('INBOX');
          if (onMailboxRoute()) {
            history.replaceState(hashState({ folder: 'INBOX' }), '', buildHashUrl('INBOX', null));
          }
          skipFolderUrlUpdate = false;
        }
      }, 100);
    }

    let currentTooltipTarget: HTMLElement | null = null;
    const tooltipSelector = '[data-tooltip]';
    const updateTooltipPosition = (target: HTMLElement) => {
      if (!target) return;
      const tooltipText = target.getAttribute('data-tooltip');
      if (!tooltipText) return;
      const rect = target.getBoundingClientRect();
      const viewportWidth = window.innerWidth;
      const margin = 16;
      const maxTooltipWidth = 280;
      const halfWidth = maxTooltipWidth / 2;
      let left = rect.left + rect.width / 2;

      if (left - halfWidth < margin) {
        left = margin + halfWidth;
      } else if (left + halfWidth > viewportWidth - margin) {
        left = viewportWidth - margin - halfWidth;
      }

      const top = Math.max(margin, rect.top - 8);
      target.style.setProperty('--tooltip-left', `${left}px`);
      target.style.setProperty('--tooltip-top', `${top}px`);
    };

    // Hover tooltips only where there is hover: on a touch screen the mouse
    // events WebKit fakes for a tap opened one, and it then repositioned
    // itself (forcing layout) on every scroll of the list until the next tap.
    const canHover = typeof matchMedia === 'function' ? matchMedia('(hover: hover)').matches : true;
    const showTooltip = (target: HTMLElement) => {
      if (!target || !canHover) return;
      currentTooltipTarget = target;
      updateTooltipPosition(target);
    };

    const hideTooltip = (target: HTMLElement) => {
      if (!target) return;
      if (currentTooltipTarget === target) {
        currentTooltipTarget = null;
      }
    };

    const handleTooltipEnter = (e: any) => {
      if (!e.target || typeof e.target.closest !== 'function') return;
      const target = e.target.closest(tooltipSelector);
      if (!target) return;
      showTooltip(target);
    };

    const handleTooltipLeave = (e: any) => {
      if (!e.target || typeof e.target.closest !== 'function') return;
      const target = e.target.closest(tooltipSelector);
      if (!target) return;
      const relatedTarget = e.relatedTarget;
      if (relatedTarget && target.contains(relatedTarget)) return;
      hideTooltip(target);
    };

    const handleTooltipFocusIn = (e: any) => {
      if (!e.target || typeof e.target.closest !== 'function') return;
      const target = e.target.closest(tooltipSelector);
      if (!target) return;
      showTooltip(target);
    };

    const handleTooltipFocusOut = (e: any) => {
      if (!e.target || typeof e.target.closest !== 'function') return;
      const target = e.target.closest(tooltipSelector);
      if (!target) return;
      hideTooltip(target);
    };

    const handleTooltipScrollResize = () => {
      if (currentTooltipTarget) {
        updateTooltipPosition(currentTooltipTarget);
      }
      if (sortMenuOpen) {
        positionDropdown('[data-sort-toggle] > button', '[data-sort-toggle] > div:last-child');
      }
      if (labelMenuOpen) {
        positionDropdown('[data-labels-toggle] > button', '[data-labels-dropdown]');
      }
    };

    // Close the sidebar when the window becomes small (and on the first
    // check), not on every resize while it is: the iOS toolbar and keyboard
    // and the Android keyboard resize the page, which shut a drawer the user
    // had just opened.
    let wasSmall: boolean | null = null;
    // Whether the sidebar was open when the page became small and shut it.
    // Growing back, as an iPad turned to landscape, opens it again; it had
    // stayed shut, with Compose and the folders out of sight.
    let sidebarOpenBeforeSmall = false;
    const handleResize = () => {
      if (typeof window === 'undefined') return;
      // Update reactive viewport width for layout calculations
      viewportWidth = getLayoutWidth();
      const small = viewportWidth <= 900;
      showHeaderShortcuts = !small;
      if (small && wasSmall !== true) {
        sidebarOpenBeforeSmall = get(sidebarOpen);
        source.state?.sidebarOpen?.set?.(false);
        mailboxView?.sidebarOpen?.set?.(false);
      } else if (!small && wasSmall === true && sidebarOpenBeforeSmall) {
        sidebarOpen.set(true);
      }
      wasSmall = small;
    };
    const handleClickOutside = (e: any) => {
      if ($bulkMoveOpen && !e.target?.closest?.('[data-bulk-move]')) {
        if (bulkMoveOpen?.set) {
          bulkMoveOpen.set(false);
        } else if (mailboxView?.setBulkMoveOpen) {
          mailboxView.setBulkMoveOpen(false);
        }
      }
      if (
        $showFiltersStore &&
        !e.target?.closest?.('[data-filters-dropdown]') &&
        !e.target?.closest?.('[data-filters-toggle]')
      ) {
        closeFilters();
      }
      if (
        sortMenuOpen &&
        !e.target?.closest?.('[data-sort-toggle]') &&
        !e.target?.closest?.('[data-sort-dropdown]')
      ) {
        sortMenuOpen = false;
      }
      if (
        labelMenuOpen &&
        !e.target?.closest?.('[data-labels-toggle]') &&
        !e.target?.closest?.('[data-labels-dropdown]')
      ) {
        labelMenuOpen = false;
      }
      if (bulkLabelOpen && !e.target?.closest?.('[data-bulk-label]')) {
        bulkLabelOpen = false;
      }
      if (bulkMoreOpen && !e.target?.closest?.('[data-bulk-more]')) {
        bulkMoreOpen = false;
      }
      // Close action menu when clicking outside
      if (actionMenuOpen && !e.target?.closest?.('[data-action-menu]')) {
        actionMenuOpen = false;
        readerMoveOpen = false;
        readerLabelMenuOpen = false;
      }
    };
    // Mobile keyboard handling. Fields that take text include the message
    // editor (contenteditable), so moving between To and the body keeps the
    // class: dropping and adding it again re-laid out the whole document
    // (body position: fixed) each time, while the keyboard was moving.
    // Compose places its own fields, so nothing here scrolls inside it; the
    // smooth scroll it got raced WebKit's own scroll to the focused field.
    const takesText = (el: EventTarget | null): el is HTMLElement =>
      el instanceof HTMLElement &&
      (el.isContentEditable ||
        el.tagName === 'TEXTAREA' ||
        (el instanceof HTMLInputElement &&
          !['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'file', 'color'].includes(
            el.type,
          )));
    const inCompose = (el: Element) => Boolean(el.closest('[data-testid="compose-modal"]'));

    const handleFocusIn = (e: FocusEvent) => {
      if (window.innerWidth > 640) return;

      const target = e.target;
      if (!takesText(target)) return;
      if (!document.body.classList.contains('keyboard-open')) {
        document.body.classList.add('keyboard-open');
      }
      if (inCompose(target)) return;

      // Scroll element into view after a short delay to let keyboard appear
      setTimeout(() => {
        if (document.activeElement === target) {
          target.scrollIntoView({ block: 'nearest' });
        }
      }, 300);
    };

    const handleFocusOut = (e: FocusEvent) => {
      if (window.innerWidth > 640) return;
      // focus moving to another field keeps the keyboard up
      if (takesText(e?.relatedTarget)) return;
      document.body.classList.remove('keyboard-open');
    };

    // Visual Viewport API for better keyboard handling on mobile
    let visualViewportHandler: (() => void) | undefined;
    if (typeof window !== 'undefined' && window.visualViewport) {
      visualViewportHandler = () => {
        if (window.innerWidth > 640) return;

        const viewport = window.visualViewport;
        const offsetTop = viewport!.offsetTop;

        // Adjust scroll when keyboard appears
        const activeElement = document.activeElement;
        if (offsetTop > 0 && takesText(activeElement) && !inCompose(activeElement)) {
          activeElement.scrollIntoView({ block: 'nearest' });
        }
      };
      window.visualViewport.addEventListener('resize', visualViewportHandler);
    }

    handleResize();

    // Load folder expansion state
    mailboxStore?.actions?.loadExpandedState?.();

    window.addEventListener('resize', handleResize);
    // also re-measure when the viewport guard repairs a broken layout
    // viewport or returns from the background, which may not fire resize
    const stopLayoutWidth = onLayoutWidthChange(() => handleResize());
    window.addEventListener('resize', handleTooltipScrollResize);
    window.addEventListener('scroll', handleTooltipScrollResize, true);
    document.addEventListener('click', handleClickOutside);
    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);
    document.addEventListener('mouseenter', handleTooltipEnter, true);
    document.addEventListener('mouseleave', handleTooltipLeave, true);
    document.addEventListener('focusin', handleTooltipFocusIn, true);
    document.addEventListener('focusout', handleTooltipFocusOut, true);
    registerApi?.({
      selectNext,
      selectPrevious,
      toggleSelectCurrent,
      selectAllRows,
      extendSelectionDown: () => extendSelection(1),
      extendSelectionUp: () => extendSelection(-1),
      archiveSelected,
      // The Delete key: the checked messages, or else the open one
      deleteSelected: ({ permanent = false } = {}) => {
        if (getSelectedMessagesFromConversations().length) return bulkDelete({ permanent });
        if (!permanent) return deleteSelected();
        const msg = get(selectedMessageStore);
        return msg && mailboxView?.deleteMessage?.(msg, { permanent });
      },
      refresh,
      backToList: () => {
        if ($selectedMessage || get(mobileReader)) closeReaderFullscreen({ clearSelection: true });
      },
      expandSelectedThread: () => {
        const conv = get(selectedConversation);
        if (conv?.id) expandConversation(conv.id);
      },
      collapseSelectedThread: () => {
        const conv = get(selectedConversation);
        if (conv?.id) collapseConversation(conv.id);
      },
      markSelectedThreadRead: () => {
        const conv = get(selectedConversation);
        return markConversationRead(conv);
      },
      // The M shortcut, so it acts like the toolbar toggle: on the current
      // read state, and cancelling a delayed read of the open message. The
      // checked messages come first: read if any is unread, else unread.
      toggleReadSelected: () => {
        const checked = getSelectedMessagesFromConversations();
        if (!checked.length) return toggleReadMessage(get(selectedMessageStore));
        return bulkMarkAs(!checked.some((m) => m.is_unread));
      },
      markJunkSelected,
      markNotJunkSelected: markNotSpam,
      printOpenMessage,
      showShortcutsHelp: () => {
        shortcutsHelpOpen = true;
      },
      focusSearch: () => {
        searchInputEl?.focus?.();
      },
      selectMessageById: (messageId: string) => {
        const currentMessages = get(messagesStore);
        const msg = currentMessages.find((m) => String(m.id) === String(messageId));
        if (msg) {
          // If threading is enabled, find and select the conversation containing this message
          if (get(threadingEnabled)) {
            const convs = get(filteredConversations);
            const conv = convs.find((c) =>
              c.messages?.some((m: Row) => String(m.id) === String(messageId)),
            );
            if (conv) {
              selectConversation(conv, { updateUrl: false });
              return true;
            }
          }
          selectMessage(msg, { updateUrl: false });
          return true;
        }
        return false;
      },
    });
    return () => {
      themeUnsub?.();
      window.removeEventListener('resize', handleResize);
      stopLayoutWidth();
      window.removeEventListener('resize', handleTooltipScrollResize);
      window.removeEventListener('scroll', handleTooltipScrollResize, true);
      window.removeEventListener('popstate', handleLocationChange);
      window.removeEventListener('hashchange', handleLocationChange);
      document.removeEventListener('click', handleClickOutside);
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
      document.removeEventListener('mouseenter', handleTooltipEnter, true);
      document.removeEventListener('mouseleave', handleTooltipLeave, true);
      document.removeEventListener('focusin', handleTooltipFocusIn, true);
      document.removeEventListener('focusout', handleTooltipFocusOut, true);
      if (visualViewportHandler && window.visualViewport) {
        window.visualViewport.removeEventListener('resize', visualViewportHandler);
      }
      document.body.classList.remove('keyboard-open');
      registerApi?.(null);
    };
  });

  // Kept as a setting so the list comes back the same way next launch.
  const toggleThreading = () => {
    const next = !get(threadingEnabled);
    threadingEnabled.set(next);
    void setSettingValue('conversation_view', next).catch((err) =>
      console.warn('[Mailbox] Could not save the conversation view choice:', err),
    );
  };
  // The list's Select all button. One click selects every row in the list,
  // and with anything selected one click clears it. It used to take a first
  // click only to show the checkboxes, and nothing but Escape put them away.
  const selectAllVisible = (list: Row[] = []) => {
    if ((get(selectedConversationIds) || []).length) {
      clearSelection();
      return;
    }
    const ids = (list || []).map(selectionIdOf).filter(Boolean);
    if (!ids.length) return;
    selectionMode = true;
    mailboxStore?.actions?.setSelectedIds?.(ids);
  };

  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

  function positionDropdown(toggleSelector: string, panelSelector: string) {
    const toggle = document.querySelector(toggleSelector);
    const panel = document.querySelector<HTMLElement>(panelSelector);
    if (!toggle || !panel) return;

    panel.classList.add('fe-dropdown-fixed');
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    panel.style.marginTop = '0';

    const toggleRect = toggle.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const margin = 12;
    const maxHeight = viewportHeight - margin * 2;
    const panelHeight = Math.min(panelRect.height, maxHeight);

    if (panelRect.height > maxHeight) {
      panel.style.maxHeight = `${maxHeight}px`;
      panel.style.overflowY = 'auto';
    } else {
      panel.style.maxHeight = '';
      panel.style.overflowY = '';
    }

    let left = toggleRect.right - panelRect.width;
    left = clamp(left, margin, viewportWidth - panelRect.width - margin);

    let top = toggleRect.bottom + 6;
    if (top + panelHeight > viewportHeight - margin) {
      top = toggleRect.top - panelHeight - 6;
    }
    top = clamp(top, margin, viewportHeight - margin - panelHeight);

    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
  }

  const toggleSelection = (item: Row, event: Event | null) => {
    if (event) event.stopPropagation?.();
    // Don't force checkbox ("selection") mode here: cmd/ctrl- and shift-click
    // highlight rows and enable the bulk-action bar without showing checkboxes.
    // Checkbox mode is entered by the toolbar toggle (selectAllVisible), a
    // click on a checkbox, and the keyboard shortcuts that check rows. Selection highlight + the action bar are both driven
    // by selectedConversationIds, independent of selectionMode.
    if (mailboxStore?.actions?.toggleConversationSelection) {
      mailboxStore.actions.toggleConversationSelection({ id: selectionIdOf(item) });
    }
    mailboxView?.toggleConversationSelection?.(item, event);
  };

  // Row-click dispatcher with keyboard-modifier multi-select.
  // - plain click → open (selectConversation / selectMessage) and set anchor
  // - cmd/ctrl+click → toggle in selection set (additive); update anchor
  // - shift+click → select range from anchor to clicked row in visible order
  // The `open` callback is the plain-click action — passed by each row so
  // we don't lose the existing draft / conversation-vs-message branching.
  const handleRowClick = (item: Row, event: MouseEvent, list: Row[], open: () => void) => {
    if (Date.now() < ignoreRowClickUntil) {
      ignoreRowClickUntil = 0;
      return;
    }
    const isAdditive = !!(event?.metaKey || event?.ctrlKey);
    const isRange = !!event?.shiftKey;
    if (!isAdditive && !isRange) {
      lastSelectionAnchorId = selectionIdOf(item) ?? null;
      open();
      return;
    }
    // Modifier path takes over: prevent the default "open" so the reader
    // pane doesn't switch mid-multi-select.
    event?.preventDefault?.();
    event?.stopPropagation?.();
    if (isRange && lastSelectionAnchorId) {
      const ids = (list || []).map(selectionIdOf).filter(Boolean);
      const anchorIdx = ids.indexOf(lastSelectionAnchorId);
      const targetIdx = ids.indexOf(selectionIdOf(item));
      if (anchorIdx >= 0 && targetIdx >= 0) {
        const [lo, hi] = anchorIdx <= targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
        const rangeIds = ids.slice(lo, hi + 1);
        // Shift-click range select highlights without entering checkbox mode
        // (see toggleSelection) — reserved for the explicit toolbar toggle.
        mailboxStore?.actions?.setSelectedIds?.(rangeIds);
        return;
      }
    }
    // Additive (cmd/ctrl) — or shift+click without an anchor — falls back to toggle.
    lastSelectionAnchorId = selectionIdOf(item) ?? null;
    toggleSelection(item, event);
  };

  // A checkbox (or the avatar on a phone layout): a plain click checks or
  // unchecks its row, and Shift+click does the same to every row between the
  // last one clicked and this one, keeping the rest, as Gmail does.
  const handleCheckboxClick = (item: Row, event: MouseEvent, list: Row[]) => {
    event?.stopPropagation?.();
    const id = selectionIdOf(item) ?? null;
    if (id === null) return;
    if (event?.shiftKey && lastSelectionAnchorId !== null && lastSelectionAnchorId !== id) {
      const ids = (list || [])
        .map(selectionIdOf)
        .filter((it: Row) => it !== undefined && it !== null);
      const anchorIdx = ids.indexOf(lastSelectionAnchorId);
      const targetIdx = ids.indexOf(id);
      if (anchorIdx >= 0 && targetIdx >= 0) {
        const [lo, hi] = anchorIdx <= targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
        const current = $selectedConversationIds || [];
        const check = !current.includes(id);
        const range = new Set(ids.slice(lo, hi + 1));
        const next = check
          ? [
              ...current,
              ...ids.slice(lo, hi + 1).filter((rowId: string) => !current.includes(rowId)),
            ]
          : current.filter((rowId) => !range.has(rowId));
        mailboxStore?.actions?.setSelectedIds?.(next);
        lastSelectionAnchorId = id;
        selectionCursorId = id;
        return;
      }
    }
    lastSelectionAnchorId = id;
    selectionCursorId = id;
    // A row's own checkbox (the avatar gives way to it under the pointer)
    // brings the checkboxes out on every row.
    selectionMode = true;
    toggleSelection(item, event);
  };

  // (Shift+click would otherwise also select the text between the rows)
  const preventShiftTextSelection = (event: MouseEvent) => {
    if (event?.shiftKey) event.preventDefault?.();
  };

  // ── Selecting from the keyboard (also the way in the terminal, where
  //    Shift+click is usually the terminal's own text selection) ──────────
  const visibleRows = () => ($threadingEnabled ? $filteredConversations : $filteredMessages) || [];

  // The open conversation or message, or else the row with the keyboard focus.
  const currentRowId = () => {
    const list = visibleRows();
    const openId = selectionIdOf($threadingEnabled ? $selectedConversation : $selectedMessage);
    if (openId !== undefined && list.some((item) => selectionIdOf(item) === openId)) return openId;
    const focusedId = document.activeElement
      ?.closest?.('[data-conversation-row]')
      ?.getAttribute('data-row-key');
    const focused = focusedId
      ? list.find((item) => String(selectionIdOf(item)) === focusedId)
      : null;
    return focused ? selectionIdOf(focused) : null;
  };

  const scrollRowIntoView = (id: string | null) => {
    if (id === null || id === undefined) return;
    const row = document.querySelector(
      `[data-conversation-row][data-row-key="${CSS.escape(String(id))}"]`,
    );
    if (row) {
      row.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    // A row outside the ones drawn (see rowWindow): go to where it is
    const root = messageListWrapper;
    const index = visibleRows().findIndex((item) => selectionIdOf(item) === id);
    if (!root || index < 0 || !rowSize) return;
    root.scrollTop = rowListTop(root) + index * rowSize - (root.clientHeight - rowSize) / 2;
  };

  // X: check or uncheck the current row.
  const toggleSelectCurrent = () => {
    const id = currentRowId();
    if (id === null) return;
    const item = visibleRows().find((it) => selectionIdOf(it) === id);
    if (!item) return;
    lastSelectionAnchorId = id;
    selectionCursorId = id;
    // Show the checkboxes: the row's highlight alone is lost on the open one.
    selectionMode = true;
    toggleSelection(item, null);
  };

  // Ctrl/Cmd+A: check every row of the list.
  const selectAllRows = () => {
    const ids = visibleRows()
      .map(selectionIdOf)
      .filter((it) => it !== undefined && it !== null);
    if (!ids.length) return;
    selectionMode = true;
    mailboxStore?.actions?.setSelectedIds?.(ids);
  };

  // Shift+Down / Shift+Up: select from the anchor to one row further.
  const extendSelection = (offset: number) => {
    const ids = visibleRows()
      .map(selectionIdOf)
      .filter((it) => it !== undefined && it !== null);
    if (ids.length === 0) return;
    selectionMode = true;
    const selected = $selectedConversationIds || [];
    let cursor =
      selected.length > 0 && selectionCursorId !== null && ids.includes(selectionCursorId)
        ? selectionCursorId
        : null;
    if (cursor === null) {
      // A new selection starts at the current row (with none, at the end of
      // the list it moves away from), which it includes.
      const start = currentRowId();
      if (start === null) {
        const first = ids[offset > 0 ? 0 : ids.length - 1];
        lastSelectionAnchorId = first;
        selectionCursorId = first;
        mailboxStore?.actions?.setSelectedIds?.([first]);
        scrollRowIntoView(first);
        return;
      }
      lastSelectionAnchorId = start;
      cursor = start;
    } else if (lastSelectionAnchorId === null || !ids.includes(lastSelectionAnchorId)) {
      lastSelectionAnchorId = cursor;
    }
    const nextIdx = Math.min(Math.max(ids.indexOf(cursor) + offset, 0), ids.length - 1);
    cursor = ids[nextIdx];
    selectionCursorId = cursor;
    const anchorIdx = ids.indexOf(lastSelectionAnchorId);
    const [lo, hi] = anchorIdx <= nextIdx ? [anchorIdx, nextIdx] : [nextIdx, anchorIdx];
    mailboxStore?.actions?.setSelectedIds?.(ids.slice(lo, hi + 1));
    scrollRowIntoView(cursor);
  };

  const clearSelection = () => {
    mailboxStore?.actions?.setSelectedIds?.([]);
    selectionMode = false;
  };

  const reloadMessages = async () => {
    try {
      if (mailboxStore?.actions?.loadMessages) {
        await mailboxStore.actions.loadMessages();
      }
      if (mailboxView?.loadMessages) await mailboxView.loadMessages();
    } catch {
      // ignore
    }
  };

  // Pull-to-refresh handlers
  const PULL_DEAD_ZONE = 10;
  const settlePull = () => {
    isPulling = false;
    if (pullDistance > 0) {
      pullSettling = true;
      if (pullSettleTimer) clearTimeout(pullSettleTimer);
      pullSettleTimer = setTimeout(() => {
        pullSettling = false;
        pullSettleTimer = null;
      }, 300);
    }
    pullDistance = 0;
  };
  // iOS ends a touch taken by the system (text selection, Control Center,
  // the home bar) with touchcancel, not touchend: without this the pull stayed
  // armed with an old start point, and a later small drag refreshed.
  const handlePullCancel = () => {
    pullToRefreshActive = false;
    settlePull();
  };
  const handlePullStart = (e: TouchEvent) => {
    pullToRefreshActive = false;
    if (!swipesEnabled()) return;

    const container = messageListWrapper;
    if (!container || isRefreshing) return;
    // The global router owns drags that begin in the native back-swipe zone.
    if (isEdgeSwipeStart(e.touches[0].clientX)) return;

    // (momentum can leave a fractional scrollTop at the top on iOS)
    if (container.scrollTop <= 1) {
      const containerTop = container.getBoundingClientRect().top;
      const touchOffset = e.touches[0].clientY - containerTop;
      if (touchOffset > pullStartMaxOffset) return;

      pullToRefreshActive = true;
      pullStartY = e.touches[0].clientY;
    }
  };

  const handlePullMove = (e: TouchEvent) => {
    if (!pullToRefreshActive || isRefreshing) return;
    if (messageListWrapper && messageListWrapper.scrollTop > 0) {
      pullToRefreshActive = false;
      isPulling = false;
      pullDistance = 0;
      return;
    }

    const currentY = e.touches[0].clientY;
    const distance = currentY - pullStartY;

    // A dead zone, so a tap or the start of a scroll on the first rows does not
    // move the list.
    if (distance > PULL_DEAD_ZONE) {
      isPulling = true;
      pullDistance = Math.min((distance - PULL_DEAD_ZONE) * 0.5, 100); // Max 100px pull

      // Let native scrolling handle the gesture; keep pull state in sync.
    }
  };

  const handlePullEnd = async () => {
    if (!pullToRefreshActive) return;

    pullToRefreshActive = false;

    if (pullDistance > 60 && !isRefreshing) {
      triggerHaptic('light');
      isRefreshing = true;

      // Reset pull distance immediately for faster feedback
      settlePull();

      try {
        await Promise.all([reloadMessages(), $unifiedOpen ? refreshUnified() : null]);
        showToast(i18n.t('list.refreshed'), 'success');
      } catch (err) {
        showMutationError(err, i18n.t('ui.mail.mailbox.toasts.refreshFailed'));
      } finally {
        // Only clear refreshing state after work is done
        isRefreshing = false;
      }
    } else {
      // Snap back
      settlePull();
    }
  };

  // Swipe gesture handlers with improved physics for native feel
  const SWIPE_THRESHOLD = 80; // Distance threshold for action
  const VELOCITY_THRESHOLD = 0.5; // Velocity threshold for quick swipes (px/ms)
  const MAX_SWIPE = 120; // Max visual distance before resistance
  const RESISTANCE_FACTOR = 0.3; // Rubber-band resistance

  const applyResistance = (distance: number) => {
    const absDistance = Math.abs(distance);
    if (absDistance <= MAX_SWIPE) return distance;
    // Apply rubber-band resistance beyond max
    const overflow = absDistance - MAX_SWIPE;
    const resistedOverflow = overflow * RESISTANCE_FACTOR;
    return distance > 0 ? MAX_SWIPE + resistedOverflow : -(MAX_SWIPE + resistedOverflow);
  };

  // Mail already in Archive has nowhere to go, and sent mail stays in Sent.
  const canArchiveRow = (item: Row) =>
    (item?.messages?.length ? item.messages : [item]).some((m: Row) => {
      const folder = m?.folder || $selectedFolder;
      return folder !== folderFor(m, ARCHIVE) && normalizeFolderKey(folder) !== sentFolderKey;
    });

  const handleSwipeStart = (e: TouchEvent, item: Row) => {
    swipeCandidateId = null;
    swipeMoved = false;
    ignoreRowClickUntil = 0;
    if (!swipesEnabled()) return;
    if (swipeAnimating) return;
    // A touch on a control in the row (the avatar that checks the message)
    // is a tap on that control, never the start of a swipe.
    if ((e.target as Element | null)?.closest?.('button, a, input, label, [role="checkbox"]'))
      return;
    // Do not archive a row when the user intended the app-level back gesture.
    if (isEdgeSwipeStart(e.touches[0].clientX)) return;

    swipeCandidateId = item.id;
    swipeStartX = e.touches[0].clientX;
    swipeStartY = e.touches[0].clientY;
    swipeStartTime = Date.now();
    swipeVelocity = 0;
    swiping = false;
  };

  const handleSwipeMove = (e: TouchEvent, item: Row) => {
    if (!swipeCandidateId || swipeCandidateId !== item.id) return;
    if (!swipesEnabled()) return;
    if (swipeAnimating) return;

    const currentX = e.touches[0].clientX;
    const currentY = e.touches[0].clientY;
    const movedX = currentX - swipeStartX;
    if (Math.abs(movedX) > 8) swipeMoved = true;
    const deltaX = movedX > 0 && !canArchiveRow(item) ? 0 : movedX;
    const deltaY = currentY - swipeStartY;

    // Determine if this is a horizontal or vertical swipe
    if (!swiping && Math.abs(deltaX) > 8) {
      // Horizontal swipe detected - require more horizontal than vertical movement
      if (Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
        swiping = true;
        swipeItemId = item.id;
      } else {
        // Vertical scroll detected, cancel swipe
        resetSwipe();
        return;
      }
    }

    if (swiping) {
      // Calculate velocity for momentum
      const elapsed = Date.now() - swipeStartTime;
      if (elapsed > 0) {
        swipeVelocity = deltaX / elapsed;
      }
      // Apply rubber-band resistance
      swipeDistance = applyResistance(deltaX);
      // Haptic feedback when crossing the action threshold
      const overThreshold = Math.abs(swipeDistance) >= SWIPE_THRESHOLD;
      if (overThreshold && !swipeThresholdCrossed) {
        swipeThresholdCrossed = true;
        triggerHaptic('light');
      } else if (!overThreshold && swipeThresholdCrossed) {
        swipeThresholdCrossed = false;
      }
      // touch-action already constrains default scrolling on mobile
    }
  };

  const handleSwipeEnd = async (item: Row) => {
    if (swipeMoved) {
      swipeMoved = false;
      ignoreRowClickUntil = Date.now() + 400;
    }
    if (swipeCandidateId === item.id && swipeItemId !== item.id) {
      // a tap or a scroll: the row was never touched
      swipeCandidateId = null;
      return;
    }
    if (!swipeItemId || swipeItemId !== item.id) return;
    if (swipeAnimating) return;

    const distance = Math.abs(swipeDistance);
    const direction = swipeDistance > 0 ? 'right' : 'left';
    const velocity = Math.abs(swipeVelocity);

    // Trigger action if threshold met OR quick swipe with enough velocity
    const shouldTrigger =
      distance > SWIPE_THRESHOLD || (velocity > VELOCITY_THRESHOLD && distance > 60);

    const asksFirst = direction === 'left' && anyInTrash([item]);
    if (shouldTrigger && swiping && asksFirst) {
      confirmDeleteFromTrash([item], () => deleteMessages([item]));
    }

    if (shouldTrigger && swiping && !asksFirst) {
      triggerHaptic('medium');
      swipeAnimating = true;
      // Animate off screen with spring-like motion
      const screenWidth = window.innerWidth;
      swipeDistance = direction === 'right' ? screenWidth : -screenWidth;

      // Execute action after animation. The row leaves the list at once
      // (optimistic removal, drawn on the next frame); the swipe state is
      // cleared after that frame, so the row neither slides back into view
      // before it goes nor stays off screen for the length of the request.
      const resetAfterRemoval = () =>
        requestAnimationFrame(() => requestAnimationFrame(() => resetSwipe()));
      setTimeout(async () => {
        if (direction === 'right') {
          const archiving = archiveMessage(item);
          resetAfterRemoval();
          try {
            const result = await archiving;
            if (result?.success) showMoveToast(i18n.t('list.archived'), 'success');
          } catch (err) {
            showMutationError(err, i18n.t('ui.mail.mailbox.toasts.archiveFailed'));
          }
        } else {
          try {
            void Promise.resolve(deleteMessages([item])).catch((err) =>
              showMutationError(err, i18n.t('ui.mail.mailbox.toasts.deleteFailed')),
            );
          } catch (err) {
            showMutationError(err, i18n.t('ui.mail.mailbox.toasts.deleteFailed'));
          }
          resetAfterRemoval();
        }
      }, 180);
    } else {
      // Snap back with spring animation
      swipeAnimating = true;
      swipeDistance = 0;
      setTimeout(() => {
        resetSwipe();
      }, 200);
    }
  };

  const resetSwipe = () => {
    swipeCandidateId = null;
    swipeItemId = null;
    swipeDistance = 0;
    swiping = false;
    swipeVelocity = 0;
    swipeAnimating = false;
    swipeThresholdCrossed = false;
  };

  // Drag and drop handlers
  const handleDragStart = (e: DragEvent, item: Row) => {
    // Desktop-only. This is a belt-and-suspenders bail: the draggable
    // attribute below already reacts to isMobile and should keep native
    // drag from ever initiating on mobile, but this stops it cold if a
    // dragstart still slips through (e.g. a stale attribute value from a
    // render that hasn't caught up with a very recent resize).
    if (isMobile) {
      e.preventDefault();
      return;
    }

    // Multi-select drag: if the dragged row is part of the current
    // multi-select set, collect every selected conversation/message so
    // the drop handler can move them all at once. Otherwise it's a
    // single-row drag and we only carry the one item.
    const selectedIds = $selectedConversationIds || [];
    const list = ($threadingEnabled ? $filteredConversations : $filteredMessages) || [];
    if (selectedIds.length > 1 && selectedIds.includes(selectionIdOf(item))) {
      const selectedSet = new Set(selectedIds);
      draggedItems = list.filter((c) => selectedSet.has(selectionIdOf(c)));
      // Keep the clicked item authoritative for any single-item code paths
      // that still read draggedItem.
      draggedItem = item;
    } else {
      draggedItems = [item];
      draggedItem = item;
    }

    e.dataTransfer!.effectAllowed = 'move';

    // Create a ghost image
    if ((e.target as Element).closest('[data-conversation-row]')) {
      const row = (e.target as Element).closest('[data-conversation-row]');
      e.dataTransfer!.setDragImage(row!, 0, 0);
    }

    // Set data for the drag operation — comma-separated ids for multi.
    e.dataTransfer!.setData('text/plain', draggedItems.map((i) => i.id).join(','));

    // Add dragging class for styling
    setTimeout(() => {
      document.body.classList.add('dragging');
    }, 0);
  };

  const handleDragEnd = (e: DragEvent) => {
    draggedItem = null;
    draggedItems = [];
    dragOverFolder = null;
    dragEnterCounter = 0;
    if (dragScrollInterval) {
      clearInterval(dragScrollInterval);
      dragScrollInterval = null;
    }
    document.body.classList.remove('dragging');
  };

  const handleFolderDragEnter = (e: DragEvent, folder: Row) => {
    if (!draggedItem) return;
    e.preventDefault();

    // Don't highlight if dragging to the same folder
    if (draggedItem.folder === folder.path) return;

    // Track nested enter/leave pairs (child elements fire extra events)
    if (dragOverFolder !== folder.path) {
      dragEnterCounter = 0;
    }
    dragEnterCounter++;

    dragOverFolder = folder.path;

    // Spring-loaded folder expand is intentionally disabled: auto-expanding a
    // collapsed parent mid-drag pushed its children into the list and shoved
    // later siblings off-screen, moving the user's intended drop target out
    // from under the cursor. Users expand folders manually before dragging.
  };

  const handleFolderDragOver = (e: DragEvent, folder: Row) => {
    if (!draggedItem) return;
    e.preventDefault();

    // Don't allow drop if dragging to the same folder
    if (draggedItem.folder === folder.path) {
      e.dataTransfer!.dropEffect = 'none';
      return;
    }

    e.dataTransfer!.dropEffect = 'move';

    // Re-assert dragOverFolder on every dragover tick.
    // In WKWebView (macOS Tauri), relatedTarget on dragleave is often
    // null, which causes handleFolderDragLeave to clear the highlight
    // even when the cursor is still inside the folder element. dragover
    // fires continuously while hovering, so this recovers the state.
    if (dragOverFolder !== folder.path) {
      dragOverFolder = folder.path;
    }

    // Auto-scroll the folder list when dragging near its top/bottom edge.
    // This lets users reach folders that are off-screen during drag-and-drop.
    const EDGE_ZONE = 40; // px from edge to trigger scroll
    const SCROLL_SPEED = 6; // px per frame
    const folderListEl = (e.target as HTMLElement)?.closest?.('.overflow-y-auto');
    if (folderListEl) {
      const rect = folderListEl.getBoundingClientRect();
      const y = e.clientY;
      const nearTop = y - rect.top < EDGE_ZONE;
      const nearBottom = rect.bottom - y < EDGE_ZONE;
      if (nearTop || nearBottom) {
        if (!dragScrollInterval) {
          dragScrollInterval = setInterval(() => {
            if (nearTop) folderListEl.scrollTop -= SCROLL_SPEED;
            else folderListEl.scrollTop += SCROLL_SPEED;
          }, 16);
        }
      } else if (dragScrollInterval) {
        clearInterval(dragScrollInterval);
        dragScrollInterval = null;
      }
    }
  };

  const handleFolderDragLeave = (e: DragEvent, folder: Row) => {
    if (!draggedItem) return;

    // Decrement the enter/leave counter to handle child-element bubbling.
    // Only clear the highlight when the counter reaches zero (truly left).
    dragEnterCounter--;

    // Also check relatedTarget as a secondary signal
    const relatedTarget = e.relatedTarget;
    const trulyLeft =
      dragEnterCounter <= 0 ||
      (relatedTarget && !(e.currentTarget as Node).contains(relatedTarget as Node));

    if (trulyLeft) {
      dragEnterCounter = 0;
      if (dragOverFolder === folder.path) {
        dragOverFolder = null;
      }
    }
  };

  const handleFolderDrop = async (e: DragEvent, folder: Row) => {
    e.preventDefault();
    if (!draggedItem && (!draggedItems || draggedItems.length === 0)) return;

    // Snapshot the drag set (single or multi) before clearing state.
    const itemsToMove = draggedItems.length ? draggedItems.slice() : [draggedItem];
    const targetFolder = folder.path;

    // Drop everything except items whose source is already the target.
    const filteredItems = itemsToMove.filter((it) => it && it.folder !== targetFolder);
    if (filteredItems.length === 0) {
      handleDragEnd(e);
      return;
    }

    // Compute the next selection BEFORE the move so the source row is
    // still in the list. nextCandidate prefers an unread row above when
    // the row below is read (Apple Mail style); previously the reader
    // pane kept showing the moved message's subject because nothing
    // re-pointed selectedMessage/selectedConversation. Picking from
    // nextCandidate also fixes "drag and drop doesn't move to next
    // unread email up".
    const movedIds = new Set(filteredItems.map((it) => it?.id).filter(Boolean));
    const wasSelected = filteredItems.some(
      (it) =>
        it?.id === $selectedMessage?.id ||
        it?.id === $selectedConversation?.id ||
        (it?.messages || []).some((m: Row) => m?.id === $selectedMessage?.id),
    );
    const fallback = wasSelected ? nextCandidate() : null;
    const fallbackIsMoved = fallback && movedIds.has(fallback.id);

    // Clear drag state
    handleDragEnd(e);

    // Advance the reader BEFORE the move, mirroring archive/delete. Selecting
    // the neighbour first means the reader pane loads the next email in place
    // and its row highlights immediately; it also makes moveMessage() see a
    // different selectedMessage, so it skips its own competing selection update
    // (which previously fought this one and left the highlight on the moved
    // row). nextCandidate already prefers an unread neighbour — including the
    // one above when the row below is already read — which fixes "drag doesn't
    // move to the next unread email up". If the next candidate is itself part
    // of a multi-select drop, clear the reader instead.
    const advancingReader = wasSelected && fallback && !fallbackIsMoved;
    const releaseReaderHold =
      isProductivityLayout && advancingReader ? holdReaderTransition() : null;
    if (wasSelected) {
      if (advancingReader) {
        if ($threadingEnabled) selectConversation(fallback);
        else selectMessage(fallback, { inPlace: true });
      } else {
        mailboxStore?.state?.selectedMessage?.set?.(null);
        mailboxStore?.state?.selectedConversation?.set?.(null);
        mailboxStore?.state?.messageBody?.set?.('');
        mailboxStore?.state?.attachments?.set?.([]);
      }
    }

    try {
      const messagesToMove = filteredItems.flatMap((item) =>
        item.messages && item.messages.length > 0 ? item.messages : [item],
      );
      let totalMessageCount = messagesToMove.length;
      if (mailboxStore?.actions?.bulkMoveMessages) {
        // One optimistic removal for the whole drop. Moving one message at a
        // time waited a round trip each, so a dragged thread shrank row by row.
        const result = await mailboxStore.actions.bulkMoveMessages(messagesToMove, targetFolder);
        totalMessageCount = movedCount(result);
        if (!totalMessageCount) return;
      } else if (mailboxStore?.actions?.moveMessage) {
        for (const msg of messagesToMove) {
          await mailboxStore.actions.moveMessage(msg, targetFolder, { stayInFolder: true });
        }
      }
      // (the checked rows were dragged: they are gone, and so are their checks)
      if (itemsToMove.length > 1) clearSelection();

      if (totalMessageCount === 1) {
        showMoveToast(i18n.t('ui.mail.mailbox.toasts.movedTo', { folder: folder.name }), 'success');
      } else {
        showMoveToast(
          i18n.t('ui.mail.mailbox.toasts.movedCountTo', {
            count: totalMessageCount,
            folder: folder.name,
          }),
          'success',
        );
      }
    } catch (err) {
      console.error('Failed to move message:', err);
      showMutationError(err, i18n.t('ui.mail.mailbox.toasts.moveFailed'));
    } finally {
      releaseReaderHold?.();
    }
  };

  // Reader swipe navigation handlers
  const handleReaderSwipeStart = (e: TouchEvent) => {
    if (!swipesEnabled()) return;
    if (!$mobileReader) return;

    const touch = e.touches[0];
    // A strip that scrolls sideways (the attachments) keeps its own swipe:
    // reading it as a reader swipe opened another message instead. An outbox
    // item has no next or previous: the list behind it is the folder left.
    const target = e.target as Element | null;
    if (
      outboxSelected ||
      isEdgeSwipeStart(touch.clientX) ||
      target?.closest?.('.overflow-x-auto, [data-no-reader-swipe]')
    ) {
      // Document-level edge navigation owns this gesture.
      readerSwipeStartX = 0;
      readerSwipeStartY = 0;
      readerSwipeDistance = 0;
      readerSwiping = false;
      readerSwipeDirection = null;
      return;
    }

    readerSwipeStartX = touch.clientX;
    readerSwipeStartY = touch.clientY;
    readerSwipeDistance = 0;
    readerSwiping = false;
    readerSwipeDirection = null;
  };

  const handleReaderSwipeMove = (e: TouchEvent) => {
    if (!swipesEnabled()) return;
    if (!$mobileReader) return;
    if (readerSwipeStartX === 0) return;

    const currentX = e.touches[0].clientX;
    const currentY = e.touches[0].clientY;
    const deltaX = currentX - readerSwipeStartX;
    const deltaY = currentY - readerSwipeStartY;

    // Only detect horizontal swipes, allow vertical scrolling
    if (!readerSwiping && Math.abs(deltaX) > 15) {
      if (Math.abs(deltaX) > Math.abs(deltaY) * 2) {
        readerSwiping = true;
        readerSwipeDirection = deltaX > 0 ? 'right' : 'left';
      }
    }

    if (readerSwiping) {
      readerSwipeDistance = deltaX;
    }
  };

  const handleReaderSwipeEnd = () => {
    if (!swipesEnabled()) return;
    if (!$mobileReader) return;

    const distance = Math.abs(readerSwipeDistance);
    const direction = readerSwipeDistance > 0 ? 'right' : 'left';

    // Threshold for navigation
    if (distance > 50 && readerSwiping) {
      if (direction === 'left') {
        // Swipe left = go to next email
        selectNext();
      } else {
        // Swipe right = go to previous email
        selectPrevious();
      }
    }

    // Reset reader swipe state
    readerSwipeStartX = 0;
    readerSwipeStartY = 0;
    readerSwipeDistance = 0;
    readerSwiping = false;
    readerSwipeDirection = null;
  };

  // Passive: .fe-reader is touch-action: pan-y, so the browser has no
  // horizontal gesture to cancel, and a non-passive listener made every
  // scroll of the reader wait for the main thread.
  $effect(() => {
    if (!readerPaneEl) return;
    readerPaneEl.addEventListener('touchmove', handleReaderSwipeMove, { passive: true });
    return () => {
      readerPaneEl?.removeEventListener('touchmove', handleReaderSwipeMove);
    };
  });

  /**
   * Handle swipe gestures forwarded from inside the EmailIframe. Touch events
   * inside the iframe don't bubble to the parent, so the iframe srcdoc posts
   * swipe phase events to us and we reuse the same reader swipe logic.
   */
  const handleIframeSwipe = (phase: string, detail: Row) => {
    if (!swipesEnabled()) return;
    if (!$mobileReader) return;
    if (phase === 'start') {
      readerSwipeStartX = typeof detail?.x === 'number' ? detail.x : 0;
      readerSwipeStartY = typeof detail?.y === 'number' ? detail.y : 0;
      // (the frame's own x: at the screen's edge only where the reader is
      // the full width, and edge back is only there, up to the drawer width)
      iframeEdgeBackGesture = isDrawerViewport() && isEdgeSwipeStart(readerSwipeStartX);
      readerSwipeDistance = 0;
      readerSwiping = false;
      readerSwipeDirection = null;
    } else if (phase === 'move') {
      // (a touch from x = 0 is still a start: only a reset one is not)
      if (!readerSwipeStartX && !iframeEdgeBackGesture && !readerSwipeStartY) return;
      const dx = typeof detail?.dx === 'number' ? detail.dx : 0;
      const dy = typeof detail?.dy === 'number' ? detail.dy : 0;
      if (iframeEdgeBackGesture) {
        const edgeSwipe = evaluateEdgeSwipe({
          startX: readerSwipeStartX,
          startY: readerSwipeStartY,
          currentX: readerSwipeStartX + dx,
          currentY: readerSwipeStartY + dy,
        });
        readerSwiping = edgeSwipe.hasHorizontalIntent;
        readerSwipeDistance = dx;
      } else {
        if (!readerSwiping && Math.abs(dx) > 15 && Math.abs(dx) > Math.abs(dy) * 2) {
          readerSwiping = true;
          readerSwipeDirection = dx > 0 ? 'right' : 'left';
        }
        if (readerSwiping) {
          readerSwipeDistance = dx;
        }
      }
    } else if (phase === 'end') {
      if (detail?.cancelled) {
        // the system took the touch: nothing happens
      } else if (iframeEdgeBackGesture) {
        const edgeSwipe = evaluateEdgeSwipe({
          startX: readerSwipeStartX,
          startY: readerSwipeStartY,
          currentX: readerSwipeStartX + readerSwipeDistance,
          currentY: readerSwipeStartY,
        });
        // Back from the reader is closing it. history.back() did nothing in
        // an app webview with a single history entry.
        if (edgeSwipe.shouldNavigate) closeReaderFullscreen({ clearSelection: true });
      } else {
        const distance = Math.abs(readerSwipeDistance);
        const direction = readerSwipeDistance > 0 ? 'right' : 'left';
        if (distance > 50 && readerSwiping) {
          if (direction === 'left') selectNext();
          else selectPrevious();
        }
      }
      readerSwipeStartX = 0;
      readerSwipeStartY = 0;
      readerSwipeDistance = 0;
      readerSwiping = false;
      readerSwipeDirection = null;
      iframeEdgeBackGesture = false;
    }
  };

  const archiveMessage = async (msg: Row) => {
    if (!msg) return;
    const targets = msg?.messages?.length ? msg.messages : [msg];
    return archiveMessages(targets);
  };

  // `success` is false when nothing was moved, as for mail already in Archive.
  const archiveMessages = async (messages: Row[], { reload = true } = {}) => {
    const targets = dedupeMessagesHelper(messages);
    if (!targets.length) return { success: false };
    let success = false;
    try {
      const archivePath = mailboxStore?.actions?.getArchiveFolderPath?.();
      if (targets.length > 1 && archivePath && mailboxStore?.actions?.bulkMoveMessages) {
        // A thread or a selection goes in one optimistic step. Archiving its
        // messages one by one waited a round trip for each, so the row lingered
        // with its count going down.
        // (Each account's messages go to that account's own Archive.)
        const result = await mailboxStore.actions.bulkMoveMessages(targets, ARCHIVE, {
          demoAction: i18n.t('actions.archive'),
        });
        if (result?.blocked) return { success: false, blocked: true };
        // (a move the server did not get is queued, and its row has gone too)
        success = result?.success > 0 || result?.failed > 0;
      } else {
        for (const target of targets) {
          let result;
          if (mailboxStore?.actions?.archiveMessage) {
            result = await mailboxStore.actions.archiveMessage(target);
          } else if (mailboxView?.archiveMessage) {
            result = await mailboxView.archiveMessage(target);
          }
          if (result?.blocked) return result;
          if (result?.success) success = true;
        }
      }
      if (reload) {
        await reloadMessages();
      }
      return { success };
    } catch (err) {
      console.error('Archive failed', err);
      throw err;
    }
  };

  const getSelectedMessagesFromConversations = () => {
    const ids = get(selectedConversationIds) || [];
    if (!ids.length) return [];
    const threadingOn = $threadingEnabled ?? true;
    if (!threadingOn) {
      const msgs = get(filteredMessages) || [];
      return msgs.filter((m) => ids.includes(selectionIdOf(m)));
    }
    const convs = get(filteredConversations) || [];
    const byId = new Map(convs.map((c) => [c.id, c]));
    const selected: Row[] = [];
    ids.forEach((id) => {
      const conv = byId.get(id);
      if (conv?.messages?.length) selected.push(...conv.messages);
    });
    return dedupeMessagesHelper(selected);
  };

  const showToast = (msg: string, type = 'info', options?: Record<string, unknown>) =>
    mailboxView?.toasts?.show?.(msg, type, options);
  // A confirmation of a move, archive or delete. Only one toast shows at a
  // time, so it carries the Undo button the move's own toast offered.
  const showMoveToast = (msg: string, type = 'success') =>
    showToast(msg, type, { duration: 5000, action: undoActionToCarry() });
  // "2 tracking pixels and 3 images blocked", for the reader's images bar.
  const blockedImagesText = (pixels: number, images: number) => {
    const parts: string[] = [];
    if (pixels > 0) {
      parts.push(
        pixels === 1
          ? $t('ui.mail.mailbox.images.pixelOne')
          : $t('ui.mail.mailbox.images.pixelMany', { count: pixels }),
      );
    }
    if (images > 0) {
      parts.push(
        images === 1
          ? $t('ui.mail.mailbox.images.imageOne')
          : $t('ui.mail.mailbox.images.imageMany', { count: images }),
      );
    }
    const what =
      parts.length > 1
        ? $t('ui.mail.mailbox.images.and', { first: parts[0], second: parts[1] })
        : parts[0];
    return $t('ui.mail.mailbox.images.blocked', { what });
  };
  // Counted toasts: one key for a single item and one for more.
  const conversationsText = (key: string, count: number) =>
    i18n.t(`ui.mail.mailbox.conversations.${key}${count === 1 ? 'One' : 'Many'}`, { count });
  const messagesText = (key: string, count: number) =>
    i18n.t(`ui.mail.mailbox.messages.${key}${count === 1 ? 'One' : 'Many'}`, { count });
  const showMutationError = (error: unknown, message: string) => {
    if (!isDemoBlockedError(error)) showToast(message, 'error');
  };
  let missingMessageIdToastShown = false;
  const formatAddressList = (list: Row[] = []) => displayAddresses(list).join(', ');
  const resolveAddressValue = (list: Row[], fallback: string | null) => {
    const formatted = formatAddressList(list);
    if (formatted) return formatted;
    const fallbackValue = String(fallback || '').trim();
    return fallbackValue || '';
  };
  const copyToClipboard = async (value: string) => {
    if (!value) return false;
    if (typeof window === 'undefined') return false;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
      const textarea = document.createElement('textarea');
      textarea.value = value;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      textarea.style.pointerEvents = 'none';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  };
  const copyAddressValue = async (list: Row[], fallback: string | null, event: Event) => {
    if ((event?.target as Element | null)?.closest?.('button')) return;
    const value = resolveAddressValue(list, fallback);
    if (!value) return;
    const ok = await copyToClipboard(value);
    if (ok) {
      showToast(i18n.t('common.copied'), 'success');
    } else {
      showToast(i18n.t('common.copyFailed'), 'error');
    }
  };
  const handleAddressCopyKey = (list: Row[], fallback: string | null, event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      copyAddressValue(list, fallback, event);
    }
  };
  const showMissingMessageIdToast = (action: string) => {
    if (missingMessageIdToastShown) return;
    showToast(i18n.t('ui.mail.mailbox.toasts.missingId', { action }), 'error');
    missingMessageIdToastShown = true;
  };
  const getLabelId = (label: Row) => label?.id || label?.keyword || label?.value || label?.name;
  const getLabelTargets = () => {
    const selected = getSelectedMessagesFromConversations();
    if (selected.length) return selected;
    const activeMsg = getActiveMessage();
    return activeMsg ? [activeMsg] : [];
  };
  const labelStateForTargets = (label: Row, targets: Row[] = []) => {
    const id = canonicalizeLabelKeyword(getLabelId(label));
    if (!id) return 'none';
    if (!targets.length) return 'none';
    const total = targets.length;
    let withLabel = 0;
    targets.forEach((msg) => {
      const labels = msg.labels || msg.label_ids || msg.labelIds || [];
      const normalized = (labels || []).map((l: string) => canonicalizeLabelKeyword(l));
      if (normalized.includes(id)) withLabel += 1;
    });
    if (withLabel === 0) return 'none';
    if (withLabel === total) return 'all';
    return 'partial';
  };
  const labelState = (label: Row) => labelStateForTargets(label, getLabelTargets());
  const getContextLabelTargets = () => {
    if (contextMenuMessage) return [contextMenuMessage];
    return [];
  };
  const contextLabelState = (label: Row) => labelStateForTargets(label, getContextLabelTargets());
  // Whether an account has a label (by its keyword). The account on screen's
  // labels are loaded; another account's are what its cache holds, or what
  // its own server lists when it was never opened here.
  const accountHasLabel = async (account: string, keyword: string) => {
    if (isActiveAccount(account)) return true;
    const named = (rows: Array<Record<string, string>>) =>
      rows.some(
        (l) => canonicalizeLabelKeyword(l.id || l.keyword || l.value || l.name) === keyword,
      );
    const cached = (await db.labels
      .where('account')
      .equals(account)
      .toArray()
      .catch(() => [])) as Array<Record<string, string>>;
    if (named(cached)) return true;
    try {
      const data = (await fetchAccountData({ account })) as {
        settings?: { labels?: Array<Record<string, string>> };
      };
      return named(data?.settings?.labels || []);
    } catch {
      return false;
    }
  };
  const applyLabelToTargets = async (label: Row) => {
    const id = getLabelId(label);
    if (!id) return;
    const all = getLabelTargets();
    if (!all.length) {
      showToast(i18n.t('ui.mail.mailbox.labels.selectMessage'), 'info');
      labelMenuOpen = false;
      return;
    }
    // Labels are an account's own. In All inboxes a message of another
    // account gets the label when that account has one by the same name;
    // the others are left as they are, and the notice says how many.
    const keyword = canonicalizeLabelKeyword(id);
    const owners = [...new Set(all.map((msg) => accountOfMessage(msg)))];
    const has = new Map(
      await Promise.all(
        owners.map(async (owner) => [owner, await accountHasLabel(owner, keyword)] as const),
      ),
    );
    const targets = all.filter((msg) => has.get(accountOfMessage(msg)));
    const skipped = all.length - targets.length;
    const state = labelState(label);
    const action = state === 'all' ? 'remove' : 'add';
    const seen = new Set();
    let updated = 0;
    for (const msg of targets) {
      const key = `${accountOfMessage(msg)}\u0000${msg?.id}`;
      if (!msg?.id || seen.has(key)) continue;
      seen.add(key);
      try {
        if (mailboxView?.contextLabel) {
          await mailboxView.contextLabel(msg, id, { action, silent: true });
        }
        updated += 1;
      } catch (err) {
        console.warn('label apply failed', err);
      }
    }
    if (updated || skipped) {
      const done = updated
        ? i18n.t(
            `ui.mail.mailbox.labels.${action === 'remove' ? 'removed' : 'applied'}${updated === 1 ? 'One' : 'Many'}`,
            { count: updated },
          )
        : '';
      const left = skipped
        ? i18n.t('ui.unified2.labelNotInAccount', { count: skipped, label: label?.name || id })
        : '';
      showToast([done, left].filter(Boolean).join(' '), skipped ? 'warning' : 'success');
      if (updated) await mailboxView?.loadLabels?.();
    }
    labelMenuOpen = false;
  };

  const searchByLabel = (label: Row) => {
    const id = getLabelId(label);
    if (!id) return;
    const term = `label:${id}`;
    onSearch(term);
    if (searchInputEl) {
      searchInputEl.value = term;
    }
  };

  const folderIconClass = (folder: Row) => {
    const icon = folder?.icon || 'folder';
    // Normalize to safe class; unknown icons still use the base mask
    const safe = String(icon)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/gi, '-');
    return `fe-folder-icon fe-icon-${safe}`;
  };

  const getFolderIcon = (folder: Row) => {
    // Always use Send icon for the resolved sent folder
    const folderPath = (folder?.path || '').toUpperCase();
    const resolvedSent = (sentFolderPath || '').toUpperCase();
    if (resolvedSent && folderPath === resolvedSent) return Send;

    const iconType = (folder?.icon || 'folder').toLowerCase();
    const iconMap = {
      inbox: Inbox,
      sent: Send,
      'sent mail': Send,
      'sent items': Send,
      // The pen-on-page glyph turns to mush at 16px.
      drafts: layoutPreview ? File : FileEdit,
      trash: Trash2,
      deleted: Trash2,
      archive: Archive,
      all: Archive,
      // Gmail's Starred and Important, which it lists as folders.
      flagged: Star,
      important: Bookmark,
      // Same icon for both: they are the same kind of folder, and Forward
      // Email accounts start with one of each.
      junk: ShieldAlert,
      spam: ShieldAlert,
      folder: FolderIcon,
    };
    return iconMap[iconType as keyof typeof iconMap] || FolderIcon;
  };

  // Folder management helpers
  let folderActionModal = $state<{ action: 'create' | 'rename'; folder: Row } | null>(null);

  const visibleFolders = $derived.by(
    () => getVisibleFolders($folders || [], $expandedFolders) as FolderRow[],
  );

  const hasChildren = (folder: Row) => {
    if (!folder || !$folders) return false;
    return mailboxStore?.actions?.hasChildren?.(folder, $folders) || false;
  };

  const getFolderMessageCount = async (folderPath: string) => {
    try {
      // Scoped to the active account: folder paths are not unique across
      // accounts, so an unscoped count told the delete-folder confirmation how
      // many messages EVERY signed-in account has cached under that path.
      const account = $currentAccount || Local.get('email') || 'default';
      const count = await db.messages
        .where('[account+folder]')
        .equals([account, folderPath])
        .count();
      return count;
    } catch (err) {
      console.error('getFolderMessageCount error:', err);
      return 0;
    }
  };

  const handleFolderContextMenu = async (event: MouseEvent, folder: Row) => {
    event.preventDefault();
    event.stopPropagation();
    const x = event.clientX;
    const y = event.clientY;
    if (isTauriDesktop) {
      folderContextMenu.set(null);
      const { showNativeFolderMenu } = await import('../utils/native-context-menu');
      const shown = await showNativeFolderMenu({
        isSystemFolder: isSystemFolder(folder.path),
        isPurgeable: isPurgeableFolder(folder),
        actions: {
          onCreateSubfolder: () => handleCreateSubfolder(folder),
          onRename: () => handleRenameFolder(folder),
          onMarkAsRead: () => handleMarkFolderAsRead(folder),
          onEmpty: () => promptEmptyFolder(folder),
          onDelete: () => handleDeleteFolder(folder),
        },
      });
      if (shown) return;
    }
    folderContextMenu.set({ x, y, folder });
  };

  const closeFolderContextMenu = () => {
    folderContextMenu.set(null);
  };

  const toggleFolderExpansion = (folderPath: string) => {
    mailboxStore?.actions?.toggleFolderExpansion?.(folderPath);
  };

  const handleCreateRootFolder = () => {
    folderActionModal = { action: 'create', folder: null };
  };

  const handleCreateSubfolder = (folder: Row) => {
    folderActionModal = { action: 'create', folder };
  };

  const handleRenameFolder = (folder: Row) => {
    folderActionModal = { action: 'rename', folder };
  };

  const handleDeleteFolder = async (folder: Row) => {
    const count = await getFolderMessageCount(folder.path);
    const name = folder.name || folder.path;
    const message =
      count > 0
        ? i18n.t(
            count === 1
              ? 'ui.mail.mailbox.folders.deleteWithOne'
              : 'ui.mail.mailbox.folders.deleteWithMany',
            { name, count },
          )
        : i18n.t('ui.mail.mailbox.folders.deleteEmpty', { name });

    showConfirmDialog(
      i18n.t('ui.mail.mailbox.folders.deleteTitle'),
      message,
      async () => {
        try {
          await mailboxStore?.actions?.deleteFolder?.(folder.path);
          showToast(i18n.t('ui.mail.mailbox.folders.deleted', { name }), 'success');
        } catch (err) {
          showMutationError(
            err,
            i18n.t('ui.mail.mailbox.folders.deleteFailed', { error: (err as Error).message }),
          );
        }
      },
      true, // danger
    );
  };

  const handleMarkFolderAsRead = async (folder: Row) => {
    try {
      await mailboxStore?.actions?.markFolderAsRead?.(folder.path);
      showToast(
        i18n.t('ui.mail.mailbox.folders.markedRead', { name: folder.name || folder.path }),
        'success',
      );
    } catch (err) {
      showToast(
        i18n.t('ui.mail.mailbox.folders.markReadFailed', { error: (err as Error).message }),
        'error',
      );
    }
  };

  // Trash and Junk are the only folders the server purges on a retention
  // window, and the only ones where "empty" means anything beyond deleting
  // each message by hand.
  const isPurgeableFolder = (folder: Row) =>
    matchesFolderKey(folder?.path, ['TRASH', 'DELETED', 'DELETED ITEMS', 'SPAM', 'JUNK']);

  let emptyFolderTarget = $state<Row>(null);
  let emptyingFolder = $state(false);

  const promptEmptyFolder = (folder: Row) => {
    emptyFolderTarget = folder;
  };

  const confirmEmptyFolder = async () => {
    const folder = emptyFolderTarget;
    if (!folder) return;
    emptyingFolder = true;
    try {
      const result = await mailboxStore?.actions?.emptyFolder?.(folder.path);
      if (!result?.success) {
        showToast(result?.error || i18n.t('ui.mail.mailbox.folders.emptyFailed'), 'error');
        return;
      }
      const label = folder.name || folder.path;
      if (result.partial) {
        // The listing was cut short, so some messages were never enumerated.
        showToast(
          i18n.t('ui.mail.mailbox.folders.emptyPartial', { count: result.count, name: label }),
          'warning',
        );
      } else if (result.failed) {
        showToast(
          i18n.t('ui.mail.mailbox.folders.emptySomeFailed', {
            count: result.count,
            name: label,
            failed: result.failed,
          }),
          'warning',
        );
      } else {
        showToast(i18n.t('ui.mail.mailbox.folders.emptied', { name: label }), 'success');
      }
    } catch (err) {
      showMutationError(
        err,
        i18n.t('ui.mail.mailbox.folders.emptyFailedDetail', { error: (err as Error).message }),
      );
    } finally {
      emptyingFolder = false;
      emptyFolderTarget = null;
    }
  };

  const handleFolderActionConfirm = async (action: string, folder: Row, value: string) => {
    try {
      if (action === 'create') {
        const parentPath = folder?.path || '';
        await mailboxStore?.actions?.createFolder?.(parentPath, value);
        showToast(i18n.t('ui.mail.mailbox.folders.created', { name: value }), 'success');
      } else if (action === 'rename') {
        await mailboxStore?.actions?.renameFolder?.(folder.path, value);
        showToast(i18n.t('ui.mail.mailbox.folders.renamed', { name: value }), 'success');
      }
    } catch (err) {
      showMutationError(
        err,
        i18n.t(
          action === 'rename'
            ? 'ui.mail.mailbox.folders.renameFailed'
            : 'ui.mail.mailbox.folders.createFailed',
          { error: (err as Error).message },
        ),
      );
    } finally {
      folderActionModal = null;
    }
  };

  const handleFolderActionClose = () => {
    folderActionModal = null;
  };

  const isSystemFolder = (folderPath: string) => {
    return mailboxStore?.actions?.isSystemFolder?.(folderPath) || false;
  };

  const bulkArchive = async () => {
    const messages = getSelectedMessagesFromConversations();
    if (!messages.length) return;

    const total = messages.length;
    if (total > 5) {
      showToast(i18n.t('ui.mail.mailbox.toasts.archiving', { count: total }), 'info');
    }

    try {
      // Use optimized bulk move if available
      if (mailboxStore?.actions?.bulkMoveMessages) {
        if (!isDemoMode()) advancePastRemoved(messages);
        const result = await mailboxStore.actions.bulkMoveMessages(messages, ARCHIVE, {
          demoAction: i18n.t('actions.archive'),
        });
        if (result?.blocked) return;
        const { success, failed } = result;
        clearSelection();
        // In the background, as deleteMessages does; the pending-delete
        // tracker keeps the reload from bringing the rows back.
        void reloadMessages();

        if (success > 0) {
          showMoveToast(conversationsText('archived', success), 'success');
        }
        if (failed > 0) {
          showToast(messagesText('archiveFailed', failed), 'error');
        }
      } else {
        // Fallback to individual archives
        let successCount = 0;

        for (const msg of messages) {
          try {
            let result;
            if (mailboxStore?.actions?.archiveMessage)
              result = await mailboxStore.actions.archiveMessage(msg);
            else result = await mailboxView?.archiveMessage?.(msg);
            if (result?.blocked) return;
            successCount++;
          } catch {
            // continue
          }
        }

        pruneMessages(messages.map((m) => m.id));
        clearSelection();
        await reloadMessages();
        showToast(conversationsText('archived', successCount), 'success');
      }
    } catch (err) {
      showMutationError(err, i18n.t('ui.mail.mailbox.toasts.archiveMessagesFailed'));
    }
  };

  // Send a message the outbox gave up on. One whose answer never came may
  // already have gone out, so that one is asked about first.
  const retryFailedOutboxItem = (item: Row) => {
    if (!item?.id) return;
    const send = async () => {
      try {
        const result: Row = await retryOutboxItem(item.id);
        await loadOutboxItems();
        if (result?.success === false && result.error) showToast(result.error, 'error');
      } catch (err) {
        console.error('[Mailbox] Failed to retry outbox item:', err);
        showToast(i18n.t('ui.mail.mailbox.outbox.retryFailed'), 'error');
      }
    };
    if (item.lastError === UNCONFIRMED_SEND_MESSAGE) {
      showConfirmDialog(
        i18n.t('ui.mail.mailbox.outbox.sendAgainTitle'),
        i18n.t('ui.mail.mailbox.outbox.sendAgainMessage'),
        send,
      );
      return;
    }
    void send();
  };

  const showConfirmDialog = (
    title: string,
    message: string,
    action: () => void,
    danger = false,
  ) => {
    confirmDialogTitle = title;
    confirmDialogMessage = message;
    confirmDialogAction = action;
    confirmDialogDanger = danger;
    confirmDialogVisible = true;
  };

  // (its text stays while it fades out)
  const hideConfirmDialog = () => {
    confirmDialogVisible = false;
    confirmDialogAction = null;
  };

  const confirmAction = async () => {
    const action = confirmDialogAction;
    hideConfirmDialog();
    if (action) await action();
  };

  const deleteMessages = async (messagesToDelete: Row[], { permanent = false } = {}) => {
    const targets = resolveDeleteTargetsHelper(messagesToDelete);
    if (!targets.length) return;

    // Remove from UI optimistically for real accounts. Demo mutations are
    // preflighted by the store before any optimistic state change so blocked
    // actions leave the message, selection, and reader position intact.
    if (!isDemoMode()) {
      // The messages store uses deferredWritable which automatically defers
      // .set() calls that shrink the array through requestAnimationFrame,
      // preventing the macOS 26+ WebKit use-after-free crash. See deferred-store.ts.
      const removedKeys = new Set(targets.map(accountMessageKey));
      advancePastRemoved(targets);
      messagesStore.update((list: Message[]) =>
        list.filter((m) => !removedKeys.has(accountMessageKey(m))),
      );
      clearSelection();
    }

    try {
      if (mailboxStore?.actions?.bulkDeleteMessages) {
        const result = await mailboxStore.actions.bulkDeleteMessages(targets, { permanent });
        if (result?.blocked) return result;
        const { failed } = result;
        // Reconcile with the server in the background, matching archive.
        // Deleted ids are held out of incoming responses by the pending
        // delete tracker, so the reload cannot resurrect them. Awaiting a
        // full list reload here kept the delete on the critical path.
        void reloadMessages();
        // Remote.request already surfaces the actionable demo warning. Avoid
        // replacing it immediately with a generic failure toast: the toast host
        // intentionally displays only one item at a time.
        if (failed > 0 && !isDemoMode()) {
          showToast(messagesText('deleteFailed', failed), 'error');
        }
      } else {
        for (const msg of targets) {
          if (mailboxStore?.actions?.deleteMessage) {
            await mailboxStore.actions.deleteMessage(msg, { permanent });
          } else {
            await mailboxView?.deleteMessage?.(msg);
          }
        }
        pruneMessages(targets.map((m) => m.id));
      }
      return { success: targets.length, failed: 0 };
    } catch (err) {
      console.error('deleteMessages failed', err);
      showMutationError(err, i18n.t('ui.mail.mailbox.toasts.deleteSomeFailed'));
    }
  };

  // One message of the open conversation goes to Trash and the others stay
  // open: a forwarded copy of mail already received, say. Delete in the
  // reader's own bar still takes the whole conversation.
  const deleteThreadMessage = async (message: Row) => {
    const conv = $selectedConversation;
    const rest = threadMessages.filter((m: Row) => m.id !== message?.id);
    if (!conv || !rest.length) return deleteMessages([message]);
    if (!isDemoMode()) {
      // (the reader moves on to another conversation when its open message goes)
      if ($selectedMessage?.id === message.id) {
        selectMessage(rest[rest.length - 1], { inPlace: true });
      }
      const without = (list: Row[]) => (list || []).filter((m: Row) => m.id !== message.id);
      updateSelectedConversation({
        ...conv,
        messages: without(conv.messages),
        ...(conv.previewMessages ? { previewMessages: without(conv.previewMessages) } : {}),
      });
    }
    return deleteMessages([message]);
  };

  // Deleting what is already in Trash erases it, so it is asked about first.
  const isInTrash = (m: Row) => {
    const folder = m.folder || $selectedFolder;
    return (
      normalizeFolderKey(folder) === normalizeFolderKey(folderFor(m, { role: 'trash' })) ||
      matchesFolderKey(folder, ['TRASH', 'DELETED', 'DELETED ITEMS'])
    );
  };
  const anyInTrash = (items: Row[]) => resolveDeleteTargetsHelper(items).some(isInTrash);
  const confirmDeleteFromTrash = (items: Row[], action: () => unknown) => {
    const count = resolveDeleteTargetsHelper(items).length;
    showConfirmDialog(
      conversationsText('deleteTitle', count),
      i18n.t('ui.mail.mailbox.toasts.deleteInTrash'),
      action,
      true,
    );
  };

  const bulkDelete = async ({ permanent = false } = {}) => {
    const messages = getSelectedMessagesFromConversations();
    if (!messages.length) return;

    if (permanent) {
      showConfirmDialog(
        conversationsText('deleteTitle', messages.length),
        i18n.t('contextMenu.permanentDelete'),
        () => deleteMessages(messages, { permanent }),
        true,
      );
      return;
    }

    if (anyInTrash(messages)) {
      confirmDeleteFromTrash(messages, () => deleteMessages(messages));
      return;
    }

    const count = messages.length;
    showConfirmDialog(
      conversationsText('deleteTitle', count),
      i18n.t(
        count === 1
          ? 'ui.mail.mailbox.toasts.deleteMessageOne'
          : 'ui.mail.mailbox.toasts.deleteMessageMany',
      ),
      async () => {
        deleteMessages(messages);
      },
      true,
    );
  };

  const bulkMoveTo = async (path: MoveTarget) => {
    if (!path) {
      showToast(i18n.t('bulk.pickFolder'), 'info');
      return;
    }
    const messages = getSelectedMessagesFromConversations();
    if (!messages.length) return;

    // Close the dropdown
    bulkMoveOpen.set(false);

    const total = messages.length;
    if (total > 5) {
      showToast(i18n.t('ui.mail.mailbox.toasts.moving', { count: total }), 'info');
    }

    try {
      // Use optimized bulk move if available
      if (mailboxStore?.actions?.bulkMoveMessages) {
        if (!isDemoMode()) advancePastRemoved(messages);
        const { success, failed } = await mailboxStore.actions.bulkMoveMessages(messages, path);
        clearSelection();
        void reloadMessages();

        if (success > 0) {
          showMoveToast(conversationsText('moved', success), 'success');
        }
        if (failed > 0) {
          showToast(messagesText('moveFailed', failed), 'error');
        }
      } else {
        // Fallback to individual moves
        let successCount = 0;
        let failCount = 0;

        for (const msg of messages) {
          try {
            const result = await mailboxView?.moveMessage?.(msg, path, { stayInFolder: true });
            if (result?.success !== false) successCount++;
            else failCount++;
          } catch {
            failCount++;
          }
        }

        pruneMessages(messages.map((m) => m.id));
        clearSelection();
        await reloadMessages();

        if (successCount > 0) {
          showToast(conversationsText('moved', successCount), 'success');
        }
        if (failCount > 0) {
          showToast(messagesText('moveFailed', failCount), 'error');
        }
      }
    } catch (err) {
      showMutationError(err, i18n.t('ui.mail.mailbox.toasts.moveMessagesFailed'));
    }
  };
  const moveReaderTo = async (
    target: MoveTarget,
    { successToast = i18n.t('notifications.messageMoved') } = {},
  ) => {
    if (!target) return;
    const msg = getActiveMessage();
    if (!msg) return;
    const path = folderFor(msg, target);
    const fallback = nextCandidate();
    const releaseReaderHold = isProductivityLayout && fallback ? holdReaderTransition() : null;
    readerMoveOpen = false;
    readerHeaderMoveOpen = false;
    // Advance before the move, as archive and delete do. Selecting the next
    // message only after the round trip let the store's own pick show first,
    // so the reader switched twice.
    const advanceFirst = fallback && !isDemoMode();
    if (advanceFirst) {
      if ($threadingEnabled) selectConversation(fallback);
      else selectMessage(fallback, { inPlace: true });
    } else if (!fallback && !isDemoMode()) {
      leaveReaderForList();
    }
    try {
      let moveResult;
      if (mailboxStore?.actions?.moveMessage) {
        moveResult = await mailboxStore.actions.moveMessage(msg, path, { stayInFolder: true });
      } else if (mailboxView?.moveMessage) {
        moveResult = await mailboxView.moveMessage(msg, path, { stayInFolder: true });
      } else if (mailboxView?.contextMoveTo) {
        moveResult = await mailboxView.contextMoveTo(path);
      } else if (mailboxView?.bulkMoveTo) {
        moveResult = await mailboxView.bulkMoveTo(path);
      }
      if (moveResult?.success !== false) {
        showMoveToast(successToast, 'success');
        if (fallback && !advanceFirst) {
          if ($threadingEnabled) selectConversation(fallback);
          else selectMessage(fallback, { inPlace: true });
        }
      }
      // moveMessage reconciles with the server itself; a second full reload
      // here only replaced the list again.
    } catch (err) {
      showMutationError(err, i18n.t('ui.mail.mailbox.toasts.moveFailed'));
    } finally {
      releaseReaderHold?.();
    }
  };

  // ── Single-message flag helpers ──────────────────────────────────────
  // These mirror the proven markMessageRead pattern: re-read from the
  // store for fresh flags, optimistic UI, pending-mutation guard, await
  // the API call, then write to IDB + invalidate caches.  The bulk
  // wrappers below call these sequentially for each selected message.

  // A read change failed. When the failure can pass it is queued and sent
  // again, like the store's toggleRead; otherwise only this message is put
  // back, and only while its account is still on screen. Restoring the whole
  // list from before could bring back another account's messages after a
  // switch, and the change was never retried.
  // The rows a change is worked out from, as they are now: the folder's
  // list, or every account's while All inboxes is the list (a row of another
  // account is not in the folder's list, and its copy from before the last
  // change would be changed again).
  const rowsOnScreen = (): Message[] =>
    (get(listOverride) as Message[] | null) ||
    (source.state?.messages ? get(messagesStore) || [] : []);
  const recoverReadChange = async ({ err, account, previous, updated, apiId }: Row) => {
    const payload = {
      messageId: apiId,
      internalId: previous.id,
      subject: previous.subject,
      isUnread: Boolean(previous.is_unread),
      flags: Array.isArray(previous.flags) ? previous.flags : [],
      folder: previous.folder,
    };
    let outcome = 'revert';
    try {
      outcome = await queueOrRevertFailedChange('toggleRead', payload, err, { account });
    } catch {
      outcome = 'revert';
    }
    if (outcome === 'queued') {
      // Cached as shown, so a reload before the retry does not flip it back
      await db.messages
        .where('[account+id]')
        .equals([account, updated.id])
        .modify({
          is_unread: updated.is_unread,
          is_unread_index: updated.is_unread ? 1 : 0,
          flags: updated.flags,
        })
        .catch(() => {});
      return;
    }
    // The message is gone from the server; the next sync removes it here.
    // (put back only where its row is on screen: its own account, or All inboxes)
    if (outcome === 'gone' || (!isActiveAccount(account) && !get(unifiedOpen))) return;
    // Clears the pending flag change and restores this one message
    await mailboxStore?.actions?.revertFailedMutation?.({
      type: 'toggleRead',
      payload: { ...payload, account },
    });
  };

  // Sends a read or unread change made here, as the account it was made in.
  // Shared by the single and bulk read actions below.
  const sendReadChange = async ({ previous, updated, account, label }: Row) => {
    const apiId = getMessageApiId(updated);
    if (!apiId) {
      console.warn(`${label} failed: missing message id`);
      return { missingId: true };
    }
    try {
      // A change to this message still waiting in the offline queue would be
      // sent after this one and undo it.
      await supersedeQueuedMutations({ account, messageIds: [apiId], type: 'toggleRead' }).catch(
        () => [],
      );
      await requireMailBackend(account).changeFlags(apiId, {
        flags: Array.isArray(updated.flags) ? updated.flags : [],
        ...(updated.is_unread ? { remove: ['\\Seen'] } : { add: ['\\Seen'] }),
      });
    } catch (err) {
      // A message the server no longer has needs no count kept for it
      const gone =
        (err as Row)?.status === 404 || /not (found|exist)/i.test((err as Row)?.message || '');
      if (gone) mailboxStore?.actions?.settleUnreadChange?.(updated.id, account);
      console.warn(`${label} failed`, err);
      await recoverReadChange({ err, account, previous, updated, apiId });
      return { failed: true };
    }
    // The server has the change, so the next unread count includes it
    mailboxStore?.actions?.settleUnreadChange?.(updated.id, account);
    await db.messages
      .where('[account+id]')
      .equals([account, updated.id])
      .modify({
        is_unread: updated.is_unread,
        is_unread_index: updated.is_unread ? 1 : 0,
        flags: updated.flags,
      })
      .catch(() => {});
    if (isActiveAccount(account)) {
      mailboxStore.actions.updateFolderUnreadCounts();
      // Invalidate the LRU cache so future loadMessages() reads fresh data from IDB
      const folder = updated.folder || get(selectedFolder);
      if (folder) mailboxStore.actions.invalidateFolderInMemCache(account, folder);
    }
    return { ok: true };
  };

  const markMessageUnread = async (
    msg: Row,
    { schedule = null }: { schedule?: Schedule | null } = {},
  ) => {
    if (!msg) return;
    // The account the change is made in, read before anything is awaited
    const account = accountOfMessage(msg);
    const list = rowsOnScreen();
    const current = list.find((m) => sameMessage(m, msg)) || msg;
    if (current.is_unread) return; // already unread
    const currentFlags = Array.isArray(current.flags) ? current.flags : [];
    const newFlags = currentFlags.filter((f: string) => f !== '\\Seen');
    const updated = {
      ...current,
      is_unread: true,
      is_unread_index: 1,
      flags: newFlags,
    };
    if (source.state?.messages?.update) {
      mailboxStore.state.messages.update((items: typeof list) =>
        items.map((m) => (sameMessage(m, updated) ? updated : m)),
      );
    }
    mailboxStore?.actions?.addPendingFlagMutation?.(updated.id, {
      is_unread: true,
      is_unread_index: 1,
      flags: updated.flags,
      account,
    });
    const send = () =>
      sendReadChange({
        previous: current,
        updated,
        account,
        label: 'markMessageUnread',
      });
    const { missingId } = (await (schedule ? schedule(send) : send())) as Awaited<
      ReturnType<typeof send>
    >;
    if (missingId) {
      showMissingMessageIdToast(i18n.t('ui.mail.mailbox.toasts.actionMarkUnread'));
      reloadMessages();
    }
  };

  // ── Bulk action wrappers ────────────────────────────────────────────
  // Every row changes on screen at once; the requests go out a few at a time.
  // The pending flag tracker keeps WS-driven refreshes from undoing the rows
  // while the requests are still on their way.

  // Runs a request when a slot is free
  type Schedule = (run: () => Promise<unknown>) => Promise<unknown>;

  const createRequestLimiter = (max: number): Schedule => {
    let active = 0;
    const waiting: Array<{
      run: () => Promise<unknown>;
      resolve: (value: unknown) => void;
      reject: (reason?: unknown) => void;
    }> = [];
    const next = () => {
      if (active >= max || !waiting.length) return;
      active++;
      const { run, resolve, reject } = waiting.shift()!;
      run()
        .then(resolve, reject)
        .finally(() => {
          active--;
          next();
        });
    };
    return (run: () => Promise<unknown>) =>
      new Promise((resolve, reject) => {
        waiting.push({ run, resolve, reject });
        next();
      });
  };

  const bulkMarkAs = async (unread: boolean) => {
    const messages = getSelectedMessagesFromConversations();
    if (!messages.length) return;
    const list = rowsOnScreen();
    const targets = messages
      .map((msg: Message) => list.find((m: Message) => sameMessage(m, msg)) || msg)
      .filter((current: Message) => Boolean(current.is_unread) !== unread);
    const schedule = createRequestLimiter(8);
    const mark = unread ? markMessageUnread : markMessageRead;
    const pending = targets.map((current: Message) => mark(current, { schedule }));
    clearSelection();
    if (targets.length > 0) {
      showToast(
        i18n.t(
          `ui.mail.mailbox.toasts.markedAs${unread ? 'Unread' : 'Read'}${targets.length === 1 ? 'One' : 'Many'}`,
          { count: targets.length },
        ),
        'success',
      );
    }
    await Promise.allSettled(pending);
  };

  const bulkMarkAsRead = () => bulkMarkAs(false);

  const bulkMarkAsUnread = () => bulkMarkAs(true);

  const bulkSpam = async () => {
    const path = spamFolderPath;
    if (!path) {
      showToast(i18n.t('ui.mail.mailbox.toasts.spamNotFound'), 'error');
      return;
    }
    await bulkMoveTo(path);
  };

  const bulkNotSpam = async () => {
    const path = inboxFolderPath;
    if (!path) {
      showToast(i18n.t('ui.mail.mailbox.toasts.inboxNotFound'), 'error');
      return;
    }
    await bulkMoveTo(path);
  };

  const openContextMenu = async (event: MouseEvent, item: Row) => {
    event?.preventDefault?.();
    // Touch-and-hold on mobile synthesizes a `contextmenu` DOM event, the
    // same one a desktop right-click fires. Mobile has its own tap-to-open
    // action menu (the ellipsis button in the reader) and swipe actions, so
    // don't let a long-press double as a row context menu here. Nor on a
    // tablet, where the rows are swiped too; a mouse still gets the menu.
    if (isMobileViewport()) return;
    if (isTouchPrimary() && (event as PointerEvent).pointerType !== 'mouse') return;
    const isConversation = Array.isArray(item?.messages);
    const msg = isConversation ? item?.messages?.slice?.(-1)?.[0] : item;
    if (!msg) return;
    contextMenuConversation = isConversation ? item : null;
    contextMenuMessage = { ...msg };

    // On Tauri desktop, show a native OS context menu
    if (isTauriDesktop) {
      const { showNativeContextMenu } = await import('../utils/native-context-menu');
      const shown = await showNativeContextMenu({
        message: msg,
        actions: {
          onOpenInNewTab: isDraftMessage(msg) ? undefined : contextOpenInNewTab,
          onToggleRead: contextToggleRead,
          onReply: contextReply,
          onForward: contextForward,
          onDraftForReview: canDraftForReview(reviewTarget(item))
            ? contextDraftForReview
            : undefined,
          onArchive: contextArchive,
          onDelete: contextDelete,
          onReportSpam:
            !isSpamFolder(rowFolder(msg)) && !isSentFolder(rowFolder(msg)) && !isDraftMessage(msg)
              ? contextReportSpam
              : undefined,
          onMoveTo: contextMoveTo,
          onToggleStar: contextToggleStar,
          onToggleLabel: (id) => contextLabel(id),
          onNewLabel: () => {
            closeContextMenu();
            openLabelModal();
          },
        },
        folders: ($unifiedOpen
          ? moveFoldersIn([msg])
          : availableMoveTargetsFromStore.length
            ? availableMoveTargetsFromStore
            : get(availableMoveTargets)) as { path: string; name?: string }[],
        labels: availableLabelsFromStore as {
          id?: string;
          keyword?: string;
          value?: string;
          name?: string;
          label?: string;
        }[],
        isArchiveFolder: matchesFolderKey(rowFolder(msg), ['ARCHIVE']),
        isDraftFolder: isDraftFolder(rowFolder(msg)),
        isTrashFolder: isTrashFolder(rowFolder(msg)),
        isSpamFolder: isSpamFolder(rowFolder(msg)),
      });
      if (shown) return; // Native menu handled it
    }

    // Fallback: HTML context menu (web / mobile / native menu failed)
    const padding = 8;
    const menuW = 240;
    const menuH = 300;
    const submenuW = 220;
    const { clientX = 0, clientY = 0 } = event || {};
    const vw = typeof window !== 'undefined' ? window.innerWidth : 0;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 0;
    // Placed from an estimated size first, then from the real one below.
    const placeContextMenu = (width: number, height: number) => {
      contextMenuFlipX = clientX + width > vw - padding;
      contextMenuFlipY = clientY + height > vh - padding;
      contextMenuX = contextMenuFlipX ? Math.max(padding, clientX - width) : clientX;
      // Opens upward from the pointer when there is no room below it, and is
      // kept on screen when there is no room above either.
      contextMenuY = contextMenuFlipY
        ? Math.max(padding, Math.min(clientY - height, vh - padding - height))
        : clientY;
    };
    placeContextMenu(menuW, menuH);
    contextMenuVisible = true;
    contextMoveOpen = false;
    contextLabelOpen = false;
    contextMenuIsMobile = isMobileViewport();
    contextSubmenusEnabled = true;
    contextSubmenuMaxHeight = Math.max(160, vh - padding * 2);
    contextSubmenuShiftY = 0;
    // The menu's height depends on the folder and the message (Archive,
    // Report spam and others come and go), so measure it once it is in the
    // page. This runs before the next paint, so the menu does not jump.
    await tick();
    const rect = contextMenuEl?.getBoundingClientRect();
    if (rect?.height) placeContextMenu(rect.width, rect.height);
    contextSubmenuFlipX = contextMenuX + (rect?.width || menuW) + submenuW > vw;
  };

  const closeContextMenu = () => {
    contextMenuVisible = false;
    contextMoveOpen = false;
    contextLabelOpen = false;
    contextMenuConversation = null;
    contextSubmenuShiftY = 0;
  };

  const updateContextSubmenuPosition = async (getSubmenuEl: () => HTMLElement | null) => {
    if (typeof window === 'undefined') return;
    await tick();
    const submenuEl = typeof getSubmenuEl === 'function' ? getSubmenuEl() : getSubmenuEl;
    if (!submenuEl) return;
    const padding = 8;
    const vh = window.innerHeight || 0;
    const rect = submenuEl.getBoundingClientRect();

    // Calculate available space below and above the submenu's starting position
    const spaceBelow = vh - padding - rect.top;
    const spaceAbove = rect.top - padding;

    // If more space above, flip the submenu to extend upward
    contextSubmenuFlipY = spaceAbove > spaceBelow && spaceBelow < 300;

    // Use the larger of the two spaces, with a minimum of 160px
    const availableSpace = Math.max(160, contextSubmenuFlipY ? spaceAbove : spaceBelow);
    contextSubmenuMaxHeight = availableSpace;

    // When flipped vertically, no shift needed as it extends upward
    // When not flipped, shift down if near top of viewport
    const contentHeight = Math.max(submenuEl.scrollHeight || 0, rect.height);
    const menuHeight = Math.min(contentHeight, availableSpace);
    let shift = 0;
    if (!contextSubmenuFlipY) {
      // Normal positioning (extends downward)
      const projectedBottom = rect.top + menuHeight;
      if (projectedBottom > vh - padding) {
        shift = vh - padding - projectedBottom;
      }
      if (rect.top + shift < padding) {
        shift = padding - rect.top;
      }
    }
    contextSubmenuShiftY = shift;
  };

  const toggleContextMoveMenu = () => {
    if (!contextSubmenusEnabled) return;
    contextMoveOpen = !contextMoveOpen;
    if (contextMoveOpen) {
      contextLabelOpen = false;
      if (!contextMenuIsMobile) updateContextSubmenuPosition(() => contextMoveSubmenuEl);
    }
  };

  const toggleContextLabelMenu = () => {
    if (!contextSubmenusEnabled) return;
    contextLabelOpen = !contextLabelOpen;
    if (contextLabelOpen) {
      contextMoveOpen = false;
      if (!contextMenuIsMobile) updateContextSubmenuPosition(() => contextLabelSubmenuEl);
    }
  };

  const contextToggleRead = () => {
    if (!contextMenuMessage) return;
    // If context menu is on a conversation and the message is unread, mark all messages as read
    if (contextMenuConversation && contextMenuMessage.is_unread) {
      markConversationRead(contextMenuConversation);
    } else {
      toggleReadMessage(contextMenuMessage);
    }
    closeContextMenu();
  };

  const contextToggleStar = () => {
    if (!contextMenuMessage) return;
    if (contextMenuConversation) {
      toggleStarConversation(contextMenuConversation);
    } else {
      toggleStarMessage(contextMenuMessage);
    }
    closeContextMenu();
  };

  // A message, a folder or an account in a tab of its own: a browser tab on
  // the web, and for a message in the desktop app one of its own tabs. Also
  // what a click with the middle button does.
  const canOpenTabs = !isTauri;
  const openRowInNewTab = (item: Row) => {
    const msg = Array.isArray(item?.messages) ? item.messages.slice(-1)[0] : item;
    // (a draft opens in the composer)
    if (!msg?.id || isDraftMessage(msg)) return;
    if (isTauriDesktop) openMessageTab(msg);
    else if (canOpenTabs)
      openTargetInNewTab({
        account: msg.account || $currentAccount || Local.get('email'),
        folder: rowFolder(msg),
        messageId: msg.id,
      });
  };
  const openFolderInNewTab = (folder: Row) =>
    openTargetInNewTab({ account: $currentAccount || Local.get('email'), folder: folder.path });
  // (the middle button otherwise starts scrolling the list by itself)
  const middleDown = (event: MouseEvent) => {
    if (event.button === 1 && (canOpenTabs || isTauriDesktop)) event.preventDefault();
  };
  const middleClick = (event: MouseEvent, open: () => void) => {
    if (event.button !== 1 || !(canOpenTabs || isTauriDesktop)) return;
    event.preventDefault();
    open();
  };

  const contextOpenInNewTab = () => {
    if (contextMenuMessage) openRowInNewTab(contextMenuMessage);
    closeContextMenu();
  };

  const contextReply = () => {
    if (!contextMenuMessage) return;
    if (isDefaultReplyAll()) {
      mailboxView?.replyAll?.(contextMenuMessage);
    } else {
      mailboxView?.replyTo?.(contextMenuMessage);
    }
    closeContextMenu();
  };

  const contextForward = () => {
    if (!contextMenuMessage) return;
    mailboxView?.forwardMessage?.(contextMenuMessage);
    closeContextMenu();
  };

  const contextArchive = async () => {
    if (!contextMenuMessage && !contextMenuConversation) return;
    const messageToArchive = contextMenuConversation?.messages?.length
      ? contextMenuConversation.messages
      : [contextMenuMessage];
    closeContextMenu();
    try {
      const archived = await archiveMessages(messageToArchive);
      if (!archived.success) return;
      showMoveToast(
        messageToArchive.length > 1
          ? i18n.t('ui.mail.mailbox.toasts.archivedMessages', { count: messageToArchive.length })
          : i18n.t('list.archived'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.mail.mailbox.toasts.archiveFailed'));
    }
  };

  // The context menu on a conversation acts on the whole conversation, as the
  // archive action already did. Delete, move and spam acted on its last
  // message only and left the rest of the thread in the list.
  const contextTargets = () =>
    contextMenuConversation?.messages?.length
      ? contextMenuConversation.messages
      : contextMenuMessage
        ? [contextMenuMessage]
        : [];

  // How many messages a move took out of the list. One the server did not get
  // is queued, and its row has gone too. None when the move was refused (a
  // demo, or mail in Sent, which the store says), so it is not confirmed.
  const movedCount = (result: Row) =>
    result?.blocked ? 0 : Number(result?.success || 0) + Number(result?.failed || 0);

  // Move a set of messages in one optimistic step, advancing the reader first
  const moveTargets = async (targets: Message[], target: MoveTarget) => {
    if (targets.length > 1 && mailboxStore?.actions?.bulkMoveMessages) {
      if (!isDemoMode()) advancePastRemoved(targets);
      return mailboxStore.actions.bulkMoveMessages(targets, target);
    }
    const path = folderFor(targets[0], target);
    if (mailboxStore?.actions?.moveMessage) {
      return mailboxStore.actions.moveMessage(targets[0], path, { stayInFolder: true });
    }
    return mailboxView?.moveMessage?.(targets[0], path, { stayInFolder: true });
  };

  const contextDelete = async () => {
    const targets = contextTargets();
    if (!targets.length) return;
    closeContextMenu();
    // deleteMessages removes the rows, advances the reader and reconciles
    // with the server in the background.
    const remove = async () => {
      const result = await deleteMessages(targets);
      if (result?.blocked) return;
      if (result) showMoveToast(i18n.t('list.deleted'), 'success');
    };
    if (anyInTrash(targets)) confirmDeleteFromTrash(targets, remove);
    else await remove();
  };

  // Reports each message, then moves them to Spam (or deletes them, as the
  // setting says). Only the right-clicked message of a conversation was
  // reported, and the rest were moved to Spam without a report. The user's
  // own replies in it are not reported; a message whose report could not be
  // made stays where it is.
  const reportSpamTargets = async (targets: Message[]) => {
    if (!targets.length) return;
    if (targets.length > 5)
      showToast(i18n.t('ui.mail.mailbox.spam.reporting', { count: targets.length }), 'info');
    const toMove: Message[] = [];
    let reported = 0;
    const addresses = new Set<string | null>();
    let error: unknown = null;
    for (const msg of targets) {
      const self = normalizeEmail(accountOfMessage(msg));
      if (self && normalizeEmail(msg.from || '') === self) {
        toMove.push(msg);
        continue;
      }
      try {
        const result = await reportSpamMessage(msg);
        if (!result) continue;
        addresses.add(result.address);
        reported++;
        toMove.push(msg);
      } catch (err) {
        error = err;
      }
    }
    if (!reported) {
      if (error) showMutationError(error, i18n.t('ui.mail.mailbox.toasts.reportSpamFailed'));
      else showToast(i18n.t('ui.mail.mailbox.spam.ownNotReported'), 'info');
      return;
    }
    const failed = targets.length - toMove.length;
    // With no report address (a custom mail server, unless one is set) the
    // messages are only moved or deleted, and the toast must not claim more.
    // Messages of several accounts can go to different addresses.
    const address = addresses.size === 1 ? [...addresses][0] : null;
    const done = (deleted: boolean) => {
      const key = `${address ? 'reported' : 'plain'}${reported === 1 ? 'One' : 'Many'}${deleted ? 'Deleted' : 'Moved'}`;
      const text = i18n.t(`ui.mail.mailbox.spam.${key}`, {
        count: reported,
        address,
        folder: spamFolderName,
      });
      return failed ? i18n.t('ui.mail.mailbox.spam.withUnreported', { text, count: failed }) : text;
    };
    // Moved or deleted as the account each message is in is set to
    const toJunk = toMove.filter(
      (m) => folderFor(m, SPAM) && !shouldDeleteReportedSpam(accountOfMessage(m)),
    );
    const toDelete = toMove.filter((m) => !toJunk.includes(m));
    if (toJunk.length) {
      const moved = await moveTargets(toJunk, SPAM);
      if (moved?.blocked) return;
      clearSelection();
      // (as bulkMoveTo does; one message's move reconciles with the server)
      if (toJunk.length > 1) void reloadMessages();
    }
    if (toDelete.length) {
      const deleted = await deleteMessages(toDelete);
      if (deleted?.blocked) return;
    }
    showMoveToast(done(!toJunk.length), failed ? 'warning' : 'success');
  };

  const contextReportSpam = async () => {
    const targets = contextTargets();
    closeContextMenu();
    await reportSpamTargets(targets);
  };

  const bulkReportSpam = () => reportSpamTargets(getSelectedMessagesFromConversations());

  const contextMoveTo = async (path: MoveTarget) => {
    const targets = contextTargets();
    if (!path || !targets.length) return;
    let count = targets.length;
    closeContextMenu();
    try {
      if (mailboxStore?.actions?.moveMessage || mailboxStore?.actions?.bulkMoveMessages) {
        count = movedCount(await moveTargets(targets, path));
        if (!count) return;
      } else if (mailboxView?.contextMoveTo) await mailboxView.contextMoveTo(path);
      else if (mailboxView?.bulkMoveTo) await mailboxView.bulkMoveTo(path);
      showMoveToast(
        count > 1
          ? i18n.t('ui.mail.mailbox.toasts.movedMessages', { count })
          : i18n.t('notifications.messageMoved'),
        'success',
      );
    } catch (err) {
      showMutationError(err, i18n.t('ui.mail.mailbox.toasts.moveFailed'));
    }
  };

  const contextLabel = async (id: string) => {
    if (!id || !mailboxView?.contextLabel) return;
    const messageToLabel = contextMenuMessage;
    closeContextMenu();
    await mailboxView.contextLabel(messageToLabel, id);
  };

  const normalizeFolderKey = (value: string | null | undefined) =>
    String(value || '')
      .trim()
      .toUpperCase();
  const matchesFolderKey = (value: string | null | undefined, candidates: string[] = []) => {
    const key = normalizeFolderKey(value);
    if (!key) return false;
    return (candidates || []).some((candidate) => {
      const match = normalizeFolderKey(candidate);
      if (!match) return false;
      return key === match || key.endsWith(`/${match}`) || key.endsWith(`.${match}`);
    });
  };
  const resolveFolderPath = (
    actionName: string | null,
    candidates: string[] = [],
    folderList: Folder[] = [],
  ) => {
    const action = actionName && mailboxStore?.actions?.[actionName];
    if (typeof action === 'function') {
      return action();
    }
    const match = (folderList || []).find((f) => matchesFolderKey(f?.path || f?.name, candidates));
    return match?.path || candidates[0] || '';
  };

  const resolveDraftsFolderPath = (account: string, folderList: Folder[] = []) => {
    const customFolder = getEffectiveSettingValue('drafts_folder', { account });
    if (customFolder) return customFolder as string;
    const match = (folderList || []).find((f) => {
      const pathKey = normalizeFolderKey(f?.path);
      const nameKey = normalizeFolderKey(f?.name);
      return (
        pathKey === 'DRAFTS' || nameKey === 'DRAFTS' || pathKey === 'DRAFT' || nameKey === 'DRAFT'
      );
    });
    return match?.path || 'Drafts';
  };

  const draftsFolderPath = $derived(
    resolveDraftsFolderPath($currentAccount || Local.get('email') || 'default', $folders),
  );
  const sentFolderPath = $derived(
    resolveFolderPath('getSentFolderPath', ['SENT', 'SENT MAIL', 'SENT ITEMS'], $folders),
  );
  const trashFolderPath = $derived(
    resolveFolderPath('getTrashFolderPath', ['TRASH', 'DELETED', 'DELETED ITEMS'], $folders),
  );
  const archiveFolderPath = $derived(
    resolveFolderPath('getArchiveFolderPath', ['ARCHIVE'], $folders),
  );
  const inboxFolderPath = $derived(resolveFolderPath(null, ['INBOX'], $folders));
  const spamFolderPath = $derived(
    resolveFolderPath('getSpamFolderPath', ['SPAM', 'JUNK'], $folders),
  );
  // Name of the configured junk folder as the folder list shows it, for toasts.
  const spamFolderName = $derived(
    ($folders || []).find((f) => f.path === spamFolderPath)?.name || spamFolderPath,
  );

  // ── Mobile tab bar state ──────────────────────────────────────────────────
  const inboxUnseenCount = $derived(($folders || []).find((f) => f.path === 'INBOX')?.count || 0);
  // FAB visibility: show on mobile when reader and sidebar are closed
  const showMobileFab = $derived(isMobile && !$mobileReader && !$sidebarOpen);

  // ── Mobile native chrome: bottom tab bar + full-screen search overlay ──────
  // The tab bar (Inbox / Search / Compose / Settings) is the primary mobile
  // navigation; the search overlay is a dedicated full-screen search SCREEN
  // (not a header input). Compose is owned by the tab bar, replacing the
  // former compose-only FAB.
  let mobileSearchOpen = $state(false);
  // Search tab is "active" while the overlay is open or a search is in effect.
  const mobileActiveTab = $derived.by(() => {
    if (mobileSearchOpen || $searchActiveStore) return 'search';
    return 'inbox';
  });
  const openMobileSearch = () => {
    mobileSearchOpen = true;
  };
  // The search in effect, as typed. On a phone the list shows it in a bar of
  // its own (the search field is a separate screen there), and every list
  // marks its words in the rows.
  const activeSearchQuery = $derived(String($query || '').trim());
  const searchMarks = $derived(highlightTerms(activeSearchQuery));
  const clearSearch = () => onSearch('');
  const closeMobileSearch = () => {
    mobileSearchOpen = false;
  };
  // What the search screen lists: the rows the list behind it shows for the
  // search (same threading and filters), put into words. null until a search
  // for the typed text has run, so the screen does not say "no results" for
  // text it has not looked up yet.
  const mobileSearchResults = $derived.by(() => {
    if (!mobileSearchOpen || !$searchActiveStore || !String($query || '').trim()) return null;
    const isConv = Boolean($threadingEnabled);
    const items: Array<Record<string, any>> =
      (isConv ? $filteredConversations : $filteredMessages) || [];
    return items
      .filter((item) => item?.id !== undefined && item?.id !== null)
      .map((item) => {
        const fromName = isConv ? getConversationFromName(item) : getMessageFromName(item);
        const toName = isConv ? getConversationToName(item) : getMessageToName(item);
        return {
          id: String(selectionIdOf(item)),
          account: ($unifiedOpen && item.account) || '',
          from: listIsSentFolder
            ? $t('ui.mail.mailbox.toName', { name: toName || fromName })
            : fromName,
          subject: (isConv ? item.displaySubject || item.subject : item.subject) || '',
          snippet: truncatePreview(
            (isConv ? mailboxView?.getConversationPreview?.(item) : '') || item.snippet || '',
            90,
          ),
          date: formatCompactDate(isConv ? item.latestDate || item.date : item.date),
          unread: Boolean(isConv ? item.hasUnread || item.is_unread : item.is_unread),
        };
      });
  });
  // A result tapped on the search screen opens as the same row in the list
  // would, and the search stays in effect behind the reader.
  const openMobileSearchResult = (result: { id: string }) => {
    const isConv = Boolean($threadingEnabled);
    const items: Array<Record<string, any>> =
      (isConv ? $filteredConversations : $filteredMessages) || [];
    const item = items.find((it) => String(selectionIdOf(it)) === result?.id);
    mobileSearchOpen = false;
    if (!item) return;
    const message = isConv ? item?.messages?.[item.messages.length - 1] || item : item;
    if (isDraftMessage(message || item)) {
      openDraftFromMessage(message || item);
      return;
    }
    if (isConv) selectConversation(item);
    else selectMessage(item);
  };
  const handleMobileInbox = () => {
    mobileSearchOpen = false;
    closeReaderFullscreen({ updateUrl: true });
    handleSelectFolder('INBOX');
  };
  const handleMobileCompose = () => {
    mailboxView?.composeModal?.open?.();
  };
  const handleMobileSettings = () => {
    mobileSearchOpen = false;
    navigate('/mailbox/settings');
  };

  let selectedFolderTotalCount = $state<number | null>(null);
  $effect(() => {
    const foldersVal = $folders;
    const selected = $selectedFolder;
    if (!foldersVal || !selected) {
      selectedFolderTotalCount = null;
      return;
    }
    const folder = foldersVal.find((f) => f.path === selected);
    if (folder?.totalCount != null) {
      selectedFolderTotalCount = folder.totalCount;
    } else {
      // Fallback: count cached messages in IndexedDB
      const account = $currentAccount || 'default';
      db.messages
        .where('[account+folder]')
        .equals([account, selected])
        .count()
        .then((count) => {
          if ($selectedFolder === selected) {
            selectedFolderTotalCount = count || null;
          }
        })
        .catch(() => {
          selectedFolderTotalCount = null;
        });
    }
  });

  // Number of underlying messages the current selection covers. With threading
  // on, a selected id is a conversation that can hold several messages, so the
  // raw id count reads low against the folder's message total (e.g. 25 vs 26).
  // Sum the messages per selected conversation so the badge matches what the
  // user sees. Without threading each id is one message.
  const selectedMessageCount = $derived.by(() => {
    const ids = ($selectedConversationIds || []) as string[];
    if (!$threadingEnabled) return ids.length;
    const convs = ($filteredConversations || []) as Array<{ id: string; messages?: unknown[] }>;
    const convById = new Map(convs.map((c) => [c.id, c]));
    return ids.reduce(
      (sum: number, id: string) => sum + (convById.get(id)?.messages?.length || 1),
      0,
    );
  });

  const isDraftFolder = (folder: string) => {
    const folderKey = normalizeFolderKey(folder);
    const draftsKey = normalizeFolderKey(draftsFolderPath);
    if (!folderKey) return false;
    if (draftsKey && folderKey === draftsKey) return true;
    return folderKey === 'DRAFTS' || folderKey === 'DRAFT';
  };

  // By the message's own folder: a search lists mail of every folder whichever
  // one is open, and received mail must never open as a draft.
  const isDraftMessage = (msg: Row) =>
    msg && isDraftFolder(msg.folder || msg.folder_path || $listFolder);

  const readerFolderPath = $derived(
    $selectedMessage?.folder || $selectedMessage?.folder_path || $selectedFolder || '',
  );
  // Archive, Report spam and Not spam act on the message received, also when
  // the open one is the user's own later reply in Sent (getActiveMessage).
  const actionFolderPath = $derived.by(() => {
    const target = getActiveMessage();
    return target?.folder || target?.folder_path || $selectedFolder || '';
  });
  const sentFolderKey = $derived(normalizeFolderKey(sentFolderPath));
  const trashFolderKey = $derived(normalizeFolderKey(trashFolderPath));
  const archiveFolderKey = $derived(normalizeFolderKey(archiveFolderPath));
  const isSentFolder = (folder: string) =>
    sentFolderKey
      ? normalizeFolderKey(folder) === sentFolderKey
      : matchesFolderKey(folder, ['SENT', 'SENT MAIL', 'SENT ITEMS']);
  const isTrashFolder = (folder: string) =>
    matchesFolderKey(folder, ['TRASH', 'DELETED', 'DELETED ITEMS']);
  const isAccountTrash = (folder: string) =>
    trashFolderKey ? normalizeFolderKey(folder) === trashFolderKey : isTrashFolder(folder);
  const isSpamFolder = (folder: string) => matchesFolderKey(folder, ['SPAM', 'JUNK']);
  // The folder a row of the list is in, for its menu.
  const rowFolder = (msg: Row) => $listFolder || msg?.folder || '';
  const listIsSentFolder = $derived(isSentFolder($listFolder));
  const readerIsSentFolder = $derived(isSentFolder(readerFolderPath));
  const readerIsTrashFolder = $derived(isAccountTrash(readerFolderPath));
  const readerIsArchiveFolder = $derived(
    archiveFolderKey
      ? normalizeFolderKey(actionFolderPath) === archiveFolderKey
      : matchesFolderKey(actionFolderPath, ['ARCHIVE']),
  );
  const readerIsDraftFolder = $derived(isDraftFolder(readerFolderPath));
  const readerIsSpamFolder = $derived(matchesFolderKey(actionFolderPath, ['SPAM']));
  const readerIsJunkFolder = $derived(matchesFolderKey(actionFolderPath, ['JUNK']));
  const readerIsSpamOrJunk = $derived(readerIsSpamFolder || readerIsJunkFolder);
  const canReportSpam = $derived(
    !readerIsSpamOrJunk && !isDraftFolder(actionFolderPath) && !isSentFolder(actionFolderPath),
  );
  const canArchive = $derived(
    canReportSpam && !readerIsArchiveFolder && !isAccountTrash(actionFolderPath),
  );
  const canToggleRead = $derived(
    !readerIsSentFolder && !readerIsDraftFolder && !readerIsTrashFolder && !readerIsSpamOrJunk,
  );
  const canReply = $derived(!readerIsDraftFolder);
  const canForward = $derived(!readerIsDraftFolder);
  const canDownloadOriginal = $derived(!readerIsDraftFolder);
  const canViewOriginal = $derived(!readerIsDraftFolder);
  const canEditDraft = $derived($selectedMessage && isDraftMessage($selectedMessage));
  const canNotSpam = $derived(readerIsSpamOrJunk);
  const showReaderMenuDivider = $derived(canReply || canForward || canEditDraft || canToggleRead);
  // Settings > Appearance > Layout > Customize message view. Re-read when a local
  // setting changes; the folder decides which of the chosen ones apply.
  // Full Screen (and phones) draw a bar above the message; the quick actions
  // go there, and the header row keeps the folder badge and the ⋯ menu.
  const readerTopBar = $derived(Boolean(isProductivityLayout || $mobileReader));
  const chosenReaderHeaderActions = $derived.by(() => {
    void $localSettingsVersion;
    return visibleReaderHeaderActions(
      getEffectiveSettingValue('reader_header_actions') as ReaderHeaderAction[],
      {
        canReply,
        canForward,
        canArchive,
        canReportSpam,
        canToggleRead,
      },
    );
  });
  // The reader's row of actions holds as many as fit on one line, in every
  // layout and at every width: the chosen ones first, then, while the choice
  // is the default, the others the folder allows (Reply all, Forward), then
  // what is otherwise only in the "…" menu (Label, Print, Block sender...).
  // The "…" menu always lists every action. The widths are the row's own
  // (layout-preview.css): the folder badge is measured, as its name varies.
  let readerHeadWidth = $state(0);
  let readerFolderWidth = $state(0);
  let readerToolbarWidth = $state(0);
  // They are taken in the frame after the one that changed them. Set from
  // inside the observer's own callback (as bind:clientWidth does), a width
  // changes the row while its size is still being reported, and the browser
  // raises "ResizeObserver loop completed with undelivered notifications" as
  // an error on the window, once for every step of a window being resized.
  const measured = (node: HTMLElement, take: (node: HTMLElement) => void) => {
    take(node);
    if (typeof ResizeObserver === 'undefined') return {};
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => take(node));
    });
    observer.observe(node);
    return {
      destroy() {
        observer.disconnect();
        cancelAnimationFrame(frame);
      },
    };
  };
  // Only while the choice is the default one: a list the user picked in
  // Settings is shown as picked, an action left out stays out.
  const readerHeaderActionsAreDefault = $derived.by(() => {
    void $localSettingsVersion;
    const chosen = normalizeReaderHeaderActions(getEffectiveSettingValue('reader_header_actions'));
    return (
      chosen.length === DEFAULT_READER_HEADER_ACTIONS.length &&
      DEFAULT_READER_HEADER_ACTIONS.every((id) => chosen.includes(id))
    );
  });
  const readerBandCandidates = $derived.by(() => {
    if (!readerHeaderActionsAreDefault) return chosenReaderHeaderActions;
    const extras = visibleReaderHeaderActions(
      READER_HEADER_ACTIONS.map((a) => a.id).filter(
        (id) =>
          id !== 'reportSpam' &&
          !chosenReaderHeaderActions.includes(id) &&
          // (Reply already replies to all when that is the default)
          !(
            id === 'replyAll' &&
            chosenReaderHeaderActions.includes('reply') &&
            isDefaultReplyAll()
          ),
      ),
      { canReply, canForward, canArchive, canReportSpam, canToggleRead },
    );
    return [...chosenReaderHeaderActions, ...extras];
  });
  // What the menu has beside those, in the order the row takes them up. Each
  // is named by its word in the menu.
  const readerExtraActions = $derived.by(() => {
    if (!readerHeaderActionsAreDefault || !$selectedMessage) return [];
    const list: {
      id: string;
      label: string;
      icon: typeof Tag;
      run?: (event: MouseEvent) => void;
    }[] = [];
    const add = (
      when: unknown,
      id: string,
      label: string,
      icon: typeof Tag,
      run?: (event: MouseEvent) => void,
    ) => {
      if (when) list.push({ id, label, icon, run });
    };
    const message = $selectedMessage;
    add(canEditDraft, 'editDraft', $t('reader.editDraft'), FileEdit, () =>
      openDraftFromMessage(message),
    );
    // (the bar above the message has a button of its own for it)
    add(canNotSpam && !readerTopBar, 'notSpam', $t('list.notSpam'), Inbox, () => markNotSpam());
    add(true, 'label', $t('actions.labelAs'), Tag);
    add(canReportSpam, 'reportSpam', $t('list.reportSpam'), ShieldAlert, reportSpamFromReader);
    add(true, 'print', $t('common.print'), Printer, () => void printOpenMessage());
    add(tasksInReader, 'addTask', $t('ui.mail.tasks.add'), ListTodo, () => {
      addTaskText = '';
      addTaskOpen = true;
    });
    add(
      canReply && aiAutoDraftOn,
      'aiReply',
      $t('ui.mail.mailbox.ai.draftReply'),
      MessageSquareReply,
      () => aiDraftReply(message),
    );
    add(
      canReply && aiAutoDraftOn,
      'aiReview',
      $t('ui.mail.mailbox.ai.review.action'),
      FileEdit,
      () => aiDraftForReview([message]),
    );
    add(
      canReportSpam && normalizeEmail(getActiveMessage()?.from || ''),
      'blockSender',
      $t('reader.blockSender'),
      UserX,
      () => (blockSenderTarget = getActiveMessage()),
    );
    add(canViewOriginal, 'viewOriginal', $t('reader.viewOriginal'), MailSearch, () =>
      mailboxView?.viewOriginal?.(message),
    );
    add(canDownloadOriginal, 'downloadOriginal', $t('reader.downloadOriginal'), Download, () =>
      mailboxView?.downloadOriginal?.(message),
    );
    return list;
  });
  const readerFit = $derived.by(() => {
    const band = layoutPreview && !readerTopBar;
    // One button and the gap after it (Reply is drawn with its word in the band)
    const step = readerTopBar ? (isMobile ? 43 : 48) : band ? 38 : 44;
    let room: number;
    if (readerTopBar) {
      // The bar, less its padding, Back and, in Spam, Not spam.
      room = readerToolbarWidth - 16 - 52 - (canNotSpam ? step : 0);
    } else {
      // The folder badge, the "…" button and, with the assistant on, Summarize
      const beside = (readerFolderWidth || 60) + step + (readerSummaryOn ? step : 0);
      // The band is the header's width and its 20px margins, less its 16px
      // padding at each end, and a little room is kept between them.
      if (band) room = readerHeadWidth + 40 - beside - 8;
      // Classic: beside the subject, which keeps its room, or on a row of its own.
      else room = readerHeadWidth - beside - (readerHeadWidth > 768 ? 480 : 8);
    }
    let main = 0;
    for (const id of readerBandCandidates) {
      const width = band && id === 'reply' ? 90 : step;
      if (room < width) break;
      room -= width;
      main += 1;
    }
    // Outside the band the chosen ones all show, as they always did.
    main = Math.max(band ? 1 : chosenReaderHeaderActions.length, main);
    const extra = main < readerBandCandidates.length ? 0 : Math.max(0, Math.floor(room / step));
    return { main, extra };
  });
  // (shown in the usual order: Reply, Reply all, Forward, Archive...)
  const readerHeaderActions = $derived(
    READER_HEADER_ACTIONS.map((a) => a.id).filter((id) =>
      readerBandCandidates.slice(0, readerFit.main).includes(id),
    ),
  );
  const readerExtraShown = $derived(readerExtraActions.slice(0, readerFit.extra));
  let readerHeaderLabelOpen = $state(false);

  // ── Bulk-action bar folder awareness ─────────────────────────────────────
  const listIsSpamOrJunk = $derived(isSpamFolder($listFolder));
  const listIsTrashFolder = $derived(isTrashFolder($listFolder));
  const listIsDraftFolder = $derived(isDraftFolder($listFolder));

  // Retention notice for the folder in view. Only Trash and Junk carry a
  // window, so describeFolderRetention returns no days for everything else and
  // the banner stays hidden.
  const selectedFolderObject = $derived(
    ($folders || []).find((f) => f.path === $selectedFolder) || null,
  );
  const selectedFolderRetention = $derived(
    describeFolderRetention(selectedFolderObject as Row, {
      used: $storageUsed,
      total: $storageTotal,
    }),
  );

  // ── AI Assistant: "Draft reply with AI" for the open message ──
  // By the settings of the account the message is in, which in All inboxes
  // need not be the one on screen: its mail goes to no other account's provider.
  const readerAccount = $derived(
    String($selectedMessage?.account || $currentAccount || Local.get('email') || ''),
  );
  const aiAutoDraftOn = $derived.by(() => {
    void $aiConfigVersion;
    return aiFeatureOn(readerAccount, 'autoDraft');
  });
  // "Summarize" in the reader (components/AiSummaryCard.svelte).
  const readerSummaryOn = $derived.by(() => {
    void $aiConfigVersion;
    return aiFeatureOn(readerAccount, 'summary');
  });
  const aiSummaryOn = $derived.by(() => {
    void $aiConfigVersion;
    return aiFeatureOn($currentAccount || Local.get('email'), 'summary');
  });
  // Which message is open. The message itself is stored again when it is
  // marked read or its labels change; what belongs to the open message (the
  // summary, the Add to tasks form, the selected text) must outlast that.
  const openMessageId = $derived($selectedMessage?.id);
  let aiSummaryOpen = $state(false);
  // Each message starts without one; pressing Summarize asks for it.
  $effect(() => {
    void openMessageId;
    aiSummaryOpen = false;
  });

  // "Add to tasks" in the reader, and the tasks an email already has, for
  // any account with a calendar. On a phone the form is a sheet from the
  // bottom, and selected text gets no bubble (the system's own menu is there).
  // The tasks are those of the account on screen, so a message of another
  // account is not offered as one.
  const tasksOn = $derived(Boolean(accountCapabilities.calendar));
  const tasksOwn = (account: unknown) =>
    !account || sameAccount(account as string, $currentAccount || Local.get('email'));
  const tasksInReader = $derived(tasksOn && tasksOwn(readerAccount));
  const addTaskSheet = $derived(isTauriMobile || viewportWidth <= DRAWER_MAX_WIDTH);
  const selectionTasksOn = $derived(tasksInReader && !addTaskSheet && !touchPrimary);
  let addTaskOpen = $state(false);
  // A sheet is drawn over the whole app: it closes when the mailbox does.
  $effect(() => {
    if (!isActive) addTaskOpen = false;
  });
  $effect(() => {
    void openMessageId;
    addTaskOpen = false;
  });
  // The copy on this device only: opening the mailbox asks the server for nothing.
  $effect(() => {
    const account = $currentAccount;
    if (tasksOn && account) void hydrateTasks(account);
  });
  const readerTasks = $derived(
    tasksInReader && $selectedMessage
      ? tasksForMessage($tasksByEmail, {
          messageId: messageIdOf($selectedMessage),
          folder: $selectedMessage.folder || $selectedFolder,
          id: $selectedMessage.id,
        })
      : [],
  );
  const readerHasCalendar = $derived.by(() => {
    void $capabilitiesVersion;
    return capabilitiesFor(readerAccount).calendar;
  });
  // Text selected in the email: a bubble beside it offers to make it a task.
  let taskSelection = $state<{
    text: string;
    rect: { top: number; left: number; width: number; height: number };
  } | null>(null);
  let addTaskText = $state('');
  const onReaderSelection = (
    text: string,
    rect: { top: number; left: number; width: number; height: number } | null,
  ) => {
    taskSelection = selectionTasksOn && text && rect ? { text, rect } : null;
    // (the assistant can be asked about the selected text, as aiChatFocus)
    aiDock.state.selection.set(tasksOwn(readerAccount) ? text : '');
  };
  $effect(() => {
    void openMessageId;
    taskSelection = null;
    addTaskText = '';
    aiDock.state.selection.set('');
  });
  $effect(() => {
    if (!addTaskOpen) addTaskText = '';
  });
  // The bubble is placed for the page as it was: a scroll leaves it behind.
  $effect(() => {
    if (!taskSelection) return;
    const clear = () => (taskSelection = null);
    window.addEventListener('scroll', clear, true);
    window.addEventListener('resize', clear);
    return () => {
      window.removeEventListener('scroll', clear, true);
      window.removeEventListener('resize', clear);
    };
  });
  const addSelectionAsTask = () => {
    if (!taskSelection) return;
    addTaskText = taskSelection.text;
    taskSelection = null;
    addTaskOpen = true;
  };

  // The mark on a list row whose message, or one in its thread, has a task.
  const rowTaskState = (item: Record<string, any> | null): 'open' | 'done' | null => {
    if (!tasksOn || !$tasksByEmail.size || !item || !tasksOwn(item.account)) return null;
    const messages = item.messages?.length ? item.messages : [item];
    let state: 'open' | 'done' | null = null;
    for (const message of messages) {
      const found = tasksForMessage($tasksByEmail, {
        messageId: messageIdOf(message),
        folder: message.folder,
        id: message.id,
      });
      if (found.some((task) => !task.done)) return 'open';
      if (found.length) state = 'done';
    }
    return state;
  };
  const onTaskAdded = (task: TaskItem, { archive }: { archive: boolean }) => {
    const message = $selectedMessage;
    addTaskOpen = false;
    showToast(i18n.t('ui.late2.mailbox.addedToTasks', { title: task.title }), 'success', {
      duration: 5000,
      action: {
        label: i18n.t('ui.messages.notifications.view'),
        callback: () => navigate('/tasks'),
      },
    });
    if (archive && message) void archiveMessage(message);
  };

  // "Catch me up" over the inbox (components/AiCatchUp.svelte).
  let aiCatchUpOpen = $state(false);
  const aiCatchUpAvailable = $derived(
    aiSummaryOn && !outboxSelected && matchesFolderKey($selectedFolder, ['INBOX']),
  );
  $effect(() => {
    if (!aiCatchUpAvailable) aiCatchUpOpen = false;
  });
  const timeOf = (value: unknown) =>
    typeof value === 'number' ? value : Date.parse(String(value || '')) || 0;
  const loadCatchUpRows = async () => {
    const owner = $currentAccount || Local.get('email') || '';
    const folder = $selectedFolder || 'INBOX';
    const rows = (await db.messages
      .where('[account+folder+is_unread_index]')
      .equals([owner, folder, 1])
      .toArray()) as Array<Record<string, unknown>>;
    return rows
      .sort((a, b) => timeOf(b.date) - timeOf(a.date))
      .slice(0, 40)
      .map((row) => ({
        id: String(row.id),
        folder: String(row.folder || folder),
        from: row.from,
        subject: String(row.subject || ''),
        snippet: String(row.snippet || ''),
      }));
  };

  // The message on screen, which "this email" means to the chat. The chat is
  // the account on screen's, so another account's message is not given to it.
  const aiChatFocus = $derived.by(() => {
    const msg = $selectedMessageStore;
    if (!msg?.id || !tasksOwn(msg.account)) return null;
    const sender = msg.from as unknown;
    const from =
      typeof sender === 'string' ? sender : (sender as { text?: string } | null)?.text || '';
    return {
      id: String(msg.id),
      folder: String(msg.folder || ''),
      subject: String(msg.subject || ''),
      from: String(from || ''),
    };
  });

  // (the panel is mounted once for the whole app; away from the mailbox no
  // message is "this email")
  $effect(() => {
    aiDock.state.focus.set(isActive ? aiChatFocus : null);
  });

  let aiDraftRequest: AbortController | null = null;

  const aiDraftReply = async (msg: Row) => {
    if (!msg) return;
    aiDraftRequest?.abort();
    const request = new AbortController();
    aiDraftRequest = request;
    showToast(i18n.t('ui.mail.mailbox.ai.writing'), 'info', {
      duration: 0,
      action: { label: i18n.t('common.cancel'), callback: () => request.abort() },
    });
    try {
      const result = await draftReplyWithAssistant(msg, {
        locked: $pgpLocked,
        signal: request.signal,
      });
      if (aiDraftRequest !== request) return;
      if (!result) mailboxView?.toasts?.dismiss?.();
      else if (result.existing) showToast(i18n.t('ui.mail.mailbox.ai.existing'), 'info');
      else showToast(i18n.t('ui.mail.mailbox.ai.saved'), 'success');
    } catch (err) {
      if (aiDraftRequest !== request) return;
      if (isAiAbort(err)) mailboxView?.toasts?.dismiss?.();
      else
        showToast(
          err instanceof AiError ? err.message : i18n.t('ui.mail.mailbox.ai.failed'),
          'error',
        );
    } finally {
      if (aiDraftRequest === request) aiDraftRequest = null;
    }
  };

  // ── "Draft for review with AI": replies written in the background ──
  const messageAccount = (msg: Row) =>
    msg?.account || $currentAccount || Local.get('email') || 'default';
  // The message of a conversation that is answered: the latest one received.
  const reviewTarget = (item: Row) => {
    const list = Array.isArray(item?.messages) ? item.messages : [item];
    return [...list].reverse().find((msg) => {
      const key = normalizeFolderKey(msg?.folder || '');
      return (
        msg &&
        !isDraftFolder(msg.folder) &&
        key !== sentFolderKey &&
        !matchesFolderKey(msg.folder, ['SENT', 'SENT MAIL', 'SENT ITEMS'])
      );
    });
  };
  const canDraftForReview = (msg: Row) => {
    void $aiConfigVersion;
    return (
      Boolean(msg) &&
      !listIsSpamOrJunk &&
      !listIsDraftFolder &&
      !listIsSentFolder &&
      aiFeatureOn(messageAccount(msg), 'autoDraft')
    );
  };
  const selectedForReview = () => {
    const items = $threadingEnabled ? $filteredConversations : $filteredMessages;
    return (items || [])
      .filter((item) => selectedIdSet.has(selectionIdOf(item)))
      .map(reviewTarget)
      .filter(canDraftForReview);
  };

  // The rows are looked through only where drafting is on for some account:
  // there can be a hundred thousand of them.
  const canReviewSelected = $derived.by(() => {
    void $aiConfigVersion;
    if (!selectedIdSet.size) return false;
    const accounts = $unifiedOpen ? $unifiedAccounts : [$currentAccount];
    return (
      accounts.some((account) => aiFeatureOn(account, 'autoDraft')) &&
      selectedForReview().length > 0
    );
  });

  let aiReviewRequest: AbortController | null = null;

  const aiDraftForReview = async (targets: Row[]) => {
    if (!targets.length || aiReviewRequest) return;
    if (targets.length > REVIEW_LIMIT) {
      showToast(i18n.t('ui.mail.mailbox.ai.review.limit', { count: REVIEW_LIMIT }), 'info');
      return;
    }
    const request = new AbortController();
    aiReviewRequest = request;
    let progressToast: Row = null;
    try {
      const { drafted, existing, encrypted, failed, cancelled } = await draftForReview(targets, {
        lockedId: $pgpLocked ? $selectedMessage?.id : null,
        signal: request.signal,
        onProgress: (index, total) => {
          const text = i18n.t('ui.mail.mailbox.ai.review.progress', { index, total });
          // One message whose text changes. It comes back when another took its
          // place, since it holds the Cancel button.
          if (mailboxView?.toasts?.update?.(progressToast, text)) return;
          progressToast = showToast(text, 'info', {
            duration: 0,
            action: { label: i18n.t('common.cancel'), callback: () => request.abort() },
          });
        },
      });
      if (cancelled && !drafted) {
        if (progressToast != null) mailboxView?.toasts?.dismiss?.(progressToast);
        return;
      }
      if (existing && targets.length === 1) {
        showToast(i18n.t('ui.mail.mailbox.ai.review.waiting'), 'info', {
          duration: 15_000,
          action: {
            label: i18n.t('ui.mail.mailbox.ai.review.open'),
            callback: () => showReviewDraft(targets[0]),
          },
        });
        return;
      }
      const count = (key: string, value: number) =>
        value ? i18n.t(`ui.mail.mailbox.ai.review.${key}`, { count: value }) : '';
      const reason = failed[0]?.error;
      const parts = [
        count('drafted', drafted),
        count('existing', existing),
        count('encrypted', encrypted),
        count('failed', failed.length),
        reason instanceof AiError ? reason.message : '',
      ];
      // The Drafts folder on screen is the one of the current account.
      const here = targets.every((msg: Row) => messageAccount(msg) === $currentAccount);
      let action;
      if (failed.length) {
        action = {
          label: i18n.t('common.retry'),
          callback: () => aiDraftForReview(failed.map(({ message }) => message)),
        };
      } else if (here && (drafted || existing)) {
        action = {
          label: i18n.t('ui.mail.mailbox.ai.review.showDrafts'),
          callback: () => handleSelectFolder(draftsFolderPath),
        };
      }
      const type = failed.length ? 'error' : drafted ? 'success' : 'info';
      showToast(parts.filter(Boolean).join(' \u00b7 '), type, { duration: 15_000, action });
    } catch (err) {
      console.error('[Mailbox] Drafting for review failed', err);
      showToast(i18n.t('ui.mail.mailbox.ai.failed'), 'error');
    } finally {
      aiReviewRequest = null;
    }
  };

  const contextDraftForReview = () => {
    const target = reviewTarget(contextMenuConversation || contextMenuMessage);
    closeContextMenu();
    if (target) void aiDraftForReview([target]);
  };

  const bulkDraftForReview = () => {
    const targets = selectedForReview();
    if (targets.length <= REVIEW_LIMIT) clearSelection();
    void aiDraftForReview(targets);
  };

  const showReviewDraft = async (msg: Row) => {
    let found = false;
    try {
      found = await openReviewDraft(msg);
    } catch (err) {
      console.error('[Mailbox] Could not open the draft', err);
    }
    if (!found) showToast(i18n.t('ui.mail.mailbox.ai.review.notFound'), 'info');
  };

  const openDraftFromMessage = async (msg: Row) => {
    if (!msg || !mailboxView?.composeModal?.open) return;
    const account = accountOfMessage(msg);
    const candidates = [msg.id, msg.message_id, msg.header_message_id, msg.uid].filter(Boolean);
    let draft = null;
    try {
      const drafts = await db.drafts.where('account').equals(account).toArray();
      draft = drafts.find((d: Row) => candidates.includes(d.serverId) || candidates.includes(d.id));
    } catch {
      // ignore lookup errors
    }
    if (draft?.id) {
      // Local draft exists - open it with source message ID for deletion when discarded
      mailboxView.composeModal.open({ draftId: draft.id, sourceMessageId: msg.id, account });
      return;
    }
    // No local record: the draft was written by another client or through
    // the API. The store action fetches what the row lacks (body, files,
    // headers) and opens compose bound to the server message.
    await openServerDraft(msg);
  };

  const contextEditDraft = async () => {
    if (!contextMenuMessage) return;
    await openDraftFromMessage(contextMenuMessage);
    closeContextMenu();
  };
  // The sidebar's label rows open the same modal to rename, recolour or
  // delete. Empty means the modal is creating a label.
  let labelEditKeyword = $state('');
  let labelEditFilterId = '';
  const openEditLabelModal = (label: Row) => {
    const keyword = label?.keyword || getLabelId(label);
    if (!keyword) return;
    labelEditKeyword = keyword;
    labelEditFilterId = getLabelId(label);
    labelFormName = label?.name || keyword;
    labelFormColor = label?.color || '';
    labelModalError = '';
    labelModalVisible = true;
  };
  const deleteEditedLabel = () => {
    const keyword = labelEditKeyword;
    const filterId = labelEditFilterId;
    const name = labelFormName || keyword;
    closeLabelModal();
    showConfirmDialog(
      i18n.t('ui.mail.mailbox.labels.deleteTitle'),
      i18n.t('ui.mail.mailbox.labels.deleteMessage', { name }),
      async () => {
        const result = await mailboxView?.deleteLabel?.(keyword);
        // A filter on a label that no longer exists would leave an empty list
        // with nothing in the sidebar to switch it off.
        if (result?.success && ($filterByLabel || []).includes(filterId)) {
          toggleFilterByLabel(filterId);
        }
      },
      true,
    );
  };
  const openLabelModal = () => {
    labelEditKeyword = '';
    labelFormName = '';
    labelFormColor = pickLabelColor();
    labelModalError = '';
    labelModalVisible = true;
    labelMenuOpen = false;
    contextLabelOpen = false;
  };
  const closeLabelModal = () => {
    labelModalVisible = false;
    labelModalError = '';
  };
  const clearLabelModalError = () => {
    if (labelModalError) labelModalError = '';
  };
  const saveLabelModal = async () => {
    const validation = validateLabelName(labelFormName);
    if (!validation.ok) {
      labelModalError = validation.error!;
      return;
    }
    const name = validation.value;
    labelModalSaving = true;
    labelModalError = '';
    try {
      const color = (labelFormColor || '').trim();
      const result = labelEditKeyword
        ? await mailboxView?.updateLabel?.(labelEditKeyword, { name, color })
        : await mailboxView?.createLabel?.(name, color);
      if (!result?.success) {
        // A blocked save in demo mode has already explained itself.
        if (result?.blocked) closeLabelModal();
        else labelModalError = result?.error || i18n.t('ui.mail.mailbox.labels.saveFailed');
        return;
      }
      closeLabelModal();
    } catch (err) {
      labelModalError = (err as Error)?.message || i18n.t('ui.mail.mailbox.labels.createFailed');
    } finally {
      labelModalSaving = false;
    }
  };
  const promptCreateLabel = () => openLabelModal();

  const toggleReadMessage = async (msg: Row) => {
    if (!msg) return;
    // Marked by hand: a delayed read must not undo a Mark unread
    if (sameMessage(get(selectedMessageStore), msg)) cancelMarkRead();
    const account = accountOfMessage(msg);
    const list = rowsOnScreen();
    const current = list.find((m) => sameMessage(m, msg)) || msg;
    const newIsUnread = !current.is_unread;

    // When threading is enabled and marking as READ, mark all messages in the thread
    if (!newIsUnread && $threadingEnabled) {
      const conv =
        get(selectedConversation) ||
        get(filteredConversations).find((c) => c.messages?.some((m: Row) => m.id === msg.id));
      if (conv?.messages?.length > 1) {
        await markConversationRead(conv);
        actionMenuOpen = false;
        // Do NOT call refresh() here — the optimistic updates in markMessageRead
        // already set the correct is_unread in the messages store, and the LRU
        // cache is invalidated after each IDB write.
        return;
      }
    }

    const currentFlags = Array.isArray(current.flags) ? current.flags : [];
    const newFlags = new Set(currentFlags);
    if (newIsUnread) newFlags.delete('\\Seen');
    else newFlags.add('\\Seen');
    const updated = {
      ...current,
      is_unread: newIsUnread,
      is_unread_index: newIsUnread ? 1 : 0,
      flags: Array.from(newFlags),
    };
    if (source.state?.messages?.update) {
      mailboxStore.state.messages.update((items: typeof list) =>
        items.map((m) => (sameMessage(m, updated) ? updated : m)),
      );
    }
    mailboxStore?.actions?.addPendingFlagMutation?.(updated.id, {
      is_unread: newIsUnread,
      is_unread_index: newIsUnread ? 1 : 0,
      flags: updated.flags,
      account,
    });
    // As in markMessageRead: a message toggled from the context menu is not
    // necessarily the open one. Selecting it opened it in the reader, and
    // opening marks it read, which undid a Mark Unread straight away.
    if (sameMessage(get(selectedMessageStore), updated)) {
      source.state?.selectedMessage?.set?.(updated);
    }
    if (typeof mailboxView?.messages === 'function') {
      try {
        const existing = mailboxView.messages?.() || [];
        mailboxView.messages(existing.map((m: Row) => (sameMessage(m, updated) ? updated : m)));
      } catch {
        // ignore
      }
    }
    actionMenuOpen = false;
    // Do NOT call refresh() after this: the optimistic update above already
    // set the correct is_unread in the messages store. Calling refresh() would
    // read stale LRU cache data and could revert the unread dot.
    const { missingId } = await sendReadChange({
      previous: current,
      updated,
      account,
      label: 'toggleRead',
    });
    if (missingId) {
      showMissingMessageIdToast(i18n.t('ui.mail.mailbox.toasts.actionUpdateRead'));
      reloadMessages();
    }
  };

  // `schedule` lets a bulk caller apply every change on screen at once while
  // it limits how many requests go out together.
  const markMessageRead = async (
    msg: Row,
    { schedule = null }: { schedule?: Schedule | null } = {},
  ) => {
    if (!msg?.is_unread) return;
    const account = accountOfMessage(msg);
    const list = rowsOnScreen();
    const current = list.find((m) => sameMessage(m, msg)) || msg;
    if (!current.is_unread) return;
    const currentFlags = Array.isArray(current.flags) ? current.flags : [];
    const newFlags = new Set(currentFlags);
    newFlags.add('\\Seen');
    const updated = {
      ...current,
      is_unread: false,
      is_unread_index: 0,
      flags: Array.from(newFlags),
    };
    if (source.state?.messages?.update) {
      // update() builds on a removal still waiting for its frame; a set() of
      // the list read above would bring the removed row back.
      mailboxStore.state.messages.update((items: typeof list) =>
        items.map((m) => (sameMessage(m, updated) ? updated : m)),
      );
    }
    mailboxStore?.actions?.addPendingFlagMutation?.(updated.id, {
      is_unread: false,
      is_unread_index: 0,
      flags: updated.flags,
      account,
    });
    // Only refresh the reader when this is the message it shows. Opening a
    // thread marks every unread message in it, and setting the selection to
    // each one made the reader load them in turn and end on an older message.
    if (sameMessage(get(selectedMessageStore), updated)) {
      source.state?.selectedMessage?.set?.(updated);
    }
    if (typeof mailboxView?.messages === 'function') {
      try {
        const existing = mailboxView.messages?.() || [];
        mailboxView.messages(existing.map((m: Row) => (sameMessage(m, updated) ? updated : m)));
      } catch {
        // ignore
      }
    }
    const send = () =>
      sendReadChange({
        previous: current,
        updated,
        account,
        label: 'markMessageRead',
      });
    const { missingId } = (await (schedule ? schedule(send) : send())) as Awaited<
      ReturnType<typeof send>
    >;
    if (missingId) {
      showMissingMessageIdToast(i18n.t('ui.mail.mailbox.toasts.actionMarkRead'));
      reloadMessages();
    }
  };

  const markConversationRead = async (conv: Row) => {
    if (!conv) return;
    const msgs = Array.isArray(conv.messages) ? conv.messages : [];
    // Get the latest message list from the store for fresh is_unread state
    const currentList = rowsOnScreen();
    const targets = [];
    for (const message of msgs) {
      // Use the store's version of the message to get the latest is_unread state
      const target = currentList.find((m) => sameMessage(m, message)) || message;
      if (target.is_unread) targets.push(target);
    }
    // markMessageRead makes its optimistic change before its first await, so
    // starting them together flips every row at once instead of one per
    // network round trip.
    await Promise.all(targets.map((target) => markMessageRead(target)));
  };

  // Opening a message marks it read when the "Mark as read" setting says so:
  // at once (0), after it has stayed open for that many ms, or never (-1).
  // Only a message the reader shows counts as open. A search or a folder load
  // can select one behind a closed reader, and that must not read it.
  let markReadTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelMarkRead = () => {
    if (markReadTimer) clearTimeout(markReadTimer);
    markReadTimer = null;
  };
  const isOpenInReader = (id: unknown) =>
    get(selectedMessageStore)?.id === id &&
    (!(isProductivityLayout || isClassicMobileViewport()) || Boolean(get(mobileReader)));
  // `mark` defaults to the message itself; a thread passes one that reads
  // all of it. A newer call replaces a pending one.
  const markReadOnOpen = (
    msg: { id?: unknown } | null | undefined,
    mark: () => unknown = () => markMessageRead(msg),
  ) => {
    cancelMarkRead();
    if (!msg?.id || !isOpenInReader(msg.id)) return;
    const delay = Number(getEffectiveSettingValue('mark_read_delay')) || 0;
    if (delay < 0) return;
    if (delay === 0) {
      void mark();
      return;
    }
    markReadTimer = setTimeout(() => {
      markReadTimer = null;
      if (isOpenInReader(msg.id)) void mark();
    }, delay);
  };
  onDestroy(cancelMarkRead);

  const toggleStarMessage = (msg: Row) => toggleStar(msg);

  const toggleStarConversation = async (conv: Row) => {
    if (!conv?.messages?.length) return;
    const shouldStar = !conv.messages.some((m: Row) => isMessageStarred(m));
    for (const m of conv.messages) {
      if (isMessageStarred(m) !== shouldStar) await toggleStar(m);
    }
  };

  // Maximum time to wait for message loading before forcing reset (prevents frozen UI)
  const MESSAGE_LOAD_TIMEOUT = 60000; // 60 seconds

  const loadMessage = async (msg: Row) => {
    if (!msg) {
      return;
    }

    const messageKey = accountMessageKey(msg);
    if (messageLoadInProgress && activeMessageId === messageKey) {
      return;
    }

    const previousAbort = messageLoadAbort;
    const previousMessageId = activeMessageId;
    if (previousAbort && previousMessageId && previousMessageId !== messageKey) {
      previousAbort.abort();
    }

    // Reset loading state immediately when starting a new load.
    // This prevents the skeleton from showing briefly when switching from
    // an in-progress/aborted load to a cached message, since the aborted
    // load's onLoading(false) callback is ignored (due to isActiveLoad() check).
    source.state?.messageLoading?.set?.(false);

    stashLeavingThreadBody(msg);

    // Clear previous message state immediately when switching messages.
    // This prevents showing stale content from the previous message.
    source.state?.messageBody?.set?.('');
    source.state?.attachments?.set?.([]);
    pgpLocked.set(false);
    // The blocked-images banner is not reset here: it stays in place, hidden
    // while the body is empty, and is set again when the next body lands.
    // Resetting it collapsed the banner and pushed the body up, then pushed it
    // back down a moment later, on every switch between two such emails.

    // Track the active load so stale completions don't clobber UI
    messageLoadInProgress = true;
    activeMessageId = messageKey;
    const loadId = ++messageLoadSequence;
    activeMessageLoad = loadId;
    const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    messageLoadAbort = abortController;

    // Safety timeout to prevent indefinite loading state
    let safetyTimeoutId = null;
    let loadCompleted = false;
    const isActiveLoad = () => activeMessageLoad === loadId;

    const resetLoadingState = () => {
      if (!isActiveLoad()) return;
      if (!loadCompleted) {
        loadCompleted = true;
        messageLoadInProgress = false;
        activeMessageLoad = 0;
        source.state?.messageLoading?.set?.(false);
      }
    };

    // Start safety timeout - will force reset loading state if loadMessageDetail hangs
    safetyTimeoutId = setTimeout(() => {
      if (!loadCompleted && isActiveLoad()) {
        console.warn('[Mailbox] Message load timed out after', MESSAGE_LOAD_TIMEOUT, 'ms');
        if (abortController && messageLoadAbort === abortController) {
          abortController.abort();
        }
        resetLoadingState();
        mailboxView?.toasts?.show?.(i18n.t('ui.mail.mailbox.toasts.loadTimeout'), 'error');
      }
    }, MESSAGE_LOAD_TIMEOUT);

    try {
      const tracer = createPerfTracer('message.select', {
        id: msg.id,
        folder: msg.folder,
        source: 'click',
        threading: $threadingEnabled,
      });
      tracer.stage('select_start');
      source.state?.selectedMessage?.set?.(msg);
      markReadOnOpen(msg);
      tracer.stage('load_detail_start');
      await mailService.loadMessageDetail(msg, {
        onLoading: (val) => {
          // Only set loading state if we haven't timed out
          if (!loadCompleted && isActiveLoad()) {
            source.state?.messageLoading?.set?.(val);
            // On cache miss (loading=true), clear old body before showing skeleton.
            // For cache hits, body is never cleared - old content stays visible until new arrives.
            if (val) {
              source.state?.messageBody?.set?.('');
              source.state?.attachments?.set?.([]);
            }
          }
        },
        onBody: (body, extras) => {
          const isActive = isActiveLoad();
          if (!isActive) {
            return;
          }
          // Extra safety: verify the message is still the selected one
          const currentSelected = source.state?.selectedMessage ? get(selectedMessage) : null;
          if (!sameMessage(currentSelected, msg)) {
            return;
          }
          // Process quoted content for collapsible display
          const processedBody = processQuotedContent(body, { collapseByDefault: true });
          // Image status belongs to this body. Cleared here, in the same tick
          // as the body, and set again by onImageStatus right after it for
          // bodies that have blocked images, so the banner only moves when it
          // actually changes.
          hasBlockedImages.set(false);
          trackingPixelCount.set(0);
          blockedImageCount.set(0);
          messageTextPart = { id: String(msg.id), text: extras?.textPart || '' };
          source.state?.messageBody?.set?.(processedBody);
          // Quote toggles are now handled inside EmailIframe via postMessage
        },
        onTextPart:
          messageFormat === 'html'
            ? undefined
            : (textPart) => {
                if (
                  !isActiveLoad() ||
                  (get(selectedMessage) as { id?: unknown } | null)?.id !== msg.id
                )
                  return;
                messageTextPart = { id: String(msg.id), text: textPart };
              },
        onImageStatus: (status) => {
          if (!isActiveLoad()) return;
          hasBlockedImages.set(status.hasBlockedImages || false);
          trackingPixelCount.set(status.trackingPixelCount || 0);
          blockedImageCount.set(status.blockedRemoteImageCount || 0);
        },
        onAttachments: (atts) => {
          if (!isActiveLoad()) return;
          source.state?.attachments?.set?.(atts);
        },
        onPgpStatus: (status) => {
          if (!isActiveLoad()) return;
          pgpLocked.set(status.locked || false);
          pgpHasKeys.set(status.hasKeys || false);
          // Protected headers: the real subject is inside the encrypted part,
          // and the outer one is a placeholder such as "...". The list row got
          // the real subject from the decrypt; the reader header kept the
          // placeholder until the next list reload.
          const subject = typeof status.subject === 'string' ? status.subject.trim() : '';
          const shown = get(selectedMessage) as Message | null;
          if (shown && shown.id === msg.id) {
            const changes: Partial<Message> = {};
            if (subject && shown.subject !== subject) changes.subject = subject;
            // The reader shows what decrypting found: encrypted, and whether
            // the signature checked out
            if (status.encrypted && !shown.pgpEncrypted) changes.pgpEncrypted = true;
            if (status.signed !== undefined && status.signed !== shown.pgpSigned) {
              changes.pgpSigned = status.signed;
            }
            if (
              status.signature !== undefined &&
              JSON.stringify(status.signature) !== JSON.stringify(shown.pgpSignature ?? null)
            ) {
              changes.pgpSignature = status.signature;
            }
            if (Object.keys(changes).length) {
              source.state?.selectedMessage?.set?.({ ...shown, ...changes });
            }
          }
        },
        onMeta: (meta: Row) => {
          if (!isActiveLoad()) return;
          if (!meta) return;
          const nodemailerHeaders = meta.nodemailer?.headers || {};
          const pickValueArray = (field: string) =>
            meta.nodemailer?.[field]?.value ||
            nodemailerHeaders?.[field]?.value ||
            meta[field]?.value ||
            nodemailerHeaders?.[field]?.value ||
            null;
          const headerLines =
            meta.headerLines ||
            meta.HeaderLines ||
            meta.nodemailer?.headerLines ||
            nodemailerHeaders?.headerLines ||
            null;
          const headersText =
            meta.headers ||
            meta.Headers ||
            meta.rawHeaders ||
            meta.RawHeaders ||
            meta.nodemailer?.headers ||
            null;
          const rawHeaderPayload =
            meta.raw ||
            meta.Raw ||
            meta.rawBody ||
            meta.rawEml ||
            meta.eml ||
            meta.original ||
            meta.originalMessage ||
            meta.rawMessage ||
            null;
          const replyToHeaderList = extractAddressList(
            {
              headers: headersText,
              headerLines,
              raw: rawHeaderPayload,
              nodemailer: meta.nodemailer,
            },
            'replyTo',
          );
          const fromList = extractAddressList(meta, 'from');
          const fromDisplay = displayAddresses(fromList).join(', ');
          const fallbackFrom =
            meta.from?.text ||
            meta.From?.text ||
            meta.from ||
            meta.From ||
            nodemailerHeaders?.from ||
            nodemailerHeaders?.From ||
            '';
          const resolvedFrom =
            fromDisplay || (typeof fallbackFrom === 'string' ? fallbackFrom : '') || msg.from || '';
          // Preserve current is_unread/flags from the store — markMessageRead may
          // have already flipped them before onMeta fires.
          const currentSel = (
            source.state?.selectedMessage ? get(source.state.selectedMessage) : null
          ) as (Message & Record<string, unknown>) | null;
          // What decrypting found (onPgpStatus runs before this): the real
          // subject and the badge flags. `msg` is the list row from before
          // the decrypt, and building on it alone put the placeholder back.
          const decrypted =
            currentSel && currentSel.id === msg.id && currentSel.pgpEncrypted
              ? {
                  subject: currentSel.subject,
                  pgpEncrypted: true,
                  pgpSigned: currentSel.pgpSigned,
                  pgpSignature: currentSel.pgpSignature,
                }
              : {};
          const enriched = {
            ...msg,
            ...decrypted,
            // Keep the authoritative read-state from the store/optimistic update
            is_unread:
              currentSel && currentSel.id === msg.id ? currentSel.is_unread : msg.is_unread,
            is_unread_index:
              currentSel && currentSel.id === msg.id
                ? currentSel.is_unread_index
                : msg.is_unread_index,
            flags: currentSel && currentSel.id === msg.id ? currentSel.flags : msg.flags,
            // Bytes of the whole message as the server stores it, for the
            // details under the header. List rows do not carry it.
            size: Number(meta.size) || Number(msg.size) || undefined,
            nodemailer: meta.nodemailer || meta.nodemailer === false ? meta.nodemailer : meta,
            to: pickValueArray('to') || meta.to?.text || msg.to,
            cc: pickValueArray('cc') || meta.cc?.text || msg.cc,
            replyTo: replyToHeaderList.length
              ? replyToHeaderList
              : pickValueArray('replyTo') ||
                pickValueArray('reply_to') ||
                meta.replyTo?.text ||
                meta.reply_to?.text ||
                msg.replyTo ||
                msg.reply_to,
            from: resolvedFrom,
          };
          // Only when something the reader shows changed. A new object with
          // the same addresses re-rendered the header, and everything that
          // tracks the selection, for nothing.
          const sameText = (a: unknown, b: unknown) =>
            JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
          const changed =
            !currentSel ||
            currentSel.id !== msg.id ||
            currentSel.subject !== enriched.subject ||
            currentSel.size !== enriched.size ||
            !currentSel.nodemailer ||
            !sameText(currentSel.from, enriched.from) ||
            !sameText(currentSel.to, enriched.to) ||
            !sameText(currentSel.cc, enriched.cc) ||
            !sameText(currentSel.replyTo, enriched.replyTo);
          if (changed) source.state?.selectedMessage?.set?.(enriched);
          // A signed-only PGP message: check its signature (one extra request,
          // for these messages only)
          if (
            !msg.pgpEncrypted &&
            isPgpSignedNodemailer((meta as { nodemailer?: unknown }).nodemailer)
          ) {
            void checkOpenSignature(msg);
          }
          if (resolvedFrom && resolvedFrom !== msg.from) {
            if (source.state?.messages?.update) {
              mailboxStore.state.messages.update((items: Message[]) =>
                items.map((item) =>
                  sameMessage(item, msg) ? { ...item, from: resolvedFrom } : item,
                ),
              );
            }
            const account = accountOfMessage(msg);
            db.messages
              .where('[account+id]')
              .equals([account, msg.id])
              .modify({ from: resolvedFrom, updatedAt: Date.now() })
              .catch(() => {
                // ignore db update errors
              });
          }
        },
        onError: (err) => {
          if (!isActiveLoad()) return;
          // Suppress toast for 404 / "not found" errors — common in Trash where
          // messages are permanently deleted server-side but still cached locally.
          // Silently prune the stale entry from the message list instead.
          const status = (err as { status?: number })?.status;
          const msg404 = status === 404 || /not (found|exist)/i.test(err?.message || '');
          if (msg404) {
            pruneMessages([msg.id], accountOfMessage(msg));
            return;
          }
          mailboxView?.toasts?.show?.(
            err?.message || i18n.t('ui.mail.mailbox.toasts.loadMessageFailed'),
            'error',
          );
        },
        perf: tracer,
        signal: abortController?.signal,
      });
      tracer.end({ status: 'render_dispatched' });
    } finally {
      // Clear safety timeout and reset loading state
      if (safetyTimeoutId) {
        clearTimeout(safetyTimeoutId);
      }
      resetLoadingState();
      if (messageLoadAbort === abortController) {
        messageLoadAbort = null;
      }
    }
  };

  // Re-load selected message after PGP keys change (e.g., returning from Settings)
  $effect(() => {
    if (pgpReloadPending && isActive) {
      pgpReloadPending = false;
      const msg = source.state?.selectedMessage ? get(selectedMessage) : null;
      if (msg) {
        messageLoadInProgress = false;
        activeMessageId = null;
        loadMessage(msg);
      }
    }
  });

  // `account`: the one the messages are in, which All inboxes may show from
  // another than the one on screen.
  const pruneMessages = (
    ids: string[] = [],
    account: string = $currentAccount || Local.get('email') || 'default',
  ) => {
    if (!Array.isArray(ids) || !ids.length) return;
    mailboxStore.actions.noteRemoved?.(account, ids);
    // (the folder's own list holds only the mail of the account on screen)
    const onScreen = isActiveAccount(account);
    if (onScreen && source.state?.messages?.update) {
      mailboxStore.state.messages.update((items: Message[]) =>
        items.filter((m) => !ids.includes(m.id)),
      );
    }
    if (onScreen && typeof mailboxView?.messages === 'function') {
      try {
        const existing = mailboxView.messages?.() || [];
        mailboxView.messages(existing.filter((m: Row) => !ids.includes(m.id)));
      } catch {
        // ignore
      }
    }
    // Remove stale entries from IndexedDB so they don't reappear on reload
    for (const id of ids) {
      db.messages
        .where('[account+id]')
        .equals([account, id])
        .delete()
        .catch(() => {});
      db.messageBodies
        .where('[account+id]')
        .equals([account, id])
        .delete()
        .catch(() => {});
    }
  };
  // One page at a time: the page number went up again while the page before
  // it was still being read (the list is not marked as loading until its
  // cached copy has been looked up), and that page was then never shown,
  // which left a gap of fifty messages in the list.
  let pageTurning = '';
  const nextPage = () => {
    if ($unifiedOpen) {
      if ($hasNextPage) void loadMoreUnified();
      return;
    }
    const turning = `${$currentAccount}|${$selectedFolder}`;
    if ($hasNextPage && pageTurning !== turning) {
      page.update((p) => p + 1);
      if (mailboxStore?.actions?.loadMessages) {
        pageTurning = turning;
        const done = () => {
          if (pageTurning === turning) pageTurning = '';
        };
        Promise.resolve(mailboxStore.actions.loadMessages({ preferCache: true })).then(done, done);
      } else {
        mailboxView.loadMessages?.();
      }
    }
  };
  const prevPage = () => {
    if ($page > 1) {
      page.update((p) => p - 1);
      if (mailboxStore?.actions?.loadMessages) {
        mailboxStore.actions.loadMessages({ preferCache: true });
      } else {
        mailboxView.loadMessages?.();
      }
    }
  };

  const loadRemoteImages = () => {
    const currentBody = get(messageBody);
    if (!currentBody) return;

    // Load regular images but NOT tracking pixels (privacy-preserving)
    const bodyWithImages = restoreBlockedImages(currentBody, { includeTrackingPixels: false });

    // Force re-render by clearing and then setting
    source.state?.messageBody?.set?.('');
    setTimeout(() => {
      source.state?.messageBody?.set?.(bodyWithImages);
      hasBlockedImages.set(get(trackingPixelCount) > 0); // Still blocked if pixels remain
      blockedImageCount.set(0);
    }, 0);
  };

  // Loads this message's images and every later one from the same sender
  const alwaysLoadRemoteImages = () => {
    const msg = get(selectedMessage) as Message | null;
    if (msg?.from) trustImageSender(msg.from, accountOfMessage(msg));
    loadRemoteImages();
  };

  const loadAllIncludingPixels = () => {
    const currentBody = get(messageBody);
    if (!currentBody) return;

    // Load everything including tracking pixels
    const bodyWithEverything = restoreBlockedImages(currentBody, { includeTrackingPixels: true });

    // Force re-render by clearing and then setting
    source.state?.messageBody?.set?.('');
    setTimeout(() => {
      source.state?.messageBody?.set?.(bodyWithEverything);
      hasBlockedImages.set(false);
      trackingPixelCount.set(0);
      blockedImageCount.set(0);
    }, 0);
  };

  // The "open this link?" dialog, and what it is tied to: it closes when the
  // message or the account on screen changes.
  let linkConfirm: { ask: (url: string, text?: string) => boolean } | undefined = $state();
  const linkConfirmKey = $derived(
    `${$currentAccount || ''}:${activeMsgId || ''}:${$selectedConversation?.id || ''}:${selectedOutboxItem?.id || ''}`,
  );

  // Handler for iframe link clicks
  const handleIframeLinkClick = async (url: string, isMailto: boolean, text = '') => {
    if (isMailto) {
      const parsed = parseMailto(url);
      mailboxView?.composeModal?.open?.(mailtoToPrefill(parsed));
    } else if (!linkConfirm?.ask(url, text)) {
      // With "Confirm before opening links" on, the dialog opens it instead.
      // `window.open` in WKWebView creates a child frame blocked by our
      // CSP frame-src. Route desktop and mobile Tauri links through the
      // shared helper so Windows browser overrides and safe fallbacks apply.
      try {
        // Tracking parameters come off only when the user turned that on
        await openExternalUrl(linkToOpen(url), {
          log: (...args: unknown[]) => console.warn('[Mailbox]', ...args),
        });
      } catch (err) {
        console.warn('[Mailbox] Failed to open URL via helper:', err);
      }
    }
  };

  // Handler for iframe form submissions (blocked)
  const handleIframeFormSubmit = (
    action: string,
    method: string,
    data: Record<string, unknown>,
  ) => {
    console.warn('[EmailIframe] Form submission blocked:', { action, method, data });
  };

  // Store link click handler references to avoid duplicate listeners
  const linkHandlers = new WeakMap();

  // Helper function to make all links open in new tabs
  const setupLinkHandlers = (container: HTMLElement) => {
    if (!container) return;

    // Remove old listener if exists
    const oldHandler = linkHandlers.get(container);
    if (oldHandler) {
      container.removeEventListener('click', oldHandler);
    }

    const handleLinkClick = (e: MouseEvent) => {
      const link = (e.target as Element).closest('a');
      const href = link?.getAttribute?.('href') || link?.href;
      if (href && href.toLowerCase().startsWith('mailto:')) {
        e.preventDefault();
        const parsed = parseMailto(href);
        mailboxView?.composeModal?.open?.(mailtoToPrefill(parsed));
        return;
      }
      if (link && link.href) {
        e.preventDefault();
        if (linkConfirm?.ask(link.href, (link.textContent || '').trim().slice(0, 200))) return;
        openExternalUrl(link.href, {
          log: (...args: unknown[]) => console.warn('[Mailbox]', ...args),
        }).catch((err) => console.warn('[Mailbox] opener failed:', err));
      }
    };

    container.addEventListener('click', handleLinkClick);
    linkHandlers.set(container, handleLinkClick);

    // Also add target="_blank" to all links for accessibility
    const links = container.querySelectorAll('a');
    links.forEach((link: HTMLAnchorElement) => {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    });
  };

  // Note: Email message link handlers are now handled by EmailIframe component via postMessage
  // The iframe intercepts clicks and sends them to handleIframeLinkClick

  // Make all links in outbox messages open in new tabs - guard
  let lastOutboxLinkSetup = '';
  $effect(() => {
    const itemId = selectedOutboxItem?.id || '';
    if (outboxMessageBodyContainer && selectedOutboxItem && itemId !== lastOutboxLinkSetup) {
      lastOutboxLinkSetup = itemId;
      setupLinkHandlers(outboxMessageBodyContainer);
    }
  });

  // The list keeps its place under the reader. Closing a message returned to
  // the top of the inbox wherever the list had been hidden (display: none
  // drops a scroller's position in WebKit) or re-laid out while it was open.
  let listScrollBeforeReader: { top: number; folder: string; account: string } | null = null;
  onMount(() =>
    mobileReader.subscribe((open: boolean) => {
      const wrapper = messageListWrapper;
      if (open) {
        // Where the list stays rendered under the reader (phones), it keeps
        // its own place and the scroll anchoring corrects it for mail that
        // arrives meanwhile. Putting back the old offset there moved every
        // row by the height of whatever was added or removed above.
        if (isDrawerViewport()) return;
        if (wrapper && !listScrollBeforeReader) {
          listScrollBeforeReader = {
            top: wrapper.scrollTop,
            folder: String(get(selectedFolder) || ''),
            account: String(Local.get('email') || ''),
          };
        }
        return;
      }
      const saved = listScrollBeforeReader;
      listScrollBeforeReader = null;
      if (!saved || saved.top <= 0) return;
      tick().then(() =>
        requestAnimationFrame(() => {
          const list = messageListWrapper;
          if (!list || (get(selectedFolder) || '') !== saved.folder) return;
          if ((Local.get('email') || '') !== saved.account) return;
          if (Math.abs(list.scrollTop - saved.top) > 1) list.scrollTop = saved.top;
        }),
      );
    }),
  );

  // A new account lands on its inbox (performAccountSwitch navigates there):
  // the drawer it was picked from, the search screen, the outbox and the
  // selection belong to the account left, and its list starts at the top.
  onMount(() => {
    const onAccountSwitched = () => {
      aiDraftRequest?.abort();
      mobileSearchOpen = false;
      outboxSelected = false;
      selectedOutboxItem = null;
      lastSelectedMessageId = null;
      // (All inboxes picked while the switch was finishing stays as it is)
      if (unifiedOutlivesSwitch()) return;
      selectionMode = false;
      collapseSidebarForMobile();
      tick().then(scrollMessageListToTop);
    };
    // A reply being drafted by the AI Assistant stops when the app locks.
    const onVaultLocked = () => aiDraftRequest?.abort();
    window.addEventListener('fe:account-switched', onAccountSwitched);
    window.addEventListener('fe:vault-locked', onVaultLocked);
    return () => {
      window.removeEventListener('fe:account-switched', onAccountSwitched);
      window.removeEventListener('fe:vault-locked', onVaultLocked);
    };
  });

  const closeMobileOverlay = () => {
    if (mobileSearchOpen) closeMobileSearch();
    else if (get(sidebarOpen) && isDrawerViewport()) sidebarOpen.set(false);
    else if (get(mobileReader)) {
      if (!readerClosing) closeReaderFullscreen({ clearSelection: true });
    } else return false;
    return true;
  };

  // Android's AppPlugin falls back to finishing the activity when the
  // WebView has no history. Intercept Back only while the reader is up,
  // including messages opened directly from notifications.
  $effect(() => {
    if (nativePlatform !== 'android' || !isActive || !$mobileReader) return;
    let disposed = false;
    const listener = import('@tauri-apps/api/app')
      .then(({ onBackButtonPress }) =>
        onBackButtonPress(() => {
          if (!disposed && onMailboxRoute()) closeMobileOverlay();
        }),
      )
      .catch((error) => {
        console.warn('[Mailbox] Android Back registration failed:', error);
        return null;
      });
    return () => {
      disposed = true;
      void listener
        .then((handle) => handle?.unregister())
        .catch((error) => console.warn('[Mailbox] Android Back cleanup failed:', error));
    };
  });

  onMount(() => {
    // Initialize toasts for error handling in mailboxStore
    if (mailboxStore?.actions?.setToasts && mailboxView?.toasts) {
      mailboxStore.actions.setToasts(mailboxView.toasts);
    }

    // Wait for bootstrap to finish (including app lock unlock + credential
    // decryption) before issuing any API requests.  Without this gate the
    // Mailbox onMount races with bootstrap and fires API calls with
    // encrypted credentials → 401.
    appReady.then(() => {
      // Don't fire API calls if the Mailbox isn't the active route.
      // The component is always mounted (hidden via display:none on other
      // routes), so without this guard it issues requests with no
      // credentials when the user is on the login screen.
      if (!isActive) {
        return;
      }

      // Bootstrap (or the route change) has already started the mailbox load
      // for this account. A second loadFolders + loadMessages here fetched and
      // replaced the list again on every launch.
      if (get(initialSyncStarted)) return;

      if (mailboxStore?.actions?.loadFolders) {
        mailboxStore.actions
          .loadFolders()
          .then(() => mailboxStore.actions?.loadMessages?.())
          .catch(() => {
            mailboxView?.load?.();
          });
      } else {
        mailboxView?.load?.();
      }
    });
    // Initialize search store for saved search suggestions
    // Only initialize when the mailbox is active (isActive) to prevent
    // sync-worker connection errors on the login page. Waits for appReady like
    // the loads above: before that, App Lock may still hold the vault shut and
    // the account (encrypted email) is not known yet, so the index would be
    // built for the wrong account from unreadable records.
    if (isActive) {
      appReady.then(() => {
        searchStore?.actions?.ensureInitialized?.().then(() => {
          searchStore?.actions?.refreshSavedSearches?.();
        });
      });
    }
    const closeHandler = (e: any) => {
      // macOS Ctrl+Click fires both contextmenu and click — ignore the click
      if (e?.ctrlKey) return;
      if (e?.target?.closest?.('[data-context-menu]')) return;
      contextMenuVisible = false;
      contextMoveOpen = false;
      contextLabelOpen = false;
      contextMenuConversation = null;
    };
    window.addEventListener('click', closeHandler, true);

    // Tauri external link handler is registered globally in main.ts

    if (isTauri) {
      // Listen for native menu bar / tray events
      import('@tauri-apps/api/event').then(({ listen }) => {
        listen('menu:new-message', () => {
          mailboxView?.composeModal?.open?.();
        }).then((unlisten) => {
          menuUnlisten = unlisten;
        });

        listen('menu:check-mail', () => {
          refresh();
        }).then((unlisten) => {
          checkMailUnlisten = unlisten;
        });

        listen('menu:about', () => {
          aboutDialogOpen = true;
        });
      });
    }

    // Android back button navigation stack
    if (isTauriMobile) {
      onBackButton(() => {
        // Mailbox stays mounted while sibling routes (settings, profile, etc.)
        // are visible. Let the shared app listener in main.ts own native back
        // navigation outside the mailbox route so it does not exit the app.
        if (!/^\/mailbox\/?$/.test(globalThis.location.pathname)) return;

        if (closeMobileOverlay()) return;
        // 3. Clear search if active
        if (get(searchActiveStore)) {
          onSearch('');
          return;
        }
        // 4. Navigate to inbox if not already there
        if (get(selectedFolder) !== 'INBOX') {
          if (mailboxStore?.actions?.selectFolder) {
            mailboxStore.actions.selectFolder('INBOX');
          }
          return;
        }
        // 5. Default: minimize the app
        import('@tauri-apps/plugin-process').then(({ exit }) => exit(0)).catch(() => {});
      })
        .then((unlisten) => {
          mobileBackUnlisten = unlisten;
        })
        .catch((error) => {
          console.warn('[Mailbox] Native back-button listener failed:', error);
        });
    }

    // Infinite scroll is wired reactively below via $effect (see
    // "Infinite scroll observer"), not here — the observer must re-bind
    // whenever the scroll container / sentinel element (re)mounts.

    // Set up store subscriptions to replace $effect blocks that were causing loops
    // These run once on mount and clean up on destroy

    // Layout mode changes
    let lastLayoutModeVal = get(layoutModeStore) || 'full';
    mailboxSubscriptions.push(
      layoutModeStore.subscribe((val) => {
        const mode = val || 'full';
        if (mode !== lastLayoutModeVal) {
          lastLayoutModeVal = mode;
        }
      }),
    );

    // Profile loading on account change
    let lastProfileAcct = get(currentAccount) || '';
    mailboxSubscriptions.push(
      currentAccount.subscribe((acct) => {
        if (acct && acct !== lastProfileAcct) {
          lastProfileAcct = acct;
          threadMessageBodies.set(new Map());
          loadProfileName(acct);
          loadProfileImage(acct);
          // Defensive: ensure the detail pane doesn't keep showing the
          // previous account's message body while the new account's
          // first-message body is fetched. performAccountSwitch clears
          // these store values too, but a stale body has been observed
          // when the body-loader subscription doesn't refire before the
          // new selectedMessage is set.
          mailboxStore?.state?.selectedMessage?.set?.(null);
          mailboxStore?.state?.messageBody?.set?.('');
          mailboxStore?.state?.attachments?.set?.([]);
        }
      }),
    );

    mailboxSubscriptions.push(
      pgpKeysVersion.subscribe((version) => {
        if (version === lastPgpKeysVersion) return;
        lastPgpKeysVersion = version;
        if (!source.state?.selectedMessage) return;
        const msg = get(selectedMessage);
        if (!msg) return;
        pgpReloadPending = true;
      }),
    );

    // Clear selection when folder changes and update URL
    let lastFolderVal = get(selectedFolder) || '';
    mailboxSubscriptions.push(
      selectedFolder.subscribe((folder) => {
        if (folder !== lastFolderVal) {
          lastFolderVal = folder;
          mailboxStore?.actions?.setSelectedIds?.([]);
          selectionMode = false;
          // Update URL to reflect folder change (only if not triggered by popstate)
          // Always show just the folder - message selection happens separately
          if (folder && !skipFolderUrlUpdate && isActive && onMailboxRoute()) {
            const hash = buildHashUrl(folder, null);
            // Tab switches use replaceState to avoid polluting browser history
            if (tabSwitchInProgress) {
              history.replaceState(hashState({ folder }), '', hash);
              tabSwitchInProgress = false;
              // Use replaceState when the current URL has no hash (bare /mailbox)
              // to avoid creating a phantom history entry.  This only happens
              // transiently right after login navigation before the initial
              // folder hash is set.
            } else if (!window.location.hash || window.location.hash === '#') {
              history.replaceState(hashState({ folder }), '', hash);
            } else {
              history.pushState(hashState({ folder }), '', hash);
            }
          }
        }
      }),
    );

    // Track tab switches so URL updates use replaceState instead of pushState (desktop only)
    if (isTauriDesktop) {
      mailboxSubscriptions.push(
        activeTabId.subscribe(() => {
          tabSwitchInProgress = true;
        }),
      );
    }

    // Update URL when filter state changes (debounced to avoid rapid updates)
    let filterUrlUpdateTimer: ReturnType<typeof setTimeout> | null = null;
    const debouncedUrlUpdate = () => {
      if (filterUrlUpdateTimer) clearTimeout(filterUrlUpdateTimer);
      filterUrlUpdateTimer = setTimeout(() => {
        updateUrlWithFilters();
      }, 100);
    };
    // (once the mailbox is closed, the address is another view's)
    mailboxSubscriptions.push(() => {
      if (filterUrlUpdateTimer) clearTimeout(filterUrlUpdateTimer);
    });

    mailboxSubscriptions.push(query.subscribe(() => debouncedUrlUpdate()));
    mailboxSubscriptions.push(sortOrder.subscribe(() => debouncedUrlUpdate()));
    mailboxSubscriptions.push(unreadOnly.subscribe(() => debouncedUrlUpdate()));
    mailboxSubscriptions.push(hasAttachmentsOnly.subscribe(() => debouncedUrlUpdate()));
    if (source.state?.starredOnly?.subscribe) {
      mailboxSubscriptions.push(source.state.starredOnly.subscribe(() => debouncedUrlUpdate()));
    }

    // Also update URL when selected message changes (e.g., cleared due to filter)
    if (source.state?.selectedMessage?.subscribe) {
      mailboxSubscriptions.push(source.state.selectedMessage.subscribe(() => debouncedUrlUpdate()));
      // Load message body when selectedMessage is set externally (e.g., search auto-select)
      // selectMessage() sets lastSelectedMessageId before calling loadMessage(),
      // so if the id doesn't match, this was an external store update.
      mailboxSubscriptions.push(
        source.state.selectedMessage.subscribe((msg: Row) => {
          if (msg && msg.id && accountMessageKey(msg) !== lastSelectedMessageId) {
            lastSelectedMessageId = accountMessageKey(msg);
            loadMessage(msg);
          }
        }),
      );
    }

    // Enable URL state management after initial setup is complete
    setTimeout(() => {
      urlStateInitialized = true;
      skipFilterUrlUpdate = false;
    }, 200);

    return () => {
      window.removeEventListener('click', closeHandler, true);
      // Clean up store subscriptions
      mailboxSubscriptions.forEach((unsub) => unsub?.());
      mailboxSubscriptions = [];
    };
  });

  // A long list draws the rows around the ones on screen and leaves room for
  // the rest (padding of the list, by the height of a row), so a folder of
  // thousands of rows costs what a few screens of them do: on Windows and
  // phones too, where every row that is drawn is laid out. Those rows are
  // drawn in steps: the ones that fill the window at once and the rest over
  // the next frames, so going to a folder, an account or All inboxes is not
  // held up by rows nobody sees yet. The steps start over only when another
  // list takes the place (not when a message is opened and closed).
  const FIRST_ROWS = 24;
  const MORE_ROWS = 48;
  // How far before the end of a folder its next page is asked for: a few
  // screens, so the page is there before the scrolling gets to it
  const LOAD_AHEAD_PX = 3000;
  // Rows kept drawn above and below the ones on screen, and the step the
  // window moves by (so a short scroll draws nothing)
  const ROWS_AROUND = 60;
  const ROW_STEP = 20;
  const drawnListKey = $derived(
    `${$unifiedOpen ? 'all' : $currentAccount}|${$selectedFolder}|${$threadingEnabled}`,
  );
  const drawnListLength = $derived(
    (($threadingEnabled ? $filteredConversations : $filteredMessages) || []).length,
  );
  // Under the list, as in Thunderbird's status bar: the unread, read and total
  // of the folder, what a search or a filter leaves in the list, and the
  // ticked messages (Settings > Appearance > Message counts). All inboxes has
  // no total of its own: each account's inbox has one.
  const listCounts = $derived.by(() => {
    void $localSettingsVersion;
    if (isMobile || outboxSelected) return [];
    const unread = $unifiedOpen ? unifiedUnreadCount : selectedFolderUnread;
    const total = $unifiedOpen ? null : selectedFolderTotalCount;
    const narrowed =
      $searchActiveStore ||
      $unreadOnly ||
      $hasAttachmentsOnly ||
      $starredOnly ||
      ($filterByLabel && $filterByLabel.length);
    const values: Record<string, number | null> = {
      unread,
      read: total == null ? null : Math.max(0, total - unread),
      total,
      shown: narrowed ? drawnListLength : null,
      selected: selectedIdSet.size || null,
    };
    return normalizeListCounts(getEffectiveSettingValue('list_counts'))
      .filter((id) => values[id] != null)
      .map((id) => ({
        id,
        label: $t(`ui.settings.listCounts.${id}`),
        // (more of a search or a filter is still to be loaded)
        count: `${values[id]!.toLocaleString()}${id === 'shown' && $hasNextPage ? '+' : ''}`,
      }));
  });
  // The labels of a row as chips under its subject (Settings > Appearance)
  const listLabels = $derived.by(() => {
    void $localSettingsVersion;
    return Boolean(getEffectiveSettingValue('list_labels'));
  });
  let rowsDrawn = $state({ key: '', count: FIRST_ROWS });
  const rowLimit = $derived(rowsDrawn.key === drawnListKey ? rowsDrawn.count : FIRST_ROWS);
  // The height of a row (measured), the rows a window holds, and its first row
  let rowListEl = $state<HTMLElement | undefined>();
  let rowSize = $state(0);
  let rowInnerSize = $state(0);
  let rowsInView = $state(FIRST_ROWS);
  let rowWindow = $state({ key: '', start: 0 });
  const windowRows = $derived(rowsInView + 2 * ROWS_AROUND);
  const rowStart = $derived(
    rowWindow.key === drawnListKey
      ? Math.max(0, Math.min(rowWindow.start, drawnListLength - windowRows))
      : 0,
  );
  const rowEnd = $derived(Math.min(drawnListLength, rowStart + Math.min(rowLimit, windowRows)));
  // Where the list begins inside its scroller (the pull to refresh row and
  // the table header sit above it)
  const rowListTop = (root: HTMLElement) =>
    rowListEl
      ? rowListEl.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop
      : 0;
  const placeRowWindow = () => {
    const root = messageListWrapper;
    if (!root || !rowListEl) return;
    // The height of a row, from the rows on screen: from the top of the first
    // to the top of the one after the last, so borders and gaps count, and
    // rows of other heights (a card with labels) even out. A row never yet on
    // screen has the estimated height of content-visibility, which is given
    // this height below; a hidden list measures 0, and keeps what it had.
    const row = listRowAt(root)?.closest<HTMLElement>('.fe-msg-row');
    if (row) {
      const box = row.getBoundingClientRect();
      const bottom = root.getBoundingClientRect().bottom;
      let last: Element = row;
      let count = 1;
      while (last.nextElementSibling && last.getBoundingClientRect().bottom < bottom) {
        last = last.nextElementSibling;
        count += 1;
      }
      const size =
        count > 1 ? (last.getBoundingClientRect().top - box.top) / (count - 1) : box.height;
      if (size > 0 && Math.abs(size - rowSize) > 0.5) {
        const style = getComputedStyle(row);
        const frame =
          parseFloat(style.paddingTop) +
          parseFloat(style.paddingBottom) +
          parseFloat(style.borderTopWidth) +
          parseFloat(style.borderBottomWidth);
        // (the space between two cards is not part of a row)
        const next = row.nextElementSibling?.getBoundingClientRect();
        const gap = next ? Math.max(0, next.top - box.bottom) : 0;
        rowSize = size;
        rowInnerSize = Math.max(0, size - gap - (frame || 0));
      }
    }
    if (!rowSize) return;
    const inView = Math.ceil(root.clientHeight / rowSize) + 1;
    if (inView !== rowsInView) rowsInView = inView;
    const first = Math.floor((root.scrollTop - rowListTop(root)) / rowSize);
    const start = Math.max(0, Math.floor((first - ROWS_AROUND) / ROW_STEP) * ROW_STEP);
    if (rowWindow.key !== drawnListKey || rowWindow.start !== start) {
      rowWindow = { key: drawnListKey, start };
    }
  };
  $effect(() => {
    const root = messageListWrapper;
    if (!root) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        placeRowWindow();
        loadAhead();
      });
    };
    // (a wheel or a finger at the end of the list scrolls nothing)
    const events = ['scroll', 'wheel', 'touchmove'];
    for (const type of events) root.addEventListener(type, onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      cancelAnimationFrame(frame);
      for (const type of events) root.removeEventListener(type, onScroll);
      window.removeEventListener('resize', onScroll);
    };
  });
  // (a list that changed, or was drawn further, is measured again)
  $effect(() => {
    void drawnListKey;
    void drawnListLength;
    void rowLimit;
    void rowListEl;
    const frame = requestAnimationFrame(placeRowWindow);
    return () => cancelAnimationFrame(frame);
  });
  const rowListStyle = $derived(
    rowSize
      ? `--fe-row-size: ${rowInnerSize}px; padding-top: ${Math.round(
          rowStart * rowSize,
        )}px; padding-bottom: ${Math.round((drawnListLength - rowEnd) * rowSize)}px`
      : undefined,
  );
  $effect(() => {
    const key = drawnListKey;
    const total = Math.min(drawnListLength, windowRows);
    const limit = rowLimit;
    if (limit >= total) {
      // (kept in step, so a list that grows by a page draws the page)
      if (rowsDrawn.key !== key) rowsDrawn = { key, count: FIRST_ROWS };
      return;
    }
    // Another list at once starts over, so going back to a list left a moment
    // ago does not draw every row it had at once.
    if (rowsDrawn.key !== key) {
      rowsDrawn = { key, count: FIRST_ROWS };
      return;
    }
    let frame = 0;
    const more = () => {
      // A click or key press just now is answered first: the next rows wait
      // until the user's own change is on screen.
      if (performance.now() - lastInputAt < INPUT_FIRST_MS) {
        frame = requestAnimationFrame(more);
        return;
      }
      rowsDrawn = { key, count: Math.min(total, limit + MORE_ROWS) };
    };
    frame = requestAnimationFrame(more);
    return () => cancelAnimationFrame(frame);
  });
  const INPUT_FIRST_MS = 250;
  let lastInputAt = 0;
  $effect(() => {
    const noteInput = () => {
      lastInputAt = performance.now();
    };
    const options = { capture: true, passive: true };
    for (const type of ['pointerdown', 'click', 'keydown']) {
      window.addEventListener(type, noteInput, options);
    }
    return () => {
      for (const type of ['pointerdown', 'click', 'keydown']) {
        window.removeEventListener(type, noteInput, options);
      }
    };
  });
  const drawn = <T,>(list: T[]): T[] =>
    rowStart > 0 || list.length > rowEnd ? list.slice(rowStart, rowEnd) : list;

  // Scroll anchoring for the message list. WebKit (iOS, Safari) does not do
  // it: rows added or removed above the ones on screen (new mail at the top
  // while scrolled down, a message archived elsewhere, the oldest pages let go
  // past MAX_LIVE_MESSAGES) moved everything on screen by their height, so the
  // list jumped while the user read it. Before the rows change, note the first
  // row on screen and where it sits; after, put it back there. Engines that
  // anchor on their own have already kept it in place, so nothing moves twice.
  let listAnchor: { id: string; offset: number } | null = null;
  // The first row whose bottom is below the top of the list, by position (a
  // hit test would miss it under the reader, the drawer or a menu).
  const listRowAt = (root: HTMLElement): HTMLElement | null => {
    const rect = root.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const rows = root.querySelectorAll<HTMLElement>('[data-message-id]');
    let low = 0;
    let high = rows.length - 1;
    let found: HTMLElement | null = null;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (rows[mid].getBoundingClientRect().bottom > rect.top + 1) {
        found = rows[mid];
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }
    return found;
  };
  // (only within one list: another folder, account or All inboxes starts at
  // its own place, and measuring the list being left forced its layout)
  let anchoredList = '';
  $effect.pre(() => {
    void ($threadingEnabled ? $filteredConversations : $filteredMessages);
    void rowStart;
    listAnchor = null;
    const list = drawnListKey;
    if (list !== anchoredList) {
      anchoredList = list;
      return;
    }
    const root = messageListWrapper;
    if (!root || root.scrollTop <= 0 || untrack(() => pullDistance) > 0) return;
    const row = listRowAt(root);
    const id = row?.dataset?.messageId;
    if (!row || !id) return;
    listAnchor = {
      id,
      offset: row.getBoundingClientRect().top - root.getBoundingClientRect().top,
    };
  });
  $effect(() => {
    void ($threadingEnabled ? $filteredConversations : $filteredMessages);
    void rowStart;
    const anchor = listAnchor;
    listAnchor = null;
    const root = messageListWrapper;
    if (!anchor || !root) return;
    const row = root.querySelector(
      `[data-message-id="${CSS.escape(anchor.id)}"]`,
    ) as HTMLElement | null;
    if (!row) return;
    const offset = row.getBoundingClientRect().top - root.getBoundingClientRect().top;
    const shift = offset - anchor.offset;
    if (Math.abs(shift) > 1) root.scrollTop += shift;
  });

  // All inboxes: the end of the list reached while its accounts were still
  // being read (or while rows were being drawn) asks for more once that is
  // done. The observer below only speaks when the end comes into view, and it
  // was in view already, so scrolling there early left the list stuck.
  $effect(() => {
    if (!$unifiedOpen || $loading || !$hasNextPage) return;
    void drawnListLength;
    void rowLimit;
    const root = messageListWrapper;
    const sentinel = infiniteScrollSentinel;
    if (!root || !sentinel) return;
    const frame = requestAnimationFrame(() => {
      const near = sentinel.getBoundingClientRect().top - root.getBoundingClientRect().bottom < 400;
      if (near && rowEnd >= drawnListLength && !get(loading) && get(hasNextPage)) nextPage();
    });
    return () => cancelAnimationFrame(frame);
  });

  // A folder being scrolled asks for its next page a few screens before the
  // end, and again as each page comes in, so the page is there before the
  // scrolling gets to it: the list no longer stops at the end of every page
  // to wait. (The observer below asks at the end itself, scrolled or not.)
  // One request for each length of the list, so a page that fails or brings
  // nothing is not asked for over and over: it is asked for again after a few
  // seconds, when the list is scrolled (or a wheel or finger tries to, at its
  // end).
  const PAGE_RETRY_MS = 5000;
  let pageAsked = { key: '', length: -1, at: 0 };
  const loadAhead = () => {
    const root = messageListWrapper;
    const sentinel = infiniteScrollSentinel;
    if (!root || !sentinel || get(unifiedOpen) || root.scrollTop <= 0) return;
    if (get(loading) || !get(hasNextPage)) return;
    if (
      pageAsked.key === drawnListKey &&
      pageAsked.length === drawnListLength &&
      performance.now() - pageAsked.at < PAGE_RETRY_MS
    ) {
      return;
    }
    const ahead = sentinel.getBoundingClientRect().top - root.getBoundingClientRect().bottom;
    if (ahead >= LOAD_AHEAD_PX) return;
    pageAsked = { key: drawnListKey, length: drawnListLength, at: performance.now() };
    nextPage();
  };
  $effect(() => {
    if ($loading || !$hasNextPage) return;
    void drawnListLength;
    const frame = requestAnimationFrame(loadAhead);
    return () => cancelAnimationFrame(frame);
  });

  // Infinite scroll observer (all clients). Watches a 1px sentinel at the bottom
  // of the message-list scroll container and loads the next page as it nears
  // view. As a reactive $effect keyed on the actual elements, it re-creates the
  // observer whenever the wrapper or sentinel (re)mounts — folder switch, outbox
  // toggle, first render — which the previous onMount/one-shot setup could miss,
  // leaving desktop stuck on a single page (== the old messages-per-page value).
  // Only the element refs are tracked here; $hasNextPage/$loading are read inside
  // the callback so changing them doesn't churn the observer.
  $effect(() => {
    const root = messageListWrapper;
    const sentinel = infiniteScrollSentinel;
    if (!root || !sentinel || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && $hasNextPage && !$loading) nextPage();
        }
      },
      { root, rootMargin: '400px', threshold: 0 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  });

  // No longer need to sync to KO observables - mailboxView now uses Svelte stores directly
  // Override KO selection helpers to use Svelte store data for bulk actions - guard
  let selectionHelpersAttached = false;
  $effect(() => {
    if (mailboxView && mailboxStore && !selectionHelpersAttached) {
      selectionHelpersAttached = true;
      mailboxView.getSelectedConversations = () => {
        const ids = get(selectedConversationIds) || [];
        const convs = get(filteredConversations) || [];
        const msgs = get(filteredMessages) || [];
        const byId = new Map(convs.map((c: { id: string }) => [c.id, c]));
        const selected: unknown[] = [];
        ids.forEach((id: string) => {
          const conv = byId.get(id);
          if (conv) {
            selected.push(conv);
          } else {
            const msg = msgs.find((m: { id: string }) => selectionIdOf(m) === id);
            if (msg)
              selected.push({
                id: msg.id,
                messages: [msg],
                subject: msg.subject,
                snippet: msg.snippet,
              });
          }
        });
        return selected;
      };
      mailboxView.getSelectedMessagesFromConversations = () =>
        (mailboxView.getSelectedConversations() || []).flatMap(
          (c: { messages?: unknown[] }) => c.messages || [],
        );
    }
  });
  // Default move target when dropdown opens (moveTarget is now selectedFolder store) - guard
  let moveTargetSet = false;
  $effect(() => {
    if ($availableMoveTargets?.length && !$selectedFolder && !moveTargetSet) {
      moveTargetSet = true;
      selectedFolder.set($availableMoveTargets[0].path);
    } else if ($selectedFolder) {
      moveTargetSet = false;
    }
  });

  // Auto-select first item removed (was causing loops) - user must click to select

  // Scroll message list to top (for page changes and folder navigation)
  const scrollMessageListToTop = () => {
    if (messageListWrapper) {
      messageListWrapper.scrollTop = 0;
    }
  };

  const collapseSidebarForMobile = () => {
    // The drawer covers the list up to the drawer width, not only on phones.
    if (isDrawerViewport()) {
      source.state?.sidebarOpen?.set?.(false);
      mailboxView?.sidebarOpen?.set?.(false);
    }
    if (!isMobileViewport()) return;
    if (mailboxView?.mobileReader?.set) mailboxView.mobileReader.set(false);
    else if (typeof mailboxView?.mobileReader === 'function') mailboxView.mobileReader(false);
    mobileReader.set?.(false);
    source.state?.selectedMessage?.set?.(null);
    mailboxView?.selectedMessage?.set?.(null);
    updateSelectedConversation(null);
    source.state?.selectedConversationIds?.set?.([]);
  };

  // Prefetch effects removed (was causing loops) - prefetch disabled for now

  // Prefetch next page for instant pagination
  const getMessagePageSize = () => {
    // Fixed internal page size — infinite scroll paginates in chunks; there is
    // no longer a user-facing "messages per page" setting.
    const settings = getSyncSettings();
    return settings.pageSize || 50;
  };

  const prefetchNextPage = async () => {
    if (!$hasNextPage || prefetchingNextPage || !isBodyPrefetchEnabled()) return;

    prefetchingNextPage = true;
    nextPagePrefetched = false;

    try {
      const account = Local.get('email') || 'default';
      const folder = $selectedFolder;
      const nextPageNum = $page + 1;
      const limit = getMessagePageSize();

      // Fetch next page message list metadata in the worker
      const searchTerm = ($query || '').trim();
      const res = await sendSyncRequest('messagePage', {
        account,
        folder,
        page: nextPageNum,
        limit,
        sort: sortParamForOrder($sortOrder),
        ...(searchTerm ? { search: searchTerm } : {}),
        ...($unreadOnly ? { is_unread: true } : {}),
        ...($hasAttachmentsOnly ? { has_attachments: true } : {}),
        // Note: label filtering is done client-side
        // Rows deleted or with a flag change still on its way are not
        // written over with the server's older copy.
        pendingDeleteIds: getPendingDeleteIds(),
        pendingFlagMutations: getPendingFlagMutations(),
      });

      const messages = res?.messages || [];

      if (!Array.isArray(messages) || messages.length === 0) {
        nextPagePrefetched = true;
        return;
      }

      // Show button now - don't wait for full prefetch
      nextPagePrefetched = true;

      // Body prefetch is handled by the sync worker's background task
      // to avoid duplicate network calls.
    } catch {
      nextPagePrefetched = true; // Show button anyway on error
    } finally {
      prefetchingNextPage = false;
    }
  };
</script>

{#snippet marked(text: string, field: HighlightField)}
  <!-- A row's text, with the words of the search in effect marked. Text nodes
       only: a subject or preview is never read as markup. -->
  {#if searchMarks?.[field].length}
    {#each highlightSegments(text, searchMarks[field]) as part}
      {#if part.match}<mark class="fe-search-mark">{part.text}</mark>{:else}{part.text}{/if}
    {/each}
  {:else}
    {text}
  {/if}
{/snippet}

{#snippet tableCells(item: Row, isConv: boolean)}
  <!-- A row of the table view: one cell per column, in the header's grid. -->
  {@const last = isConv && item.messages?.length ? item.messages[item.messages.length - 1] : item}
  {@const unread = isConv ? Boolean(item.hasUnread || item.is_unread) : Boolean(item.is_unread)}
  <div
    class={`fe-row-table grid flex-1 min-w-0 items-center text-[length:calc(13px*var(--fe-text-scale,1))] ${unread ? 'font-semibold' : ''}`}
    style:grid-template-columns={tableGrid}
    data-table-row
  >
    {#each tableColumns as column (column.id)}
      {@const def = columnDef(column.id)}
      <div
        class={`flex min-w-0 items-center gap-1 px-1.5 ${def.icon ? 'justify-center' : ''} ${def.align === 'end' ? 'justify-end tabular-nums' : ''}`}
        data-cell={column.id}
      >
        {#if column.id === 'star'}
          {@const starred = isMessageStarred(item)}
          <button
            type="button"
            class={`inline-flex h-6 w-6 items-center justify-center ${starred ? 'text-yellow-500' : 'text-muted-foreground/50 hover:text-foreground'}`}
            aria-label={starred ? $t('reader.unstar') : $t('reader.star')}
            aria-pressed={starred}
            data-tooltip={starred
              ? $t('ui.mail.rowStatus.starred')
              : $t('ui.mail.rowStatus.notStarred')}
            data-tooltip-position="right"
            onclick={(e) => {
              e.stopPropagation();
              if (isConv) toggleStarConversation(item);
              else toggleStarMessage(item);
            }}
          >
            <Star class="h-3.5 w-3.5" fill={starred ? 'currentColor' : 'none'} />
          </button>
        {:else if column.id === 'unread'}
          <span
            class={`h-2 w-2 rounded-full ${unread ? 'bg-primary' : 'border border-muted-foreground/40'}`}
            role="img"
            aria-label={unread ? $t('list.unread') : $t('columns.read')}
          ></span>
        {:else if column.id === 'attachment'}
          {#if hasAttachments(item)}
            <Paperclip
              class="h-3.5 w-3.5 text-muted-foreground"
              aria-label={$t('columns.attachment')}
            />
          {/if}
        {:else if column.id === 'answered'}
          {#if isConv ? hasUserReplied(item) : hasAnsweredFlag(item)}
            <Reply class="h-3.5 w-3.5 text-muted-foreground" aria-label={$t('columns.answered')} />
          {/if}
        {:else if column.id === 'subject'}
          <span class="truncate">
            {@render marked(
              (isConv ? item.displaySubject || item.subject : item.subject) ||
                $t('ui.late2.mailbox.noSubject'),
              'subject',
            )}
          </span>
          {#if isConv && item.messageCount > 1 && !tableShows.has('count')}
            <span
              class="shrink-0 text-[length:calc(11px*var(--fe-text-scale,1))] font-normal text-muted-foreground"
            >
              ({item.messageCount})
            </span>
          {/if}
        {:else if column.id === 'sender'}
          <span class="truncate">
            {@render marked(
              isConv ? getConversationFromName(item) : getMessageFromName(item),
              'from',
            )}
          </span>
        {:else if column.id === 'recipient'}
          <span class="truncate">
            {@render marked(
              (isConv ? getConversationToName(item) : getMessageToName(item)) ||
                addressNames(last?.to),
              'to',
            )}
          </span>
        {:else if column.id === 'cc'}
          <span class="truncate">{@render marked(addressNames(last?.cc), 'to')}</span>
        {:else if column.id === 'replyTo'}
          <span class="truncate">{addressNames(last?.reply_to ?? last?.replyTo)}</span>
        {:else if column.id === 'date'}
          {@const when = isConv ? item.latestDate || item.date : item.date}
          <span class="truncate font-normal text-muted-foreground" title={formatReaderDate(when)}>
            {formatCompactDate(when)}
          </span>
        {:else if column.id === 'size'}
          <span class="truncate font-normal text-muted-foreground">
            {formatSize(sortValue(item, 'size'))}
          </span>
        {:else if column.id === 'labels'}
          {#if Array.isArray(item.labels)}
            <span class="flex min-w-0 items-center gap-1 overflow-hidden font-normal">
              {#each item.labels.slice(0, 3) as lbl}
                {#if typeof lbl === 'string' && lbl && lbl !== '[]'}
                  <LabelChip keyword={lbl} def={labelMap.get(canonicalizeLabelKeyword(lbl))} />
                {/if}
              {/each}
            </span>
          {/if}
        {:else if column.id === 'folder'}
          <span class="truncate font-normal text-muted-foreground">{last?.folder || ''}</span>
        {:else if column.id === 'account'}
          <span class="truncate font-normal text-muted-foreground">{last?.account || ''}</span>
        {:else if column.id === 'count'}
          <span class="font-normal text-muted-foreground">
            {isConv ? item.messageCount || item.messages?.length || 1 : 1}
          </span>
        {:else if headerOfColumn(column.id)}
          {@const value = headerValueOf(
            String(last?.account || $currentAccount || Local.get('email') || ''),
            last?.id,
            headerOfColumn(column.id) || '',
            $headerValuesVersion,
          )}
          <span class="truncate font-normal text-muted-foreground" title={value || undefined}>
            {decodeHeaderText(value)}
          </span>
        {/if}
      </div>
    {/each}
  </div>
{/snippet}

{#snippet inviteCard()}
  {#if parsedInvite}
    <div class="mb-4" class:invisible={!$messageBody}>
      <!-- What was found and answered belongs to one invite. -->
      {#key parsedInvite}
        <CalendarInviteCard
          invite={parsedInvite}
          account={readerAccount}
          calendar={readerHasCalendar}
          sender={normalizeEmail(extractAddressList($selectedMessage, 'from')[0] || '')}
        />
      {/key}
    </div>
  {/if}
{/snippet}

{#snippet blockedImagesBar({ pixels, images, hidden = false, onLoad, onAlways, onLoadAll }: Row)}
  <div
    class="flex items-center gap-3 p-3 mb-4 bg-state-caution/10 border border-state-caution/20 text-sm"
    class:invisible={hidden}
  >
    <ImageIcon class="h-4.5 w-4.5" />
    <span>
      {#if pixels > 0 || images > 0}
        {blockedImagesText(pixels, images)}
      {:else}
        {$t('reader.imagesBlocked')}
      {/if}
    </span>
    <div style="display: flex; gap: 8px;">
      {#if images > 0}
        <button
          class="inline-flex items-center justify-center px-3 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground"
          type="button"
          onclick={onLoad}
        >
          {$t('reader.loadImages')}
        </button>
        {#if onAlways}
          <button
            class="inline-flex items-center justify-center px-3 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground"
            type="button"
            onclick={onAlways}
          >
            {$t('reader.alwaysFromSender')}
          </button>
        {/if}
      {/if}
      {#if pixels > 0}
        <button
          class="inline-flex items-center justify-center px-3 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground"
          type="button"
          onclick={onLoadAll}
          title={$t('reader.loadAllWarning')}
        >
          {$t('reader.loadAll')}
        </button>
      {/if}
    </div>
  </div>
{/snippet}

{#snippet messageFormatBar()}
  <!-- How the open message is shown, and a switch for this message only.
       Plain text never loads images, so the blocked-images bar is not shown
       with it. -->
  {#if readerView.plainText}
    <div
      class="mb-4 flex flex-wrap items-center gap-3 border border-border bg-muted/40 p-3 text-sm"
      class:invisible={!$messageBody}
      data-testid="message-format-bar"
    >
      <span class="flex-1 text-muted-foreground">{$t('reader.shownPlain')}</span>
      <button
        type="button"
        class="inline-flex items-center justify-center px-3 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground"
        onclick={showReaderFormatting}
      >
        {$t('reader.showFormatting')}
      </button>
    </div>
  {:else if formatOverride?.format === 'html' && formatOverride.id === String($selectedMessage?.id ?? '')}
    <div
      class="mb-4 flex flex-wrap items-center gap-3 border border-border bg-muted/40 p-3 text-sm"
      class:invisible={!$messageBody}
      data-testid="message-format-bar"
    >
      <span class="flex-1 text-muted-foreground">{$t('reader.shownFormatted')}</span>
      <button
        type="button"
        class="inline-flex items-center justify-center px-3 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground"
        onclick={showReaderPlainText}
      >
        {$t('reader.showPlain')}
      </button>
    </div>
  {/if}
{/snippet}

<!-- Layout preview: the sidebar toggle. It leads the list's title row, or the
     search band when the list is empty and has no title row. -->
<!-- An account's own notices: a refused password, and the setup checklist
     for a custom server. Above the whole window in the classic layout. In the
     layout preview the top strip belongs to the window's own buttons (the
     macOS traffic lights sit over it), so they go at the top of the message
     list instead. -->
{#snippet accountCards()}
  {#if $currentAccount}
    <PasswordRefusedCard
      account={$currentAccount}
      onSignedIn={() => {
        // Folders first: loading them starts the inbox watcher again on
        // the new connection.
        void Promise.resolve(mailboxStore?.actions?.loadFolders?.())
          .catch(() => {})
          .then(() => reloadMessages());
      }}
    />
    <AccountSetupCard
      account={$currentAccount}
      onOpenSettings={() => navigate('/mailbox/settings#server')}
    />
  {/if}
{/snippet}

{#snippet unifiedSidebar()}
  <!-- All inboxes: every included account with its own folders, each
       collapsible, under the entry that shows them all together. -->
  <ul class="space-y-0.5 p-2" data-testid="unified-sidebar" aria-label={$t('unified.title')}>
    <li class={`relative ${$unifiedOpen ? 'bg-accent ring-1 ring-border' : ''}`}>
      <button
        type="button"
        class={`flex items-center justify-between w-full px-3 py-2 text-sm ${$unifiedOpen ? 'text-fg-link font-medium' : 'hover:bg-accent'}`}
        aria-current={$unifiedOpen ? 'true' : undefined}
        data-testid="unified-sidebar-all"
        onclick={showUnified}
      >
        <span class="flex items-center gap-1.5 min-w-0">
          <Inbox class="h-5 w-5 shrink-0" />
          <span class="truncate">{$t('unified.title')}</span>
        </span>
        {#if unifiedUnreadCount > 0}
          <span
            class="fe-folder-count inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-primary/10 text-fg-link"
          >
            {unifiedUnreadCount}
          </span>
        {/if}
      </button>
    </li>
    {#each $unifiedAccounts as account (account)}
      {@const collapsed = unifiedCollapsed.includes(account.toLowerCase())}
      <li class="pt-2" data-testid="unified-sidebar-account">
        <button
          type="button"
          class="flex items-center gap-2 w-full px-2 py-1.5 text-xs font-semibold text-muted-foreground hover:bg-accent"
          aria-expanded={!collapsed}
          onclick={() => toggleUnifiedAccount(account)}
        >
          <ChevronRight
            class={`h-3.5 w-3.5 shrink-0 transition-transform ${collapsed ? '' : 'rotate-90'}`}
          />
          <span class="truncate" title={account}>{account}</span>
          {#if accountRailUnread[account]}
            <span class="ml-auto tabular-nums">{accountRailUnread[account]}</span>
          {/if}
        </button>
        {#if !collapsed}
          <ul class="space-y-0.5" role="group">
            {#each unifiedFoldersOf(account) as folder (folder.path)}
              {@const shown =
                !$unifiedOpen &&
                !outboxSelected &&
                account === $currentAccount &&
                $selectedFolder === folder.path}
              {@const refuses = Boolean(draggedItem) && !acceptsDrop(account)}
              <!-- A message dragged here is moved to this folder when it is
                   this account's; another account's folders refuse it. -->
              <li
                class={shown ? 'bg-accent ring-1 ring-border' : ''}
                class:fe-drag-over={dragOverFolder === folder.path && dragOverAccount === account}
                data-drop-label={$t('ui.mail.mailbox.dropToMove')}
                class:opacity-40={refuses}
                data-drop-refused={refuses ? '' : undefined}
                ondragenter={(e) => {
                  if (!acceptsDrop(account)) return;
                  dragOverAccount = account;
                  handleFolderDragEnter(e, folder);
                }}
                ondragover={(e) => {
                  if (!acceptsDrop(account)) return;
                  dragOverAccount = account;
                  handleFolderDragOver(e, folder);
                }}
                ondragleave={(e) => handleFolderDragLeave(e, folder)}
                ondrop={(e) => {
                  if (acceptsDrop(account)) void handleFolderDrop(e, folder);
                }}
              >
                <button
                  type="button"
                  class={`flex items-center justify-between w-full px-3 py-1.5 text-sm ${shown ? 'text-fg-link font-medium' : 'hover:bg-accent'}`}
                  data-testid="unified-sidebar-folder"
                  data-account={account}
                  data-folder-path={folder.path}
                  aria-current={shown ? 'true' : undefined}
                  onclick={() => openUnifiedFolder(account, String(folder.path))}
                >
                  <span
                    class={`flex items-center gap-1.5 min-w-0 flex-1 ${(Number((folder as FolderRow).level) || 0) > 0 ? 'border-l border-border pl-1.5' : ''}`}
                    style={`${(Number((folder as FolderRow).level) || 0) > 0 ? `margin-left: ${Number((folder as FolderRow).level) * 6}px` : ''}`}
                  >
                    <svelte:component
                      this={getFolderIcon(folder)}
                      class="h-4.5 w-4.5 text-fg-link shrink-0"
                    />
                    <span class="truncate">{folderDisplayName(folder, $locale)}</span>
                  </span>
                  {#if folder.count}
                    <span class="text-xs tabular-nums text-fg-link">{folder.count}</span>
                  {/if}
                </button>
              </li>
            {:else}
              <li class="px-3 py-1.5 text-xs text-muted-foreground">
                {$t('unified.foldersLater')}
              </li>
            {/each}
          </ul>
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

{#snippet rowCheckbox(checked: boolean)}
  <!-- A row's checkbox, drawn inline (lucide's square and square-check-big):
       two icon components in every row were most of what a long list cost
       to draw. -->
  <svg
    class="h-5 w-5"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <!-- all three always there, shown or hidden: checking a row adds and
         removes no nodes -->
    <path
      d="M21 10.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12.5"
      display={checked ? undefined : 'none'}
    />
    <path d="m9 11 3 3L22 4" display={checked ? undefined : 'none'} />
    <rect width="18" height="18" x="3" y="3" rx="2" display={checked ? 'none' : undefined} />
  </svg>
{/snippet}

{#snippet accountMark(msg: Row)}
  <!-- All inboxes: whose message a row is, as the account rail marks the
       account (its colour and letters). -->
  {#if $unifiedOpen && msg?.account}
    <span
      class="fe-row-account"
      style={`background:${$accountColor(msg.account)};color:${inkOn($accountColor(msg.account))}`}
      data-tooltip={msg.account}
      data-tooltip-position="left"
      data-testid="row-account"
    >
      <span aria-hidden="true">{accountLetters(msg.account)}</span>
      <span class="sr-only">{$t('ui.mail.unified.inAccount', { account: msg.account })}</span>
    </span>
  {/if}
{/snippet}

{#snippet sidebarToggle()}
  <button
    class="fe-band-button"
    type="button"
    aria-label={$t('actions.toggleSidebar')}
    data-tour="menu"
    data-testid="list-sidebar-toggle"
    aria-pressed={$sidebarOpen}
    data-tooltip={$sidebarOpen ? $t('sidebar.hide') : $t('sidebar.show')}
    data-tooltip-position="bottom"
    onclick={toggleSidebar}
  >
    <PanelLeft class="h-4 w-4" />
  </button>
{/snippet}

{#snippet bandEnd()}
  {#if $syncProgress.active || $indexProgress.active}
    <span
      class="fe-band-status"
      role="status"
      aria-label={$syncProgress.active ? $t('sidebar.syncing') : $t('sidebar.indexing')}
      data-tooltip={$syncProgress.active ? $t('sidebar.syncing') : $t('sidebar.indexing')}
      data-tooltip-position="bottom"
    >
      <span class="h-3 w-3 animate-spin rounded-full border-2 border-border border-t-primary"
      ></span>
    </span>
  {/if}
  {#if !$sidebarOpen}
    <button
      class="fe-band-button"
      type="button"
      aria-label={$t('actions.compose')}
      data-tooltip={$withShortcut($t('actions.compose'), 'new-message')}
      data-tooltip-position="bottom"
      onclick={handleMobileCompose}
    >
      <Pencil class="h-4 w-4" />
    </button>
  {/if}
{/snippet}

{#snippet searchField()}
  <div class="fe-search-field relative flex-1 md:max-w-[420px]" class:hidden={isMobile}>
    <Search class="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
    <Input
      type="search"
      class="pl-9 pr-8 h-9 bg-background"
      placeholder={$t('sidebar.searchMail')}
      title={$withShortcut($t('sidebar.searchMail'), 'quick-filter')}
      value={$query}
      bind:ref={searchInputEl}
      onfocus={showSuggestions}
      onblur={hideSuggestions}
      oninput={(e) => {
        showSuggestions();
        onSearch((e.target as HTMLInputElement).value);
      }}
    />
    {#if $searchingStore}
      <span
        class="absolute right-2.5 top-1/2 -translate-y-1/2 h-3 w-3 animate-spin rounded-full border-2 border-border border-t-primary"
      ></span>
    {/if}
    {#if searchSuggestionsVisible && filteredSuggestions.length}
      <div
        class="fe-search-suggestions absolute top-full left-0 right-0 mt-1 z-50 bg-popover border border-border shadow-lg p-2 grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-2 max-h-[300px] overflow-y-auto"
      >
        {#each filteredSuggestions as suggestion}
          <button
            type="button"
            class="flex items-center justify-between gap-2 px-2.5 py-2 border border-border bg-background text-sm cursor-pointer transition-colors hover:border-primary hover:bg-primary/5"
            data-type={suggestion.type || 'operator'}
            onmousedown={(e) => {
              e.preventDefault();
              applySuggestion(suggestion.value);
            }}
            title={suggestion.type === 'label'
              ? $t('ui.mail.mailbox.search.label')
              : suggestion.type === 'saved'
                ? $t('ui.mail.mailbox.search.saved')
                : $t('ui.mail.mailbox.search.operator')}
          >
            <span class="truncate">{suggestion.label}</span>
          </button>
        {/each}
      </div>
    {/if}
  </div>
{/snippet}

<Tooltip.Provider>
  {#if isActive}
    <div
      class="fe-mailbox-wrapper"
      class:mobile-reader={$mobileReader}
      class:mobile-reader-closing={readerClosing}
    >
      {#if isOffline}
        <!-- The banner sits above the header, so it takes the status-bar inset
             from the header (installed web app on iPhone and iPad; 0 in the
             native apps, which inset the web view). -->
        <div
          class="flex items-center justify-center gap-2 px-4 py-1.5 bg-state-caution/15 border-b border-state-caution/25 text-state-caution text-sm"
          style="padding-top: calc(0.375rem + var(--sai-top, env(safe-area-inset-top, 0px)))"
          role="status"
        >
          <WifiOff class="h-3.5 w-3.5 shrink-0" />
          <span>{$t('sidebar.offline')}</span>
          <button
            type="button"
            class="ml-1 underline hover:no-underline font-medium"
            disabled={checkingConnectivity}
            onclick={async () => {
              checkingConnectivity = true;
              try {
                await checkConnectivity({ force: true });
              } finally {
                checkingConnectivity = false;
              }
            }}
          >
            {checkingConnectivity ? $t('common.checking') : $t('common.retry')}
          </button>
        </div>
      {/if}
      {#if $currentAccount && !nativeShell}
        {@render accountCards()}
      {/if}
      <div
        class="fe-mailbox-topbar flex items-center gap-3 px-4 py-2 bg-muted/50 dark:bg-background"
        class:hidden={nativeShell}
        data-fe-page-header
        data-tauri-drag-region={$titlebarOverlay ? '' : undefined}
        style={isOffline
          ? 'padding-top: 0.5rem'
          : 'padding-top: max(0.5rem, env(safe-area-inset-top, 0px))'}
      >
        <Tooltip.Root>
          <Tooltip.Trigger>
            <button
              class={`inline-flex items-center justify-center h-11 w-11 hover:bg-accent transition-colors ${$sidebarOpen ? 'bg-accent' : ''}`}
              type="button"
              aria-label={$t('actions.toggleSidebar')}
              data-tour="menu"
              onclick={toggleSidebar}
            >
              <span
                class={`inline-flex transition-transform duration-200 ${$sidebarOpen ? 'rotate-90' : ''}`}
              >
                <Menu class="h-4 w-4" />
              </span>
            </button>
          </Tooltip.Trigger>
          <Tooltip.Content side="bottom"><p>{$t('actions.toggleSidebar')}</p></Tooltip.Content>
        </Tooltip.Root>
        <div class="flex items-center gap-3 flex-1">
          <!-- On phones, search lives in the dedicated full-screen overlay (the
               Search tab), so hide this header input to keep the top bar minimal
               and avoid a duplicate search affordance. -->
          {#if !nativeShell}
            {@render searchField()}
          {/if}
          <!-- A fixed slot, kept while idle: shown and hidden, and with its
               percentage changing width, the pill pushed the search box
               around. -->
          {#if showHeaderShortcuts}
            <div
              class="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs text-muted-foreground rounded-full shrink-0 w-[160px] tabular-nums"
              class:invisible={!($syncProgress.active || $indexProgress.active)}
              role="status"
              aria-live="polite"
            >
              <span
                class="h-3 w-3 animate-spin rounded-full border-2 border-border border-t-primary shrink-0"
              ></span>
              {#if $syncProgress.active}
                <span class="truncate max-w-[140px]">
                  {$syncProgress.folder
                    ? $t('ui.mail.mailbox.syncingFolder', { folder: $syncProgress.folder })
                    : $t('sidebar.syncing')}
                </span>
              {:else}
                <span class="truncate max-w-[140px]">
                  {$indexProgress.total > 0
                    ? $t('ui.mail.mailbox.indexingPercent', {
                        percent: Math.round(($indexProgress.current / $indexProgress.total) * 100),
                      })
                    : $t('sidebar.indexing')}
                </span>
              {/if}
            </div>
          {/if}
          <div class="inline-flex items-center gap-2.5 ml-auto shrink-0">
            {#if showHeaderCompose}
              <button
                class="inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                type="button"
                data-tooltip={$withShortcut($t('actions.compose'), 'new-message')}
                data-tooltip-position="bottom"
                aria-label={$t('actions.compose')}
                data-testid="header-compose-button"
                onclick={handleMobileCompose}
              >
                <Pencil class="h-4.5 w-4.5" />
              </button>
            {/if}
            {#if showHeaderShortcuts}
              <div class="inline-flex items-center gap-1.5">
                <button
                  class="inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                  type="button"
                  data-tooltip={accountCapabilities.contacts
                    ? $t('nav.contacts')
                    : $t('nav.contactsNotSetUp')}
                  data-tooltip-position="bottom"
                  aria-label={accountCapabilities.contacts
                    ? $t('nav.contacts')
                    : $t('nav.contactsNotSetUpLabel')}
                  onclick={() => navigate('/contacts')}
                >
                  <BookUser class="h-4.5 w-4.5" />
                </button>
                <button
                  class="inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                  type="button"
                  data-tooltip={accountCapabilities.calendar
                    ? $t('nav.calendar')
                    : $t('nav.calendarNotSetUp')}
                  data-tooltip-position="bottom"
                  aria-label={accountCapabilities.calendar
                    ? $t('nav.calendar')
                    : $t('nav.calendarNotSetUpLabel')}
                  onclick={() => navigate('/calendar')}
                >
                  <CalendarIcon class="h-4.5 w-4.5" />
                </button>
                <button
                  class="inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                  type="button"
                  data-tooltip={accountCapabilities.calendar
                    ? $t('nav.tasks')
                    : $t('nav.tasksNotSetUp')}
                  data-tooltip-position="bottom"
                  aria-label={accountCapabilities.calendar
                    ? $t('nav.tasks')
                    : $t('nav.tasksNotSetUpLabel')}
                  onclick={() => navigate('/tasks')}
                >
                  <ListTodo class="h-4.5 w-4.5" />
                </button>
                <button
                  class="inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                  type="button"
                  data-tooltip={$t('actions.settings')}
                  data-tooltip-position="bottom"
                  aria-label={$t('actions.settings')}
                  onclick={() => navigate('/mailbox/settings')}
                >
                  <SettingsIcon class="h-4.5 w-4.5" />
                </button>
                <LanguagePicker
                  class="inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                  tooltipPosition="bottom"
                  side="bottom"
                  testId="header-language"
                />
                <button
                  class="inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                  type="button"
                  data-tooltip={isDarkMode ? $t('nav.lightMode') : $t('nav.darkMode')}
                  data-tooltip-position="bottom"
                  aria-label={isDarkMode ? $t('nav.switchToLight') : $t('nav.switchToDark')}
                  onclick={toggleTheme}
                >
                  {#if isDarkMode}
                    <Sun class="h-4.5 w-4.5" />
                  {:else}
                    <Moon class="h-4.5 w-4.5" />
                  {/if}
                </button>
                {#if lockUiVisible}
                  <button
                    class="inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                    type="button"
                    data-tooltip={$t('nav.lockApp')}
                    data-tooltip-position="bottom"
                    aria-label={$t('nav.lockApp')}
                    onclick={() => window.dispatchEvent(new CustomEvent('fe:lock-app'))}
                  >
                    <Lock class="h-4.5 w-4.5" />
                  </button>
                {/if}
              </div>
            {/if}
            <div class="inline-flex items-center gap-2.5">
              {#if !showHeaderShortcuts && lockUiVisible}
                <button
                  class="inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                  type="button"
                  data-tooltip={$t('nav.lockApp')}
                  data-tooltip-position="bottom"
                  aria-label={$t('nav.lockApp')}
                  onclick={() => window.dispatchEvent(new CustomEvent('fe:lock-app'))}
                >
                  <Lock class="h-4.5 w-4.5" />
                </button>
              {/if}
              <button
                class="inline-flex items-center justify-center p-1.5 hover:bg-accent transition-colors"
                type="button"
                data-tooltip={$t('nav.profile')}
                data-tooltip-position="bottom"
                aria-label={$t('nav.profile')}
                onclick={() => navigate('/mailbox/profile')}
              >
                <span
                  class="w-9 h-9 rounded-full flex items-center justify-center bg-muted border border-border text-sm font-semibold overflow-hidden"
                >
                  {#if $profileImageStore}
                    <img src={$profileImageStore} alt={$t('nav.profile')} />
                  {:else if profileInitials}
                    <span class="tracking-wide">{profileInitials}</span>
                  {:else}
                    <User class="h-4.5 w-4.5" />
                  {/if}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <FindBar />
      {#if isTauriDesktop}
        <TabBar />
      {/if}

      {#if isTauriDesktop && $activeTab?.type === 'message'}
        {#key $activeTab.id}
          <MessageTab
            tabId={$activeTab.id}
            messageId={$activeTab.messageId || ''}
            accountEmail={$activeTab.accountEmail || ''}
            folder={$activeTab.folder || ''}
            initialMessage={$activeTab.initialMessage}
            {mailboxView}
          />
        {/key}
      {:else}
        {#if $sidebarOpen}
          <div
            class="fixed inset-0 z-40 bg-black/50 min-[821px]:hidden"
            data-edge-swipe-block="true"
            role="presentation"
            tabindex="-1"
            onclick={toggleSidebar}
            onkeydown={(e) => activateOnKeys(e, toggleSidebar)}
          ></div>
        {/if}

        <div
          class="fe-mailbox-shell"
          class:fe-shell-collapsed={!$sidebarOpen}
          class:mobile-reader={$mobileReader}
          class:fe-layout-productivity={isProductivityLayout}
          class:fe-vertical-resizable={isVerticalDesktop}
          class:fe-split-below={splitBelow}
          class:fe-shell-rails={nativeShell}
          class:fe-shell-account-rail={nativeShell && $sidebarOpen}
          style={shellStyle}
          data-testid="mailbox-shell"
        >
          <!-- Layout preview: the account rail sits at the left edge of
               the shell and the app rail at the right. Both are absolutely
               positioned in the room the shell leaves for them, so the
               grid of sidebar, list and reader is unchanged. Only while the
               mailbox is the page on screen: every other page shows the
               same two rails itself (PageRails), and a second, hidden pair
               would answer to the same names. -->
          {#if nativeShell && $sidebarOpen && isActive}
            <AccountRail
              accounts={$accounts}
              current={$currentAccount}
              unread={accountRailUnread}
              currentName={$profileNameStore}
              currentPhoto={$profileImageStore}
              storage={accountRailStorage}
              {dragRegion}
              unified={$unifiedAvailable
                ? { unread: unifiedUnreadCount, open: $unifiedOpen }
                : undefined}
              onUnified={() =>
                // (open, but about to give way to an account just picked:
                // picking it again keeps it)
                // (with a search on, it goes back to the whole list)
                unifiedOutlivesSwitch() && !$searchActiveStore ? closeUnified() : showUnified()}
              onSwitch={(email) => {
                const account = ($accounts || []).find(
                  (a: { email?: string }) => a?.email === email,
                );
                if (account) mailboxView?.switchAccount?.(account);
              }}
              onAdd={() => mailboxView?.addAccount?.()}
              onSignOut={() => mailboxView?.signOut?.()}
              onProfile={() => navigate('/mailbox/profile')}
              onSettings={() => navigate('/mailbox/settings')}
            />
          {/if}
          <aside
            class="fe-folders"
            class:fe-folders-open={$sidebarOpen}
            bind:this={sidebarRef}
            style={$sidebarOpen ? `width:${sidebarWidth}px;min-width:${sidebarWidth}px` : ''}
            data-testid="mailbox-sidebar"
          >
            {#if dragRegion !== undefined}
              <!-- Room for the traffic lights, and somewhere to drag the
                   window by, where the title bar used to be. -->
              <div class="fe-titlebar-strip" data-tauri-drag-region></div>
            {/if}
            <div>
              <Button
                class="w-full gap-2"
                data-testid="compose-button"
                onclick={() => mailboxView?.composeModal?.open?.()}
              >
                <Pencil class="h-4 w-4" />
                <span>{$t('actions.compose')}</span>
              </Button>
            </div>

            {#if nativeShell}
              <!-- Layout preview: accounts are on the rail to the left, so
                   the sidebar only says which one is on screen. -->
              <div class="fe-sidebar-account" data-testid="sidebar-account">
                {#if $unifiedTree}
                  <!-- All inboxes is of every account, not the one on screen. -->
                  <span class="truncate">{$t('unified.title')}</span>
                  <small data-testid="sidebar-account-list">
                    {$accountsText($unifiedAccounts)}
                  </small>
                {:else}
                  <span class="truncate">{$currentAccount}</span>
                  <small>
                    {accountServiceLabel($currentAccount)}
                  </small>
                {/if}
              </div>
            {/if}
            <div class="relative mb-2 mt-2" data-fe-account>
              <Button
                variant="outline"
                class="w-full justify-between px-3 py-2.5 font-medium h-11 bg-muted/50"
                onclick={() => mailboxView?.toggleAccountMenu?.()}
              >
                <span
                  class="overflow-hidden text-ellipsis whitespace-nowrap max-w-[calc(100%-24px)]"
                >
                  {$currentAccount}
                </span>
                <ChevronDown class="ml-2 h-4 w-4 opacity-50" />
              </Button>
              {#if $accountMenuOpen}
                <div
                  class="fixed inset-0 z-40"
                  onclick={() => mailboxView?.toggleAccountMenu?.()}
                  onkeydown={(e) => {
                    if (e.key === 'Escape') mailboxView?.toggleAccountMenu?.();
                  }}
                  role="presentation"
                  tabindex="-1"
                ></div>
                <div
                  class="fe-account-menu absolute z-50 mt-1 min-w-[160px] max-h-[70vh] overflow-y-auto border border-border bg-popover p-1 shadow-md"
                  style="min-width: 100%; width: 100%; left: 0; right: auto"
                >
                  {#if $unifiedAvailable}
                    <!-- Above the accounts, as on the account rail. -->
                    <button
                      type="button"
                      class={`flex items-center w-full px-3 py-2 text-sm transition-colors ${$unifiedOpen ? 'bg-accent text-accent-foreground' : 'hover:bg-accent'}`}
                      aria-pressed={$unifiedOpen}
                      data-testid="account-menu-unified"
                      onclick={() => {
                        mailboxView?.toggleAccountMenu?.();
                        showUnified();
                      }}
                    >
                      <Mails class="h-4.5 w-4.5 mr-2 shrink-0" />
                      <span>{$t('unified.title')}</span>
                      {#if unifiedUnreadCount > 0}
                        <span
                          class="ml-auto text-xs font-semibold tabular-nums"
                          aria-label={$t('sidebar.unreadCount', { count: unifiedUnreadCount })}
                          data-testid="account-menu-unified-badge"
                        >
                          {unifiedUnreadCount > 99 ? '99+' : unifiedUnreadCount}
                        </span>
                      {/if}
                    </button>
                    <div class="my-1 h-px bg-border"></div>
                  {/if}
                  {#if $accounts.length > 1}
                    <div
                      style="
                  padding: 8px 12px;
                  font-size: calc(11px * var(--fe-text-scale, 1));
                  font-weight: 600;
                  text-transform: uppercase;
                  color: var(--color-text-secondary);
                  opacity: 0.7;
                "
                    >
                      {$t('nav.accounts')}
                    </div>
                    {#each $accounts as acct}
                      <button
                        type="button"
                        class={`flex items-center w-full px-3 py-2 text-sm transition-colors ${acct.email === $currentAccount ? 'bg-accent text-accent-foreground cursor-default' : 'hover:bg-accent'}`}
                        disabled={acct.email === $currentAccount}
                        onclick={() => mailboxView?.switchAccount?.(acct)}
                        onmousedown={middleDown}
                        onauxclick={(e) =>
                          canOpenTabs &&
                          middleClick(e, () =>
                            openTargetInNewTab({ account: acct.email, folder: 'INBOX' }),
                          )}
                      >
                        <span class="truncate">{acct.email}</span>
                        {#if acct.email === $currentAccount}
                          <Check class="ml-auto h-4 w-4 shrink-0" />
                        {/if}
                      </button>
                    {/each}
                    <div class="my-1 h-px bg-border"></div>
                  {/if}
                  {#if nativeShell}
                    <!-- Layout preview: the top bar that held this is gone. -->
                    <button
                      type="button"
                      class="flex items-center w-full px-3 py-2 text-sm transition-colors hover:bg-accent"
                      data-testid="account-menu-theme"
                      onclick={toggleTheme}
                    >
                      {#if isDarkMode}
                        <Sun class="h-4.5 w-4.5 mr-2 shrink-0" />
                        <span>{$t('nav.lightMode')}</span>
                      {:else}
                        <Moon class="h-4.5 w-4.5 mr-2 shrink-0" />
                        <span>{$t('nav.darkMode')}</span>
                      {/if}
                    </button>
                    <button
                      type="button"
                      class="flex items-center w-full px-3 py-2 text-sm transition-colors hover:bg-accent"
                      data-testid="account-menu-profile"
                      onclick={() => {
                        mailboxView?.toggleAccountMenu?.();
                        navigate('/mailbox/profile');
                      }}
                    >
                      <User class="h-4.5 w-4.5 mr-2 shrink-0" />
                      <span>{$t('nav.profile')}</span>
                    </button>
                    {#if lockUiVisible}
                      <button
                        type="button"
                        class="flex items-center w-full px-3 py-2 text-sm transition-colors hover:bg-accent"
                        onclick={() => window.dispatchEvent(new CustomEvent('fe:lock-app'))}
                      >
                        <Lock class="h-4.5 w-4.5 mr-2 shrink-0" />
                        <span>{$t('nav.lockApp')}</span>
                      </button>
                    {/if}
                    <div class="my-1 h-px bg-border"></div>
                  {/if}
                  <button
                    type="button"
                    class="flex items-center w-full px-3 py-2 text-sm transition-colors hover:bg-accent"
                    onclick={() => mailboxView?.addAccount?.()}
                  >
                    <Plus class="h-4.5 w-4.5 mr-2 shrink-0" />
                    <span>{$t('nav.addAccount')}</span>
                  </button>
                  <div class="my-1 h-px bg-border"></div>
                  <button
                    type="button"
                    class="flex items-center w-full px-3 py-2 text-sm transition-colors text-destructive hover:bg-destructive/10"
                    onclick={() => mailboxView?.signOut?.()}
                  >
                    <LogOut class="h-4.5 w-4.5 mr-2" />
                    <span>
                      {$t('ui.mail.mailbox.signOutAccount', { account: $currentAccount })}
                    </span>
                  </button>
                </div>
              {/if}
            </div>

            <div class="flex-1 overflow-y-auto">
              {#if $unifiedTree}
                {@render unifiedSidebar()}
              {:else}
                {#if nativeShell}
                  <!-- Layout preview: the folder list gets a heading, and New
                     folder is the + on it, as in a desktop sidebar. -->
                  <div class="fe-sidebar-heading">
                    <span>{$t('sidebar.folders')}</span>
                    <button
                      type="button"
                      aria-label={$t('sidebar.newFolder')}
                      data-tooltip={$t('sidebar.newFolder')}
                      data-tooltip-position="left"
                      data-testid="sidebar-new-folder"
                      onclick={handleCreateRootFolder}
                    >
                      <Plus class="h-3.5 w-3.5" />
                    </button>
                  </div>
                {/if}
                <ul
                  class="space-y-0.5 p-2"
                  data-testid="folder-list"
                  role="tree"
                  aria-label={$t('sidebar.folders')}
                >
                  {#each visibleFolders as folder}
                    <li
                      role="treeitem"
                      aria-selected={!outboxSelected && $selectedFolder === folder.path}
                      aria-expanded={hasChildren(folder)
                        ? $expandedFolders.has(folder.path)
                        : undefined}
                      aria-level={(folder.level || 0) + 1}
                      class={`relative transition-colors ${!outboxSelected && $selectedFolder === folder.path ? 'bg-accent ring-1 ring-border' : ''}`}
                      class:has-children={hasChildren(folder)}
                      class:fe-drag-over={dragOverFolder === folder.path}
                      data-drop-label={$t('ui.mail.mailbox.dropToMove')}
                      data-testid="folder-item"
                      data-folder-path={folder.path}
                      oncontextmenu={(e) => handleFolderContextMenu(e, folder)}
                      onmousedown={middleDown}
                      onauxclick={(e) =>
                        canOpenTabs && middleClick(e, () => openFolderInNewTab(folder))}
                      ondragenter={(e) => handleFolderDragEnter(e, folder)}
                      ondragover={(e) => handleFolderDragOver(e, folder)}
                      ondragleave={(e) => handleFolderDragLeave(e, folder)}
                      ondrop={(e) => handleFolderDrop(e, folder)}
                    >
                      <button
                        type="button"
                        class={`flex items-center justify-between w-full px-3 py-2 text-sm transition-colors ${!outboxSelected && $selectedFolder === folder.path ? 'text-fg-link font-medium' : 'hover:bg-accent'}`}
                        onclick={(e) => {
                          // macOS sends Control-click as contextmenu and then a
                          // click. The menu is already open; don't also switch
                          // folders underneath it.
                          if (e.ctrlKey) return;
                          handleSelectFolder(folder.path);
                        }}
                        onkeydown={(e) => activateOnKeys(e, () => handleSelectFolder(folder.path))}
                      >
                        <span
                          class={`flex items-center gap-1.5 min-w-0 flex-1 ${(folder.level || 0) > 0 ? 'border-l border-border pl-1.5' : ''}`}
                          style={`${(folder.level || 0) > 0 ? `margin-left: ${folder.level! * 6}px` : ''}`}
                        >
                          <!-- Chevron for expand/collapse -->
                          {#if hasChildren(folder)}
                            <button
                              type="button"
                              class="hover:bg-accent transition-colors shrink-0"
                              onclick={(e) => {
                                e.stopPropagation();
                                toggleFolderExpansion(folder.path);
                              }}
                              aria-label={$expandedFolders.has(folder.path)
                                ? $t('common.collapse')
                                : $t('common.expand')}
                            >
                              <ChevronRight
                                class={`h-3.5 w-3.5 transition-transform ${$expandedFolders.has(folder.path) ? 'rotate-90' : ''}`}
                              />
                            </button>
                          {/if}

                          <svelte:component
                            this={getFolderIcon(folder)}
                            class="h-5 w-5 text-fg-link shrink-0"
                          />
                          <span class="truncate text-sm">{folderDisplayName(folder, $locale)}</span>
                        </span>

                        {#if folder.count}
                          <span
                            class="fe-folder-count inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-primary/10 text-fg-link"
                            data-tooltip={$t('sidebar.unreadCount', { count: folder.count })}
                            data-tooltip-position="left"
                          >
                            {folder.count}
                          </span>
                          <!-- Outside the badge, so the badge text stays the bare count. -->
                          <span class="sr-only">{$t('sidebar.unread')}</span>
                        {/if}
                      </button>
                    </li>
                  {/each}

                  <!-- Starred: every starred message, whatever folder it is in
                     (the search "is:starred in:all"). Left out where the
                     server lists a Starred folder of its own, as Gmail does. -->
                  {#if !hasStarredFolder}
                    <li
                      class={`relative transition-colors ${showingStarred ? 'bg-accent ring-1 ring-border' : ''}`}
                    >
                      <button
                        type="button"
                        class={`flex items-center justify-between w-full px-3 py-2 text-sm transition-colors ${showingStarred ? 'text-fg-link font-medium' : 'hover:bg-accent'}`}
                        aria-current={showingStarred ? 'true' : undefined}
                        data-testid="sidebar-starred"
                        onclick={showStarred}
                        onkeydown={(e) => activateOnKeys(e, showStarred)}
                      >
                        <span class="flex items-center gap-2 min-w-0 flex-1">
                          <Star class="h-5 w-5 text-fg-link shrink-0" />
                          <span class="truncate text-sm">{$t('folders.starred')}</span>
                        </span>
                      </button>
                    </li>
                  {/if}

                  <!-- Outbox virtual folder -->
                  <li
                    class={`relative transition-colors ${outboxSelected ? 'bg-accent ring-1 ring-border' : ''}`}
                  >
                    <button
                      type="button"
                      class={`flex items-center justify-between w-full px-3 py-2 text-sm transition-colors ${outboxSelected ? 'text-fg-link font-medium' : 'hover:bg-accent'}`}
                      onclick={selectOutbox}
                      onkeydown={(e) => activateOnKeys(e, selectOutbox)}
                    >
                      <span class="flex items-center gap-2 min-w-0 flex-1">
                        <!-- Sent already uses the paper plane. In the preview
                           the outbox, mail waiting to go, gets a clock. -->
                        {#if layoutPreview}
                          <Clock class="h-5 w-5 text-fg-link shrink-0" />
                        {:else}
                          <Send class="h-5 w-5 text-fg-link shrink-0" />
                        {/if}
                        <span class="truncate text-sm">{$t('folders.outbox')}</span>
                        {#if $outboxProcessing}
                          <span
                            class="ml-1 h-3 w-3 animate-spin rounded-full border-2 border-border border-t-primary"
                          ></span>
                        {/if}
                      </span>
                      {#if $outboxCount > 0}
                        <span
                          class="fe-folder-count inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-state-caution/10 text-state-caution"
                        >
                          {$outboxCount}
                        </span>
                      {/if}
                    </button>
                  </li>
                </ul>
                {#if nativeShell}
                  <!-- Layout preview: labels are listed under the folders. A
                     click filters the open folder to that label, the same
                     filter the toolbar's label menu sets, so the two always
                     agree. -->
                  <div class="fe-sidebar-heading fe-sidebar-heading-labels">
                    <span>{$t('sidebar.labels')}</span>
                    <button
                      type="button"
                      aria-label={$t('sidebar.newLabel')}
                      data-tooltip={$t('sidebar.newLabel')}
                      data-tooltip-position="left"
                      data-testid="sidebar-new-label"
                      onclick={openLabelModal}
                    >
                      <Plus class="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <ul
                    class="fe-sidebar-labels"
                    aria-label={$t('sidebar.labels')}
                    data-testid="sidebar-labels"
                  >
                    {#each availableLabelsFromStore as label (getLabelId(label))}
                      {@const labelId = getLabelId(label)}
                      {@const active = ($filterByLabel || []).includes(labelId)}
                      <li>
                        <button
                          type="button"
                          class="fe-sidebar-label"
                          aria-pressed={active}
                          onclick={() => toggleFilterByLabel(labelId)}
                        >
                          <span
                            class="fe-label-dot"
                            style={`background:${label.color || 'var(--fg-muted)'}`}
                          ></span>
                          <span class="truncate">{label.name || label.label || label.value}</span>
                        </button>
                        <button
                          type="button"
                          class="fe-sidebar-label-edit"
                          aria-label={$t('ui.mail.mailbox.editLabelNamed', {
                            name: label.name || labelId,
                          })}
                          data-tooltip={$t('sidebar.editLabel')}
                          data-tooltip-position="left"
                          onclick={() => openEditLabelModal(label)}
                        >
                          <Pencil class="h-3.5 w-3.5" />
                        </button>
                      </li>
                    {/each}
                  </ul>
                {/if}
              {/if}
            </div>

            {#if firstSyncShown}
              <!-- A large folder's first sync takes a while; until it is done,
                   older mail is not in the list or in search. -->
              <div
                class="mx-3 mb-2 mt-auto rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
                role="status"
                aria-live="polite"
                data-testid="first-sync"
              >
                <div class="flex items-center gap-2 font-medium text-foreground">
                  <span
                    class="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-border border-t-primary"
                    aria-hidden="true"
                  ></span>
                  <span class="truncate">
                    {$t('ui.mail.mailbox.syncingFolder', { folder: $syncProgress.folder })}
                  </span>
                  <span class="ml-auto tabular-nums text-muted-foreground">
                    {firstSyncPercent}%
                  </span>
                </div>
                <div class="mt-1.5 h-1 overflow-hidden rounded-full bg-border" aria-hidden="true">
                  <div
                    class="h-full rounded-full bg-primary transition-[width] duration-500"
                    style={`width: ${firstSyncPercent}%`}
                  ></div>
                </div>
                <p class="mt-1.5 tabular-nums text-muted-foreground">
                  {$t('ui.late2.mailbox.syncProgress', {
                    current: $syncProgress.current.toLocaleString(),
                    total: $syncProgress.total.toLocaleString(),
                  })}
                </p>
                <p class="text-muted-foreground">{$t('sidebar.searchScope')}</p>
              </div>
            {/if}
            <!-- Collapsible sidebar bottom -->
            <div
              class="p-3 border-t border-border"
              class:mt-auto={!firstSyncShown}
              data-fe-sidebar-more
            >
              <button
                type="button"
                class="flex items-center justify-between gap-2 w-full px-3 py-2 text-sm text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                onclick={toggleSidebarBottom}
                title={sidebarBottomCollapsed
                  ? $t('sidebar.expandTools')
                  : $t('sidebar.collapseTools')}
                aria-expanded={!sidebarBottomCollapsed}
              >
                <span class="flex items-center gap-2">
                  <MoreHorizontal class="h-4 w-4" />
                  <span>{$t('common.more')}</span>
                </span>
                <ChevronDown
                  class={`h-3 w-3 transition-transform ${sidebarBottomCollapsed ? '-rotate-90' : ''}`}
                />
              </button>
              {#if !sidebarBottomCollapsed}
                <div class="flex flex-col gap-1 mt-2">
                  <button
                    type="button"
                    class="flex items-center gap-2 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                    onclick={handleCreateRootFolder}
                    title={$t('sidebar.createFolder')}
                  >
                    <FolderPlus class="h-4 w-4" />
                    <span>{$t('sidebar.newFolderTitle')}</span>
                  </button>
                  <button
                    type="button"
                    data-fe-nav-dup
                    class="flex items-center gap-2 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                    onclick={() => {
                      closeDrawer();
                      navigate('/contacts');
                    }}
                  >
                    <BookUser class="h-4 w-4" />
                    <span>{$t('nav.contacts')}</span>
                  </button>
                  <button
                    type="button"
                    data-fe-nav-dup
                    class="flex items-center gap-2 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                    onclick={() => {
                      closeDrawer();
                      navigate('/calendar');
                    }}
                  >
                    <CalendarIcon class="h-4 w-4" />
                    <span>{$t('nav.calendar')}</span>
                  </button>
                  <button
                    type="button"
                    data-fe-nav-dup
                    class="flex items-center gap-2 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                    onclick={() => {
                      closeDrawer();
                      navigate('/tasks');
                    }}
                  >
                    <ListTodo class="h-4 w-4" />
                    <span>{$t('nav.tasks')}</span>
                  </button>
                  <button
                    type="button"
                    data-fe-nav-dup
                    class="flex items-center gap-2 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                    onclick={() => {
                      closeDrawer();
                      navigate('/mailbox/settings');
                    }}
                  >
                    <SettingsIcon class="h-4 w-4" />
                    <span>{$t('actions.settings')}</span>
                  </button>
                  {#if lockUiVisible}
                    <button
                      type="button"
                      class="flex items-center gap-2 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                      aria-label={$t('nav.lockApp')}
                      onclick={() => window.dispatchEvent(new CustomEvent('fe:lock-app'))}
                    >
                      <Lock class="h-4 w-4" />
                      <span>{$t('nav.lock')}</span>
                    </button>
                  {/if}
                </div>
              {/if}
            </div>

            {#if $storageTotal > 0 || accountCapabilities.storagePlan}
              <!-- App Store and Google Play builds show the meter without the billing link.
                   A Forward Email account keeps the meter's place while its
                   figures load, so the links above it do not move up and
                   then jump back under the pointer. -->
              <svelte:element
                this={noBillingLink ? 'div' : 'a'}
                href={noBillingLink ? undefined : 'https://forwardemail.net/my-account/billing'}
                target={noBillingLink ? undefined : '_blank'}
                rel={noBillingLink ? undefined : 'noopener noreferrer'}
                class={`block px-3 pb-3 mx-2 mb-2 ${noBillingLink ? '' : 'hover:bg-accent/50 transition-colors'}`}
                title={noBillingLink ? undefined : $t('sidebar.manageBilling')}
                data-testid="sidebar-storage"
                data-nearly-full={storageNearlyFull ? 'true' : undefined}
                class:invisible={!($storageTotal > 0)}
                aria-hidden={$storageTotal > 0 ? undefined : 'true'}
                tabindex={$storageTotal > 0 ? undefined : -1}
              >
                <div class="flex items-center justify-between text-xs text-muted-foreground mb-1">
                  <small>{$t('sidebar.storage')}</small>
                  <small>{storageUsedPercent}%</small>
                </div>
                <div class="h-1.5 w-full bg-secondary rounded-full overflow-hidden">
                  <div
                    class="h-full bg-primary transition-all rounded-full"
                    style={`width:${storageUsedPercent}%`}
                  ></div>
                </div>
                <small class="text-xs text-muted-foreground mt-1">
                  {$t('ui.settings.storage.usedOfTotal', {
                    used: formatStorage($storageUsed),
                    total: formatStorage($storageTotal),
                  })}
                </small>
              </svelte:element>
            {/if}
          </aside>
          <!-- Sidebar resize handle: centred on the sidebar's right edge, as
               the handle beside the reader is on its line. Beside the
               sidebar and not inside it, where the half over the edge was
               cut off (the sidebar scrolls); placed by the sidebar's width,
               it takes no column of the grid. -->
          {#if $sidebarOpen}
            <button
              type="button"
              class="fe-sidebar-resizer"
              class:fe-sidebar-resizer-active={isSidebarResizing}
              style={`inset-inline-start:${(nativeShell ? 64 : 0) + sidebarWidth - 6.5}px`}
              onmousedown={startSidebarResize}
              onkeydown={handleSidebarResizerKeydown}
              aria-label={$t('sidebar.resize')}
              title={$t('sidebar.dragResize')}
              tabindex="0"
            ></button>
          {/if}

          <section
            class="fe-messages"
            class:mobile-reader-active={$mobileReader}
            bind:this={messagesPaneEl}
            inert={$mobileReader && viewportWidth <= DRAWER_MAX_WIDTH}
            data-testid="message-list-pane"
            data-unified={$unifiedOpen ? '' : undefined}
          >
            {#if nativeShell}
              <!-- Layout preview: the list's own header band replaces the top
                   bar. Sidebar toggle, search, and compose while the sidebar
                   (and its Compose button) is closed. -->
              {#if !searchInTitleRow}
                <!-- Plain classes, not :has() in the CSS: a :has() rule made
                     the browser restyle the whole page on every list change. -->
                <div
                  class="fe-list-band"
                  class:fe-list-band-toggle={!listToolbarVisible}
                  data-testid="list-band"
                  data-tauri-drag-region={dragRegion}
                >
                  {#if !listToolbarVisible}
                    {@render sidebarToggle()}
                  {/if}
                  {@render searchField()}
                  {@render bandEnd()}
                </div>
              {/if}
              {@render accountCards()}
            {/if}
            <!-- The toolbar goes away only once the list has settled as empty
                 (showEmptyState). Tied to the list's length, it vanished for
                 any moment the list was empty while loading, as on an account
                 switch, and left nothing on screen at all. -->
            {#if listToolbarVisible}
              <div
                class="fe-list-toolbar flex items-center gap-3 px-4 py-2 border-b border-border bg-muted/30 relative z-40 overflow-visible"
                class:fe-list-toolbar-search={searchInTitleRow}
                data-tauri-drag-region={dragRegion}
              >
                {#if nativeShell}
                  <!-- Layout preview: the sidebar toggle leads the title row. -->
                  {@render sidebarToggle()}
                {/if}
                <div class="fe-list-actions flex items-center gap-1 overflow-visible">
                  <!-- Rendered while the list is still empty, disabled, so
                       the buttons after it do not shift right when rows
                       arrive. -->
                  {#if !outboxSelected}
                    {@const listHasRows =
                      $filteredConversations.length > 0 || $filteredMessages.length > 0}
                    {@const allSelected =
                      ($threadingEnabled ? $filteredConversations : $filteredMessages).length > 0 &&
                      selectedIdSet.size >=
                        ($threadingEnabled ? $filteredConversations : $filteredMessages).length &&
                      ($threadingEnabled ? $filteredConversations : $filteredMessages).every(
                        (item) => selectedIdSet.has(selectionIdOf(item)),
                      )}
                    <button
                      class={`fe-list-action inline-flex items-center justify-center h-11 w-11 transition-colors disabled:opacity-40 disabled:pointer-events-none ${allSelected ? 'bg-accent text-fg-link' : selectionMode ? 'bg-accent/50 text-accent-foreground' : 'hover:bg-accent hover:text-accent-foreground'}`}
                      type="button"
                      disabled={!listHasRows}
                      data-tooltip={selectedIdSet.size
                        ? $t('list.deselectAll')
                        : $t('list.selectAll')}
                      data-tooltip-position="bottom"
                      aria-label={selectedIdSet.size
                        ? $t('list.deselectAll')
                        : $t('list.selectAll')}
                      aria-pressed={allSelected}
                      data-testid="select-all"
                      onclick={() =>
                        selectAllVisible(
                          $threadingEnabled ? $filteredConversations : $filteredMessages,
                        )}
                    >
                      <CheckSquare class="h-5 w-5" />
                    </button>
                  {/if}
                  <button
                    class="fe-list-action inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                    type="button"
                    data-tooltip={$withShortcut($t('actions.refresh'), 'refresh')}
                    data-tooltip-position="bottom"
                    aria-label={$t('actions.refresh')}
                    onclick={handleRefreshClick}
                  >
                    <RefreshCw class={`h-5 w-5 ${refreshAnimating ? 'animate-spin' : ''}`} />
                  </button>
                  {#if !isMobile}
                    <ViewMenu
                      {listStyle}
                      {readerPane}
                      onListStyle={setListStyle}
                      onReaderPane={setReaderPane}
                      buttonClass="fe-list-action inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                    />
                  {/if}
                  <div class="relative" data-sort-toggle>
                    <button
                      class="fe-list-action inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                      type="button"
                      aria-label={$t('list.sort')}
                      aria-expanded={sortMenuOpen}
                      data-tooltip={$t('ui.late2.mailbox.sortTooltip', {
                        label: getSortLabel($sortOrder),
                      })}
                      data-tooltip-position="bottom"
                      onclick={() => (sortMenuOpen = !sortMenuOpen)}
                    >
                      <ListFilter class="h-5 w-5" />
                    </button>
                    {#if sortMenuOpen}
                      <div
                        class="absolute z-50 mt-1.5 min-w-[220px] border border-border bg-popover p-1 shadow-md right-0"
                        data-sort-dropdown
                      >
                        <div
                          class="px-2 py-1 text-xs font-medium text-muted-foreground uppercase tracking-wider"
                        >
                          {$t('list.sortBy')}
                        </div>
                        {#each SORT_MENU_FIELDS as field}
                          {@const spec = parseSortOrder($sortOrder)}
                          {@const active = spec?.field === field}
                          <button
                            type="button"
                            class={`flex items-center gap-2 w-full px-3 py-2 text-sm transition-colors ${active ? 'bg-accent text-accent-foreground' : 'hover:bg-accent'}`}
                            aria-pressed={active}
                            data-sort-field={field}
                            onclick={() => {
                              sortByField(field);
                              sortMenuOpen = false;
                            }}
                          >
                            <span>{$t(SORT_FIELD_LABELS[field])}</span>
                            {#if active}
                              <span
                                class="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground"
                                data-sort-indicator={spec.desc ? 'descending' : 'ascending'}
                              >
                                {spec.desc ? $t('columns.descending') : $t('columns.ascending')}
                                {#if spec.desc}
                                  <ChevronDown class="h-4 w-4 shrink-0" aria-hidden="true" />
                                {:else}
                                  <ChevronUp class="h-4 w-4 shrink-0" aria-hidden="true" />
                                {/if}
                              </span>
                            {/if}
                          </button>
                        {/each}
                        <div class="my-1 h-px bg-border"></div>
                        <button
                          type="button"
                          class="flex items-center w-full px-3 py-2 text-sm transition-colors hover:bg-accent text-muted-foreground"
                          onclick={() => {
                            setSortOrder('newest');
                            sortMenuOpen = false;
                          }}
                        >
                          {$t('list.resetDefault')}
                        </button>
                      </div>
                    {/if}
                  </div>
                  <div class="relative" data-labels-toggle>
                    <button
                      class="fe-list-action inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                      type="button"
                      aria-label={$t('sidebar.labels')}
                      aria-expanded={labelMenuOpen}
                      data-tooltip={$t('sidebar.labels')}
                      data-tooltip-position="bottom"
                      onclick={() => (labelMenuOpen = !labelMenuOpen)}
                    >
                      <Tag class="h-5 w-5" />
                    </button>
                    {#if labelMenuOpen}
                      <div
                        class="absolute z-50 mt-1.5 min-w-[160px] border border-border bg-popover p-1 shadow-md right-0"
                        data-labels-dropdown
                      >
                        <div
                          class="px-2 py-1 text-xs font-medium text-muted-foreground uppercase tracking-wider"
                        >
                          {$t('list.applyLabel')}
                        </div>
                        {#if !availableLabelsFromStore.length}
                          <div class="px-3 py-2 text-sm text-muted-foreground">
                            {$t('list.noLabels')}
                          </div>
                        {/if}
                        {#each availableLabelsFromStore as label}
                          {#if label}
                            <button
                              type="button"
                              class={`flex items-center gap-2 w-full px-3 py-2 text-sm transition-colors ${labelState(label) === 'all' ? 'bg-accent text-accent-foreground' : 'hover:bg-accent'}`}
                              aria-pressed={labelState(label) === 'all'}
                              data-state={labelState(label)}
                              onclick={() => applyLabelToTargets(label)}
                            >
                              <span
                                class="w-2.5 h-2.5 rounded-full shrink-0"
                                style={`background:${label.color || 'var(--fg-muted)'}`}
                              ></span>
                              <span class="flex-1 text-left">
                                {label.name || label.label || label.value}
                              </span>
                              {#if labelState(label) === 'partial'}
                                <span class="text-muted-foreground">•</span>
                              {:else if labelState(label) === 'all'}
                                <Check class="h-4 w-4 shrink-0" />
                              {/if}
                            </button>
                          {/if}
                        {/each}
                        <div class="my-1 h-px bg-border"></div>
                        <button
                          type="button"
                          class="flex items-center gap-2 w-full px-3 py-2 text-sm transition-colors hover:bg-accent text-muted-foreground"
                          onclick={openLabelModal}
                        >
                          <span
                            class="w-2.5 h-2.5 rounded-full shrink-0"
                            style={`background:${labelFormColor || labelPalette[0]}`}
                          ></span>
                          <span>{$t('sidebar.createLabel')}</span>
                        </button>
                      </div>
                    {/if}
                  </div>
                  <div class="relative" data-filters-toggle>
                    <button
                      class="fe-list-action inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                      type="button"
                      aria-label={$t('actions.filters')}
                      aria-expanded={$showFiltersStore}
                      data-tooltip={filterLabel}
                      data-tooltip-position="bottom"
                      onclick={toggleFilters}
                    >
                      <Filter class="h-5 w-5" />
                    </button>
                    {#if $showFiltersStore}
                      <div
                        class="absolute z-50 mt-1.5 min-w-[160px] border border-border bg-popover p-1 shadow-md right-0"
                        data-filters-dropdown
                      >
                        <button
                          type="button"
                          class={`flex items-center w-full px-3 py-2 text-sm transition-colors ${$unreadOnly ? 'bg-accent text-accent-foreground' : 'hover:bg-accent'}`}
                          aria-pressed={$unreadOnly}
                          onclick={() => setUnreadOnly(!$unreadOnly)}
                        >
                          <span>{$t('filters.unreadOnly')}</span>
                          {#if $unreadOnly}<Check class="ml-auto h-4 w-4 shrink-0" />{/if}
                        </button>
                        <button
                          type="button"
                          class={`flex items-center w-full px-3 py-2 text-sm transition-colors ${$hasAttachmentsOnly ? 'bg-accent text-accent-foreground' : 'hover:bg-accent'}`}
                          aria-pressed={$hasAttachmentsOnly}
                          onclick={() => setHasAttachmentsOnly(!$hasAttachmentsOnly)}
                        >
                          <span>{$t('filters.withAttachments')}</span>
                          {#if $hasAttachmentsOnly}<Check class="ml-auto h-4 w-4 shrink-0" />{/if}
                        </button>
                        <button
                          type="button"
                          data-testid="filter-starred"
                          class={`flex items-center w-full px-3 py-2 text-sm transition-colors ${$starredOnly ? 'bg-accent text-accent-foreground' : 'hover:bg-accent'}`}
                          aria-pressed={$starredOnly}
                          onclick={() => starredOnly.set(!$starredOnly)}
                        >
                          <span>{$t('folders.starred')}</span>
                          {#if $starredOnly}<Check class="ml-auto h-4 w-4 shrink-0" />{/if}
                        </button>
                        {#if availableLabelsFromStore && availableLabelsFromStore.length > 0}
                          <div class="my-1 h-px bg-border"></div>
                          <div
                            class="px-2 py-1 text-xs font-medium text-muted-foreground uppercase tracking-wider"
                          >
                            {$t('list.filterByLabel')}
                          </div>
                          {#each availableLabelsFromStore as label}
                            {#if label}
                              <button
                                type="button"
                                class={`flex items-center gap-2 w-full px-3 py-2 text-sm transition-colors ${($filterByLabel || []).includes(getLabelId(label)) ? 'bg-accent text-accent-foreground' : 'hover:bg-accent'}`}
                                aria-pressed={($filterByLabel || []).includes(getLabelId(label))}
                                onclick={() => toggleFilterByLabel(getLabelId(label))}
                              >
                                <span
                                  class="w-2.5 h-2.5 rounded-full shrink-0"
                                  style={`background:${label.color || 'var(--fg-muted)'}`}
                                ></span>
                                <span class="flex-1 text-left">
                                  {label.name || label.label || label.value}
                                </span>
                                {#if ($filterByLabel || []).includes(getLabelId(label))}<Check
                                    class="h-4 w-4 shrink-0"
                                  />{/if}
                              </button>
                            {/if}
                          {/each}
                        {/if}
                        <div class="my-1 h-px bg-border"></div>
                        <button
                          type="button"
                          data-testid="toggle-conversations"
                          class="flex items-center w-full px-3 py-2 text-sm transition-colors hover:bg-accent"
                          aria-pressed={$threadingEnabled}
                          onclick={toggleThreading}
                        >
                          <span>{$t('list.groupConversations')}</span>
                          {#if $threadingEnabled}<Check class="ml-auto h-4 w-4 shrink-0" />{/if}
                        </button>
                        <div class="my-1 h-px bg-border"></div>
                        <button
                          type="button"
                          class="flex items-center w-full px-3 py-2 text-sm transition-colors hover:bg-accent text-muted-foreground"
                          onclick={() => {
                            setUnreadOnly(false);
                            setHasAttachmentsOnly(false);
                            starredOnly.set(false);
                            filterByLabel.set([]);
                            closeFilters();
                          }}
                        >
                          {$t('actions.clearFilters')}
                        </button>
                      </div>
                    {/if}
                  </div>
                </div>
                <span
                  class="fe-list-title text-sm font-medium text-muted-foreground"
                  data-testid="list-title"
                  data-tauri-drag-region={dragRegion}
                >
                  {outboxSelected
                    ? $t('folders.outbox')
                    : $unifiedOpen
                      ? $t('unified.title')
                      : layoutPreview
                        ? selectedFolderLabel
                        : $selectedFolder}{#if listTitleCount}
                    <span
                      class="text-xs text-muted-foreground/60 ml-1"
                      data-testid={$unifiedOpen ? 'unified-summary' : undefined}
                    >
                      {listTitleCount}
                    </span>
                  {/if}
                </span>
                {#if $unifiedOpen}
                  <!-- Back to the inbox of the account on screen. -->
                  <button
                    type="button"
                    class="fe-list-action ml-1 inline-flex h-7 w-7 shrink-0 items-center justify-center text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                    aria-label={$t('ui.mail.unified.closeAndShow', { account: $currentAccount })}
                    data-tooltip={$t('common.close')}
                    data-tooltip-position="bottom"
                    data-testid="unified-close"
                    onclick={() => closeUnified()}
                  >
                    <X class="h-4 w-4" />
                  </button>
                {/if}
                {#if aiCatchUpAvailable}
                  <button
                    type="button"
                    class="ml-2 inline-flex h-7 shrink-0 items-center gap-1 px-2 text-xs font-medium text-fg-link hover:bg-accent {aiCatchUpOpen
                      ? 'bg-accent'
                      : ''}"
                    aria-pressed={aiCatchUpOpen}
                    title={$t('ui.late2.mailbox.catchMeUp')}
                    onclick={() => (aiCatchUpOpen = !aiCatchUpOpen)}
                    data-testid="ai-catch-up-button"
                  >
                    <Sparkles class="h-3.5 w-3.5" />
                    <span class="fe-catch-up-label">{$t('ui.late2.mailbox.catchMeUp')}</span>
                  </button>
                {/if}
                {#if searchInTitleRow}
                  <div class="fe-list-search" data-testid="list-title-search">
                    {@render searchField()}
                    {@render bandEnd()}
                  </div>
                {/if}
              </div>
            {/if}

            {#if aiCatchUpAvailable && aiCatchUpOpen}
              <AiCatchUp
                account={$currentAccount || Local.get('email') || ''}
                loadRows={loadCatchUpRows}
                onClose={() => (aiCatchUpOpen = false)}
              />
            {/if}

            {#if $unifiedOpen}
              <UnifiedInbox onSettings={() => navigate('/mailbox/settings#general')} />
            {/if}

            {#if selectedFolderRetention.effectiveDays && !outboxSelected && !$unifiedOpen}
              <div
                class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-2"
                data-testid="retention-notice"
              >
                <span class="text-xs text-muted-foreground">{selectedFolderRetention.text}</span>
                <button
                  type="button"
                  class="text-xs font-medium text-destructive hover:underline disabled:opacity-50"
                  disabled={emptyingFolder || !selectedFolderObject}
                  onclick={() => promptEmptyFolder(selectedFolderObject)}
                >
                  {emptyingFolder ? $t('list.emptying') : $t('list.emptyNow')}
                </button>
              </div>
            {/if}

            {#if isMobile && activeSearchQuery && !mobileSearchOpen && !outboxSelected}
              <!-- Phone: the search the list is showing. A tap on it opens
                   the search screen again with the query, to change it. -->
              <div
                class="flex shrink-0 items-center gap-1 border-b border-border bg-muted/40 ps-2 pe-1"
                data-testid="mobile-search-bar"
              >
                <button
                  type="button"
                  class="flex h-11 min-w-0 flex-1 items-center gap-2 px-2 text-start text-sm"
                  aria-label={$t('ui.searchUx.editQuery', { query: activeSearchQuery })}
                  data-testid="mobile-search-bar-query"
                  onclick={openMobileSearch}
                >
                  <Search class="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span class="truncate" dir="auto">{activeSearchQuery}</span>
                </button>
                <button
                  type="button"
                  class="inline-flex h-11 w-11 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground active:bg-accent"
                  aria-label={$t('ui.searchUx.clear')}
                  data-testid="mobile-search-bar-clear"
                  onclick={clearSearch}
                >
                  <X class="h-4 w-4" />
                </button>
              </div>
            {/if}

            <!-- The bulk-action bar stays in the page and is shown or hidden,
                 so checking the first message or clearing the last one adds
                 and removes no nodes (see utils/deferred-store.ts on WebKit
                 and synchronous node removal). -->
            <div
              class={`${$selectedConversationIds?.length ? 'flex' : 'hidden'} items-center gap-2 px-4 py-1.5 bg-muted/50 sticky top-0 z-30`}
              data-testid="bulk-actions"
            >
              <div
                class="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium bg-primary text-primary-foreground"
              >
                <span>{selectedMessageCount}</span>
              </div>
              <div class="flex items-center gap-1 flex-wrap">
                <button
                  class={bulkButton}
                  type="button"
                  aria-label={$t('list.clearSelection')}
                  data-tooltip={$t('list.clearSelection')}
                  data-tooltip-position="bottom"
                  onclick={clearSelection}
                >
                  <X class={bulkIcon} />
                </button>
                {#if !matchesFolderKey( $listFolder, ['ARCHIVE'] ) && !listIsSpamOrJunk && !listIsDraftFolder && !listIsTrashFolder}
                  <button
                    class={bulkButton}
                    type="button"
                    aria-label={$t('bulk.archiveSelected')}
                    data-tooltip={$withShortcut($t('bulk.archiveSelected'), 'archive')}
                    data-tooltip-position="bottom"
                    onclick={bulkArchive}
                  >
                    <Archive class={bulkIcon} />
                  </button>
                {/if}
                {#if !listIsSpamOrJunk && !listIsDraftFolder && !listIsSentFolder && !listIsTrashFolder}
                  <button
                    class={bulkButton}
                    type="button"
                    aria-label={$t('list.reportSpam')}
                    data-tooltip={$withShortcut($t('list.reportSpam'), 'mark-junk')}
                    data-tooltip-position="bottom"
                    onclick={bulkReportSpam}
                  >
                    <ShieldAlert class={bulkIcon} />
                  </button>
                {/if}
                <button
                  class={bulkButton}
                  type="button"
                  aria-label={$t('bulk.deleteSelected')}
                  data-tooltip={$withShortcut($t('bulk.deleteSelected'), 'delete')}
                  data-tooltip-position="bottom"
                  onclick={() => bulkDelete()}
                >
                  <Trash2 class={bulkIcon} />
                </button>
                {#if !isMobile}
                  <!-- Mark read/unread are hidden on mobile so the bulk bar
                         stays on a single row instead of wrapping to two. -->
                  <button
                    class={bulkButton}
                    type="button"
                    aria-label={$t('list.markSelectedRead')}
                    data-tooltip={$withShortcut($t('list.markSelectedRead'), 'toggle-read')}
                    data-tooltip-position="bottom"
                    onclick={bulkMarkAsRead}
                  >
                    <MailOpen class={bulkIcon} />
                  </button>
                  <button
                    class={bulkButton}
                    type="button"
                    aria-label={$t('list.markSelectedUnread')}
                    data-tooltip={$withShortcut($t('list.markSelectedUnread'), 'toggle-read')}
                    data-tooltip-position="bottom"
                    onclick={bulkMarkAsUnread}
                  >
                    <MailIcon class={bulkIcon} />
                  </button>
                {/if}
                {#if canReviewSelected}
                  <button
                    class={bulkButton}
                    type="button"
                    aria-label={$t('ui.mail.mailbox.ai.review.action')}
                    data-tooltip={$t('ui.mail.mailbox.ai.review.action')}
                    data-tooltip-position="bottom"
                    data-testid="bulk-ai-review"
                    onclick={bulkDraftForReview}
                  >
                    <Sparkles class={bulkIcon} />
                  </button>
                {/if}
                <div class="relative" data-bulk-move>
                  <button
                    class={bulkButton}
                    type="button"
                    aria-label={$t('bulk.moveSelected')}
                    data-tooltip={$t('bulk.moveSelected')}
                    data-tooltip-position="bottom"
                    onclick={() => {
                      bulkLabelOpen = false;
                      bulkMoreOpen = false;
                      if (bulkMoveOpen?.update) {
                        bulkMoveOpen.update((v) => !v);
                      } else if (mailboxView?.toggleBulkMove) {
                        mailboxView.toggleBulkMove();
                      }
                    }}
                  >
                    <FolderInput class={bulkIcon} />
                  </button>
                  {#if $bulkMoveOpen}
                    <div
                      class="absolute right-0 z-50 mt-1 min-w-[160px] max-h-[300px] overflow-y-auto border border-border bg-popover p-1 shadow-md"
                    >
                      {#each $unifiedOpen ? moveFoldersIn(getSelectedMessagesFromConversations()) : availableMoveTargetsFromStore.length ? availableMoveTargetsFromStore : $availableMoveTargets as folder}
                        <button
                          type="button"
                          class="flex items-center w-full px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer"
                          data-testid="bulk-move-target"
                          onclick={() => bulkMoveTo(folder.target ?? folder.path)}
                        >
                          {folder.path || folder.name}
                        </button>
                      {/each}
                    </div>
                  {/if}
                </div>
              </div>
            </div>

            <div
              class="fe-message-list-wrapper relative flex-1 min-h-0 overflow-y-auto"
              class:overflow-x-auto={tableView}
              class:fe-touch-list={touchPrimary}
              data-selecting={selectionMode ? '' : undefined}
              bind:this={messageListWrapper}
            >
              {#if outboxSelected}
                <!-- Outbox View -->
                <div class="flex flex-col">
                  {#if outboxItems.length === 0}
                    <div
                      class="flex flex-col items-center justify-center py-12 text-center text-muted-foreground"
                    >
                      <p>{$t('outbox.empty')}</p>
                      <small>{$t('outbox.emptyHint')}</small>
                    </div>
                  {:else}
                    <ul class="fe-row-list divide-y divide-border">
                      {#each outboxItems as item (item.id)}
                        <li
                          class={`relative ${item.status === 'failed' ? 'bg-destructive/10' : ''} ${item.status === 'sending' ? 'opacity-70' : ''}`}
                        >
                          <div class="flex items-start gap-3 p-3 transition-colors">
                            <div class="text-xs">
                              {#if item.status === 'pending'}
                                <span
                                  class="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-state-caution/10 text-state-caution"
                                  title={$t('messages.pending')}
                                >
                                  {$t('outbox.queued')}
                                </span>
                              {:else if item.status === 'scheduled'}
                                <span
                                  class="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-primary/10 text-fg-link"
                                  title={$t('outbox.scheduled')}
                                >
                                  {formatScheduledTime(item.sendAt)}
                                </span>
                              {:else if item.status === 'sending'}
                                <span
                                  class="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-primary/10 text-fg-link animate-pulse"
                                  title={$t('outbox.sending')}
                                >
                                  {$t('outbox.sendingNow')}
                                </span>
                              {:else if item.status === 'sent'}
                                <span
                                  class="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-state-success/10 text-state-success"
                                  title={$t('outbox.sent')}
                                >
                                  {$t('outbox.sent')}
                                </span>
                              {:else if item.status === 'failed'}
                                <span
                                  class="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-destructive/10 text-destructive"
                                  title={$t('outbox.failed')}
                                >
                                  {$t('outbox.failed')}
                                </span>
                              {/if}
                            </div>
                            <button
                              type="button"
                              class="flex-1 min-w-0 flex flex-col gap-1 text-left"
                              data-testid="outbox-item"
                              onclick={() => selectOutboxItem(item)}
                            >
                              <div class="flex items-center gap-1.5">
                                <span class="font-medium truncate">
                                  {item.emailData?.subject || $t('messages.noSubject')}
                                </span>
                              </div>
                              <div class="flex items-center gap-1.5 text-sm">
                                <span class="text-muted-foreground truncate">
                                  {$t('ui.mail.mailbox.toName', {
                                    name: (item.emailData?.to || []).slice(0, 5).join(', '),
                                  })}{#if (item.emailData?.to || []).length > 5}, {$t(
                                      'ui.mail.compose.moreRecipients',
                                      { count: (item.emailData?.to || []).length - 5 },
                                    )}{/if}
                                </span>
                              </div>
                              {#if item.lastError}
                                <div class="text-xs text-destructive">
                                  <small>{outboxErrorText(item.lastError)}</small>
                                </div>
                              {/if}
                            </button>
                            <div class="flex items-center gap-2 shrink-0">
                              <span class="text-xs text-muted-foreground whitespace-nowrap">
                                {formatCompactDate(item.createdAt)}
                              </span>
                              {#if item.retryCount > 0}
                                <small class="text-muted-foreground">
                                  {$t('ui.mail.mailbox.outbox.retries', { count: item.retryCount })}
                                </small>
                              {/if}
                            </div>
                            <div class="flex items-center gap-2 mt-2">
                              {#if item.status !== 'sending'}
                                <button
                                  class="inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                                  type="button"
                                  title={item.status === 'scheduled'
                                    ? $t('common.cancel')
                                    : $t('actions.delete')}
                                  onclick={(e) => {
                                    e.stopPropagation();
                                    handleDeleteOutbox(item);
                                  }}
                                >
                                  <Trash2 class="h-4.5 w-4.5" />
                                </button>
                              {/if}
                            </div>
                          </div>
                        </li>
                      {/each}
                    </ul>
                  {/if}
                </div>
              {:else}
                {#if tableView}
                  <!-- Inside the scrolling list, kept at its top, so its
                       columns line up with the rows' whatever the scrollbar. -->
                  <div class="sticky top-0 z-20 bg-background" style:min-width={`${tableWidth}px`}>
                    <MessageTableHeader
                      columns={tableColumns}
                      sortOrder={$sortOrder}
                      onSort={sortByField}
                      onColumnsChange={setTableColumns}
                    />
                  </div>
                {/if}
                <div
                  class="fe-row-list divide-y divide-border"
                  data-table-view={tableView ? '' : undefined}
                  style:min-width={tableView ? `${tableWidth}px` : undefined}
                  aria-busy={$loading}
                  ontouchstart={handlePullStart}
                  ontouchmove={handlePullMove}
                  ontouchend={handlePullEnd}
                  ontouchcancel={handlePullCancel}
                  style={pullDistance > 0 || pullSettling
                    ? `transform: translateY(${pullDistance}px); transition: ${isPulling ? 'none' : 'transform 0.3s ease-out'};`
                    : undefined}
                >
                  <!-- The transform is set only while pulling: on a list of
                       hundreds of rows a constant one made the whole list one
                       compositing layer in WebKit, its memory held for as long
                       as the list was on screen. -->
                  {#if pullDistance > 0 || isRefreshing}
                    <div
                      class={`flex items-center justify-center gap-2 py-3 text-muted-foreground ${pullDistance > 60 ? 'text-fg-link' : ''} ${isRefreshing ? 'text-fg-link' : ''}`}
                      role="status"
                      aria-live="polite"
                      aria-atomic="true"
                      style="opacity: {isRefreshing
                        ? 1
                        : Math.min(pullDistance / 60, 1)}; margin-top: {isRefreshing ? 0 : -44}px"
                    >
                      <div
                        class={`h-5 w-5 ${isRefreshing ? 'animate-spin' : ''}`}
                        style={!isRefreshing
                          ? `transform: rotate(${Math.min(pullDistance / 60, 1) * 180}deg); transition: transform 0.1s ease-out`
                          : ''}
                      >
                        <svg
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          class="h-5 w-5"
                        >
                          <line x1="12" y1="5" x2="12" y2="19" />
                          <polyline points="19 12 12 19 5 12" />
                        </svg>
                      </div>
                      <span>
                        {isRefreshing
                          ? $t('ui.mail.mailbox.pull.refreshing')
                          : pullDistance > 60
                            ? $t('ui.mail.mailbox.pull.release')
                            : $t('ui.mail.mailbox.pull.pull')}
                      </span>
                    </div>
                  {/if}
                  {#if $threadingEnabled}
                    {@const convList = $filteredConversations}
                    <!-- Specification §6: the message list is a listbox whose
                         options carry aria-selected. The li is presentational so
                         the option role sits on the element that actually holds
                         focus and the click handler. -->
                    <div
                      class="fe-row-list divide-y divide-border"
                      role="listbox"
                      aria-label={$t('list.conversations')}
                      aria-multiselectable="true"
                      bind:this={rowListEl}
                      style={rowListStyle}
                    >
                      {#each drawn(convList) as conv (conv.id)}
                        <!-- Per-row state, so a tap, a swipe or a checked
                             message re-renders the rows it changes and not all
                             of them: the swipe values are read only by the row
                             being swiped. -->
                        {@const isChecked = selectedIdSet.has(conv.id)}
                        {@const isSwiped = swipeItemId === conv.id}
                        {@const isOpen = activeConvId === conv.id}
                        {@const rowSwipeDistance = isSwiped ? swipeDistance : 0}
                        {@const rowSwiping = isSwiped && swiping}
                        <!-- Only the row being swiped gets a transform. An
                             inline transform and transition on every row made
                             each one its own render layer in WebKit, up to a
                             thousand of them in a long list. -->
                        {@const rowSwipeStyle = isSwiped
                          ? `transform: translateX(${swipeDistance}px); will-change: transform; transition: ${swiping && !swipeAnimating ? 'none' : 'transform 0.25s cubic-bezier(0.25, 0.46, 0.45, 0.94)'};`
                          : undefined}
                        <div
                          role="presentation"
                          class={`fe-msg-row relative cursor-pointer hover:bg-accent/50 transition-colors ${isSwiped ? 'overflow-hidden' : ''} ${isOpen || isChecked ? 'msg-active' : ''}`}
                          oncontextmenu={(e) => openContextMenu(e, conv)}
                          onmousedown={middleDown}
                          onauxclick={(e) => middleClick(e, () => openRowInNewTab(conv))}
                          ondblclick={(e) => {
                            const message = conv?.messages?.[conv.messages.length - 1];
                            if (isDraftMessage(message || conv)) {
                              e.preventDefault();
                              e.stopPropagation();
                              openDraftFromMessage(message || conv);
                            }
                          }}
                        >
                          {#if rowSwipeDistance !== 0}
                            <!--
                              Gmail-style underlay: a full-bleed colored layer
                              behind the whole row, with the action pinned to
                              the edge being revealed - left for archive
                              (swipe right), right for delete (swipe left).
                              The old version was a small badge anchored
                              right-0 for BOTH directions, so an archive swipe
                              slid the row away from its own indicator. The
                              icon scales up as the 80px trigger threshold is
                              crossed, in step with the haptic tick.
                            -->
                            <div
                              class={`absolute inset-0 flex items-center ${
                                swipeDistance > 0
                                  ? 'justify-start bg-state-success text-fg-inverse'
                                  : 'justify-end bg-destructive text-destructive-foreground'
                              }`}
                            >
                              <div
                                class={`flex items-center gap-2 px-6 transition-all duration-150 ${
                                  Math.abs(swipeDistance) > 80
                                    ? 'scale-100 opacity-100'
                                    : 'scale-75 opacity-70'
                                }`}
                              >
                                {#if swipeDistance > 0}
                                  <svg
                                    class="h-5 w-5 shrink-0"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="currentColor"
                                    stroke-width="2"
                                  >
                                    <path d="M21 8v13H3V8M1 3h22v5H1zM10 12h4" />
                                  </svg>
                                  <span class="text-sm font-medium">{$t('actions.archive')}</span>
                                {:else}
                                  <span class="text-sm font-medium">{$t('actions.delete')}</span>
                                  <svg
                                    class="h-5 w-5 shrink-0"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="currentColor"
                                    stroke-width="2"
                                  >
                                    <path
                                      d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"
                                    />
                                  </svg>
                                {/if}
                              </div>
                            </div>
                          {/if}
                          <div
                            class={`flex items-center gap-3 cursor-pointer ${isMobile ? 'px-4' : 'px-3'} ${rowSwiping ? 'user-select-none' : ''} ${!isMobile ? 'cursor-grab active:cursor-grabbing' : ''}`}
                            data-conversation-row
                            class:fe-row-card={layoutPreview && rowCardView && !isMobile}
                            data-testid="message-row"
                            data-message-id={conv.id}
                            data-row-key={conv.id}
                            data-account={$unifiedOpen ? conv.account : undefined}
                            data-latest-message-id={$unifiedOpen
                              ? conv.messages?.[conv.messages.length - 1]?.id
                              : undefined}
                            data-unread={conv.hasUnread || conv.is_unread ? 'true' : 'false'}
                            role="option"
                            aria-selected={isOpen || isChecked}
                            tabindex="0"
                            draggable={!isMobile}
                            onclick={(e) =>
                              handleRowClick(conv, e, $filteredConversations || [], () => {
                                const message = conv?.messages?.[conv.messages.length - 1] || conv;
                                if (isDraftMessage(message || conv)) {
                                  openDraftFromMessage(message || conv);
                                  return;
                                }
                                selectConversation(conv);
                              })}
                            onkeydown={(e) =>
                              activateOnKeys(e, () => {
                                const message = conv?.messages?.[conv.messages.length - 1] || conv;
                                if (isDraftMessage(message || conv)) {
                                  openDraftFromMessage(message || conv);
                                  return;
                                }
                                selectConversation(conv);
                              })}
                            ontouchstart={(e) => handleSwipeStart(e, conv)}
                            ontouchmove={(e) => handleSwipeMove(e, conv)}
                            ontouchend={() => handleSwipeEnd(conv)}
                            ontouchcancel={() => {
                              if (!swipeAnimating) resetSwipe();
                            }}
                            ondragstart={(e) => handleDragStart(e, conv)}
                            ondragend={handleDragEnd}
                            style={rowSwipeStyle}
                          >
                            {#if isMobile}
                              <!-- Mobile: avatar + two-line layout. The
                                   initials and the check are both always in
                                   the row and checking swaps which one shows,
                                   so a selection only changes attributes:
                                   removing nodes on every check is what
                                   WebKit's compositor trips over (see
                                   utils/deferred-store.ts), and select-all did
                                   it for every row at once. -->
                              <button
                                class="relative w-10 h-10 rounded-full flex items-center justify-center shrink-0 text-white text-xs font-semibold"
                                type="button"
                                style="background: {isChecked
                                  ? 'var(--primary)'
                                  : getAvatarColor(getConversationFromDisplay(conv))}"
                                aria-label={isChecked ? $t('common.deselect') : $t('common.select')}
                                onmousedown={preventShiftTextSelection}
                                onclick={(e) =>
                                  handleCheckboxClick(conv, e, $filteredConversations || [])}
                              >
                                <svg
                                  viewBox="0 0 24 24"
                                  class="h-5 w-5"
                                  class:hidden={!isChecked}
                                  fill="none"
                                  stroke-width="3"
                                  stroke-linecap="round"
                                  stroke-linejoin="round"
                                  style="stroke: var(--primary-foreground);"
                                  aria-hidden="true"
                                >
                                  <polyline points="20 6 9 17 4 12" />
                                </svg>
                                <span class:hidden={isChecked}>
                                  {getInitials(getConversationFromDisplay(conv))}
                                </span>
                              </button>
                              <div class="flex-1 min-w-0 flex flex-col gap-0.5">
                                <!-- Line 1: From + Date -->
                                <div class="flex items-center justify-between gap-2">
                                  <div class="flex items-center gap-1.5 min-w-0">
                                    {#if conv.hasUnread || conv.is_unread}
                                      <span
                                        class="w-2 h-2 rounded-full bg-primary shrink-0"
                                        role="img"
                                        aria-label={$t('list.unread')}
                                        data-tooltip={$t('list.unread')}
                                        data-tooltip-position="right"
                                      ></span>
                                    {/if}
                                    <span
                                      class={`truncate text-sm ${conv.hasUnread || conv.is_unread ? 'font-semibold' : ''}`}
                                    >
                                      {@render marked(
                                        listIsSentFolder
                                          ? $t('ui.mail.mailbox.toName', {
                                              name:
                                                getConversationToName(conv) ||
                                                getConversationFromName(conv),
                                            })
                                          : getConversationFromName(conv),
                                        listIsSentFolder ? 'to' : 'from',
                                      )}
                                    </span>
                                    {#if conv.messageCount > 1}
                                      <span
                                        class="text-xs text-muted-foreground shrink-0"
                                        data-tooltip={$t('messages.conversationCount', {
                                          count: conv.messageCount,
                                        })}
                                        data-tooltip-position="right"
                                      >
                                        ({conv.messageCount}<span class="sr-only">
                                          {$t('ui.mail.mailbox.messagesWord')}
                                        </span>)
                                      </span>
                                    {/if}
                                  </div>
                                  <span
                                    class="text-xs text-muted-foreground whitespace-nowrap shrink-0"
                                  >
                                    {formatCompactDate(conv.latestDate || conv.date)}
                                  </span>
                                </div>
                                <!-- Line 2: Subject + Preview + Star -->
                                <div class="flex items-center gap-2">
                                  <div class="flex-1 min-w-0 flex items-baseline gap-1 text-sm">
                                    <span
                                      class={`truncate ${conv.hasUnread || conv.is_unread ? 'font-medium' : 'text-muted-foreground'}`}
                                    >
                                      {@render marked(
                                        conv.displaySubject || conv.subject,
                                        'subject',
                                      )}
                                    </span>
                                    {#if truncatePreview(mailboxView?.getConversationPreview?.(conv) || conv.snippet || '', 60)}
                                      <span class="text-muted-foreground text-xs truncate">
                                        &mdash; {@render marked(
                                          truncatePreview(
                                            mailboxView?.getConversationPreview?.(conv) ||
                                              conv.snippet ||
                                              '',
                                            60,
                                          ),
                                          'snippet',
                                        )}
                                      </span>
                                    {/if}
                                  </div>
                                  {@render accountMark(conv)}
                                  <RowStatusIcons
                                    replied={hasUserReplied(conv)}
                                    attachments={hasAttachments(conv)}
                                    task={rowTaskState(conv)}
                                    starred={isMessageStarred(conv)}
                                    onToggleStar={() => toggleStarConversation(conv)}
                                    plainOff={layoutPreview}
                                    iconClass="h-4 w-4"
                                  />
                                </div>
                                {#if listLabels && Array.isArray(conv.labels) && conv.labels.length > 0}
                                  <!-- Line 3: Labels, as the rows of a wider
                                       window have them. A phone showed none,
                                       so a message had to be opened to see
                                       what a filter had labelled it. -->
                                  <div
                                    class="flex min-w-0 items-center gap-1"
                                    data-testid="row-labels"
                                  >
                                    {#each conv.labels.slice(0, 3) as lbl}
                                      {#if typeof lbl === 'string' && lbl && lbl !== '[]'}
                                        <LabelChip
                                          keyword={lbl}
                                          def={labelMap.get(canonicalizeLabelKeyword(lbl))}
                                        />
                                      {/if}
                                    {/each}
                                    {#if conv.labels.length > 3}
                                      <span
                                        class="text-[length:calc(10px*var(--fe-text-scale,1))] text-muted-foreground"
                                      >
                                        +{conv.labels.length - 3}
                                      </span>
                                    {/if}
                                  </div>
                                {/if}
                              </div>
                            {:else}
                              <!-- Desktop: checkbox shown only in classic view or
                                   while in selection mode. Always in the row and
                                   hidden otherwise, like its two icons, so
                                   entering or leaving selection mode, or checking
                                   a row, adds and removes no nodes (see the
                                   mobile avatar above). -->
                              <button
                                class={`relative w-8 h-8 rounded flex items-center justify-center shrink-0 transition-colors ${isChecked ? 'text-fg-link' : 'text-muted-foreground hover:text-foreground'}`}
                                class:fe-select-box={rowCardView}
                                type="button"
                                aria-label={isChecked ? $t('common.deselect') : $t('common.select')}
                                data-slot="checkbox"
                                onmousedown={preventShiftTextSelection}
                                onclick={(e) =>
                                  handleCheckboxClick(conv, e, $filteredConversations || [])}
                              >
                                {@render rowCheckbox(isChecked)}
                              </button>
                              <!-- In selection mode the list's data-selecting
                                   swaps it for the checkbox (pages/mailbox.css):
                                   one attribute, not a change to every row. -->
                              {#if layoutPreview && rowCardView}
                                <span class="fe-row-avatar" aria-hidden="true">
                                  {getInitials(getConversationFromDisplay(conv))}
                                </span>
                              {/if}
                              {#if tableView}
                                {@render tableCells(conv, true)}
                              {:else if rowCardView}
                                <div class="flex-1 min-w-0 flex flex-col gap-0.5">
                                  <!-- Line 1: Sender (bold, slightly bigger) + icons + Date (right, muted) -->
                                  <div class="flex items-center justify-between gap-2">
                                    <div class="flex items-center gap-1.5 min-w-0 flex-1">
                                      {#if conv.hasUnread || conv.is_unread}
                                        <span
                                          class="w-1.5 h-1.5 rounded-full bg-primary shrink-0"
                                          role="img"
                                          aria-label={$t('list.unread')}
                                          data-tooltip={$t('list.unread')}
                                          data-tooltip-position="right"
                                        ></span>
                                      {/if}
                                      <span
                                        class={`fe-row-sender truncate text-[length:calc(14px*var(--fe-text-scale,1))] ${conv.hasUnread || conv.is_unread ? 'font-bold' : 'font-semibold'}`}
                                      >
                                        {@render marked(
                                          listIsSentFolder
                                            ? $t('ui.mail.mailbox.toName', {
                                                name:
                                                  getConversationToName(conv) ||
                                                  getConversationFromName(conv),
                                              })
                                            : getConversationFromName(conv),
                                          listIsSentFolder ? 'to' : 'from',
                                        )}
                                      </span>
                                      {#if conv.messageCount > 1}
                                        <span
                                          class="text-[length:calc(11px*var(--fe-text-scale,1))] text-muted-foreground shrink-0"
                                          data-tooltip={$t('messages.conversationCount', {
                                            count: conv.messageCount,
                                          })}
                                          data-tooltip-position="right"
                                        >
                                          ({conv.messageCount}<span class="sr-only">
                                            {$t('ui.mail.mailbox.messagesWord')}
                                          </span>)
                                        </span>
                                      {/if}
                                    </div>
                                    <div
                                      class="flex items-center gap-1.5 shrink-0 text-muted-foreground"
                                    >
                                      {@render accountMark(conv)}
                                      <RowStatusIcons
                                        replied={hasUserReplied(conv)}
                                        attachments={hasAttachments(conv)}
                                        task={rowTaskState(conv)}
                                        starred={isMessageStarred(conv)}
                                        onToggleStar={() => toggleStarConversation(conv)}
                                        plainOff={layoutPreview}
                                      />
                                      <span
                                        class="text-[length:calc(11px*var(--fe-text-scale,1))] whitespace-nowrap"
                                      >
                                        {#if conv.latestDate}
                                          {formatCompactDate(conv.latestDate)}
                                        {:else}
                                          {formatCompactDate(conv.date)}
                                        {/if}
                                      </span>
                                    </div>
                                  </div>
                                  <!-- Line 2: Subject -->
                                  <div
                                    class="truncate text-[length:calc(13px*var(--fe-text-scale,1))] {conv.hasUnread ||
                                    conv.is_unread
                                      ? 'font-medium text-foreground'
                                      : 'text-foreground'}"
                                  >
                                    {@render marked(
                                      conv.displaySubject ||
                                        conv.subject ||
                                        $t('ui.late2.mailbox.noSubject'),
                                      'subject',
                                    )}
                                  </div>
                                  <!-- Line 3: Preview (muted, smaller) -->
                                  {#if truncatePreview(mailboxView?.getConversationPreview?.(conv) || conv.snippet || '', 120)}
                                    <div
                                      class="truncate text-[length:calc(12px*var(--fe-text-scale,1))] text-muted-foreground"
                                    >
                                      {@render marked(
                                        truncatePreview(
                                          mailboxView?.getConversationPreview?.(conv) ||
                                            conv.snippet ||
                                            '',
                                          120,
                                        ),
                                        'snippet',
                                      )}
                                    </div>
                                  {/if}
                                  {#if listLabels && Array.isArray(conv.labels) && conv.labels.length > 0}
                                    <!-- Labels row -->
                                    <div class="flex items-center gap-1 mt-0.5">
                                      {#each conv.labels.slice(0, 3) as lbl}
                                        {#if typeof lbl === 'string' && lbl && lbl !== '[]'}
                                          {@const def = labelMap.get(canonicalizeLabelKeyword(lbl))}
                                          <!-- Render the tag even when its definition isn't loaded
                                               (e.g. not yet synced on this client) so persisted
                                               labels never silently vanish; fall back to the keyword. -->
                                          <LabelChip keyword={lbl} {def} />
                                        {/if}
                                      {/each}
                                      {#if conv.labels.length > 3}
                                        <span
                                          class="text-[length:calc(10px*var(--fe-text-scale,1))] text-muted-foreground"
                                        >
                                          +{conv.labels.length - 3}
                                        </span>
                                      {/if}
                                    </div>
                                  {/if}
                                </div>
                              {:else}
                                <!-- Classic single-row layout -->
                                <div
                                  class="fe-row-classic flex-1 min-w-0 flex flex-col gap-0.5 text-[length:calc(13px*var(--fe-text-scale,1))]"
                                >
                                  <!-- Row 1: From | Subject | Date -->
                                  <div class="fe-row-line flex items-center gap-3">
                                    <div
                                      class="w-[30%] min-w-[140px] max-w-[280px] shrink-0 flex items-center gap-1"
                                    >
                                      {#if conv.hasUnread || conv.is_unread}
                                        <span
                                          class="w-1.5 h-1.5 rounded-full bg-primary shrink-0"
                                          role="img"
                                          aria-label={$t('list.unread')}
                                          data-tooltip={$t('list.unread')}
                                          data-tooltip-position="right"
                                        ></span>
                                      {/if}
                                      <span
                                        class={`truncate ${conv.hasUnread || conv.is_unread ? 'font-semibold' : ''}`}
                                      >
                                        {@render marked(
                                          listIsSentFolder
                                            ? $t('ui.mail.mailbox.toName', {
                                                name:
                                                  getConversationToName(conv) ||
                                                  getConversationFromName(conv),
                                              })
                                            : getConversationFromName(conv),
                                          listIsSentFolder ? 'to' : 'from',
                                        )}
                                      </span>
                                      {#if conv.messageCount > 1}
                                        <span
                                          class="text-[length:calc(11px*var(--fe-text-scale,1))] text-muted-foreground shrink-0"
                                          data-tooltip={$t('messages.conversationCount', {
                                            count: conv.messageCount,
                                          })}
                                          data-tooltip-position="right"
                                        >
                                          ({conv.messageCount}<span class="sr-only">
                                            {$t('ui.mail.mailbox.messagesWord')}
                                          </span>)
                                        </span>
                                      {/if}
                                    </div>
                                    <div
                                      class="flex-1 min-w-0 flex items-baseline gap-1 overflow-hidden"
                                    >
                                      <!-- The subject keeps its room; the preview gives way first -->
                                      <span
                                        class={`max-w-full shrink-0 truncate ${conv.hasUnread || conv.is_unread ? 'font-medium' : ''}`}
                                      >
                                        {@render marked(
                                          conv.displaySubject || conv.subject,
                                          'subject',
                                        )}
                                      </span>
                                      {#if truncatePreview(mailboxView?.getConversationPreview?.(conv) || conv.snippet || '', 80)}
                                        <span
                                          class="text-muted-foreground font-normal text-xs truncate"
                                        >
                                          &mdash; {@render marked(
                                            truncatePreview(
                                              mailboxView?.getConversationPreview?.(conv) ||
                                                conv.snippet ||
                                                '',
                                              80,
                                            ),
                                            'snippet',
                                          )}
                                        </span>
                                      {/if}
                                    </div>
                                    <div
                                      class="fe-row-meta flex items-center gap-1.5 shrink-0 text-muted-foreground"
                                    >
                                      {@render accountMark(conv)}
                                      <RowStatusIcons
                                        replied={hasUserReplied(conv)}
                                        attachments={hasAttachments(conv)}
                                        task={rowTaskState(conv)}
                                        starred={isMessageStarred(conv)}
                                        onToggleStar={() => toggleStarConversation(conv)}
                                        plainOff={layoutPreview}
                                      />
                                      <span
                                        class="text-[length:calc(11px*var(--fe-text-scale,1))] whitespace-nowrap"
                                      >
                                        {#if conv.latestDate}
                                          {formatCompactDate(conv.latestDate)}
                                        {:else}
                                          {formatCompactDate(conv.date)}
                                        {/if}
                                      </span>
                                    </div>
                                  </div>
                                  {#if listLabels && Array.isArray(conv.labels) && conv.labels.length > 0}
                                    <!-- Labels row -->
                                    <div class="fe-row-labels flex items-center gap-1">
                                      {#each conv.labels.slice(0, 3) as lbl}
                                        {#if typeof lbl === 'string' && lbl && lbl !== '[]'}
                                          {@const def = labelMap.get(canonicalizeLabelKeyword(lbl))}
                                          <!-- Render the tag even when its definition isn't loaded
                                               (e.g. not yet synced on this client) so persisted
                                               labels never silently vanish; fall back to the keyword. -->
                                          <LabelChip keyword={lbl} {def} />
                                        {/if}
                                      {/each}
                                      {#if conv.labels.length > 3}
                                        <span
                                          class="text-[length:calc(10px*var(--fe-text-scale,1))] text-muted-foreground"
                                        >
                                          +{conv.labels.length - 3}
                                        </span>
                                      {/if}
                                    </div>
                                  {/if}
                                </div>
                              {/if}
                            {/if}
                          </div>
                        </div>
                      {/each}
                    </div>
                  {:else}
                    {@const msgList = $filteredMessages}
                    <!-- Keyed so Svelte moves rows instead of rewriting them in
                         place when the list prepends or reorders. -->
                    <!-- Specification §6: the message list is a listbox. This
                         branch rendered bare articles with no container, so
                         there was nothing to carry the role. -->
                    <div
                      role="listbox"
                      aria-label={$t('list.messages')}
                      aria-multiselectable="true"
                      bind:this={rowListEl}
                      style={rowListStyle}
                    >
                      {#each drawn(msgList) as msg (listKeyOf(msg))}
                        <!-- Per-row state, as in the conversation list. -->
                        {@const isChecked = selectedIdSet.has(selectionIdOf(msg))}
                        {@const isOpen = activeMsgId === msg.id && isOpenAccount(msg)}
                        <article
                          role="presentation"
                          class={`fe-msg-row relative cursor-pointer hover:bg-accent/50 transition-colors ${isOpen || isChecked ? 'msg-active' : ''}`}
                          oncontextmenu={(e) => openContextMenu(e, msg)}
                          onmousedown={middleDown}
                          onauxclick={(e) => middleClick(e, () => openRowInNewTab(msg))}
                          ondblclick={(e) => {
                            if (isDraftMessage(msg)) {
                              e.preventDefault();
                              e.stopPropagation();
                              openDraftFromMessage(msg);
                            }
                          }}
                        >
                          <div
                            class={`flex items-center gap-3 px-3 cursor-pointer ${!isMobile ? 'cursor-grab active:cursor-grabbing' : ''}`}
                            data-conversation-row
                            class:fe-row-card={layoutPreview && rowCardView && !isMobile}
                            data-testid="message-row"
                            data-message-id={msg.id}
                            data-row-key={selectionIdOf(msg)}
                            data-account={$unifiedOpen ? msg.account : undefined}
                            data-latest-message-id={$unifiedOpen ? msg.id : undefined}
                            data-unread={msg.is_unread ? 'true' : 'false'}
                            role="option"
                            aria-selected={isOpen || isChecked}
                            tabindex="0"
                            draggable={!isMobile}
                            onclick={(e) =>
                              handleRowClick(msg, e, $filteredMessages || [], () => {
                                if (isDraftMessage(msg)) {
                                  openDraftFromMessage(msg);
                                  return;
                                }
                                selectMessage(msg);
                              })}
                            onkeydown={(e) =>
                              activateOnKeys(e, () => {
                                if (isDraftMessage(msg)) {
                                  openDraftFromMessage(msg);
                                  return;
                                }
                                selectMessage(msg);
                              })}
                            ondragstart={(e) => handleDragStart(e, msg)}
                            ondragend={handleDragEnd}
                          >
                            <!-- Checkbox shown only in classic view or while in
                                 selection mode; always in the row, hidden
                                 otherwise (see the conversation list). -->
                            <button
                              class={`relative w-8 h-8 rounded flex items-center justify-center shrink-0 transition-colors ${isChecked ? 'text-fg-link' : 'text-muted-foreground hover:text-foreground'}`}
                              class:fe-select-box={rowCardView}
                              type="button"
                              aria-label={isChecked ? $t('common.deselect') : $t('common.select')}
                              data-slot="checkbox"
                              onmousedown={preventShiftTextSelection}
                              onclick={(e) => handleCheckboxClick(msg, e, $filteredMessages || [])}
                            >
                              {@render rowCheckbox(isChecked)}
                            </button>
                            {#if layoutPreview && rowCardView}
                              <span class="fe-row-avatar" aria-hidden="true">
                                {getInitials(getMessageFromName(msg))}
                              </span>
                            {/if}
                            {#if tableView}
                              {@render tableCells(msg, false)}
                            {:else if rowCardView}
                              <div class="flex-1 min-w-0 flex flex-col gap-0.5">
                                <!-- Line 1: Sender (bold, slightly bigger) + icons + Date (right, muted) -->
                                <div class="flex items-center justify-between gap-2">
                                  <div class="flex items-center gap-1.5 min-w-0 flex-1">
                                    {#if msg.is_unread}
                                      <span
                                        class="w-1.5 h-1.5 rounded-full bg-primary shrink-0"
                                        role="img"
                                        aria-label={$t('list.unread')}
                                        data-tooltip={$t('list.unread')}
                                        data-tooltip-position="right"
                                      ></span>
                                    {/if}
                                    <span
                                      class={`fe-row-sender truncate text-[length:calc(14px*var(--fe-text-scale,1))] ${msg.is_unread ? 'font-bold' : 'font-semibold'}`}
                                    >
                                      {@render marked(
                                        listIsSentFolder
                                          ? $t('ui.mail.mailbox.toName', {
                                              name:
                                                getMessageToName(msg) || getMessageFromName(msg),
                                            })
                                          : getMessageFromName(msg),
                                        listIsSentFolder ? 'to' : 'from',
                                      )}
                                    </span>
                                  </div>
                                  <div
                                    class="flex items-center gap-1.5 shrink-0 text-muted-foreground"
                                  >
                                    {@render accountMark(msg)}
                                    <RowStatusIcons
                                      replied={hasAnsweredFlag(msg)}
                                      attachments={hasAttachments(msg)}
                                      task={rowTaskState(msg)}
                                      starred={isMessageStarred(msg)}
                                      onToggleStar={() => toggleStarMessage(msg)}
                                      plainOff={layoutPreview}
                                    />
                                    <span
                                      class="text-[length:calc(11px*var(--fe-text-scale,1))] whitespace-nowrap"
                                    >
                                      {formatCompactDate(msg.date)}
                                    </span>
                                  </div>
                                </div>
                                <!-- Line 2: Subject -->
                                <div
                                  class="truncate text-[length:calc(13px*var(--fe-text-scale,1))] {msg.is_unread
                                    ? 'font-medium text-foreground'
                                    : 'text-foreground'}"
                                >
                                  {@render marked(
                                    msg.subject || $t('ui.late2.mailbox.noSubject'),
                                    'subject',
                                  )}
                                </div>
                                <!-- Line 3: Preview (muted, smaller) -->
                                {#if truncatePreview(msg.snippet || '', 120)}
                                  <div
                                    class="truncate text-[length:calc(12px*var(--fe-text-scale,1))] text-muted-foreground"
                                  >
                                    {@render marked(
                                      truncatePreview(msg.snippet || '', 120),
                                      'snippet',
                                    )}
                                  </div>
                                {/if}
                                {#if listLabels && Array.isArray(msg.labels) && msg.labels.length}
                                  <!-- Labels row -->
                                  <div class="flex items-center gap-1 mt-0.5">
                                    {#each msg.labels.slice(0, 4) as lbl}
                                      {#if typeof lbl === 'string' && lbl && lbl !== '[]'}
                                        <LabelChip
                                          keyword={lbl}
                                          def={labelMap.get(canonicalizeLabelKeyword(lbl))}
                                        />
                                      {/if}
                                    {/each}
                                  </div>
                                {/if}
                              </div>
                            {:else}
                              <!-- Classic single-row layout -->
                              <div
                                class="fe-row-classic flex-1 min-w-0 flex flex-col gap-0.5 text-[length:calc(13px*var(--fe-text-scale,1))]"
                              >
                                <!-- Row 1: From | Subject - Preview | Date -->
                                <div class="fe-row-line flex items-center gap-3">
                                  <div
                                    class="w-[30%] min-w-[140px] max-w-[280px] shrink-0 flex items-center gap-1"
                                  >
                                    {#if msg.is_unread}
                                      <span
                                        class="w-1.5 h-1.5 rounded-full bg-primary shrink-0"
                                        role="img"
                                        aria-label={$t('list.unread')}
                                        data-tooltip={$t('list.unread')}
                                        data-tooltip-position="right"
                                      ></span>
                                    {/if}
                                    <span
                                      class={`truncate ${msg.is_unread ? 'font-semibold' : ''}`}
                                    >
                                      {@render marked(
                                        listIsSentFolder
                                          ? $t('ui.mail.mailbox.toName', {
                                              name:
                                                getMessageToName(msg) || getMessageFromName(msg),
                                            })
                                          : getMessageFromName(msg),
                                        listIsSentFolder ? 'to' : 'from',
                                      )}
                                    </span>
                                  </div>
                                  <div
                                    class="flex-1 min-w-0 flex items-baseline gap-1 overflow-hidden"
                                  >
                                    <!-- The subject keeps its room; the preview gives way first -->
                                    <span
                                      class={`max-w-full shrink-0 truncate ${msg.is_unread ? 'font-medium' : ''}`}
                                    >
                                      {@render marked(msg.subject, 'subject')}
                                    </span>
                                    {#if truncatePreview(msg.snippet || '', 80)}
                                      <span
                                        class="text-muted-foreground font-normal text-xs truncate"
                                      >
                                        &mdash; {@render marked(
                                          truncatePreview(msg.snippet || '', 80),
                                          'snippet',
                                        )}
                                      </span>
                                    {/if}
                                  </div>
                                  <div
                                    class="fe-row-meta flex items-center gap-1.5 shrink-0 text-muted-foreground"
                                  >
                                    {@render accountMark(msg)}
                                    <RowStatusIcons
                                      replied={hasAnsweredFlag(msg)}
                                      attachments={hasAttachments(msg)}
                                      task={rowTaskState(msg)}
                                      starred={isMessageStarred(msg)}
                                      onToggleStar={() => toggleStarMessage(msg)}
                                      plainOff={layoutPreview}
                                    />
                                    <span
                                      class="text-[length:calc(11px*var(--fe-text-scale,1))] whitespace-nowrap"
                                    >
                                      {formatCompactDate(msg.date)}
                                    </span>
                                  </div>
                                </div>
                                {#if listLabels && Array.isArray(msg.labels) && msg.labels.length}
                                  <!-- Row 2: Labels -->
                                  <div class="fe-row-labels flex items-center gap-1">
                                    {#each msg.labels.slice(0, 4) as lbl}
                                      {#if typeof lbl === 'string' && lbl && lbl !== '[]'}
                                        <LabelChip
                                          keyword={lbl}
                                          def={labelMap.get(canonicalizeLabelKeyword(lbl))}
                                        />
                                      {/if}
                                    {/each}
                                  </div>
                                {/if}
                              </div>
                            {/if}
                          </div>
                        </article>
                      {/each}
                    </div>
                  {/if}
                  {#if showListSkeleton}
                    <div class="space-y-0">
                      {#each Array(8) as _, i}
                        <div
                          class="flex items-start gap-3 p-3 border-b border-border animate-pulse"
                        >
                          <div class="w-4 h-4 bg-muted shrink-0"></div>
                          <div class="flex-1 space-y-2">
                            <div class="h-4 bg-muted" style="width: {60 + (i % 3) * 10}%"></div>
                            <div class="h-3 bg-muted" style="width: {40 + (i % 4) * 8}%"></div>
                            <div class="h-3 bg-muted" style="width: {70 + (i % 5) * 5}%"></div>
                          </div>
                          <div class="w-12 h-3 bg-muted rounded shrink-0"></div>
                        </div>
                      {/each}
                    </div>
                  {:else if showEmptyState}
                    <div class="flex flex-col items-center justify-center py-16 text-center">
                      {#if $listError}
                        <h3>{$t('list.loadFailed')}</h3>
                        <p class="text-sm text-muted-foreground">{$listError}</p>
                        <Button class="mt-4" size="sm" onclick={retryListLoad}>
                          {$t('common.retry')}
                        </Button>
                      {:else if $searchActiveStore}
                        <svg
                          class="h-12 w-12 text-muted-foreground mb-4"
                          viewBox="0 0 24 24"
                          aria-hidden="true"
                        >
                          <circle
                            cx="11"
                            cy="11"
                            r="8"
                            stroke="currentColor"
                            fill="none"
                            stroke-width="2"
                          />
                          <line
                            x1="21"
                            y1="21"
                            x2="16.65"
                            y2="16.65"
                            stroke="currentColor"
                            stroke-width="2"
                          />
                        </svg>
                        <h3>{$t('list.noResults')}</h3>
                        <p>{$t('list.noResultsHint')}</p>
                        {#if $unreadOnly || $hasAttachmentsOnly || $starredOnly || ($filterByLabel && $filterByLabel.length)}
                          <button
                            type="button"
                            class="mt-4 px-4 py-2 text-sm font-medium rounded-md border border-border hover:bg-accent hover:text-accent-foreground transition-colors"
                            onclick={() => {
                              setUnreadOnly(false);
                              setHasAttachmentsOnly(false);
                              starredOnly.set(false);
                              filterByLabel.set([]);
                            }}
                          >
                            {$t('actions.clearFilters')}
                          </button>
                        {/if}
                      {:else if $selectedFolder === 'INBOX'}
                        {#if !getStartedVisible}
                          <svg
                            class="h-12 w-12 text-muted-foreground mb-4"
                            viewBox="0 0 24 24"
                            aria-hidden="true"
                          >
                            <path
                              d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
                              stroke="currentColor"
                              fill="none"
                              stroke-width="2"
                            />
                            <line
                              x1="9"
                              y1="13"
                              x2="15"
                              y2="13"
                              stroke="currentColor"
                              stroke-width="2"
                            />
                          </svg>
                          <h3>{$t('list.inboxZero')}</h3>
                          <p>{$t('list.caughtUp')}</p>
                        {:else}
                          <h3 class="mb-4">{$t('list.welcome')}</h3>
                        {/if}
                        <div class="w-full max-w-md px-4 text-left">
                          <GetStartedCard
                            bind:visible={getStartedVisible}
                            onNavigate={(target) => navigate(`/mailbox/settings#${target}`)}
                          />
                        </div>
                      {:else if isDraftFolder($selectedFolder)}
                        <svg
                          class="h-12 w-12 text-muted-foreground mb-4"
                          viewBox="0 0 24 24"
                          aria-hidden="true"
                        >
                          <path
                            d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"
                            stroke="currentColor"
                            fill="none"
                            stroke-width="2"
                          />
                          <path
                            d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"
                            stroke="currentColor"
                            fill="none"
                            stroke-width="2"
                          />
                        </svg>
                        <h3>{$t('list.noDrafts')}</h3>
                        <p>{$t('list.noDraftsHint')}</p>
                      {:else}
                        <svg
                          class="h-12 w-12 text-muted-foreground mb-4"
                          viewBox="0 0 24 24"
                          aria-hidden="true"
                        >
                          <path
                            d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
                            stroke="currentColor"
                            fill="none"
                            stroke-width="2"
                          />
                        </svg>
                        <h3>{$t('list.noMessages')}</h3>
                        <p>{$t('list.emptyFolderHint')}</p>
                      {/if}
                    </div>
                  {/if}
                  {#if isMobile && $loading && (($threadingEnabled && $filteredConversations.length) || (!$threadingEnabled && $filteredMessages.length))}
                    <div class="flex items-center justify-center py-6">
                      <span
                        class="inline-block h-3 w-3 animate-spin rounded-full border-2 border-border border-t-primary"
                        style="margin-right: 8px;"
                      ></span>
                      {$t('list.loadingMore')}
                    </div>
                  {/if}
                  <!-- Sentinel element for infinite scroll -->
                  <div bind:this={infiniteScrollSentinel} class="h-px" style="height: 1px;"></div>
                </div>
              {/if}
            </div>
            {#if listCounts.length}
              <div
                class="flex shrink-0 flex-wrap justify-end gap-x-4 border-t border-border px-3 py-1 text-xs text-muted-foreground"
                role="status"
                data-testid="list-counts"
              >
                {#each listCounts as item (item.id)}
                  <span data-count={item.id}>
                    {item.label}: <span class="tabular-nums text-foreground">{item.count}</span>
                  </span>
                {/each}
              </div>
            {/if}
          </section>

          {#if contextMenuVisible && contextMenuMessage}
            <!-- Backdrop to capture clicks outside context menu -->
            <div
              class="fixed inset-0 z-[99]"
              onpointerdown={closeContextMenu}
              role="presentation"
              tabindex="-1"
            ></div>
            <div
              class={`fixed z-[100] min-w-[200px] border border-border bg-popover p-1 shadow-lg touch-manipulation ${contextMenuFlipX ? 'origin-top-right' : 'origin-top-left'} ${contextMenuFlipY ? 'origin-bottom' : 'origin-top'} ${contextMenuIsMobile ? 'max-h-[70vh] overflow-y-auto overscroll-contain' : ''}`}
              style={`top:${contextMenuY}px; left:${contextMenuX}px;`}
              bind:this={contextMenuEl}
              role="menu"
              tabindex="0"
              data-context-menu
              onpointerdown={(e) => e.stopPropagation()}
              onclick={(e) => e.stopPropagation()}
              onkeydown={(e) => {
                if (e.key === 'Escape') {
                  closeContextMenu();
                }
              }}
            >
              {#if canOpenTabs && !isDraftMessage(contextMenuMessage)}
                <button
                  type="button"
                  class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer"
                  onclick={contextOpenInNewTab}
                  data-testid="context-open-in-new-tab"
                >
                  <ExternalLink class="h-4.5 w-4.5 mr-2" />
                  <span>{$t('actions.openInNewTab')}</span>
                </button>
                <div class="my-1 h-px bg-border"></div>
              {/if}
              <button
                type="button"
                class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer"
                onclick={contextToggleRead}
              >
                <Eye class="h-4.5 w-4.5 mr-2" />
                <span>
                  {contextMenuMessage.is_unread
                    ? $t('reader.markReadTitle')
                    : $t('reader.markUnreadTitle')}
                </span>
              </button>
              <button
                type="button"
                class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer"
                onclick={contextToggleStar}
              >
                {#if isMessageStarred(contextMenuConversation || contextMenuMessage)}
                  <Star class="h-4.5 w-4.5 mr-2 fill-state-starred text-state-starred" />
                {:else}
                  <StarOff class="h-4.5 w-4.5 mr-2" />
                {/if}
                <span>
                  {isMessageStarred(contextMenuConversation || contextMenuMessage)
                    ? $t('reader.unstar')
                    : $t('reader.star')}
                </span>
              </button>
              <div class="my-1 h-px bg-border"></div>
              <button
                type="button"
                class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer"
                onclick={contextReply}
              >
                <Reply class="h-4.5 w-4.5 mr-2" />
                <span>{$t('actions.reply')}</span>
              </button>
              <button
                type="button"
                class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer"
                onclick={contextForward}
              >
                <Forward class="h-4.5 w-4.5 mr-2" />
                <span>{$t('actions.forward')}</span>
              </button>
              {#if canDraftForReview(reviewTarget(contextMenuConversation || contextMenuMessage))}
                <button
                  type="button"
                  class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer"
                  onclick={contextDraftForReview}
                  data-testid="context-ai-review"
                >
                  <Sparkles class="h-4.5 w-4.5 mr-2" />
                  <span>{$t('ui.mail.mailbox.ai.review.action')}</span>
                </button>
              {/if}
              <div class="my-1 h-px bg-border"></div>
              {#if isDraftMessage(contextMenuMessage)}
                <button
                  type="button"
                  class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer"
                  onclick={contextEditDraft}
                >
                  <FileEdit class="h-4.5 w-4.5 mr-2" />
                  <span>{$t('reader.editDraft')}</span>
                </button>
                <div class="my-1 h-px bg-border"></div>
              {/if}
              <button
                type="button"
                class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer"
                onclick={contextArchive}
              >
                <Archive class="h-4.5 w-4.5 mr-2" />
                <span>{$t('actions.archive')}</span>
              </button>
              <button
                type="button"
                class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer"
                onclick={contextDelete}
              >
                <Trash2 class="h-4.5 w-4.5 mr-2" />
                <span>
                  {isTrashFolder(rowFolder(contextMenuMessage))
                    ? $t('contextMenu.permanentDelete')
                    : $t('actions.delete')}
                </span>
              </button>
              {#if !isSpamFolder(rowFolder(contextMenuMessage)) && !isSentFolder(rowFolder(contextMenuMessage)) && !isDraftMessage(contextMenuMessage)}
                <button
                  type="button"
                  class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer"
                  onclick={contextReportSpam}
                >
                  <ShieldAlert class="h-4.5 w-4.5 mr-2" />
                  <span>{$t('list.reportSpam')}</span>
                </button>
              {/if}
              <div class="relative">
                <button
                  type="button"
                  class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  onclick={toggleContextMoveMenu}
                  disabled={!contextSubmenusEnabled}
                  aria-disabled={!contextSubmenusEnabled}
                >
                  <FolderInput class="h-4.5 w-4.5 mr-2" />
                  <span class="flex-1 text-left">{$t('actions.moveTo')}</span>
                  {#if contextSubmenusEnabled}
                    <span aria-hidden="true" class="ml-auto">›</span>
                  {/if}
                </button>
                {#if contextSubmenusEnabled && contextMoveOpen}
                  <div
                    class={contextMenuIsMobile
                      ? 'ml-4 my-1 border-l border-border max-h-[40vh] overflow-y-auto overscroll-contain'
                      : `absolute z-[101] min-w-[160px] border border-border bg-popover p-1 shadow-lg overflow-y-auto ${contextSubmenuFlipX ? 'right-full mr-1' : 'left-full ml-1'} ${contextSubmenuFlipY ? 'bottom-0' : 'top-0'}`}
                    style={contextMenuIsMobile
                      ? ''
                      : `max-height: ${contextSubmenuMaxHeight}px; transform: translateY(${contextSubmenuShiftY}px);`}
                    bind:this={contextMoveSubmenuEl}
                  >
                    {#each $unifiedOpen ? moveFoldersIn(contextTargets()) : availableMoveTargetsFromStore as folder}
                      <button
                        type="button"
                        class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer"
                        onclick={() => contextMoveTo(folder.path)}
                      >
                        <span>{folder.path || folder.name}</span>
                      </button>
                    {/each}
                  </div>
                {/if}
              </div>
              <div class="relative">
                <button
                  type="button"
                  class="flex items-center w-full px-2 py-1.5 text-sm hover:bg-accent cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  onclick={toggleContextLabelMenu}
                  disabled={!contextSubmenusEnabled}
                  aria-disabled={!contextSubmenusEnabled}
                >
                  <Tag class="h-4.5 w-4.5 mr-2" />
                  <span class="flex-1 text-left">{$t('actions.labelAs')}</span>
                  {#if contextSubmenusEnabled}
                    <span aria-hidden="true" class="ml-auto">›</span>
                  {/if}
                </button>
                {#if contextSubmenusEnabled && contextLabelOpen}
                  <div
                    class={contextMenuIsMobile
                      ? 'ml-4 my-1 border-l border-border max-h-[40vh] overflow-y-auto overscroll-contain'
                      : `absolute z-[101] min-w-[160px] border border-border bg-popover p-1 shadow-lg overflow-y-auto ${contextSubmenuFlipX ? 'right-full mr-1' : 'left-full ml-1'} ${contextSubmenuFlipY ? 'bottom-0' : 'top-0'}`}
                    style={contextMenuIsMobile
                      ? ''
                      : `max-height: ${contextSubmenuMaxHeight}px; transform: translateY(${contextSubmenuShiftY}px);`}
                    data-labels-dropdown
                    bind:this={contextLabelSubmenuEl}
                  >
                    {#if !availableLabelsFromStore.length}
                      <div class="px-3 py-2 text-sm text-muted-foreground">
                        {$t('list.noLabels')}
                      </div>
                    {/if}
                    {#each availableLabelsFromStore as label}
                      {#if label}
                        <button
                          type="button"
                          class={`flex items-center gap-2 w-full px-3 py-2 text-sm transition-colors ${contextLabelState(label) === 'all' ? 'bg-accent text-accent-foreground' : 'hover:bg-accent'}`}
                          data-state={contextLabelState(label)}
                          onclick={() =>
                            contextLabel(label.id || label.keyword || label.value || label.name)}
                        >
                          <span
                            class="w-2.5 h-2.5 rounded-full shrink-0"
                            style={`background:${label.color || 'var(--fg-muted)'}`}
                          ></span>
                          <span class="flex-1 text-left">
                            {label.name || label.label || label.value}
                          </span>
                          {#if contextLabelState(label) === 'partial'}
                            <span class="text-muted-foreground">•</span>
                          {:else if contextLabelState(label) === 'all'}
                            <Check class="h-4 w-4 shrink-0" />
                          {/if}
                        </button>
                      {/if}
                    {/each}
                    <div class="my-1 h-px bg-border"></div>
                    <button
                      type="button"
                      class="flex items-center gap-2 w-full px-3 py-2 text-sm transition-colors hover:bg-accent"
                      onclick={() => {
                        openLabelModal();
                        contextLabelOpen = false;
                        closeContextMenu();
                      }}
                    >
                      <span
                        class="w-2.5 h-2.5 rounded-full shrink-0"
                        style={`background:${labelFormColor || labelPalette[0]}`}
                      ></span>
                      <span>{$t('sidebar.newLabel')}</span>
                    </button>
                  </div>
                {/if}
              </div>
            </div>
          {/if}

          {#if isVerticalDesktop}
            <button
              type="button"
              class="fe-vertical-resizer"
              class:fe-vertical-resizer-active={resizingVertical}
              aria-label={$t('list.resizePanes')}
              aria-orientation={splitBelow ? 'horizontal' : 'vertical'}
              data-testid="pane-resizer"
              onmousedown={startVerticalResize}
              onkeydown={(e) => {
                if (splitBelow) {
                  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                    belowSplit = clampVerticalSplit(
                      belowSplit + (e.key === 'ArrowUp' ? -0.02 : 0.02),
                    );
                    saveBelowSplit();
                    e.preventDefault();
                  }
                  return;
                }
                // (mirrored right to left, where the list is on the right)
                if (e.key === (isRtl() ? 'ArrowRight' : 'ArrowLeft')) {
                  verticalSplit = clampVerticalSplit(verticalSplit - 0.02);
                  saveVerticalSplit();
                  e.preventDefault();
                } else if (e.key === (isRtl() ? 'ArrowLeft' : 'ArrowRight')) {
                  verticalSplit = clampVerticalSplit(verticalSplit + 0.02);
                  saveVerticalSplit();
                  e.preventDefault();
                }
              }}
            ></button>
          {/if}

          {#if !isProductivityLayout || $mobileReader}
            <section
              class="fe-reader"
              class:mobile-reader-active={$mobileReader}
              bind:this={readerPaneEl}
              ontouchstart={handleReaderSwipeStart}
              ontouchend={handleReaderSwipeEnd}
              data-testid="reader-pane"
            >
              {#if outboxSelected && selectedOutboxItem}
                <!-- Outbox Item Reader -->
                {#if $mobileReader}
                  <div
                    class="flex items-center gap-2 p-2 border-b border-border"
                    style="padding-top: max(0.5rem, env(safe-area-inset-top, 0px))"
                  >
                    <button
                      class="fe-reader-action inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                      type="button"
                      aria-label={$t('common.back')}
                      onclick={() => {
                        closeReaderFullscreen({ clearSelection: true });
                        selectedOutboxItem = null;
                      }}
                    >
                      <ChevronLeft class="h-5 w-5" />
                    </button>
                  </div>
                {/if}
                <div class="p-4 border-b border-border">
                  <div class="mb-2">
                    <strong class="fe-reader-subject text-lg font-semibold">
                      {selectedOutboxItem.emailData?.subject || $t('messages.noSubject')}
                    </strong>
                  </div>
                  <div class="space-y-1 text-sm">
                    <div class="flex items-start gap-2">
                      <span class="text-muted-foreground shrink-0">{$t('reader.toLabel')}</span>
                      <span class="flex flex-wrap items-center gap-1">
                        <span
                          class="hover:underline cursor-pointer"
                          data-tooltip={$t('common.clickToCopy')}
                          role="button"
                          tabindex="0"
                          onclick={(e) => copyAddressValue(outboxRecipientsList, null, e)}
                          onkeydown={(e) => handleAddressCopyKey(outboxRecipientsList, null, e)}
                        >
                          {displayedOutboxRecipients.join(
                            ', ',
                          )}{#if outboxRecipientsList.length > 5 && !showAllOutboxRecipients}, ...{/if}
                        </span>
                        {#if outboxRecipientsList.length > 5}
                          <button
                            type="button"
                            class="text-xs text-fg-link hover:underline cursor-pointer"
                            onclick={() => (showAllOutboxRecipients = !showAllOutboxRecipients)}
                          >
                            {showAllOutboxRecipients
                              ? $t('ui.mail.mailbox.showLess')
                              : $t('ui.mail.compose.moreRecipients', {
                                  count: remainingOutboxRecipientsCount,
                                })}
                          </button>
                        {/if}
                      </span>
                    </div>
                    <div class="flex items-center gap-2">
                      {formatReaderDate(selectedOutboxItem.createdAt)}
                    </div>
                  </div>
                </div>
                <div class="flex items-center justify-end gap-2 p-3 border-b border-border">
                  <span
                    class={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
                      selectedOutboxItem.status === 'pending'
                        ? 'bg-state-caution/10 text-state-caution'
                        : selectedOutboxItem.status === 'sending'
                          ? 'bg-primary/10 text-fg-link animate-pulse'
                          : selectedOutboxItem.status === 'sent'
                            ? 'bg-state-success/10 text-state-success'
                            : selectedOutboxItem.status === 'failed'
                              ? 'bg-destructive/10 text-destructive'
                              : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    {selectedOutboxItem.status === 'pending'
                      ? $t('outbox.queued')
                      : selectedOutboxItem.status === 'sending'
                        ? $t('outbox.sendingNow')
                        : selectedOutboxItem.status === 'sent'
                          ? $t('outbox.sent')
                          : selectedOutboxItem.status === 'failed'
                            ? $t('outbox.failed')
                            : selectedOutboxItem.status === 'scheduled'
                              ? formatScheduledTime(selectedOutboxItem.sendAt)
                              : selectedOutboxItem.status}
                  </span>
                  {#if selectedOutboxItem.status !== 'sending'}
                    <Tooltip.Root>
                      <Tooltip.Trigger>
                        <button
                          class="fe-reader-action inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                          type="button"
                          aria-label={$t('actions.delete')}
                          onclick={() => handleDeleteOutbox(selectedOutboxItem)}
                        >
                          <Trash2 class="h-4 w-4" />
                        </button>
                      </Tooltip.Trigger>
                      <Tooltip.Content><p>{$t('actions.delete')}</p></Tooltip.Content>
                    </Tooltip.Root>
                  {/if}
                </div>
                {#if selectedOutboxItem.lastError}
                  <div
                    class="flex items-center gap-3 p-3 bg-destructive/10 border border-destructive/20 text-sm text-destructive mx-4 mt-4"
                  >
                    <small class="min-w-0 flex-1">
                      {$t('ui.mail.outbox.error', {
                        message: outboxErrorText(selectedOutboxItem.lastError),
                      })}
                    </small>
                    {#if selectedOutboxItem.status === 'failed'}
                      <Button
                        variant="outline"
                        size="sm"
                        data-testid="outbox-retry"
                        onclick={() => retryFailedOutboxItem(selectedOutboxItem)}
                      >
                        {$t('common.tryAgain')}
                      </Button>
                    {/if}
                  </div>
                {/if}
                <!-- (contain: paint keeps what the message draws inside this box) -->
                <div
                  class="prose prose-sm dark:prose-invert max-w-none min-w-0 break-words wrap-anywhere [overflow-wrap:anywhere] [&_pre]:whitespace-pre-wrap [&_pre]:break-all [&_img]:max-w-full overflow-x-auto [contain:paint]"
                  bind:this={outboxMessageBodyContainer}
                >
                  {#if selectedOutboxItem.emailData?.html}
                    {@html sanitizeOutboxHtml(selectedOutboxItem.emailData.html)}
                  {:else}
                    <div class="whitespace-pre-wrap">
                      {selectedOutboxItem.emailData?.text || ''}
                    </div>
                  {/if}
                </div>
                {#if selectedOutboxItem.emailData?.attachments?.length}
                  <div class="flex flex-wrap gap-2 mt-4 pt-4 border-t border-border">
                    {#each selectedOutboxItem.emailData.attachments as att}
                      <div
                        class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm bg-secondary"
                      >
                        <span>{att.name || att.filename}</span>
                        {#if att.size}<span class="text-xs text-muted-foreground">
                            {formatAttachmentSize(att.size)}
                          </span>{/if}
                      </div>
                    {/each}
                  </div>
                {/if}
              {:else if $selectedMessage}
                <!-- Quick actions (Settings > Appearance > Layout > Customize message view):
                     the top bar in Full Screen, the header row in Classic. -->
                {#snippet menuPrint()}
                  <button
                    type="button"
                    class="fe-print-action w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                    data-testid="reader-menu-print"
                    onclick={() => {
                      actionMenuOpen = false;
                      void printOpenMessage();
                    }}
                  >
                    <Printer class="h-4 w-4" />
                    <span>{$t('common.print')}</span>
                  </button>
                {/snippet}
                {#snippet labelChoices(close: () => void)}
                  {#each availableLabelsFromStore as label}
                    <button
                      type="button"
                      class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer"
                      onclick={() => {
                        mailboxView?.contextLabel?.(
                          $selectedMessage,
                          label.id || label.keyword || label.value || label.name,
                        );
                        close();
                      }}
                    >
                      <span
                        class="w-2.5 h-2.5 rounded-full shrink-0"
                        style={`background:${label.color || 'var(--fg-muted)'}`}
                      ></span>
                      <span>{label.name || label.label || label.value}</span>
                    </button>
                  {/each}
                  <div class="my-1 h-px bg-border"></div>
                  <button
                    type="button"
                    class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer"
                    onclick={() => {
                      openLabelModal();
                      close();
                    }}
                  >
                    <span
                      class="w-2.5 h-2.5 rounded-full shrink-0"
                      style={`background:${labelFormColor || labelPalette[0]}`}
                    ></span>
                    <span>{$t('sidebar.newLabel')}</span>
                  </button>
                {/snippet}
                {#snippet quickActions(big: boolean)}
                  {@const btn = big
                    ? 'fe-reader-action inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent'
                    : 'fe-reader-action inline-flex items-center justify-center h-9 w-9 hover:bg-accent hover:text-accent-foreground'}
                  {@const icon = big ? 'h-5 w-5' : 'h-4 w-4'}
                  {#each readerHeaderActions as action (action)}
                    {#if action === 'reply'}
                      <button
                        class={btn}
                        type="button"
                        data-testid="reader-header-reply"
                        aria-label={isDefaultReplyAll()
                          ? $t('actions.replyAll')
                          : $t('actions.reply')}
                        data-tooltip={isDefaultReplyAll()
                          ? $withShortcut($t('actions.replyAll'), 'reply-all')
                          : $withShortcut($t('actions.reply'), 'reply')}
                        data-tooltip-position="bottom"
                        onclick={() =>
                          isDefaultReplyAll()
                            ? mailboxView?.replyAll?.($selectedMessage)
                            : mailboxView?.replyTo?.($selectedMessage)}
                      >
                        <!-- The icon component, as in the menu: the terminal client
                             draws those and leaves an inline SVG blank. -->
                        <Reply class={icon} />
                        {#if layoutPreview && !big}
                          <span class="fe-reader-reply-label">
                            {isDefaultReplyAll() ? $t('actions.replyAll') : $t('actions.reply')}
                          </span>
                        {/if}
                      </button>
                    {:else if action === 'replyAll'}
                      <button
                        class={btn}
                        type="button"
                        aria-label={$t('reader.replyAll')}
                        data-tooltip={$withShortcut($t('reader.replyAll'), 'reply-all')}
                        data-tooltip-position="bottom"
                        data-testid="reader-header-replyAll"
                        onclick={() => mailboxView?.replyAll?.($selectedMessage)}
                      >
                        <ReplyAll class={icon} />
                      </button>
                    {:else if action === 'forward'}
                      <button
                        class={btn}
                        type="button"
                        aria-label={$t('actions.forward')}
                        data-tooltip={$withShortcut($t('actions.forward'), 'forward')}
                        data-tooltip-position="bottom"
                        data-testid="reader-header-forward"
                        onclick={() => mailboxView?.forwardMessage?.($selectedMessage)}
                      >
                        <Forward class={icon} />
                      </button>
                    {:else if action === 'archive'}
                      <button
                        class={btn}
                        type="button"
                        aria-label={$t('actions.archive')}
                        data-tooltip={$withShortcut($t('actions.archive'), 'archive')}
                        data-tooltip-position="bottom"
                        data-testid="reader-header-archive"
                        onclick={archiveFromReader}
                      >
                        <Archive class={icon} />
                      </button>
                    {:else if action === 'reportSpam'}
                      <button
                        class={btn}
                        type="button"
                        aria-label={$t('list.reportSpam')}
                        data-tooltip={$withShortcut($t('list.reportSpam'), 'mark-junk')}
                        data-tooltip-position="bottom"
                        data-testid="reader-header-reportSpam"
                        onclick={reportSpamFromReader}
                      >
                        <ShieldAlert class={icon} />
                      </button>
                    {:else if action === 'delete'}
                      <button
                        class={btn}
                        type="button"
                        aria-label={readerIsTrashFolder
                          ? $t('contextMenu.permanentDelete')
                          : $t('actions.delete')}
                        data-tooltip={$withShortcut(
                          readerIsTrashFolder
                            ? $t('contextMenu.permanentDelete')
                            : $t('actions.delete'),
                          'delete',
                        )}
                        data-tooltip-position="bottom"
                        data-testid="reader-header-delete"
                        onclick={deleteFromReader}
                      >
                        <Trash2 class={icon} />
                      </button>
                    {:else if action === 'toggleRead'}
                      <button
                        class={btn}
                        type="button"
                        aria-label={$selectedMessage?.is_unread
                          ? $t('actions.markRead')
                          : $t('actions.markUnread')}
                        data-tooltip={$withShortcut(
                          $selectedMessage?.is_unread
                            ? $t('actions.markRead')
                            : $t('actions.markUnread'),
                          'toggle-read',
                        )}
                        data-tooltip-position="bottom"
                        data-testid="reader-header-toggleRead"
                        onclick={() => toggleReadMessage($selectedMessage)}
                      >
                        {#if $selectedMessage?.is_unread}
                          <MailOpen class={icon} />
                        {:else}
                          <MailIcon class={icon} />
                        {/if}
                      </button>
                    {:else if action === 'move'}
                      <div class="relative" data-reader-header-move>
                        <button
                          class={btn}
                          type="button"
                          aria-label={$t('reader.moveTo')}
                          data-tooltip={$t('reader.moveTo')}
                          data-tooltip-position="bottom"
                          data-testid="reader-header-move"
                          aria-haspopup="menu"
                          aria-expanded={readerHeaderMoveOpen}
                          onclick={() => (readerHeaderMoveOpen = !readerHeaderMoveOpen)}
                        >
                          <FolderInput class={icon} />
                        </button>
                        {#if readerHeaderMoveOpen}
                          <div
                            class="fixed inset-0 z-[99]"
                            onpointerdown={() => (readerHeaderMoveOpen = false)}
                            role="presentation"
                            tabindex="-1"
                          ></div>
                          <div class="contents">
                            <!-- Wraps the menu so the block keeps its own last node while
                                 floatingMenu moves the menu to the end of the page. -->
                            <div
                              class="absolute right-0 z-[100] mt-1 min-w-[160px] max-h-[300px] overflow-y-auto border border-border bg-popover p-1 shadow-md touch-manipulation"
                              use:floatingMenu={{ close: () => (readerHeaderMoveOpen = false) }}
                              role="menu"
                              tabindex="-1"
                              onpointerdown={(e) => e.stopPropagation()}
                              onclick={(e) => e.stopPropagation()}
                              onkeydown={(e) => {
                                if (e.key === 'Escape') readerHeaderMoveOpen = false;
                              }}
                            >
                              {#each $unifiedOpen ? moveFoldersIn( [$selectedMessage] ) : availableMoveTargetsFromStore.length ? availableMoveTargetsFromStore : $availableMoveTargets as folder}
                                <button
                                  type="button"
                                  role="menuitem"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer"
                                  onclick={() => {
                                    readerHeaderMoveOpen = false;
                                    moveReaderTo(folder.path);
                                  }}
                                >
                                  {folder.path || folder.name}
                                </button>
                              {/each}
                            </div>
                          </div>
                        {/if}
                      </div>
                    {:else if action === 'star'}
                      <button
                        class={btn}
                        type="button"
                        aria-label={isMessageStarred($selectedMessage)
                          ? $t('reader.unstar')
                          : $t('reader.star')}
                        data-tooltip={$withShortcut(
                          isMessageStarred($selectedMessage)
                            ? $t('reader.unstar')
                            : $t('reader.star'),
                          'star',
                        )}
                        data-tooltip-position="bottom"
                        data-testid="reader-header-star"
                        onclick={() => toggleStarMessage($selectedMessage)}
                      >
                        {#if isMessageStarred($selectedMessage)}
                          <Star class={`${icon} fill-state-starred text-state-starred`} />
                        {:else}
                          <StarOff class={icon} />
                        {/if}
                      </button>
                    {/if}
                  {/each}
                  {#each readerExtraShown as extra (extra.id)}
                    {@const Icon = extra.icon}
                    <div class="relative flex">
                      <button
                        class={btn}
                        type="button"
                        aria-label={extra.label}
                        data-tooltip={extra.label}
                        data-tooltip-position="bottom"
                        data-testid={`reader-header-${extra.id}`}
                        aria-haspopup={extra.id === 'label' ? 'menu' : undefined}
                        aria-expanded={extra.id === 'label' ? readerHeaderLabelOpen : undefined}
                        onclick={(event) =>
                          extra.run
                            ? extra.run(event)
                            : (readerHeaderLabelOpen = !readerHeaderLabelOpen)}
                      >
                        <Icon class={icon} />
                      </button>
                      {#if extra.id === 'label' && readerHeaderLabelOpen}
                        <div
                          class="fixed inset-0 z-[99]"
                          onpointerdown={() => (readerHeaderLabelOpen = false)}
                          role="presentation"
                          tabindex="-1"
                        ></div>
                        <div class="contents">
                          <!-- (wrapped as the Move menu above is) -->
                          <div
                            class="absolute right-0 z-[100] mt-1 min-w-[160px] max-h-[300px] overflow-y-auto border border-border bg-popover p-1 shadow-md touch-manipulation"
                            use:floatingMenu={{ close: () => (readerHeaderLabelOpen = false) }}
                            role="menu"
                            tabindex="-1"
                            onpointerdown={(e) => e.stopPropagation()}
                            onclick={(e) => e.stopPropagation()}
                            onkeydown={(e) => {
                              if (e.key === 'Escape') readerHeaderLabelOpen = false;
                            }}
                          >
                            {@render labelChoices(() => (readerHeaderLabelOpen = false))}
                          </div>
                        </div>
                      {/if}
                    </div>
                  {/each}
                {/snippet}
                {#if readerTopBar}
                  <div
                    class={[
                      'fe-reader-toolbar sticky top-0 z-20 bg-[var(--color-panel)] flex items-center gap-2 p-2 border-b border-border',
                      isMobile && 'fe-reader-toolbar-phone',
                    ]}
                    style="padding-top: max(0.5rem, env(safe-area-inset-top, 0px))"
                    data-testid="reader-toolbar"
                    use:measured={(node) => (readerToolbarWidth = node.clientWidth)}
                  >
                    <button
                      class="fe-reader-action inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                      type="button"
                      data-testid="reader-back"
                      aria-label={$t('actions.backToList')}
                      data-tooltip={$withShortcut($t('common.back'), 'back-to-list')}
                      data-tooltip-position="bottom"
                      onclick={() => closeReaderFullscreen({ clearSelection: true })}
                    >
                      <ChevronLeft class="h-5 w-5" />
                    </button>
                    <!-- On a phone the actions stay on one row: a second row
                         held only the star, under the others. -->
                    <div
                      class={[
                        'flex items-center gap-1',
                        isMobile
                          ? 'fe-reader-toolbar-actions min-w-0 flex-1 flex-nowrap'
                          : 'flex-wrap',
                      ]}
                    >
                      {@render quickActions(true)}
                      {#if canNotSpam}
                        <button
                          class="fe-reader-action inline-flex items-center justify-center h-11 w-11 hover:bg-accent hover:text-accent-foreground active:bg-accent"
                          type="button"
                          aria-label={$t('list.notSpam')}
                          data-tooltip={$withShortcut($t('list.notSpam'), 'mark-not-junk')}
                          data-tooltip-position="bottom"
                          onclick={markNotSpam}
                        >
                          <Inbox class="h-5 w-5" />
                        </button>
                      {/if}
                    </div>
                  </div>
                {/if}
                <!-- With the quick actions beside it, a subject in a narrow
                     pane (the classic split) wrapped a word to a line: there
                     the buttons take a row of their own above it, still at
                     the right, where their menus open. -->
                <!-- Under the toolbar above, this header scrolls away with
                     the message. Pinned to the same edge it slid over the
                     toolbar on a long message, and Archive and Delete could
                     not be reached without scrolling back to the top. Where
                     the actions are in this header itself, it stays. -->
                <div
                  class={[
                    '@container bg-[var(--color-panel)] p-4 border-b border-border',
                    !readerTopBar && 'sticky top-0 z-20',
                  ]}
                  data-testid="reader-header"
                >
                  <div
                    class={[
                      'fe-reader-head flex items-start justify-between gap-4 mb-2',
                      !readerTopBar &&
                        '@max-3xl:flex-col-reverse @max-3xl:items-stretch @max-3xl:gap-2',
                    ]}
                    data-fe-reader-band={layoutPreview && !readerTopBar ? '' : undefined}
                    use:measured={(node) => (readerHeadWidth = node.clientWidth)}
                  >
                    <div class="flex-1 min-w-0">
                      <strong
                        class="fe-reader-subject text-lg font-semibold [overflow-wrap:anywhere]"
                      >
                        {threadSubject || $selectedMessage.subject}
                      </strong>
                      {#if ($selectedMessage.pgpEncrypted && !$pgpLocked) || $selectedMessage.pgpSignature}
                        <span class="ml-2 inline-flex flex-wrap gap-1.5 align-middle">
                          <PgpBadges
                            encrypted={Boolean($selectedMessage.pgpEncrypted && !$pgpLocked)}
                            signed={$selectedMessage.pgpSigned}
                            signature={$selectedMessage.pgpSignature}
                            from={$selectedMessage.from}
                          />
                        </span>
                      {/if}
                      {#if !readerIsSentFolder && !readerIsDraftFolder && readerNodemailer}
                        <span class="ml-1 align-middle">
                          <UnsubscribeButton
                            nodemailer={readerNodemailer}
                            account={accountOfMessage($selectedMessage)}
                            onToast={showToast}
                          />
                        </span>
                      {/if}
                      {#if Array.isArray($selectedMessage.labels) && $selectedMessage.labels.length}
                        <div class="flex flex-wrap gap-1.5 mt-2">
                          {#each $selectedMessage.labels as lbl}
                            {#if typeof lbl === 'string' && lbl && lbl !== '[]'}
                              <LabelChip
                                keyword={lbl}
                                def={labelMap.get(canonicalizeLabelKeyword(lbl))}
                                size="md"
                              />
                            {/if}
                          {/each}
                        </div>
                      {/if}
                    </div>
                    <div
                      class="fe-reader-actions flex items-center gap-2 shrink-0 @max-3xl:flex-wrap @max-3xl:justify-end @max-3xl:gap-1"
                      data-tauri-drag-region={dragRegion}
                    >
                      <div
                        class={[
                          'fe-reader-folder inline-flex items-center px-2.5 py-1 text-xs font-medium bg-muted text-muted-foreground',
                          !readerTopBar && '@max-3xl:mr-auto',
                        ]}
                        use:measured={(node) => (readerFolderWidth = node.offsetWidth)}
                      >
                        {$threadingEnabled && $selectedConversation
                          ? $listFolder || $selectedMessage.folder
                          : $selectedMessage.folder || $selectedFolder}
                      </div>
                      {#if !readerTopBar}
                        {@render quickActions(false)}
                      {/if}
                      {#if readerSummaryOn}
                        <button
                          class="fe-reader-action inline-flex items-center justify-center h-9 w-9 hover:bg-accent hover:text-accent-foreground {aiSummaryOpen
                            ? 'bg-accent'
                            : ''}"
                          type="button"
                          aria-label={$t('ui.late2.mailbox.summarizeWithAi')}
                          aria-pressed={aiSummaryOpen}
                          data-tooltip={$t('ui.late2.mailbox.summarizeWithAi')}
                          onclick={() => (aiSummaryOpen = !aiSummaryOpen)}
                          data-testid="reader-ai-summarize"
                        >
                          <Sparkles class="h-4 w-4" />
                        </button>
                      {/if}
                      <div class="relative" data-action-menu>
                        <button
                          class="fe-reader-action inline-flex items-center justify-center h-9 w-9 hover:bg-accent hover:text-accent-foreground"
                          type="button"
                          aria-label={$t('reader.messageActions')}
                          data-tooltip={$t('reader.messageActions')}
                          data-tooltip-position="bottom"
                          onclick={() => {
                            actionMenuMobile = isMobileViewport();
                            actionMenuOpen = !actionMenuOpen;
                          }}
                        >
                          ⋯
                        </button>
                        {#if actionMenuOpen}
                          <div
                            class="fixed inset-0 z-[99]"
                            onpointerdown={() => (actionMenuOpen = false)}
                            role="presentation"
                            tabindex="-1"
                          ></div>
                          <div class="contents">
                            <!-- Wraps the menu so the block keeps its own last node while
                                 floatingMenu moves the menu to the end of the page. -->
                            <div
                              class={`absolute right-0 z-[100] mt-1 min-w-[180px] border border-border bg-popover p-1 shadow-lg touch-manipulation ${actionMenuMobile ? 'max-h-[70vh] overflow-y-auto overscroll-contain min-w-[220px]' : ''}`}
                              use:floatingMenu={{ close: () => (actionMenuOpen = false) }}
                              data-action-menu
                              role="menu"
                              tabindex="-1"
                              onpointerdown={(e) => e.stopPropagation()}
                              onclick={(e) => e.stopPropagation()}
                              onkeydown={(e) => {
                                if (e.key === 'Escape') actionMenuOpen = false;
                              }}
                            >
                              {#if canReply}
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={() => {
                                    actionMenuOpen = false;
                                    mailboxView?.replyTo?.($selectedMessage);
                                  }}
                                  data-testid="action-menu-reply"
                                >
                                  <Reply class="h-4 w-4" />
                                  <span>{$t('actions.reply')}</span>
                                </button>
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={() => {
                                    actionMenuOpen = false;
                                    mailboxView?.replyAll?.($selectedMessage);
                                  }}
                                >
                                  <ReplyAll class="h-4 w-4" />
                                  <span>{$t('reader.replyAll')}</span>
                                </button>
                                {#if aiAutoDraftOn}
                                  <button
                                    type="button"
                                    class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                    onclick={() => {
                                      actionMenuOpen = false;
                                      aiDraftReply($selectedMessage);
                                    }}
                                    data-testid="action-menu-ai-reply"
                                  >
                                    <Sparkles class="h-4 w-4" />
                                    <span>{$t('ui.mail.mailbox.ai.draftReply')}</span>
                                  </button>
                                  <button
                                    type="button"
                                    class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                    onclick={() => {
                                      actionMenuOpen = false;
                                      aiDraftForReview([$selectedMessage]);
                                    }}
                                    data-testid="action-menu-ai-review"
                                  >
                                    <FileEdit class="h-4 w-4" />
                                    <span>{$t('ui.mail.mailbox.ai.review.action')}</span>
                                  </button>
                                {/if}
                              {/if}
                              {#if canForward}
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={() => {
                                    actionMenuOpen = false;
                                    mailboxView?.forwardMessage?.($selectedMessage);
                                  }}
                                >
                                  <Forward class="h-4 w-4" />
                                  <span>{$t('actions.forward')}</span>
                                </button>
                              {/if}
                              {#if tasksInReader}
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={() => {
                                    actionMenuOpen = false;
                                    addTaskText = '';
                                    addTaskOpen = true;
                                  }}
                                  data-testid="action-menu-add-task"
                                >
                                  <ListTodo class="h-4 w-4" />
                                  <span>
                                    {readerTasks.length
                                      ? $t('ui.mail.tasks.addAnother')
                                      : $t('ui.mail.tasks.add')}
                                  </span>
                                </button>
                              {/if}
                              {#if canEditDraft}
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={() => {
                                    actionMenuOpen = false;
                                    openDraftFromMessage($selectedMessage);
                                  }}
                                >
                                  <FileEdit class="h-4 w-4" />
                                  <span>{$t('reader.editDraft')}</span>
                                </button>
                              {/if}
                              {#if canToggleRead}
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={() => {
                                    actionMenuOpen = false;
                                    toggleReadMessage($selectedMessage);
                                  }}
                                >
                                  <Eye class="h-4 w-4" />
                                  <span>
                                    {$selectedMessage.is_unread
                                      ? $t('reader.markReadTitle')
                                      : $t('reader.markUnreadTitle')}
                                  </span>
                                </button>
                              {/if}
                              <button
                                type="button"
                                class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                onclick={() => {
                                  actionMenuOpen = false;
                                  toggleStarMessage($selectedMessage);
                                }}
                              >
                                {#if isMessageStarred($selectedMessage)}
                                  <Star class="h-4 w-4 fill-state-starred text-state-starred" />
                                {:else}
                                  <StarOff class="h-4 w-4" />
                                {/if}
                                <span>
                                  {isMessageStarred($selectedMessage)
                                    ? $t('reader.unstar')
                                    : $t('reader.star')}
                                </span>
                              </button>
                              {#if showReaderMenuDivider}
                                <div class="my-1 h-px bg-border"></div>
                              {/if}
                              {#if canNotSpam}
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={() => {
                                    actionMenuOpen = false;
                                    markNotSpam();
                                  }}
                                >
                                  <Inbox class="h-4 w-4" />
                                  <span>{$t('list.notSpam')}</span>
                                </button>
                              {/if}
                              {#if canReportSpam}
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={(event) => {
                                    actionMenuOpen = false;
                                    reportSpamFromReader(event);
                                  }}
                                  data-testid="action-menu-report-spam"
                                >
                                  <ShieldAlert class="h-4 w-4" />
                                  <span>{$t('list.reportSpam')}</span>
                                </button>
                              {/if}
                              {#if canReportSpam && normalizeEmail(getActiveMessage()?.from || '')}
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={() => {
                                    actionMenuOpen = false;
                                    blockSenderTarget = getActiveMessage();
                                  }}
                                  data-testid="action-menu-block-sender"
                                >
                                  <UserX class="h-4 w-4" />
                                  <span>{$t('reader.blockSender')}</span>
                                </button>
                              {/if}
                              {#if canArchive}
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={(event) => {
                                    actionMenuOpen = false;
                                    archiveFromReader(event);
                                  }}
                                >
                                  <Archive class="h-4 w-4" />
                                  <span>{$t('actions.archive')}</span>
                                </button>
                              {/if}
                              <button
                                type="button"
                                class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                onclick={(event) => {
                                  actionMenuOpen = false;
                                  deleteFromReader(event);
                                }}
                              >
                                <Trash2 class="h-4 w-4" />
                                <span>{$t('actions.delete')}</span>
                              </button>
                              {#if canDownloadOriginal}
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={() => {
                                    actionMenuOpen = false;
                                    mailboxView?.downloadOriginal?.($selectedMessage);
                                  }}
                                >
                                  <Download class="h-4 w-4" />
                                  <span>{$t('reader.downloadOriginal')}</span>
                                </button>
                              {/if}
                              {#if canViewOriginal}
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={() => {
                                    actionMenuOpen = false;
                                    mailboxView?.viewOriginal?.($selectedMessage);
                                  }}
                                >
                                  <MailSearch class="h-4 w-4" />
                                  <span>{$t('reader.viewOriginal')}</span>
                                </button>
                              {/if}
                              {#if !actionMenuMobile}
                                {@render menuPrint()}
                              {/if}
                              <div class="my-1 h-px bg-border"></div>
                              <div class="relative" bind:this={readerMoveBtnEl}>
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={(e) => {
                                    e.stopPropagation();
                                    if (!actionMenuMobile && !readerMoveOpen && readerMoveBtnEl) {
                                      const rect = readerMoveBtnEl.getBoundingClientRect();
                                      const spaceRight = window.innerWidth - rect.right;
                                      readerMoveMenuFlip = spaceRight < 180;
                                    }
                                    readerMoveOpen = !readerMoveOpen;
                                  }}
                                >
                                  <FolderInput class="h-4 w-4" />
                                  <span class="flex-1 text-left">{$t('actions.moveTo')}</span>
                                  <ChevronRight
                                    class={`h-4 w-4 transition-transform ${actionMenuMobile ? (readerMoveOpen ? 'rotate-90' : '') : readerMoveMenuFlip ? 'rotate-180' : ''}`}
                                  />
                                </button>
                                {#if readerMoveOpen}
                                  <div
                                    class={actionMenuMobile
                                      ? 'ml-4 my-1 border-l border-border max-h-[40vh] overflow-y-auto overscroll-contain'
                                      : `absolute z-[101] min-w-[160px] border border-border bg-popover p-1 shadow-lg overflow-y-auto max-h-[300px] ${readerMoveMenuFlip ? 'right-full mr-1' : 'left-full ml-1'}`}
                                    style={actionMenuMobile ? '' : 'top: 0;'}
                                  >
                                    {#each $unifiedOpen ? moveFoldersIn( [$selectedMessage] ) : availableMoveTargetsFromStore as folder}
                                      <button
                                        type="button"
                                        class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer"
                                        onclick={() => {
                                          readerMoveOpen = false;
                                          actionMenuOpen = false;
                                          moveReaderTo(folder.path);
                                        }}
                                      >
                                        <span>{folder.path || folder.name}</span>
                                      </button>
                                    {/each}
                                  </div>
                                {/if}
                              </div>
                              <div class="relative" bind:this={readerLabelBtnEl}>
                                <button
                                  type="button"
                                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground cursor-pointer active:bg-accent"
                                  onclick={(e) => {
                                    e.stopPropagation();
                                    if (
                                      !actionMenuMobile &&
                                      !readerLabelMenuOpen &&
                                      readerLabelBtnEl
                                    ) {
                                      const rect = readerLabelBtnEl.getBoundingClientRect();
                                      const spaceRight = window.innerWidth - rect.right;
                                      readerLabelMenuFlip = spaceRight < 180;
                                    }
                                    readerLabelMenuOpen = !readerLabelMenuOpen;
                                  }}
                                >
                                  <Tag class="h-4 w-4" />
                                  <span class="flex-1 text-left">{$t('actions.labelAs')}</span>
                                  <ChevronRight
                                    class={`h-4 w-4 transition-transform ${actionMenuMobile ? (readerLabelMenuOpen ? 'rotate-90' : '') : readerLabelMenuFlip ? 'rotate-180' : ''}`}
                                  />
                                </button>
                                {#if readerLabelMenuOpen}
                                  <div
                                    class={actionMenuMobile
                                      ? 'ml-4 my-1 border-l border-border max-h-[40vh] overflow-y-auto overscroll-contain'
                                      : `absolute z-[101] min-w-[160px] border border-border bg-popover p-1 shadow-lg overflow-y-auto max-h-[300px] ${readerLabelMenuFlip ? 'right-full mr-1' : 'left-full ml-1'}`}
                                    style={actionMenuMobile ? '' : 'top: 0;'}
                                  >
                                    {@render labelChoices(() => {
                                      readerLabelMenuOpen = false;
                                      actionMenuOpen = false;
                                    })}
                                  </div>
                                {/if}
                              </div>
                              {#if actionMenuMobile}
                                <div class="my-1 h-px bg-border"></div>
                                {@render menuPrint()}
                              {/if}
                            </div>
                          </div>
                        {/if}
                        <!-- "Add to tasks" from the menu opens under it (a sheet on a phone). -->
                        {#if tasksInReader && $selectedMessage?.id}
                          {#if addTaskOpen}
                            {#if !addTaskSheet}
                              <div
                                class="fixed inset-0 z-[99]"
                                onpointerdown={() => (addTaskOpen = false)}
                                role="presentation"
                                tabindex="-1"
                              ></div>
                            {/if}
                            {#key addTaskText}
                              <AddToTaskPopover
                                sheet={addTaskSheet}
                                selectedText={addTaskText}
                                account={$currentAccount || Local.get('email') || ''}
                                message={$selectedMessage}
                                bodyHtml={$messageBody}
                                {canArchive}
                                onClose={() => (addTaskOpen = false)}
                                onAdded={onTaskAdded}
                                onError={(text) => showToast(text, 'error')}
                              />
                            {/key}
                          {/if}
                        {/if}
                      </div>
                    </div>
                  </div>
                  {#if readerSummaryOn && aiSummaryOpen && $selectedMessage?.id}
                    <AiSummaryCard
                      account={readerAccount}
                      messageId={String($selectedMessage.id)}
                      subject={threadSubject || $selectedMessage.subject || ''}
                      version={String($selectedMessage.date || $selectedMessage.dateMs || '')}
                      open={aiSummaryOpen}
                      onClose={() => (aiSummaryOpen = false)}
                      replyLabel={aiAutoDraftOn
                        ? $t('ui.mail.mailbox.ai.draftReply')
                        : $t('actions.reply')}
                      onReply={() =>
                        aiAutoDraftOn
                          ? aiDraftReply($selectedMessage)
                          : mailboxView?.replyTo?.($selectedMessage)}
                      {navigate}
                    />
                  {/if}
                  {#if taskSelection}
                    <button
                      type="button"
                      class="fe-selection-task fixed z-[60] inline-flex items-center gap-1 border border-border bg-popover px-2 py-1 text-xs font-medium shadow-md hover:bg-accent"
                      style="top: {Math.max(8, taskSelection.rect.top - 34)}px; left: {taskSelection
                        .rect.left +
                        taskSelection.rect.width / 2}px; transform: translateX(-50%);"
                      data-testid="selection-add-task"
                      onpointerdown={(event) => event.preventDefault()}
                      onclick={addSelectionAsTask}
                    >
                      <Plus class="h-3.5 w-3.5" />
                      {$t('ui.late2.mailbox.addAsTask')}
                    </button>
                  {/if}
                  {#if $selectedMessage && canDraftForReview($selectedMessage) && awaitsReview($selectedMessage, messageAccount($selectedMessage))}
                    <div
                      class="mb-3 flex items-center gap-2 border border-border bg-muted/50 px-3 py-2 text-sm"
                      data-testid="review-draft-bar"
                    >
                      <Sparkles class="h-4 w-4 shrink-0 text-fg-link" aria-hidden="true" />
                      <span class="min-w-0 flex-1">{$t('ui.mail.mailbox.ai.review.waiting')}</span>
                      <button
                        type="button"
                        class="shrink-0 text-sm text-primary hover:underline"
                        onclick={() => showReviewDraft($selectedMessage)}
                        data-testid="review-draft-open"
                      >
                        {$t('ui.mail.mailbox.ai.review.open')}
                      </button>
                    </div>
                  {/if}
                  {#if readerTasks.length}
                    <ReaderTaskStrip
                      tasks={readerTasks}
                      {navigate}
                      onError={(text) => showToast(text, 'error')}
                    />
                  {/if}
                  <div
                    class="space-y-1 text-sm fe-reader-meta"
                    class:fe-reader-meta-avatar={layoutPreview}
                  >
                    {#if layoutPreview}
                      <span class="fe-reader-avatar" aria-hidden="true">
                        {getInitials(getMessageFromName($selectedMessage))}
                      </span>
                    {/if}
                    <!-- (min-w-0: a long sender wraps in its own column, and the
                         details arrow beside it stays clear of the date) -->
                    <div class="flex items-start gap-3 min-w-0">
                      <div
                        class="min-w-0 [overflow-wrap:break-word] font-medium cursor-pointer hover:text-fg-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-tooltip={$t('common.clickToCopy')}
                        data-tooltip-position="bottom"
                        role="button"
                        tabindex="0"
                        onclick={(e) =>
                          copyAddressValue(
                            extractAddressList($selectedMessage, 'from'),
                            $selectedMessage.from,
                            e,
                          )}
                        onkeydown={(e) =>
                          handleAddressCopyKey(
                            extractAddressList($selectedMessage, 'from'),
                            $selectedMessage.from,
                            e,
                          )}
                      >
                        {#if extractAddressList($selectedMessage, 'from').length}
                          {displayAddresses(extractAddressList($selectedMessage, 'from')).join(
                            ', ',
                          )}
                        {:else}
                          {$selectedMessage.from}
                        {/if}
                      </div>
                      <button
                        class="shrink-0 text-xs text-fg-link hover:underline cursor-pointer flex items-center gap-1"
                        type="button"
                        aria-label={showEmailDetails
                          ? $t('reader.hideDetails')
                          : $t('reader.showDetails')}
                        title={showEmailDetails
                          ? $t('reader.hideDetails')
                          : $t('reader.showDetails')}
                        onclick={() => (showEmailDetails = !showEmailDetails)}
                      >
                        <svg
                          class="h-3 w-3 transition-transform"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                        >
                          {#if showEmailDetails}
                            <polyline points="6 15 12 9 18 15"></polyline>
                          {:else}
                            <polyline points="6 9 12 15 18 9"></polyline>
                          {/if}
                        </svg>
                      </button>
                    </div>
                    {#if showEmailDetails}
                      <div class="mt-3 p-3 bg-muted/50 text-sm space-y-1">
                        <div class="flex items-start gap-2">
                          <span class="text-muted-foreground shrink-0 w-16">
                            {$t('reader.details.from')}
                          </span>
                          <span
                            class="flex-1 break-all cursor-pointer hover:text-fg-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            data-tooltip={$t('common.clickToCopy')}
                            role="button"
                            tabindex="0"
                            onclick={(e) =>
                              copyAddressValue(
                                extractAddressList($selectedMessage, 'from'),
                                $selectedMessage.from,
                                e,
                              )}
                            onkeydown={(e) =>
                              handleAddressCopyKey(
                                extractAddressList($selectedMessage, 'from'),
                                $selectedMessage.from,
                                e,
                              )}
                          >
                            {displayAddresses(extractAddressList($selectedMessage, 'from')).join(
                              ', ',
                            ) || $selectedMessage.from}
                          </span>
                        </div>
                        <div class="flex items-start gap-2">
                          <span class="text-muted-foreground shrink-0 w-16">
                            {$t('reader.details.to')}
                          </span>
                          <span class="flex-1 break-all">
                            <span
                              class="hover:underline cursor-pointer"
                              data-tooltip={$t('common.clickToCopy')}
                              role="button"
                              tabindex="0"
                              onclick={(e) =>
                                copyAddressValue(
                                  recipientsList,
                                  $selectedMessage.to || $selectedMessage.recipients,
                                  e,
                                )}
                              onkeydown={(e) =>
                                handleAddressCopyKey(
                                  recipientsList,
                                  $selectedMessage.to || $selectedMessage.recipients,
                                  e,
                                )}
                            >
                              {displayAddresses(displayedRecipients).join(
                                ', ',
                              )}{#if recipientsList.length > 5 && !showAllRecipients}, ...{/if}
                            </span>
                            {#if recipientsList.length > 5}
                              <button
                                type="button"
                                class="text-xs text-fg-link hover:underline cursor-pointer"
                                onclick={() => (showAllRecipients = !showAllRecipients)}
                              >
                                {showAllRecipients
                                  ? $t('ui.mail.mailbox.showLess')
                                  : $t('ui.mail.compose.moreRecipients', {
                                      count: remainingRecipientsCount,
                                    })}
                              </button>
                            {/if}
                          </span>
                        </div>
                        {#if ccList.length}
                          <div class="flex items-start gap-2">
                            <span class="text-muted-foreground shrink-0 w-16">
                              {$t('reader.details.cc')}
                            </span>
                            <span class="flex-1 break-all">
                              <span
                                class="hover:underline cursor-pointer"
                                data-tooltip={$t('common.clickToCopy')}
                                role="button"
                                tabindex="0"
                                onclick={(e) => copyAddressValue(ccList, $selectedMessage.cc, e)}
                                onkeydown={(e) =>
                                  handleAddressCopyKey(ccList, $selectedMessage.cc, e)}
                              >
                                {displayAddresses(displayedCc).join(
                                  ', ',
                                )}{#if ccList.length > 5 && !showAllCc}, ...{/if}
                              </span>
                              {#if ccList.length > 5}
                                <button
                                  type="button"
                                  class="text-xs text-fg-link hover:underline cursor-pointer"
                                  onclick={() => (showAllCc = !showAllCc)}
                                >
                                  {showAllCc
                                    ? $t('ui.mail.mailbox.showLess')
                                    : $t('ui.mail.compose.moreRecipients', {
                                        count: remainingCcCount,
                                      })}
                                </button>
                              {/if}
                            </span>
                          </div>
                        {/if}
                        <div class="flex items-start gap-2">
                          <span class="text-muted-foreground shrink-0 w-16">
                            {$t('reader.details.date')}
                          </span>
                          <span class="flex-1 break-all" data-testid="reader-details-date">
                            {formatReaderDate(messageDate($selectedMessage))}
                          </span>
                        </div>
                        {#if $selectedMessage.size}
                          <div class="flex items-start gap-2" data-testid="reader-message-size">
                            <span class="text-muted-foreground shrink-0 w-16">
                              {$t('reader.details.size')}
                            </span>
                            <span class="flex-1">
                              {formatAttachmentSize($selectedMessage.size)}
                            </span>
                          </div>
                        {/if}
                        <div class="flex items-start gap-2">
                          <span class="text-muted-foreground shrink-0 w-16">
                            {$t('reader.details.subject')}
                          </span>
                          <span class="flex-1 break-all">{$selectedMessage.subject}</span>
                        </div>
                        {#if getMailedBy($selectedMessage)}
                          <div class="flex items-start gap-2">
                            <span class="text-muted-foreground shrink-0 w-16">
                              {$t('reader.details.mailedBy')}
                            </span>
                            <span class="flex-1 break-all">{getMailedBy($selectedMessage)}</span>
                          </div>
                        {/if}
                        {#if getSignedBy($selectedMessage)}
                          <div class="flex items-start gap-2">
                            <span class="text-muted-foreground shrink-0 w-16">
                              {$t('reader.details.signedBy')}
                            </span>
                            <span class="flex-1 break-all">{getSignedBy($selectedMessage)}</span>
                          </div>
                        {/if}
                        {#if getSecurityParts($selectedMessage).length}
                          <div class="flex items-start gap-2" data-testid="reader-security">
                            <span class="text-muted-foreground shrink-0 w-16">
                              {$t('reader.details.security')}
                            </span>
                            <span class="flex-1 break-words">
                              {#each getSecurityParts($selectedMessage) as part, index (part.label)}
                                {#if index > 0}<span class="text-muted-foreground">
                                    {' · '}
                                  </span>{/if}<span
                                  data-tone={part.tone}
                                  class={part.tone === 'pass'
                                    ? 'text-state-success'
                                    : part.tone === 'fail'
                                      ? 'text-state-danger font-medium'
                                      : part.tone === 'caution'
                                        ? 'text-state-caution'
                                        : ''}
                                >
                                  {part.text}
                                </span>
                              {/each}
                            </span>
                          </div>
                        {/if}
                      </div>
                    {:else}
                      {#if getReplyToList($selectedMessage).length}
                        <div class="flex items-center gap-2 mt-2 text-sm">
                          <span class="text-muted-foreground shrink-0">
                            {$t('reader.replyToLabel')}
                          </span>
                          <span
                            class="text-muted-foreground cursor-pointer hover:text-fg-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            data-tooltip={$t('common.clickToCopy')}
                            role="button"
                            tabindex="0"
                            onclick={(e) =>
                              copyAddressValue(
                                getReplyToList($selectedMessage),
                                $selectedMessage.replyTo || $selectedMessage.reply_to,
                                e,
                              )}
                            onkeydown={(e) =>
                              handleAddressCopyKey(
                                getReplyToList($selectedMessage),
                                $selectedMessage.replyTo || $selectedMessage.reply_to,
                                e,
                              )}
                          >
                            {displayAddresses(getReplyToList($selectedMessage)).join(', ')}
                          </span>
                        </div>
                      {/if}
                      <div class="flex items-start gap-2 text-sm">
                        <span class="text-muted-foreground shrink-0">{$t('reader.toLabel')}</span>
                        <span class="flex flex-wrap items-center gap-1">
                          <span
                            class="hover:underline cursor-pointer"
                            data-tooltip={$t('common.clickToCopy')}
                            role="button"
                            tabindex="0"
                            onclick={(e) =>
                              copyAddressValue(
                                recipientsList,
                                $selectedMessage.to || $selectedMessage.recipients,
                                e,
                              )}
                            onkeydown={(e) =>
                              handleAddressCopyKey(
                                recipientsList,
                                $selectedMessage.to || $selectedMessage.recipients,
                                e,
                              )}
                          >
                            {displayAddresses(displayedRecipients).join(
                              ', ',
                            )}{#if recipientsList.length > 5 && !showAllRecipients}, ...{/if}
                          </span>
                          {#if recipientsList.length > 5}
                            <button
                              type="button"
                              class="text-xs text-fg-link hover:underline cursor-pointer"
                              onclick={() => (showAllRecipients = !showAllRecipients)}
                            >
                              {showAllRecipients
                                ? $t('ui.mail.mailbox.showLess')
                                : $t('ui.mail.compose.moreRecipients', {
                                    count: remainingRecipientsCount,
                                  })}
                            </button>
                          {/if}
                        </span>
                      </div>
                      {#if ccList.length}
                        <div class="flex items-start gap-2 text-sm">
                          <span class="text-muted-foreground shrink-0">{$t('reader.ccLabel')}</span>
                          <span class="flex flex-wrap items-center gap-1">
                            <span
                              class="hover:underline cursor-pointer"
                              data-tooltip={$t('common.clickToCopy')}
                              role="button"
                              tabindex="0"
                              onclick={(e) => copyAddressValue(ccList, $selectedMessage.cc, e)}
                              onkeydown={(e) =>
                                handleAddressCopyKey(ccList, $selectedMessage.cc, e)}
                            >
                              {displayAddresses(displayedCc).join(
                                ', ',
                              )}{#if ccList.length > 5 && !showAllCc}, ...{/if}
                            </span>
                            {#if ccList.length > 5}
                              <button
                                type="button"
                                class="text-xs text-fg-link hover:underline cursor-pointer"
                                onclick={() => (showAllCc = !showAllCc)}
                              >
                                {showAllCc
                                  ? $t('ui.mail.mailbox.showLess')
                                  : $t('ui.mail.compose.moreRecipients', {
                                      count: remainingCcCount,
                                    })}
                              </button>
                            {/if}
                          </span>
                        </div>
                      {/if}
                      <div class="flex items-center gap-2 fe-reader-date">
                        {formatReaderDate(messageDate($selectedMessage))}
                      </div>
                    {/if}
                  </div>
                </div>
                {#if isThreaded}
                  <div
                    class="flex items-center justify-between p-3 bg-muted/30 border-b border-border text-sm"
                  >
                    <span class="text-muted-foreground">
                      {$t('ui.mail.mailbox.threadCount', { count: threadMessages.length })}
                    </span>
                    <div class="flex items-center gap-2">
                      <button
                        type="button"
                        class="text-xs text-fg-link hover:underline cursor-pointer"
                        onclick={expandAllThreadMessages}
                        title={$t('reader.expandAllMessages')}
                      >
                        {$t('reader.expandAll')}
                      </button>
                      <button
                        type="button"
                        class="text-xs text-fg-link hover:underline cursor-pointer"
                        onclick={collapseAllThreadMessages}
                        title={$t('reader.collapseAllMessages')}
                      >
                        {$t('reader.collapseAll')}
                      </button>
                    </div>
                  </div>
                  <div class="divide-y divide-border">
                    {#each threadMessages as message (message.id)}
                      {@const threadKey = accountMessageKey(message)}
                      {@const isExpanded = $expandedThreadMessages.has(threadKey)}
                      {@const isSelected = message.id === $selectedMessage?.id}
                      {@const cachedBody = $threadMessageBodies.get(threadKey)}
                      <article
                        class={`p-4 ${isExpanded ? 'border border-border shadow-sm bg-card mb-3' : ''} ${isSelected ? 'ring-2 ring-primary/20' : ''}`}
                        data-message-id={message.id}
                      >
                        <div class="flex items-center gap-2 p-2 -m-2 mb-2">
                          <button
                            type="button"
                            class="flex items-center gap-2 cursor-pointer hover:bg-accent/50 flex-1 min-w-0 text-left"
                            onclick={() => toggleThreadMessage(message)}
                            aria-expanded={isExpanded}
                          >
                            <ChevronRight
                              class={`h-4 w-4 shrink-0 transition-transform ${isExpanded ? 'rotate-90' : ''}`}
                            />
                            <span class="font-medium text-foreground truncate">
                              {extractDisplayName(message.from) ||
                                message.from ||
                                $t('ui.mail.unified.noSender')}
                            </span>
                          </button>
                          <span class="text-xs text-muted-foreground shrink-0">
                            {formatReaderDate(messageDate(message))}
                          </span>
                          {#if isExpanded}
                            {#if canReply}
                              <button
                                type="button"
                                class="inline-flex items-center justify-center h-8 w-8 shrink-0 hover:bg-accent hover:text-accent-foreground"
                                aria-label={$t('reader.replyToMessage')}
                                data-tooltip={$withShortcut($t('actions.reply'), 'reply')}
                                data-tooltip-position="bottom"
                                onclick={() => mailboxView?.replyTo?.(message)}
                              >
                                <Reply class="h-4 w-4" />
                              </button>
                              <button
                                type="button"
                                class="inline-flex items-center justify-center h-8 w-8 shrink-0 hover:bg-accent hover:text-accent-foreground"
                                aria-label={$t('reader.replyAllToMessage')}
                                data-tooltip={$withShortcut($t('reader.replyAll'), 'reply-all')}
                                data-tooltip-position="bottom"
                                onclick={() => mailboxView?.replyAll?.(message)}
                              >
                                <ReplyAll class="h-4 w-4" />
                              </button>
                            {/if}
                            {#if canForward}
                              <button
                                type="button"
                                class="inline-flex items-center justify-center h-8 w-8 shrink-0 hover:bg-accent hover:text-accent-foreground"
                                aria-label={$t('reader.forwardMessage')}
                                data-tooltip={$withShortcut($t('actions.forward'), 'forward')}
                                data-tooltip-position="bottom"
                                onclick={() => mailboxView?.forwardMessage?.(message)}
                              >
                                <Forward class="h-4 w-4" />
                              </button>
                            {/if}
                            {#if threadMessages.length > 1}
                              <button
                                type="button"
                                class="inline-flex items-center justify-center h-8 w-8 shrink-0 hover:bg-accent hover:text-accent-foreground"
                                aria-label={$t('reader.deleteMessage')}
                                data-tooltip={$t('reader.deleteMessage')}
                                data-tooltip-position="bottom"
                                data-testid="thread-message-delete"
                                onclick={() => void deleteThreadMessage(message)}
                              >
                                <Trash2 class="h-4 w-4" />
                              </button>
                            {/if}
                          {/if}
                        </div>
                        {#if isExpanded && isSelected}
                          <!-- The skeleton covers the body instead of replacing it, so the email
                               frame below stays mounted through a load. -->
                          <div class="fe-reader-body" class:fe-reader-body-loading={showSkeleton}>
                            {#if showSkeleton}
                              <div
                                class="fe-reader-skeleton min-h-[120px] flex items-center justify-center p-6 bg-background"
                              >
                                <div class="w-full space-y-4 animate-pulse">
                                  <div class="space-y-2">
                                    <div class="h-5 w-3/4 bg-muted"></div>
                                    <div class="h-4 w-1/2 bg-muted"></div>
                                    <div class="h-3 w-24 bg-muted"></div>
                                  </div>
                                  <div class="space-y-2 pt-4">
                                    <div class="h-3 bg-muted" style="width: 90%"></div>
                                    <div class="h-3 bg-muted" style="width: 85%"></div>
                                    <div class="h-3 bg-muted" style="width: 92%"></div>
                                    <div class="h-3 bg-muted" style="width: 78%"></div>
                                    <div class="h-3 bg-muted" style="width: 88%"></div>
                                    <div class="h-3 bg-muted" style="width: 80%"></div>
                                    <div class="h-3 bg-muted" style="width: 70%"></div>
                                  </div>
                                </div>
                              </div>
                            {/if}
                            <div class="fe-reader-content">
                              {#if $pgpLocked}
                                <div
                                  class="flex items-center gap-3 p-3 mb-4 bg-state-encrypted/10 border border-state-encrypted/30 text-sm"
                                  role="status"
                                >
                                  <Lock
                                    class="h-4.5 w-4.5 text-state-encrypted"
                                    aria-label={$t('reader.encrypted')}
                                  />
                                  <span class="flex-1">
                                    {$pgpHasKeys
                                      ? $t('ui.mail.mailbox.pgp.enterPassphrase')
                                      : $t('ui.mail.mailbox.pgp.cannotDecrypt')}
                                  </span>
                                  {#if $pgpHasKeys}
                                    <button
                                      type="button"
                                      class="inline-flex items-center justify-center px-3 py-1.5 text-sm bg-state-encrypted/20 hover:bg-state-encrypted/30 text-state-encrypted"
                                      onclick={() => {
                                        const msg = source.state?.selectedMessage
                                          ? get(selectedMessage)
                                          : null;
                                        if (msg) {
                                          messageLoadInProgress = false;
                                          activeMessageId = null;
                                          loadMessage(msg);
                                        }
                                      }}
                                    >
                                      {$t('reader.retryDecryption')}
                                    </button>
                                  {:else}
                                    <button
                                      type="button"
                                      class="inline-flex items-center justify-center px-3 py-1.5 text-sm bg-state-encrypted/20 hover:bg-state-encrypted/30 text-state-encrypted"
                                      onclick={() => navigate('/mailbox/settings#privacy')}
                                    >
                                      {$t('reader.addPgpKey')}
                                    </button>
                                  {/if}
                                </div>
                              {/if}
                              {#if !readerIsSentFolder && !readerIsDraftFolder}
                                <SenderWarningBanner message={$selectedMessage} />
                              {/if}
                              {@render messageFormatBar()}
                              {#if $hasBlockedImages && !readerView.plainText}
                                {@render blockedImagesBar({
                                  pixels: $trackingPixelCount,
                                  images: $blockedImageCount,
                                  hidden: !$messageBody,
                                  onLoad: loadRemoteImages,
                                  onAlways: $selectedMessage?.from ? alwaysLoadRemoteImages : null,
                                  onLoadAll: loadAllIncludingPixels,
                                })}
                              {/if}
                              {@render inviteCard()}
                              <EmailIframe
                                html={$messageBody}
                                messageId={$selectedMessage?.id || $selectedMessage?.uid || ''}
                                plainText={readerView.plainText}
                                text={readerView.text}
                                onLinkClick={handleIframeLinkClick}
                                onFormSubmit={handleIframeFormSubmit}
                                onSwipe={handleIframeSwipe}
                                onSelection={onReaderSelection}
                              />
                            </div>
                          </div>
                        {:else if isExpanded && !isSelected}
                          <!-- Expanded but not selected: show cached body if available -->
                          {#if cachedBody?.loading}
                            <div class="min-h-[120px] flex items-center justify-center p-6">
                              <div class="w-full space-y-4 animate-pulse">
                                <div class="space-y-2 pt-4">
                                  <div class="h-3 bg-muted" style="width: 90%"></div>
                                  <div class="h-3 bg-muted" style="width: 85%"></div>
                                  <div class="h-3 bg-muted" style="width: 78%"></div>
                                </div>
                              </div>
                            </div>
                          {:else if cachedBody?.body}
                            {#if (cachedBody.trackingPixels || cachedBody.blockedImages) && !messageViewFor(messageFormat, cachedBody.textPart).plainText}
                              {@render blockedImagesBar({
                                pixels: cachedBody.trackingPixels || 0,
                                images: cachedBody.blockedImages || 0,
                                onLoad: () => loadThreadMessageImages(threadKey),
                                onAlways: message.from
                                  ? () => {
                                      trustImageSender(message.from, accountOfMessage(message));
                                      loadThreadMessageImages(threadKey);
                                    }
                                  : null,
                                onLoadAll: () =>
                                  loadThreadMessageImages(threadKey, {
                                    includeTrackingPixels: true,
                                  }),
                              })}
                            {/if}
                            <EmailIframe
                              html={cachedBody.body}
                              messageId={message?.id || message?.uid || ''}
                              plainText={messageViewFor(messageFormat, cachedBody.textPart)
                                .plainText}
                              text={messageViewFor(messageFormat, cachedBody.textPart).text}
                              onLinkClick={handleIframeLinkClick}
                              onFormSubmit={handleIframeFormSubmit}
                              onSwipe={handleIframeSwipe}
                              onSelection={onReaderSelection}
                            />
                          {:else}
                            <!-- Fallback to snippet if body not yet loaded -->
                            <div class="p-4 text-sm text-muted-foreground">
                              <div class="text-sm text-muted-foreground">
                                {message.snippet || message.textContent || ''}
                              </div>
                            </div>
                          {/if}
                        {:else if !isExpanded}
                          <!-- Collapsed: show snippet inline -->
                          <div class="text-sm text-muted-foreground truncate pl-6">
                            {message.snippet || ''}
                          </div>
                        {/if}
                      </article>
                    {/each}
                  </div>
                  <!-- Aggregated attachment strip for the entire thread -->
                  {@const seenThreadAttachments = new Set()}
                  {@const allThreadAttachments = threadMessages.reduce((acc: Row[], msg: Row) => {
                    const atts = (
                      msg.id === $selectedMessage?.id
                        ? readerAttachments
                        : filterDownloadableAttachments(
                            $threadMessageBodies.get(accountMessageKey(msg))?.attachments || [],
                            {
                              plainText: messageViewFor(
                                messageFormat,
                                $threadMessageBodies.get(accountMessageKey(msg))?.textPart,
                              ).plainText,
                            },
                          )
                    ).filter((att) => {
                      // Forwarded/quoted messages within a thread often carry the same
                      // embedded image as the message they quote — without this, the
                      // same file shows once per message it appears in.
                      const key = att.contentId || `${att.name || att.filename}:${att.size || ''}`;
                      if (seenThreadAttachments.has(key)) return false;
                      seenThreadAttachments.add(key);
                      return true;
                    });
                    if (atts.length) acc.push({ message: msg, attachments: atts });
                    return acc;
                  }, [])}
                  {@const totalThreadAttachmentCount = allThreadAttachments.reduce(
                    (n: number, g: Row) => n + g.attachments.length,
                    0,
                  )}
                  {#if allThreadAttachments.length}
                    <div
                      class="sticky bottom-0 z-10 mt-4 shrink-0 border-t border-border bg-[var(--color-panel)]/95 p-4 backdrop-blur supports-[backdrop-filter]:bg-[var(--color-panel)]/85"
                    >
                      <button
                        type="button"
                        class="flex items-center gap-2 mb-1.5 text-sm text-muted-foreground cursor-pointer hover:text-foreground transition-colors"
                        onclick={() => (attachmentStripExpanded = !attachmentStripExpanded)}
                        aria-expanded={attachmentStripExpanded}
                      >
                        <Paperclip class="h-4 w-4" />
                        <span>
                          {totalThreadAttachmentCount === 1
                            ? $t('ui.mail.messageTab.oneAttachment')
                            : $t('ui.mail.messageTab.manyAttachments', {
                                count: totalThreadAttachmentCount,
                              })}
                        </span>
                        <ChevronRight
                          class={`h-4 w-4 transition-transform ${attachmentStripExpanded ? 'rotate-90' : ''}`}
                        />
                      </button>
                      {#if attachmentStripExpanded}
                        <div class="max-h-80 overflow-y-auto pt-1.5">
                          {#each allThreadAttachments as group}
                            {#if allThreadAttachments.length > 1}
                              <div class="text-xs text-muted-foreground mb-1.5 mt-3 first:mt-0">
                                {extractDisplayName(group.message.from) ||
                                  group.message.from ||
                                  $t('ui.mail.unified.noSender')}
                              </div>
                            {/if}
                            <div class="flex flex-wrap gap-2">
                              {#each group.attachments as att}
                                <div class="flex h-24 w-[104px] shrink-0 flex-col gap-1">
                                  {#if isPreviewableImage(att) && att.href}
                                    <button
                                      type="button"
                                      class="min-h-0 flex-1 cursor-pointer rounded border border-border bg-muted/30 overflow-hidden hover:opacity-90 transition-opacity flex items-center justify-center"
                                      onclick={() =>
                                        openImagePreview(group.attachments, att, group.message)}
                                      title={$t('ui.mail.mailbox.attachments.preview', {
                                        name: att.name || att.filename,
                                      })}
                                    >
                                      <img
                                        use:thumbnailSrc={att}
                                        alt={att.name || att.filename}
                                        class="fe-attachment-image max-h-full max-w-full object-contain"
                                      />
                                    </button>
                                  {:else}
                                    <button
                                      type="button"
                                      class="min-h-0 flex-1 cursor-pointer rounded border border-border bg-muted/30 overflow-hidden hover:opacity-90 transition-opacity flex items-center justify-center"
                                      onclick={() =>
                                        mailService.downloadAttachment(att, group.message)}
                                      title={$t('ui.mail.mailbox.attachments.download', {
                                        name: att.name || att.filename,
                                      })}
                                      data-testid="attachment-row"
                                    >
                                      <File class="h-7 w-7 text-muted-foreground" />
                                    </button>
                                  {/if}
                                  <div
                                    class="flex items-center gap-1 text-xs text-muted-foreground px-0.5 shrink-0"
                                  >
                                    <span class="truncate min-w-0 flex-1">
                                      {att.name || att.filename}
                                    </span>
                                    <button
                                      type="button"
                                      class="shrink-0 hover:text-foreground transition-colors cursor-pointer"
                                      onclick={() =>
                                        mailService.downloadAttachment(att, group.message)}
                                      title={$t('common.download')}
                                    >
                                      <Download class="h-3.5 w-3.5" />
                                    </button>
                                  </div>
                                </div>
                              {/each}
                            </div>
                          {/each}
                        </div>
                      {/if}
                    </div>
                  {/if}
                {:else if $selectedMessage}
                  <!-- The skeleton covers the body instead of replacing it, so the email
                       frame below stays mounted through a load. -->
                  <div class="fe-reader-body" class:fe-reader-body-loading={showSkeleton}>
                    {#if showSkeleton}
                      <div
                        class="fe-reader-skeleton min-h-[120px] flex items-center justify-center p-6 bg-background"
                      >
                        <div class="w-full space-y-4 animate-pulse">
                          <div class="space-y-2">
                            <div class="h-5 w-3/4 bg-muted"></div>
                            <div class="h-4 w-1/2 bg-muted"></div>
                            <div class="h-3 w-24 bg-muted"></div>
                          </div>
                          <div class="space-y-2 pt-4">
                            <div class="h-3 bg-muted" style="width: 90%"></div>
                            <div class="h-3 bg-muted" style="width: 85%"></div>
                            <div class="h-3 bg-muted" style="width: 92%"></div>
                            <div class="h-3 bg-muted" style="width: 78%"></div>
                            <div class="h-3 bg-muted" style="width: 88%"></div>
                            <div class="h-3 bg-muted" style="width: 80%"></div>
                            <div class="h-3 bg-muted" style="width: 70%"></div>
                          </div>
                        </div>
                      </div>
                    {/if}
                    <div class="fe-reader-content">
                      {#if $pgpLocked}
                        <div
                          class="flex items-center gap-3 p-3 mb-4 bg-state-encrypted/10 border border-state-encrypted/30 text-sm"
                          role="status"
                        >
                          <Lock
                            class="h-4.5 w-4.5 text-state-encrypted"
                            aria-label={$t('reader.encrypted')}
                          />
                          <span class="flex-1">
                            {$pgpHasKeys
                              ? $t('ui.mail.mailbox.pgp.enterPassphrase')
                              : $t('ui.mail.mailbox.pgp.cannotDecrypt')}
                          </span>
                          {#if $pgpHasKeys}
                            <button
                              type="button"
                              class="inline-flex items-center justify-center px-3 py-1.5 text-sm bg-state-encrypted/20 hover:bg-state-encrypted/30 text-state-encrypted"
                              onclick={() => {
                                const msg = source.state?.selectedMessage
                                  ? get(selectedMessage)
                                  : null;
                                if (msg) {
                                  messageLoadInProgress = false;
                                  activeMessageId = null;
                                  loadMessage(msg);
                                }
                              }}
                            >
                              {$t('reader.retryDecryption')}
                            </button>
                          {:else}
                            <button
                              type="button"
                              class="inline-flex items-center justify-center px-3 py-1.5 text-sm bg-state-encrypted/20 hover:bg-state-encrypted/30 text-state-encrypted"
                              onclick={() => navigate('/mailbox/settings#privacy')}
                            >
                              {$t('reader.addPgpKey')}
                            </button>
                          {/if}
                        </div>
                      {/if}
                      {#if !readerIsSentFolder && !readerIsDraftFolder}
                        <SenderWarningBanner message={$selectedMessage} />
                      {/if}
                      {@render messageFormatBar()}
                      {#if $hasBlockedImages && !readerView.plainText}
                        {@render blockedImagesBar({
                          pixels: $trackingPixelCount,
                          images: $blockedImageCount,
                          hidden: !$messageBody,
                          onLoad: loadRemoteImages,
                          onAlways: $selectedMessage?.from ? alwaysLoadRemoteImages : null,
                          onLoadAll: loadAllIncludingPixels,
                        })}
                      {/if}
                      {@render inviteCard()}
                      <EmailIframe
                        html={$messageBody}
                        messageId={$selectedMessage?.id || $selectedMessage?.uid || ''}
                        plainText={readerView.plainText}
                        text={readerView.text}
                        onLinkClick={handleIframeLinkClick}
                        onFormSubmit={handleIframeFormSubmit}
                        onSwipe={handleIframeSwipe}
                        onSelection={onReaderSelection}
                      />
                      {#if readerAttachments.length}
                        <div
                          class="sticky bottom-0 z-10 mt-4 flex shrink-0 flex-nowrap items-start gap-2 overflow-x-auto overflow-y-hidden border-t border-border bg-[var(--color-panel)]/95 px-4 pt-4 pb-3 backdrop-blur supports-[backdrop-filter]:bg-[var(--color-panel)]/85"
                        >
                          {#each readerAttachments as att}
                            <div class="flex h-24 w-[104px] shrink-0 flex-col gap-1">
                              {#if isPreviewableImage(att) && att.href}
                                <button
                                  type="button"
                                  class="min-h-0 flex-1 cursor-pointer rounded border border-border bg-muted/30 overflow-hidden hover:opacity-90 transition-opacity flex items-center justify-center"
                                  onclick={() =>
                                    openImagePreview(readerAttachments, att, $selectedMessage)}
                                  title={$t('ui.mail.mailbox.attachments.preview', {
                                    name: att.name || att.filename,
                                  })}
                                >
                                  <img
                                    use:thumbnailSrc={att}
                                    alt={att.name || att.filename}
                                    class="fe-attachment-image max-h-full max-w-full object-contain"
                                  />
                                </button>
                              {:else}
                                <button
                                  type="button"
                                  class="min-h-0 flex-1 cursor-pointer rounded border border-border bg-muted/30 overflow-hidden hover:opacity-90 transition-opacity flex items-center justify-center"
                                  onclick={() =>
                                    mailService.downloadAttachment(att, $selectedMessage)}
                                  title={$t('ui.mail.mailbox.attachments.download', {
                                    name: att.name || att.filename,
                                  })}
                                  data-testid="attachment-row"
                                >
                                  <File class="h-7 w-7 text-muted-foreground" />
                                </button>
                              {/if}
                              <div
                                class="flex items-center gap-1 text-xs text-muted-foreground px-0.5 shrink-0"
                              >
                                <span class="truncate min-w-0 flex-1">
                                  {att.name || att.filename}
                                </span>
                                <button
                                  type="button"
                                  class="shrink-0 hover:text-foreground transition-colors cursor-pointer"
                                  onclick={() =>
                                    mailService.downloadAttachment(att, $selectedMessage)}
                                  title={$t('common.download')}
                                >
                                  <Download class="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>
                          {/each}
                        </div>
                      {/if}
                    </div>
                  </div>
                {/if}
              {:else if outboxSelected}
                <div class="px-3 py-2 text-sm text-muted-foreground"></div>
              {:else if isProductivityLayout && readerTransitioning}
                <div class="min-h-[120px] flex items-center justify-center p-6">
                  <div class="w-full space-y-4 animate-pulse">
                    <div class="space-y-2">
                      <div class="h-5 w-3/4 bg-muted"></div>
                      <div class="h-4 w-1/2 bg-muted"></div>
                      <div class="h-3 w-24 bg-muted"></div>
                    </div>
                    <div class="space-y-2 pt-4">
                      <div class="h-3 bg-muted" style="width: 90%"></div>
                      <div class="h-3 bg-muted" style="width: 85%"></div>
                      <div class="h-3 bg-muted" style="width: 92%"></div>
                      <div class="h-3 bg-muted" style="width: 78%"></div>
                      <div class="h-3 bg-muted" style="width: 88%"></div>
                      <div class="h-3 bg-muted" style="width: 80%"></div>
                      <div class="h-3 bg-muted" style="width: 70%"></div>
                    </div>
                  </div>
                </div>
              {:else}
                <!-- Centred with its icon, as the list's own empty states -->
                <div
                  class="flex flex-col items-center justify-center py-16 text-center text-sm text-muted-foreground"
                  data-testid="reader-empty"
                >
                  <MailIcon class="h-12 w-12 mb-4" aria-hidden="true" />
                  {$t('list.selectToPreview')}
                </div>
              {/if}
            </section>
          {/if}
          {#if nativeShell && isActive}
            <AppRail
              {navigate}
              {isDarkMode}
              onToggleTheme={toggleTheme}
              lockVisible={lockUiVisible}
              {dragRegion}
            />
          {/if}
        </div>
        <LabelModal
          visible={labelModalVisible}
          mode={labelEditKeyword ? 'edit' : 'create'}
          keyword={labelEditKeyword}
          onDelete={deleteEditedLabel}
          bind:name={labelFormName}
          bind:color={labelFormColor}
          palette={labelPalette}
          error={labelModalError}
          saving={labelModalSaving}
          showClose={true}
          onClose={closeLabelModal}
          onSave={saveLabelModal}
          onClearError={clearLabelModalError}
        />
        <LinkConfirmDialog bind:this={linkConfirm} resetKey={linkConfirmKey} />

        <!-- Full-size image attachment preview. Arrow keys step through the
             other images on the same message; Escape and the close button come
             from Dialog itself. -->
        <Dialog.Root bind:open={previewOpen}>
          <Dialog.Content
            class="max-w-[92vw] sm:max-w-3xl"
            onkeydown={handlePreviewKeydown}
            data-testid="attachment-preview"
          >
            <Dialog.Header>
              <Dialog.Title class="truncate pr-6 text-base">
                {previewCurrent?.name ||
                  previewCurrent?.filename ||
                  $t('ui.mail.messageTab.attachment')}
              </Dialog.Title>
            </Dialog.Header>
            {#if previewCurrent}
              <div class="flex items-center gap-2">
                {#if previewImages.length > 1}
                  <button
                    type="button"
                    class="shrink-0 rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                    onclick={() => stepImagePreview(-1)}
                    aria-label={$t('reader.previousImage')}
                  >
                    <ChevronLeft class="h-5 w-5" />
                  </button>
                {/if}
                <div class="flex min-w-0 flex-1 justify-center">
                  <img
                    src={previewCurrent.href}
                    alt={previewCurrent.name || previewCurrent.filename}
                    class="fe-attachment-image max-h-[70vh] max-w-full object-contain"
                  />
                </div>
                {#if previewImages.length > 1}
                  <button
                    type="button"
                    class="shrink-0 rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                    onclick={() => stepImagePreview(1)}
                    aria-label={$t('reader.nextImage')}
                  >
                    <ChevronRight class="h-5 w-5" />
                  </button>
                {/if}
              </div>
              <Dialog.Footer class="flex-row items-center justify-between gap-2 sm:justify-between">
                <span class="text-xs text-muted-foreground">
                  {#if previewImages.length > 1}
                    {$t('ui.mail.findBar.position', {
                      current: previewIndex + 1,
                      total: previewImages.length,
                    })}
                  {/if}
                  {#if previewCurrent.size}
                    <span class="ml-2">{formatAttachmentSize(previewCurrent.size)}</span>
                  {/if}
                </span>
                <button
                  type="button"
                  class="inline-flex items-center gap-1.5 rounded bg-secondary px-3 py-1.5 text-sm transition-colors hover:bg-secondary/80"
                  onclick={downloadPreviewImage}
                >
                  <Download class="h-3.5 w-3.5" />
                  {$t('common.download')}
                </button>
              </Dialog.Footer>
            {/if}
          </Dialog.Content>
        </Dialog.Root>

        <!-- Mobile bottom tab bar — native primary navigation. Hidden while the
             full-screen reader or search overlay is open (those are their own
             screens). Replaces the former compose-only FAB; Compose now lives
             in the tab bar. -->
        {#if isMobile && !$mobileReader && !mobileSearchOpen}
          <MobileTabBar
            {inboxUnseenCount}
            activeTab={mobileActiveTab}
            onInbox={handleMobileInbox}
            onSearch={openMobileSearch}
            onCompose={handleMobileCompose}
            onSettings={handleMobileSettings}
          />
        {/if}

        <!-- Mobile full-screen search overlay (dedicated search screen) -->
        {#if mobileSearchOpen}
          <MobileSearchOverlay
            query={$query}
            suggestions={filteredSuggestions}
            results={mobileSearchResults}
            searching={$searchingStore}
            {onSearch}
            onClose={closeMobileSearch}
            onSelectResult={openMobileSearchResult}
          />
        {/if}

        <!-- Folder management components -->
        {#if $folderContextMenu}
          <FolderContextMenu
            menu={$folderContextMenu}
            onOpenInNewTab={canOpenTabs ? openFolderInNewTab : undefined}
            onCreateSubfolder={handleCreateSubfolder}
            onRename={handleRenameFolder}
            onDelete={handleDeleteFolder}
            onMarkAsRead={handleMarkFolderAsRead}
            onEmpty={promptEmptyFolder}
            onClose={closeFolderContextMenu}
            {isSystemFolder}
            {isPurgeableFolder}
          />
        {/if}

        {#if folderActionModal}
          <FolderActionModal
            action={folderActionModal.action}
            folder={folderActionModal.folder}
            onConfirm={handleFolderActionConfirm}
            onClose={handleFolderActionClose}
          />
        {/if}

        <Dialog.Root
          open={Boolean(emptyFolderTarget)}
          onOpenChange={(open) => {
            if (!open && !emptyingFolder) emptyFolderTarget = null;
          }}
        >
          <Dialog.Content class="sm:max-w-[420px]">
            <Dialog.Header>
              <Dialog.Title>
                {$t('ui.mail.mailbox.folders.emptyTitle', {
                  name: emptyFolderTarget?.name || emptyFolderTarget?.path,
                })}
              </Dialog.Title>
            </Dialog.Header>
            <div class="py-4">
              <p class="text-muted-foreground">
                {$t('reader.emptyFolderWarning')}
              </p>
            </div>
            <Dialog.Footer>
              <Button
                variant="ghost"
                disabled={emptyingFolder}
                onclick={() => (emptyFolderTarget = null)}
              >
                {$t('common.cancel')}
              </Button>
              <Button variant="destructive" disabled={emptyingFolder} onclick={confirmEmptyFolder}>
                {emptyingFolder ? $t('list.emptying') : $t('sidebar.emptyFolder')}
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Root>
      {/if}
    </div>
  {/if}
</Tooltip.Provider>

<!-- (asked for from the app's menu or a key, on any page and in a message tab) -->
<AboutDialog bind:open={aboutDialogOpen} />
<KeyboardShortcutsModal
  bind:visible={shortcutsHelpOpen}
  onClose={() => (shortcutsHelpOpen = false)}
/>

<!-- (the Delete key asks in a message tab too) -->
<Dialog.Root
  open={confirmDialogVisible}
  onOpenChange={(open) => {
    if (!open) hideConfirmDialog();
  }}
>
  <Dialog.Content class="sm:max-w-md" data-testid="confirm-dialog">
    <Dialog.Header>
      <Dialog.Title>{confirmDialogTitle}</Dialog.Title>
      <Dialog.Description>{confirmDialogMessage}</Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="ghost" data-testid="confirm-dialog-cancel" onclick={hideConfirmDialog}>
        {$t('common.cancel')}
      </Button>
      <Button
        variant={confirmDialogDanger ? 'destructive' : 'default'}
        data-testid="confirm-dialog-confirm"
        onclick={confirmAction}
      >
        {$t('common.confirm')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root
  open={Boolean(blockSenderTarget)}
  onOpenChange={(open) => {
    if (!open && !blockingSender) blockSenderTarget = null;
  }}
>
  <Dialog.Content class="sm:max-w-[420px]">
    <Dialog.Header>
      <Dialog.Title>
        {$t('ui.mail.mailbox.block.title', { address: blockSenderAddress })}
      </Dialog.Title>
    </Dialog.Header>
    <div class="py-2 text-sm text-muted-foreground space-y-2">
      <p>
        {$t('ui.mail.mailbox.block.message', {
          folder: blockSenderFolderName || $t('folders.spam'),
        })}
      </p>
      <p>{$t('reader.blockUndo')}</p>
    </div>
    <Dialog.Footer>
      <Button variant="ghost" disabled={blockingSender} onclick={() => (blockSenderTarget = null)}>
        {$t('common.cancel')}
      </Button>
      <Button
        variant="destructive"
        disabled={blockingSender}
        onclick={confirmBlockSender}
        data-testid="block-sender-confirm"
      >
        {blockingSender ? $t('reader.blocking') : $t('reader.blockSender')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<!-- Mailto handler prompt (shown once on first INBOX render after sign-in) -->
{#if $selectedFolder === 'INBOX'}
  <MailtoPrompt account={$currentAccount || ''} />
{/if}

<!-- AI Assistant chat (draws nothing unless it is on for this account) -->

<style>
  /* Reader body while a message loads: the skeleton sits on top and the
     content underneath keeps its layout, so the email frame is not torn down
     and rebuilt at a default height. */
  .fe-reader-body {
    position: relative;
  }

  .fe-reader-body-loading {
    min-height: 120px;
  }

  .fe-reader-skeleton {
    position: absolute;
    inset: 0 0 auto 0;
    z-index: 1;
  }

  .fe-reader-body-loading > .fe-reader-content {
    visibility: hidden;
  }

  /*
   * Off-screen message rows skip rendering and layout via content-visibility.
   * The list draws the rows around the ones on screen (rowWindow, a few
   * screens of them); this keeps the browser from laying out and painting
   * the ones of those you can't see. contain-intrinsic-size gives an unrendered row an
   * estimated height so the scrollbar stays stable; the `auto` keyword makes
   * the browser remember each row's real height after it renders once, so the
   * estimate only matters for rows that have never been on screen.
   *
   * Degrades cleanly: engines without content-visibility (WebKit before
   * Safari 18) ignore these properties and render the full list. It is off on
   * Windows and phones (below).
   */
  .fe-msg-row {
    content-visibility: auto;
    /* (the height the list measured of a row on screen, once it has) */
    contain-intrinsic-size: auto var(--fe-row-size, 48px);
    /* Even if inner nowrap/ellipsis truncation fails, never let row content
       bleed outside the card. */
    overflow: hidden;
  }

  /* A power density row is 22px plus the 1px divider, so the 48px estimate
     would make the scrollbar overshoot for rows never yet on screen. */
  :global([data-density='power']) .fe-msg-row {
    contain-intrinsic-size: auto var(--fe-row-size, 23px);
  }

  /* WebView2 mis-renders nowrap/ellipsis truncation inside content-visibility
     subtrees, so long card-view subjects were not cut off on Windows. Disable
     the off-screen rendering optimization there until the engine behaves.

     Phones too. WebKit has honored content-visibility since iOS 18 and Android
     WebViews do as well. A mobile row is taller than the 48px estimate, and
     checking a message, the bulk-action bar opening above the list, or a swipe
     resizes the list, so the engine re-decides which rows are on screen and
     paints the ones it skips as blank space for a moment: the list flashed
     empty. Phones then lay out every row, as WebKit before iOS 18 always did.
     A coarse pointer covers touch devices that report another OS, such as
     iPad Safari, which presents itself as a Mac. */
  :global(html[data-os='windows']) .fe-msg-row,
  :global(html[data-os='ios']) .fe-msg-row,
  :global(html[data-os='android']) .fe-msg-row {
    content-visibility: visible;
  }

  @media (pointer: coarse) {
    .fe-msg-row {
      content-visibility: visible;
      /* A long press on a row started text selection, which iOS ends with
         touchcancel and which took over the swipe and the list's scroll. */
      -webkit-user-select: none;
      user-select: none;
    }
  }

  /* Shared list layout tokens */
  :global(:root) {
    --fe-row-padding: 10px 5px;
    --fe-row-gap: 10px;
    --fe-row-font-size: calc(13px * var(--fe-text-scale, 1));
    --fe-row-from-font-size: calc(12px * var(--fe-text-scale, 1));
    --fe-row-date-font-size: calc(11px * var(--fe-text-scale, 1));
    --fe-row-preview-font-size: calc(12px * var(--fe-text-scale, 1));
    --fe-row-column-gap: 10px;
  }

  :global(.fe-layout-productivity) {
    --fe-row-padding: 8px 12px;
    --fe-row-gap: 8px;
    --fe-row-font-size: calc(11px * var(--fe-text-scale, 1));
    --fe-row-from-font-size: calc(11px * var(--fe-text-scale, 1));
    --fe-row-date-font-size: calc(11px * var(--fe-text-scale, 1));
    --fe-row-preview-font-size: calc(11px * var(--fe-text-scale, 1));
    --fe-row-column-gap: 12px;
  }

  /* ============================================
     COMPACT LAYOUT (PRODUCTIVITY MODE)
     ============================================ */

  /* Shell layout - full screen mode */
  :global(.fe-mailbox-shell.fe-layout-productivity) {
    display: flex;
    gap: 14px;
    min-height: 0;
    height: 100%;
  }

  /* Folders sidebar (desktop productivity layout only — mobile uses fixed drawer in mailbox.css) */
  @media (min-width: 821px) {
    :global(.fe-mailbox-shell.fe-layout-productivity .fe-folders) {
      width: var(--fe-sidebar-width, 280px);
      flex-shrink: 0;
      position: relative;
    }
  }

  /* Messages list panel */
  :global(.fe-mailbox-shell.fe-layout-productivity .fe-messages) {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  /* Messages list scrollable area - target the message list wrapper, not pagination */
  :global(.fe-mailbox-shell.fe-layout-productivity .fe-messages .fe-message-list-wrapper) {
    flex: 1;
    overflow-x: hidden;
    overflow-y: auto;
    min-height: 0;
  }

  /* Rows added above the ones on screen are kept in place by the list itself
     (see listAnchor); the engine's own scroll anchoring, where it has one,
     would move them a second time. */
  :global(.fe-message-list-wrapper) {
    overflow-anchor: none;
  }

  /* Reserve space for the fixed mobile bottom tab bar (56px + iOS home-indicator
     inset) so the last list rows aren't hidden behind it. */
  @media (max-width: 640px) {
    :global(.fe-mailbox-wrapper .fe-message-list-wrapper) {
      padding-bottom: calc(56px + env(safe-area-inset-bottom, 0px));
      /* Prevent native rubber-banding from consuming the pull-to-refresh
         gesture on iOS WKWebView. Without this, the browser's built-in
         overscroll bounce intercepts the touch before our JS handler fires. */
      overscroll-behavior-y: none;
    }
  }

  /* The same wherever a finger pulls to refresh (swipesEnabled): a tablet, or
     a phone turned sideways, wider than the rule above. */
  .fe-touch-list {
    overscroll-behavior-y: none;
  }

  /* Sideways on a row is the row's swipe (archive, delete). Left to the
     browser, Chrome took it for a swipe back to the page before. */
  [data-conversation-row] {
    touch-action: pan-y pinch-zoom;
  }

  /* Pagination should not grow */
  :global(.fe-mailbox-shell.fe-layout-productivity .fe-messages .fe-pagination) {
    flex-shrink: 0;
  }

  /* Hide messages when reader is open. Not where the reader is a fixed
     full-screen layer over the list (mailbox.css, max-width: 820px): there the
     list stays rendered underneath, so it keeps its scroll position and is not
     laid out again, row by row, when the message is closed. */
  @media (min-width: 821px) {
    :global(.fe-mailbox-shell.fe-layout-productivity.mobile-reader .fe-messages) {
      display: none;
    }
  }

  /* Reader hidden by default in compact mode */
  :global(.fe-mailbox-shell.fe-layout-productivity .fe-reader) {
    display: none;
  }

  /* Show reader when active */
  :global(.fe-mailbox-shell.fe-layout-productivity.mobile-reader .fe-reader) {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
  }

  /* Vertical split resizer (classic layout) */
  :global(.fe-mailbox-shell.fe-vertical-resizable) {
    display: grid !important;
    grid-template-columns:
      var(--fe-sidebar-width, 240px)
      var(--fe-message-fr, 1fr)
      var(--fe-resizer-width, 10px)
      var(--fe-reader-fr, 1.2fr) !important;
    gap: 0 !important;
  }

  :global(.fe-mailbox-shell.fe-vertical-resizable.fe-shell-collapsed) {
    display: grid !important;
    grid-template-columns:
      var(--fe-message-fr, 1fr)
      var(--fe-resizer-width, 10px)
      var(--fe-reader-fr, 1.2fr) !important;
    gap: 0 !important;
  }

  /* Reader below the list: rows instead of columns, the handle across. */
  :global(.fe-mailbox-shell.fe-vertical-resizable.fe-split-below) {
    grid-template-columns: var(--fe-sidebar-width, 240px) minmax(0, 1fr) !important;
    grid-template-rows:
      var(--fe-message-fr, 1fr)
      var(--fe-resizer-width, 10px)
      var(--fe-reader-fr, 1fr) !important;
  }

  :global(.fe-mailbox-shell.fe-vertical-resizable.fe-split-below.fe-shell-collapsed) {
    grid-template-columns: minmax(0, 1fr) !important;
  }

  :global(.fe-mailbox-shell.fe-split-below:not(.fe-shell-collapsed) > .fe-folders) {
    grid-column: 1;
    grid-row: 1 / -1;
  }

  :global(.fe-mailbox-shell.fe-split-below > .fe-messages) {
    grid-column: -2;
    grid-row: 1;
    min-height: 0;
  }

  :global(.fe-mailbox-shell.fe-split-below > .fe-vertical-resizer) {
    grid-column: -2;
    grid-row: 2;
    width: auto;
    min-width: 0;
    max-width: none;
    height: var(--fe-resizer-width, 10px);
    cursor: row-resize;
  }

  :global(.fe-mailbox-shell.fe-split-below > .fe-reader) {
    grid-column: -2;
    grid-row: 3;
    min-height: 0;
  }

  :global(.fe-mailbox-shell.fe-split-below > .fe-vertical-resizer)::before {
    top: 50%;
    bottom: auto;
    left: 0;
    right: 0;
    width: auto;
    height: 1px;
    transform: translateY(-50%);
  }

  :global(.fe-mailbox-shell.fe-split-below > .fe-vertical-resizer)::after {
    transform: translate(-50%, -50%) rotate(90deg);
  }

  /* Ensure grid children fill their cells and don't overflow */
  :global(.fe-mailbox-shell.fe-vertical-resizable > .fe-folders),
  :global(.fe-mailbox-shell.fe-vertical-resizable > .fe-messages),
  :global(.fe-mailbox-shell.fe-vertical-resizable > .fe-reader) {
    min-width: 0;
    width: 100%;
    max-width: 100%;
  }

  :global(.fe-mailbox-shell.fe-vertical-resizable > .fe-folders) {
    border-right: none;
  }

  :global(.fe-mailbox-shell.fe-vertical-resizable > .fe-messages) {
    overflow: hidden;
    border-left: none;
    border-right: none;
  }

  :global(.fe-mailbox-shell.fe-vertical-resizable > .fe-reader) {
    min-height: 0;
    overflow-x: auto;
    overflow-y: auto;
    border-left: none;
  }

  .fe-vertical-resizer,
  .fe-sidebar-resizer {
    display: none;
    border: none;
    background: transparent;
    width: var(--fe-resizer-width, 10px);
    min-width: var(--fe-resizer-width, 10px);
    max-width: var(--fe-resizer-width, 10px);
    cursor: col-resize;
    position: relative;
    padding: 0;
    margin: 0;
    touch-action: none;
    outline: none;
  }

  .fe-vertical-resizer {
    align-self: stretch;
    justify-self: stretch;
    z-index: 6;
    /* The panes either side have a top border (mailbox.css). Without one
       here, the line under the top bar broke where the resizer sits. */
    border-top: 1px solid var(--color-border);
  }

  /* On the sidebar's right edge, half to either side of it (placed by the
     sidebar's width, Mailbox markup). Always 12px to take hold of, whatever
     the width of the split handle. */
  .fe-sidebar-resizer {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 12px;
    min-width: 12px;
    max-width: 12px;
    z-index: 20;
  }

  .fe-vertical-resizer::before,
  .fe-sidebar-resizer::before {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    left: 50%;
    width: 1px;
    transform: translateX(-50%);
    background: color-mix(in srgb, var(--color-border) 82%, transparent);
    transition:
      background 0.15s ease,
      box-shadow 0.15s ease;
  }

  .fe-vertical-resizer::after,
  .fe-sidebar-resizer::after {
    content: '';
    position: absolute;
    top: 50%;
    left: 50%;
    width: 10px;
    height: 28px;
    transform: translate(-50%, -50%);
    border-radius: 999px;
    background:
      repeating-linear-gradient(
          to bottom,
          color-mix(in srgb, var(--color-muted-foreground) 96%, white 4%) 0 2px,
          transparent 2px 5px
        )
        center / 2px 14px no-repeat,
      color-mix(in srgb, var(--color-panel) 94%, var(--color-muted) 6%);
    box-shadow:
      0 0 0 1px color-mix(in srgb, var(--color-border) 72%, transparent),
      var(--elev-1);
    opacity: 0.98;
    transition:
      background 0.15s ease,
      box-shadow 0.15s ease,
      opacity 0.15s ease;
    pointer-events: none;
  }

  /* The sidebar's edge is its own border: the handle's line shows only
     when in use, over that border. */
  .fe-sidebar-resizer::before {
    background: transparent;
  }

  .fe-vertical-resizer:hover::before,
  .fe-vertical-resizer.fe-vertical-resizer-active::before,
  .fe-vertical-resizer:focus-visible::before,
  .fe-sidebar-resizer:hover::before,
  .fe-sidebar-resizer.fe-sidebar-resizer-active::before,
  .fe-sidebar-resizer:focus-visible::before {
    background: color-mix(in srgb, var(--color-accent) 78%, white 22%);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--color-accent) 18%, transparent);
  }

  .fe-vertical-resizer:hover::after,
  .fe-vertical-resizer.fe-vertical-resizer-active::after,
  .fe-vertical-resizer:focus-visible::after,
  .fe-sidebar-resizer:hover::after,
  .fe-sidebar-resizer.fe-sidebar-resizer-active::after,
  .fe-sidebar-resizer:focus-visible::after {
    background:
      repeating-linear-gradient(
          to bottom,
          color-mix(in srgb, var(--color-accent) 82%, white 18%) 0 2px,
          transparent 2px 5px
        )
        center / 2px 14px no-repeat,
      color-mix(in srgb, var(--color-panel) 88%, var(--color-accent) 12%);
    box-shadow:
      0 0 0 1px color-mix(in srgb, var(--color-accent) 20%, transparent),
      var(--elev-2);
    opacity: 1;
  }

  .fe-vertical-resizer:focus-visible,
  .fe-sidebar-resizer:focus-visible {
    outline: none;
  }

  .fe-sidebar-resizer-active,
  .fe-vertical-resizer-active {
    background: transparent;
  }

  @media (min-width: 901px) {
    .fe-vertical-resizer {
      display: block;
    }
  }

  /* Tighter padding for compact mode */
  :global(.fe-layout-productivity .fe-messages),
  :global(.fe-layout-productivity .fe-reader) {
    padding: 10px;
    min-height: 0;
  }

  /* Remove all padding on mobile — messages should be flush edge-to-edge */
  @media (max-width: 820px) {
    :global(.fe-layout-productivity .fe-messages),
    :global(.fe-messages) {
      padding: 0 !important;
      border: none !important;
    }
    :global(.fe-layout-productivity .fe-mailbox-wrapper) {
      padding-top: 0 !important;
    }
  }

  /* The reader toolbar is sticky (top:0) inside the padded, scrolling
     .fe-reader. Pull it full-bleed sideways (margins mirror .fe-reader padding:
     14px base, 10px productivity) so it spans edge to edge, and restore equal
     inner padding so the buttons keep their inset. */
  :global(.fe-reader) .fe-reader-toolbar {
    margin-left: -14px;
    margin-right: -14px;
    padding-left: 14px;
    padding-right: 14px;
  }
  :global(.fe-layout-productivity .fe-reader) .fe-reader-toolbar {
    margin-left: -10px;
    margin-right: -10px;
    padding-left: 10px;
    padding-right: 10px;
  }

  /* On a phone, 44px buttons with 20px icons crowded the row and pushed the
     last one (often the star) onto a second row. They are a little smaller
     here, and on a narrow phone they give up some width before they wrap. */
  .fe-reader-toolbar-phone {
    gap: 0.25rem;
  }
  .fe-reader-toolbar-phone .fe-reader-action {
    height: 2.5rem;
    width: 2.5rem;
    min-width: 1.75rem;
    flex: 0 1 2.5rem;
  }
  .fe-reader-toolbar-phone .fe-reader-action :global(svg) {
    height: 1.125rem;
    width: 1.125rem;
  }
  .fe-reader-toolbar-actions {
    gap: 0.125rem;
  }

  /* The container's top padding sits ABOVE where the toolbar sticks (top:0
     pins it below the padding, not at the true top), exposing the pane
     background in that strip. A pseudo-element that rides with the toolbar
     paints that strip with the toolbar's own background, sealing the gap
     whether scrolled or not. Height matches the .fe-reader top padding. */
  :global(.fe-reader) .fe-reader-toolbar::before {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    bottom: 100%;
    height: 14px;
    background: var(--color-panel);
  }
  :global(.fe-layout-productivity .fe-reader) .fe-reader-toolbar::before {
    height: 10px;
  }

  /* In a narrow list Catch me up shows its sparkle alone (its name is its
     tooltip), so the folder's name keeps its room in every language and the
     row is not cut off at the pane's edge. */
  .fe-messages > .fe-list-toolbar {
    container: fe-list-toolbar / inline-size;
  }
  @container fe-list-toolbar (max-width: 560px) {
    .fe-catch-up-label {
      display: none;
    }
  }

  /* Mailbox wrapper needs flex layout to fill height */
  .fe-mailbox-wrapper {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }

  /* Shell needs to fill remaining space */
  .fe-mailbox-wrapper > .fe-mailbox-shell {
    flex: 1;
    min-height: 0;
  }

  :global(.fe-layout-productivity .fe-mailbox-wrapper) {
    padding-top: 6px;
  }

  /* Remove wrapper padding-top on mobile */
  @media (max-width: 820px) {
    :global(.fe-layout-productivity .fe-mailbox-wrapper),
    :global(.fe-mailbox-wrapper) {
      padding-top: 0 !important;
    }
  }

  /* Conversation, thread, message, and reader styles moved to Tailwind */

  /* Folder sidebar layout - push storage to bottom on desktop */
  /* Only apply flex layout on desktop; mobile uses display:none/block from mailbox.css */
  @media (min-width: 821px) {
    aside.fe-folders {
      display: flex;
      flex-direction: column;
      height: calc(100dvh - 60px);
      padding: 12px 12px 10px;
      position: relative;
    }
  }

  /* Mobile sidebar when open */
  @media (max-width: 820px) {
    /* Sized by the drawer's top and bottom (mailbox.css): a 100dvh height
       below a top offset ran past the bottom of the screen, so the last
       folders and the storage figures could not be reached. */
    aside.fe-folders.fe-folders-open {
      display: flex;
      flex-direction: column;
      height: auto;
      max-height: none;
      padding: 12px 12px calc(10px + var(--sai-bottom, env(safe-area-inset-bottom, 0px)));
      overscroll-behavior: contain;
    }
  }

  /* Highlight drop targets */
  .fe-drag-over {
    background: color-mix(in srgb, var(--action-primary-bg) 10%, transparent) !important;
    border-left: 3px solid var(--action-primary-bg);
    box-shadow: none !important;
  }

  /* Show move preview on folder hover */
  .fe-drag-over::after {
    content: attr(data-drop-label);
    position: absolute;
    inset-inline-end: 12px;
    top: 50%;
    transform: translateY(-50%);
    font-size: calc(11px * var(--fe-text-scale, 1));
    color: var(--fg-link);
    font-weight: 500;
    pointer-events: none;
    z-index: 10;
  }

  /* No min-height growth during drag. Forcing every folder row to 44px while
     body.dragging was set pushed the whole tree downward the instant a drag
     started — shifting the user's intended drop target out from under the
     cursor (the same disorientation the removed spring-load expand caused).
     The default ~36px rows are an ample mouse drop target on desktop. */

  /* Prevent text selection during drag */
  :global(body.dragging) {
    user-select: none;
    -webkit-user-select: none;
  }

  /* A word of the search in a result row: the row's own text colour on a
     yellow wash, light enough to read in the light and the dark theme. */
  .fe-search-mark {
    background: color-mix(in srgb, #facc15 45%, transparent);
    color: inherit;
    font: inherit;
    border-radius: 2px;
  }
  :global(.dark) .fe-search-mark {
    background: color-mix(in srgb, #facc15 32%, transparent);
  }

  /* Active / selected message highlight */
  .msg-active {
    background: color-mix(in srgb, var(--action-primary-bg) 10%, transparent);
    box-shadow: inset 3px 0 0 0 var(--action-primary-bg);
  }

  /* ============================================
     SIDEBAR RESIZER
     ============================================ */

  @media (min-width: 821px) {
    .fe-sidebar-resizer {
      display: block;
    }
  }

  /* ============================================
     COLLAPSIBLE SIDEBAR BOTTOM
     ============================================ */
  .fe-sidebar-bottom-toggle {
    cursor: pointer;
    user-select: none;
  }

  .fe-sidebar-bottom-toggle .fe-chevron {
    transition: transform 0.2s ease;
  }

  .fe-sidebar-bottom-toggle .fe-chevron.fe-collapsed {
    transform: rotate(-90deg);
  }
</style>
