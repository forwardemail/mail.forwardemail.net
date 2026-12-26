<script lang="ts">
  /**
   * Settings > General > All inboxes: which signed-in accounts the combined
   * inbox shows. Every account is in it until it is unticked here, on this
   * device. The colour and place each account has in the lists of accounts are
   * set here too. Shown with more than one account signed in.
   */
  import * as Card from '$lib/components/ui/card';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import { Button } from '$lib/components/ui/button';
  import { accounts, reorderAccounts } from '../../stores/mailboxActions';
  import { setUnifiedIncluded, unifiedAccounts, unifiedAvailable } from '../../stores/unifiedInbox';
  import { accountColor, moveBy } from '../../stores/accountLook';
  import { inkOn } from '../../utils/account-colors';
  import { accountInitials } from '../../utils/account-unread';
  import AccountColorPicker from './AccountColorPicker.svelte';
  import { sameAccount } from '../../utils/account-scope';
  import { Local } from '../../utils/storage';
  import { t } from '../../utils/i18n';

  interface Props {
    onToast?: (message: string, type: string) => void;
  }

  let { onToast = undefined }: Props = $props();

  const emails = $derived(($accounts as { email: string }[]).map((account) => account.email));
  let coloring = $state('');

  const isIncluded = (email: string, included: string[]) =>
    included.some((item) => sameAccount(item, email));

  async function toggle(email: string, included: boolean) {
    const saved = await setUnifiedIncluded(email, included).catch(() => false);
    if (!saved) onToast?.($t('ui.cards.unified.saveFailed'), 'error');
  }
</script>

{#if $unifiedAvailable}
  <Card.Root data-testid="unified-settings">
    <Card.Header>
      <Card.Title>{$t('unified.title')}</Card.Title>
      <Card.Description>
        {$t('ui.cards.unified.description')}
      </Card.Description>
    </Card.Header>
    <Card.Content class="space-y-3">
      {#each $accounts as { email: string }[] as account (account.email)}
        {@const email = account.email}
        <div class="flex items-center gap-3">
          <Checkbox
            checked={isIncluded(email, $unifiedAccounts)}
            onCheckedChange={(checked) => toggle(email, checked === true)}
            aria-label={$t('ui.cards.unified.showAccount', { email })}
            data-testid="unified-settings-account"
            data-account={email}
          />
          <button
            type="button"
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-xs font-semibold"
            style={`background:${$accountColor(email)};color:${inkOn($accountColor(email))}`}
            aria-label={$t('ui.accountLook.colorOf', { email })}
            aria-expanded={coloring === email}
            data-tooltip={$t('ui.accountLook.color')}
            data-testid="unified-settings-color"
            onclick={() => (coloring = coloring === email ? '' : email)}
          >
            {accountInitials(email, Local.get(`profile_name_${email.toLowerCase()}`) || '')}
          </button>
          <span class="min-w-0 flex-1 break-all">{email}</span>
          {#each [-1, 1] as const as by (by)}
            {@const next = moveBy(emails, email, by)}
            <Button
              variant="ghost"
              size="icon"
              disabled={next === emails}
              aria-label={`${by < 0 ? $t('ui.cards.filters.moveUp') : $t('ui.cards.filters.moveDown')}: ${email}`}
              data-testid={by < 0 ? 'unified-settings-up' : 'unified-settings-down'}
              onclick={() => reorderAccounts(next)}
            >
              {#if by < 0}<ArrowUp class="h-4 w-4" />{:else}<ArrowDown class="h-4 w-4" />{/if}
            </Button>
          {/each}
        </div>
        {#if coloring === email}
          <AccountColorPicker {email} />
        {/if}
      {/each}
    </Card.Content>
  </Card.Root>
{/if}
