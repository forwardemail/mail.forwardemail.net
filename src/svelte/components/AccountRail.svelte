<script lang="ts">
  /**
   * Layout preview: the signed-in accounts as a column of avatars at the far
   * left of the mailbox, with + to add one under the last. It shares the
   * sidebar's surface and closes with it, so the two read as one panel.
   *
   * A click on another account switches to it. A click on the current one,
   * or a right-click on any, opens its menu: Profile, Settings and Sign out
   * for the current account, Switch for the others, and on the web Open in
   * new tab for each (also a click with the middle button). Sign out only
   * ever acts
   * on the current account (mailboxActions.signOut), so the others offer no
   * sign out of their own.
   *
   * The accounts are dragged into any order (Alt with the arrow keys moves the
   * focused one, and the menu has Move up and Move down for touch), and the
   * menu picks the colour of the avatar.
   *
   * The current account's menu also shows its storage, which the classic
   * layout keeps at the foot of the sidebar.
   *
   * With more than one account signed in, All inboxes comes first, above the
   * accounts (stores/unifiedInbox.ts).
   */
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Inbox from '@lucide/svelte/icons/inbox';
  import LogOut from '@lucide/svelte/icons/log-out';
  import Mails from '@lucide/svelte/icons/mails';
  import Plus from '@lucide/svelte/icons/plus';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import User from '@lucide/svelte/icons/user';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import ArrowRightLeft from '@lucide/svelte/icons/arrow-right-left';
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import Bell from '@lucide/svelte/icons/bell';
  import BellOff from '@lucide/svelte/icons/bell-off';
  import { accountColor, moveBy, placeBefore } from '../../stores/accountLook';
  import { reorderAccounts } from '../../stores/mailboxActions';
  import { inkOn } from '../../utils/account-colors';
  import { accountInitials } from '../../utils/account-unread';
  import AccountColorPicker from './AccountColorPicker.svelte';
  import { accountServiceLabel, imapSettingsFor } from '../../backends/imap-account';
  import { Local } from '../../utils/storage';
  import { isTauri } from '../../utils/platform.js';
  import { openTargetInNewTab } from '../../utils/notification-open';
  import { loadNotificationRules, setAccountMuted } from '../../utils/notification-rules';
  import { shareNotificationPreview } from '../../utils/notification-manager.js';
  import { withShortcut } from '../../stores/shortcutTooltips';
  import { t } from '../../utils/i18n';

  interface Props {
    accounts: { email: string }[];
    current: string;
    unread: Record<string, number>;
    /** The current account's profile name and picture, live from Profile. */
    currentName?: string;
    currentPhoto?: string;
    /**
     * The current account's storage, when the server reports a quota. href is
     * the billing page, left out in App Store and Google Play builds.
     */
    storage?: { used: string; total: string; percent: number; href?: string };
    /** '' when the macOS traffic lights sit over the top of the rail. */
    dragRegion?: string;
    /** All inboxes: its unread count and whether it is the list on screen. */
    unified?: { unread: number; open: boolean };
    onUnified?: () => void;
    onSwitch: (email: string) => void;
    /**
     * On a page other than the mailbox: a click on the current account goes
     * to its inbox, and its menu opens with a right-click. Left out in the
     * mailbox, where the click opens the menu.
     */
    onCurrent?: () => void;
    onAdd: () => void;
    onSignOut: () => void;
    onProfile: () => void;
    onSettings: () => void;
  }

  let {
    accounts,
    current,
    unread,
    currentName = '',
    currentPhoto = '',
    storage = undefined,
    dragRegion = undefined,
    unified = undefined,
    onUnified = undefined,
    onSwitch,
    onCurrent = undefined,
    onAdd,
    onSignOut,
    onProfile,
    onSettings,
  }: Props = $props();

  let menu: { email: string; top: number; left: number } | null = $state(null);
  let menuHeight = $state(0);
  let listEl: HTMLElement | null = $state(null);

  // The account on screen is in view, also when it was reached by a key.
  $effect(() => {
    void accounts.length;
    listEl
      ?.querySelector(`[data-account="${CSS.escape(current)}"]`)
      ?.scrollIntoView?.({ block: 'nearest' });
  });

  // Every account keeps its own profile name and picture (settingsStore
  // profile_name_<email>, profile_image_<email>). The current account's come
  // in as props so an edit on the Profile page shows here at once.
  function profileOf(email: string): { name: string; photo: string } {
    if (email === current) return { name: currentName, photo: currentPhoto };
    const key = email.toLowerCase();
    return {
      name: Local.get(`profile_name_${key}`) || '',
      photo: Local.get(`profile_image_${key}`) || '',
    };
  }

  function badge(count: number): string {
    return count > 99 ? '99+' : String(count);
  }

  function describe(email: string): string {
    const parts = [email];
    const count = unread[email] || 0;
    if (count > 0) parts.push($t('sidebar.unreadCount', { count }));
    if (imapSettingsFor(email)) parts.push(accountServiceLabel(email));
    if (email === current && onCurrent) parts.push($t('ui.mail.accountRail.openInbox'));
    return parts.join(' · ');
  }

  // New mail of a muted account neither notifies nor shows a banner (the
  // same list as Settings, Notifications). Read when a menu opens.
  let muted = $state<string[]>([]);
  const toggleMuted = (email: string) => {
    const rules = setAccountMuted(email, !muted.includes(email.toLowerCase()));
    muted = rules.mutedAccounts;
    // (what draws push alerts with no page open is told too)
    shareNotificationPreview();
  };

  function openMenu(email: string, anchor: HTMLElement) {
    muted = loadNotificationRules().mutedAccounts;
    const rect = anchor.getBoundingClientRect();
    menu = { email, top: rect.top, left: rect.right + 8 };
  }

  function closeMenu() {
    menu = null;
  }

  function choose(action: () => void) {
    closeMenu();
    action();
  }

  // The account's inbox in a browser tab of its own. The apps have no tabs.
  const canOpenTabs = !isTauri;
  const openInNewTab = (email: string) => openTargetInNewTab({ account: email, folder: 'INBOX' });

  function handleClick(email: string, event: MouseEvent) {
    // macOS sends Control-click as contextmenu and then a click.
    if (event.ctrlKey) return;
    if (email !== current) onSwitch(email);
    // All inboxes is on screen: the avatar of the account underneath closes
    // it and shows that account's own inbox.
    else if (unified?.open) onUnified?.();
    else if (onCurrent) onCurrent();
    else openMenu(email, event.currentTarget as HTMLElement);
  }

  // ── The order ──
  const emails = $derived(accounts.map((account) => account.email));
  let dragging = $state('');
  let dropAt = $state<{ email: string; after: boolean } | null>(null);
  const DRAG_TYPE = 'application/x-fe-account';

  function dragStart(email: string, event: DragEvent) {
    if (!event.dataTransfer) return;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(DRAG_TYPE, email);
    closeMenu();
    dragging = email;
  }

  function dragOver(email: string, event: DragEvent) {
    if (!dragging) return;
    event.preventDefault();
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    dropAt = { email, after: event.clientY > box.top + box.height / 2 };
  }

  function drop(event: DragEvent) {
    if (!dragging) return;
    event.preventDefault();
    if (dropAt) {
      const next = dropAt.after ? (emails[emails.indexOf(dropAt.email) + 1] ?? null) : dropAt.email;
      if (next !== dragging) reorderAccounts(placeBefore(emails, dragging, next));
    }
    dragEnd();
  }

  function dragEnd() {
    dragging = '';
    dropAt = null;
  }

  function moveKey(email: string, event: KeyboardEvent) {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    event.stopPropagation();
    reorderAccounts(moveBy(emails, email, event.key === 'ArrowUp' ? -1 : 1));
  }

  function handleContextMenu(email: string, event: MouseEvent) {
    event.preventDefault();
    openMenu(email, event.currentTarget as HTMLElement);
  }
