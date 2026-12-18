<script lang="ts">
  /**
   * Layout preview: the mailbox's two rails on every other page (Calendar,
   * Tasks, Contacts, Settings, Profile), so the accounts stay at the left and the
   * sections at the right wherever the user is. The mailbox draws its own,
   * joined to its sidebar; this is mounted once (main.ts) and shows on the
   * pages named in `route`.
   *
   * A click on another account switches to it and stays on the page; a click
   * on the current one goes to its inbox. All inboxes is a list of mail, so a
   * click on it goes to the mailbox.
   */
  import { onMount } from 'svelte';
  import type { Readable } from 'svelte/store';
  import AccountRail from './AccountRail.svelte';
  import AppRail from './AppRail.svelte';
  import { layoutPreviewEnabled } from '../../stores/layoutPreview';
  import {
    accounts,
    addAccount,
    currentAccount,
    DRAWER_MAX_WIDTH,
    signOut,
    switchAccount,
  } from '../../stores/mailboxActions';
  import { folders } from '../../stores/folderStore';
  import {
    effectiveTheme,
    profileImage,
    profileName,
    setSettingValue,
  } from '../../stores/settingsStore';
  import {
    openUnified,
    unifiedAccounts,
    unifiedAvailable,
    unifiedOpen,
  } from '../../stores/unifiedInbox';
  import { cachedInboxUnread } from '../../utils/account-unread';
  import { unifiedUnread } from '../../utils/unified-inbox';
  import { isLockEnabled, isVaultConfigured } from '../../utils/crypto-store.js';
  import { Local } from '../../utils/storage';
  import { titlebarOverlay } from '../../utils/titlebar';

  type Section = 'calendar' | 'tasks' | 'contacts' | 'settings' | 'profile';

  interface Props {
    /** The page on screen, as main.ts names its routes. */
    route: Readable<string>;
    navigate: (path: string) => void;
    applyTheme: (theme: string) => void;
  }

  let { route, navigate, applyTheme }: Props = $props();

  const SECTIONS: Section[] = ['calendar', 'tasks', 'contacts', 'settings', 'profile'];
  const section = $derived(SECTIONS.find((name) => name === $route));

  // Above the drawer breakpoint only, as in the mailbox: narrower pages use
  // their phone layout, with its back button and bottom bar.
  let wide = $state(false);
  let isDarkMode = $state(false);
  let lockVisible = $state(false);
  onMount(() => {
    const query = window.matchMedia(`(min-width: ${DRAWER_MAX_WIDTH + 1}px)`);
    const refresh = () => {
      wide = query.matches;
      isDarkMode = document.body.classList.contains('dark-mode');
      lockVisible = isLockEnabled() && isVaultConfigured();
    };
    refresh();
    query.addEventListener('change', refresh);
    globalThis.addEventListener('fe:lock-state-changed', refresh);
    const stopTheme = effectiveTheme.subscribe(refresh);
    return () => {
      query.removeEventListener('change', refresh);
      globalThis.removeEventListener('fe:lock-state-changed', refresh);
      stopTheme();
    };
  });

  const shown = $derived(Boolean(section) && wide && $layoutPreviewEnabled && $currentAccount);
  // The pages make room for the rails only while they show (layout-preview.css).
  $effect(() => {
    document.documentElement.toggleAttribute('data-fe-page-rails', Boolean(shown));
  });

  // Inbox unread per account, as the mailbox's rail counts it: the account on
  // screen from its live folders, the others from their cached folder rows.
  let otherUnread: Record<string, number> = $state({});
  const inboxUnread = $derived.by(() => {
    const inbox = (($folders || []) as { path?: string; count?: number }[]).find(
      (f) => f.path?.toUpperCase?.() === 'INBOX',
    );
    return typeof inbox?.count === 'number' ? inbox.count : 0;
  });
  const unread = $derived(
    $currentAccount ? { ...otherUnread, [$currentAccount]: inboxUnread } : otherUnread,
  );
  $effect(() => {
    if (!shown) return;
    const others = (($accounts || []) as { email?: string }[])
      .map((a) => a?.email || '')
      .filter((email) => email && email !== $currentAccount);
    if (!others.length) {
      otherUnread = {};
      return;
    }
    let cancelled = false;
    const refresh = () => {
      cachedInboxUnread(others)
        .then((counts) => {
          if (!cancelled) otherUnread = counts;
        })
        .catch(() => {});
    };
    refresh();
    const timer = setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  });

  const toggleTheme = async () => {
    const next = isDarkMode ? 'light' : 'dark';
    applyTheme(next);
    isDarkMode = next === 'dark';
    try {
      await setSettingValue('theme', next, { account: $currentAccount || Local.get('email') });
    } catch {
      // The theme is already applied here; the saved copy catches up later.
    }
  };

  const dragRegion = $derived($titlebarOverlay ? '' : undefined);
</script>

{#if shown && section}
  <div class="fe-page-rails" data-testid="page-rails">
    <AccountRail
      accounts={$accounts}
      current={$currentAccount}
      {unread}
      currentName={$profileName}
      currentPhoto={$profileImage}
      {dragRegion}
      unified={$unifiedAvailable
        ? { unread: unifiedUnread(unread, $unifiedAccounts), open: $unifiedOpen }
        : undefined}
      onUnified={() => {
        openUnified();
        navigate('/mailbox');
      }}
      onSwitch={(email) => void switchAccount(email, { stay: true })}
      onCurrent={() => navigate('/mailbox')}
      onAdd={() => addAccount()}
      onSignOut={() => void signOut()}
      onProfile={() => navigate('/mailbox/profile')}
      onSettings={() => navigate('/mailbox/settings')}
    />
    <AppRail
      current={section}
      {navigate}
      {isDarkMode}
      onToggleTheme={toggleTheme}
      {lockVisible}
      {dragRegion}
    />
  </div>
{/if}
