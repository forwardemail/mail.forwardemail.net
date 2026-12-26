<script lang="ts">
  /**
   * Chooses the language of the interface. Two shapes of the same choice:
   * `icon` is a button that opens a menu (the app rail and the classic top
   * bar, next to the theme button), `select` is a labelled drop-down (Settings
   * and the sign-in page, which a phone can reach). Each language is listed in
   * its own name, so it can be found by someone who cannot read the current one.
   */
  import Check from '@lucide/svelte/icons/check';
  import Languages from '@lucide/svelte/icons/languages';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import { AUTO_LANGUAGE, AVAILABLE_LOCALES, LOCALE_NAMES, i18n, t } from '../../utils/i18n';
  import { localSettingsVersion, setSettingValue } from '../../stores/settingsStore';

  interface Props {
    variant?: 'icon' | 'select';
    /** Classes for the button (`icon`) or the drop-down (`select`). */
    class?: string;
    tooltipPosition?: string;
    /** The side of the button the menu opens on. */
    side?: 'top' | 'bottom' | 'left' | 'right';
    testId?: string;
  }

  let {
    variant = 'icon',
    class: className = '',
    tooltipPosition = 'left',
    side = 'left',
    testId = 'language-picker',
  }: Props = $props();

  // Read again when any setting is saved: the choice can also change in
  // Settings while the rail's menu is on screen.
  const choice = $derived(($localSettingsVersion as unknown, i18n.getLanguage()));

  const choose = async (value: string) => {
    await setSettingValue('language', value);
    await i18n.setLanguage(value);
  };
</script>

{#if variant === 'select'}
  <select
    class={className}
    aria-label={$t('language.label')}
    data-testid={testId}
    value={choice}
    onchange={(event) => choose(event.currentTarget.value)}
  >
    <option value={AUTO_LANGUAGE}>{$t('language.auto')}</option>
    {#each AVAILABLE_LOCALES as code (code)}
      <option value={code} lang={code}>{LOCALE_NAMES[code]}</option>
    {/each}
  </select>
{:else}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger>
      {#snippet child({ props })}
        <button
          type="button"
          class={className}
          aria-label={$t('language.label')}
          data-tooltip={$t('language.label')}
          data-tooltip-position={tooltipPosition}
          data-testid={testId}
          {...props}
        >
          <Languages class="h-4.5 w-4.5" />
        </button>
      {/snippet}
    </DropdownMenu.Trigger>
    <DropdownMenu.Content
      {side}
      align="end"
      class="z-[10000] min-w-[220px] max-h-[min(420px,70vh)] overflow-y-auto"
      data-testid="{testId}-menu"
    >
      <DropdownMenu.Item onclick={() => choose(AUTO_LANGUAGE)} data-language={AUTO_LANGUAGE}>
        <span class="flex-1">{$t('language.auto')}</span>
        {#if choice === AUTO_LANGUAGE}<Check class="h-4 w-4 shrink-0" />{/if}
      </DropdownMenu.Item>
      <DropdownMenu.Separator />
      {#each AVAILABLE_LOCALES as code (code)}
        <DropdownMenu.Item onclick={() => choose(code)} data-language={code} lang={code}>
          <span class="flex-1">{LOCALE_NAMES[code]}</span>
          {#if choice === code}<Check class="h-4 w-4 shrink-0" />{/if}
        </DropdownMenu.Item>
      {/each}
    </DropdownMenu.Content>
  </DropdownMenu.Root>
{/if}