</script>

<svelte:window
  onkeydown={(e) => {
    if (menu && e.key === 'Escape') closeMenu();
  }}
/>

<nav class="fe-account-rail" aria-label={$t('nav.accounts')} data-testid="account-rail">
  {#if dragRegion !== undefined}
    <div class="fe-account-rail-strip" data-tauri-drag-region></div>
  {/if}
  {#if unified}
    {@const label =
      unified.unread > 0
        ? $t('ui.mail.accountRail.allInboxesUnread', { count: unified.unread })
        : $t('unified.title')}
    <div class="fe-account-rail-item" data-current={unified.open ? 'true' : undefined}>
      <button
        type="button"
        class="fe-account-unified"
        aria-label={label}
        aria-pressed={unified.open}
        data-tooltip={label}
        data-tooltip-position="right"
        data-testid="account-rail-unified"
        onclick={() => onUnified?.()}
      >
        <Mails class="h-5 w-5" />
      </button>
      {#if unified.unread > 0}
        <span class="fe-account-badge" aria-hidden="true" data-testid="account-rail-unified-badge">
          {badge(unified.unread)}
        </span>
      {/if}
    </div>
  {/if}
  <!-- With more than fit, the accounts scroll between All inboxes and +. -->
  <div class="fe-account-rail-list" bind:this={listEl} data-testid="account-rail-list">
    {#each accounts as account, index (account.email)}
      <!-- While All inboxes is open it is the one marked, not an account. -->
      {@const isCurrent = account.email === current && !unified?.open}
      {@const count = unread[account.email] || 0}
      {@const profile = profileOf(account.email)}
      <div
        class="fe-account-rail-item"
        class:fe-account-dragging={dragging === account.email}
        data-current={isCurrent ? 'true' : undefined}
        data-drop={dropAt?.email === account.email && dragging !== account.email
          ? dropAt.after
            ? 'after'
            : 'before'
          : undefined}
        role="presentation"
        ondragover={(e) => dragOver(account.email, e)}
        ondrop={drop}
      >
        <button
          type="button"
          class="fe-account-avatar"
          style={`background:${$accountColor(account.email)};color:${inkOn($accountColor(account.email))}`}
          draggable={accounts.length > 1 ? 'true' : undefined}
          aria-keyshortcuts={accounts.length > 1 ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
          ondragstart={(e) => dragStart(account.email, e)}
          ondragend={dragEnd}
          onkeydown={(e) => moveKey(account.email, e)}
          aria-label={describe(account.email)}
          aria-current={isCurrent ? 'true' : undefined}
          aria-haspopup={isCurrent && !onCurrent ? 'menu' : undefined}
          data-tooltip={index < 9
            ? $withShortcut(describe(account.email), `account-${index + 1}`)
            : describe(account.email)}
          data-tooltip-position="right"
          data-testid="account-rail-avatar"
          data-account={account.email}
          onclick={(e) => handleClick(account.email, e)}
          onauxclick={(e) => {
            if (e.button !== 1 || !canOpenTabs) return;
            e.preventDefault();
            openInNewTab(account.email);
          }}
          oncontextmenu={(e) => handleContextMenu(account.email, e)}
        >
          {#if profile.photo}
            <img src={profile.photo} alt="" draggable="false" />
          {:else}
            {accountInitials(account.email, profile.name)}
          {/if}
        </button>
        {#if count > 0}
          <span class="fe-account-badge" aria-hidden="true">{badge(count)}</span>
        {/if}
      </div>
    {/each}
  </div>
  <button
    type="button"
    class="fe-account-add"
    aria-label={$t('nav.addAccount')}
    data-tooltip={$t('nav.addAccount')}
    data-tooltip-position="right"
    data-testid="account-rail-add"
    onclick={onAdd}
  >
    <Plus class="h-4.5 w-4.5" />
  </button>
</nav>

{#if menu}
  {@const chosen = menu.email}
  <div
    class="fixed inset-0 z-40"
    role="presentation"
    onclick={closeMenu}
    oncontextmenu={(e) => {
      e.preventDefault();
      closeMenu();
    }}
  ></div>
  <div
    class="fe-account-rail-menu"
    role="menu"
    aria-label={menu.email}
    bind:offsetHeight={menuHeight}
    style={`top:${Math.max(8, Math.min(menu.top, window.innerHeight - menuHeight - 8))}px;left:${menu.left}px`}
    data-testid="account-rail-menu"
  >
    <div class="fe-account-rail-menu-head">
      <span class="truncate">{menu.email}</span>
      <small>{accountServiceLabel(menu.email)}</small>
    </div>
    {#if menu.email === current && storage}
      <svelte:element
        this={storage.href ? 'a' : 'div'}
        href={storage.href}
        target={storage.href ? '_blank' : undefined}
        rel={storage.href ? 'noopener noreferrer' : undefined}
        class="fe-account-rail-storage"
        data-nearly-full={storage.percent > 90 ? 'true' : undefined}
        data-testid="account-rail-storage"
        role={storage.href ? 'menuitem' : undefined}
      >
        <span class="fe-account-rail-storage-line">
          <span>{$t('sidebar.storage')}</span>
          <span>
            {$t('ui.settings.storage.usedOfTotal', { used: storage.used, total: storage.total })}
          </span>
        </span>
        <span
          class="fe-account-rail-storage-bar"
          role="meter"
          aria-label={$t('nav.storageUsed')}
          aria-valuenow={storage.percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span style={`width:${storage.percent}%`}></span>
        </span>
      </svelte:element>
    {/if}
    {#if menu.email === current}
      {#if onCurrent}
        <button
          type="button"
          role="menuitem"
          data-testid="account-rail-inbox"
          onclick={() => choose(onCurrent)}
        >
          <Inbox class="h-4 w-4" />
          <span>{$t('nav.inbox')}</span>
        </button>
      {/if}
      <button type="button" role="menuitem" onclick={() => choose(onProfile)}>
        <User class="h-4 w-4" />
        <span>{$t('nav.profile')}</span>
      </button>
      <button type="button" role="menuitem" onclick={() => choose(onSettings)}>
        <SettingsIcon class="h-4 w-4" />
        <span>{$t('nav.accountSettings')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        class="fe-account-rail-menu-danger"
        data-testid="account-rail-sign-out"
        onclick={() => choose(onSignOut)}
      >
        <LogOut class="h-4 w-4" />
        <span>{$t('nav.signOut')}</span>
      </button>
    {:else}
      {@const email = menu.email}
      <button type="button" role="menuitem" onclick={() => choose(() => onSwitch(email))}>
        <ArrowRightLeft class="h-4 w-4" />
        <span>{$t('nav.switchToAccount')}</span>
      </button>
    {/if}
    {#if canOpenTabs}
      <button
        type="button"
        role="menuitem"
        data-testid="account-rail-new-tab"
        onclick={() => {
          // (read before the menu, which it depends on, is gone)
          const email = chosen;
          choose(() => openInNewTab(email));
        }}
      >
        <ExternalLink class="h-4 w-4" />
        <span>{$t('actions.openInNewTab')}</span>
      </button>
    {/if}
    <button
      type="button"
      role="menuitem"
      data-testid="account-rail-mute"
      aria-pressed={muted.includes(chosen.toLowerCase())}
      onclick={() => toggleMuted(chosen)}
    >
      {#if muted.includes(chosen.toLowerCase())}
        <Bell class="h-4 w-4" />
        <span>{$t('ui.cards.newMail.unmute')}</span>
      {:else}
        <BellOff class="h-4 w-4" />
        <span>{$t('ui.cards.newMail.mute')}</span>
      {/if}
    </button>
    {#if accounts.length > 1}
      {#each [-1, 1] as const as by (by)}
        {@const next = moveBy(emails, chosen, by)}
        {#if next !== emails}
          <button
            type="button"
            role="menuitem"
            data-testid={by < 0 ? 'account-rail-up' : 'account-rail-down'}
            onclick={() => {
              // (read before the menu, which it depends on, is gone)
              const order = next;
              choose(() => reorderAccounts(order));
            }}
          >
            {#if by < 0}<ArrowUp class="h-4 w-4" />{:else}<ArrowDown class="h-4 w-4" />{/if}
            <span>{by < 0 ? $t('ui.cards.filters.moveUp') : $t('ui.cards.filters.moveDown')}</span>
          </button>
        {/if}
      {/each}
    {/if}
    <AccountColorPicker email={chosen} />
  </div>
{/if}
