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
  import { t } from '../../utils/i18n';
  import MessageTableHeader from './MessageTableHeader.svelte';
  import ViewMenu from './ViewMenu.svelte';
  import {
    columnDef,
    formatSize,
    gridTemplate,
    headerColumnNames,
    headerOfColumn,
    tableMinWidth,
    type ColumnState,
  } from '../../utils/message-columns';
  import { headerValueOf, headerValuesVersion, loadHeaderValues } from '../../utils/header-values';
  import { decodeMimeHeader } from '../../utils/mime-utils.js';
  import { addressNames, compareBy, nextSortOrder, sortValue } from '../../utils/sort-order';
  import type { SortField } from '../../utils/sort-order';

  interface Props {
    /** The mailbox's sidebar toggle, where the list's own header holds it. */
    leading?: Snippet;
    /** '' when the window is dragged by this header (desktop, no title bar). */
    dragRegion?: string;
    onSettings: () => void;
    /** The mailbox's table view, with its columns: the same here. */
    tableView?: boolean;
    columns?: ColumnState[];
    onColumnsChange?: (columns: ColumnState[]) => void;
    /**
     * The mailbox's View menu, here too: cards or the table, and where the
     * reading pane is. Left out where there is none (phones).
     */
    onListStyle?: (style: 'cards' | 'lines' | 'table') => void;
    readerPane?: 'right' | 'below' | 'off';
    onReaderPane?: (place: 'right' | 'below' | 'off') => void;
  }

  let {
    leading = undefined,
    dragRegion = undefined,
    onSettings,
    tableView = false,
    columns = [],
    onColumnsChange = () => {},
    onListStyle = undefined,
    readerPane = 'off',
    onReaderPane = () => {},
  }: Props = $props();

  const selectedMessage = mailboxStore.state.selectedMessage;

  // Newest first as merged; in the table view a column's header sorts the
  // rows loaded so far.
  let sortOrder = $state('newest');
  const rows = $derived(
    !tableView || sortOrder === 'newest'
      ? $unifiedList.rows
      : [...$unifiedList.rows].sort(
          compareBy(sortOrder, (row) => Number(row.date) || Date.parse(String(row.date)) || 0),
        ),
  );
  const sortBy = (field: SortField) => (sortOrder = nextSortOrder(sortOrder, field));
  const grid = $derived(gridTemplate(columns));
  const tableWidth = $derived(tableMinWidth(columns));
  const headerNames = $derived(headerColumnNames(columns));
  // Header columns: their values, per account, for the rows loaded.
  $effect(() => {
    if (!tableView || !headerNames.length) return;
    const byAccount = new Map<string, Array<string | number>>();
    for (const row of rows.slice(0, 200)) {
      const account = String(row.account || '');
      if (!account || row.id == null) continue;
      byAccount.set(account, [...(byAccount.get(account) || []), row.id as string | number]);
    }
    const timer = setTimeout(() => {
      for (const [account, ids] of byAccount)
        void loadHeaderValues(account, 'INBOX', ids, headerNames);
    }, 250);
    return () => clearTimeout(timer);
  });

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
    extractDisplayName(row.from as string) ||
    String(row.from || '') ||
    $t('ui.mail.unified.noSender');

  const isSelected = (row: UnifiedRow, selected: { id?: unknown } | null, current: string) =>
    Boolean(selected?.id) &&
    String(selected?.id) === String(row.id) &&
    sameAccount(row.account, current);

  const describe = (row: UnifiedRow) =>
    [
      row.is_unread ? $t('list.unread') : '',
      senderOf(row),
      String(row.subject || $t('messages.noSubject')),
      formatCompactDate(row.date as number),
      $t('ui.mail.unified.inAccount', { account: row.account }),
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
  aria-label={$t('unified.title')}
  bind:this={panel}
>
  <header class="fe-unified-head" data-tauri-drag-region={dragRegion}>
    {@render leading?.()}
    <Mails class="h-4 w-4 shrink-0 text-muted-foreground" />
    <h2 class="truncate text-sm font-semibold">{$t('unified.title')}</h2>
    <span class="truncate text-xs text-muted-foreground" data-testid="unified-summary">
      {$unifiedAccounts.length === 1
        ? $t('ui.mail.unified.oneAccount')
        : $t('ui.mail.unified.manyAccounts', { count: $unifiedAccounts.length })}
    </span>
    <span class="flex-1"></span>
    {#if onListStyle}
      <ViewMenu
        listStyle={tableView ? 'table' : 'cards'}
        styles={['cards', 'table']}
        {readerPane}
        {onListStyle}
        {onReaderPane}
        buttonClass="fe-unified-button"
        iconClass="h-4 w-4"
      />
    {/if}
    <button
      type="button"
      class="fe-unified-button"
      aria-label={$t('ui.mail.unified.refreshAll')}
      data-tooltip={$t('actions.refresh')}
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
      aria-label={$t('ui.mail.unified.closeAndShow', { account: $currentAccount })}
      data-tooltip={$t('common.close')}
      data-tooltip-position="bottom"
      data-testid="unified-close"
      onclick={closeUnified}
    >
      <X class="h-4 w-4" />
    </button>
  </header>

  {#if $unifiedFailed.length}
    <p class="fe-unified-note" role="status">
      {$t('ui.mail.unified.refreshFailed', { accounts: $unifiedFailed.join(', ') })}
    </p>
  {/if}

  <div class="fe-unified-scroll" class:overflow-x-auto={tableView}>
    {#if !$unifiedAccounts.length}
      <div class="fe-unified-empty" data-testid="unified-empty">
        <p>{$t('ui.mail.unified.noAccounts')}</p>
        <button type="button" class="underline" onclick={onSettings}>
          {$t('ui.mail.unified.chooseAccounts')}
        </button>
      </div>
    {:else if !rows.length}
      <div class="fe-unified-empty" data-testid="unified-empty" role="status">
        <p>{$unifiedLoading ? $t('ui.mail.unified.loading') : $t('ui.mail.unified.noMail')}</p>
      </div>
    {:else if tableView}
      <div class="sticky top-0 z-10 bg-background" style:min-width={`${tableWidth}px`}>
        <MessageTableHeader {columns} {sortOrder} onSort={sortBy} {onColumnsChange} />
      </div>
      <ul
        aria-label={$t('ui.mail.unified.messagesLabel')}
        data-table-view
        style:min-width={`${tableWidth}px`}
      >
        {#each rows as row (unifiedRowKey(row))}
          {@const account = String(row.account)}
          {@const selected = isSelected(row, $selectedMessage, $currentAccount)}
          <li>
            <button
              type="button"
              class="fe-unified-row fe-unified-table-row"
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
              <span class="grid min-w-0 flex-1 items-center" style:grid-template-columns={grid}>
                {#each columns as column (column.id)}
                  {@const def = columnDef(column.id)}
                  <span
                    class={`flex min-w-0 items-center gap-1 px-1.5 ${def.icon ? 'justify-center' : ''} ${def.align === 'end' ? 'justify-end tabular-nums' : ''}`}
                    data-cell={column.id}
                  >
                    {#if column.id === 'star'}
                      {#if row.is_starred || row.is_flagged}
                        <Star class="h-3.5 w-3.5 fill-current text-state-caution" />
                      {/if}
                    {:else if column.id === 'unread'}
                      <span
                        class={`h-2 w-2 rounded-full ${row.is_unread ? 'bg-primary' : 'border border-muted-foreground/40'}`}
                      ></span>
                    {:else if column.id === 'attachment'}
                      {#if row.has_attachment}
                        <Paperclip class="h-3.5 w-3.5 text-muted-foreground" />
                      {/if}
                    {:else if column.id === 'answered'}
                      {#if row.is_answered}<span class="text-muted-foreground">↩</span>{/if}
                    {:else if column.id === 'subject'}
                      <span class="truncate">{row.subject || $t('messages.noSubject')}</span>
                    {:else if column.id === 'sender'}
                      <span class="truncate">{senderOf(row)}</span>
                    {:else if column.id === 'recipient'}
                      <span class="truncate">{addressNames(row.to)}</span>
                    {:else if column.id === 'cc'}
                      <span class="truncate">{addressNames(row.cc)}</span>
                    {:else if column.id === 'replyTo'}
                      <span class="truncate">{addressNames(row.reply_to)}</span>
                    {:else if column.id === 'date'}
                      <span class="truncate text-muted-foreground">
                        {formatCompactDate(row.date as number)}
                      </span>
                    {:else if column.id === 'size'}
                      <span class="truncate text-muted-foreground">
                        {formatSize(sortValue(row, 'size'))}
                      </span>
                    {:else if column.id === 'labels'}
                      <span class="truncate text-muted-foreground">
                        {Array.isArray(row.labels) ? row.labels.join(', ') : ''}
                      </span>
                    {:else if column.id === 'folder'}
                      <span class="truncate text-muted-foreground">{row.folder || 'INBOX'}</span>
                    {:else if column.id === 'account'}
                      <span class="truncate text-muted-foreground">{account}</span>
                    {:else if column.id === 'count'}
                      <span class="text-muted-foreground">1</span>
                    {:else if headerOfColumn(column.id)}
                      {@const value = headerValueOf(
                        account,
                        row.id,
                        headerOfColumn(column.id) || '',
                        $headerValuesVersion,
                      )}
                      <span class="truncate text-muted-foreground" title={value || undefined}>
                        {decodeMimeHeader(value)}
                      </span>
                    {/if}
                  </span>
                {/each}
              </span>
            </button>
          </li>
        {/each}
      </ul>
    {:else}
      <ul aria-label={$t('ui.mail.unified.messagesLabel')}>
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
                <span class="fe-unified-subject truncate">
                  {row.subject || $t('messages.noSubject')}
                </span>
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
            {$unifiedLoading ? $t('ui.mail.unified.loading') : $t('ui.mail.unified.loadMore')}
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

  /* Table view: one line under the column header, the account's badge in
   * the place of the mailbox's checkbox so the columns line up. */
  .fe-unified-table-row {
    align-items: center;
    gap: 12px;
    min-height: 34px;
    padding: 0 12px;
    font-size: 13px;
    contain-intrinsic-size: auto 34px;
  }

  .fe-unified-table-row.fe-unified-unread {
    font-weight: 600;
  }

  .fe-unified-table-row .fe-unified-account {
    height: 22px;
    margin-top: 0;
    border-radius: 6px;
    font-size: 10px;
  }

  .fe-unified-button-on {
    background: color-mix(in srgb, var(--action-primary-bg) 14%, transparent);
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
