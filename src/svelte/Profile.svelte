<script lang="ts">
  import { titlebarOverlay } from '../utils/titlebar';
  import { onMount, onDestroy } from 'svelte';
  import type { Readable, Unsubscriber } from 'svelte/store';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import * as Card from '$lib/components/ui/card';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import User from '@lucide/svelte/icons/user';
  import Plus from '@lucide/svelte/icons/plus';
  import LogOut from '@lucide/svelte/icons/log-out';
  import BookUser from '@lucide/svelte/icons/book-user';
  import CalendarIcon from '@lucide/svelte/icons/calendar';
  import ListTodo from '@lucide/svelte/icons/list-todo';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import Camera from '@lucide/svelte/icons/camera';
  import { pickFiles } from '../utils/file-picker';
  import { isTauriDesktop } from '../utils/platform.js';
  import { capabilitiesFor, capabilitiesVersion } from '../backends/capabilities';
  import {
    accounts,
    currentAccount,
    loadAccounts,
    switchAccount,
    addAccount,
    signOut,
  } from '../stores/mailboxActions';
  import {
    profileName,
    profileImage,
    loadProfileName,
    loadProfileImage,
    setProfileName,
    setProfileImage,
  } from '../stores/settingsStore';
  import { i18n, t } from '../utils/i18n';

  interface Account {
    email: string;
  }

  interface Props {
    navigate?: (path: string) => void;
    active?: boolean | Readable<boolean>;
  }

  let { navigate = (path: string) => (window.location.href = path), active = false }: Props =
    $props();

  // Handle active as either a boolean or a store
  let isActive = $state(typeof active === 'boolean' ? active : false);
  let activeUnsub: Unsubscriber | null = null;
  let accountUnsub: Unsubscriber | null = null;
  let nameUnsub: Unsubscriber | null = null;
  let imageUnsub: Unsubscriber | null = null;

  // An account on a custom IMAP server has mail only.
  // Read again when a server is saved for the account (capabilitiesVersion).
  const accountCapabilities = $derived.by(() => {
    void $capabilitiesVersion;
    return capabilitiesFor($currentAccount);
  });
  let nameValue = $state('');
  let photoValue = $state('');
  let photoError = $state('');
  let lastAccount = '';
  let editingName = $state(false);
  const maxImageSize = 256;

  const getInitials = (name: string | undefined): string => {
    const trimmed = (name || '').trim();
    if (!trimmed) return '';
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    }
    return trimmed.substring(0, 2).toUpperCase();
  };

  onMount(() => {
    if (active && typeof active === 'object' && 'subscribe' in active) {
      activeUnsub = active.subscribe((val: boolean) => {
        isActive = val;
      });
    }

    loadAccounts();

    accountUnsub = currentAccount.subscribe((acct) => {
      if (acct && acct !== lastAccount) {
        lastAccount = acct;
        loadProfileName(acct);
        loadProfileImage(acct);
      }
    });

    nameUnsub = profileName.subscribe((name) => {
      if (!editingName) {
        nameValue = name || '';
      }
    });

    imageUnsub = profileImage.subscribe((img) => {
      photoValue = img || '';
    });
  });

  onDestroy(() => {
    activeUnsub?.();
    accountUnsub?.();
    nameUnsub?.();
    imageUnsub?.();
  });

  const readAsDataUrl = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(new Error(i18n.t('ui.account.profile.readFailed')));
      reader.readAsDataURL(file);
    });

  const loadImage = (src: string): Promise<HTMLImageElement> =>
    new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(i18n.t('ui.account.profile.loadFailed')));
      img.src = src;
    });

  const cropToSquare = (img: HTMLImageElement): string => {
    const size = Math.min(img.width, img.height);
    const sx = Math.floor((img.width - size) / 2);
    const sy = Math.floor((img.height - size) / 2);
    const canvas = document.createElement('canvas');
    canvas.width = maxImageSize;
    canvas.height = maxImageSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    ctx.drawImage(img, sx, sy, size, size, 0, 0, maxImageSize, maxImageSize);
    return canvas.toDataURL('image/png', 0.9);
  };

  const handlePhotoSelect = async (eventOrFiles: Event | File[]) => {
    let file: File | undefined;
    let target: HTMLInputElement | null = null;
    if (Array.isArray(eventOrFiles)) {
      file = eventOrFiles[0];
    } else {
      target = eventOrFiles.target as HTMLInputElement;
      file = target?.files?.[0];
    }
    if (!file) return;
    photoError = '';
    if (!file.type.startsWith('image/')) {
      photoError = i18n.t('ui.account.profile.chooseImage');
      if (target) target.value = '';
      return;
    }
    try {
      const dataUrl = await readAsDataUrl(file);
      const img = await loadImage(dataUrl);
      const cropped = cropToSquare(img);
      if (!cropped) {
        photoError = i18n.t('ui.account.profile.processFailed');
      } else {
        setProfileImage(cropped, $currentAccount);
      }
    } catch (err) {
      photoError = (err as Error)?.message || i18n.t('ui.account.profile.uploadFailed');
    } finally {
      if (target) target.value = '';
    }
  };

  const removePhoto = () => {
    setProfileImage('', $currentAccount);
  };

  const commitName = () => {
    editingName = false;
    const trimmed = (nameValue || '').trim();
    if (trimmed !== nameValue) {
      nameValue = trimmed;
    }
    setProfileName(trimmed, $currentAccount);
  };

  const handleNameFocus = () => {
    editingName = true;
  };

  const handleNameKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      (event.currentTarget as HTMLElement).blur();
    }
  };
