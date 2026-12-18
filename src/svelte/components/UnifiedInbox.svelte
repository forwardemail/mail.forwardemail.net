<script lang="ts">
  /**
   * All inboxes: the inbox of every included account as one list, newest
   * first, each row marked with its account as the account rail marks it.
   *
   * It takes the place of the message list (the mailbox mounts it over that
   * pane while it is open), and the reader beside it stays the mailbox's own.
   * A row opens in the account that owns it: the app switches to that account
   * and shows the message in its reader, where every action is that
   * account's. The list stays where it was, so on a phone "back" from the
   * reader returns here.
   */
  import type { Snippet } from 'svelte';
  import Mails from '@lucide/svelte/icons/mails';
  import Paperclip from '@lucide/svelte/icons/paperclip';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import Star from '@lucide/svelte/icons/star';
  import X from '@lucide/svelte/icons/x';
  import { currentAccount } from '../../stores/mailboxActions';
  import { mailboxStore } from '../../stores/mailboxStore';
  import {
    closeUnified,
    loadMoreUnified,
    openUnifiedMessage,
    refreshUnified,
    unifiedAccounts,
    unifiedFailed,
    unifiedList,
    unifiedLoading,
    unifiedOpening,
  } from '../../stores/unifiedInbox';
  import { sameAccount } from '../../utils/account-scope';
  import { accountColor, accountInitials } from '../../utils/account-unread';
  import { extractDisplayName } from '../../utils/address';
  import { formatCompactDate } from '../../utils/date';
  import { Local } from '../../utils/storage';
  import { unifiedRowKey, type UnifiedRow } from '../../utils/unified-inbox';

  interface Props {
    /** The mailbox's sidebar toggle, where the list's own header holds it. */
    leading?: Snippet;
    /** '' when the window is dragged by this header (desktop, no title bar). */
    dragRegion?: string;
    onSettings: () => void;
  }

  let { leading = undefined, dragRegion = undefined, onSettings }: Props = $props();

  const selectedMessage = mailboxStore.state.selectedMessage;

  const rows = $derived($unifiedList.rows);

  // Read once per account, not once per row on every redraw.
  const initials = new Map<string, string>();
  const initialsOf = (email: string) => {
    const key = email.toLowerCase();
    let value = initials.get(key);
    if (value === undefined) {
      value = accountInitials(email, Local.get(`profile_name_${key}`) || '');
      initials.set(key, value);
    }
    return value;
  };

  const senderOf = (row: UnifiedRow) =>
    extractDisplayName(row.from as string) || String(row.from || '') || '(no sender)';

  const isSelected = (row: UnifiedRow, selected: { id?: unknown } | null, current: string) =>
    Boolean(selected?.id) &&
    String(selected?.id) === String(row.id) &&
    sameAccount(row.account, current);

  const describe = (row: UnifiedRow) =>
    [
      row.is_unread ? 'Unread' : '',
      senderOf(row),
      String(row.subject || '(No subject)'),
      formatCompactDate(row.date as number),
      `in ${row.account}`,
    ]
      .filter(Boolean)
      .join(', ');

  let panel: HTMLElement | undefined = $state();

  const isShown = (el: Element | null | undefined) =>
    Boolean(el && (el as HTMLElement).getClientRects().length);

  /**
   * Keys, while this list is the one on screen. The mailbox's shortcuts act
   * on the list underneath, which cannot be seen: Down would move through it
   * and Delete would remove a message nobody is looking at. So Up, Down, J
   * and K move through these rows, and the other single-key shortcuts reach
   * the mailbox only when its reader is showing the message they act on.
   */
  function onKeydown(event: KeyboardEvent) {
    if (!isShown(panel) || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest?.('input, textarea, [contenteditable="true"], [role="dialog"]')) return;
    const focused = panel?.contains(target) ? target?.closest('.fe-unified-row') : null;

    const step = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[event.key];
    if (step && !event.shiftKey) {
      const all = [...(panel?.querySelectorAll<HTMLElement>('.fe-unified-row') || [])];
      const from = all.indexOf(
        (focused || panel?.querySelector('.fe-unified-row[aria-current]')) as HTMLElement,
      );
      const next = all[from < 0 ? 0 : from + step];
      event.preventDefault();
      event.stopPropagation();
      next?.focus();
      return;
    }
    if (['Enter', ' ', 'Tab', 'Escape', 'Shift'].includes(event.key)) return;
    const readerShown = isShown(document.querySelector('.fe-reader'));
    if (readerShown && (!focused || focused.getAttribute('aria-current') === 'true')) return;
    event.stopPropagation();
  }
