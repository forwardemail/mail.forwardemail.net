<script lang="ts" module>
  import type { Component } from 'svelte';

  export type RowAction = {
    id: string;
    label: string;
    icon: Component<{ class?: string }>;
    run: () => void;
    disabled?: boolean;
    destructive?: boolean;
  };
</script>

<script lang="ts">
  // A row of actions that shows as many as it has room for as buttons and
  // keeps the rest in a "more" menu, which is not drawn when they all fit.
  // It takes the room its parent leaves it, so the parent decides its width.
  import { Button, type ButtonVariant } from '$lib/components/ui/button';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import MoreVertical from '@lucide/svelte/icons/more-vertical';
  import { fitCount, measured } from '../../utils/measured';

  let {
    actions,
    moreLabel,
    variant = 'ghost',
  }: { actions: RowAction[]; moreLabel: string; variant?: ButtonVariant } = $props();

  let room = $state(0);
  const shown = $derived(fitCount(room, actions.length));
  const inMenu = $derived(actions.slice(shown));
</script>

<div
  class="flex min-w-0 flex-1 basis-0 items-center justify-end gap-2"
  data-fe-action-row
  use:measured={(node) => (room = node.clientWidth)}
>
  {#each actions.slice(0, shown) as action (action.id)}
    {@const Icon = action.icon}
    <Button
      {variant}
      size="icon"
      class={`shrink-0 ${action.destructive ? 'text-destructive hover:text-destructive' : ''}`}
      disabled={action.disabled}
      aria-label={action.label}
      data-tooltip={action.label}
      data-tooltip-position="bottom"
      data-action={action.id}
      onclick={action.run}
    >
      <Icon class="h-4 w-4" />
    </Button>
  {/each}
  {#if inMenu.length}
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <Button
            {variant}
            size="icon"
            class="shrink-0"
            {...props}
            aria-label={moreLabel}
            data-tooltip={moreLabel}
            data-tooltip-position="bottom"
          >
            <MoreVertical class="h-4 w-4" />
          </Button>
        {/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" class="min-w-[200px]">
        {#each inMenu as action, index (action.id)}
          {@const Icon = action.icon}
          {#if action.destructive && index > 0}
            <DropdownMenu.Separator />
          {/if}
          <DropdownMenu.Item
            class={action.destructive ? 'text-destructive' : ''}
            disabled={action.disabled}
            data-action={action.id}
            onclick={action.run}
          >
            <Icon class="mr-2 h-4 w-4" />
            <span>{action.label}</span>
          </DropdownMenu.Item>
        {/each}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  {/if}
</div>
