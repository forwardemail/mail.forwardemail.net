<script lang="ts">
  /**
   * MessageTab — Self-contained message reader for desktop tabs.
   *
   * Each instance manages its own state (no shared stores).
   * Loads message body via mailService, renders via EmailIframe.
   * Reply/Forward opens a compose window with context.
   */
  import { onMount, onDestroy } from 'svelte';
  import { get } from 'svelte/store';
  import type { Readable } from 'svelte/store';

  // UI components
  import { Button } from '$lib/components/ui/button';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import EmailIframe from './EmailIframe.svelte';
  import PgpBadges from './PgpBadges.svelte';
  import SenderWarningBanner from './SenderWarningBanner.svelte';
  import UnsubscribeButton from './UnsubscribeButton.svelte';
  import { isPgpSignedNodemailer } from '../../utils/pgp-signed-parts';

  // Icons
  import Reply from '@lucide/svelte/icons/reply';
  import ReplyAll from '@lucide/svelte/icons/reply-all';
  import Forward from '@lucide/svelte/icons/forward';
  import Archive from '@lucide/svelte/icons/archive';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import MailIcon from '@lucide/svelte/icons/mail';
  import Eye from '@lucide/svelte/icons/eye';
  import Download from '@lucide/svelte/icons/download';
  import Paperclip from '@lucide/svelte/icons/paperclip';
  import ShieldAlert from '@lucide/svelte/icons/shield-alert';
  import ImageIcon from '@lucide/svelte/icons/image';
  import Loader2 from '@lucide/svelte/icons/loader-2';

  // Services
  import { mailService } from '../../stores/mailService';
  import { isDemoBlockedError, isDemoMode } from '../../utils/demo-mode';
  import { Local } from '../../utils/storage';
  import { i18n, t } from '../../utils/i18n';
  import { processQuotedContent } from '../../utils/quote-collapse.js';
  import { restoreBlockedImages } from '../../utils/sanitize.js';
  import { trustImageSender } from '../../utils/remote-image-trust';
  import { linkToOpen } from '../../utils/tracking-params';
  import { formatFriendlyDate } from '../../utils/date';
  import { extractDisplayName } from '../../utils/address.ts';
  import { openComposeWindow } from '../../utils/compose-window';
  import { openExternalUrl } from '../../utils/external-links.js';
  import LinkConfirmDialog from './LinkConfirmDialog.svelte';
  import { parseMailto, mailtoToPrefill } from '../../utils/mailto';
  import { closeTab } from '../../stores/tabStore';
  import { normalizeEmail, extractAddressList, recipientsToList } from '../../utils/address.ts';
  import { extractRecipientsField } from '../../utils/sync-helpers';
  import {
    getEffectiveSettingValue,
    getMessageFormat,
    localSettingsVersion,
    messageViewFor,
  } from '../../stores/settingsStore';
  import {
    buildReplyQuotedBody,
    buildForwardQuotedBody,
    buildReplyPrefill,
    pickOwnAddress,
    addReplyPrefix,
    addForwardPrefix,
    stripQuoteCollapseMarkup,
    deleteMessage,
    archiveMessage,
    toggleRead,
    getForwardAttachments,
    verifySignedMessage,
  } from '../../stores/mailboxActions';
  import type { Message, Attachment, PgpSignatureCheck } from '../../types';

  // ─── Props ──────────────────────────────────────────────────────────

  interface Props {
    tabId: string;
    messageId: string;
    accountEmail: string;
    folder: string;
    initialMessage?: Message | null;
    mailboxView?: unknown;
  }

  let {
    tabId,
    messageId,
    accountEmail,
    folder,
    initialMessage = null,
    mailboxView,
  }: Props = $props();

  // ─── Local State (NOT shared stores) ────────────────────────────────

  let message = $state<
    (Message & { nodemailer?: unknown; envelope_to?: unknown; created_at?: string | number }) | null
  >(initialMessage || null);
  let body = $state('');
  let attachmentList = $state<Attachment[]>([]);
  let loading = $state(true);
  let pgpLocked = $state(false);
  let hasBlockedImages = $state(false);
  let blockedImageCount = $state(0);
  let trackingPixelCount = $state(0);
  let showAllImages = $state(false);
  let showEmailDetails = $state(false);
  let showAllRecipients = $state(false);
  let showAllCc = $state(false);
  let error = $state('');
  let linkConfirm: { ask: (url: string, text?: string) => boolean } | undefined = $state();

  // The parsed message the API returned, once onMeta has added it
  const messageNodemailer = $derived(
    (message as (Message & { nodemailer?: unknown }) | null)?.nodemailer ?? null,
  );

  // The user's own mail (Sent, Drafts) gets no sender warning or unsubscribe
  const fromSelf = $derived(
    Boolean(message?.from) &&
      normalizeEmail(message?.from || '') === normalizeEmail(accountEmail || ''),
  );

  // Puts back the images the sanitizer held back, tracking pixels excepted.
  // Hiding the banner alone left them blocked.
  const loadImages = () => {
    body = restoreBlockedImages(body);
    showAllImages = true;
  };

  const alwaysLoadImages = () => {
    if (message?.from) trustImageSender(message.from, accountEmail);
    loadImages();
  };

  // Settings > Appearance > Message format, reactive to localSettingsVersion
  // so a change shows without re-opening the message.
  let textPart = $state('');
  const view = $derived.by(() => {
    void $localSettingsVersion;
    return messageViewFor(getMessageFormat(), body ? textPart : '');
  });

  // Metadata from body load
  let messageMeta = $state<Record<string, unknown> | null>(null);

  // ─── Derived ────────────────────────────────────────────────────────

  const fromDisplay = $derived(message?.from ? extractDisplayName(message.from) : '');
  // Recipient lines resolve in three steps, because a list record is not
  // guaranteed to carry recipients at all:
  //   1. the normalized cache string, which is already display-ready
  //   2. the message itself, via the same recipient formatter the cache
  //      normalizer uses. This covers records still in a raw API shape (opened
  //      from a search result) and records enriched by onMeta with the parsed
  //      `nodemailer` object once the body loads.
  //   3. the detail metadata, as a last resort.
  //
  // Step 2 is the one that matters. A message-list response can omit `to`/`cc`
  // entirely, and the old code only called extractRecipientsField when `to` was
  // already truthy, so an absent `to` skipped straight past the parsed headers
  // it needed and rendered "To:" with nothing after it, even after the full
  // message had loaded.
  const resolveRecipients = (field: 'to' | 'cc'): string => {
    const direct = message?.[field];
    if (typeof direct === 'string' && direct.trim()) return direct;
    const fromMessage = message ? extractRecipientsField(message as never, field) : '';
    if (fromMessage) return fromMessage;
    return messageMeta ? extractRecipientsField(messageMeta as never, field) : '';
  };
  const toDisplay = $derived(() => {
    const resolved = resolveRecipients('to');
    if (resolved) return resolved;
    const env = message?.envelope_to;
    return typeof env === 'string' ? env : '';
  });
  const ccDisplay = $derived(() => resolveRecipients('cc'));
  const dateDisplay = $derived(
    message?.date || message?.created_at
      ? formatFriendlyDate(message?.date || message?.created_at)
      : '',
  );
  const hasAttachments = $derived(attachmentList.length > 0 || message?.has_attachment);

  // ─── Message Loading ────────────────────────────────────────────────

  let abortController: AbortController | null = null;

  async function loadMessageBody() {
    if (!message) return;
    loading = true;
    error = '';
    abortController = new AbortController();

    try {
      await mailService.loadMessageDetail(message, {
        onLoading: (val: boolean) => {
          loading = val;
          if (val) {
            body = '';
            attachmentList = [];
          }
        },
        onBody: (html: string, extras?: { textPart?: string }) => {
          textPart = extras?.textPart || '';
          body = processQuotedContent(html, { collapseByDefault: true });
          loading = false;
        },
        onTextPart:
          getMessageFormat() === 'html'
            ? undefined
            : (found: string) => {
                textPart = found;
              },
        onAttachments: (atts: Attachment[]) => {
          attachmentList = atts || [];
        },
        onImageStatus: (status: {
          hasBlockedImages?: boolean;
          trackingPixelCount?: number;
          blockedRemoteImageCount?: number;
        }) => {
          hasBlockedImages = status.hasBlockedImages || false;
          trackingPixelCount = status.trackingPixelCount || 0;
          blockedImageCount = status.blockedRemoteImageCount || 0;
        },
        onPgpStatus: (status: {
          locked?: boolean;
          encrypted?: boolean;
          signed?: boolean;
          signature?: PgpSignatureCheck | null;
          subject?: string;
        }) => {
          pgpLocked = status.locked || false;
          if (status.encrypted && message) {
            // Reflect the decrypt result immediately: badge flags, and the
            // protected-headers subject when the sender encrypted it (the
            // outer subject is a placeholder like "...").
            message = {
              ...message,
              pgpEncrypted: true,
              ...(status.signed !== undefined ? { pgpSigned: status.signed } : {}),
              ...(status.signature !== undefined ? { pgpSignature: status.signature } : {}),
              ...(status.subject && status.subject.trim() ? { subject: status.subject } : {}),
            };
          }
        },
        onMeta: (meta: any) => {
          messageMeta = meta;
          // Enrich message with parsed metadata
          if (meta?.nodemailer) {
            message = { ...message!, nodemailer: meta.nodemailer };
            // A signed-only PGP message: check its signature
            const checked = message;
            if (checked && !checked.pgpEncrypted && isPgpSignedNodemailer(meta.nodemailer)) {
              void verifySignedMessage(checked).then((signature) => {
                if (signature !== undefined && message?.id === checked.id) {
                  message = { ...message, pgpSignature: signature };
                }
              });
            }
          }
        },
        onError: (err: unknown) => {
          error = (err as Error)?.message || i18n.t('ui.mail.messageTab.loadFailed');
          loading = false;
        },
        signal: abortController.signal,
      });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        error = (err as Error)?.message || i18n.t('ui.mail.messageTab.loadFailed');
        loading = false;
      }
    }
  }

  // Mark as read on open. This has to go through the shared toggleRead action
  // rather than a direct PUT: the action also flips the row in the messages
  // store and in the IndexedDB cache and recounts the folder badges. A direct
  // PUT left the cached row unread, so the sidebar count never dropped when a
  // message was read in a tab, and a later delete carried the stale unread
  // flag into Trash.
  function markAsRead() {
    if (!message?.is_unread) return;
    const target = { ...message, folder: message.folder || folder };
    message = { ...message, is_unread: false };
    toggleRead(target).catch((err) => {
      console.warn('Failed to mark message read from tab', err);
    });
  }

  // The "Mark as read" setting: at once (0), once the tab has been open that
  // many ms, or never (-1).
  let markReadTimer: ReturnType<typeof setTimeout> | null = null;
  function markAsReadOnOpen() {
    const delay = Number(getEffectiveSettingValue('mark_read_delay')) || 0;
    if (delay < 0) return;
    if (delay === 0) markAsRead();
    else markReadTimer = setTimeout(markAsRead, delay);
  }

  // ─── Actions ────────────────────────────────────────────────────────

  function handleReply(replyAll = false) {
    if (!message) return;
    // Strip quote-collapse viewing markup before encoding for reply
    const cleanBody = stripQuoteCollapseMarkup(body);
    const quotedBody = buildReplyQuotedBody(message, cleanBody);
    openComposeWindow({
      action: 'reply',
      // Addressed and threaded as a reply from the mailbox is.
      prefill: { ...buildReplyPrefill(message, { replyAll }), html: quotedBody },
    });
  }

  // Links inside the body: mailto opens a compose window, everything else
  // goes to the system browser through the shared helper (never navigates
  // the webview). Mirrors handleIframeLinkClick in Mailbox.svelte.
  async function handleLinkClick(url: string, isMailto: boolean, text = '') {
    if (isMailto) {
      await openComposeWindow({ action: 'open', prefill: mailtoToPrefill(parseMailto(url)) });
      return;
    }
    // With "Confirm before opening links" on, the dialog opens it instead.
    if (linkConfirm?.ask(url, text)) return;
    try {
      await openExternalUrl(linkToOpen(url), {
        log: (...args: unknown[]) => console.warn('[MessageTab]', ...args),
      });
    } catch (err) {
      console.warn('[MessageTab] Failed to open URL:', err);
    }
  }

  async function handleForward() {
    if (!message) return;
    // Strip quote-collapse viewing markup before encoding for forward
    const cleanBody = stripQuoteCollapseMarkup(body);
    const quotedBody = buildForwardQuotedBody(message, cleanBody);
    // A forward carries the original's files. The attachment list on screen is
    // metadata only — the bytes have to be fetched before the compose window
    // opens, because that window is seeded once and cannot be topped up after.
    const forwardAttachments = hasAttachments ? await getForwardAttachments(message) : [];
    openComposeWindow({
      action: 'forward',
      prefill: {
        subject: addForwardPrefix(message.subject),
        // Whichever of the user's own addresses the message came to, as a
        // forward from the mailbox picks it.
        from: pickOwnAddress(message as unknown as Record<string, unknown>),
        html: quotedBody,
        attachments: forwardAttachments,
      },
    });
  }

  function handleDelete() {
    if (!message) return;
    // Close the tab right away. deleteMessage handles the rest optimistically:
    // it removes the message from the list and cache first, then syncs to the
    // server and queues a retry if that call fails, so there is nothing left
    // to surface in this (now closed) tab.
    const target = { ...message, folder: message.folder || folder };
    closeTab(tabId);
    deleteMessage(target).catch((err) => {
      console.warn('Failed to delete message from tab', err);
    });
  }

  // Archive through the shared store action, same as delete. It resolves the
  // account's real archive folder, moves the cached row, removes it from the
  // list and recounts the folder badges. The old direct PUT did none of that,
  // which is why the sidebar counts did not change after archiving in a tab.
  async function handleArchive() {
    if (!message) return;
    const target = { ...message, folder: message.folder || folder };
    // Outside the demo, close at once as delete does. archiveMessage is
    // optimistic and queues a retry on failure, so waiting for the network
    // only kept the tab up for a round trip after the user archived it.
    if (!isDemoMode()) {
      closeTab(tabId);
      archiveMessage(target).catch((err) => {
        console.warn('Failed to archive message from tab', err);
      });
      return;
    }
    try {
      const result = await archiveMessage(target);
      if (result && result.success === false) {
        if (!result.blocked) error = i18n.t('ui.mail.messageTab.archiveFailed');
        return;
      }
      closeTab(tabId);
    } catch (err) {
      if (!isDemoBlockedError(err)) {
        error = (err as Error)?.message || i18n.t('ui.mail.messageTab.archiveFailed');
      }
    }
  }

  function handleDownloadAttachment(att: Attachment) {
    if (!message) return;
    mailService.downloadAttachment(att, message);
  }

  // ─── Lifecycle ──────────────────────────────────────────────────────

  onMount(() => {
    markAsReadOnOpen();
    loadMessageBody();
  });

  onDestroy(() => {
    if (markReadTimer) clearTimeout(markReadTimer);
    abortController?.abort();
  });