</script>

{#if isActive}
  <!-- Header -->
  <div
    class="flex h-14 items-center gap-3 px-4"
    data-fe-page-header
    data-tauri-drag-region={$titlebarOverlay ? '' : undefined}
    style="padding-top: env(safe-area-inset-top, 0px); box-sizing: content-box;"
  >
    <Button
      variant="ghost"
      size="icon"
      onclick={() => navigate('/mailbox')}
      aria-label={$t('ui.account.profile.back')}
      data-fe-back
    >
      <ChevronLeft class="h-5 w-5" />
    </Button>
    <div class="flex flex-col">
      <h1 class="text-lg font-semibold">{$t('nav.profile')}</h1>
      {#if $currentAccount}
        <span class="text-xs text-muted-foreground">{$currentAccount}</span>
      {/if}
    </div>
  </div>

  <!-- Content -->
  <div class="fe-mobile-page-scroll p-4 md:p-6">
    <div class="mx-auto max-w-4xl space-y-6">
      <!-- Profile Card -->
      <Card.Root>
        <Card.Header>
          <Card.Title>{$t('nav.profile')}</Card.Title>
          <Card.Description>{$t('ui.account.profile.description')}</Card.Description>
        </Card.Header>
        <Card.Content class="flex gap-4 max-sm:flex-col max-sm:items-start">
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <label
            for="profile-photo-upload"
            class="group relative h-12 w-12 shrink-0 cursor-pointer overflow-hidden rounded-full border border-border bg-muted transition-colors hover:border-primary"
            onclick={async (e) => {
              if (!isTauriDesktop) return;
              e.preventDefault();
              const files = await pickFiles({ accept: 'image/*' }).catch((err) => {
                // The native macOS picker can return nil (see file-picker.ts);
                // surface a clean message instead of an unhandled rejection.
                photoError = i18n.t('ui.account.profile.pickerFailed');
                console.error('[profile] photo picker failed', err);
                return null;
              });
              if (files) handlePhotoSelect(files);
            }}
          >
            {#if photoValue}
              <img src={photoValue} alt={$t('nav.profile')} class="h-full w-full object-cover" />
            {:else if getInitials(nameValue)}
              <span
                class="flex h-full w-full items-center justify-center text-sm font-semibold text-muted-foreground"
              >
                {getInitials(nameValue)}
              </span>
            {:else}
              <span class="flex h-full w-full items-center justify-center text-muted-foreground">
                <User class="h-5 w-5" />
              </span>
            {/if}
            <span
              class="absolute inset-0 flex items-center justify-center bg-black/50 text-white opacity-0 transition-opacity group-hover:opacity-100"
            >
              <Camera class="h-5 w-5" />
            </span>
          </label>

          <div class="flex flex-1 flex-col gap-2">
            <Label
              for="profile-name"
              class="text-xs uppercase tracking-wider text-muted-foreground"
            >
              {$t('ui.account.profile.name')}
            </Label>
            <Input
              id="profile-name"
              type="text"
              placeholder={$t('ui.account.profile.namePlaceholder')}
              bind:value={nameValue}
              onfocus={handleNameFocus}
              onblur={commitName}
              onkeydown={handleNameKeydown}
            />
            {#if photoValue}
              <div class="mt-1">
                <Button variant="ghost" size="sm" onclick={removePhoto}>
                  {$t('ui.account.profile.removePhoto')}
                </Button>
              </div>
            {/if}
            {#if photoError}
              <p class="text-xs text-destructive">{photoError}</p>
            {/if}
            <input
              id="profile-photo-upload"
              class="hidden"
              type="file"
              accept="image/*"
              onchange={handlePhotoSelect}
            />
          </div>
        </Card.Content>
      </Card.Root>

      <!-- Accounts Card -->
      <Card.Root>
        <Card.Header>
          <Card.Title>{$t('nav.accounts')}</Card.Title>
          <Card.Description>{$t('ui.account.profile.accountsDescription')}</Card.Description>
        </Card.Header>
        <Card.Content class="space-y-3">
          {#each $accounts as account}
            <div
              class="flex items-center justify-between border border-border p-3 {(
                account as Account
              ).email === $currentAccount
                ? 'bg-primary/5'
                : ''}"
            >
              <div class="flex min-w-0 items-center gap-3">
                <User class="h-5 w-5 shrink-0 text-muted-foreground" />
                <div class="min-w-0">
                  <div class="truncate font-medium">{(account as Account).email}</div>
                  <div class="text-xs text-muted-foreground">
                    {(account as Account).email === $currentAccount
                      ? $t('ui.account.profile.activeAccount')
                      : $t('ui.account.profile.available')}
                  </div>
                </div>
              </div>
              {#if (account as Account).email === $currentAccount}
                <Button variant="destructive" size="sm" onclick={() => signOut()}>
                  <LogOut class="mr-2 h-4 w-4" />
                  {$t('nav.signOut')}
                </Button>
              {:else}
                <Button variant="ghost" size="sm" onclick={() => switchAccount(account)}>
                  {$t('ui.account.profile.switchTo')}
                </Button>
              {/if}
            </div>
          {/each}
          <Button variant="outline" class="mt-4" onclick={() => addAccount()}>
            <Plus class="mr-2 h-4 w-4" />
            {$t('nav.addAccount')}
          </Button>
        </Card.Content>
      </Card.Root>

      <!-- Quick Links Card -->
      <Card.Root>
        <Card.Header>
          <Card.Title>{$t('ui.account.profile.quickLinks')}</Card.Title>
        </Card.Header>
        <Card.Content class="flex flex-col gap-1">
          {#if accountCapabilities.contacts}
            <button
              type="button"
              class="flex w-full items-center gap-3 px-3 py-2 text-left text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              onclick={() => navigate('/contacts')}
            >
              <BookUser class="h-4 w-4" />
              {$t('nav.contacts')}
            </button>
          {/if}
          {#if accountCapabilities.calendar}
            <button
              type="button"
              class="flex w-full items-center gap-3 px-3 py-2 text-left text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              onclick={() => navigate('/calendar')}
            >
              <CalendarIcon class="h-4 w-4" />
              {$t('nav.calendar')}
            </button>
          {/if}
          {#if accountCapabilities.calendar}
            <button
              type="button"
              class="flex w-full items-center gap-3 px-3 py-2 text-left text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              onclick={() => navigate('/tasks')}
            >
              <ListTodo class="h-4 w-4" />
              {$t('nav.tasks')}
            </button>
          {/if}
          <button
            type="button"
            class="flex w-full items-center gap-3 px-3 py-2 text-left text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            onclick={() => navigate('/mailbox/settings')}
          >
            <SettingsIcon class="h-4 w-4" />
            {$t('actions.settings')}
          </button>
        </Card.Content>
      </Card.Root>
    </div>
  </div>
{/if}