</script>

<svelte:window onkeydowncapture={onKeydown} />

<div
  class="fe-unified"
  data-testid="unified-inbox"
  role="region"
  aria-label="All inboxes"
  bind:this={panel}
>
  <header class="fe-unified-head" data-tauri-drag-region={dragRegion}>
    {@render leading?.()}
    <Mails class="h-4 w-4 shrink-0 text-muted-foreground" />
    <h2 class="truncate text-sm font-semibold">All inboxes</h2>
    <span class="truncate text-xs text-muted-foreground" data-testid="unified-summary">
      {$unifiedAccounts.length}
      {$unifiedAccounts.length === 1 ? 'account' : 'accounts'}
    </span>
    <span class="flex-1"></span>
    <button
      type="button"
      class="fe-unified-button"
      aria-label="Refresh all inboxes"
      data-tooltip="Refresh"
      data-tooltip-position="bottom"
      data-testid="unified-refresh"
      disabled={$unifiedLoading}
      onclick={() => void refreshUnified()}
    >
      <RefreshCw class={`h-4 w-4 ${$unifiedLoading ? 'animate-spin' : ''}`} />
    </button>
    <button
      type="button"
      class="fe-unified-button"
      aria-label={`Close All inboxes and show ${$currentAccount}`}
      data-tooltip="Close"
      data-tooltip-position="bottom"
      data-testid="unified-close"
      onclick={closeUnified}
    >
      <X class="h-4 w-4" />
    </button>
  </header>

  {#if $unifiedFailed.length}
    <p class="fe-unified-note" role="status">
      Could not refresh {$unifiedFailed.join(', ')}. Showing the mail saved on this device.
    </p>
  {/if}

  <div class="fe-unified-scroll">
    {#if !$unifiedAccounts.length}
      <div class="fe-unified-empty" data-testid="unified-empty">
        <p>No account is included in All inboxes.</p>
        <button type="button" class="underline" onclick={onSettings}>Choose accounts</button>
      </div>
    {:else if !rows.length}
      <div class="fe-unified-empty" data-testid="unified-empty" role="status">
        <p>{$unifiedLoading ? 'Loading…' : 'No mail in these inboxes.'}</p>
      </div>
    {:else}
      <ul aria-label="Messages from all inboxes">
        {#each rows as row (unifiedRowKey(row))}
          {@const account = String(row.account)}
          {@const selected = isSelected(row, $selectedMessage, $currentAccount)}
          <li>
            <button
              type="button"
              class="fe-unified-row"
              class:fe-unified-unread={row.is_unread}
              aria-label={describe(row)}
              aria-current={selected ? 'true' : undefined}
              aria-busy={$unifiedOpening === unifiedRowKey(row) ? 'true' : undefined}
              data-testid="unified-row"
              data-account={account}
              data-message-id={String(row.id)}
              onclick={() => openUnifiedMessage(row)}
            >
              <span
                class="fe-unified-account"
                style={`background:${accountColor(account)}`}
                data-tooltip={account}
                data-tooltip-position="right"
                data-testid="unified-row-account"
                aria-hidden="true"
              >
                {initialsOf(account)}
              </span>
              <span class="fe-unified-text">
                <span class="fe-unified-line">
                  <span class="fe-unified-sender truncate">{senderOf(row)}</span>
                  {#if row.is_starred}
                    <Star class="h-3.5 w-3.5 shrink-0 fill-current text-state-caution" />
                  {/if}
                  {#if row.has_attachment}
                    <Paperclip class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  {/if}
                  <span class="fe-unified-date">{formatCompactDate(row.date as number)}</span>
                </span>
                <span class="fe-unified-subject truncate">{row.subject || '(No subject)'}</span>
                <span class="fe-unified-meta">
                  <span class="truncate">{row.snippet || ''}</span>
                  <span class="fe-unified-address truncate">{account}</span>
                </span>
              </span>
            </button>
          </li>
        {/each}
      </ul>
      {#if $unifiedList.hasMore}
        <div class="p-3 text-center">
          <button
            type="button"
            class="fe-unified-more"
            data-testid="unified-load-more"
            disabled={$unifiedLoading}
            onclick={() => void loadMoreUnified()}
          >
            {$unifiedLoading ? 'Loading…' : 'Load more'}
          </button>
        </div>
      {/if}
    {/if}
  </div>
</div>

<style>
  /* Over the message list pane, which is positioned (mailbox.css). */
  .fe-unified {
    position: absolute;
    inset: 0;
    z-index: 45;
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--color-panel, var(--background));
    color: var(--fg-primary);
  }

  .fe-unified-head {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 52px;
    padding: 0 10px 0 14px;
    border-bottom: 1px solid var(--border-default);
  }

  .fe-unified-button {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    border-radius: 6px;
    color: var(--fg-secondary);
  }

  .fe-unified-button:hover:not(:disabled) {
    background: color-mix(in srgb, var(--fg-primary) 8%, transparent);
    color: var(--fg-primary);
  }

  .fe-unified-note {
    flex: none;
    padding: 6px 14px;
    border-bottom: 1px solid var(--border-default);
    color: var(--fg-secondary);
    font-size: var(--text-xs, 12px);
  }

  .fe-unified-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding-bottom: var(--sai-bottom, env(safe-area-inset-bottom, 0px));
  }

  .fe-unified-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 48px 16px;
    color: var(--fg-secondary);
    font-size: var(--text-sm, 14px);
    text-align: center;
  }

  .fe-unified-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    width: 100%;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border-default);
    text-align: left;
    /* Rows off screen are not laid out or painted (as .fe-msg-row). */
    content-visibility: auto;
    contain-intrinsic-size: auto 72px;
  }

  .fe-unified-row:hover {
    background: color-mix(in srgb, var(--fg-primary) 5%, transparent);
  }

  .fe-unified-row[aria-current='true'] {
    background: color-mix(in srgb, var(--action-primary-bg) 14%, transparent);
  }

  .fe-unified-row[aria-busy='true'] {
    opacity: 0.6;
  }

  .fe-unified-row:focus-visible,
  .fe-unified-button:focus-visible,
  .fe-unified-more:focus-visible {
    outline: 2px solid var(--action-primary-bg);
    outline-offset: -2px;
  }

  /* The account, as the rail draws it: its colour and its two letters. */
  .fe-unified-account {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    margin-top: 2px;
    border-radius: 10px;
    color: #fff;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.02em;
  }

  .fe-unified-text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
    font-size: var(--text-sm, 14px);
  }

  .fe-unified-line {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .fe-unified-sender {
    flex: 1;
    min-width: 0;
  }

  .fe-unified-date {
    flex: none;
    color: var(--fg-secondary);
    font-size: var(--text-xs, 12px);
    font-variant-numeric: tabular-nums;
  }

  .fe-unified-meta {
    display: flex;
    gap: 8px;
    color: var(--fg-secondary);
    font-size: var(--text-xs, 12px);
  }

  .fe-unified-meta > :first-child {
    flex: 1;
    min-width: 0;
  }

  .fe-unified-address {
    flex: none;
    max-width: 45%;
  }

  .fe-unified-unread .fe-unified-sender,
  .fe-unified-unread .fe-unified-subject {
    font-weight: 600;
  }

  .fe-unified-more {
    padding: 6px 14px;
    border: 1px solid var(--border-default);
    border-radius: 6px;
    font-size: var(--text-sm, 14px);
  }

  .fe-unified-more:hover:not(:disabled) {
    background: color-mix(in srgb, var(--fg-primary) 5%, transparent);
  }
</style>
