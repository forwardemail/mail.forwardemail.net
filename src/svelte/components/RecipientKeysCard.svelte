<script lang="ts">
  /**
   * Pinned recipient public keys.
   *
   * The server encrypts outbound mail opportunistically when it can find a key
   * over WKD, but that is invisible and cannot be forced. A key pinned here is
   * what the composer's encrypt toggle uses, so a correspondent whose domain
   * publishes nothing can still be written to securely.
   */
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import * as Card from '$lib/components/ui/card';
  import * as Alert from '$lib/components/ui/alert';
  import * as Dialog from '$lib/components/ui/dialog';
  import Plus from '@lucide/svelte/icons/plus';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import AlertCircle from '@lucide/svelte/icons/alert-circle';
  import {
    deleteRecipientKey,
    normalizeAddress,
    readRecipientKeys,
    saveRecipientKey,
    type RecipientKey,
  } from '../../utils/pgp-recipients';
  import { refreshSyncWorkerPgpKeys } from '../../utils/sync-worker-client.js';
  import { i18n, t } from '../../utils/i18n';

  interface Props {
    onToast?: (message: string, type?: string) => void;
  }

  const { onToast }: Props = $props();

  let keys = $state<RecipientKey[]>(readRecipientKeys());
  let showAdd = $state(false);
  let addEmail = $state('');
  let addArmored = $state('');
  let addError = $state('');
  let pendingDelete = $state<RecipientKey | null>(null);

  const PUBLIC_KEY_BLOCK =
    /-----BEGIN PGP PUBLIC KEY BLOCK-----[\s\S]+-----END PGP PUBLIC KEY BLOCK-----/;

  const openAdd = () => {
    addEmail = '';
    addArmored = '';
    addError = '';
    showAdd = true;
  };

  const commitAdd = () => {
    const email = normalizeAddress(addEmail);
    if (!email || !email.includes('@')) {
      addError = i18n.t('ui.account.recipientKeys.errorEmail');
      return;
    }
    const armored = addArmored.trim();
    if (!PUBLIC_KEY_BLOCK.test(armored)) {
      // Catching a pasted PRIVATE key here matters: storing one under a
      // recipient would hand that person's secret key to every message.
      addError = armored.includes('PRIVATE KEY')
        ? i18n.t('ui.account.recipientKeys.errorPrivateKey')
        : i18n.t('ui.account.recipientKeys.errorNotPublicKey');
      return;
    }
    keys = saveRecipientKey({ email, armored });
    // The worker checks signatures against pinned keys
    refreshSyncWorkerPgpKeys();
    showAdd = false;
    onToast?.(i18n.t('ui.account.recipientKeys.saved', { email }), 'success');
  };

  const confirmDelete = () => {
    if (!pendingDelete) return;
    const email = pendingDelete.email;
    keys = deleteRecipientKey(email);
    refreshSyncWorkerPgpKeys();
    pendingDelete = null;
    onToast?.(i18n.t('ui.account.recipientKeys.removed', { email }), 'success');
  };
</script>

<Card.Root>
  <Card.Header>
    <Card.Title>{$t('ui.account.recipientKeys.title')}</Card.Title>
    <Card.Description>
      {$t('ui.account.recipientKeys.description')}
    </Card.Description>
  </Card.Header>
  <Card.Content class="space-y-4">
    {#if !keys.length}
      <p class="text-sm text-muted-foreground">
        {$t('ui.account.recipientKeys.empty')}
      </p>
    {:else}
      <ul class="divide-y divide-border border border-border">
        {#each keys as key (key.email)}
          <li class="flex items-center gap-3 p-3">
            <div class="min-w-0 flex-1">
              <p class="truncate text-sm font-medium">{key.email}</p>
              {#if key.label}
                <p class="truncate text-xs text-muted-foreground">{key.label}</p>
              {/if}
            </div>
            <Button
              variant="ghost"
              size="icon"
              class="h-8 w-8"
              aria-label={$t('ui.account.recipientKeys.removeAria', { email: key.email })}
              onclick={() => (pendingDelete = key)}
            >
              <Trash2 class="h-4 w-4" />
            </Button>
          </li>
        {/each}
      </ul>
    {/if}

    <Button variant="outline" onclick={openAdd}>
      <Plus class="mr-2 h-4 w-4" />
      {$t('ui.account.recipientKeys.add')}
    </Button>

    <p class="text-xs text-muted-foreground">
      {$t('ui.account.recipientKeys.limitation')}
    </p>
  </Card.Content>
</Card.Root>

<Dialog.Root bind:open={showAdd}>
  <Dialog.Content class="sm:max-w-[560px]">
    <Dialog.Header>
      <Dialog.Title>{$t('ui.account.recipientKeys.addTitle')}</Dialog.Title>
    </Dialog.Header>
    <div class="space-y-4 py-2">
      {#if addError}
        <Alert.Root variant="destructive">
          <AlertCircle class="h-4 w-4" />
          <Alert.Description>{addError}</Alert.Description>
        </Alert.Root>
      {/if}
      <div class="space-y-2">
        <Label for="recipient-key-email">{$t('ui.account.recipientKeys.emailLabel')}</Label>
        <Input
          id="recipient-key-email"
          type="email"
          bind:value={addEmail}
          placeholder="jane@example.com"
        />
      </div>
      <div class="space-y-2">
        <Label for="recipient-key-armored">{$t('ui.account.recipientKeys.publicKeyLabel')}</Label>
        <Textarea
          id="recipient-key-armored"
          bind:value={addArmored}
          placeholder={'-----BEGIN PGP PUBLIC KEY BLOCK-----'}
          class="min-h-[160px] font-mono text-xs"
        />
      </div>
    </div>
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (showAdd = false)}>{$t('common.cancel')}</Button>
      <Button onclick={commitAdd}>{$t('ui.account.recipientKeys.saveKey')}</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root
  open={Boolean(pendingDelete)}
  onOpenChange={(open) => {
    if (!open) pendingDelete = null;
  }}
>
  <Dialog.Content class="sm:max-w-[400px]">
    <Dialog.Header>
      <Dialog.Title>{$t('ui.account.recipientKeys.removeTitle')}</Dialog.Title>
    </Dialog.Header>
    <div class="py-4">
      <p class="text-muted-foreground">
        {$t('ui.account.recipientKeys.removeDescription', { email: pendingDelete?.email ?? '' })}
      </p>
    </div>
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (pendingDelete = null)}>{$t('common.cancel')}</Button>
      <Button variant="destructive" onclick={confirmDelete}>
        {$t('ui.account.recipientKeys.remove')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
