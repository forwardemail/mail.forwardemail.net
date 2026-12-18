<script lang="ts">
  /**
   * The bar under the AI Assistant's proposal in the message: keep it, drop
   * it, ask again, or say what to change. Shown only while the rich editor
   * holds a proposal (utils/ai/ai-review.ts); placed just under it and kept
   * on screen while the message scrolls.
   */
  import type { Editor } from '@tiptap/core';
  import { Button } from '$lib/components/ui/button';
  import { tick } from 'svelte';
  import type { ComposeAi } from '../../utils/ai/compose-session';
  import { aiDestinationLabel } from '../../utils/ai/config';

  interface Props {
    session: ComposeAi;
    editor: Editor | null;
    account: string;
  }

  let { session, editor, account }: Props = $props();

  const ai = $derived(session.state);
  const shown = $derived($ai.where === 'editor' && $ai.status !== 'idle');
  const destination = $derived(shown ? aiDestinationLabel(account) : '');

  let bar = $state<HTMLElement | null>(null);
  let acceptButton = $state<HTMLButtonElement | null>(null);
  let instruction = $state('');
  let top = $state(0);
  let left = $state(0);
  let width = $state(480);

  const QUICK_REWRITE = ['Shorter still', 'Warmer', 'More formal'];
  const QUICK_NEW = ['Shorter', 'Warmer', 'More formal'];
  const quick = $derived($ai.rewrite ? QUICK_REWRITE : QUICK_NEW);

  const place = () => {
    if (!shown || !editor || !bar) return;
    const root = editor.view.dom as HTMLElement;
    const box = root.getBoundingClientRect();
    const proposal = root.querySelector('.fe-ai-new') as HTMLElement | null;
    const anchor = proposal?.getBoundingClientRect() ?? box;
    const height = bar.offsetHeight || 96;
    const margin = 8;
    width = Math.max(280, Math.min(box.width, window.innerWidth - margin * 2));
    left = Math.max(margin, Math.min(box.left, window.innerWidth - width - margin));
    // Under the proposal, kept inside the window and inside the editor's view.
    const below = anchor.bottom + margin;
    const limit = Math.min(window.innerHeight, box.bottom + height) - height - margin;
    top = Math.max(margin, Math.min(below, limit));
  };

  let frame = 0;
  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(place);
  };

  $effect(() => {
    // Each change of what is written moves the bar along with the proposal.
    void $ai.output;
    void $ai.status;
    if (shown) void tick().then(schedule);
  });

  $effect(() => {
    if (!shown) return;
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    return () => {
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      cancelAnimationFrame(frame);
    };
  });

  // Once the result is complete, Enter keeps it.
  $effect(() => {
    if ($ai.status === 'review' && acceptButton) {
      instruction = '';
      acceptButton.focus({ preventScroll: true });
    }
  });

  const adjust = (value: string) => {
    const text = value.trim();
    if (!text) return;
    instruction = '';
    void session.adjust(text);
  };

  const onKeydown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if ($ai.status === 'running') session.cancel();
    else session.discard();
  };
</script>

{#if shown}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    bind:this={bar}
    role="group"
    aria-label="AI Assistant: review the change. Nothing in the message changes until you keep it; Esc discards it."
    class="fixed z-[60] flex flex-col gap-2 border border-border bg-popover p-3 text-sm text-popover-foreground shadow-lg"
    style="top: {top}px; left: {left}px; width: {width}px"
    onkeydown={onKeydown}
    data-testid="compose-ai-review"
  >
    {#if $ai.status === 'running'}
      <div class="flex flex-wrap items-center gap-2" role="status" aria-live="polite">
        <span class="font-medium">{$ai.label}</span>
        <span class="text-muted-foreground">Writing…</span>
        <span class="flex-1"></span>
        <span class="text-xs text-muted-foreground">to {destination}</span>
        <Button
          size="sm"
          variant="outline"
          onclick={session.cancel}
          data-testid="compose-ai-cancel"
        >
          Stop
        </Button>
      </div>
    {:else if $ai.status === 'error'}
      <div class="flex flex-wrap items-center gap-2">
        <span class="flex-1 text-destructive" role="alert" data-testid="compose-ai-error">
          {$ai.error}
        </span>
        <Button size="sm" variant="outline" onclick={session.retry}>Try again</Button>
        <Button size="sm" variant="ghost" onclick={session.discard}>Dismiss</Button>
      </div>
    {:else}
      <div class="flex flex-wrap items-center gap-2">
        <span class="font-medium" data-testid="compose-ai-label">{$ai.label}</span>
        {#if $ai.rewrite}
          <span class="text-muted-foreground">
            {$ai.wordsBefore}
            {$ai.wordsBefore === 1 ? 'word' : 'words'} → {$ai.wordsAfter}
          </span>
        {/if}
        <span class="flex-1"></span>
        <Button
          size="sm"
          bind:ref={acceptButton}
          onclick={session.accept}
          data-testid="compose-ai-accept"
        >
          {$ai.rewrite ? 'Replace' : 'Insert'}
        </Button>
        <Button
          size="sm"
          variant="outline"
          onclick={session.discard}
          data-testid="compose-ai-discard"
        >
          Discard
        </Button>
        <Button size="sm" variant="outline" onclick={session.retry} data-testid="compose-ai-retry">
          Try again
        </Button>
      </div>
      <form
        class="flex flex-wrap items-center gap-2"
        onsubmit={(event) => {
          event.preventDefault();
          adjust(instruction);
        }}
      >
        <label for="compose-ai-adjust" class="text-muted-foreground">Change</label>
        <input
          id="compose-ai-adjust"
          class="h-8 min-w-0 flex-[1_1_12rem] border border-input bg-background px-2 text-sm"
          placeholder="e.g. keep the date, mention the attachment"
          bind:value={instruction}
          data-testid="compose-ai-adjust"
        />
        {#each quick as option (option)}
          <Button size="sm" variant="outline" type="button" onclick={() => adjust(option)}>
            {option}
          </Button>
        {/each}
      </form>
    {/if}
  </div>
{/if}
