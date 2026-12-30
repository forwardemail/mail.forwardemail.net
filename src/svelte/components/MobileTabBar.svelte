<script lang="ts">
  import Inbox from '@lucide/svelte/icons/inbox';
  import Search from '@lucide/svelte/icons/search';
  import Pencil from '@lucide/svelte/icons/pencil';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import { t } from '../../utils/i18n';

  interface Props {
    inboxUnseenCount?: number;
    activeTab?: 'inbox' | 'search' | 'compose' | 'settings';
    onInbox?: () => void;
    onSearch?: () => void;
    onCompose?: () => void;
    onSettings?: () => void;
  }

  let {
    inboxUnseenCount = 0,
    activeTab = 'inbox',
    onInbox,
    onSearch,
    onCompose,
    onSettings,
  }: Props = $props();
</script>

<nav
  class="fe-mobile-tabbar fixed bottom-0 left-0 right-0 z-50 flex items-stretch border-t border-border bg-background md:hidden"
  aria-label={$t('nav.mainNavigation')}
>
  <button
    type="button"
    class="fe-mobile-tab"
    class:fe-mobile-tab-active={activeTab === 'inbox'}
    data-testid="mobile-tab-inbox"
    aria-label={$t('nav.inbox')}
    aria-current={activeTab === 'inbox' ? 'page' : undefined}
    onclick={onInbox}
  >
    <span class="fe-mobile-tab-icon">
      <Inbox class="h-5 w-5" />
      {#if inboxUnseenCount > 0}
        <span
          class="fe-mobile-tab-badge"
          aria-label={$t('sidebar.unreadCount', { count: inboxUnseenCount })}
        >
          {inboxUnseenCount > 99 ? '99+' : inboxUnseenCount}
        </span>
      {/if}
    </span>
    <span class="fe-mobile-tab-label">{$t('nav.inbox')}</span>
  </button>

  <button
    type="button"
    class="fe-mobile-tab"
    class:fe-mobile-tab-active={activeTab === 'search'}
    data-testid="mobile-tab-search"
    aria-label={$t('nav.search')}
    aria-current={activeTab === 'search' ? 'page' : undefined}
    onclick={onSearch}
  >
    <span class="fe-mobile-tab-icon">
      <Search class="h-5 w-5" />
    </span>
    <span class="fe-mobile-tab-label">{$t('nav.search')}</span>
  </button>

  <button
    type="button"
    class="fe-mobile-tab"
    class:fe-mobile-tab-active={activeTab === 'compose'}
    data-testid="mobile-tab-compose"
    aria-label={$t('actions.compose')}
    onclick={onCompose}
  >
    <span class="fe-mobile-tab-icon">
      <Pencil class="h-5 w-5" />
    </span>
    <span class="fe-mobile-tab-label">{$t('actions.compose')}</span>
  </button>

  <button
    type="button"
    class="fe-mobile-tab"
    class:fe-mobile-tab-active={activeTab === 'settings'}
    data-testid="mobile-tab-settings"
    aria-label={$t('actions.settings')}
    aria-current={activeTab === 'settings' ? 'page' : undefined}
    onclick={onSettings}
  >
    <span class="fe-mobile-tab-icon">
      <SettingsIcon class="h-5 w-5" />
    </span>
    <span class="fe-mobile-tab-label">{$t('actions.settings')}</span>
  </button>
</nav>

<style>
  .fe-mobile-tabbar {
    /* Android: WebView is padded natively, so no extra inset needed.
     * iOS: env() provides the home indicator inset. */
    padding-bottom: env(safe-area-inset-bottom, 0px);
    height: calc(56px + env(safe-area-inset-bottom, 0px));
  }

  .fe-mobile-tab {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    padding: 6px 0;
    color: var(--muted-foreground);
    background: transparent;
    border: none;
    cursor: pointer;
    transition: color 0.15s;
    -webkit-tap-highlight-color: transparent;
    min-height: 48px;
  }

  .fe-mobile-tab:active {
    opacity: 0.7;
  }

  .fe-mobile-tab-active {
    color: var(--primary);
  }

  .fe-mobile-tab-icon {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .fe-mobile-tab-badge {
    position: absolute;
    top: -6px;
    right: -10px;
    min-width: 18px;
    height: 18px;
    padding: 0 4px;
    border-radius: 9px;
    /* Reference the runtime tokens directly. The `--color-*` names come from
     * `@theme inline` and are not runtime custom properties, so they cannot be
     * used here. The tokens hold complete colour values, so they must not be
     * wrapped in hsl(). */
    background: var(--destructive);
    color: var(--destructive-foreground);
    font-size: calc(11px * var(--fe-text-scale, 1));
    font-weight: 600;
    line-height: 18px;
    text-align: center;
  }

  .fe-mobile-tab-label {
    font-size: calc(11px * var(--fe-text-scale, 1));
    font-weight: 500;
    line-height: 1;
  }
</style>
