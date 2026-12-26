<script lang="ts">
  /**
   * The AI Assistant's button: round and blue, always in the same place. In
   * the desktop look it sits in the right-hand rail, right under the theme
   * button; everywhere else it floats in the bottom right corner. Pressing it
   * opens the assistant's panel, or minimises it again; the conversation is
   * kept either way. Shown only once the chat is on for the account. In a
   * window too low for all of the rail the foot is cut off, so it floats.
   */
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import { MediaQuery } from 'svelte/reactivity';
  import { aiDock } from '../../stores/aiDock';
  import { t } from '../../utils/i18n';

  interface Props {
    placement: 'rail' | 'floating';
  }

  const { placement }: Props = $props();
  const { open, enabled, railButtons } = aiDock.state;

  const tall = new MediaQuery('min-height: 440px', true);
  const shown = $derived(placement === 'floating' || tall.current);

  $effect(() => {
    if (placement !== 'rail' || !shown) return undefined;
    railButtons.update((count) => count + 1);
    return () => railButtons.update((count) => count - 1);
  });

  const label = $derived($open ? $t('ui.aiDock.minimize') : $t('ui.cards.aiChat.open'));
</script>

{#if $enabled && shown}
  <button
    type="button"
    class="fe-ai-launcher"
    data-placement={placement}
    aria-label={label}
    aria-haspopup="dialog"
    aria-expanded={$open}
    data-tooltip={$t('settingsNav.ai')}
    data-tooltip-position="left"
    onclick={aiDock.actions.toggle}
    data-testid="ai-chat-button"
  >
    <Sparkles class="h-5 w-5" />
  </button>
{/if}
