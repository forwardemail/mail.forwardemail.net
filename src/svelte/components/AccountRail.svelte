<script lang="ts">
  /**
   * Layout preview: the signed-in accounts as a column of avatars at the far
   * left of the mailbox, with + to add one under the last. It shares the
   * sidebar's surface and closes with it, so the two read as one panel.
   *
   * A click on another account switches to it. A click on the current one,
   * or a right-click on any, opens its menu: Profile, Settings and Sign out
   * for the current account, Switch for the others. Sign out only ever acts
   * on the current account (mailboxActions.signOut), so the others offer no
   * sign out of their own.
   *
   * The current account's menu also shows its storage, which the classic
   * layout keeps at the foot of the sidebar.
   *
   * With more than one account signed in, All inboxes comes first, above the
   * accounts (stores/unifiedInbox.ts).
   */
  import Inbox from '@lucide/svelte/icons/inbox';
  import LogOut from '@lucide/svelte/icons/log-out';
  import Mails from '@lucide/svelte/icons/mails';
  import Plus from '@lucide/svelte/icons/plus';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import User from '@lucide/svelte/icons/user';
  import ArrowRightLeft from '@lucide/svelte/icons/arrow-right-left';
  import { accountColor, accountInitials } from '../../utils/account-unread';
  import { accountServiceLabel, imapSettingsFor } from '../../backends/imap-account';
  import { Local } from '../../utils/storage';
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

  function openMenu(email: string, anchor: HTMLElement) {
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
  {#each accounts as account, index (account.email)}
    <!-- While All inboxes is open it is the one marked, not an account. -->
    {@const isCurrent = account.email === current && !unified?.open}
    {@const count = unread[account.email] || 0}
    {@const profile = profileOf(account.email)}
    <div class="fe-account-rail-item" data-current={isCurrent ? 'true' : undefined}>
      <button
        type="button"
        class="fe-account-avatar"
        style={`background:${accountColor(account.email)}`}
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
        oncontextmenu={(e) => handleContextMenu(account.email, e)}
      >
        {#if profile.photo}
          <img src={profile.photo} alt="" />
        {:else}
          {accountInitials(account.email, profile.name)}
        {/if}
      </button>
      {#if count > 0}
        <span class="fe-account-badge" aria-hidden="true">{badge(count)}</span>
      {/if}
    </div>
  {/each}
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
    style={`top:${menu.top}px;left:${menu.left}px`}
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
  </div>
{/if}
