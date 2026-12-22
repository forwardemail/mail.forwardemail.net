<script lang="ts">
  /**
   * Domain-wide catch-all passwords, for sending from any address on a domain.
   *
   * Saved on this device for every account (see catchall-credentials.ts). The
   * compose From menu then offers "Other address @domain", and the send uses
   * the catch-all password. The API accepts it for sending only, so it never
   * opens a mailbox; the Sent copy goes to the account you're viewing.
   */
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import * as Card from '$lib/components/ui/card';
  import Plus from '@lucide/svelte/icons/plus';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import X from '@lucide/svelte/icons/x';
  import {
    forgetCatchallAddress,
    listCatchallCredentials,
    normalizeCatchallAddress,
    normalizeCatchallDomain,
    rememberCatchallAddress,
    removeCatchallCredential,
    saveCatchallCredential,
    type CatchallCredential,
  } from '../../utils/catchall-credentials';
  import ConfirmRemoveDialog from './ConfirmRemoveDialog.svelte';
  import { i18n, t } from '../../utils/i18n';

  interface Props {
    onToast?: (message: string, type?: string) => void;
  }

  const { onToast }: Props = $props();

  // Domains with their remembered From addresses. The passwords are never
  // shown; only the domain and the addresses are read here.
  const readSaved = () =>
    listCatchallCredentials().map(({ domain, addresses }: CatchallCredential) => ({
      domain,
      addresses,
    }));
  let saved = $state(readSaved());
  // The "add a From address" field of each domain, by domain
  let newAddress = $state<Record<string, string>>({});
  let addressError = $state<Record<string, string>>({});

  const addAddress = (domain: string) => {
    const address = normalizeCatchallAddress(newAddress[domain] || '', domain);
    if (!address) {
      addressError = {
        ...addressError,
        [domain]: i18n.t('ui.account.catchall.errorAddress', { domain }),
      };
      return;
    }
    rememberCatchallAddress(address);
    saved = readSaved();
    newAddress = { ...newAddress, [domain]: '' };
    addressError = { ...addressError, [domain]: '' };
    onToast?.(i18n.t('ui.account.catchall.addressAdded', { address }), 'success');
  };

  const forgetAddress = (address: string) => {
    forgetCatchallAddress(address);
    saved = readSaved();
    onToast?.(i18n.t('ui.account.catchall.addressRemoved', { address }), 'success');
  };
  let showAdd = $state(false);
  let addDomain = $state('');
  let addPassword = $state('');
  let addError = $state('');

  // The field reads `*@example.com`; this is the part after the @ as typed.
  const domainPreview = $derived(normalizeCatchallDomain(addDomain));

  const openAdd = () => {
    addDomain = '';
    addPassword = '';
    addError = '';
    showAdd = true;
  };

  const save = () => {
    const result = saveCatchallCredential(addDomain, addPassword);
    if (!result.ok) {
      addError = result.error;
      return;
    }
    saved = readSaved();
    showAdd = false;
    addPassword = '';
    onToast?.(i18n.t('ui.account.catchall.saved', { domain: result.domain }), 'success');
  };

  let confirmingRemove = $state(false);
  let removing = $state('');

  const remove = (domain: string) => {
    removing = domain;
    confirmingRemove = true;
  };

  const removeConfirmed = () => {
    const domain = removing;
    removeCatchallCredential(domain);
    saved = readSaved();
    onToast?.(i18n.t('ui.account.catchall.removed', { domain }), 'success');
  };

  // The help text around the bold name of the From menu entry.
  const helpParts = $derived($t('ui.account.catchall.help').split('{otherAddress}'));
</script>

