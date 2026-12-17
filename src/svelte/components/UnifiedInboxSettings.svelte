<script lang="ts">
  /**
   * Settings > General > All inboxes: which signed-in accounts the combined
   * inbox shows. Every account is in it until it is unticked here, on this
   * device. Shown with more than one account signed in.
   */
  import * as Card from '$lib/components/ui/card';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { accounts } from '../../stores/mailboxActions';
  import { setUnifiedIncluded, unifiedAccounts, unifiedAvailable } from '../../stores/unifiedInbox';
  import { accountColor, accountInitials } from '../../utils/account-unread';
  import { sameAccount } from '../../utils/account-scope';
  import { Local } from '../../utils/storage';

  interface Props {
    onToast?: (message: string, type: string) => void;
  }

  let { onToast = undefined }: Props = $props();

  const isIncluded = (email: string, included: string[]) =>
    included.some((item) => sameAccount(item, email));

  async function toggle(email: string, included: boolean) {
    const saved = await setUnifiedIncluded(email, included).catch(() => false);
    if (!saved) onToast?.('Failed to save All inboxes accounts', 'error');
  }
</script>

{#if $unifiedAvailable}
  <Card.Root data-testid="unified-settings">
    <Card.Header>
      <Card.Title>All inboxes</Card.Title>
      <Card.Description>
        One list with the inbox of every account ticked here, newest first. Open it from All
        inboxes, above your accounts. Applies to this device only.
      </Card.Description>
    </Card.Header>
    <Card.Content class="space-y-3">
      {#each $accounts as { email: string }[] as account (account.email)}
        {@const email = account.email}
        <label class="flex items-center gap-3">
          <Checkbox
            checked={isIncluded(email, $unifiedAccounts)}
            onCheckedChange={(checked) => toggle(email, checked === true)}
            aria-label={`Show ${email} in All inboxes`}
            data-testid="unified-settings-account"
            data-account={email}
          />
          <span
            class="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[10px] font-semibold text-white"
            style={`background:${accountColor(email)}`}
            aria-hidden="true"
          >
            {accountInitials(email, Local.get(`profile_name_${email.toLowerCase()}`) || '')}
          </span>
          <span class="min-w-0 break-all">{email}</span>
        </label>
      {/each}
    </Card.Content>
  </Card.Root>
{/if}
