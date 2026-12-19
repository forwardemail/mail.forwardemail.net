<script lang="ts">
  /**
   * The other addresses an account on a custom mail server sends from
   * (utils/identities.ts): aliases of the mailbox, or a shared address. They
   * appear under the account in the compose From menu, and a reply to mail
   * that was sent to one of them goes out from it.
   */
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import * as Card from '$lib/components/ui/card';
  import Plus from '@lucide/svelte/icons/plus';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import { listIdentities, saveIdentities, type Identity } from '../../utils/identities';
  import { normalizeEmail } from '../../utils/address';
  import { i18n, t } from '../../utils/i18n';

  interface Props {
    account: string;
    onToast?: (message: string, type?: string) => void;
  }

  const { account, onToast }: Props = $props();

  let saved = $state<Identity[]>([]);
  let email = $state('');
  let name = $state('');
  let replyTo = $state('');
  let error = $state('');

  // Another account's list when the account being viewed changes.
  $effect(() => {
    saved = listIdentities(account);
    email = '';
    name = '';
    replyTo = '';
    error = '';
  });

  const add = () => {
    const wanted = email.trim();
    const next = saveIdentities(account, [
      ...saved,
      { email: wanted, name: name.trim(), replyTo: replyTo.trim() },
    ]);
    if (next.length === saved.length) {
      const same = (a: string, b: string) => normalizeEmail(a) === normalizeEmail(b);
      error = same(wanted, account)
        ? i18n.t('ui.account.identities.errorIsAccount')
        : saved.some((i) => same(i.email, wanted))
          ? i18n.t('ui.account.identities.errorAlreadyListed')
          : i18n.t('ui.account.identities.errorEnterEmail');
      return;
    }
    if (replyTo.trim() && !next[next.length - 1].replyTo) {
      // The address was kept; say that the other one was not.
      onToast?.(i18n.t('ui.account.identities.replyToDropped'), 'warning');
    }
    saved = next;
    email = '';
    name = '';
    replyTo = '';
    error = '';
    onToast?.(i18n.t('ui.account.identities.added', { address: wanted }), 'success');
  };

  const remove = (address: string) => {
    saved = saveIdentities(
      account,
      saved.filter((i) => i.email !== address),
    );
  };
</script>

<Card.Root data-testid="identities-card">
  <Card.Header>
    <Card.Title>{$t('ui.account.identities.title')}</Card.Title>
    <Card.Description>
      {$t('ui.account.identities.description', { account })}
    </Card.Description>
  </Card.Header>
  <Card.Content class="space-y-4">
    {#if saved.length}
      <ul class="divide-y divide-border border border-border" data-testid="identities-list">
        {#each saved as identity (identity.email)}
          <li class="flex items-center gap-3 px-3 py-2">
            <div class="min-w-0 flex-1">
              <div class="truncate text-sm">
                {identity.name ? `${identity.name} <${identity.email}>` : identity.email}
              </div>
              {#if identity.replyTo}
                <div class="truncate text-xs text-muted-foreground">
                  {$t('ui.account.identities.repliesGoTo', { address: identity.replyTo })}
                </div>
              {/if}
            </div>
            <Button
              variant="ghost"
              size="icon"
              aria-label={$t('ui.account.identities.remove', { address: identity.email })}
              onclick={() => remove(identity.email)}
            >
              <Trash2 class="h-4 w-4" />
            </Button>
          </li>
        {/each}
      </ul>
    {/if}

    <form
      class="grid gap-3 md:grid-cols-3"
      onsubmit={(event) => {
        event.preventDefault();
        add();
      }}
    >
      <div class="space-y-1">
        <Label for="identity-email">{$t('ui.account.identities.address')}</Label>
        <Input
          id="identity-email"
          type="email"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          placeholder="sales@example.org"
          bind:value={email}
          data-testid="identity-email"
        />
      </div>
      <div class="space-y-1">
        <Label for="identity-name">{$t('ui.account.identities.nameOptional')}</Label>
        <Input
          id="identity-name"
          autocomplete="off"
          placeholder={$t('ui.account.identities.namePlaceholder')}
          bind:value={name}
        />
      </div>
      <div class="space-y-1">
        <Label for="identity-reply-to">{$t('ui.account.identities.replyToOptional')}</Label>
        <Input
          id="identity-reply-to"
          type="email"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          bind:value={replyTo}
        />
      </div>
      <div class="md:col-span-3 flex items-center gap-3">
        <Button type="submit" variant="outline" size="sm" data-testid="identity-add">
          <Plus class="mr-2 h-4 w-4" />
          {$t('ui.account.identities.add')}
        </Button>
        {#if error}
          <p class="text-sm text-destructive" role="alert">{error}</p>
        {/if}
      </div>
    </form>
  </Card.Content>
</Card.Root>
