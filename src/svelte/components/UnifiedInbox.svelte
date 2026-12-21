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
  import { t } from '../../utils/i18n';

  interface Props {
    onSettings: () => void;
  }

  let { onSettings }: Props = $props();

  let retrying = $state('');
  const retry = async (account: string) => {
    retrying = account;
    try {
      await refreshUnified(account);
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
{#each $unifiedFailed as account (account)}
  <div class="fe-unified-note" data-testid="unified-failed" data-account={account} role="status">
    <span>{$t('ui.mail.unified.refreshFailed', { accounts: account })}</span>
    <button
      type="button"
      class="fe-unified-link"
      data-testid="unified-retry"
      disabled={retrying === account}
      onclick={() => void retry(account)}
    >
      {retrying === account ? $t('ui.mail.unified.loading') : $t('common.retry')}
    </button>
  </div>
{/each}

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
