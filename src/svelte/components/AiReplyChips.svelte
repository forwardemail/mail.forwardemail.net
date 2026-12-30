<script lang="ts">
  /**
   * One-click starts for a reply, shown above an empty reply. They are the
   * same for every message, so showing them sends nothing; only the one
   * picked asks the model, which writes the reply into the message.
   */
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import type { ComposeAi } from '../../utils/ai/compose-session';
  import { REPLY_INTENTS } from '../../utils/ai/prompts';
  import { t } from '../../utils/i18n';

  interface Props {
    session: ComposeAi;
  }

  let { session }: Props = $props();

  const chip =
    'inline-flex h-8 items-center border border-border bg-background px-3 text-[length:calc(13px*var(--fe-text-scale,1))] font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50';
</script>

<div class="flex flex-col gap-1.5 px-4 pb-2" data-testid="compose-ai-reply-chips">
  <div class="flex items-center gap-1.5 text-xs text-muted-foreground">
    <Sparkles class="h-3.5 w-3.5" aria-hidden="true" />
    {$t('ui.aiPanels.replyChips.hint')}
  </div>
  <div
    class="flex flex-wrap gap-2"
    role="group"
    aria-label={$t('ui.aiPanels.replyChips.groupLabel')}
  >
    {#each REPLY_INTENTS as intent (intent.id)}
      <button
        type="button"
        class={chip}
        onclick={() => session.run('reply', { prompt: intent.prompt })}
        data-testid={`compose-ai-reply-${intent.id}`}
      >
        {$t(`ui.aiPanels.replyChips.intents.${intent.id}`)}
      </button>
    {/each}
    <button type="button" class={chip} onclick={() => session.setPanelOpen(true)}>
      {$t('ui.aiPanels.replyChips.somethingElse')}
    </button>
  </div>
</div>
