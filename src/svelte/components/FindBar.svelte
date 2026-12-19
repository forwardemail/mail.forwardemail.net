<script lang="ts">
  import { tick } from 'svelte';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import X from '@lucide/svelte/icons/x';
  import {
    closeFind,
    findFocusRequests,
    findState,
    setFindQuery,
    stepFind,
  } from '../../utils/find-in-message';
  import { portal } from '../../utils/portal';
  import { t } from '../../utils/i18n';

  // Find in message. One bar for the window, shown over the top right of
  // the reader while a search is open.
  let input: HTMLInputElement | null = $state(null);
  let typing: ReturnType<typeof setTimeout> | null = null;

  // Each Ctrl+F puts the cursor in the box and selects what is there. Only
  // whether the bar is open is read here: reading $findState itself would run
  // this again on every new query or count, selecting the text being typed so
  // the next letter replaced it.
  const isOpen = $derived($findState.open);
  $effect(() => {
    if (!$findFocusRequests || !isOpen) return;
    void tick().then(() => {
      input?.focus();
      input?.select();
    });
  });

  const onInput = (event: Event) => {
    const value = (event.currentTarget as HTMLInputElement).value;
    if (typing) clearTimeout(typing);
    // A long email is searched again on each letter; wait for a pause.
    typing = setTimeout(() => setFindQuery(value), 120);
  };

  const onKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      stepFind(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeFind();
    }
  };

  const count = $derived(
    !$findState.query
      ? ''
      : $findState.total === 0
        ? $t('ui.mail.findBar.noMatches')
        : $t('ui.mail.findBar.position', {
            current: $findState.current + 1,
            total: $findState.total,
          }),
  );
</script>

{#if $findState.open}
  <div
    use:portal
    class="fixed right-4 top-14 z-[120] flex items-center gap-1 border border-border bg-popover p-1.5 shadow-lg"
    role="search"
    data-testid="find-bar"
  >
    <input
      bind:this={input}
      type="text"
      class="h-8 w-52 border border-input bg-background px-2 text-sm outline-none focus:border-ring"
      placeholder={$t('ui.mail.findBar.placeholder')}
      aria-label={$t('ui.mail.findBar.placeholder')}
      value={$findState.query}
      oninput={onInput}
      onkeydown={onKeydown}
      data-testid="find-input"
    />
    <span
      class="min-w-[4.5rem] px-1 text-center text-xs text-muted-foreground"
      aria-live="polite"
      data-testid="find-count"
    >
      {count}
    </span>
    <button
      type="button"
      class="inline-flex h-8 w-8 items-center justify-center hover:bg-accent disabled:opacity-40"
      aria-label={$t('ui.mail.findBar.previous')}
      disabled={!$findState.total}
      onclick={() => stepFind(-1)}
    >
      <ChevronUp class="h-4 w-4" />
    </button>
    <button
      type="button"
      class="inline-flex h-8 w-8 items-center justify-center hover:bg-accent disabled:opacity-40"
      aria-label={$t('ui.mail.findBar.next')}
      disabled={!$findState.total}
      onclick={() => stepFind(1)}
    >
      <ChevronDown class="h-4 w-4" />
    </button>
    <button
      type="button"
      class="inline-flex h-8 w-8 items-center justify-center hover:bg-accent"
      aria-label={$t('ui.mail.findBar.close')}
      onclick={closeFind}
    >
      <X class="h-4 w-4" />
    </button>
  </div>
{/if}
