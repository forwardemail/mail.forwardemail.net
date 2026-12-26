<script lang="ts">
  /**
   * All inboxes: what the message list says above its rows while it shows
   * every included account's inbox. The rows, the toolbar and the reader are
   * the mailbox's own (stores/unifiedInbox.ts hands it the rows).
   *
   * An account that could not be asked for its mail is named here, with a
   * way to ask it again; its saved mail and the other accounts still show.
   */
  import { refreshUnified, unifiedAccounts, unifiedFailed } from '../../stores/unifiedInbox';
  import { mailboxStore } from '../../stores/mailboxStore';
  import { searchActive, searchFailedAccounts } from '../../stores/messageStore';
  import { accountsText } from '../../stores/accountLook';
  import { t } from '../../utils/i18n';

  interface Props {
    onSettings: () => void;
  }

  let { onSettings }: Props = $props();

  let retrying = $state('');
  const retry = async (accounts: string[]) => {
    retrying = accounts.join();
    try {
      await Promise.all(accounts.map((account) => refreshUnified(account)));
    } finally {
      retrying = '';
    }
  };
</script>

{#if !$unifiedAccounts.length}
  <div class="fe-unified-note" data-testid="unified-empty" role="status">
    <span>{$t('ui.mail.unified.noAccounts')}</span>
    <button type="button" class="fe-unified-link" onclick={onSettings}>
      {$t('ui.mail.unified.chooseAccounts')}
    </button>
  </div>
{/if}
<!-- (a line each for one or two, one line for more: offline that is all of them) -->
{#each $unifiedFailed.length > 2 ? [$unifiedFailed] : $unifiedFailed.map( (a) => [a] ) as failed (failed.join())}
  <div
    class="fe-unified-note"
    data-testid="unified-failed"
    data-account={failed.join(' ')}
    role="status"
  >
    <span>{$t('ui.mail.unified.refreshFailed', { accounts: $accountsText(failed) })}</span>
    <button
      type="button"
      class="fe-unified-link"
      data-testid="unified-retry"
      disabled={retrying === failed.join()}
      onclick={() => void retry(failed)}
    >
      {retrying === failed.join() ? $t('ui.mail.unified.loading') : $t('common.retry')}
    </button>
  </div>
{/each}
{#if $searchActive && $searchFailedAccounts.length}
  <div class="fe-unified-note" data-testid="unified-search-failed" role="status">
    <span>
      {$t('ui.mail.unified.searchFailed', { accounts: $accountsText($searchFailedAccounts) })}
    </span>
    <button
      type="button"
      class="fe-unified-link"
      data-testid="unified-search-retry"
      onclick={() => void mailboxStore.actions.refreshSearch()}
    >
      {$t('common.retry')}
    </button>
  </div>
{/if}

<style>
  .fe-unified-note {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 16px;
    border-bottom: 1px solid var(--border-default);
    background: color-mix(in srgb, var(--fg-primary) 4%, transparent);
    color: var(--fg-secondary);
    font-size: var(--text-xs, 12px);
  }

  .fe-unified-link {
    min-height: 28px;
    padding: 0 8px;
    color: var(--fg-link, var(--action-primary-bg));
    font-weight: 500;
  }

  .fe-unified-link:hover:not(:disabled) {
    text-decoration: underline;
  }

  .fe-unified-link:focus-visible {
    outline: 2px solid var(--action-primary-bg);
    outline-offset: -2px;
  }
</style>
