<script lang="ts">
  /**
   * A button beside the subject that asks for a subject line from what the
   * message says, and the suggestion under it to use or dismiss.
   */
  import { Button } from '$lib/components/ui/button';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import type { ComposeAi } from '../../utils/ai/compose-session';

  interface Props {
    session: ComposeAi;
  }

  let { session }: Props = $props();
  const subject = $derived(session.subject);
  const open = $derived($subject.running || Boolean($subject.text) || Boolean($subject.error));
</script>

<Button
  variant="ghost"
  size="icon"
  class="shrink-0"
  aria-label="Suggest a subject"
  data-tooltip="Suggest a subject"
  disabled={$subject.running}
  onclick={session.suggestSubject}
  data-testid="compose-ai-suggest-subject"
>
  <Sparkles class="h-4 w-4" />
</Button>
{#if open}
  <div
    class="absolute right-0 top-full z-30 mt-1 flex w-[min(28rem,100%)] flex-col gap-2 border border-border bg-popover p-3 text-sm text-popover-foreground shadow-lg"
    role="status"
    aria-live="polite"
    data-testid="compose-ai-subject-suggestion"
  >
    {#if $subject.running}
      <span class="text-muted-foreground">Writing a subject…</span>
    {:else if $subject.error}
      <span class="text-destructive">{$subject.error}</span>
      <div class="flex gap-2">
        <Button size="sm" variant="ghost" onclick={session.dismissSubject}>Dismiss</Button>
      </div>
    {:else}
      <span class="font-medium" data-testid="compose-ai-subject-text">{$subject.text}</span>
      <div class="flex gap-2">
        <Button size="sm" onclick={session.useSubject} data-testid="compose-ai-subject-use">
          Use
        </Button>
        <Button size="sm" variant="outline" onclick={session.suggestSubject}>Try again</Button>
        <Button size="sm" variant="ghost" onclick={session.dismissSubject}>Dismiss</Button>
      </div>
    {/if}
  </div>
{/if}
