<script lang="ts">
  /**
   * Layout preview: the column at the far right of the mailbox, and of every
   * other page (PageRails). The app's sections at the top (SectionSwitcher),
   * and the language, the theme, the AI Assistant's button and Lock at the
   * bottom, where the account menu used to hold them.
   */
  import Lock from '@lucide/svelte/icons/lock';
  import Moon from '@lucide/svelte/icons/moon';
  import Sun from '@lucide/svelte/icons/sun';
  import SectionSwitcher from './SectionSwitcher.svelte';
  import LanguagePicker from './LanguagePicker.svelte';
  import AiLauncher from './AiLauncher.svelte';
  import { t } from '../../utils/i18n';

  interface Props {
    /** The section on screen. */
    current?: 'mail' | 'calendar' | 'tasks' | 'contacts' | 'settings' | 'profile';
    navigate: (path: string) => void;
    isDarkMode: boolean;
    onToggleTheme: () => void;
    /** Lock is offered only once App Lock is set up. */
    lockVisible: boolean;
    /** '' when the window is dragged by the top of the rail (macOS overlay title bar). */
    dragRegion?: string;
  }

  let {
    current = 'mail',
    navigate,
    isDarkMode,
    onToggleTheme,
    lockVisible,
    dragRegion = undefined,
  }: Props = $props();
</script>

<aside class="fe-app-rail" data-testid="app-rail" data-tauri-drag-region={dragRegion}>
  <SectionSwitcher {current} {navigate} />
  <div class="fe-app-rail-foot">
    <LanguagePicker testId="app-rail-language" />
    <button
      type="button"
      aria-label={isDarkMode ? $t('nav.lightMode') : $t('nav.darkMode')}
      data-tooltip={isDarkMode ? $t('nav.lightMode') : $t('nav.darkMode')}
      data-tooltip-position="left"
      data-testid="app-rail-theme"
      onclick={onToggleTheme}
    >
      {#if isDarkMode}
        <Sun class="h-4.5 w-4.5" />
      {:else}
        <Moon class="h-4.5 w-4.5" />
      {/if}
    </button>
    <AiLauncher placement="rail" />
    {#if lockVisible}
      <button
        type="button"
        aria-label={$t('nav.lockApp')}
        data-tooltip={$t('nav.lockApp')}
        data-tooltip-position="left"
        onclick={() => window.dispatchEvent(new CustomEvent('fe:lock-app'))}
      >
        <Lock class="h-4.5 w-4.5" />
      </button>
    {/if}
  </div>
</aside>