<Card.Root data-testid="catchall-passwords">
  <Card.Header>
    <Card.Title>{$t('ui.account.catchall.title')}</Card.Title>
    <Card.Description>
      {$t('ui.account.catchall.description')}
    </Card.Description>
  </Card.Header>
  <Card.Content class="space-y-3">
    {#each saved as entry (entry.domain)}
      <div class="space-y-2 border border-border px-3 py-2" data-testid="catchall-domain">
        <div class="flex items-center justify-between gap-2">
          <span class="truncate font-mono text-sm">*@{entry.domain}</span>
          <Button
            variant="ghost"
            size="icon"
            aria-label={$t('ui.account.catchall.removeAria', { domain: entry.domain })}
            onclick={() => remove(entry.domain)}
          >
            <Trash2 class="h-4 w-4" />
          </Button>
        </div>
        {#if entry.addresses.length}
          <ul
            class="space-y-1"
            aria-label={$t('ui.account.catchall.fromAddressesAria', { domain: entry.domain })}
          >
            {#each entry.addresses as address (address)}
              <li class="flex items-center justify-between gap-2 pl-2 text-sm">
                <span class="truncate">{address}</span>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={$t('ui.account.catchall.addressRemoveAria', { address })}
                  onclick={() => forgetAddress(address)}
                >
                  <X class="h-4 w-4" />
                </Button>
              </li>
            {/each}
          </ul>
        {/if}
        <form
          class="flex items-start gap-2"
          onsubmit={(event) => {
            event.preventDefault();
            addAddress(entry.domain);
          }}
        >
          <div class="min-w-0 flex-1 space-y-1">
            <Input
              aria-label={$t('ui.account.catchall.addAddressAria', { domain: entry.domain })}
              placeholder={`contact@${entry.domain}`}
              inputmode="email"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              value={newAddress[entry.domain] || ''}
              oninput={(event) => {
                newAddress = {
                  ...newAddress,
                  [entry.domain]: (event.currentTarget as HTMLInputElement).value,
                };
                addressError = { ...addressError, [entry.domain]: '' };
              }}
            />
            {#if addressError[entry.domain]}
              <p class="text-sm text-destructive" role="alert">{addressError[entry.domain]}</p>
            {/if}
          </div>
          <Button
            type="submit"
            variant="outline"
            disabled={!(newAddress[entry.domain] || '').trim()}
          >
            {$t('ui.account.catchall.addButton')}
          </Button>
        </form>
      </div>
    {/each}

    {#if showAdd}
      <form
        class="space-y-3"
        onsubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <div class="space-y-1.5">
          <Label for="catchall-domain">{$t('ui.account.catchall.domain')}</Label>
          <div class="flex items-center gap-1">
            <span class="font-mono text-sm text-muted-foreground">*@</span>
            <Input
              id="catchall-domain"
              placeholder="example.com"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              bind:value={addDomain}
              oninput={() => (addError = '')}
            />
          </div>
        </div>
        <div class="space-y-1.5">
          <Label for="catchall-password">{$t('ui.account.catchall.password')}</Label>
          <Input
            id="catchall-password"
            type="password"
            autocomplete="off"
            bind:value={addPassword}
            oninput={() => (addError = '')}
          />
        </div>
        {#if addError}
          <p class="text-sm text-destructive">{addError}</p>
        {/if}
        <div class="flex gap-2">
          <Button type="button" variant="ghost" onclick={() => (showAdd = false)}>
            {$t('common.cancel')}
          </Button>
          <Button type="submit" disabled={!domainPreview || !addPassword}>
            {$t('ui.account.catchall.save')}
          </Button>
        </div>
      </form>
    {:else}
      <Button variant="outline" onclick={openAdd}>
        <Plus class="mr-2 h-4 w-4" />
        {$t('ui.account.catchall.add')}
      </Button>
    {/if}

    <p class="text-sm text-muted-foreground">
      {helpParts[0]}<strong>{$t('ui.account.catchall.otherAddress')}</strong>{helpParts[1]}
    </p>
  </Card.Content>
</Card.Root>

<ConfirmRemoveDialog
  bind:open={confirmingRemove}
  title={$t('ui.account.catchall.removeConfirm', { domain: removing })}
  note=""
  onConfirm={removeConfirmed}
/>