</script>

<div class="flex flex-col h-full bg-background overflow-hidden">
  <!-- Toolbar -->
  <header class="flex items-center gap-2 px-4 py-2 border-b border-border bg-muted/30 shrink-0">
    <div class="flex items-center gap-1">
      <Tooltip.Root>
        <Tooltip.Trigger>
          <Button variant="ghost" size="sm" onclick={() => handleReply(false)}>
            <Reply class="h-4 w-4 mr-1" />
            {$t('actions.reply')}
          </Button>
        </Tooltip.Trigger>
        <Tooltip.Content><p>{$t('ui.mail.messageTab.replyToSender')}</p></Tooltip.Content>
      </Tooltip.Root>

      <Tooltip.Root>
        <Tooltip.Trigger>
          <Button variant="ghost" size="sm" onclick={() => handleReply(true)}>
            <ReplyAll class="h-4 w-4 mr-1" />
            {$t('actions.replyAll')}
          </Button>
        </Tooltip.Trigger>
        <Tooltip.Content><p>{$t('ui.mail.messageTab.replyToAll')}</p></Tooltip.Content>
      </Tooltip.Root>

      <Tooltip.Root>
        <Tooltip.Trigger>
          <Button variant="ghost" size="sm" onclick={handleForward}>
            <Forward class="h-4 w-4 mr-1" />
            {$t('actions.forward')}
          </Button>
        </Tooltip.Trigger>
        <Tooltip.Content><p>{$t('ui.mail.messageTab.forwardMessage')}</p></Tooltip.Content>
      </Tooltip.Root>
    </div>

    <div class="flex-1"></div>

    <div class="flex items-center gap-1">
      <Tooltip.Root>
        <Tooltip.Trigger>
          <Button
            variant="ghost"
            size="icon"
            onclick={handleArchive}
            aria-label={$t('actions.archive')}
          >
            <Archive class="h-4 w-4" />
          </Button>
        </Tooltip.Trigger>
        <Tooltip.Content><p>{$t('actions.archive')}</p></Tooltip.Content>
      </Tooltip.Root>

      <Tooltip.Root>
        <Tooltip.Trigger>
          <Button
            variant="ghost"
            size="icon"
            class="text-destructive hover:text-destructive"
            onclick={handleDelete}
            aria-label={$t('actions.delete')}
          >
            <Trash2 class="h-4 w-4" />
          </Button>
        </Tooltip.Trigger>
        <Tooltip.Content><p>{$t('actions.delete')}</p></Tooltip.Content>
      </Tooltip.Root>
    </div>
  </header>

  <!-- Message Content -->
  <div class="flex-1 overflow-y-auto">
    <!-- The header renders from the row the tab was opened with straight
         away; only a tab with nothing to show yet gets the spinner. -->
    {#if loading && !body && !message}
      <div class="flex items-center justify-center h-32">
        <Loader2 class="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    {:else if error}
      <div class="p-6 text-center text-destructive">
        <p>{error}</p>
        <Button variant="outline" size="sm" class="mt-2" onclick={loadMessageBody}>
          {$t('common.retry')}
        </Button>
      </div>
    {:else if message}
      <div class="p-6">
        <!-- Subject -->
        <div class="mb-4 flex flex-wrap items-center gap-2">
          <h1 class="text-xl font-semibold">{message.subject || $t('messages.noSubject')}</h1>
          {#if (message.pgpEncrypted && !pgpLocked) || message.pgpSignature}
            <PgpBadges
              encrypted={Boolean(message.pgpEncrypted && !pgpLocked)}
              signed={message.pgpSigned}
              signature={message.pgpSignature}
              from={message.from}
            />
          {/if}
          {#if !fromSelf && messageNodemailer}
            <UnsubscribeButton nodemailer={messageNodemailer} account={accountEmail} />
          {/if}
        </div>

        <!-- Sender & Recipients -->
        <div class="flex items-start justify-between mb-4">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <span class="font-medium">{fromDisplay}</span>
              <span class="text-xs text-muted-foreground">{message.from || ''}</span>
            </div>
            <div class="text-sm text-muted-foreground mt-1">
              <span>{$t('reader.toLabel')} {toDisplay()}</span>
              {#if ccDisplay()}
                <span class="ml-2">{$t('reader.ccLabel')} {ccDisplay()}</span>
              {/if}
            </div>
          </div>
          <span class="text-sm text-muted-foreground shrink-0 ml-4">{dateDisplay}</span>
        </div>

        {#if !fromSelf}
          <SenderWarningBanner {message} />
        {/if}

        <!-- Blocked Images Warning -->
        {#if hasBlockedImages && blockedImageCount > 0 && !showAllImages && !view.plainText}
          <div
            class="flex items-center gap-2 p-3 mb-4 bg-state-caution/10 border border-state-caution/25 text-sm"
          >
            <ImageIcon class="h-4 w-4 text-state-caution shrink-0" />
            <span>{$t('ui.mail.messageTab.imagesBlocked', { count: blockedImageCount })}</span>
            <Button variant="outline" size="sm" onclick={loadImages}>
              {$t('reader.loadImages')}
            </Button>
            {#if message?.from}
              <Button variant="ghost" size="sm" onclick={alwaysLoadImages}>
                {$t('reader.alwaysFromSender')}
              </Button>
            {/if}
          </div>
        {/if}

        <!-- PGP Warning -->
        {#if pgpLocked}
          <div
            class="flex items-center gap-2 p-3 mb-4 bg-state-caution/10 border border-state-caution/25 text-sm"
          >
            <ShieldAlert class="h-4 w-4 text-state-caution shrink-0" />
            <span>{$t('ui.mail.messageTab.encryptedHint')}</span>
          </div>
        {/if}

        <!-- Email Body. Mounted while it loads too: EmailIframe keeps its
             frame hidden, at the height last measured for this message, until
             the body is ready. -->
        {#if body || loading}
          <div class="mb-6">
            <!-- The iframe runtime prevents default on every link and relays
                 the click here; without a handler, links in a tab were dead. -->
            <EmailIframe
              html={body}
              {messageId}
              plainText={view.plainText}
              text={view.text}
              onLinkClick={handleLinkClick}
            />
          </div>
        {/if}

        <!-- Attachments -->
        {#if attachmentList.length > 0}
          <div class="border-t border-border pt-4">
            <div class="flex items-center gap-2 mb-3 text-sm text-muted-foreground">
              <Paperclip class="h-4 w-4" />
              <span>
                {attachmentList.length === 1
                  ? $t('ui.mail.messageTab.oneAttachment')
                  : $t('ui.mail.messageTab.manyAttachments', { count: attachmentList.length })}
              </span>
            </div>
            <div class="flex flex-wrap gap-2">
              {#each attachmentList as att}
                <button
                  type="button"
                  class="flex items-center gap-2 px-3 py-2 border border-border bg-muted/30 hover:bg-muted text-sm transition-colors"
                  onclick={() => handleDownloadAttachment(att)}
                >
                  <Download class="h-3.5 w-3.5 shrink-0" />
                  <span class="truncate max-w-[200px]">
                    {att.filename ||
                      (att as { name?: string }).name ||
                      $t('ui.mail.messageTab.attachment')}
                  </span>
                  {#if att.size}
                    <span class="text-xs text-muted-foreground">
                      ({Math.round((att.size as number) / 1024)} KB)
                    </span>
                  {/if}
                </button>
              {/each}
            </div>
          </div>
        {/if}
      </div>
    {/if}
  </div>
</div>

<LinkConfirmDialog bind:this={linkConfirm} resetKey={messageId} />
