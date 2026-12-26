<script lang="ts">
  import { tick, onMount, onDestroy, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { get, writable } from 'svelte/store';
  import { Editor, Node } from '@tiptap/core';
  import StarterKit from '@tiptap/starter-kit';
  import LinkBase from '@tiptap/extension-link';
  import Placeholder from '@tiptap/extension-placeholder';
  import Highlight from '@tiptap/extension-highlight';
  import Underline from '@tiptap/extension-underline';
  import TextStyle from '@tiptap/extension-text-style';
  import TextAlign from '@tiptap/extension-text-align';
  import Color from '@tiptap/extension-color';
  import FontFamily from '@tiptap/extension-font-family';
  import { ImageWithSize } from '../utils/compose-image';
  import { attachmentSizeAdvice, FORWARD_EMAIL_MESSAGE_LIMIT } from '../utils/attachment-size';
  import { filesToPaste } from '../utils/paste-files';

  // Custom Link extension that doesn't extend to new text typed after a link
  const Link = LinkBase.extend({
    inclusive: false,
  });

  import Table from '@tiptap/extension-table';
  import TableRow from '@tiptap/extension-table-row';
  import TableCell from '@tiptap/extension-table-cell';
  import TableHeader from '@tiptap/extension-table-header';
  import { attachmentThumbnail, releaseAttachmentThumbnail } from '../utils/attachment-thumbnail';
  import {
    htmlToPlainText,
    quoteShowsImages,
    restoreBlockedImages,
    sanitizeQuotedHtml,
    stripUntrustedRawQuotes,
  } from '../utils/sanitize.js';
  import {
    editorHtmlForSending,
    FontSize,
    hasRichFormatting,
    TextDirection,
  } from '../utils/compose-format';
  import { keyboardShortcuts } from '../utils/keyboard-shortcuts';
  import { buildEncryptedPayload, buildSignedPayload } from '../utils/pgp-send';
  import { readPgpKeys } from '../utils/pgp-local';
  import { pinRetriesText, systemGpgEnabled, type AskPin } from '../utils/pgp-system-gpg';
  import PassphraseModal from './PassphraseModal.svelte';
  import { recipientKeyCoverage } from '../utils/pgp-recipients';
  import { pickFiles } from '../utils/file-picker';
  import { isTauriDesktop, isTouchPrimary } from '../utils/platform';
  import { i18n, t } from '../utils/i18n';
  import { Remote } from '../utils/remote';
  import { requireMailBackend } from '../backends';
  import { isDemoBlockedError, isDemoMode, showDemoBlockedToast } from '../utils/demo-mode';
  import {
    getContacts,
    getRecentRecipients,
    mergeRecentAddresses,
    mergeRecipientSources,
    searchRecipients,
  } from '../utils/contact-cache';
  import { Accounts, Local } from '../utils/storage';
  import { db } from '../utils/db';
  import { getMessageApiId } from '../utils/sync-helpers';
  import { extractDisplayName, isValidEmail, linkHref, normalizeEmail } from '../utils/address.ts';
  import {
    formatFromHeader,
    isFromHeaderRejection,
    listSendableAccounts,
    missingSenderMessage,
    resolveSenderAuth,
    senderRequestOptions,
    type SendableAccount,
  } from '../utils/send-as';
  import {
    getCatchallCredentialFor,
    listCatchallAddresses,
    listCatchallDomains,
    rememberCatchallAddress,
  } from '../utils/catchall-credentials';
  import { findIdentity, listIdentities, type Identity } from '../utils/identities';
  import { getAuthHeaderForAccount } from '../utils/auth';
  import {
    MAX_SCHEDULE_LEAD_MS,
    mayHaveBeenAccepted,
    queueEmail,
    scheduleEmail,
  } from '../utils/outbox-service';
  import { needsOutgoingServer, sendsThroughOutbox, transportFor } from '../backends/smtp-account';
  import { capabilitiesVersion } from '../backends/capabilities';
  import {
    forgetPendingSend,
    markPendingSendQueued,
    persistPendingSend,
  } from '../utils/pending-send';
  import {
    saveSentCopy,
    buildOptimisticSentSource,
    resolveSentFolderForAccount,
  } from '../utils/sent-copy.js';
  import { parseMailto, mailtoToPrefill } from '../utils/mailto';
  import {
    saveDraft,
    draftsGoThroughMainWindow,
    removeDraftMessageThroughMainWindow,
    getDraft,
    deleteDraft,
    listDrafts,
    createAutosaveTimer,
    draftHasContent,
  } from '../utils/draft-service';
  import { shouldShowAttachmentReminder } from '../utils/attachment-reminder';
  import { isOnline as checkIsOnline } from '../utils/network-status';
  import {
    attachmentReminder,
    getEffectiveSettingValue,
    profileName,
    getProfileNameFor,
    LocalSettings,
  } from '../stores/settingsStore';
  import { applySignatureHtml, applySignaturePlain, isSignatureEmpty } from '../utils/signature';
  import { clearReviewLabel } from '../utils/ai/review-label';
  import { markOriginalAnswered } from '../utils/answered-flag';
  import { createMessageId } from '../utils/message-id';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Textarea } from '$lib/components/ui/textarea';
  import { Label } from '$lib/components/ui/label';
  import { Badge } from '$lib/components/ui/badge';
  import * as Dialog from '$lib/components/ui/dialog';
  import * as Alert from '$lib/components/ui/alert';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import { withFixedShortcut, withShortcut } from '../stores/shortcutTooltips';
  import * as Select from '$lib/components/ui/select';
  import { Separator } from '$lib/components/ui/separator';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import Send from '@lucide/svelte/icons/send';
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import Paperclip from '@lucide/svelte/icons/paperclip';
  import Save from '@lucide/svelte/icons/save';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Minus from '@lucide/svelte/icons/minus';
  import Maximize2 from '@lucide/svelte/icons/maximize-2';
  import Minimize2 from '@lucide/svelte/icons/minimize-2';
  import X from '@lucide/svelte/icons/x';
  import MoreVertical from '@lucide/svelte/icons/more-vertical';
  import Clock from '@lucide/svelte/icons/clock';
  import Link2 from '@lucide/svelte/icons/link-2';
  import ImageIcon from '@lucide/svelte/icons/image';
  import Smile from '@lucide/svelte/icons/smile';
  import Type from '@lucide/svelte/icons/type';
  import Bold from '@lucide/svelte/icons/bold';
  import Italic from '@lucide/svelte/icons/italic';
  import UnderlineIcon from '@lucide/svelte/icons/underline';
  import List from '@lucide/svelte/icons/list';
  import ListOrdered from '@lucide/svelte/icons/list-ordered';
  import Quote from '@lucide/svelte/icons/quote';
  import Code from '@lucide/svelte/icons/code';
  import AlignLeft from '@lucide/svelte/icons/align-left';
  import AlignCenter from '@lucide/svelte/icons/align-center';
  import AlignRight from '@lucide/svelte/icons/align-right';
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Plus from '@lucide/svelte/icons/plus';
  import Archive from '@lucide/svelte/icons/archive';
  import RemoveFormatting from '@lucide/svelte/icons/remove-formatting';
  import FileText from '@lucide/svelte/icons/file-text';
  import Lock from '@lucide/svelte/icons/lock';
  import LockOpen from '@lucide/svelte/icons/lock-open';
  import Signature from '@lucide/svelte/icons/signature';
  import LayoutTemplate from '@lucide/svelte/icons/layout-template';
  import AiComposeMenu from './components/AiComposeMenu.svelte';
  import AiReplyChips from './components/AiReplyChips.svelte';
  import AiReviewBar from './components/AiReviewBar.svelte';
  import AiSelectionMenu from './components/AiSelectionMenu.svelte';
  import AiSubjectSuggest from './components/AiSubjectSuggest.svelte';
  import { AiReview } from '../utils/ai/ai-review';
  import {
    applyToTextarea,
    editorOwnEnd,
    editorOwnTextEmpty,
    insertIntoEditor,
    readEditor,
    readTextarea,
    textareaOwnTextEmpty,
    type ApplyTarget,
    type EditorSnapshot,
  } from '../utils/ai/compose-edit';
  import { createComposeAi } from '../utils/ai/compose-session';
  import { markdownToPlain } from '../utils/ai/format';
  import { aiDock } from '../stores/aiDock';
  import { aiConfigVersion, aiFeatureOn } from '../utils/ai/config';
  import TemplateMenu from './components/TemplateMenu.svelte';
  import TemplateBlanksBar from './components/TemplateBlanksBar.svelte';
  import TemplateEditor from './components/TemplateEditor.svelte';
  import {
    BLANK_OPEN,
    blankNames,
    blanksAsText,
    fillText,
    FIRST_NAME,
    firstNameFrom,
    newTemplateId,
    templateSubjectFor,
    textToTemplateHtml,
    TODAY,
    type MailTemplate,
  } from '../utils/templates';
  import { templateHtmlFor } from '../utils/template-html';
  import {
    editorBlanks,
    editorChecks,
    fillBlanks,
    insertTemplateHtml,
    insertTemplatePlain,
    ownHtml,
    plainBlankNames,
    plainChecks,
    replacePlainBlanks,
    selectBlank,
    selectPlainBlank,
    slashQuery,
    TemplateBlanks,
    type SlashQuery,
  } from '../utils/template-blanks';

  interface ToastApi {
    show?: (message: string, type?: string) => void;
  }

  interface ComposeApi {
    open?: (options?: any) => void;
    close?: () => void;
    reply?: (options?: any) => void;
    forward?: (options?: any) => void;
    setContacts?: (list?: unknown[]) => void;
    setToList?: (list?: unknown[]) => void;
    isVisible?: () => boolean;
    isMinimized?: () => boolean;
    saveDraft?: () => void;
    updateReplyBody?: (body?: string, options?: { focusTop?: boolean }) => void;
    setSentFolder?: (folder: string) => void;
    visibility?: { subscribe: (fn: (val: boolean) => void) => () => void };
  }

  interface Props {
    toasts?: ToastApi | null;
    registerApi?: (api: ComposeApi) => void;
    onSent?: (result?: unknown) => void;
    /** Starts signing in another account, so it can be picked as From. */
    onAddAccount?: () => void;
    /** Open the server settings, for an account that cannot send yet. */
    onSetUpSending?: () => void;
    /** Open Settings > Templates. */
    onManageTemplates?: () => void;
    nativeWindow?: boolean;
  }

  let {
    toasts = null,
    registerApi = () => {},
    onSent = () => {},
    onAddAccount,
    onSetUpSending,
    onManageTemplates,
    nativeWindow = false,
  }: Props = $props();

  let visible = $state(false);
  // Sent folder resolved by the main window and passed in via the compose
  // window handshake — the native compose window has no IDB folder store of
  // its own. Null in the in-app (non-native) compose, which resolves normally.
  let nativeSentFolder = $state<string | null>(null);
  const visibility = writable(false);
  let expanded = $state(false);
  let minimized = $state(false);
  const minimizedState = writable(false);
  let compact = $state(false);
  const compactState = writable(false);
  // Phones and tablets open compose full screen. On a tablet the desktop
  // panel was a 560px box in the corner with the on-screen keyboard over
  // half of it, so the md: placements below are left off there.
  const fullScreen = isTouchPrimary();
  const floating = $derived(!nativeWindow && !expanded && !fullScreen);
  const centered = $derived(!nativeWindow && expanded && !fullScreen);
  let showMobileMenu = $state(false);
  let showScheduleModal = $state(false);
  let showSendDropdown = $state(false);
  let showScheduleConfirm = $state(false);
  let scheduleDate = $state('');
  let scheduleTime = $state('');
  let scheduleMeridiem = $state<'AM' | 'PM'>('AM');
  let showScheduleTimePicker = $state(false);
  let fromAddress = $state('');
  // From menu: the active account plus the other accounts signed in on this
  // device, then one "other address" entry per domain with a saved catch-all
  // password. The API only accepts a From address with that alias's own
  // credentials or its domain's catch-all password.
  let sendableAccounts = $state<SendableAccount[]>([]);
  let catchallDomains = $state<string[]>([]);
  // Addresses on those domains sent from before (remembered after each send)
  let catchallAddresses = $state<string[]>([]);
  // Set while sending from a typed address on a catch-all domain: the From
  // line becomes an input for the part before the @.
  let customFromDomain = $state('');
  let customFromLocal = $state('');
  let customFromInputEl = $state<HTMLInputElement | undefined>();
  // Another address the sending account goes by (utils/identities.ts), when
  // one is chosen. The message still goes out as that account, so
  // sendingAddress stays the account; only the From line is the identity's.
  let identity = $state<Identity | null>(null);
  // The identities of each account in the From menu, by account as listed.
  let identitiesByAccount = $state<Record<string, Identity[]>>({});
  let toInput = $state('');
  let ccInput = $state('');
  let bccInput = $state('');
  let subject = $state('');
  let body = $state('');
  const getPlainTextDefault = () => Boolean(getEffectiveSettingValue('compose_plain_default'));
  let isPlainText = $state(getPlainTextDefault());
  let sending = $state(false);
  let error = $state('');
  let success = $state('');
  let attachments = $state<unknown[]>([]);
  let attachmentError = $state('');
  const activeAccount = () => Local.get('email') || '';
  // Reactive copy of the active account for the From line. Local storage is
  // not reactive and switching accounts does not reload the page, so deriving
  // from activeAccount() alone kept showing whichever account was active when
  // the From line first rendered, and picking the now-active account in the
  // menu changed nothing (fromAddress was already '').
  //
  // A message being written keeps the sender it was showing: its From must
  // not silently move to the account switched to. The copy is refreshed
  // before a send too, since some switches send no event (adding an account,
  // a device sync): a stale copy named the old account as the active one,
  // and the message went out with the new account's credentials.
  let activeEmail = $state(activeAccount());
  // The account the message was started in. Its draft is saved to that
  // account, not to whichever is active when an autosave runs: after a
  // switch it went to the new account's Drafts, with its credentials.
  let draftAccount = $state('');
  // The account the message being sent belongs to, read when its payload is
  // built: the send resets the form (and draftAccount) before the main window
  // cleans up its draft and flags the message it answered.
  let sendOwnerAccount = '';
  const syncActiveEmail = () => {
    const previous = activeEmail;
    activeEmail = activeAccount();
    if (!visible || !previous || sameEmail(previous, activeEmail)) return;
    if (!draftHasContent(getDraftData())) {
      // Nothing written yet: the composer follows the switch.
      draftAccount = activeEmail;
    } else if (!fromAddress && !customFromDomain) {
      fromAddress = previous;
    }
  };
  const sameEmail = (a: string, b: string) => normalizeEmail(a) === normalizeEmail(b);

  const refreshSendableAccounts = () => {
    syncActiveEmail();
    let accounts: Array<{ email?: string }> = [];
    try {
      accounts = Accounts.getAll() || [];
    } catch {
      accounts = [];
    }
    sendableAccounts = listSendableAccounts(
      accounts.map((acct) => ({ email: acct?.email, name: getProfileNameFor(acct?.email || '') })),
      activeEmail,
      // An account that sends through its own outgoing server needs no API
      // credentials to be offered.
      (email) => Boolean(getAuthHeaderForAccount(email)) || transportFor(email) === 'smtp',
    );
    catchallDomains = listCatchallDomains();
    catchallAddresses = listCatchallAddresses();
    // Only an account that sends through its own server has them.
    identitiesByAccount = Object.fromEntries(
      sendableAccounts
        .filter((acct) => sendsThroughOutbox(acct.email))
        .map((acct) => [acct.email, listIdentities(acct.email)] as const)
        .filter(([, list]) => list.length),
    );
  };

  const customFromAddress = $derived(
    customFromDomain && customFromLocal.trim()
      ? `${customFromLocal.trim()}@${customFromDomain}`
      : '',
  );
  const sendingAddress = $derived(
    customFromDomain ? customFromAddress : fromAddress || activeEmail,
  );
  // The address to send as when it isn't the active account; null means active.
  const sendAsAccount = $derived(
    sendingAddress && !sameEmail(sendingAddress, activeEmail) ? sendingAddress : null,
  );
  // An account on a custom server with no outgoing server yet. The message
  // can still be written and saved as a draft; Send would only fail.
  const cannotSendYet = $derived.by(() => {
    void $capabilitiesVersion;
    return needsOutgoingServer(sendAsAccount || activeAccount());
  });

  // Leaves for Settings: the main window closes this composer first, saving
  // the draft, as for adding an account.
  const setUpSending = async () => {
    if (!nativeWindow) await closeComposer();
    onSetUpSending?.();
  };

  // Also leaves for Settings. The compose window stays open beside it.
  const manageTemplates = async () => {
    closeTemplates();
    if (!nativeWindow) await closeComposer();
    onManageTemplates?.();
  };

  const accountDisplayName = $derived(
    sendAsAccount ? getProfileNameFor(sendAsAccount) : $profileName || '',
  );
  // What the From line of the message says.
  const fromHeaderAddress = $derived(identity?.email || sendingAddress);
  const fromDisplayName = $derived(
    identity ? identity.name || accountDisplayName : accountDisplayName,
  );

  // Prefill, drafts and replies name an address; keep it only when it is an
  // account we can send as, otherwise fall back to the active account.
  const selectFrom = (address: string) => {
    refreshSendableAccounts();
    customFromDomain = '';
    customFromLocal = '';
    identity = null;
    const match = sendableAccounts.find((acct) => sameEmail(acct.email, address || ''));
    if (match) {
      fromAddress = sameEmail(match.email, activeEmail) ? '' : match.email;
      return;
    }
    // Another address of one of those accounts: the account sends it.
    const own = findIdentity(address, Object.keys(identitiesByAccount));
    if (own) {
      fromAddress = sameEmail(own.account, activeEmail) ? '' : own.account;
      identity = own.identity;
      return;
    }
    fromAddress = '';
    // A draft (or the desktop compose window) sent from an address on a
    // catch-all domain keeps that address.
    const credential = isValidEmail(address || '') ? getCatchallCredentialFor(address) : null;
    if (credential) {
      customFromDomain = credential.domain;
      customFromLocal = address.slice(0, address.lastIndexOf('@'));
    }
  };

  const startCustomFrom = async (domain: string) => {
    identity = null;
    fromAddress = '';
    customFromDomain = domain;
    customFromLocal = '';
    await tick();
    customFromInputEl?.focus();
  };

  /** Request options that authenticate as the From address. Null when its credentials are gone. */
  const sendAsRequestOptions = (): { authHeader?: string } | null => {
    // (the active account can change while a send waits, on the PIN prompt)
    syncActiveEmail();
    // Sent by the main window's outbox through the account's own server.
    if (sendsThroughOutbox(sendAsAccount || activeAccount())) return {};
    const sender = resolveSenderAuth(sendAsAccount, activeAccount());
    return sender ? senderRequestOptions(sender) : null;
  };

  const missingSenderError = () => missingSenderMessage(sendAsAccount || sendingAddress);

  const describeSendError = (message: string) =>
    isFromHeaderRejection(message)
      ? i18n.t('ui.mail.compose.fromRejected', { address: sendingAddress, message })
      : message;
  let attachmentLoading = $state(0);
  // Settles once the files picked so far have been read.
  let attachmentReads: Promise<unknown> = Promise.resolve();
  let attachInputEl: HTMLInputElement | undefined;
  let imageInputEl: HTMLInputElement | undefined;
  let showEmoji = $state(false);
  let showLinkModal = $state(false);
  let linkUrl = $state('');
  let savedLinkSelection = $state<{ from: number; to: number } | null>(null);
  let showAttachmentReminderModal = $state(false);
  let attachmentReminderKeyword = $state('');
  let showDiscardModal = $state(false);
  // The minimized draft the question is about; null for the open message.
  let minimizedToDiscard = $state<unknown>(null);
  let showPlainTextConfirm = $state(false);

  // Manual outbound encryption. The server already encrypts opportunistically
  // when it can find a key over WKD, but that is invisible and cannot be
  // forced; this is the override, and it uses only keys the user pinned.
  let encryptEnabled = $state(false);
  // The chips plus whatever is still typed in the field, so an address typed
  // and sent without leaving the field is not dropped.
  const withPendingRecipients = (list: string[], input: string) => {
    const seen = new Set<string>();
    return [...list, ...splitRecipientTokens(input)].filter((entry) => {
      const key = normalizeEmail(entry) || entry;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  // Bcc is left out on purpose: an encrypted send refuses it (see pgp-send),
  // so counting it here would show a green banner for a send that will fail.
  // Only full addresses count: a name still being typed is not a recipient yet.
  const encryptRecipients = $derived.by(() =>
    [...withPendingRecipients(toList, toInput), ...withPendingRecipients(ccList, ccInput)].filter(
      (entry) => isValidEmail(entry),
    ),
  );
  const encryptHasBcc = $derived.by(() =>
    withPendingRecipients(bccList, bccInput).some((a) => String(a).trim()),
  );
  const encryptCoverage = $derived(recipientKeyCoverage(encryptRecipients));
  const encryptReady = $derived(encryptCoverage.allCovered && !encryptHasBcc);

  const toggleEncrypt = () => {
    encryptEnabled = !encryptEnabled;
    markDraftDirty();
    if (encryptEnabled && encryptCoverage.missing.length) {
      toasts?.show?.(
        i18n.t('ui.mail.compose.noPublicKeyToast', {
          addresses: encryptCoverage.missing.join(', '),
        }),
        'warning',
      );
    }
  };
  // Sign without encrypting (RFC 3156 multipart/signed). Encrypting signs as
  // well, so this only matters while encryption is off. Offered only when the
  // account has a private key.
  let signEnabled = $state(false);
  // A key held by the app, or a YubiKey / smartcard through the system gpg
  // (desktop, turned on in Settings).
  const accountHasSigningKey = () =>
    readPgpKeys(activeAccount() || undefined).length > 0 ||
    systemGpgEnabled(activeAccount() || 'default');
  let hasSigningKey = $state(accountHasSigningKey());
  // The YubiKey PIN, when gpg-agent's own pinentry cannot run. Compose has its
  // own dialog: on desktop it is a separate window without the main one's.
  type PinDialog = {
    open: (
      name?: string,
      options?: Record<string, unknown>,
    ) => Promise<{ passphrase: string; remember: boolean }>;
  };
  let pinDialog: PinDialog | null = null;
  const askCardPin: AskPin = async ({ retries, error: pinError }) => {
    if (!pinDialog) return null;
    try {
      const res = await pinDialog.open('', {
        title: i18n.t('ui.mail.compose.unlockYubiKey'),
        description: `${i18n.t('ui.mail.compose.unlockYubiKeyHint')}${pinRetriesText(retries)}`,
        label: 'PIN',
        submitLabel: i18n.t('compose.sign'),
        allowRemember: false,
        error: pinError,
      });
      return res?.passphrase || null;
    } catch {
      return null;
    }
  };
  const toggleSign = () => {
    signEnabled = !signEnabled;
    markDraftDirty();
  };
  let showCc = $state(false);
  let showBcc = $state(false);
  let showReplyTo = $state(false);
  let linkInputEl = $state<ReturnType<typeof Input> | undefined>();
  // null (not undefined) so bind:ref matches the Input/Textarea components'
  // `ref = $bindable(null)` fallback (Svelte rejects bind:ref to undefined).
  let subjectInputEl = $state<HTMLInputElement | null>(null);
  let plainTextInputEl = $state<HTMLTextAreaElement | null>(null);
  let lastFocusedField = $state('to');
  const MAX_MINIMIZED_DRAFTS = 3;
  let minimizedDrafts = $state<unknown[]>([]);
  let activeDraftKey = $state<string | null>(null);
  // Settles once the send is over. The form is the sent message's until then.
  let sendUnderWay = $state.raw<Promise<void> | null>(null);
  let minimizedDraftSequence = 0;
  const IMAGE_EXTENSIONS = new Set([
    'apng',
    'avif',
    'bmp',
    'gif',
    'heic',
    'heif',
    'jpeg',
    'jpg',
    'png',
    'svg',
    'tiff',
    'webp',
  ]);

  const getAttachmentName = (att: unknown) =>
    (att as Record<string, unknown>)?.name ||
    (att as Record<string, unknown>)?.filename ||
    $t('ui.mail.messageTab.attachment');

  const formatAttachmentSize = (bytes = 0) => {
    if (!bytes) return '0 KB';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const isImageAttachment = (att: unknown) => {
    const type =
      (att as Record<string, unknown>)?.contentType ||
      (att as Record<string, unknown>)?.mimeType ||
      (att as Record<string, unknown>)?.type ||
      '';
    if ((type as string).startsWith('image/')) return true;
    const name = (getAttachmentName(att) as string).toLowerCase();
    const ext = name.includes('.') ? name.split('.').pop() : '';
    return ext ? IMAGE_EXTENSIONS.has(ext) : false;
  };

  // Small previews of the image attachments (utils/attachment-thumbnail.ts),
  // made once per attachment and freed when it leaves the draft.
  const thumbnails = new SvelteMap<unknown, string>();
  $effect(() => {
    const current = new Set(attachments);
    untrack(() => {
      for (const att of current) {
        if (!isImageAttachment(att) || thumbnails.has(att)) continue;
        thumbnails.set(att, '');
        attachmentThumbnail(att).then((url) => {
          if (thumbnails.has(att)) thumbnails.set(att, url);
        });
      }
      for (const att of [...thumbnails.keys()]) {
        if (current.has(att)) continue;
        thumbnails.delete(att);
        releaseAttachmentThumbnail(att);
      }
    });
  });

  const getAttachmentBadge = (att: unknown) => {
    if (isImageAttachment(att)) return 'IMG';
    const name = getAttachmentName(att) as string;
    const ext = name.includes('.') ? name.split('.').pop() : '';
    return ext ? ext.slice(0, 4).toUpperCase() : 'FILE';
  };

  const attachmentCards = $derived(
    attachments.map((att: unknown) => ({
      att,
      name: getAttachmentName(att),
      sizeLabel: formatAttachmentSize((att as { size?: number })?.size || 0),
      isImage: isImageAttachment(att),
      previewUrl: thumbnails.get(att) || '',
      badge: getAttachmentBadge(att),
    })),
  );

  // The bytes of the files on this draft, as they will be sent. The
  // terminal client (src/cli/attachments.ts) reads it from the compose
  // window to keep a message under the server's size limit.
  const attachmentBytes = $derived(
    attachments.reduce((total: number, att: unknown) => {
      const { content, size } = att as { content?: unknown; size?: number };
      if (typeof content === 'string') {
        // (copied only when it has line breaks: a file read here has none)
        const base64 = /\s/.test(content) ? content.replace(/\s/g, '') : content;
        const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
        return total + Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
      }
      const data = (content as { data?: unknown } | null)?.data;
      if (Array.isArray(data)) return total + data.length;
      return total + (Number(size) || 0);
    }, 0),
  );

  // Said before sending: a refusal for size otherwise arrives as a bounce.
  // Forward Email's limit is known; a custom server only says its own when
  // the message is handed to it.
  const sizeAdvice = $derived(
    attachmentSizeAdvice(
      attachmentBytes,
      transportFor(Local.get('email') || '') === 'smtp' ? null : FORWARD_EMAIL_MESSAGE_LIMIT,
    ),
  );

  let focusedField = $state('to');
  interface RecipientOption {
    email: string;
    name: string;
    company: string;
    count: number;
    lastUsed: number;
    isContact: boolean;
  }
  const RECIPIENT_OPTIONS_TTL_MS = 60 * 1000;
  let contactOptions = $state<RecipientOption[]>([]);
  let editorView = $state<Editor | null>(null);

  const encodeRawHtml = (value: string) => {
    if (!value) return '';
    try {
      return btoa(unescape(encodeURIComponent(value)));
    } catch {
      return '';
    }
  };

  const decodeRawHtml = (value: string) => {
    if (!value) return '';
    try {
      return decodeURIComponent(escape(atob(value)));
    } catch {
      return '';
    }
  };

  // Custom Blockquote that skips data-raw-html blockquotes (handled by RawHtmlQuote)
  const SafeBlockquote = Node.create({
    name: 'blockquote',
    group: 'block',
    content: 'block+',
    defining: true,
    parseHTML() {
      return [
        {
          tag: 'blockquote',
          // Skip blockquotes that have data-raw-html — those are RawHtmlQuote atoms
          getAttrs: (dom: HTMLElement) => (dom.hasAttribute('data-raw-html') ? false : null),
        },
      ];
    },
    renderHTML() {
      return ['blockquote', 0];
    },
    addCommands() {
      return {
        toggleBlockquote:
          () =>
          ({ commands }) =>
            commands.toggleWrap('blockquote'),
      };
    },
  });

  // The raw quotes (`data-raw-html` values) this editor has held: the ones
  // the app put in (reply, forward, a reopened draft), so that one cut and
  // pasted back keeps its original HTML while one pasted from elsewhere does
  // not (see stripUntrustedRawQuotes).
  const trustedRawQuotes = new Set<string>();
  const rememberRawQuotes = (doc: {
    descendants: (
      fn: (node: {
        type: { name: string };
        attrs: Record<string, unknown>;
        isTextblock: boolean;
      }) => boolean | void,
    ) => void;
  }) => {
    doc.descendants((node) => {
      if (node.type.name === 'rawHtmlQuote') {
        if (typeof node.attrs.raw === 'string' && node.attrs.raw)
          trustedRawQuotes.add(node.attrs.raw);
        return false;
      }

      // (a raw quote is a block, never inside a paragraph)
      return !node.isTextblock;
    });
  };

  const RawHtmlQuote = Node.create({
    name: 'rawHtmlQuote',
    priority: 1000,
    group: 'block',
    atom: true,
    selectable: true,
    draggable: false,
    isolating: true,
    addAttributes() {
      return {
        raw: { default: '' },
        variant: { default: 'reply' },
      };
    },
    parseHTML() {
      return [
        {
          tag: 'blockquote[data-raw-html]',
          priority: 1000,
          getAttrs: (dom: HTMLElement) => ({
            raw: dom.getAttribute('data-raw-html') || '',
            variant: dom.getAttribute('data-raw-variant') || 'reply',
          }),
        },
      ];
    },
    renderHTML({ HTMLAttributes }: { HTMLAttributes: Record<string, unknown> }) {
      const { raw, variant, ...rest } = HTMLAttributes;
      const classes = ['raw-quote', variant === 'forward' ? 'forward-quote' : 'reply-quote']
        .filter(Boolean)
        .join(' ');
      return [
        'blockquote',
        {
          ...rest,
          class: classes,
          'data-raw-html': raw || '',
          'data-raw-variant': variant || 'reply',
        },
      ];
    },
    addNodeView() {
      return ({ node }: { node: { type: unknown; attrs: Record<string, unknown> } }) => {
        let currentNode = node;
        const dom = document.createElement('blockquote');
        const inner = document.createElement('div');
        inner.className = 'raw-quote-inner';
        dom.setAttribute('contenteditable', 'false');
        dom.appendChild(inner);
        const render = () => {
          const variant = currentNode.attrs.variant || 'reply';
          dom.className = ['raw-quote', variant === 'forward' ? 'forward-quote' : 'reply-quote']
            .filter(Boolean)
            .join(' ');
          dom.setAttribute('data-raw-html', (currentNode.attrs.raw as string) || '');
          dom.setAttribute('data-raw-variant', variant as string);
          try {
            const decoded = decodeRawHtml((currentNode.attrs.raw as string) || '');
            if (decoded && isValidDecodedHtml(decoded)) {
              // The quote renders in the app's own DOM, so remote content is
              // neutralized first (see sanitizeQuotedHtml); the original HTML
              // in attrs.raw is still what is sent. Images the user had
              // loaded in the reader show here too.
              inner.innerHTML = sanitizeQuotedHtml(
                decoded,
                quoteShowsImages(decoded) ? { blockRemoteImages: false } : {},
              );
            } else {
              // Fallback: render plain text of the decoded quote (attrs.raw is the
              // bare base64, not an HTML string, so extractRawQuoteText can't parse it).
              inner.innerHTML = '';
              inner.textContent =
                decoded && typeof DOMParser !== 'undefined'
                  ? new DOMParser().parseFromString(decoded, 'text/html').body?.textContent || ''
                  : decoded || '';
            }
          } catch {
            inner.innerHTML = '';
            inner.textContent = '';
          }
        };
        render();
        return {
          dom,
          update: (updatedNode: { type: unknown; attrs: Record<string, unknown> }) => {
            if (updatedNode.type !== currentNode.type) return false;
            currentNode = updatedNode;
            render();
            return true;
          },
        };
      };
    },
  });

  let editorReady = $state(false);
  let mailtoData = $state<unknown>(null);
  let replyTo = $state('');
  let inReplyTo = $state('');
  let references = $state('');
  let replyToMessageId = $state<string | null>(null);
  let replyToMessageFolder = $state<string | null>(null);
  let toInputEl = $state<HTMLInputElement | undefined>();
  let ccInputEl = $state<HTMLInputElement | undefined>();
  let bccInputEl = $state<HTMLInputElement | undefined>();
  let replyToInputEl = $state<HTMLInputElement | undefined>();
  let emojiPickerLoaded = $state(false);
  let emojiPickerRef = $state<HTMLElement | undefined>();
  let emojiButtonRef = $state<HTMLElement | undefined>();
  let toList = $state<string[]>([]);
  let ccList = $state<string[]>([]);
  let bccList = $state<string[]>([]);
  let showAddressBook = $state<'to' | 'cc' | 'bcc' | 'replyTo' | null>(null);
  let recipientSuggestions = $state<RecipientOption[]>([]);
  let recipientSuggestionField = $state<string | null>(null);
  let recipientSuggestionQuery = $state('');
  let recipientSuggestionIndex = $state(-1);
  let recipientSuggestionChosen = false;
  let contactOptionsLoaded = $state(false);
  let contactOptionsLoadedAt = 0;
  let contactOptionsAccount = '';
  let suggestionRefreshPending = false;
  let contactOptionsLoadPromise: Promise<RecipientOption[]> | null = null;
  let currentDraftId = $state<string | null>(null);
  let currentDraftServerId = $state<string | null>(null);
  let currentDraftSyncedAt = $state<number | null>(null);
  // Track server message ID when editing a draft from the Drafts folder (not a local draft)
  let sourceMessageId = $state<string | null>(null);
  let lastSavedAt = $state<number | null>(null);
  let autosaveTimer: {
    start: () => void;
    stop: () => Promise<unknown> | null;
    saveNow: () => Promise<unknown>;
    markDirty: () => void;
    markBaseline: () => void;
    resetHash: () => void;
  } | null = null;
  let composeOpenedAt = 0;
  let draftStatus = $state<'idle' | 'saving' | 'saved' | 'error'>('idle');
  let draftStatusDetail = $state('');
  let replyBodyLoading = $state(false);
  let archiveAfterSend = $state(Boolean(getEffectiveSettingValue('send_and_archive_default')));
  let replyBodyError = $state<string | null>(null);
  let pendingReplyBody = $state('');
  let replyPrefillData = $state<unknown>(null);
  let showFormatMenu = $state(false);
  let showFormatAdvanced = $state(false);
  let formatMenuRef = $state<HTMLElement | undefined>();
  let formatButtonRef = $state<HTMLElement | undefined>();
  let fontFamily = $state('default');
  let fontSize = $state('16');
  let textColor = $state(
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
      ? /* Editor content colours, not UI chrome. These are serialised into the
         * outgoing email HTML, which is rendered by the recipient's client and
         * has no access to this app's tokens, so they must be literal. */
        '#e5e7eb'
      : '#000000',
  );
  let highlightColor = $state('#fef08a');
  let alignment = $state<'left' | 'center' | 'right'>('left');

  const FONT_FAMILIES = $derived([
    { value: 'default', label: $t('ui.mail.compose.fontDefault') },
    { value: 'Georgia, serif', label: 'Georgia' },
    { value: '"Times New Roman", serif', label: 'Times' },
    { value: 'Garamond, serif', label: 'Garamond' },
    { value: '"Courier New", monospace', label: 'Courier' },
    { value: 'Monaco, monospace', label: 'Monaco' },
  ]);

  const FONT_SIZES = ['12', '14', '16', '18', '20', '24', '32'];

  const scheduleTimeOptions = Array.from({ length: 12 * 4 }, (_, idx) => {
    const hour12 = Math.floor(idx / 4) + 1;
    const minute = (idx % 4) * 15;
    const m = String(minute).padStart(2, '0');
    const h = String(hour12).padStart(2, '0');
    return { display: `${hour12}:${m}`, value: `${h}:${m}` };
  });

  const to24Hour = (hhmm: string, meridiem = 'AM') => {
    if (!hhmm) return '';
    const [hStr, m = '00'] = hhmm.split(':');
    let h = parseInt(hStr, 10);
    if (Number.isNaN(h)) return '';
    if (meridiem === 'PM' && h < 12) h += 12;
    if (meridiem === 'AM' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${m.padStart(2, '0')}`;
  };

  const getScheduledTimestamp = () => {
    if (!scheduleDate || !scheduleTime) return null;
    const time24 = to24Hour(scheduleTime, scheduleMeridiem);
    const dateTimeStr = `${scheduleDate}T${time24}:00`;
    const dt = new Date(dateTimeStr);
    return dt.getTime();
  };

  const toDateInputValue = (date: Date) => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  const initScheduleDefaults = () => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(9, 0, 0, 0);
    scheduleDate = toDateInputValue(tomorrow);
    scheduleTime = '09:00';
    scheduleMeridiem = 'AM';
  };

  const parseTimeInput = (value: string) => {
    if (!value) return null;
    const cleaned = value.trim().toLowerCase();
    let meridiem: string | null = null;
    let timeStr = cleaned;
    if (cleaned.includes('am')) {
      meridiem = 'AM';
      timeStr = cleaned.replace(/\s*am\s*/i, '');
    } else if (cleaned.includes('pm')) {
      meridiem = 'PM';
      timeStr = cleaned.replace(/\s*pm\s*/i, '');
    }
    const match = timeStr.match(/^(\d{1,2})(?::(\d{2}))?$/);
    if (!match) return null;
    let hour = parseInt(match[1], 10);
    const minute = match[2] ? parseInt(match[2], 10) : 0;
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    if (!meridiem) {
      if (hour === 0) {
        meridiem = 'AM';
        hour = 12;
      } else if (hour < 12) {
        meridiem = 'AM';
      } else if (hour === 12) {
        meridiem = 'PM';
      } else {
        meridiem = 'PM';
        hour = hour - 12;
      }
    } else {
      if (hour === 0) hour = 12;
      if (hour > 12) hour = hour - 12;
    }
    const h = String(hour).padStart(2, '0');
    const m = String(minute).padStart(2, '0');
    return { time: `${h}:${m}`, meridiem };
  };

  const handleTimeInputBlur = () => {
    const parsed = parseTimeInput(scheduleTime);
    if (parsed) {
      scheduleTime = parsed.time;
      scheduleMeridiem = parsed.meridiem as 'AM' | 'PM';
    }
    showScheduleTimePicker = false;
  };

  const validateEmailContent = () => {
    const toRecipients = withPendingRecipients(toList, toInput);
    const ccRecipients = withPendingRecipients(ccList, ccInput);
    const bccRecipients = withPendingRecipients(bccList, bccInput);
    if (!toRecipients.length && !ccRecipients.length && !bccRecipients.length) {
      return { valid: false, error: i18n.t('ui.mail.compose.needRecipient') };
    }
    if (!subject.trim()) {
      return { valid: false, error: i18n.t('ui.mail.compose.needSubject') };
    }
    const bodyContent = body.trim();
    const textContent = bodyContent.replace(/<[^<>]*>/g, '').trim();
    const rawQuoteText = extractRawQuoteText(bodyContent);
    const combinedText = [textContent, rawQuoteText].filter(Boolean).join(' ').trim();
    if (!combinedText) {
      return { valid: false, error: i18n.t('ui.mail.compose.needContent') };
    }
    return { valid: true, error: '' };
  };

  const openScheduleModal = () => {
    const validation = validateEmailContent();
    if (!validation.valid) {
      error = validation.error;
      return;
    }
    error = '';
    if (askAboutUnfinished('schedule')) return;
    initScheduleDefaults();
    showScheduleModal = true;
  };

  const closeScheduleModal = () => {
    showScheduleModal = false;
    showScheduleConfirm = false;
    showScheduleTimePicker = false;
  };

  const getScheduleDisplayInfo = () => {
    const sendAt = getScheduledTimestamp();
    if (!sendAt) return null;
    const scheduledDate = new Date(sendAt);
    const toRecipients = withPendingRecipients(toList, toInput);
    return {
      date: scheduledDate.toLocaleDateString(i18n.getFormattingLocale(), {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
      }),
      time: scheduledDate.toLocaleTimeString(i18n.getFormattingLocale(), {
        hour: 'numeric',
        minute: '2-digit',
      }),
      recipients: toRecipients.join(', '),
      subject: subject || i18n.t('messages.noSubject'),
    };
  };

  const proceedToScheduleConfirm = () => {
    const validation = validateEmailContent();
    if (!validation.valid) {
      error = validation.error;
      return;
    }
    const sendAt = getScheduledTimestamp();
    if (!sendAt || sendAt <= Date.now()) {
      error = i18n.t('ui.mail.compose.futureDate');
      return;
    }
    // The API refuses a Date header further out than this, and it is what holds
    // the message until the send time, so a later pick cannot be scheduled.
    if (sendAt > Date.now() + MAX_SCHEDULE_LEAD_MS) {
      error = i18n.t('ui.mail.compose.scheduleLimit');
      return;
    }
    error = '';
    showScheduleConfirm = true;
  };

  const backToSchedulePicker = () => {
    showScheduleConfirm = false;
  };

  const getTodayDateString = () => toDateInputValue(new Date());

  // The API will not hold a message dated further ahead than this, so the
  // picker should not offer it.
  const getMaxScheduleDateString = () =>
    toDateInputValue(new Date(Date.now() + MAX_SCHEDULE_LEAD_MS));

  const splitRecipientTokens = (value: string) => {
    if (!value) return [];
    const segments = splitOutsideQuotes(value)
      .map((s) => s.trim())
      .filter(Boolean);
    const results: string[] = [];
    for (const seg of segments) {
      // Angle-bracket format: "Display Name <email>"
      const angleMatch = seg.match(/<([^>]+@[^>]+)>/);
      if (angleMatch) {
        results.push(angleMatch[1].trim());
        continue;
      }
      // Every email in the segment ("a@x.com b@y.com" pasted on one line)
      const emails = seg.match(/[^\s<>]+@[^\s<>]+\.[^\s<>]+/g);
      if (emails) {
        results.push(...emails);
        continue;
      }
      // No email found — keep raw tokens (space-split) for validation later
      const parts = seg.split(/\s+/).filter(Boolean);
      results.push(...parts);
    }
    return results;
  };

  const setRecipientInput = (field: string, value: string) => {
    if (field === 'to') toInput = value;
    else if (field === 'cc') ccInput = value;
    else if (field === 'bcc') bccInput = value;
    else if (field === 'replyTo') replyTo = value;
  };

  // Adds addresses to a recipient field, skipping any it already has in any
  // letter case.
  const addRecipients = (field: string, emails: string[]) => {
    const seen = new Set(getRecipientList(field).map((entry) => normalizeEmail(entry)));
    const added = emails
      .map((email) => email.trim())
      .filter((email) => {
        const key = normalizeEmail(email);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    if (!added.length) return;
    if (field === 'to') toList = [...toList, ...added];
    else if (field === 'cc') ccList = [...ccList, ...added];
    else if (field === 'bcc') bccList = [...bccList, ...added];
    markDraftDirty();
  };

  const showInvalidRecipients = (invalid: string[]) => {
    if (!invalid.length) return;
    toasts?.show?.(
      i18n.t(
        invalid.length > 1 ? 'ui.mail.compose.invalidEmails' : 'ui.mail.compose.invalidEmail',
        {
          addresses: invalid.join(', '),
        },
      ),
      'warning',
    );
  };

  // Turns finished entries into chips as they are typed or pasted. A comma or
  // semicolon ends an entry; a name before it becomes the best suggestion for
  // that name. A space ends only full addresses ("a@x.com b@y.com" pasted), so
  // a name can be typed with spaces to search for it, and a word the phone
  // keyboard completes with a trailing space stays a search.
  // Splits on commas and semicolons that are not inside a quoted name or
  // <address>, so a pasted "Doe, Jane" <jane@x.com> stays one entry. The last
  // part is returned as typed, untrimmed.
  const splitOutsideQuotes = (value: string) => {
    const parts: string[] = [];
    let current = '';
    let quoted = false;
    let angle = false;
    for (const char of value) {
      if (char === '"') quoted = !quoted;
      else if (!quoted && char === '<') angle = true;
      else if (!quoted && char === '>') angle = false;
      if (!quoted && !angle && (char === ',' || char === ';')) {
        parts.push(current);
        current = '';
      } else {
        current += char;
      }
    }
    parts.push(current);
    return parts;
  };

  const handleRecipientDelimitedInput = (field: string, rawValue: string) => {
    if (!rawValue || !/[,;\s]/.test(rawValue)) {
      return { handled: false, remaining: rawValue || '' };
    }
    const segments = splitOutsideQuotes(rawValue);
    let remaining = segments.pop() ?? '';
    const committed: string[] = [];
    const invalid: string[] = [];
    // A name ended with a comma as it is typed becomes that person, but only
    // when exactly one person matches. Pasted text is never guessed at.
    const typedOne = segments.filter((segment) => segment.trim()).length === 1;
    for (const segment of segments) {
      const text = segment.trim();
      if (!text) continue;
      const emails = splitRecipientTokens(text).filter((token) => isValidEmail(token));
      if (emails.length) {
        committed.push(...emails);
        continue;
      }
      const matches = typedOne
        ? searchRecipients(contactOptions, text, {
            exclude: [...getRecipientList(field), ...committed],
            limit: 2,
          })
        : [];
      if (matches.length === 1) committed.push(matches[0].email);
      else invalid.push(text);
    }
    if (/<[^<>\s]+@[^<>\s]+>\s*$/.test(remaining) && isValidEmail(remaining.trim())) {
      committed.push(...splitRecipientTokens(remaining));
      remaining = '';
    } else {
      const words = remaining.split(/\s+/);
      const typing = /\s$/.test(remaining) ? '' : (words.pop() ?? '');
      const done = words.filter(Boolean);
      if (done.length && done.every((word) => isValidEmail(word))) {
        committed.push(...done);
        remaining = typing;
      }
    }
    if (!committed.length && !invalid.length) {
      return { handled: false, remaining: rawValue };
    }
    if (field === 'replyTo') {
      if (!committed.length) return { handled: false, remaining: rawValue };
      replyTo = committed[0];
      markDraftDirty();
      clearRecipientSuggestions();
      subjectInputEl?.focus();
      return { handled: true, remaining: '' };
    }
    addRecipients(field, committed);
    // Text that is not an address and matches no one stays in the field to be fixed.
    remaining = [...invalid, remaining.trim()].filter(Boolean).join(', ');
    setRecipientInput(field, remaining);
    showInvalidRecipients(invalid);
    if (remaining) updateRecipientSuggestions(field, remaining);
    else clearRecipientSuggestions();
    return { handled: true, remaining };
  };

  const resolveSentFolder = async (): Promise<string | null> => {
    if (nativeWindow) return nativeSentFolder;
    try {
      const { mailboxStore } = await import('../stores/mailboxStore');
      return (mailboxStore.actions.getKnownSentFolderPath?.() as string) || null;
    } catch {
      return null;
    }
  };

  // The address book and everyone mail was sent to, for recipient autocomplete.
  // Reloaded when older than RECIPIENT_OPTIONS_TTL_MS, so contacts saved and
  // mail sent since compose was first opened show up without a reload.
  const loadContactOptions = async ({ force = false } = {}) => {
    const account = Local.get('email') || 'default';
    const fresh =
      contactOptionsAccount === account &&
      Date.now() - contactOptionsLoadedAt < RECIPIENT_OPTIONS_TTL_MS;
    // Another account's people are never suggested, not even while loading.
    if (contactOptionsAccount !== account) contactOptions = [];
    if (contactOptionsLoaded && fresh && !force) return contactOptions;
    if (contactOptionsLoadPromise) return contactOptionsLoadPromise;
    contactOptionsLoadPromise = (async () => {
      try {
        const [contacts, recents] = await Promise.all([
          getContacts().catch((err: unknown) => {
            console.warn('[Compose] Failed to load contacts for autocomplete:', err);
            return [];
          }),
          resolveSentFolder()
            .then((sentFolder) => getRecentRecipients({ sentFolder }))
            .catch((err: unknown) => {
              console.warn('[Compose] Failed to load sent recipients for autocomplete:', err);
              return [];
            }),
        ]);
        contactOptions = mergeRecipientSources(contacts, recents) as RecipientOption[];
      } finally {
        contactOptionsLoaded = true;
        contactOptionsLoadedAt = Date.now();
        contactOptionsAccount = account;
        contactOptionsLoadPromise = null;
      }
      return contactOptions;
    })();
    return contactOptionsLoadPromise;
  };

  const getRecipientInputValue = (field: string) => {
    if (field === 'to') return toInput;
    if (field === 'cc') return ccInput;
    if (field === 'bcc') return bccInput;
    if (field === 'replyTo') return replyTo;
    return '';
  };

  const getRecipientList = (field: string) => {
    if (field === 'to') return toList;
    if (field === 'cc') return ccList;
    if (field === 'bcc') return bccList;
    return [];
  };

  const clearRecipientSuggestions = () => {
    recipientSuggestions = [];
    recipientSuggestionField = null;
    recipientSuggestionQuery = '';
    recipientSuggestionIndex = -1;
    recipientSuggestionChosen = false;
    showAddressBook = null;
    suggestionPlacement.field = null;
  };

  const updateRecipientSuggestions = (field: string, rawValue?: string) => {
    const query = (rawValue ?? getRecipientInputValue(field) ?? '').trim();
    if (!query) {
      clearRecipientSuggestions();
      return;
    }
    if (!contactOptionsLoaded || contactOptionsLoadPromise) {
      // The lists are still loading (or refreshing). Show them once they
      // arrive, if the person is still in this field.
      if (!suggestionRefreshPending) {
        suggestionRefreshPending = true;
        void loadContactOptions().then(() => {
          suggestionRefreshPending = false;
          const input = composeRoot?.querySelector(`[data-recipient-field="${field}"] input`);
          if (!input || input !== document.activeElement) return;
          const current = (getRecipientInputValue(field) ?? '').trim();
          if (current) updateRecipientSuggestions(field, current);
        });
      }
      if (!contactOptions.length) return;
    }
    recipientSuggestions = searchRecipients(contactOptions, query, {
      exclude: getRecipientList(field),
    }) as RecipientOption[];
    if (!recipientSuggestions.length) {
      clearRecipientSuggestions();
      return;
    }
    const suggestionsChanged =
      recipientSuggestionField !== field || recipientSuggestionQuery !== query;
    if (suggestionsChanged || recipientSuggestionIndex < 0) {
      recipientSuggestionIndex = 0;
      recipientSuggestionChosen = false;
    } else if (recipientSuggestionIndex > recipientSuggestions.length - 1) {
      recipientSuggestionIndex = recipientSuggestions.length - 1;
    }
    recipientSuggestionField = field;
    recipientSuggestionQuery = query;
    showAddressBook = field as 'to' | 'cc' | 'bcc' | 'replyTo';
  };

  const hasRecipientSuggestions = (field: string) =>
    recipientSuggestionField === field &&
    showAddressBook === field &&
    recipientSuggestions.length > 0;

  const handleRecipientSuggestionKeydown = (field: string, event: KeyboardEvent) => {
    // Keys pressed while an input method is composing text belong to it.
    if (event.isComposing || event.keyCode === 229) return true;
    if (!hasRecipientSuggestions(field)) return true;
    const lastIndex = recipientSuggestions.length - 1;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      recipientSuggestionChosen = true;
      recipientSuggestionIndex =
        recipientSuggestionIndex < lastIndex ? recipientSuggestionIndex + 1 : 0;
      return false;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      recipientSuggestionChosen = true;
      recipientSuggestionIndex =
        recipientSuggestionIndex > 0 ? recipientSuggestionIndex - 1 : lastIndex;
      return false;
    }
    // Tab only where the list is shown; Reply-To has none.
    const tabPicks = event.key === 'Tab' && !event.shiftKey && field !== 'replyTo';
    if (event.key === 'Enter' || tabPicks) {
      // A full address typed out is meant as typed, unless a suggestion was
      // picked with the arrow keys.
      if (!recipientSuggestionChosen && isValidEmail(getRecipientInputValue(field).trim())) {
        return true;
      }
      const selectedIndex = recipientSuggestionIndex >= 0 ? recipientSuggestionIndex : 0;
      const selectedSuggestion = recipientSuggestions[selectedIndex];
      if (selectedSuggestion) {
        event.preventDefault();
        applyRecipientSuggestion(field, selectedSuggestion);
        return false;
      }
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      clearRecipientSuggestions();
      return false;
    }
    return true;
  };

  const applyRecipientSuggestion = (field: string, contact: RecipientOption) => {
    const email = contact?.email || '';
    if (!email) return;
    if (field === 'replyTo') {
      replyTo = email;
      markDraftDirty();
    } else {
      addRecipients(field, [email]);
      setRecipientInput(field, '');
    }
    clearRecipientSuggestions();
  };

  const removeRecipient = (field: string, rec: string) => {
    if (field === 'to') toList = toList.filter((r) => r !== rec);
    else if (field === 'cc') ccList = ccList.filter((r) => r !== rec);
    else if (field === 'bcc') bccList = bccList.filter((r) => r !== rec);
    markDraftDirty();
  };

  const editRecipient = (field: string, rec: string) => {
    removeRecipient(field, rec);
    if (field === 'to') {
      toInput = rec;
      toInputEl?.focus();
    } else if (field === 'cc') {
      ccInput = rec;
      ccInputEl?.focus();
    } else if (field === 'bcc') {
      bccInput = rec;
      bccInputEl?.focus();
    }
  };

  const onRecipientFocus = (field: string) => {
    focusedField = field;
    lastFocusedField = field;
    void loadContactOptions();
    updateRecipientSuggestions(field);
  };

  const onRecipientInput = (field: string, event: Event) => {
    const target = event.target as HTMLInputElement;
    const rawValue = target?.value || '';
    const result = handleRecipientDelimitedInput(field, rawValue);
    if (!result.handled) {
      updateRecipientSuggestions(field, rawValue);
    }
    markDraftDirty();
  };

  // Leaving a field turns finished addresses into chips. Anything else stays
  // typed in the field with a warning, rather than being thrown away.
  const handleRecipientBlur = (field: string) => {
    setTimeout(() => {
      // Focus came back (a suggestion was tapped, or the window regained
      // focus): nothing to commit yet.
      if (
        composeRoot?.querySelector(`[data-recipient-field="${field}"] input`) ===
        document.activeElement
      ) {
        return;
      }
      if (showAddressBook === field) clearRecipientSuggestions();
      const inputValue = getRecipientInputValue(field);
      if (!inputValue.trim() || field === 'replyTo') return;
      const valid: string[] = [];
      const invalid: string[] = [];
      for (const token of splitRecipientTokens(inputValue)) {
        (isValidEmail(token) ? valid : invalid).push(token);
      }
      addRecipients(field, valid);
      setRecipientInput(field, invalid.join(', '));
      showInvalidRecipients(invalid);
    }, 150);
  };

  const handleRecipientKeydown = (field: string, event: KeyboardEvent) => {
    if (!handleRecipientSuggestionKeydown(field, event)) return;
    // Enter or Tab adds what was typed. Space and comma are handled as the
    // text changes (handleRecipientDelimitedInput), the same way on every
    // keyboard: Android keyboards do not send key names for them.
    if (event.key === 'Enter' || event.key === 'Tab') {
      const inputValue = getRecipientInputValue(field).trim().replace(/[,;]$/, '');
      if (!inputValue) return;
      if (!isValidEmail(inputValue)) {
        if (event.key === 'Enter') {
          event.preventDefault();
          showInvalidRecipients([inputValue]);
        }
        return;
      }
      event.preventDefault();
      addRecipients(field, splitRecipientTokens(inputValue));
      setRecipientInput(field, '');
      clearRecipientSuggestions();
    } else if (event.key === 'Backspace' && !getRecipientInputValue(field)) {
      const list = getRecipientList(field);
      if (list.length) removeRecipient(field, list[list.length - 1]);
    }
  };

  const handleReplyToInput = (event: Event) => {
    const target = event.target as HTMLInputElement;
    const rawValue = target?.value || '';
    handleRecipientDelimitedInput('replyTo', rawValue);
    updateRecipientSuggestions('replyTo', rawValue);
    markDraftDirty();
  };

  const handleReplyToKeydown = (event: KeyboardEvent) => {
    if (!handleRecipientSuggestionKeydown('replyTo', event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      clearRecipientSuggestions();
      subjectInputEl?.focus();
    }
  };

  let draftDirty = false;
  const markDraftDirty = () => {
    draftDirty = true;
    autosaveTimer?.markDirty();
  };

  const draftStatusLabel = $derived.by(() => {
    if (draftStatus === 'saving') return $t('ui.mail.labelModal.saving');
    if (draftStatus === 'saved') return $t('ui.mail.compose.saved');
    if (draftStatus === 'error') return $t('ui.mail.compose.saveFailed');
    return '';
  });

  const setDraftStatusFromDraft = (draft: Record<string, unknown>) => {
    if (draft.serverId) {
      draftStatus = 'saved';
      draftStatusDetail = i18n.t('ui.mail.compose.syncedToServer');
    } else if (draft.id) {
      draftStatus = 'saved';
      draftStatusDetail = i18n.t('ui.mail.compose.savedLocally');
    } else {
      draftStatus = 'idle';
      draftStatusDetail = '';
    }
  };

  const getDraftData = () => ({
    account: draftAccount || undefined,
    id: currentDraftId || undefined,
    serverId: currentDraftServerId || undefined,
    createdAt: currentDraftSyncedAt || undefined,
    from: fromHeaderAddress,
    to: [...toList],
    cc: [...ccList],
    bcc: [...bccList],
    replyTo,
    inReplyTo,
    references,
    // the message a reply answers, flagged \Answered when it is sent
    replyToMessageId,
    replyToMessageFolder,
    subject,
    body,
    isPlainText,
    encrypt: encryptEnabled,
    sign: signEnabled,
    // a plain copy for IndexedDB; the files' base64 strings are shared, not
    // duplicated as a JSON round trip did on every autosave
    attachments: $state.snapshot(attachments),
  });

  const hasUnsavedContent = () => {
    return (
      draftDirty ||
      attachmentLoading > 0 ||
      toList.length > 0 ||
      ccList.length > 0 ||
      bccList.length > 0 ||
      subject.trim() !== '' ||
      body.trim() !== ''
    );
  };

  // Called when a save request comes in for a draft with nothing in it, for
  // example the user typed something and then deleted it all before closing.
  // Instead of persisting a blank draft, remove anything saved earlier so no
  // empty draft lingers in the Drafts folder.
  const discardEmptyDraft = async () => {
    if (currentDraftId) {
      void clearReviewLabel(replyToMessageId, { account: draftAccount || undefined });
    }
    const deleted = deleteCurrentDraft();
    currentDraftServerId = null;
    currentDraftSyncedAt = null;
    sourceMessageId = null;
    lastSavedAt = null;
    draftStatus = 'idle';
    draftStatusDetail = '';
    draftDirty = false;
    await deleted;
  };

  const saveCurrentDraft = async () => {
    await attachmentReads;
    const data = getDraftData();
    if (!draftHasContent(data)) {
      await discardEmptyDraft();
      return;
    }
    draftStatus = 'saving';
    draftStatusDetail = '';
    // Before the save, so what is typed while it runs still counts as unsaved
    draftDirty = false;
    try {
      const saved = await saveDraft(data, { sync: true });
      // Another message may have been opened since
      if (currentDraftId !== data.id) return;
      currentDraftServerId = saved.serverId || currentDraftServerId;
      currentDraftSyncedAt = saved.lastSyncedAt || currentDraftSyncedAt;
      lastSavedAt = saved.updatedAt ? new Date(saved.updatedAt).getTime() : Date.now();
      setDraftStatusFromDraft(saved as Record<string, unknown>);
      toasts?.show?.(i18n.t('notifications.draftSaved'), 'success');
    } catch (err) {
      const stillOpen = currentDraftId === data.id;
      if (stillOpen) draftDirty = true;
      if (isDemoBlockedError(err)) {
        if (stillOpen) {
          draftStatus = 'idle';
          draftStatusDetail = '';
        }
        return;
      }
      const errorMessage = (err as Error)?.message || i18n.t('ui.mail.compose.unknownError');
      if (stillOpen) {
        draftStatus = 'error';
        draftStatusDetail = errorMessage;
      }
      toasts?.show?.(i18n.t('ui.mail.compose.saveDraftFailed', { error: errorMessage }), 'error');
    }
  };

  // What was typed since the last save, on this device at least. The message
  // is read before anything is awaited, so the form can be reset straight
  // after the call.
  const keepUnsavedDraft = async () => {
    const data = getDraftData();
    if (draftDirty && draftHasContent(data)) await saveDraft(data).catch(() => {});
  };

  // Before another message takes the form. The open one can still be edited,
  // sent or replaced while this waits, so what changed is looked at again.
  const mustKeepOpenMessage = () => Boolean(sendUnderWay) || (visible && hasUnsavedContent());
  const keepOpenMessage = async () => {
    let saved = false;
    while (sendUnderWay || (!saved && mustKeepOpenMessage())) {
      if (sendUnderWay) {
        // It is cleared, and its draft removed, once it is sent
        await sendUnderWay;
        continue;
      }
      saved = true;
      try {
        await saveCurrentDraft();
      } catch {
        // Save failed — proceed anyway so the user isn't stuck
      }
    }
    await attachmentReads;
    void keepUnsavedDraft();
  };

  let composeRoot = $state<HTMLElement | null>(null);

  // Where the recipient suggestions open. The list is position: fixed, so
  // nothing that scrolls or clips (the compose body, the desktop panel) can
  // cut it off. It is kept inside the visual viewport, which is what is left
  // above the on-screen keyboard (on iOS the layout viewport does not shrink
  // for it), and opens upward when there is more room above the field.
  const SUGGESTIONS_MAX_HEIGHT = 264;
  const SUGGESTIONS_MIN_HEIGHT = 120;
  const SUGGESTIONS_MIN_ROW = 44;
  const SUGGESTIONS_GAP = 4;
  let composeScrollEl = $state<HTMLElement | undefined>();
  let suggestionPlacement = $state<{
    field: string | null;
    above: boolean;
    top: number;
    left: number;
    width: number;
    maxHeight: number;
  }>({ field: null, above: false, top: 0, left: 0, width: 0, maxHeight: SUGGESTIONS_MAX_HEIGHT });

  const placeRecipientSuggestions = () => {
    const field = showAddressBook;
    const wrapper = field
      ? composeRoot?.querySelector<HTMLElement>(`[data-recipient-field="${field}"]`)
      : null;
    if (!field || !wrapper) return;
    const viewport = window.visualViewport;
    const viewTop = viewport ? viewport.offsetTop : 0;
    const viewBottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
    const scroller = composeScrollEl;
    const scrollBy = (delta: number) => {
      if (!scroller || !delta) return;
      scroller.scrollTop += delta;
    };
    let rect = wrapper.getBoundingClientRect();
    // The field itself went under the keyboard: bring it back into view.
    if (rect.bottom > viewBottom) {
      scrollBy(rect.bottom - viewBottom);
      rect = wrapper.getBoundingClientRect();
    }
    // Room on neither side (a phone on its side with the keyboard up): move
    // the field to the top of the compose body to free the space under it.
    const bodyTop = Math.max(viewTop, scroller?.getBoundingClientRect().top ?? viewTop);
    if (
      viewBottom - rect.bottom < SUGGESTIONS_MIN_HEIGHT &&
      rect.top - viewTop < SUGGESTIONS_MIN_HEIGHT &&
      rect.top > bodyTop
    ) {
      scrollBy(rect.top - bodyTop);
      rect = wrapper.getBoundingClientRect();
    }
    const below = viewBottom - rect.bottom - SUGGESTIONS_GAP * 2;
    const aboveRoom = rect.top - viewTop - SUGGESTIONS_GAP * 2;
    const above = below < SUGGESTIONS_MIN_HEIGHT && aboveRoom > below;
    const maxHeight = Math.floor(
      Math.max(SUGGESTIONS_MIN_ROW, Math.min(SUGGESTIONS_MAX_HEIGHT, above ? aboveRoom : below)),
    );
    const list = document.getElementById(`compose-${field}-suggestions`);
    const height = Math.min(maxHeight, list?.scrollHeight || maxHeight);
    const left = Math.max(0, rect.left);
    suggestionPlacement = {
      field,
      above,
      top: Math.round(above ? rect.top - SUGGESTIONS_GAP - height : rect.bottom + SUGGESTIONS_GAP),
      left: Math.round(left),
      width: Math.round(Math.min(rect.right, window.innerWidth) - left),
      maxHeight,
    };
  };

  $effect(() => {
    if (!showAddressBook || !recipientSuggestions.length) return;
    const scrollEl = composeScrollEl;
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(placeRecipientSuggestions);
    };
    schedule();
    const viewport = window.visualViewport;
    viewport?.addEventListener('resize', schedule);
    viewport?.addEventListener('scroll', schedule);
    window.addEventListener('resize', schedule);
    scrollEl?.addEventListener('scroll', schedule, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      viewport?.removeEventListener('resize', schedule);
      viewport?.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      scrollEl?.removeEventListener('scroll', schedule);
    };
  });

  // Keep the highlighted suggestion in view while arrowing through the list.
  $effect(() => {
    const field = showAddressBook;
    const index = recipientSuggestionIndex;
    if (!field || index < 0) return;
    // Scrolls only the list; scrollIntoView would also move the compose body.
    const option = document.getElementById(`compose-${field}-suggestion-${index}`);
    const list = option?.parentElement;
    if (!option || !list) return;
    if (option.offsetTop < list.scrollTop) {
      list.scrollTop = option.offsetTop;
    } else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight;
    }
  });

  const setVisible = (val: boolean) => {
    // Let go of the focused field before compose leaves the page. Removing a
    // focused field takes the keyboard down while its nodes are being torn
    // out, and WebKit does not send focusout for it, so the page kept its
    // keyboard state (Mailbox's body.keyboard-open) as well.
    if (!val && composeRoot?.contains(document.activeElement)) {
      (document.activeElement as HTMLElement).blur?.();
    }
    visible = val;
    visibility.set(val);
  };

  const closeNativeWindow = async () => {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      // Defer the close off the current AppKit event tick.
      // macOS 26+ WebKit crashes inside
      // WebPageProxy::dispatchSetObscuredContentInsets when a webview
      // is destroyed synchronously during a JS callback (e.g. after
      // send completes or a draft is discarded).  A zero-delay
      // setTimeout is insufficient on macOS 26.3+ because the
      // RunLoop may still have pending dispatchSetObscuredContentInsets
      // calls queued.  100 ms gives WebKit enough time to drain its
      // internal layout/geometry queue before the WebPageProxy is freed.
      await new Promise((resolve) => setTimeout(resolve, 100));
      // The pre-close delay above doesn't cover what happens DURING the
      // close itself: macOS animates window close by default, and that
      // animation runs across several frames on a background queue while
      // WebKit's own CVDisplayLink-driven layout/scrolling sync keeps
      // firing for the closing webview. A refresh landing mid-teardown can
      // dereference already-freed WebKit state (seen as EXC_BAD_ACCESS in
      // WebCore::ScrollingTree::takePendingScrollUpdates). Disabling the
      // animation makes the close synchronous and removes that race.
      if (isTauriDesktop && /Mac/i.test(navigator.platform || '')) {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          await invoke('macos_disable_close_animation', { label: win.label });
        } catch {
          // Best-effort — fall through to closing normally either way.
        }
      }
      win.close();
    } catch {
      window.close();
    }
  };

  const setCompact = (val: boolean) => {
    compact = val;
    compactState.set(val);
  };

  const setMinimized = (val: boolean) => {
    minimized = val;
    minimizedState.set(val);
  };

  const reset = () => {
    syncActiveEmail();
    aiSession.reset();
    activeDraftKey = null;
    draftAccount = activeEmail;
    fromAddress = '';
    identity = null;
    customFromDomain = '';
    customFromLocal = '';
    toList = [];
    ccList = [];
    bccList = [];
    toInput = '';
    ccInput = '';
    bccInput = '';
    replyTo = '';
    inReplyTo = '';
    references = '';
    replyToMessageId = null;
    replyToMessageFolder = null;
    subject = '';
    body = '';
    isPlainText = getPlainTextDefault();
    encryptEnabled = false;
    signEnabled = false;
    hasSigningKey = accountHasSigningKey();
    attachments = [];
    attachmentError = '';
    attachmentLoading = 0;
    error = '';
    success = '';
    sending = false;
    showCc = false;
    showBcc = false;
    showReplyTo = false;
    showEmoji = false;
    showLinkModal = false;
    closeTemplates();
    templateDraft = null;
    blanksWarning = null;
    checksAccepted = '';
    linkUrl = '';
    showAttachmentReminderModal = false;
    attachmentReminderKeyword = '';
    archiveAfterSend = Boolean(getEffectiveSettingValue('send_and_archive_default'));
    showMobileMenu = false;
    showScheduleModal = false;
    showScheduleConfirm = false;
    scheduleDate = '';
    scheduleTime = '';
    scheduleMeridiem = 'AM';
    showScheduleTimePicker = false;
    currentDraftId = null;
    currentDraftServerId = null;
    currentDraftSyncedAt = null;
    sourceMessageId = null;
    lastSavedAt = null;
    draftStatus = 'idle';
    draftStatusDetail = '';
    draftDirty = false;
    replyBodyLoading = false;
    replyBodyError = null;
    pendingReplyBody = '';
    replyPrefillData = null;
    expanded = false;
    setMinimized(false);
    setCompact(false);
    showFormatMenu = false;
    showFormatAdvanced = false;
    // Destroyed after the frame in which compose leaves the page, not in the
    // middle of it: ProseMirror takes its view out of the DOM on destroy.
    destroyEditorLater(editorView);
    editorView = null;
    editorReady = false;
    aiOwnEmpty = true;
    clearRecipientSuggestions();
  };

  // The editor reset() let go of, until it is destroyed.
  let retiredEditor: Editor | null = null;

  function destroyRetiredEditor() {
    const editor = retiredEditor;
    retiredEditor = null;
    try {
      editor?.destroy();
    } catch (err) {
      console.warn('[Compose] Failed to destroy editor:', err);
    }
  }

  function destroyEditorLater(editor: Editor | null) {
    if (!editor) return;
    destroyRetiredEditor();
    retiredEditor = editor;
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(destroyRetiredEditor);
    else setTimeout(destroyRetiredEditor, 0);
  }

  const isDesktopViewport = () => typeof window !== 'undefined' && window.innerWidth >= 768;

  const minimizeComposer = async () => {
    if (!isDesktopViewport() || sendUnderWay) return;
    if (minimizedDrafts.length >= MAX_MINIMIZED_DRAFTS) {
      toasts?.show?.(
        i18n.t('ui.mail.compose.maxMinimized', { count: MAX_MINIMIZED_DRAFTS }),
        'info',
      );
      return;
    }
    const draftData = getDraftData();
    // Kept on this device at least: until it is restored the message is
    // otherwise only in memory.
    autosaveTimer?.stop();
    void keepUnsavedDraft();
    const draftMeta = {
      currentDraftId,
      currentDraftServerId,
      currentDraftSyncedAt,
      sourceMessageId,
      lastSavedAt,
      draftStatus,
      draftStatusDetail,
      draftDirty,
      archiveAfterSend,
      attachmentLoading,
      toInput,
      ccInput,
      bccInput,
    };
    minimizedDrafts = [
      ...minimizedDrafts,
      { key: activeDraftKey, data: draftData, meta: draftMeta },
    ];
    setVisible(false);
    reset();
  };

  const restoreMinimizedDraft = async (draft: unknown) => {
    const { key } = draft as { key: string };
    // Auto-save the current draft instead of blocking the user with a toast
    if (mustKeepOpenMessage()) await keepOpenMessage();
    // Opened or discarded meanwhile (a second click on its chip)
    const d = minimizedDrafts.find((md) => (md as { key: string }).key === key) as
      { key: string; data: Record<string, unknown>; meta: Record<string, unknown> } | undefined;
    if (!d) return;
    minimizedDrafts = minimizedDrafts.filter((md) => (md as { key: string }).key !== d.key);
    reset();
    draftAccount = (d.data.account as string) || draftAccount;
    activeDraftKey = d.key;
    selectFrom((d.data.from as string) || '');
    toList = (d.data.to as string[]) || [];
    ccList = (d.data.cc as string[]) || [];
    bccList = (d.data.bcc as string[]) || [];
    replyTo = (d.data.replyTo as string) || '';
    inReplyTo = (d.data.inReplyTo as string) || '';
    references = (d.data.references as string) || '';
    replyToMessageId = (d.data.replyToMessageId as string) || null;
    replyToMessageFolder = (d.data.replyToMessageFolder as string) || null;
    subject = (d.data.subject as string) || '';
    body = (d.data.body as string) || '';
    isPlainText = (d.data.isPlainText as boolean) || false;
    encryptEnabled = Boolean(d.data.encrypt);
    signEnabled = Boolean(d.data.sign);
    attachments = (d.data.attachments as unknown[]) || [];
    currentDraftId = (d.meta.currentDraftId as string) || null;
    currentDraftServerId = (d.meta.currentDraftServerId as string) || null;
    currentDraftSyncedAt = (d.meta.currentDraftSyncedAt as number) || null;
    sourceMessageId = (d.meta.sourceMessageId as string) || null;
    lastSavedAt = (d.meta.lastSavedAt as number) || null;
    draftStatus = (d.meta.draftStatus as 'idle' | 'saving' | 'saved' | 'error') || 'idle';
    draftStatusDetail = (d.meta.draftStatusDetail as string) || '';
    draftDirty = Boolean(d.meta.draftDirty);
    archiveAfterSend = Boolean(d.meta.archiveAfterSend);
    attachmentLoading = (d.meta.attachmentLoading as number) || 0;
    toInput = (d.meta.toInput as string) || '';
    ccInput = (d.meta.ccInput as string) || '';
    bccInput = (d.meta.bccInput as string) || '';
    if (ccList.length || ccInput) showCc = true;
    if (bccList.length || bccInput) showBcc = true;
    if (replyTo) showReplyTo = true;
    finishOpen(false);
  };

  const discardMinimizedDraft = async (draft: unknown) => {
    const d = draft as {
      key: string;
      data?: { account?: string; replyToMessageId?: string | null };
      meta?: { currentDraftId?: string; sourceMessageId?: string; currentDraftServerId?: string };
    };
    minimizedDrafts = minimizedDrafts.filter((md) => (md as { key: string }).key !== d.key);
    void clearReviewLabel(d.data?.replyToMessageId, { account: d.data?.account });
    await deleteDraftCopies({
      id: d.meta?.currentDraftId || null,
      serverId: d.meta?.currentDraftServerId || null,
      sourceId: d.meta?.sourceMessageId || null,
      account: d.data?.account || activeAccount() || 'default',
    });
  };

  const getMinimizedTitle = (draft: unknown) => {
    const d = draft as { data: { subject?: string; to?: string[] } };
    if (d.data.subject) return d.data.subject;
    if (d.data.to?.length) return d.data.to[0];
    return $t('compose.newMessage');
  };

  const getMinimizedStatusLabel = (draft: unknown) => {
    const d = draft as { meta: { draftStatus?: string } };
    if (d.meta.draftStatus === 'saved') return $t('ui.mail.compose.saved');
    return '';
  };

  const getMinimizedMeta = (draft: unknown) => {
    const d = draft as { data: { to?: string[] } };
    if (d.data.to?.length && d.data.to.length > 1) {
      return $t('ui.mail.compose.moreRecipients', { count: d.data.to.length - 1 });
    }
    return '';
  };

  const handleMinimizedKeydown = (event: KeyboardEvent, draft: unknown) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      restoreMinimizedDraft(draft);
    }
  };

  let draggedDraft: unknown = null;
  const handleDragStart = (event: DragEvent, draft: unknown) => {
    draggedDraft = draft;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
    }
  };

  const handleDragEnd = () => {
    draggedDraft = null;
  };

  const handleDragOver = (event: DragEvent) => {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
  };

  const handleDrop = (event: DragEvent, targetDraft: unknown) => {
    event.preventDefault();
    if (!draggedDraft || draggedDraft === targetDraft) return;
    const draggedKey = (draggedDraft as { key: string }).key;
    const targetKey = (targetDraft as { key: string }).key;
    const draggedIndex = minimizedDrafts.findIndex(
      (d) => (d as { key: string }).key === draggedKey,
    );
    const targetIndex = minimizedDrafts.findIndex((d) => (d as { key: string }).key === targetKey);
    if (draggedIndex === -1 || targetIndex === -1) return;
    const newDrafts = [...minimizedDrafts];
    const [removed] = newDrafts.splice(draggedIndex, 1);
    newDrafts.splice(targetIndex, 0, removed);
    minimizedDrafts = newDrafts;
    draggedDraft = null;
  };

  const nextDraftKey = () => {
    minimizedDraftSequence += 1;
    return `draft-${Date.now()}-${minimizedDraftSequence}`;
  };

  const closeComposer = async () => {
    // Only save on close if the user actually edited something. Prefilled
    // recipients/subject/quoted body alone shouldn't create a draft.
    if (draftDirty || attachmentLoading > 0) {
      const key = activeDraftKey;
      try {
        await saveCurrentDraft();
      } catch {
        // Save failed — toast already shown by saveCurrentDraft
      }
      await attachmentReads;
      // Minimized, sent or replaced by another message meanwhile
      if (activeDraftKey !== key) return;
      const kept = keepUnsavedDraft();
      if (nativeWindow) await kept;
    }
    autosaveTimer?.stop();
    setVisible(false);
    reset();
    if (nativeWindow) closeNativeWindow();
  };

  // The main window leaves for the sign-in page, so close (saving any edits)
  // first. The desktop compose window stays open; the main window signs in and
  // the new account shows up next time this menu opens.
  const addAccountForSending = async () => {
    if (!nativeWindow) await closeComposer();
    onAddAccount?.();
  };

  const promptDiscardDraft = () => {
    if (hasUnsavedContent()) {
      minimizedToDiscard = null;
      showDiscardModal = true;
    } else {
      // Nothing to discard — just close
      autosaveTimer?.stop();
      setVisible(false);
      reset();
      if (nativeWindow) closeNativeWindow();
    }
  };

  const confirmDiscardDraft = async () => {
    showDiscardModal = false;
    if (minimizedToDiscard) {
      const target = minimizedToDiscard;
      minimizedToDiscard = null;
      await discardMinimizedDraft(target);
      return;
    }
    autosaveTimer?.stop();
    // Thrown away, so nothing waits for review on the message it answers.
    void clearReviewLabel(replyToMessageId, { account: draftAccount || undefined });
    const deleted = deleteCurrentDraft();
    setVisible(false);
    reset();
    await deleted;
    if (nativeWindow) closeNativeWindow();
  };

  // Removes a draft from this device and its copies from the server: the
  // message it was opened from, and the one it was saved as. False when it
  // could not be taken off this device.
  const deleteDraftCopies = async ({
    id,
    serverId,
    sourceId,
    account,
  }: {
    id: string | null;
    serverId: string | null;
    sourceId: string | null;
    account: string;
  }) => {
    let savedAs = serverId;
    let deleted = true;
    if (id) {
      try {
        savedAs = (await deleteDraft(id, { account })) || savedAs;
      } catch (err) {
        console.error('[Compose] Failed to delete draft:', err);
        deleted = false;
      }
    }
    await deleteSourceMessage(sourceId, account);
    if (savedAs && savedAs !== sourceId) await deleteSourceMessage(savedAs, account);
    return deleted;
  };

  // The open message's draft. What it needs is read before anything is
  // awaited, so the form can be reset straight after the call.
  const deleteCurrentDraft = () =>
    deleteDraftCopies({
      id: currentDraftId,
      serverId: currentDraftServerId,
      sourceId: sourceMessageId,
      account: draftAccount || activeAccount() || 'default',
    });

  // After a send. Not waited for in the main window: the message is on its
  // way, and a draft still uploading must not hold the composer open.
  const cleanUpSentDraft = async () => {
    const deleted = deleteCurrentDraft().then((ok) => {
      if (!ok) toasts?.show?.(i18n.t('ui.mail.compose.deleteDraftFailed'), 'warning');
    });
    if (nativeWindow) await deleted;
  };

  // Helper to delete source message from server and local cache
  // The draft's own account: it may not be the active one after a switch.
  const deleteSourceMessage = async (
    msgId: string | null,
    account = draftAccount || activeAccount() || 'default',
  ) => {
    if (!msgId) return;

    // Look up the message from cache to get the proper API ID and folder
    let apiId: string | number | null = msgId;
    let cachedMsg: Record<string, unknown> | null = null;
    try {
      cachedMsg = await db.messages.get([account, msgId]);
      if (cachedMsg) {
        apiId = getMessageApiId(cachedMsg as Parameters<typeof getMessageApiId>[0]) || msgId;
      }
    } catch {
      // Use msgId as fallback
    }

    // Delete from server (404 means already gone — treat as success)
    try {
      if (draftsGoThroughMainWindow(account)) {
        // A compose window may not use the mail engine. The main window
        // removes the draft from the custom IMAP server.
        removeDraftMessageThroughMainWindow(account, String(apiId));
      } else {
        await requireMailBackend(account).deleteMessage(String(apiId), { permanent: true });
      }
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status !== 404) {
        console.error('[Compose] Failed to delete source message from server:', err);
      }
    }

    // Always clean up local cache regardless of server result
    try {
      // Delete from messages table
      await db.messages.where('[account+id]').equals([account, msgId]).delete();
      // Also try to delete by other potential ID fields
      if (cachedMsg?.message_id && cachedMsg.message_id !== msgId) {
        await db.messages
          .where('[account+id]')
          .equals([account, cachedMsg.message_id as string])
          .delete();
      }
      if (cachedMsg?.uid && cachedMsg.uid !== msgId) {
        await db.messages
          .where('[account+id]')
          .equals([account, String(cachedMsg.uid)])
          .delete();
      }
      // Delete message bodies
      await db.messageBodies.where('[account+id]').equals([account, msgId]).delete();
      // Delete from search index
      await db.searchIndex.where('[account+key]').equals([account, msgId]).delete();
    } catch (cacheErr) {
      console.error('[Compose] Failed to clean up local cache:', cacheErr);
    }

    // Notify mailbox to refresh UI
    window.dispatchEvent(
      new CustomEvent('draft-message-deleted', { detail: { messageId: msgId } }),
    );
  };

  const clearComposeInlineHeights = () => {
    // Allow layout to adjust
  };

  const focusEditor = () => {
    if (editorView && !isPlainText) {
      editorView.commands.focus();
    } else if (plainTextInputEl && isPlainText) {
      plainTextInputEl.focus();
    }
  };

  // Convert plain text with formatting patterns to HTML for rich paste
  const plainTextToHtml = (text: string): string => {
    const escapeHtml = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const lines = text.split('\n');
    const parts: string[] = [];
    let inUl = false;
    let inOl = false;

    for (const line of lines) {
      const trimmed = line.trim();

      if (!trimmed) {
        if (inUl) {
          parts.push('</ul>');
          inUl = false;
        }
        if (inOl) {
          parts.push('</ol>');
          inOl = false;
        }
        parts.push('<p></p>');
        continue;
      }

      // Bullet list: -, *, or • followed by space
      const bullet = trimmed.match(/^[-*•]\s+(.*)/);
      if (bullet) {
        if (inOl) {
          parts.push('</ol>');
          inOl = false;
        }
        if (!inUl) {
          parts.push('<ul>');
          inUl = true;
        }
        parts.push(`<li>${escapeHtml(bullet[1])}</li>`);
        continue;
      }

      // Ordered list: number followed by . or ) and space
      const ordered = trimmed.match(/^\d+[.)]\s+(.*)/);
      if (ordered) {
        if (inUl) {
          parts.push('</ul>');
          inUl = false;
        }
        if (!inOl) {
          parts.push('<ol>');
          inOl = true;
        }
        parts.push(`<li>${escapeHtml(ordered[1])}</li>`);
        continue;
      }

      // Regular line
      if (inUl) {
        parts.push('</ul>');
        inUl = false;
      }
      if (inOl) {
        parts.push('</ol>');
        inOl = false;
      }
      parts.push(`<p>${escapeHtml(trimmed)}</p>`);
    }

    if (inUl) parts.push('</ul>');
    if (inOl) parts.push('</ol>');
    return parts.join('');
  };

  // A textarea keeps its caret at the end of a value set from code, so a
  // reply, a forward or a reopened draft opened with the caret under the
  // quote. The rich editor starts at the top, and so does this one, also when
  // the To field takes the focus first (a forward).
  const moveCaretToTop = () => {
    if (!plainTextInputEl) return;
    plainTextInputEl.setSelectionRange?.(0, 0);
    plainTextInputEl.scrollTop = 0;
  };

  const initEditor = (focusToField = false) => {
    if (editorReady) return;
    if (isPlainText) {
      editorReady = true;
      tick().then(() => {
        if (plainTextInputEl) aiOwnEmpty = textareaOwnTextEmpty(plainTextInputEl);
        moveCaretToTop();
        if (focusToField) {
          toInputEl?.focus();
        } else {
          plainTextInputEl?.focus();
        }
      });
      return;
    }
    const editorEl = document.querySelector('.rich-editor');
    if (!editorEl) {
      setTimeout(() => initEditor(focusToField), 50);
      return;
    }
    // Compose reopened before the previous editor was destroyed: destroy it
    // now, or both would sit in the same element.
    destroyRetiredEditor();
    editorView = new Editor({
      element: editorEl as HTMLElement,
      extensions: [
        StarterKit.configure({
          blockquote: false,
        }),
        Link.configure({
          openOnClick: false,
          autolink: true,
          linkOnPaste: true,
        }),
        Placeholder.configure({
          placeholder: () =>
            aiFeatureOn(aiAccount, 'compose')
              ? i18n.t('ui.mail.compose.bodyPlaceholderAi')
              : i18n.t('templates.bodyPlaceholder'),
        }),
        Highlight.configure({ multicolor: true }),
        Underline,
        TextStyle,
        FontSize,
        TextAlign.configure({ types: ['heading', 'paragraph', 'listItem'] }),
        Color,
        FontFamily,
        ImageWithSize,
        Table.configure({ resizable: true }),
        TableRow,
        TableCell,
        TableHeader,
        RawHtmlQuote,
        SafeBlockquote,
        TextDirection,
        AiReview,
        TemplateBlanks.configure({
          autoLabel: (name) => blankLabel(name),
          onSlash: onTemplateSlash,
          onSlashKey: (event) => templateSlash !== null && !!templateMenu?.handleKey(event),
        }),
      ],
      editorProps: {
        // Clean up pasted HTML from Word/Outlook
        transformPastedHTML(html: string) {
          // (raw quotes last: the cleanup could join one out of what was not)
          return stripUntrustedRawQuotes(
            html
              // Remove Word conditional comments
              .replace(/<!--\[if[^]*?endif\]-->/gi, '')
              // Remove MSO namespace tags (<o:p>, etc.)
              .replace(/<\/?o:[^>]*>/gi, '')
              // Remove class="Mso*" attributes
              .replace(/\s*class="Mso[^"]*"/gi, '')
              // Remove mso-* CSS properties
              .replace(/mso-[^;:"']+:[^;:"']+;?/gi, ''),
            trustedRawQuotes,
          );
        },
        // What a paste or drop was parsed into: ProseMirror can read HTML
        // otherwise than DOMParser does above, so one that still carries a
        // raw quote this editor does not hold is not pasted at all
        // (Slice.empty, as prosemirror-model is not a dependency of its own)
        transformPasted(slice) {
          let untrusted = false;
          slice.content.descendants((node) => {
            if (node.type.name === 'rawHtmlQuote' && !trustedRawQuotes.has(node.attrs.raw))
              untrusted = true;
            return !untrusted;
          });
          return untrusted
            ? (slice.constructor as unknown as { empty: typeof slice }).empty
            : slice;
        },
        // Convert plain-text-only paste to rich HTML
        handlePaste: (view, event) => {
          const clipboardData = event.clipboardData;
          if (!clipboardData) return false;

          // A copied picture or file (a screenshot, a file from the file
          // manager): pictures go into the message where the cursor is,
          // anything else is attached. Left alone when text came with it:
          // a spreadsheet selection carries a picture of itself next to
          // the cells, and the cells are what was meant.
          const pasted = filesToPaste(clipboardData);
          if (pasted.length) {
            event.preventDefault();
            const pictures = pasted.filter((file) => file.type.startsWith('image/'));
            const others = pasted.filter((file) => !file.type.startsWith('image/'));
            pictures.forEach(processSelectedImage);
            if (others.length) void processSelectedFiles(others);
            return true;
          }

          // If HTML is on the clipboard, let TipTap handle it natively
          const html = clipboardData.getData('text/html');
          if (html) return false;

          const text = clipboardData.getData('text/plain');
          if (!text) return false;

          // Text within one line goes into the sentence at the cursor
          if (!/[\r\n]/.test(text)) return false;

          // Convert plain text formatting to HTML and insert
          const converted = plainTextToHtml(text);
          editorView?.commands.insertContent(converted);
          return true;
        },
        // Drag-and-drop onto the editor: the editor is a contenteditable, and
        // WebKit's native behavior for a dropped image is to insert it inline at
        // full size (it fills the compose window). Claim file drops here and
        // route them to the attachment tray via the same path the picker uses.
        // Returning true makes ProseMirror preventDefault (no inline insert);
        // stopPropagation keeps the root onComposeDrop from re-adding the file.
        handleDrop: (view, event) => {
          const files = event.dataTransfer?.files;
          if (files && files.length > 0) {
            event.stopPropagation();
            isDraggingFile = false;
            dragDepth = 0;
            void processSelectedFiles(files);
            return true;
          }
          return false; // text / internal editor drags: let ProseMirror handle
        },
      },
      content: body || '',
      onCreate: ({ editor }) => {
        rememberRawQuotes(editor.state.doc);
        aiOwnEmpty = editorOwnTextEmpty(editor);
      },
      onTransaction: ({ editor, transaction }) => {
        if (transaction.docChanged) rememberRawQuotes(editor.state.doc);
      },
      onUpdate: ({ editor }) => {
        body = editor.getHTML();
        aiOwnEmpty = editorOwnTextEmpty(editor);
        markDraftDirty();
      },
      onFocus: () => {
        lastFocusedField = 'editor';
      },
    });
    editorReady = true;
    tick().then(() => {
      if (focusToField) {
        toInputEl?.focus();
      } else if (inReplyTo) {
        // Reply/forward: place cursor at the top (above the quoted content)
        editorView?.commands.focus('start');
      } else {
        editorView?.commands.focus();
      }
    });
  };

  const applyPlainTextToggle = () => {
    // A proposal belongs to the editor it is drawn in.
    aiSession.reset();
    if (!isPlainText) {
      // getHTML, not the editor's getText: getText drops every link target.
      const html = editorView ? editorView.getHTML() : body || '';
      body = htmlToPlainText(html);
      editorView?.destroy();
      editorView = null;
    } else {
      // Without this the HTML parser collapses the blank lines and list
      // markers the user typed into one run-on paragraph.
      body = plainTextToHtml(body || '');
    }
    isPlainText = !isPlainText;
    editorReady = false;
    tick().then(() => {
      initEditor(false);
    });
    markDraftDirty();
  };

  /**
   * Switch the body between the rich-text editor and the plain-text textarea.
   *
   * Settings has only ever had "use plain text by default", so a message
   * already open could not be switched at all. Rich to plain is lossy, so it
   * confirms first when there is real formatting to lose.
   */
  const togglePlainText = () => {
    if (!isPlainText) {
      const html = editorView ? editorView.getHTML() : body || '';
      if (hasRichFormatting(html)) {
        showPlainTextConfirm = true;
        return;
      }
    }
    applyPlainTextToggle();
  };

  const confirmPlainText = () => {
    showPlainTextConfirm = false;
    applyPlainTextToggle();
  };

  // ── AI Assistant (utils/ai/compose-session.ts) ──
  const aiAccount = $derived(draftAccount || activeEmail);
  const aiEnabled = $derived.by(() => {
    void $aiConfigVersion;
    return aiFeatureOn(aiAccount, 'compose');
  });
  // Nothing written above the signature and the quote yet.
  let aiOwnEmpty = $state(true);
  // A reply, even to a message with no Message-ID header to answer.
  const aiIsReply = $derived(Boolean(inReplyTo || replyToMessageId));

  const aiRead = () => {
    const snapshot =
      isPlainText && plainTextInputEl
        ? readTextarea(plainTextInputEl)
        : !isPlainText && editorView
          ? readEditor(editorView)
          : null;
    return snapshot && { snapshot, subject, to: [...toList], isReply: aiIsReply };
  };

  const aiSession = createComposeAi({
    account: () => aiAccount,
    editor: () => (!isPlainText ? editorView : null),
    read: aiRead,
    applyPlain: (snapshot: EditorSnapshot, text: string, target: ApplyTarget) =>
      plainTextInputEl ? applyToTextarea(plainTextInputEl, snapshot, text, target) : 'inserted',
    setSubject: (value: string) => {
      subject = value;
      markDraftDirty();
      subjectInputEl?.focus();
    },
    markDirty: () => markDraftDirty(),
    toast: (message, type) => toasts?.show?.(message, type),
  });
  const aiState = aiSession.state;

  // The assistant's panel reads the draft and puts an answer into it through
  // this. A draft minimised to its chip is opened first.
  const aiInsert = async (text: string): Promise<boolean> => {
    if (!visible && minimizedDrafts.length) {
      await restoreMinimizedDraft(minimizedDrafts.at(-1));
      // (the editor is built once the window is drawn)
      for (let waited = 0; waited < 60 && !editorReady; waited += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    if (isPlainText && plainTextInputEl) {
      applyToTextarea(
        plainTextInputEl,
        readTextarea(plainTextInputEl),
        markdownToPlain(text),
        'insert',
      );
    } else if (isPlainText || !editorView || !insertIntoEditor(editorView, text)) {
      return false;
    }
    markDraftDirty();
    return true;
  };
  $effect(() => {
    const open = visible && !minimized;
    // (the panel is the account on screen's: another account's draft is not
    // given to it)
    const offered = open ? sameEmail(aiAccount, activeEmail) : minimizedDrafts.length > 0;
    aiDock.state.compose.set(
      !nativeWindow && offered
        ? {
            open,
            read: () => {
              const now = aiRead();
              return now && { subject: now.subject, text: now.snapshot.own.text };
            },
            insert: aiInsert,
          }
        : null,
    );
  });

  // A request belongs to the account it was made for.
  $effect(() => {
    void aiAccount;
    untrack(() => aiSession.reset());
  });

  // ── Templates (utils/templates.ts, utils/template-blanks.ts) ──
  let templateMenu = $state<{ handleKey: (event: KeyboardEvent) => boolean } | null>(null);
  let templateButton = $state<HTMLElement | null>(null);
  let templatesOpen = $state(false);
  let templateSlash = $state<SlashQuery | null>(null);
  // On a phone the toolbar, and the button in it, is not shown.
  const templatesPhone = $derived(templatesOpen && !templateButton?.offsetParent);
  // The "/" the user closed the list on: it stays closed until the line goes.
  let slashDismissedAt = -1;
  let templateDraft = $state<MailTemplate | null>(null);
  let blanksWarning = $state<'send' | 'schedule' | null>(null);

  // What still stands in the way of sending: empty blanks, and the notes the
  // AI Assistant left where it was not sure ("[check: the order number]").
  let warnedAbout = $state<string[]>([]);
  // The notes the user chose to send as they are.
  let checksAccepted = '';
  const openChecks = () => [
    ...new Set(
      isPlainText || !editorView
        ? plainChecks(body)
        : editorChecks(editorView).map((note) => note.name),
    ),
  ];
  /** True when the user was asked first, and sending waits for the answer. */
  const askAboutUnfinished = (next: 'send' | 'schedule'): boolean => {
    const checks = openChecks();
    const names = [...blanks, ...(checks.join('\n') === checksAccepted ? [] : checks)];
    if (!names.length) return false;
    warnedAbout = names;
    blanksWarning = next;
    return true;
  };

  const bodyBlanks = $derived.by(() => {
    if (!body.includes(BLANK_OPEN)) return [];
    if (isPlainText) return plainBlankNames(body);
    return editorView ? [...new Set(editorBlanks(editorView).map((blank) => blank.name))] : [];
  });
  const blanks = $derived([...new Set([...blankNames(subject), ...bodyBlanks])]);

  // The list under a "/" hangs from the slash, wherever the text has scrolled.
  const slashAnchor = {
    getBoundingClientRect: () => {
      const max = editorView?.state.doc.content.size ?? 0;
      const box = editorView?.view.coordsAtPos(Math.min(templateSlash?.from ?? 0, max));
      return box
        ? new DOMRect(box.left, box.top, 1, box.bottom - box.top)
        : new DOMRect(0, 0, 0, 0);
    },
  };

  const onTemplateSlash = (slash: SlashQuery | null) => {
    if (!slash) slashDismissedAt = -1;
    const next = slash && slash.from !== slashDismissedAt ? slash : null;
    if (next?.query !== templateSlash?.query || next?.from !== templateSlash?.from) {
      templateSlash = next;
    }
  };

  const closeTemplates = () => {
    templatesOpen = false;
    if (templateSlash) slashDismissedAt = templateSlash.from;
    templateSlash = null;
  };

  /** The one recipient's first name: from the contacts, or from the mail being answered. */
  const recipientFirstName = (): string => {
    const people = withPendingRecipients(toList, toInput);
    if (people.length !== 1) return '';
    const email = normalizeEmail(people[0]);
    const written = /</.test(people[0]) ? extractDisplayName(people[0]) : '';
    const contact = contactOptions.find((item) => normalizeEmail(item.email) === email)?.name;
    let quoted = '';
    if (aiIsReply) {
      // The "On <date>, Alice Johnson <alice@…> wrote:" line over the quote.
      const text = isPlainText
        ? body.slice(aiRead()?.snapshot.own.to ?? 0)
        : editorView
          ? editorView.state.doc.textBetween(
              editorOwnEnd(editorView),
              editorView.state.doc.content.size,
              '\n',
            )
          : '';
      const at = text.toLowerCase().indexOf(`<${email}>`);
      if (at > 0)
        quoted =
          text
            .slice(0, at)
            .split(/[,\n>]/)
            .at(-1) || '';
    }
    return (
      [written, contact, quoted].map((name) => firstNameFrom(name || '', email)).find(Boolean) || ''
    );
  };

  const useTemplate = async (template: MailTemplate) => {
    const slash = templateSlash;
    templatesOpen = false;
    templateSlash = null;
    // (the names come from the contacts, which load on first use)
    if (!contactOptionsLoaded) {
      await Promise.race([loadContactOptions(), new Promise((done) => setTimeout(done, 400))]);
    }
    const auto = {
      firstName: recipientFirstName(),
      firstNameLabel: i18n.t('templates.firstName'),
      today: new Date().toLocaleDateString(i18n.getFormattingLocale(), { dateStyle: 'long' }),
    };
    const html = templateHtmlFor(template, auto);
    if (!subject.trim() && !aiIsReply) subject = templateSubjectFor(template, auto);
    if (isPlainText && plainTextInputEl) {
      insertTemplatePlain(plainTextInputEl, htmlToPlainText(html).trim());
    } else if (editorView) {
      const now = slash && slashQuery(editorView);
      insertTemplateHtml(editorView, html, now);
    }
    markDraftDirty();
  };

  const saveAsTemplate = () => {
    closeTemplates();
    const html =
      isPlainText || !editorView
        ? textToTemplateHtml(aiRead()?.snapshot.own.text || '')
        : ownHtml(editorView);
    templateDraft = {
      id: newTemplateId(),
      name: '',
      shortcut: '',
      subject: subject.trim(),
      html,
      account: '',
      updatedAt: 0,
    };
  };

  /** What a blank is called; the app's own go by their name in the user's language. */
  const blankLabel = (name: string): string =>
    name === FIRST_NAME
      ? i18n.t('templates.firstName')
      : name === TODAY
        ? i18n.t('templates.today')
        : name;

  const goToFirstBlank = () => {
    const [inSubject] = blankNames(subject);
    if (inSubject && subjectInputEl) {
      const start = subject.indexOf(BLANK_OPEN);
      subjectInputEl.focus();
      subjectInputEl.setSelectionRange(start, subject.indexOf('\u27e7', start) + 1);
    } else if (isPlainText) {
      if (plainTextInputEl) selectPlainBlank(plainTextInputEl);
    } else if (editorView) {
      const [first] = [...editorBlanks(editorView), ...editorChecks(editorView)];
      if (first) selectBlank(editorView, first);
    }
  };

  const fillTemplateBlanks = (values: Record<string, string>) => {
    subject = fillText(subject, values);
    if (isPlainText) {
      if (plainTextInputEl) replacePlainBlanks(plainTextInputEl, (text) => fillText(text, values));
    } else if (editorView) {
      fillBlanks(editorView, values);
    }
    markDraftDirty();
  };

  const blanksSource = $derived(
    aiEnabled && aiIsReply
      ? () => {
          const now = aiRead();
          if (!now?.snapshot.quoted) return null;
          return {
            draft: [now.subject, now.snapshot.own.text].filter(Boolean).join('\n\n'),
            email: now.snapshot.quoted,
          };
        }
      : null,
  );

  /** Send with the blanks as they are: in brackets that every mail app shows. */
  const continueWithBlanks = () => {
    const next = blanksWarning;
    blanksWarning = null;
    checksAccepted = openChecks().join('\n');
    const values = Object.fromEntries(blanks.map((name) => [name, `[${blankLabel(name)}]`]));
    if (!isPlainText && editorView) fillBlanks(editorView, values);
    else body = blanksAsText(fillText(body, values));
    subject = blanksAsText(fillText(subject, values));
    if (next === 'schedule') openScheduleModal();
    else void send();
  };

  const aiShowReplyChips = $derived(
    aiEnabled && aiIsReply && aiOwnEmpty && editorReady && $aiState.status === 'idle',
  );

  const isFormatActive = (format: string) => {
    if (!editorView) return false;
    return editorView.isActive(format);
  };

  const setFontFamily = (value: string) => {
    fontFamily = value;
    if (value === 'default') {
      editorView?.chain().focus().unsetFontFamily().run();
    } else {
      editorView?.chain().focus().setFontFamily(value).run();
    }
  };

  const setFontSize = (value: string) => {
    fontSize = value;
    editorView
      ?.chain()
      .focus()
      .setMark('textStyle', { fontSize: `${value}px` })
      .run();
  };

  const setTextColor = (value: string) => {
    textColor = value;
    editorView?.chain().focus().setColor(value).run();
  };

  const setHighlightColor = (value: string) => {
    highlightColor = value;
    editorView?.chain().focus().setHighlight({ color: value }).run();
  };

  const clearHighlight = () => {
    editorView?.chain().focus().unsetHighlight().run();
  };

  const setAlignment = (value: 'left' | 'center' | 'right') => {
    alignment = value;
    editorView?.chain().focus().setTextAlign(value).run();
  };

  const toggleFormatMenu = () => {
    showFormatMenu = !showFormatMenu;
    if (!showFormatMenu) {
      showFormatAdvanced = false;
    }
  };

  const handleFormatMenuKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      showFormatMenu = false;
      showFormatAdvanced = false;
    }
  };

  const triggerFilePicker = async () => {
    let files: File[] | null;
    try {
      files = await pickFiles({ multiple: true });
    } catch (err) {
      // The native macOS picker can be unavailable (Tahoe nil-panel). Surface a
      // clean message instead of an unhandled rejection (the "Fatal (compose)"
      // overlay), and don't fall through to the HTML <input> — it can SIGABRT
      // the WKWebView the same way.
      attachmentError = i18n.t('ui.mail.compose.filePickerFailed');
      console.error('[compose] file picker failed', err);
      return;
    }
    if (files) {
      await processSelectedFiles(files);
      return;
    }
    // Web only: fall through to the hidden <input type="file">. On Tauri a null
    // result means the user cancelled the native picker — do NOT click the
    // <input>, which would trigger WebKit's runOpenPanel (a SIGABRT vector that
    // is otherwise only blocked by the global click interceptor in main.ts).
    if (!isTauriDesktop) attachInputEl?.click();
  };

  const triggerImagePicker = async () => {
    let files: File[] | null;
    try {
      files = await pickFiles({ accept: 'image/*' });
    } catch (err) {
      attachmentError = i18n.t('ui.mail.compose.imagePickerFailed');
      console.error('[compose] image picker failed', err);
      return;
    }
    if (files?.[0]) {
      processSelectedImage(files[0]);
      return;
    }
    // Web only — see triggerFilePicker; the <input> fallback would SIGABRT the
    // WKWebView on Tauri.
    if (!isTauriDesktop) imageInputEl?.click();
  };

  const processSelectedFiles = async (files: File[] | FileList) => {
    if (!files.length) return;
    const reading = readSelectedFiles(Array.from(files));
    attachmentReads = Promise.all([attachmentReads, reading]);
    await reading;
  };

  // The files belong to the message they were picked for, which may have been
  // minimized, or closed, by the time they are read.
  const readSelectedFiles = async (files: File[]) => {
    const key = activeDraftKey;
    const minimizedOwner = () =>
      minimizedDrafts.find((md) => (md as { key: string }).key === key) as
        | {
            data: { attachments: unknown[] };
            meta: { attachmentLoading: number; draftDirty: boolean };
          }
        | undefined;
    attachmentError = '';
    attachmentLoading += files.length;
    try {
      for (const file of files) {
        const reader = new FileReader();
        const content = await new Promise<string>((resolve, reject) => {
          reader.onload = () => resolve((reader.result as string).split(',')[1] || '');
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        const attachment = {
          name: file.name,
          filename: file.name,
          size: file.size,
          contentType: file.type || 'application/octet-stream',
          content,
        };
        const owner = minimizedOwner();
        if (activeDraftKey === key) {
          attachments = [...attachments, attachment];
          markDraftDirty();
        } else if (owner) {
          owner.data.attachments = [...owner.data.attachments, attachment];
          owner.meta.draftDirty = true;
        }
      }
    } catch (err) {
      const message = (err as Error)?.message || i18n.t('ui.mail.compose.readFileFailed');
      if (activeDraftKey === key) attachmentError = message;
      else toasts?.show?.(message, 'error');
    } finally {
      const owner = minimizedOwner();
      if (activeDraftKey === key) attachmentLoading -= files.length;
      else if (owner) owner.meta.attachmentLoading -= files.length;
    }
  };

  const onFilesSelected = async (_: unknown, event: Event) => {
    const target = event.target as HTMLInputElement;
    const files = target?.files;
    if (!files?.length) return;
    await processSelectedFiles(files);
    target.value = '';
  };

  const processSelectedImage = (file: File) => {
    if (!file.type.startsWith('image/')) {
      attachmentError = i18n.t('ui.mail.compose.selectImage');
      return;
    }
    const key = activeDraftKey;
    const reader = new FileReader();
    reader.onload = () => {
      if (activeDraftKey !== key) return;
      const dataUrl = reader.result as string;
      editorView?.chain().focus().setImage({ src: dataUrl }).run();
      markDraftDirty();
    };
    reader.readAsDataURL(file);
  };

  const onImageSelected = async (_: unknown, event: Event) => {
    const target = event.target as HTMLInputElement;
    const file = target?.files?.[0];
    if (!file) return;
    processSelectedImage(file);
    target.value = '';
  };

  // --- Drag-and-drop attachments -------------------------------------------
  // On macOS the native file picker can be unavailable (NSOpenPanel returns nil
  // → the bundled rfd plugin SIGABRTs, our nullable command throws), and on
  // Apple-Silicon-Tahoe there is currently NO working native picker at all.
  // Drag-and-drop is the durable way to attach files there. The desktop window
  // sets `dragDropEnabled: false` (src-tauri/tauri.conf.json), so the WebView
  // delivers native HTML5 drag events with real File objects straight to the
  // page — we funnel dropped files through the same processSelectedFiles path
  // the picker uses. Drops onto the editor body are claimed by the editor's
  // handleDrop (in initEditor) so WebKit can't insert the image inline; these
  // root handlers cover the rest of the compose surface (header, recipients,
  // attachment tray) and drive the drag overlay. We react only to file drags.
  let isDraggingFile = $state(false);
  // Counts dragenter/dragleave across nested children so the overlay doesn't
  // flicker as the cursor crosses descendant boundaries (both events bubble to
  // the root listener); the overlay is visible while depth > 0.
  let dragDepth = 0;

  const dragHasFiles = (event: DragEvent) =>
    Array.from(event.dataTransfer?.types ?? []).includes('Files');

  const onComposeDragEnter = (event: DragEvent) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    isDraggingFile = true;
  };

  const onComposeDragOver = (event: DragEvent) => {
    if (!dragHasFiles(event)) return;
    // Must preventDefault on dragover or the drop never fires — and the WebView
    // would navigate to the dropped file, destroying the open draft.
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  };

  const onComposeDragLeave = (event: DragEvent) => {
    if (!isDraggingFile) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) isDraggingFile = false;
  };

  const onComposeDrop = async (event: DragEvent) => {
    // Always clear the overlay on any drop so it can't get stuck visible. Read
    // the live files list rather than dataTransfer.types — some WebKit builds
    // report types inconsistently on the drop event.
    dragDepth = 0;
    isDraggingFile = false;
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    event.preventDefault();
    await processSelectedFiles(files);
  };

  const removeAttachment = (att: unknown) => {
    attachments = attachments.filter((a) => a !== att);
    markDraftDirty();
  };

  const openLinkModal = () => {
    linkUrl = '';
    if (editorView) {
      // Save the current selection before opening modal
      const { from, to } = editorView.state.selection;
      savedLinkSelection = { from, to };
      const attrs = editorView.getAttributes('link');
      linkUrl = attrs.href || '';
    }
    showLinkModal = true;
    tick().then(() => {
      const input = document.getElementById('link-url') as HTMLInputElement;
      input?.focus();
      input?.select();
    });
  };

  const closeLinkModal = () => {
    showLinkModal = false;
    linkUrl = '';
    savedLinkSelection = null;
  };

  const insertLink = () => {
    if (editorView && savedLinkSelection) {
      // Restore the saved selection before applying link
      editorView.chain().focus().setTextSelection(savedLinkSelection).run();
    }
    if (linkUrl.trim()) {
      editorView
        ?.chain()
        .focus()
        .setLink({ href: linkHref(linkUrl) })
        .run();
    } else {
      editorView?.chain().focus().unsetLink().run();
    }
    savedLinkSelection = null;
    closeLinkModal();
    markDraftDirty();
  };

  const toggleEmoji = () => {
    showEmoji = !showEmoji;
    if (showEmoji && !emojiPickerLoaded) {
      import('emoji-picker-element').then(() => {
        emojiPickerLoaded = true;
      });
    }
  };

  const bindEmojiPicker = (node: HTMLElement) => {
    // Apply dark class based on current theme
    const updateTheme = () => {
      const isDark = document.documentElement.classList.contains('dark');
      node.classList.toggle('dark', isDark);
      node.classList.toggle('light', !isDark);
    };
    updateTheme();

    // Watch for theme changes
    const observer = new MutationObserver(() => updateTheme());
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

    // Position the picker container to stay within viewport
    const positionPicker = () => {
      const container = node.parentElement;
      if (!container) return;

      const pickerWidth = 350; // approximate width of emoji picker
      const buttonRect = emojiButtonRef?.getBoundingClientRect();
      if (!buttonRect) return;

      // Position above the button
      const bottomOffset = window.innerHeight - buttonRect.top + 8;
      container.style.bottom = `${bottomOffset}px`;

      // Ensure picker doesn't go off left edge
      const rightEdge = buttonRect.right;
      const leftPosition = rightEdge - pickerWidth;
      if (leftPosition < 8) {
        // Not enough space on left, align to left edge of viewport with padding
        container.style.left = '8px';
        container.style.right = 'auto';
      } else {
        // Align right edge of picker with right edge of button
        container.style.right = `${window.innerWidth - rightEdge}px`;
        container.style.left = 'auto';
      }
    };

    requestAnimationFrame(positionPicker);

    const handleEmojiClick = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      const emoji = detail?.unicode || detail?.emoji?.native || '';
      if (emoji) {
        if (editorView && !isPlainText) {
          editorView.chain().focus().insertContent(emoji).run();
        } else if (plainTextInputEl && isPlainText) {
          const start = plainTextInputEl.selectionStart || 0;
          const end = plainTextInputEl.selectionEnd || 0;
          body = body.slice(0, start) + emoji + body.slice(end);
          tick().then(() => {
            plainTextInputEl?.setSelectionRange(start + emoji.length, start + emoji.length);
          });
        }
        markDraftDirty();
      }
      showEmoji = false;
    };
    node.addEventListener('emoji-click', handleEmojiClick);
    return {
      destroy() {
        observer.disconnect();
        node.removeEventListener('emoji-click', handleEmojiClick);
      },
    };
  };

  const isValidDecodedHtml = (html: string) => {
    if (!html) return false;
    if (typeof DOMParser === 'undefined') return true;
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      if (!doc.body) return false;
      if (doc.getElementsByTagName('parsererror').length > 0) return false;
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Expand data-raw-html blockquotes back to real HTML before sending.
   * TipTap's renderHTML outputs `<blockquote data-raw-html="base64..." />`
   * with no child content, so we decode the base64 back to the original HTML.
   */
  const expandRawQuotes = (html: string) => {
    if (!html || !html.includes('data-raw-html')) return html;
    return html.replace(
      /<blockquote[^>]*data-raw-html="([^"]*)"[^>]*>[\s\S]*?<\/blockquote>/gi,
      (_match, encoded) => {
        // The quote is the reader's copy, which holds back images it was not
        // showing. The recipient gets the message with them (tracking pixels
        // stay out).
        const decoded = restoreBlockedImages(decodeRawHtml(encoded));
        return decoded ? `<blockquote>${decoded}</blockquote>` : '';
      },
    );
  };

  const extractRawQuoteText = (value: string) => {
    if (!value) return '';
    const match = value.match(/data-raw-html="([^"]+)"/);
    if (!match) return '';
    try {
      const decoded = decodeRawHtml(match[1]);
      if (typeof DOMParser !== 'undefined') {
        const doc = new DOMParser().parseFromString(decoded, 'text/html');
        return doc.body?.textContent || '';
      }
      return decoded.replace(/<[^<>]*>/g, '');
    } catch {
      return '';
    }
  };

  const buildPayload = () => {
    syncActiveEmail();
    sendOwnerAccount = draftAccount || activeEmail;
    // Convert $state proxy arrays to plain arrays for worker serialization
    const toRecipients = [...withPendingRecipients(toList, toInput)];
    const ccRecipients = [...withPendingRecipients(ccList, ccInput)];
    const bccRecipients = [...withPendingRecipients(bccList, bccInput)];
    if (!toRecipients.length && !ccRecipients.length && !bccRecipients.length) {
      error = i18n.t('ui.mail.compose.needRecipient');
      return null;
    }

    // Validate all email addresses
    const allRecipients = [...toRecipients, ...ccRecipients, ...bccRecipients];
    const invalidEmails = allRecipients.filter((email) => !isValidEmail(email));

    if (invalidEmails.length) {
      error = i18n.t(
        invalidEmails.length > 1
          ? 'ui.mail.compose.invalidAddresses'
          : 'ui.mail.compose.invalidAddress',
        { addresses: invalidEmails.join(', ') },
      );
      return null;
    }

    if (customFromDomain && !customFromAddress) {
      error = i18n.t('ui.mail.compose.enterCustomFrom', { domain: customFromDomain });
      return null;
    }
    if (!sendAsRequestOptions()) {
      error = missingSenderError();
      return null;
    }
    const email = fromHeaderAddress;
    if (!isValidEmail(email)) {
      error = i18n.t('ui.mail.compose.invalidFrom', { address: email });
      return null;
    }
    const from = formatFromHeader(email, fromDisplayName);
    const payload: Record<string, unknown> = {
      from,
      to: toRecipients,
      subject: subject || i18n.t('messages.noSubject'),
      save_sent: true,
      // Set here so the delivered message and the Sent copy share it.
      messageId: createMessageId(email),
    };
    if (ccRecipients.length) payload.cc = ccRecipients;
    if (bccRecipients.length) payload.bcc = bccRecipients;
    if (replyTo) payload.reply_to = replyTo;
    else if (identity?.replyTo) payload.reply_to = identity.replyTo;
    if (inReplyTo) payload.inReplyTo = inReplyTo;
    if (references) payload.references = references;
    if (replyToMessageId) payload._replyToMessageId = replyToMessageId;
    if (replyToMessageFolder) payload._replyToMessageFolder = replyToMessageFolder;
    if (replyToMessageId) payload._replyToAccount = sendOwnerAccount;
    if (isPlainText) {
      payload.text = body;
    } else {
      // What the editor holds is what is sent. `body` only follows it once
      // something is typed, so a draft opened and sent as it was went out as
      // the HTML it was opened with, the reader's wrapper included.
      const html = editorView ? editorView.getHTML() : body;
      // Paragraphs are sent spaced the way the editor shows them.
      payload.html = expandRawQuotes(editorHtmlForSending(html));
      // The text part keeps the paragraphs and line breaks. It is what a
      // text-only client shows, what many clients quote in a reply, and what
      // the Sent copy shows until the server's copy arrives; with the tags
      // only stripped it was the whole message on one line.
      const textContent = htmlToPlainText(html);
      if (textContent) payload.text = textContent;
    }
    if (attachments.length) {
      payload.attachments = attachments.map((att) => {
        const a = att as Record<string, unknown>;
        const cid = a.cid || a.contentId;
        return {
          filename: a.name || a.filename,
          contentType: a.contentType || a.mimeType || 'application/octet-stream',
          content: a.content,
          encoding: 'base64',
          // Forwarded parts keep the Content-ID they arrived with so a quoted
          // body that references them by cid: still renders for the recipient.
          ...(cid ? { cid } : {}),
        };
      });
      payload.has_attachment = true;
    }
    return payload;
  };

  // Whose mailbox this message was written in and the message it answers,
  // handed to the main window with onSent. It deletes the draft and archives
  // the answered message ("Send & Archive") for that account. Using whatever
  // the main window shows then archived the wrong message after a switch, or
  // whatever happened to be selected.
  const replyContextFor = (payload: Record<string, unknown>) => ({
    ownerAccount: sendOwnerAccount || activeAccount() || null,
    replyToMessageId: (payload._replyToMessageId as string) || null,
    replyToMessageFolder: (payload._replyToMessageFolder as string) || null,
  });

  // Not awaited: the send goes on to reset() the form, which clears
  // replyToMessageId, so the id is passed before anything is awaited.
  const markOriginalAsAnswered = () => {
    void markOriginalAnswered(replyToMessageId, { account: sendOwnerAccount || undefined });
  };

  const saveSentCopyWrapper = async (payload: Record<string, unknown>, account: string) => {
    try {
      return await saveSentCopy(payload, account || null);
    } catch (err) {
      console.warn('[Compose] Failed to save sent copy:', err);
      toasts?.show?.(i18n.t('ui.mail.compose.sentCopyFailed'), 'warning');
      return null;
    }
  };

  // Autosave is off while the message is being sent. If it is still open
  // afterwards the send did not go through, and what is typed from then on is
  // saved again.
  const withoutAutosave = (sendMessage: () => Promise<void>) => {
    const run = sendWithoutAutosave(sendMessage);
    const done = run
      .catch(() => {})
      .then(() => {
        if (sendUnderWay === done) sendUnderWay = null;
      });
    sendUnderWay = done;
    return run;
  };

  const sendWithoutAutosave = async (sendMessage: () => Promise<void>) => {
    const id = currentDraftId;
    const saving = autosaveTimer?.stop();
    if (nativeWindow && saving) {
      // This window closes once the message is sent, which would cut the save
      // off before the draft's id on the server is known.
      sending = true;
      await saving;
      sending = false;
    }
    try {
      await sendMessage();
    } finally {
      if (visible && currentDraftId === id) startAutosave();
    }
  };

  const sendLater = () => withoutAutosave(scheduleMessage);

  const scheduleMessage = async () => {
    if (isDemoMode()) {
      showDemoBlockedToast(i18n.t('ui.mail.compose.demoSchedule'));
      return;
    }
    const sendAt = getScheduledTimestamp();
    if (!sendAt) {
      error = i18n.t('ui.mail.compose.invalidScheduleTime');
      return;
    }
    if (encryptEnabled) {
      // A raw message carries its own Date header and the API ignores the
      // separate `date` field for it, so a scheduled encrypted send would go
      // out immediately. Refuse rather than silently send now.
      error = i18n.t('ui.mail.compose.scheduleEncrypted');
      toasts?.show?.(error, 'error');
      return;
    }
    if (signEnabled) {
      // Same reason as above: a signed message is sent raw as well
      error = i18n.t('ui.mail.compose.scheduleSigned');
      toasts?.show?.(error, 'error');
      return;
    }
    const payload = buildPayload();
    if (!payload) return;
    sending = true;
    error = '';
    try {
      const { serverScheduled } = await scheduleEmail(payload, sendAt, {
        sendAs: sendAsAccount,
      });
      rememberRecipients(payload);
      await cleanUpSentDraft();
      const formattedDate = new Date(sendAt).toLocaleString(i18n.getFormattingLocale(), {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
      // When the handover to the server did not happen the send falls back to
      // this device, which only happens while the app is running. Say so rather
      // than promising a delivery we cannot make on our own.
      const scheduledMsg = serverScheduled
        ? i18n.t('ui.mail.compose.scheduled', { date: formattedDate })
        : i18n.t('ui.mail.compose.scheduledLocal', { date: formattedDate });
      // In the native compose window the toast is shown by the main window
      // after we close (see the compose:sent handler in main.ts) — showing it
      // here would just flash and vanish with the closing window.
      if (!nativeWindow) toasts?.show?.(scheduledMsg, 'success');
      closeScheduleModal();
      setVisible(false);
      reset();
      onSent?.({
        ...replyContextFor(payload),
        queued: true,
        scheduled: true,
        sendAt,
        toast: nativeWindow ? { message: scheduledMsg, type: 'success' } : undefined,
      });
      if (nativeWindow) closeNativeWindow();
    } catch (err) {
      console.error('[Compose] Failed to schedule email', err);
      if (!isDemoBlockedError(err)) {
        error = i18n.t('ui.mail.compose.scheduleFailed');
        toasts?.show?.(error, 'error');
      }
    } finally {
      sending = false;
    }
  };

  const checkAttachmentReminder = () => {
    let reminderEnabled = false;
    const unsubscribe = attachmentReminder.subscribe((v) => (reminderEnabled = v));
    unsubscribe();
    if (!reminderEnabled) return false;
    const result = shouldShowAttachmentReminder({ subject, body, attachments });
    if (result.shouldRemind) {
      attachmentReminderKeyword = result.keyword || '';
      return true;
    }
    return false;
  };

  const dismissAttachmentReminder = (proceed = false) => {
    showAttachmentReminderModal = false;
    attachmentReminderKeyword = '';
    if (proceed) {
      proceedWithSend();
    }
  };

  // Once a send is accepted (sent, queued or scheduled), suggest these people
  // right away next time, before the Sent folder syncs.
  const rememberRecipients = (payload: Record<string, unknown>) => {
    // A catch-all From address is offered in the From menu from now on.
    if (customFromDomain && customFromAddress) {
      rememberCatchallAddress(customFromAddress);
      catchallAddresses = listCatchallAddresses();
    }
    const addresses = ['to', 'cc', 'bcc'].flatMap((key) =>
      Array.isArray(payload[key]) ? (payload[key] as string[]) : [],
    );
    mergeRecentAddresses(addresses, sendOwnerAccount || undefined)
      .then(() => {
        contactOptionsLoadedAt = 0;
      })
      .catch(() => {});
  };

  const getUndoSendDelay = () => Number(getEffectiveSettingValue('undo_send_delay')) || 0;

  const proceedWithSend = () => withoutAutosave(sendNow);

  const sendNow = async () => {
    if (isDemoMode()) {
      showDemoBlockedToast(i18n.t('ui.mail.compose.demoSend'));
      return;
    }
    const payload = buildPayload();
    if (!payload) return;
    sending = true;
    error = '';
    success = '';
    const isOnline = checkIsOnline();

    // Encrypt before any branch. Every path below (undo-send queue, offline
    // queue, direct POST) has to carry the ciphertext, or the lock toggle only
    // protects whichever path happened to check it and the rest go out in the
    // clear under a banner that says otherwise.
    if (encryptEnabled) {
      const encrypted = await buildEncryptedPayload(
        {
          from: payload.from as string,
          to: payload.to as string[],
          cc: payload.cc as string[],
          bcc: payload.bcc as string[],
          subject: payload.subject as string,
          text: payload.text as string,
          html: payload.html as string,
          attachments: payload.attachments as { filename?: string }[],
          replyTo: payload.reply_to as string,
          inReplyTo: payload.inReplyTo as string,
          references: payload.references as string,
          messageId: payload.messageId as string,
        },
        { askPin: askCardPin },
      );
      if (!encrypted.ok) {
        error = encrypted.message || i18n.t('ui.mail.compose.encryptFailed');
        toasts?.show?.(error, 'error');
        sending = false;
        return;
      }
      // The raw message replaces the structured body everywhere it would be
      // read: the /v1/emails POST, the outbox, and the Sent copy.
      for (const key of ['html', 'text', 'attachments', 'has_attachment']) delete payload[key];
      payload.raw = encrypted.payload?.raw;
    } else if (signEnabled) {
      const signed = await buildSignedPayload(
        {
          from: payload.from as string,
          to: payload.to as string[],
          cc: payload.cc as string[],
          bcc: payload.bcc as string[],
          subject: payload.subject as string,
          text: payload.text as string,
          html: payload.html as string,
          attachments: payload.attachments as { filename?: string }[],
          replyTo: payload.reply_to as string,
          inReplyTo: payload.inReplyTo as string,
          references: payload.references as string,
          messageId: payload.messageId as string,
        },
        { askPin: askCardPin },
      );
      if (!signed.ok) {
        error = signed.message || i18n.t('ui.mail.compose.signFailed');
        toasts?.show?.(error, 'error');
        sending = false;
        return;
      }
      for (const key of ['html', 'text', 'attachments', 'has_attachment']) delete payload[key];
      payload.raw = signed.payload?.raw;
    }

    // Undo-send: when enabled and online, hold the message until the window
    // ends instead of posting it now. The hold is written synchronously
    // (localStorage) before any await, then into the outbox, and the main
    // window's pending-send queue — not this component — performs the send.
    // The draft stays until that send is confirmed. Offline falls through
    // to the normal offline-queue path below.
    const undoWindowMs = getUndoSendDelay();
    if (isOnline && undoWindowMs > 0) {
      const sendAt = Date.now() + undoWindowMs;
      const draftId = currentDraftId;
      const serverDraftId = currentDraftServerId;
      const sourceId = sourceMessageId;
      const shouldArchive = archiveAfterSend;
      // Named even when it is the account on screen: the outbox it goes into
      // is the draft's account's, which need not be the one picked as From.
      const sendAs = sendAsAccount || activeAccount() || null;
      let pending: ReturnType<typeof persistPendingSend> | null = null;
      let queued = false;
      try {
        pending = persistPendingSend({
          account: sendOwnerAccount || activeAccount() || 'default',
          dueAt: sendAt,
          subject: String(payload.subject || i18n.t('messages.noSubject')),
          emailData: payload as Record<string, unknown>,
          draftId,
          serverDraftId,
          sourceMessageId: sourceId,
          archive: shouldArchive,
          replyToMessageId: (payload._replyToMessageId as string) || null,
          replyToMessageFolder: (payload._replyToMessageFolder as string) || null,
          sendAs,
        });
        // Undo, or a send that fails, comes back to this draft. Undo has no
        // other copy of a message that was encrypted or signed, so that one is
        // waited for.
        const kept = saveDraft(getDraftData(), { sync: false }).catch((err) => {
          if (payload.raw) throw err;
          console.warn('[Compose] Could not keep a draft of the held message:', err);
        });
        if (payload.raw || nativeWindow) await kept;
        await queueEmail(payload, {
          id: pending.id,
          holdUntil: sendAt,
          undoHold: true,
          sendAs,
          skipProcess: true,
          account: pending.account,
          draftId,
          serverDraftId,
          sourceMessageId: sourceId,
        });
        queued = true;
        // The outbox has the message now. The record keeps the deadline only,
        // so the message does not also sit in localStorage.
        markPendingSendQueued(pending.id);
        rememberRecipients(payload);
        setVisible(false);
        reset();
        onSent?.({
          ...replyContextFor(payload),
          queued: true,
          undoSend: true,
          outboxId: pending.id,
          undoWindowMs,
          archive: shouldArchive,
          subject: payload.subject || i18n.t('messages.noSubject'),
          pendingSend: pending,
          draftId,
          serverDraftId,
          sourceMessageId: sourceId,
        });
        if (nativeWindow) closeNativeWindow();
      } catch (err) {
        // Once the outbox row exists the send is real. Dropping the pending
        // record here would still leave that row, which goes out on its own.
        if (pending && !queued) forgetPendingSend(pending.id);
        if (!queued && !isDemoBlockedError(err)) {
          error = i18n.t('ui.mail.compose.queueFailed');
          toasts?.show?.(error, 'error');
        } else if (queued) {
          console.error('[Compose] Undo-send was queued but finishing up failed:', err);
        }
      } finally {
        sending = false;
      }
      return;
    }

    // An account with its own outgoing server is sent by the main window's
    // outbox: only that window may use the mail engine, and the outbox
    // already files the Sent copy and retries. So the message is queued here
    // as it is offline, and the main window is told to send it now.
    const sendFromOutbox = isOnline && sendsThroughOutbox(sendAsAccount || activeAccount());
    if (!isOnline || sendFromOutbox) {
      try {
        const queued = await queueEmail(payload, {
          sendAs: sendAsAccount,
          skipProcess: sendFromOutbox,
        });
        rememberRecipients(payload);
        await cleanUpSentDraft();
        if (!nativeWindow && !sendFromOutbox) {
          toasts?.show?.(i18n.t('ui.mail.compose.queuedOffline'), 'info');
        }
        setVisible(false);
        const shouldArchive = archiveAfterSend;
        reset();
        onSent?.({
          ...replyContextFor(payload),
          queued: true,
          // The outbox says "Message sent" itself once the server has it.
          sendNow: sendFromOutbox,
          outboxId: queued.id,
          archive: shouldArchive,
          toast:
            nativeWindow && !sendFromOutbox
              ? { message: i18n.t('ui.mail.compose.queuedOffline'), type: 'info' }
              : undefined,
        });
        if (nativeWindow) closeNativeWindow();
      } catch (err) {
        if (!isDemoBlockedError(err)) {
          error = i18n.t('ui.mail.compose.queueFailed');
          toasts?.show?.(error, 'error');
        }
      } finally {
        sending = false;
      }
      return;
    }
    let accepted = false;
    // Who it goes out as, read before the request: the account on screen can
    // change while it is under way.
    let sendAs = sendAsAccount;
    let onScreen = activeAccount();
    try {
      // Strip internal fields before sending to API
      const apiPayload = { ...payload };
      delete apiPayload._replyToMessageId;
      delete apiPayload._replyToMessageFolder;
      delete apiPayload._replyToAccount;

      // Checked when the payload was built; read again so a sign-out since
      // then can't send the message with the active account's credentials.
      const senderOptions = sendAsRequestOptions();
      if (!senderOptions) throw new Error(missingSenderError());
      sendAs = sendAsAccount;
      onScreen = activeAccount();
      const sender = resolveSenderAuth(sendAs, onScreen);
      await Remote.request('Emails', apiPayload, { ...senderOptions, method: 'POST' });
      accepted = true;
      // Captured from whichever Sent-copy save runs below, then handed to the
      // main window so it can show the message in Sent instantly (optimistic
      // insert) instead of waiting for the backend indexer.
      let sentCopyResponse: unknown = null;
      // Sent as another signed-in account: the copy goes to that account's
      // Sent folder, filed with its credentials. An address sent with a
      // catch-all password has no mailbox of its own, so its copy goes to
      // the active account's Sent folder like a normal send.
      const sentAs = sender?.kind === 'account' ? sendAs : null;
      const sentAsFolder = sentAs ? await resolveSentFolderForAccount(sentAs) : null;
      if (sentAs) {
        try {
          sentCopyResponse = await saveSentCopy(payload, sentAs, null, sentAsFolder, senderOptions);
        } catch (sentErr) {
          console.error('[Compose] Failed to save sent copy for', sentAs, sentErr);
          if (!nativeWindow) {
            toasts?.show?.(i18n.t('ui.mail.compose.sentCopyFailed'), 'warning');
          }
        }
        if (!nativeWindow) markOriginalAsAnswered();
      } else if (!nativeWindow) {
        sentCopyResponse = await saveSentCopyWrapper(payload, onScreen);
        // Mark original message as \Answered after successful reply
        markOriginalAsAnswered();
      } else {
        // Native compose window: save the Sent copy here, where `payload`
        // still carries full attachment content. This used to be delegated
        // to the main window via a stripped-down sentCopyPayload, which
        // dropped attachments from the Sent folder entirely. The compose
        // window has working network + auth (it just sent the email); the
        // only thing it lacks is the IDB folder store, so we use the Sent
        // folder the main window resolved and handed over at open time.
        // The \Answered flag + draft cleanup still run in the main window
        // (those need IDB) — see the compose:sent handler in main.ts.
        try {
          sentCopyResponse = await saveSentCopy(payload, onScreen || null, null, nativeSentFolder);
        } catch (sentErr) {
          console.error('[Compose] Failed to save sent copy (native window):', sentErr);
        }
      }
      // Capture IDs before reset() clears them — needed for cleanup
      const msgIdToDelete = sourceMessageId;
      const serverDraftIdToDelete = currentDraftServerId;
      const draftIdToDelete = currentDraftId;
      // Draft/source cleanup uses IDB which isn't available in native window
      if (!nativeWindow) await cleanUpSentDraft();
      success = i18n.t('ui.mail.compose.messageSent');
      rememberRecipients(payload);
      if (!nativeWindow) toasts?.show?.(i18n.t('ui.mail.compose.messageSent'), 'success');
      setVisible(false);
      const shouldArchive = archiveAfterSend;
      // Build a lightweight sent copy payload for the main window (strip attachment content)
      const sentCopyPayload = nativeWindow
        ? {
            from: payload.from,
            to: payload.to,
            cc: payload.cc,
            bcc: payload.bcc,
            subject: payload.subject,
            html: payload.html,
            text: payload.text,
            inReplyTo: payload.inReplyTo,
            references: payload.references,
            has_attachment: payload.has_attachment || false,
            replyToMessageId: payload._replyToMessageId || null,
            replyToMessageFolder: payload._replyToMessageFolder || null,
          }
        : null;
      const optimisticSent = buildOptimisticSentSource(
        payload,
        sentCopyResponse as Record<string, unknown>,
      );
      reset();
      onSent?.({
        ...replyContextFor(payload),
        archive: shouldArchive,
        draftId: draftIdToDelete,
        serverDraftId: serverDraftIdToDelete,
        sourceMessageId: msgIdToDelete,
        sentCopyPayload,
        sentCopy: optimisticSent,
        // The account this window sent as. The main window may be showing a
        // different account by the time it applies the optimistic Sent copy.
        account: sentAs || onScreen || null,
        sentFolder: sentAs ? sentAsFolder : nativeWindow ? nativeSentFolder || null : null,
        toast: nativeWindow
          ? { message: i18n.t('ui.mail.compose.messageSent'), type: 'success' }
          : undefined,
      });
      if (nativeWindow) closeNativeWindow();
    } catch (err) {
      if (isDemoBlockedError(err)) return;
      const e = err as {
        name?: string;
        message?: string;
        status?: number;
        isClientTimeout?: boolean;
      };
      // A plain error without a status is one raised here before anything was
      // sent (signed out), unless it is about the connection.
      const requested =
        e.status !== undefined ||
        e.name !== 'Error' ||
        /network|fetch|Load failed/.test(e.message || '');
      if (!accepted && requested && mayHaveBeenAccepted(e)) {
        try {
          // The server may have it already: only the answer was lost
          const timedOut = e.isClientTimeout === true;
          await queueEmail(payload, { sendAs: sendAs || onScreen, unconfirmed: true, timedOut });
          const notice = i18n.t(
            timedOut ? 'ui.mail.outbox.unconfirmed' : 'ui.mail.compose.queuedRetry',
          );
          rememberRecipients(payload);
          await cleanUpSentDraft();
          if (!nativeWindow) toasts?.show?.(notice, 'warning');
          setVisible(false);
          const shouldArchive = archiveAfterSend;
          reset();
          onSent?.({
            ...replyContextFor(payload),
            queued: true,
            archive: shouldArchive,
            toast: nativeWindow ? { message: notice, type: 'warning' } : undefined,
          });
          if (nativeWindow) closeNativeWindow();
        } catch (queueErr) {
          if (!isDemoBlockedError(queueErr)) {
            error = e?.message || i18n.t('ui.mail.compose.sendFailed');
            toasts?.show?.(error, 'error');
          }
        }
      } else {
        error = describeSendError(e?.message || i18n.t('ui.mail.compose.sendFailed'));
        toasts?.show?.(error, 'error');
      }
    } finally {
      sending = false;
    }
  };

  const send = async () => {
    // proceedWithSend() catches its own errors internally, but everything in
    // this function runs before its try blocks begin (attachmentLoading
    // check, checkAttachmentReminder, and proceedWithSend's own
    // isDemoMode/autosaveTimer.stop/buildPayload calls). send() is bound
    // directly to the Send button's onclick with nothing downstream awaiting
    // or catching it, so any throw here becomes an unhandled promise
    // rejection — on iOS that terminates the WKWebView process outright
    // (see notification-manager.js's cold-start crash fix) rather than just
    // logging like on desktop, which reads as "the Send button does
    // nothing." This is a last-resort guard, not the primary error path.
    try {
      if (attachmentLoading > 0) {
        error = i18n.t('ui.mail.compose.waitAttachments');
        return;
      }
      if (askAboutUnfinished('send')) return;
      if (checkAttachmentReminder()) {
        showAttachmentReminderModal = true;
        return;
      }
      await proceedWithSend();
    } catch (err) {
      console.error('[Compose] Unexpected error sending message:', err);
      sending = false;
      error = (err as Error)?.message || i18n.t('ui.mail.compose.sendFailed');
      toasts?.show?.(error, 'error');
    }
  };

  // Ctrl+Enter (Command+Enter on a Mac, or the key it was rebound to in
  // Settings) sends from any field of the composer. Caught on the way down,
  // so the rich editor does not break the line for it first. The composer's
  // own dialogs (schedule, link, attachment reminder) are drawn outside this
  // element and keep their keys.
  //
  // Ctrl+S (or its rebound key) saves the draft the same way. The app's own
  // shortcuts are off while the full composer is open, so without this the
  // key did nothing there, and in a browser it opened the Save Page dialog.
  const onComposeKeydown = (event: KeyboardEvent) => {
    // Ctrl+J (Command+J on a Mac) opens the AI Assistant, where it is on.
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'j' &&
      aiFeatureOn(aiAccount, 'compose')
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) aiSession.setPanelOpen(!get(aiSession.panelOpen));
      return;
    }
    // Esc stops the assistant, or drops its proposal, before it does anything else.
    if (
      event.key === 'Escape' &&
      get(aiState).status !== 'idle' &&
      get(aiState).where === 'editor'
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (get(aiState).status === 'running') aiSession.cancel();
      else aiSession.discard();
      return;
    }
    if (keyboardShortcuts.matches(event, 'save-draft')) {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || sending) return;
      void saveCurrentDraft();
      return;
    }
    if (!keyboardShortcuts.matches(event, 'send-message')) return;
    event.preventDefault();
    event.stopPropagation();
    // (a held key, or one pressed again while the message is going out)
    if (event.repeat || sending) return;
    send();
  };

  const startAutosave = () => {
    // A save can finish after another message was opened
    const id = currentDraftId;
    autosaveTimer?.stop();
    autosaveTimer = createAutosaveTimer(getDraftData, {
      onStart: () => {
        draftStatus = 'saving';
        draftStatusDetail = '';
      },
      onSave: (saved: Record<string, unknown>) => {
        if (currentDraftId !== id) return;
        currentDraftServerId = (saved.serverId as string) || currentDraftServerId;
        currentDraftSyncedAt = (saved.lastSyncedAt as number) || currentDraftSyncedAt;
        lastSavedAt = saved.updatedAt ? new Date(saved.updatedAt as number).getTime() : Date.now();
        setDraftStatusFromDraft(saved);
      },
      onError: (err: Error) => {
        const errorMessage = err?.message || i18n.t('ui.mail.compose.unknownError');
        toasts?.show?.(i18n.t('ui.mail.compose.autoSaveFailed', { error: errorMessage }), 'error');
        if (currentDraftId !== id) return;
        draftStatus = 'error';
        draftStatusDetail = errorMessage;
      },
    });
    autosaveTimer.start();
    if (draftDirty) autosaveTimer.markDirty();
  };

  const finishOpen = (shouldFocusToField = false) => {
    composeOpenedAt = Date.now();
    // Known before the first save, so every save of this message, and its
    // removal once sent or discarded, is of the same draft.
    currentDraftId ||= `draft_${Date.now()}`;
    setVisible(true);
    setTimeout(() => {
      initEditor(shouldFocusToField);
    }, 0);
    tick().then(() => {
      clearComposeInlineHeights();
    });
    // open() can run while compose is already open (a reply from the list);
    // this also stops the previous draft's timer
    startAutosave();
  };

  const normalizePrefillList = (value: unknown) => {
    if (!value) return [];
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) {
      return value
        .map((item) => {
          if (typeof item === 'string') return item;
          if (typeof item === 'object' && item) {
            const i = item as Record<string, unknown>;
            return (i.email || i.address || i.value || '') as string;
          }
          return '';
        })
        .filter(Boolean);
    }
    return [];
  };

  // A draft that is on screen or minimized already is shown, not read again.
  const showIfOpen = async (draftId: unknown) => {
    if (visible && currentDraftId === draftId) {
      toasts?.show?.(i18n.t('ui.mail.compose.draftAlreadyOpen'), 'info');
      return true;
    }
    const minimizedDraft = minimizedDrafts.find(
      (d) => (d as { meta: { currentDraftId: string } })?.meta?.currentDraftId === draftId,
    );
    if (!minimizedDraft) return false;
    await restoreMinimizedDraft(minimizedDraft);
    return true;
  };

  const open = async (prefill: Record<string, unknown> = {}) => {
    let draft: Awaited<ReturnType<typeof getDraft>>;
    let draftRead = false;
    if (prefill?.draftId) {
      if (await showIfOpen(prefill.draftId)) return;
      // This waits for a save still under way, and another message can be
      // started meanwhile: the form is not touched until it is done.
      try {
        draft = await getDraft(prefill.draftId as string, prefill.account as string | undefined);
        draftRead = true;
      } catch (err) {
        console.error('[Compose] Failed to load draft:', err);
      }
    }
    // Auto-save the current draft instead of blocking the user
    if (mustKeepOpenMessage()) await keepOpenMessage();
    if (prefill?.draftId && (await showIfOpen(prefill.draftId))) return;
    // Nothing is awaited from here on, so the form is filled in one go
    reset();
    activeDraftKey = nextDraftKey();
    let resolvedPrefill = prefill;
    if (prefill?.mailto && typeof prefill.mailto === 'string') {
      const parsedMailto = parseMailto(prefill.mailto);
      mailtoData = parsedMailto;
      resolvedPrefill = { ...mailtoToPrefill(parsedMailto), ...prefill };
    } else {
      mailtoData = prefill.mailto || null;
    }
    if (resolvedPrefill.draftId) {
      // Undo send brings the message as it was to go out, and the draft kept
      // when it was sent. That draft is the message as it was written, so its
      // content is used unless it could not be saved at the time (heldAt).
      let draftIsLatest = false;
      if (draft) {
        draftIsLatest = (draft.updatedAt || 0) >= (Number(resolvedPrefill.heldAt) || 0);
        // Another account may have been switched to while this waited
        draftAccount = draft.account || draftAccount;
        currentDraftId = draft.id;
        currentDraftServerId = draft.serverId || null;
        currentDraftSyncedAt = draft.lastSyncedAt || null;
        selectFrom(draft.from || '');
        toList = draft.to || [];
        ccList = draft.cc || [];
        bccList = draft.bcc || [];
        replyTo = draft.replyTo || '';
        inReplyTo = draft.inReplyTo || '';
        references = draft.references || '';
        replyToMessageId = draft.replyToMessageId || null;
        replyToMessageFolder = draft.replyToMessageFolder || null;
        subject = draft.subject || '';
        body = draft.body || '';
        isPlainText = draft.isPlainText || false;
        encryptEnabled = Boolean(draft.encrypt);
        signEnabled = Boolean(draft.sign);
        attachments = draftIsLatest ? draft.attachments || [] : [];
        lastSavedAt = draft.updatedAt ? new Date(draft.updatedAt).getTime() : null;
        setDraftStatusFromDraft(draft as Record<string, unknown>);
        activeDraftKey = currentDraftId || activeDraftKey;
        // Only on this device so far (an undone send): save it on close too
        draftDirty = draft.syncStatus !== 'synced';
      } else if (draftRead) {
        currentDraftId = resolvedPrefill.draftId as string;
      }
      if (resolvedPrefill.encrypt) encryptEnabled = true;
      resolvedPrefill = draftIsLatest
        ? {
            ...resolvedPrefill,
            html: undefined,
            text: undefined,
            body: undefined,
            attachments: undefined,
          }
        : // Its quote has the images the reader was holding back
          { ...resolvedPrefill, html: sanitizeQuotedHtml(resolvedPrefill.html as string) };
    }
    if (resolvedPrefill.to) {
      const normalizedTo = normalizePrefillList(resolvedPrefill.to);
      toList = normalizedTo.length
        ? normalizedTo
        : Array.isArray(resolvedPrefill.to)
          ? (resolvedPrefill.to as string[]).filter(Boolean)
          : [resolvedPrefill.to as string];
    }
    if (resolvedPrefill.cc) {
      const normalizedCc = normalizePrefillList(resolvedPrefill.cc);
      ccList = normalizedCc.length
        ? normalizedCc
        : Array.isArray(resolvedPrefill.cc)
          ? (resolvedPrefill.cc as string[]).filter(Boolean)
          : [resolvedPrefill.cc as string];
    }
    if (resolvedPrefill.bcc) {
      const normalizedBcc = normalizePrefillList(resolvedPrefill.bcc);
      bccList = normalizedBcc.length
        ? normalizedBcc
        : Array.isArray(resolvedPrefill.bcc)
          ? (resolvedPrefill.bcc as string[]).filter(Boolean)
          : [resolvedPrefill.bcc as string];
    }
    if (resolvedPrefill.replyTo || resolvedPrefill.reply_to) {
      const replyToValue = resolvedPrefill.replyTo || resolvedPrefill.reply_to;
      replyTo = Array.isArray(replyToValue)
        ? (replyToValue as string[])[0]
        : (replyToValue as string) || '';
    }
    if (resolvedPrefill.inReplyTo || resolvedPrefill.in_reply_to) {
      const inReplyToValue = resolvedPrefill.inReplyTo || resolvedPrefill.in_reply_to;
      inReplyTo = Array.isArray(inReplyToValue)
        ? (inReplyToValue as string[])[0]
        : (inReplyToValue as string) || '';
    }
    if (resolvedPrefill.references) {
      references = Array.isArray(resolvedPrefill.references)
        ? (resolvedPrefill.references as string[]).join(' ')
        : (resolvedPrefill.references as string) || '';
    }
    if (resolvedPrefill.replyToMessageId) {
      replyToMessageId = resolvedPrefill.replyToMessageId as string;
    }
    if (resolvedPrefill.replyToMessageFolder) {
      replyToMessageFolder = resolvedPrefill.replyToMessageFolder as string;
    }
    if (resolvedPrefill.subject) subject = resolvedPrefill.subject as string;
    if (resolvedPrefill.from) selectFrom(resolvedPrefill.from as string);
    // A reply or forward belongs to the account its message is in, which in
    // All inboxes need not be the one on screen.
    if (resolvedPrefill.account) draftAccount = resolvedPrefill.account as string;
    // Forwards arrive with the original's files already decoded (see
    // getForwardAttachments). Appended rather than assigned so a draft reopened
    // with attachments keeps them.
    if (Array.isArray(resolvedPrefill.attachments) && resolvedPrefill.attachments.length) {
      attachments = [...attachments, ...(resolvedPrefill.attachments as unknown[])];
    }
    if (isPlainText && resolvedPrefill.text) {
      body = resolvedPrefill.text as string;
    } else if (isPlainText && resolvedPrefill.html && !resolvedPrefill.body) {
      // A forward brings only HTML; the quoted original is kept as text,
      // below blank lines left for writing.
      body = `\n\n${htmlToPlainText(resolvedPrefill.html as string)}`;
    } else if (resolvedPrefill.body) {
      body = resolvedPrefill.body as string;
    }

    // Signature: insert visibly at the top of the composed area (above any
    // quote) for a fresh new message or forward. Skipped for draft reopens
    // (body already holds prior content) and for replies (bodyLoading: the
    // quote arrives later via updateReplyBody, which inserts the signature
    // itself, so inserting here too would just be overwritten). A draft that
    // only exists on the server arrives with serverDraftId and no local
    // draftId; its body already carries whatever signature it was written with.
    const skipSig =
      resolvedPrefill.draftId || resolvedPrefill.serverDraftId || resolvedPrefill.bodyLoading;
    const sig = skipSig
      ? { enabled: false, text: '', html: '' }
      : LocalSettings.getSignature(draftAccount);
    if (sig.enabled && !isSignatureEmpty(sig)) {
      if (isPlainText) {
        body = applySignaturePlain(sig, body.replace(/^\n+/, ''));
      } else {
        const baseHtml = (resolvedPrefill.html as string) || body || '';
        const withSig = applySignatureHtml(sig, baseHtml);
        if (editorView) {
          editorView.commands.setContent(withSig);
          editorView.commands.focus('start');
        } else {
          body = withSig;
        }
        // Content already applied with the signature; skip the default set below.
        resolvedPrefill = { ...resolvedPrefill, html: undefined };
      }
    }

    if (resolvedPrefill.html && editorView) {
      editorView.commands.setContent(resolvedPrefill.html as string);
    } else if (resolvedPrefill.html && !isPlainText) {
      body = resolvedPrefill.html as string;
    }
    if (ccList.length) showCc = true;
    if (bccList.length) showBcc = true;
    if (replyTo) showReplyTo = true;
    // Track source message ID for drafts opened from the Drafts folder
    if (resolvedPrefill.sourceMessageId) {
      sourceMessageId = resolvedPrefill.sourceMessageId as string;
    }
    // A draft that already lives on the server but has no local record
    // (written by another client or through the API). Seeding the id here,
    // before the autosave timer starts, makes the first save a PUT on that
    // message instead of a POST that leaves a second copy in Drafts.
    if (resolvedPrefill.serverDraftId && !currentDraftServerId) {
      currentDraftServerId = resolvedPrefill.serverDraftId as string;
    }
    const shouldFocusToField = toList.length === 0;
    finishOpen(shouldFocusToField);
  };

  const close = () => {
    closeComposer();
  };

  // API functions for external use
  const reply = (options: Record<string, unknown> = {}) => open(options);
  const forward = (options: Record<string, unknown> = {}) => open(options);
  const setContacts = (list: unknown[] = []) => {
    contactOptions = mergeRecipientSources(
      list as RecipientOption[],
      contactOptions,
    ) as RecipientOption[];
  };
  const setToList = (list: unknown[] = []) => {
    toList = list as string[];
  };
  const isVisible = () => visible;
  const isMinimized = () => minimized;
  const saveDraftFn = () => {
    saveCurrentDraft();
  };

  const updateReplyBody = (
    newBody?: string,
    options?: { focusTop?: boolean; inReplyTo?: string },
  ) => {
    if (!newBody) return;
    // Another message was opened, or this reply closed, before its quote came
    if (options?.inReplyTo !== undefined && options.inReplyTo !== inReplyTo) return;
    // Prepend the signature above the quote for a fresh reply. This is the
    // reply counterpart to the open() insertion (which handles new/forward);
    // the reply quote only arrives here, after the body loads.
    const sig = LocalSettings.getSignature(draftAccount);
    const withSig = sig.enabled && !isSignatureEmpty(sig);
    // What was written while the quote loaded stays, above it
    const written = draftDirty && draftHasContent({ body, isPlainText }) ? body : '';
    if (isPlainText && !editorView) {
      // The quote arrives as HTML; the textarea would show it as markup.
      // Blank lines above it leave room to write, as in the rich editor.
      const quoted = htmlToPlainText(newBody);
      const caret = plainTextInputEl?.selectionStart ?? 0;
      body = written + (withSig ? applySignaturePlain(sig, quoted) : `\n\n${quoted}`);
      if (written) {
        void tick().then(() => plainTextInputEl?.setSelectionRange(caret, caret));
        return;
      }
      autosaveTimer?.markBaseline?.();
      if (options?.focusTop) {
        tick().then(() => {
          plainTextInputEl?.focus();
          moveCaretToTop();
        });
      }
      return;
    }
    const content = written + (withSig ? applySignatureHtml(sig, newBody) : newBody);
    // Set the HTML content in the editor. emitUpdate=false so tiptap doesn't
    // fire onUpdate → markDraftDirty for programmatic prefill — otherwise an
    // untouched reply would autosave a draft 3s after opening.
    if (editorView) {
      const caret = editorView.state.selection.from;
      editorView.commands.setContent(content, false);
      body = content;
      if (written) {
        editorView.commands.setTextSelection(caret);
        return;
      }
      // Lock in the prefilled content as the no-save baseline so the autosave
      // timer doesn't fire until the user actually changes something.
      autosaveTimer?.markBaseline?.();
      // Focus at the beginning if requested
      if (options?.focusTop) {
        tick().then(() => {
          editorView?.commands.focus('start');
        });
      }
    } else {
      // If editor not ready, set body and it will be loaded when editor initializes
      body = content;
      autosaveTimer?.markBaseline?.();
    }
  };

  onMount(() => {
    registerApi?.({
      open,
      close,
      reply,
      forward,
      setContacts,
      setToList,
      isVisible,
      isMinimized,
      saveDraft: saveDraftFn,
      updateReplyBody,
      setSentFolder: (folder: string) => {
        nativeSentFolder = folder;
      },
      visibility,
    });
    const handleClickOutside = (event: MouseEvent) => {
      if (
        showEmoji &&
        emojiPickerRef &&
        !emojiPickerRef.contains(event.target as HTMLElement) &&
        emojiButtonRef &&
        !emojiButtonRef.contains(event.target as HTMLElement)
      ) {
        showEmoji = false;
      }
      // Format menu stays open until explicitly closed via toggle button
      if (showMobileMenu && !(event.target as HTMLElement)?.closest?.('.mobile-menu')) {
        showMobileMenu = false;
      }
    };
    document.addEventListener('click', handleClickOutside);
    // Native compose windows get their account injected after mount
    // (compose:init); in the main window the account can change while
    // Compose stays mounted.
    window.addEventListener('fe:account-switched', syncActiveEmail);
    return () => {
      document.removeEventListener('click', handleClickOutside);
      window.removeEventListener('fe:account-switched', syncActiveEmail);
      editorView?.destroy();
      autosaveTimer?.stop?.();
    };
  });

  onDestroy(() => {
    aiSession.reset();
    destroyRetiredEditor();
    editorView?.destroy();
    autosaveTimer?.stop?.();
    for (const att of thumbnails.keys()) releaseAttachmentThumbnail(att);
  });
</script>

{#snippet recipientSuggestionList(field: 'to' | 'cc' | 'bcc')}
  {#if showAddressBook === field && recipientSuggestions.length}
    <!-- mousedown is cancelled so the field keeps focus (and the phone keeps
         its keyboard) while a suggestion is tapped; Safari does not focus
         buttons, so without it the field blurred and the list closed before
         the tap landed. -->
    <div
      class="contact-suggestions fixed z-50 overflow-y-auto overscroll-contain border border-border bg-popover text-popover-foreground shadow-lg"
      class:invisible={suggestionPlacement.field !== field}
      style:top="{suggestionPlacement.top}px"
      style:left="{suggestionPlacement.left}px"
      style:width="{suggestionPlacement.width}px"
      style:max-height="{suggestionPlacement.maxHeight}px"
      id="compose-{field}-suggestions"
      role="listbox"
      aria-label={$t('compose.suggested')}
      data-testid="recipient-suggestions"
      data-placement={suggestionPlacement.above ? 'above' : 'below'}
      onmousedown={(event) => event.preventDefault()}
    >
      {#each recipientSuggestions as contact, idx (contact.email)}
        <button
          type="button"
          id="compose-{field}-suggestion-{idx}"
          role="option"
          aria-selected={recipientSuggestionIndex === idx}
          tabindex="-1"
          class="flex min-h-11 w-full flex-col justify-center px-3 py-2 text-left text-sm md:min-h-0"
          class:bg-accent={recipientSuggestionIndex === idx}
          data-testid="recipient-suggestion"
          onmouseenter={() => (recipientSuggestionIndex = idx)}
          onclick={() => applyRecipientSuggestion(field, contact)}
        >
          <span class="truncate">
            {contact.name || contact.email}{#if contact.name && contact.company}<span
                class="text-muted-foreground"
              >
                {' '}&mdash; {contact.company}
              </span>{/if}
          </span>
          {#if contact.name}
            <span class="truncate text-xs text-muted-foreground">{contact.email}</span>
          {/if}
        </button>
      {/each}
    </div>
  {/if}
{/snippet}

<Tooltip.Provider>
  {#if visible && !minimized}
    {#if centered}
      <div class="fixed inset-0 z-50 bg-background/80 backdrop-blur-sm"></div>
    {/if}
    <div
      class={nativeWindow
        ? 'relative flex flex-col bg-background w-full h-screen overflow-hidden'
        : 'fixed inset-0 z-50 flex flex-col bg-background border border-border shadow-2xl ring-1 ring-black/5 dark:ring-white/10 overflow-hidden transition-all'}
      class:md:inset-auto={floating}
      class:md:bottom-4={floating}
      class:md:right-4={floating}
      class:md:left-auto={floating}
      class:md:top-auto={floating}
      class:w-full={!nativeWindow && !expanded}
      class:h-full={!nativeWindow && !expanded}
      class:md:w-[560px]={floating && !compact}
      class:md:h-[600px]={floating && !compact}
      class:md:w-[650px]={floating && compact}
      class:md:h-[700px]={floating && compact}
      class:md:top-8={centered}
      class:md:bottom-8={centered}
      class:md:left-0={centered}
      class:md:right-0={centered}
      class:md:max-w-5xl={centered}
      class:md:mx-auto={centered}
      role="dialog"
      aria-modal={!compact && !nativeWindow}
      bind:this={composeRoot}
      data-testid="compose-modal"
      data-fe-compose={nativeWindow
        ? 'window'
        : floating
          ? 'floating'
          : centered
            ? 'centered'
            : 'full'}
      data-fe-compose-wide={floating && compact ? '' : undefined}
      onkeydowncapture={onComposeKeydown}
      data-attachment-bytes={attachmentBytes}
      ondragenter={onComposeDragEnter}
      ondragover={onComposeDragOver}
      ondragleave={onComposeDragLeave}
      ondrop={onComposeDrop}
    >
      {#if isDraggingFile}
        <div
          class="pointer-events-none absolute inset-0 z-[60] flex flex-col items-center justify-center gap-3 bg-primary/10 backdrop-blur-sm border-2 border-dashed border-primary"
          data-testid="compose-drop-overlay"
        >
          <Paperclip class="h-10 w-10 text-fg-link" />
          <p class="text-base font-medium text-fg-link">{$t('compose.dropFiles')}</p>
        </div>
      {/if}
      <header
        class="flex h-14 items-center justify-between gap-3 px-4 bg-muted/30"
        style="padding-top: env(safe-area-inset-top, 0px); box-sizing: content-box;"
      >
        <Button
          variant="ghost"
          size="icon"
          class="md:hidden"
          onclick={() => closeComposer()}
          aria-label={$t('common.close')}
        >
          <ChevronLeft class="h-5 w-5" />
        </Button>

        <div class="flex items-center gap-2 min-w-0 flex-1">
          <h1 class="text-lg font-semibold truncate">{$t('compose.newMessage')}</h1>
          {#if draftStatusLabel}
            {#if draftStatusDetail}
              <Tooltip.Root>
                <Tooltip.Trigger tabindex={0}>
                  <Badge
                    variant={draftStatus === 'error' ? 'destructive' : 'secondary'}
                    class="text-xs shrink-0"
                  >
                    {draftStatusLabel}
                  </Badge>
                </Tooltip.Trigger>
                <Tooltip.Content side="bottom"><p>{draftStatusDetail}</p></Tooltip.Content>
              </Tooltip.Root>
            {:else}
              <Badge
                variant={draftStatus === 'error' ? 'destructive' : 'secondary'}
                class="text-xs shrink-0"
              >
                {draftStatusLabel}
              </Badge>
            {/if}
          {/if}
        </div>

        <div class="flex items-center gap-1">
          {#if !nativeWindow}
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  class="hidden md:flex"
                  onclick={minimizeComposer}
                  aria-label={$t('compose.minimize')}
                >
                  <Minus class="h-4 w-4" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content side="bottom"><p>{$t('compose.minimize')}</p></Tooltip.Content>
            </Tooltip.Root>
          {/if}
          {#if !nativeWindow && !fullScreen}
            {#if expanded}
              <Tooltip.Root>
                <Tooltip.Trigger>
                  <Button
                    variant="ghost"
                    size="icon"
                    class="hidden md:flex"
                    onclick={() => {
                      if (!isDesktopViewport()) return;
                      expanded = false;
                      setCompact(true);
                    }}
                    aria-label={$t('compose.compactView')}
                  >
                    <Minimize2 class="h-4 w-4" />
                  </Button>
                </Tooltip.Trigger>
                <Tooltip.Content side="bottom"><p>{$t('compose.compactView')}</p></Tooltip.Content>
              </Tooltip.Root>
            {:else if compact}
              <Tooltip.Root>
                <Tooltip.Trigger>
                  <Button
                    variant="ghost"
                    size="icon"
                    class="hidden md:flex"
                    onclick={() => {
                      if (!isDesktopViewport()) return;
                      setCompact(false);
                      expanded = true;
                    }}
                    aria-label={$t('compose.fullscreen')}
                  >
                    <Maximize2 class="h-4 w-4" />
                  </Button>
                </Tooltip.Trigger>
                <Tooltip.Content side="bottom"><p>{$t('compose.fullscreen')}</p></Tooltip.Content>
              </Tooltip.Root>
            {:else}
              <Tooltip.Root>
                <Tooltip.Trigger>
                  <Button
                    variant="ghost"
                    size="icon"
                    class="hidden md:flex"
                    onclick={() => {
                      if (!isDesktopViewport()) return;
                      setCompact(false);
                      expanded = true;
                    }}
                    aria-label={$t('common.expand')}
                  >
                    <Maximize2 class="h-4 w-4" />
                  </Button>
                </Tooltip.Trigger>
                <Tooltip.Content side="bottom"><p>{$t('common.expand')}</p></Tooltip.Content>
              </Tooltip.Root>
            {/if}
          {/if}
          {#if !nativeWindow}
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  class="hidden md:flex"
                  onclick={() => closeComposer()}
                  aria-label={$t('common.close')}
                >
                  <X class="h-4 w-4" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content side="bottom"><p>{$t('common.close')}</p></Tooltip.Content>
            </Tooltip.Root>
          {/if}

          <Button
            variant="ghost"
            size="icon"
            class="md:hidden h-12 w-12"
            onclick={triggerFilePicker}
            aria-label={$t('compose.attachFile')}
          >
            <Paperclip size={32} />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            class="md:hidden h-12 w-12"
            onclick={send}
            disabled={sending}
            aria-label={sending ? $t('compose.sending') : $t('compose.send')}
          >
            {#if sending}
              <Loader2 size={32} class="text-fg-link animate-spin" />
            {:else}
              <Send size={32} class="text-fg-link" />
            {/if}
          </Button>
          <div class="relative md:hidden">
            <Button
              variant="ghost"
              size="icon"
              class="mobile-menu h-12 w-12"
              onclick={() => (showMobileMenu = !showMobileMenu)}
              aria-label={$t('compose.moreOptions')}
            >
              <MoreVertical size={32} />
            </Button>
            {#if showMobileMenu}
              {@const hasContent =
                !editorView?.isEmpty || toList.length > 0 || subject.trim().length > 0}
              <div
                class="absolute right-0 top-full mt-1 min-w-[180px] border border-border bg-popover p-1 shadow-lg z-[100]"
              >
                {#if !isPlainText}
                  <button
                    type="button"
                    class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground"
                    onclick={() => {
                      showMobileMenu = false;
                      openLinkModal();
                    }}
                  >
                    <Link2 class="h-4 w-4" />
                    {$t('compose.insertLink')}
                  </button>
                  <button
                    type="button"
                    class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground"
                    onclick={() => {
                      showMobileMenu = false;
                      triggerImagePicker();
                    }}
                  >
                    <ImageIcon class="h-4 w-4" />
                    {$t('compose.insertImage')}
                  </button>
                  <div class="h-px bg-border my-1"></div>
                {/if}
                <button
                  type="button"
                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground"
                  onclick={() => {
                    showMobileMenu = false;
                    togglePlainText();
                  }}
                >
                  {#if isPlainText}
                    <Type class="h-4 w-4" />
                    {$t('compose.richText')}
                  {:else}
                    <FileText class="h-4 w-4" />
                    {$t('compose.plainTextSwitch')}
                  {/if}
                </button>
                <button
                  type="button"
                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground"
                  onclick={() => {
                    showMobileMenu = false;
                    templatesOpen = true;
                  }}
                  data-testid="compose-templates-mobile"
                >
                  <LayoutTemplate class="h-4 w-4" />
                  {$t('templates.title')}
                </button>
                <div class="h-px bg-border my-1"></div>
                <button
                  type="button"
                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground disabled:opacity-50 disabled:pointer-events-none"
                  disabled={sending}
                  onclick={() => {
                    showMobileMenu = false;
                    openScheduleModal();
                  }}
                >
                  <Clock class="h-4 w-4" />
                  {$t('compose.scheduleSend')}
                </button>
                <div class="h-px bg-border my-1"></div>
                <button
                  type="button"
                  class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground disabled:opacity-50 disabled:pointer-events-none"
                  disabled={!hasContent}
                  onclick={async () => {
                    await saveCurrentDraft();
                    showMobileMenu = false;
                  }}
                >
                  <Save class="h-4 w-4" />
                  {$t('compose.saveAsDraft')}
                </button>
                <button
                  type="button"
                  class="w-full flex items-center gap-2 px-3 py-2 text-sm text-destructive hover:bg-accent"
                  onclick={() => {
                    showMobileMenu = false;
                    promptDiscardDraft();
                  }}
                >
                  <Trash2 class="h-4 w-4" />
                  {$t('compose.discard')}
                </button>
              </div>
            {/if}
          </div>
        </div>
      </header>

      <div
        class="flex-1 overflow-y-auto p-0 md:p-4 flex flex-col gap-3"
        bind:this={composeScrollEl}
      >
        <div class="space-y-2 shrink-0">
          {#if cannotSendYet}
            <div
              class="flex flex-wrap items-center gap-x-3 gap-y-1 border border-state-caution/30 bg-state-caution/10 px-3 py-2 text-sm"
              role="status"
              data-testid="compose-no-outgoing"
            >
              <span>
                {$t('ui.mail.compose.noOutgoing', { account: sendAsAccount || activeAccount() })}
              </span>
              {#if onSetUpSending}
                <button
                  type="button"
                  class="font-medium underline underline-offset-2 hover:no-underline"
                  onclick={setUpSending}
                >
                  {$t('compose.setUpSending')}
                </button>
              {/if}
            </div>
          {/if}
          <div
            class="flex items-center gap-2 min-h-[44px] md:min-h-[38px] px-3 py-1 border border-input bg-background shadow-xs text-base md:text-sm"
            data-testid="compose-from"
          >
            <span class="shrink-0 text-muted-foreground">{$t('compose.from')}</span>
            {#if customFromDomain}
              <div class="flex min-w-0 flex-1 items-center" data-testid="compose-from-custom">
                <input
                  bind:this={customFromInputEl}
                  bind:value={customFromLocal}
                  type="text"
                  autocomplete="off"
                  autocapitalize="off"
                  spellcheck="false"
                  placeholder={$t('ui.mail.compose.customFromPlaceholder')}
                  aria-label={$t('ui.mail.compose.customFromLabel', { domain: customFromDomain })}
                  class="min-w-0 flex-1 bg-transparent outline-none"
                />
                <span class="shrink-0 text-muted-foreground">@{customFromDomain}</span>
              </div>
            {/if}
            <DropdownMenu.Root
              onOpenChange={(open) => {
                if (open) refreshSendableAccounts();
              }}
            >
              <DropdownMenu.Trigger>
                {#snippet child({ props })}
                  <button
                    type="button"
                    class={customFromDomain
                      ? 'flex shrink-0 items-center'
                      : 'flex min-w-0 flex-1 items-center gap-1 text-left'}
                    aria-label={$t('compose.chooseFrom')}
                    {...props}
                  >
                    {#if !customFromDomain}
                      <span class="truncate">
                        {fromDisplayName
                          ? `${fromDisplayName} <${fromHeaderAddress}>`
                          : fromHeaderAddress}
                      </span>
                    {/if}
                    <ChevronDown class="h-4 w-4 shrink-0 text-muted-foreground" />
                  </button>
                {/snippet}
              </DropdownMenu.Trigger>
              <!-- #compose-root sits at z-index 9999, so the menu must clear it. -->
              <DropdownMenu.Content
                align="start"
                class="z-[10000] min-w-[260px] max-h-[320px] overflow-y-auto"
              >
                {#each sendableAccounts as account (account.email)}
                  <DropdownMenu.Item onclick={() => selectFrom(account.email)}>
                    <div class="min-w-0">
                      <div class="truncate">{account.email}</div>
                      {#if account.name}
                        <div class="truncate text-xs text-muted-foreground">{account.name}</div>
                      {/if}
                    </div>
                  </DropdownMenu.Item>
                  {#each identitiesByAccount[account.email] || [] as other (other.email)}
                    <DropdownMenu.Item
                      onclick={() => selectFrom(other.email)}
                      data-testid="compose-from-identity"
                    >
                      <div class="min-w-0 pl-3">
                        <div class="truncate">{other.email}</div>
                        <div class="truncate text-xs text-muted-foreground">
                          {other.name
                            ? $t('ui.mail.compose.namedSentThrough', {
                                name: other.name,
                                account: account.email,
                              })
                            : $t('ui.mail.compose.sentThrough', { account: account.email })}
                        </div>
                      </div>
                    </DropdownMenu.Item>
                  {/each}
                {/each}
                {#if catchallDomains.length}
                  <DropdownMenu.Separator />
                  {#each catchallDomains as domain (domain)}
                    {#each catchallAddresses.filter( (address) => address.endsWith(`@${domain}`) ) as address (address)}
                      <DropdownMenu.Item onclick={() => selectFrom(address)}>
                        <div class="min-w-0">
                          <div class="truncate">{address}</div>
                          <div class="truncate text-xs text-muted-foreground">
                            {$t('ui.mail.compose.catchallUsed')}
                          </div>
                        </div>
                      </DropdownMenu.Item>
                    {/each}
                    <DropdownMenu.Item onclick={() => startCustomFrom(domain)}>
                      <div class="min-w-0">
                        <div class="truncate">
                          {$t('ui.mail.compose.otherAddress', { domain })}
                        </div>
                        <div class="truncate text-xs text-muted-foreground">
                          {$t('ui.mail.compose.catchallOther')}
                        </div>
                      </div>
                    </DropdownMenu.Item>
                  {/each}
                {/if}
                {#if onAddAccount}
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item onclick={addAccountForSending}>
                    <Plus class="mr-2 h-4 w-4" />
                    {$t('compose.addAnotherAccount')}
                  </DropdownMenu.Item>
                {/if}
              </DropdownMenu.Content>
            </DropdownMenu.Root>
          </div>
          <div class="relative" data-recipient-field="to">
            <div
              class="flex flex-wrap items-center gap-1.5 min-h-[44px] md:min-h-[38px] px-3 py-2 md:py-1.5 border border-input bg-background shadow-xs transition-[color,box-shadow] outline-none focus-within:border-ring focus-within:ring-ring/50 focus-within:ring-[3px]"
            >
              {#each toList as rec}
                <Badge variant="secondary" class="gap-1 pl-2 pr-1 text-base md:text-sm">
                  <span class="cursor-pointer" onclick={() => editRecipient('to', rec)}>{rec}</span>
                  <button
                    type="button"
                    class="hover:bg-muted-foreground/20 rounded-full p-0.5"
                    onclick={() => removeRecipient('to', rec)}
                    aria-label={$t('ui.late2.compose.removeRecipient', { address: rec })}
                  >
                    <X class="h-3.5 w-3.5 md:h-3 md:w-3" />
                  </button>
                </Badge>
              {/each}
              <input
                type="text"
                inputmode="email"
                autocapitalize="off"
                autocorrect="off"
                spellcheck="false"
                enterkeyhint="next"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={showAddressBook === 'to' && recipientSuggestions.length > 0}
                aria-controls="compose-to-suggestions"
                aria-activedescendant={showAddressBook === 'to' && recipientSuggestionIndex >= 0
                  ? `compose-to-suggestion-${recipientSuggestionIndex}`
                  : undefined}
                aria-label={$t('compose.to')}
                class="flex-1 min-w-[120px] bg-transparent border-0 outline-none focus:outline-none focus-visible:outline-none text-base md:text-sm placeholder:text-muted-foreground"
                placeholder={toList.length ? '' : $t('compose.to')}
                autocomplete="off"
                bind:value={toInput}
                onfocus={() => onRecipientFocus('to')}
                oninput={(e) => onRecipientInput('to', e)}
                onblur={() => handleRecipientBlur('to')}
                onkeydown={(e) => handleRecipientKeydown('to', e)}
                bind:this={toInputEl}
              />
              <div class="flex items-center gap-1 ml-auto">
                {#if !showCc}
                  <button
                    type="button"
                    class="text-sm md:text-xs text-muted-foreground hover:text-foreground"
                    onclick={() => {
                      showCc = true;
                      tick().then(() => ccInputEl?.focus());
                    }}
                  >
                    {$t('compose.cc')}
                  </button>
                {/if}
                {#if !showBcc}
                  <button
                    type="button"
                    class="text-sm md:text-xs text-muted-foreground hover:text-foreground"
                    onclick={() => {
                      showBcc = true;
                      tick().then(() => bccInputEl?.focus());
                    }}
                  >
                    {$t('compose.bcc')}
                  </button>
                {/if}
              </div>
            </div>
            {@render recipientSuggestionList('to')}
          </div>

          {#if showCc}
            <div class="relative" data-recipient-field="cc">
              <div
                class="flex flex-wrap items-center gap-1.5 min-h-[44px] md:min-h-[38px] px-3 py-2 md:py-1.5 border border-input bg-background shadow-xs transition-[color,box-shadow] outline-none focus-within:border-ring focus-within:ring-ring/50 focus-within:ring-[3px]"
              >
                {#each ccList as rec}
                  <Badge variant="secondary" class="gap-1 pl-2 pr-1 text-base md:text-sm">
                    <span class="cursor-pointer" onclick={() => editRecipient('cc', rec)}>
                      {rec}
                    </span>
                    <button
                      type="button"
                      class="hover:bg-muted-foreground/20 rounded-full p-0.5"
                      onclick={() => removeRecipient('cc', rec)}
                      aria-label={$t('ui.late2.compose.removeRecipient', { address: rec })}
                    >
                      <X class="h-3.5 w-3.5 md:h-3 md:w-3" />
                    </button>
                  </Badge>
                {/each}
                <input
                  type="text"
                  inputmode="email"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck="false"
                  enterkeyhint="next"
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded={showAddressBook === 'cc' && recipientSuggestions.length > 0}
                  aria-controls="compose-cc-suggestions"
                  aria-activedescendant={showAddressBook === 'cc' && recipientSuggestionIndex >= 0
                    ? `compose-cc-suggestion-${recipientSuggestionIndex}`
                    : undefined}
                  aria-label={$t('compose.cc')}
                  class="flex-1 min-w-[120px] bg-transparent border-0 outline-none focus:outline-none focus-visible:outline-none text-base md:text-sm placeholder:text-muted-foreground"
                  placeholder={ccList.length ? '' : $t('compose.cc')}
                  autocomplete="off"
                  bind:value={ccInput}
                  onfocus={() => onRecipientFocus('cc')}
                  oninput={(e) => onRecipientInput('cc', e)}
                  onblur={() => handleRecipientBlur('cc')}
                  onkeydown={(e) => handleRecipientKeydown('cc', e)}
                  bind:this={ccInputEl}
                />
              </div>
              {@render recipientSuggestionList('cc')}
            </div>
          {/if}

          {#if showBcc}
            <div class="relative" data-recipient-field="bcc">
              <div
                class="flex flex-wrap items-center gap-1.5 min-h-[44px] md:min-h-[38px] px-3 py-2 md:py-1.5 border border-input bg-background shadow-xs transition-[color,box-shadow] outline-none focus-within:border-ring focus-within:ring-ring/50 focus-within:ring-[3px]"
              >
                {#each bccList as rec}
                  <Badge variant="secondary" class="gap-1 pl-2 pr-1 text-base md:text-sm">
                    <span class="cursor-pointer" onclick={() => editRecipient('bcc', rec)}>
                      {rec}
                    </span>
                    <button
                      type="button"
                      class="hover:bg-muted-foreground/20 rounded-full p-0.5"
                      onclick={() => removeRecipient('bcc', rec)}
                      aria-label={$t('ui.late2.compose.removeRecipient', { address: rec })}
                    >
                      <X class="h-3.5 w-3.5 md:h-3 md:w-3" />
                    </button>
                  </Badge>
                {/each}
                <input
                  type="text"
                  inputmode="email"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck="false"
                  enterkeyhint="next"
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded={showAddressBook === 'bcc' && recipientSuggestions.length > 0}
                  aria-controls="compose-bcc-suggestions"
                  aria-activedescendant={showAddressBook === 'bcc' && recipientSuggestionIndex >= 0
                    ? `compose-bcc-suggestion-${recipientSuggestionIndex}`
                    : undefined}
                  aria-label={$t('compose.bcc')}
                  class="flex-1 min-w-[120px] bg-transparent border-0 outline-none focus:outline-none focus-visible:outline-none text-base md:text-sm placeholder:text-muted-foreground"
                  placeholder={bccList.length ? '' : $t('compose.bcc')}
                  autocomplete="off"
                  bind:value={bccInput}
                  onfocus={() => onRecipientFocus('bcc')}
                  oninput={(e) => onRecipientInput('bcc', e)}
                  onblur={() => handleRecipientBlur('bcc')}
                  onkeydown={(e) => handleRecipientKeydown('bcc', e)}
                  bind:this={bccInputEl}
                />
              </div>
              {@render recipientSuggestionList('bcc')}
            </div>
          {/if}

          <div class="relative flex items-center gap-1">
            <Input
              type="text"
              placeholder={$t('compose.subject')}
              class="bg-background h-11 md:h-9 text-base md:text-sm"
              bind:value={subject}
              oninput={markDraftDirty}
              onfocus={() => (lastFocusedField = 'subject')}
              bind:ref={subjectInputEl}
            />
            {#if aiEnabled && !aiOwnEmpty}
              <AiSubjectSuggest session={aiSession} />
            {/if}
          </div>
        </div>

        {#if encryptEnabled}
          <div
            class="mx-4 mb-2 flex items-start gap-2 border px-3 py-2 text-xs {encryptReady
              ? 'border-border bg-muted/40 text-muted-foreground'
              : 'border-destructive/40 bg-destructive/10 text-destructive'}"
            data-testid="compose-encrypt-banner"
          >
            <Lock class="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              {#if encryptHasBcc}
                {$t('ui.mail.compose.bannerBcc')}
              {:else if encryptCoverage.allCovered}
                {$t('ui.mail.compose.bannerCovered', {
                  addresses: encryptCoverage.statuses.map((r) => r.email).join(', '),
                })}
              {:else if encryptCoverage.statuses.length}
                {$t('ui.mail.compose.bannerMissing', {
                  addresses: encryptCoverage.missing.join(', '),
                })}
              {:else}
                {$t('ui.mail.compose.bannerEmpty')}
              {/if}
            </span>
          </div>
        {/if}

        {#if aiShowReplyChips}
          <AiReplyChips session={aiSession} />
        {/if}
        <div class="flex-1 min-h-[200px] flex flex-col" onclick={focusEditor}>
          {#if !isPlainText}
            <div
              class="rich-editor prose prose-sm dark:prose-invert max-w-none flex-1 flex flex-col"
            ></div>
          {:else}
            <Textarea
              class="flex-1 min-h-[200px] resize-none"
              rows={14}
              placeholder={$t('compose.message')}
              dir="auto"
              bind:value={body}
              oninput={(event) => {
                aiOwnEmpty = textareaOwnTextEmpty(event.currentTarget as HTMLTextAreaElement);
                markDraftDirty();
              }}
              onfocus={() => (lastFocusedField = 'editor')}
              bind:ref={plainTextInputEl}
            />
          {/if}
        </div>
        {#if aiEnabled && !isPlainText}
          <AiSelectionMenu session={aiSession} editor={editorView} enabled={aiEnabled} />
          <AiReviewBar session={aiSession} editor={editorView} account={aiAccount} />
        {/if}

        <input
          type="file"
          multiple
          class="attach-input hidden"
          bind:this={attachInputEl}
          onchange={(e) => onFilesSelected(null, e)}
        />
        <input
          type="file"
          accept="image/*"
          class="image-input hidden"
          bind:this={imageInputEl}
          onchange={(e) => onImageSelected(null, e)}
        />
      </div>

      {#if blanks.length}
        <TemplateBlanksBar
          names={blanks}
          account={aiAccount}
          tabHint={!isPlainText && !isTouchPrimary()}
          source={blanksSource}
          onNext={goToFirstBlank}
          onFill={fillTemplateBlanks}
        />
      {/if}

      {#if attachments.length}
        <div class="flex flex-wrap gap-2 px-4 py-2 border-t border-border shrink-0">
          {#each attachmentCards as card}
            <div class="flex items-center gap-2 px-3 py-2 border border-border bg-muted">
              {#if card.isImage && card.previewUrl}
                <img src={card.previewUrl} alt={card.name as string} class="h-8 w-8 object-cover" />
              {:else}
                <Badge variant="outline" class="text-xs">{card.badge}</Badge>
              {/if}
              <div class="flex flex-col min-w-0">
                <span class="text-sm truncate max-w-[150px]">{card.name}</span>
                <span class="text-xs text-muted-foreground">{card.sizeLabel}</span>
              </div>
              <Button
                variant="ghost"
                size="icon"
                class="h-6 w-6"
                onclick={() => removeAttachment(card.att)}
                aria-label={$t('ui.late2.compose.removeAttachment', { name: card.name })}
              >
                <X class="h-3 w-3" />
              </Button>
            </div>
          {/each}
        </div>
      {/if}

      {#if sizeAdvice}
        <div class="px-4 py-2 shrink-0" data-testid="attachment-size-advice">
          <Alert.Root variant={sizeAdvice.level === 'over' ? 'destructive' : 'default'}>
            <AlertTriangle class="h-4 w-4" />
            <Alert.Description>{sizeAdvice.message}</Alert.Description>
          </Alert.Root>
        </div>
      {/if}

      {#if attachmentError || error}
        <div class="px-4 py-2 shrink-0">
          <Alert.Root variant="destructive">
            <AlertTriangle class="h-4 w-4" />
            <Alert.Description>{attachmentError || error}</Alert.Description>
          </Alert.Root>
        </div>
      {/if}

      <footer
        class="border-t border-border bg-muted/30 p-3"
        style="padding-bottom: max(0.75rem, env(safe-area-inset-bottom, 0px))"
      >
        {#if !isPlainText}
          <div
            class="fe-format-bar hidden md:flex flex-wrap items-center gap-1 mb-3 p-2 bg-background border border-border shadow-md"
            bind:this={formatMenuRef}
          >
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  class={isFormatActive('bold') ? 'bg-accent' : ''}
                  onclick={() => editorView?.chain().focus().toggleBold().run()}
                  aria-label={$t('compose.bold')}
                >
                  <Bold class="h-4 w-4" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content>
                <p>{$withFixedShortcut($t('compose.bold'), 'ctrl+b')}</p>
              </Tooltip.Content>
            </Tooltip.Root>
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  class={isFormatActive('italic') ? 'bg-accent' : ''}
                  onclick={() => editorView?.chain().focus().toggleItalic().run()}
                  aria-label={$t('compose.italic')}
                >
                  <Italic class="h-4 w-4" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content>
                <p>{$withFixedShortcut($t('compose.italic'), 'ctrl+i')}</p>
              </Tooltip.Content>
            </Tooltip.Root>
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  class={isFormatActive('underline') ? 'bg-accent' : ''}
                  onclick={() => editorView?.chain().focus().toggleUnderline().run()}
                  aria-label={$t('compose.underline')}
                >
                  <UnderlineIcon class="h-4 w-4" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content>
                <p>{$withFixedShortcut($t('compose.underline'), 'ctrl+u')}</p>
              </Tooltip.Content>
            </Tooltip.Root>
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  onclick={() => editorView?.chain().focus().unsetAllMarks().clearNodes().run()}
                  aria-label={$t('compose.clearFormatting')}
                >
                  <RemoveFormatting class="h-4 w-4" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content><p>{$t('compose.clearFormatting')}</p></Tooltip.Content>
            </Tooltip.Root>

            <Separator orientation="vertical" class="h-6 mx-1" />

            <Select.Root
              type="single"
              bind:value={fontFamily}
              onValueChange={(v) => setFontFamily(v)}
            >
              <Select.Trigger size="sm" class="h-8 px-2 text-xs">
                {FONT_FAMILIES.find((f) => f.value === fontFamily)?.label || fontFamily}
              </Select.Trigger>
              <Select.Content>
                {#each FONT_FAMILIES as font}
                  <Select.Item value={font.value}>{font.label}</Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
            <Select.Root type="single" bind:value={fontSize} onValueChange={(v) => setFontSize(v)}>
              <Select.Trigger size="sm" class="h-8 px-2 text-xs">
                {fontSize}px
              </Select.Trigger>
              <Select.Content>
                {#each FONT_SIZES as size}
                  <Select.Item value={size}>{size}px</Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>

            <Separator orientation="vertical" class="h-6 mx-1" />

            <Tooltip.Root>
              <Tooltip.Trigger>
                <label class="relative cursor-pointer h-6 w-6 overflow-hidden">
                  <span class="block h-6 w-6 border border-input" style="background: {textColor}"
                  ></span>
                  <input
                    type="color"
                    class="absolute inset-0 opacity-0 cursor-pointer w-full h-full"
                    style="min-width: 0; min-height: 0;"
                    bind:value={textColor}
                    oninput={(e) => setTextColor((e.target as HTMLInputElement).value)}
                  />
                </label>
              </Tooltip.Trigger>
              <Tooltip.Content><p>{$t('compose.textColor')}</p></Tooltip.Content>
            </Tooltip.Root>
            <Tooltip.Root>
              <Tooltip.Trigger>
                <label class="relative cursor-pointer h-6 w-6 overflow-hidden">
                  <span
                    class="block h-6 w-6 border border-input"
                    style="background: {highlightColor}"
                  ></span>
                  <input
                    type="color"
                    class="absolute inset-0 opacity-0 cursor-pointer w-full h-full"
                    style="min-width: 0; min-height: 0;"
                    bind:value={highlightColor}
                    oninput={(e) => setHighlightColor((e.target as HTMLInputElement).value)}
                  />
                </label>
              </Tooltip.Trigger>
              <Tooltip.Content><p>{$t('compose.highlightColor')}</p></Tooltip.Content>
            </Tooltip.Root>

            <Separator orientation="vertical" class="h-6 mx-1" />
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  onclick={openLinkModal}
                  aria-label={$t('compose.insertLink')}
                >
                  <Link2 class="h-4 w-4" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content><p>{$t('compose.insertLink')}</p></Tooltip.Content>
            </Tooltip.Root>

            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  onclick={() => (showFormatAdvanced = !showFormatAdvanced)}
                  aria-label={$t('compose.moreFormatting')}
                >
                  <MoreVertical class="h-4 w-4" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content><p>{$t('compose.moreFormatting')}</p></Tooltip.Content>
            </Tooltip.Root>

            {#if showFormatAdvanced}
              <div class="flex items-center gap-1 ml-2">
                <Tooltip.Root>
                  <Tooltip.Trigger>
                    <Button
                      variant="ghost"
                      size="icon"
                      class={alignment === 'left' ? 'bg-accent' : ''}
                      onclick={() => setAlignment('left')}
                      aria-label={$t('compose.alignLeft')}
                    >
                      <AlignLeft class="h-4 w-4" />
                    </Button>
                  </Tooltip.Trigger>
                  <Tooltip.Content>
                    <p>{$withFixedShortcut($t('compose.alignLeft'), 'ctrl+shift+l')}</p>
                  </Tooltip.Content>
                </Tooltip.Root>
                <Tooltip.Root>
                  <Tooltip.Trigger>
                    <Button
                      variant="ghost"
                      size="icon"
                      class={alignment === 'center' ? 'bg-accent' : ''}
                      onclick={() => setAlignment('center')}
                      aria-label={$t('compose.alignCenter')}
                    >
                      <AlignCenter class="h-4 w-4" />
                    </Button>
                  </Tooltip.Trigger>
                  <Tooltip.Content>
                    <p>{$withFixedShortcut($t('compose.alignCenter'), 'ctrl+shift+e')}</p>
                  </Tooltip.Content>
                </Tooltip.Root>
                <Tooltip.Root>
                  <Tooltip.Trigger>
                    <Button
                      variant="ghost"
                      size="icon"
                      class={alignment === 'right' ? 'bg-accent' : ''}
                      onclick={() => setAlignment('right')}
                      aria-label={$t('compose.alignRight')}
                    >
                      <AlignRight class="h-4 w-4" />
                    </Button>
                  </Tooltip.Trigger>
                  <Tooltip.Content>
                    <p>{$withFixedShortcut($t('compose.alignRight'), 'ctrl+shift+r')}</p>
                  </Tooltip.Content>
                </Tooltip.Root>
                <Separator orientation="vertical" class="h-6 mx-1" />
                <Tooltip.Root>
                  <Tooltip.Trigger>
                    <Button
                      variant="ghost"
                      size="icon"
                      class={isFormatActive('bulletList') ? 'bg-accent' : ''}
                      onclick={() => editorView?.chain().focus().toggleBulletList().run()}
                      aria-label={$t('compose.bulletList')}
                    >
                      <List class="h-4 w-4" />
                    </Button>
                  </Tooltip.Trigger>
                  <Tooltip.Content>
                    <p>{$withFixedShortcut($t('compose.bulletList'), 'ctrl+shift+8')}</p>
                  </Tooltip.Content>
                </Tooltip.Root>
                <Tooltip.Root>
                  <Tooltip.Trigger>
                    <Button
                      variant="ghost"
                      size="icon"
                      class={isFormatActive('orderedList') ? 'bg-accent' : ''}
                      onclick={() => editorView?.chain().focus().toggleOrderedList().run()}
                      aria-label={$t('compose.numberedList')}
                    >
                      <ListOrdered class="h-4 w-4" />
                    </Button>
                  </Tooltip.Trigger>
                  <Tooltip.Content>
                    <p>{$withFixedShortcut($t('compose.numberedList'), 'ctrl+shift+7')}</p>
                  </Tooltip.Content>
                </Tooltip.Root>
                <Tooltip.Root>
                  <Tooltip.Trigger>
                    <Button
                      variant="ghost"
                      size="icon"
                      class={isFormatActive('blockquote') ? 'bg-accent' : ''}
                      onclick={() => editorView?.chain().focus().toggleBlockquote().run()}
                      aria-label={$t('compose.quote')}
                    >
                      <Quote class="h-4 w-4" />
                    </Button>
                  </Tooltip.Trigger>
                  <Tooltip.Content><p>{$t('compose.quote')}</p></Tooltip.Content>
                </Tooltip.Root>
                <Tooltip.Root>
                  <Tooltip.Trigger>
                    <Button
                      variant="ghost"
                      size="icon"
                      class={isFormatActive('code') ? 'bg-accent' : ''}
                      onclick={() => editorView?.chain().focus().toggleCode().run()}
                      aria-label={$t('compose.code')}
                    >
                      <Code class="h-4 w-4" />
                    </Button>
                  </Tooltip.Trigger>
                  <Tooltip.Content>
                    <p>{$withFixedShortcut($t('compose.code'), 'ctrl+e')}</p>
                  </Tooltip.Content>
                </Tooltip.Root>
              </div>
            {/if}
          </div>
        {/if}

        <div class="hidden md:flex items-center justify-between gap-2">
          <div class="flex items-center gap-1">
            <div class="fe-send-split flex shrink-0">
              <Button onclick={send} disabled={sending} class="rounded-none min-w-[100px]">
                {sending
                  ? $t('compose.sendingNow')
                  : archiveAfterSend && inReplyTo
                    ? $t('compose.sendArchive')
                    : $t('compose.send')}
              </Button>
              <div class="relative">
                <button
                  type="button"
                  disabled={sending}
                  class="fe-send-options inline-flex items-center justify-center h-9 px-2 rounded-none border-l border-primary-foreground/20 bg-primary text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
                  onclick={() => (showSendDropdown = !showSendDropdown)}
                  aria-label={$t('compose.sendOptions')}
                >
                  <ChevronDown class="h-4 w-4" />
                </button>
                {#if showSendDropdown}
                  <div
                    class="fe-send-menu absolute bottom-full left-0 mb-1 min-w-[160px] border border-border bg-popover p-1 shadow-lg z-[100]"
                  >
                    {#if inReplyTo && !archiveAfterSend}
                      <button
                        type="button"
                        class="w-full flex items-center gap-2 px-2 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground disabled:opacity-50 disabled:pointer-events-none"
                        disabled={sending}
                        onclick={() => {
                          showSendDropdown = false;
                          archiveAfterSend = true;
                          send();
                        }}
                      >
                        <Archive class="h-4 w-4" />
                        {$t('compose.sendArchive')}
                      </button>
                    {/if}
                    {#if inReplyTo && archiveAfterSend}
                      <button
                        type="button"
                        class="w-full flex items-center gap-2 px-2 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground disabled:opacity-50 disabled:pointer-events-none"
                        disabled={sending}
                        onclick={() => {
                          showSendDropdown = false;
                          archiveAfterSend = false;
                          send();
                        }}
                      >
                        <Send class="h-4 w-4" />
                        {$t('compose.sendWithoutArchiving')}
                      </button>
                    {/if}
                    <button
                      type="button"
                      class="w-full flex items-center gap-2 px-2 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground disabled:opacity-50 disabled:pointer-events-none"
                      disabled={sending}
                      onclick={() => {
                        showSendDropdown = false;
                        openScheduleModal();
                      }}
                    >
                      <Clock class="h-4 w-4" />
                      {$t('compose.scheduleSend')}
                    </button>
                  </div>
                {/if}
              </div>
            </div>
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  onclick={triggerFilePicker}
                  data-testid="compose-add-attachment"
                  aria-label={$t('compose.attachFile')}
                >
                  <Paperclip class="h-4 w-4" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content><p>{$t('compose.attachFile')}</p></Tooltip.Content>
            </Tooltip.Root>
            <div class="relative" bind:this={emojiButtonRef}>
              <Tooltip.Root>
                <Tooltip.Trigger>
                  <Button
                    variant="ghost"
                    size="icon"
                    onclick={toggleEmoji}
                    aria-label={$t('compose.insertEmoji')}
                  >
                    <Smile class="h-4 w-4" />
                  </Button>
                </Tooltip.Trigger>
                <Tooltip.Content><p>{$t('compose.insertEmoji')}</p></Tooltip.Content>
              </Tooltip.Root>
              {#if showEmoji}
                <div
                  class="fixed z-[100] shadow-lg overflow-hidden border border-border"
                  bind:this={emojiPickerRef}
                >
                  <emoji-picker data-source="/emoji-data.json" use:bindEmojiPicker></emoji-picker>
                </div>
              {/if}
            </div>
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  onclick={triggerImagePicker}
                  aria-label={$t('compose.insertImage')}
                >
                  <ImageIcon class="h-4 w-4" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content><p>{$t('compose.insertImage')}</p></Tooltip.Content>
            </Tooltip.Root>
            <div bind:this={templateButton}>
              <Tooltip.Root>
                <Tooltip.Trigger>
                  <Button
                    variant="ghost"
                    size="icon"
                    class={templatesOpen ? 'bg-accent' : ''}
                    aria-label={$t('templates.title')}
                    aria-haspopup="dialog"
                    aria-expanded={templatesOpen}
                    onclick={() => (templatesOpen = !templatesOpen)}
                    data-testid="compose-templates"
                  >
                    <LayoutTemplate class="h-4 w-4" />
                  </Button>
                </Tooltip.Trigger>
                <Tooltip.Content><p>{$t('templates.title')}</p></Tooltip.Content>
              </Tooltip.Root>
            </div>
            <AiComposeMenu account={aiAccount} session={aiSession} read={aiRead} />
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  class={encryptEnabled
                    ? encryptReady
                      ? 'bg-accent text-fg-link'
                      : 'bg-accent text-destructive'
                    : ''}
                  aria-pressed={encryptEnabled}
                  onclick={toggleEncrypt}
                  data-testid="compose-toggle-encrypt"
                  aria-label={$t('compose.encrypt')}
                >
                  {#if encryptEnabled}
                    <Lock class="h-4 w-4" />
                  {:else}
                    <LockOpen class="h-4 w-4" />
                  {/if}
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content>
                <p>
                  {#if !encryptEnabled}
                    {$t('compose.encryptHint')}
                  {:else if encryptHasBcc}
                    {$t('compose.bccEncrypted')}
                  {:else if encryptCoverage.allCovered}
                    {encryptCoverage.statuses.length === 1
                      ? $t('ui.mail.compose.encryptedToOne')
                      : $t('ui.mail.compose.encryptedToMany', {
                          count: encryptCoverage.statuses.length,
                        })}
                  {:else}
                    {$t('ui.mail.compose.missingKeyFor', {
                      addresses: encryptCoverage.missing.join(', '),
                    })}
                  {/if}
                </p>
              </Tooltip.Content>
            </Tooltip.Root>
            {#if hasSigningKey}
              <Tooltip.Root>
                <Tooltip.Trigger>
                  <Button
                    variant="ghost"
                    size="icon"
                    class={signEnabled || encryptEnabled ? 'bg-accent text-fg-link' : ''}
                    aria-pressed={signEnabled || encryptEnabled}
                    disabled={encryptEnabled}
                    onclick={toggleSign}
                    data-testid="compose-toggle-sign"
                    aria-label={$t('compose.sign')}
                  >
                    <Signature class="h-4 w-4" />
                  </Button>
                </Tooltip.Trigger>
                <Tooltip.Content>
                  <p>
                    {#if encryptEnabled}
                      {$t('compose.signedToo')}
                    {:else if signEnabled}
                      {$t('compose.signOn')}
                    {:else}
                      {$t('compose.signOff')}
                    {/if}
                  </p>
                </Tooltip.Content>
              </Tooltip.Root>
            {/if}
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  class={isPlainText ? 'bg-accent' : ''}
                  aria-pressed={isPlainText}
                  onclick={togglePlainText}
                  data-testid="compose-toggle-plain-text"
                  aria-label={$t('compose.plainText')}
                >
                  {#if isPlainText}
                    <Type class="h-4 w-4" />
                  {:else}
                    <FileText class="h-4 w-4" />
                  {/if}
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content>
                <p>{isPlainText ? $t('compose.richText') : $t('compose.plainTextSwitch')}</p>
              </Tooltip.Content>
            </Tooltip.Root>
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="ghost"
                  size="icon"
                  onclick={saveCurrentDraft}
                  aria-label={$t('compose.saveDraftAction')}
                >
                  <Save class="h-4 w-4" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content>
                <p>{$withShortcut($t('compose.saveDraftAction'), 'save-draft')}</p>
              </Tooltip.Content>
            </Tooltip.Root>
          </div>

          <Tooltip.Root>
            <Tooltip.Trigger>
              <Button
                variant="ghost"
                size="icon"
                onclick={promptDiscardDraft}
                aria-label={$t('compose.discardDraft')}
              >
                <Trash2 class="h-4 w-4" />
              </Button>
            </Tooltip.Trigger>
            <Tooltip.Content><p>{$t('compose.discardDraft')}</p></Tooltip.Content>
          </Tooltip.Root>
        </div>
      </footer>
    </div>

    <Dialog.Root bind:open={showLinkModal}>
      <Dialog.Content class="sm:max-w-[400px]">
        <Dialog.Header>
          <Dialog.Title>{$t('compose.insertLinkTitle')}</Dialog.Title>
        </Dialog.Header>
        <div class="py-4 space-y-4">
          <div class="space-y-2">
            <Label for="link-url">URL</Label>
            <Input
              id="link-url"
              type="url"
              placeholder="https://example.com"
              bind:value={linkUrl}
              onkeydown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  insertLink();
                }
              }}
              bind:this={linkInputEl}
            />
            <p class="text-xs text-muted-foreground">{$t('compose.removeLinkHint')}</p>
          </div>
        </div>
        <Dialog.Footer>
          <Button variant="ghost" onclick={closeLinkModal}>{$t('common.cancel')}</Button>
          <Button onclick={insertLink}>
            {linkUrl.trim() ? $t('compose.insertLinkTitle') : $t('compose.removeLink')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>

    <TemplateMenu
      bind:this={templateMenu}
      account={aiAccount}
      open={templatesOpen || templateSlash !== null}
      anchor={templateSlash ? slashAnchor : templateButton}
      slash={templateSlash?.query ?? null}
      phone={templatesPhone}
      canSave={!aiOwnEmpty}
      onPick={useTemplate}
      onSave={saveAsTemplate}
      onManage={onManageTemplates && manageTemplates}
      onClose={closeTemplates}
    />

    <Dialog.Root
      open={templateDraft !== null}
      onOpenChange={(open) => !open && (templateDraft = null)}
    >
      <Dialog.Content class="sm:max-w-[640px]">
        <Dialog.Header>
          <Dialog.Title>{$t('templates.saveTitle')}</Dialog.Title>
          <Dialog.Description>{$t('templates.saveDescription')}</Dialog.Description>
        </Dialog.Header>
        {#if templateDraft}
          {#key templateDraft.id}
            <TemplateEditor
              template={templateDraft}
              accounts={(Accounts.getAll() as { email: string }[]).map((item) =>
                item.email.toLowerCase(),
              )}
              {aiAccount}
              onCancel={() => (templateDraft = null)}
              onSaved={() => {
                templateDraft = null;
                toasts?.show?.(i18n.t('templates.saved'), 'success');
              }}
            />
          {/key}
        {/if}
      </Dialog.Content>
    </Dialog.Root>

    <Dialog.Root
      open={blanksWarning !== null}
      onOpenChange={(open) => !open && (blanksWarning = null)}
    >
      <Dialog.Content
        class="sm:max-w-[420px]"
        onCloseAutoFocus={(event) => event.preventDefault()}
        data-testid="template-blanks-warning"
      >
        <Dialog.Header>
          <Dialog.Title>
            {$t('templates.blanksLeft', { names: warnedAbout.map(blankLabel).join(', ') })}
          </Dialog.Title>
        </Dialog.Header>
        <Dialog.Footer>
          <Button variant="ghost" onclick={continueWithBlanks} data-testid="template-send-anyway">
            {$t('compose.attachmentReminder.sendAnyway')}
          </Button>
          <Button
            onclick={() => {
              blanksWarning = null;
              // (after the dialog has given the focus back)
              setTimeout(goToFirstBlank, 50);
            }}
            data-testid="template-fill-in"
          >
            {$t('templates.fillIn')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>

    <Dialog.Root bind:open={showAttachmentReminderModal}>
      <Dialog.Content class="sm:max-w-[400px]">
        <Dialog.Header>
          <Dialog.Title>{$t('compose.attachmentReminder.title')}</Dialog.Title>
        </Dialog.Header>
        <div class="py-4">
          <p class="mb-2">
            {$t('ui.mail.compose.reminderBefore')}<strong>{attachmentReminderKeyword}</strong>{$t(
              'ui.mail.compose.reminderAfter',
            )}
          </p>
          <p class="text-muted-foreground text-sm">
            {$t('compose.attachmentReminder.prompt')}
          </p>
        </div>
        <Dialog.Footer>
          <Button variant="ghost" onclick={() => dismissAttachmentReminder(true)}>
            {$t('compose.attachmentReminder.sendAnyway')}
          </Button>
          <Button onclick={() => dismissAttachmentReminder(false)}>
            {$t('compose.attachmentReminder.addAttachment')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>

    <Dialog.Root bind:open={showPlainTextConfirm}>
      <Dialog.Content class="sm:max-w-[400px]">
        <Dialog.Header>
          <Dialog.Title>{$t('compose.plainTextConfirm')}</Dialog.Title>
        </Dialog.Header>
        <div class="py-4">
          <p class="text-muted-foreground">
            {$t('ui.mail.compose.plainTextWarning')}
          </p>
        </div>
        <Dialog.Footer>
          <Button variant="ghost" onclick={() => (showPlainTextConfirm = false)}>
            {$t('common.cancel')}
          </Button>
          <Button onclick={confirmPlainText}>{$t('compose.plainTextSwitch')}</Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>

    <Dialog.Root bind:open={showScheduleModal}>
      <Dialog.Content class="sm:max-w-[400px]">
        <Dialog.Header>
          <Dialog.Title>{$t('compose.scheduleSend')}</Dialog.Title>
        </Dialog.Header>
        <div class="py-4 space-y-4">
          <div class="space-y-2">
            <Label for="schedule-date">{$t('common.date')}</Label>
            <Input
              id="schedule-date"
              type="date"
              bind:value={scheduleDate}
              min={getTodayDateString()}
              max={getMaxScheduleDateString()}
            />
          </div>
          <div class="space-y-2">
            <Label for="schedule-time">{$t('common.time')}</Label>
            <div class="flex gap-2">
              <div class="relative flex-1">
                <Input
                  id="schedule-time"
                  type="text"
                  placeholder="9:00"
                  bind:value={scheduleTime}
                  onclick={() => (showScheduleTimePicker = true)}
                  onblur={handleTimeInputBlur}
                />
                {#if showScheduleTimePicker}
                  <div
                    class="absolute top-full left-0 right-0 mt-1 max-h-[200px] overflow-y-auto border border-border bg-popover shadow-lg z-10"
                  >
                    {#each scheduleTimeOptions as opt}
                      <button
                        type="button"
                        class="w-full px-3 py-2 text-left text-sm hover:bg-accent"
                        onmousedown={(e) => {
                          e.preventDefault();
                          scheduleTime = opt.value;
                          showScheduleTimePicker = false;
                        }}
                      >
                        {opt.display}
                      </button>
                    {/each}
                  </div>
                {/if}
              </div>
              <Select.Root type="single" bind:value={scheduleMeridiem}>
                <Select.Trigger size="default" class="h-9 w-[70px]">
                  {scheduleMeridiem || 'AM'}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="AM">AM</Select.Item>
                  <Select.Item value="PM">PM</Select.Item>
                </Select.Content>
              </Select.Root>
            </div>
          </div>
          {#if error}
            <Alert.Root variant="destructive">
              <AlertTriangle class="h-4 w-4" />
              <Alert.Description>{error}</Alert.Description>
            </Alert.Root>
          {/if}
        </div>
        <Dialog.Footer>
          <Button variant="ghost" onclick={closeScheduleModal}>{$t('common.cancel')}</Button>
          <Button onclick={proceedToScheduleConfirm} disabled={!scheduleDate || !scheduleTime}>
            {$t('common.continue')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>

    <Dialog.Root bind:open={showScheduleConfirm}>
      {@const scheduleInfo = getScheduleDisplayInfo()}
      <Dialog.Content class="sm:max-w-[400px]">
        <Dialog.Header>
          <Dialog.Title>{$t('compose.confirmSchedule')}</Dialog.Title>
        </Dialog.Header>
        <div class="py-4 space-y-3">
          <div class="flex justify-between text-sm">
            <span class="text-muted-foreground">{$t('compose.toLabel')}</span>
            <span class="text-right">{scheduleInfo?.recipients || ''}</span>
          </div>
          <div class="flex justify-between text-sm">
            <span class="text-muted-foreground">{$t('compose.subjectLabel')}</span>
            <span class="text-right">{scheduleInfo?.subject || ''}</span>
          </div>
          <Separator />
          <div class="flex justify-between text-sm font-medium">
            <span>{$t('compose.sendOn')}</span>
            <span class="text-fg-link">
              {$t('ui.mail.compose.dateAtTime', {
                date: scheduleInfo?.date || '',
                time: scheduleInfo?.time || '',
              })}
            </span>
          </div>
          {#if sendsThroughOutbox(sendAsAccount || activeAccount())}
            <!-- Only Forward Email holds a message until its send time. -->
            <p class="text-xs text-muted-foreground" data-testid="schedule-local-note">
              {$t('ui.mail.compose.scheduleLocalNote')}
            </p>
          {/if}
          {#if error}
            <Alert.Root variant="destructive">
              <AlertTriangle class="h-4 w-4" />
              <Alert.Description>{error}</Alert.Description>
            </Alert.Root>
          {/if}
        </div>
        <Dialog.Footer>
          <Button variant="ghost" onclick={backToSchedulePicker}>{$t('common.back')}</Button>
          <Button onclick={sendLater} disabled={sending}>
            {sending ? $t('compose.scheduling') : $t('compose.scheduleSendTitle')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  {/if}

  <Dialog.Root bind:open={showDiscardModal}>
    <Dialog.Content class="sm:max-w-[400px]">
      <Dialog.Header>
        <Dialog.Title>{$t('compose.discardConfirm')}</Dialog.Title>
      </Dialog.Header>
      <div class="py-4">
        <p class="text-muted-foreground">
          {$t('compose.discardWarning')}
        </p>
      </div>
      <Dialog.Footer>
        <Button variant="ghost" onclick={() => (showDiscardModal = false)}>
          {$t('common.cancel')}
        </Button>
        <Button variant="destructive" onclick={confirmDiscardDraft}>
          {$t('compose.discard')}
        </Button>
      </Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>

  {#if minimizedDrafts.length}
    <!-- Beside an open message window, not under it: the docked drafts were
         hidden behind the second message being written. The window stands
         beside the app rail and a docked assistant, so the drafts do too. -->
    <div
      class="fe-minimized-drafts fixed bottom-4 right-4 z-40 flex flex-col gap-2"
      style={visible && !minimized && floating && isDesktopViewport()
        ? `right: calc(${(compact ? 650 : 560) + 32}px + var(--fe-ai-corner, 0px) + var(--fe-ai-dock-width, 0px))`
        : undefined}
      data-testid="minimized-drafts"
    >
      {#each minimizedDrafts as draft ((draft as { key: string }).key)}
        <button
          type="button"
          class="flex items-center gap-2 px-3 py-2 bg-background border border-border shadow-md hover:bg-accent transition-colors cursor-pointer"
          onclick={() => restoreMinimizedDraft(draft)}
          onkeydown={(e) => handleMinimizedKeydown(e, draft)}
        >
          <div class="flex flex-col items-start min-w-0 flex-1">
            <span class="text-sm font-medium truncate max-w-[180px]">
              {getMinimizedTitle(draft)}
            </span>
            <div class="flex items-center gap-2 text-xs text-muted-foreground">
              {#if getMinimizedStatusLabel(draft)}
                <span>{getMinimizedStatusLabel(draft)}</span>
              {/if}
              {#if getMinimizedMeta(draft)}
                <span>{getMinimizedMeta(draft)}</span>
              {/if}
            </div>
          </div>
          {#if (draft as { data: { attachments?: unknown[] } })?.data?.attachments?.length}
            <Paperclip class="h-4 w-4 text-muted-foreground shrink-0" />
          {/if}
          <Button
            variant="ghost"
            size="icon"
            class="h-6 w-6 shrink-0"
            aria-label={$t('compose.discardDraft')}
            onkeydown={(e: KeyboardEvent) => e.stopPropagation()}
            onclick={(e) => {
              e.stopPropagation();
              minimizedToDiscard = draft;
              showDiscardModal = true;
            }}
          >
            <Trash2 class="h-3 w-3" />
          </Button>
        </button>
      {/each}
    </div>
  {/if}
</Tooltip.Provider>

{#if isTauriDesktop}
  <PassphraseModal registerApi={(api) => (pinDialog = api)} />
{/if}

<style>
  /* TipTap editor styles */
  :global(.rich-editor .ProseMirror) {
    outline: none;
    flex: 1;
    min-height: 200px;
    font-size: 1rem;
    line-height: 1.6;
  }

  /* Desktop viewport — use the original compact size */
  @media (min-width: 768px) {
    :global(.rich-editor .ProseMirror) {
      font-size: 0.875rem;
      line-height: 1.5;
    }
  }

  :global(.rich-editor .ProseMirror p.is-editor-empty:first-child::before) {
    content: attr(data-placeholder);
    float: left;
    color: var(--fg-muted);
    pointer-events: none;
    height: 0;
    font-weight: 400;
  }

  /* The AI Assistant's proposal (utils/ai/ai-review.ts): what it would
   * replace, struck through, and its new text beside it. */
  :global(.rich-editor .ProseMirror .fe-ai-old) {
    text-decoration: line-through;
    text-decoration-color: var(--fe-danger-deep);
    color: var(--fg-muted);
    background: color-mix(in srgb, var(--fe-danger-deep) 8%, transparent);
  }
  :global(.rich-editor .ProseMirror .fe-ai-new) {
    color: var(--fg-primary);
    background: color-mix(in srgb, var(--fe-mint-deep) 12%, transparent);
    box-shadow: inset 0 -2px 0 var(--fe-mint-deep);
  }
  :global(.rich-editor .ProseMirror div.fe-ai-new) {
    margin: 0.25rem 0;
    padding: 0.125rem 0.25rem;
  }
  :global(.rich-editor .ProseMirror .fe-ai-streaming::after) {
    content: '';
    display: inline-block;
    width: 2px;
    height: 1em;
    margin-left: 2px;
    vertical-align: -0.15em;
    background: var(--fg-link);
    animation: fe-ai-caret 1s steps(1) infinite;
  }
  @keyframes fe-ai-caret {
    50% {
      opacity: 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    :global(.rich-editor .ProseMirror .fe-ai-streaming::after) {
      animation: none;
    }
  }

  :global(.rich-editor .ProseMirror p) {
    min-height: 1.25em;
  }

  :global(.rich-editor .ProseMirror .fe-reply-attribution) {
    color: var(--muted-foreground);
    font-size: 0.85em;
    padding-top: 0.5em;
    border-top: 1px solid var(--border);
    margin-top: 0.5em;
  }

  :global(.rich-editor .ProseMirror blockquote) {
    border-left: 3px solid var(--border);
    padding-left: 1rem;
    margin-left: 0;
    color: var(--muted-foreground);
  }

  :global(.rich-editor .ProseMirror pre) {
    background: var(--muted);
    border-radius: 0.375rem;
    padding: 0.75rem 1rem;
    font-family: monospace;
  }

  :global(.rich-editor .ProseMirror code) {
    background: var(--muted);
    border-radius: 0.25rem;
    padding: 0.125rem 0.25rem;
    font-family: monospace;
    font-size: 0.875em;
  }

  :global(.rich-editor .ProseMirror img) {
    max-width: 100%;
    height: auto;
  }

  :global(.rich-editor .ProseMirror ul) {
    list-style-type: disc;
    padding-left: 1.5rem;
    margin: 0.5rem 0;
  }

  :global(.rich-editor .ProseMirror ol) {
    list-style-type: decimal;
    padding-left: 1.5rem;
    margin: 0.5rem 0;
  }

  :global(.rich-editor .ProseMirror li) {
    margin: 0.25rem 0;
  }

  :global(.rich-editor .ProseMirror li p) {
    margin: 0;
  }

  /* --primary is the button blue, too dark to read on the dark theme. */
  :global(.rich-editor .ProseMirror a) {
    color: var(--fg-link);
    text-decoration: underline;
    cursor: pointer;
  }

  :global(.rich-editor .ProseMirror a:hover) {
    text-decoration: underline;
    opacity: 0.8;
  }

  :global(.rich-editor .ProseMirror table) {
    border-collapse: collapse;
    margin: 0;
    overflow: hidden;
    table-layout: fixed;
    width: 100%;
  }

  :global(.rich-editor .ProseMirror th),
  :global(.rich-editor .ProseMirror td) {
    border: 1px solid var(--border);
    padding: 0.5rem;
    vertical-align: top;
  }

  :global(.rich-editor .ProseMirror th) {
    background: var(--muted);
    font-weight: 600;
  }

  /* Raw quote styles */
  :global(.raw-quote) {
    border-left: 3px solid var(--border);
    padding-left: 1rem;
    margin: 1rem 0;
    color: var(--muted-foreground);
  }

  /* The quote is someone else's HTML in the app's own DOM: whatever it
   * draws stays inside its box (contain: paint also clips what is fixed,
   * transformed or pulled out with negative margins), and wide content
   * scrolls instead. */
  :global(.raw-quote-inner) {
    font-size: 0.875rem;
    contain: paint;
    overflow-x: auto;
  }

  /* Emoji picker styles.
   *
   * emoji-picker-element is a web component styled through its own custom
   * properties, so it needs values handed to it by name. Pointing them at our
   * semantic tokens means one block covers both themes: the tokens already
   * flip. bindEmojiPicker still toggles the .light / .dark class, which the
   * element uses for its own internals. */
  :global(emoji-picker) {
    --border-size: 1px;
    --border-radius: 0.5rem;
    --background: var(--surface-overlay);
    --border-color: var(--border-default);
    --input-border-color: var(--border-strong);
    --input-font-color: var(--fg-primary);
    --input-placeholder-color: var(--fg-muted);
    --category-font-color: var(--fg-secondary);
    --indicator-color: var(--action-primary-bg);
    --outline-color: var(--focus-ring);
    --button-active-background: var(--surface-sunken);
    --button-hover-background: var(--surface-hover);
  }
</style>
