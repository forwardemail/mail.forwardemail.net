<script lang="ts" module>
  import type { Component } from 'svelte';

  export type ChoiceChipOption = {
    value: string;
    label: string;
    icon?: Component<{ class?: string }>;
    // Extra attributes for the chip's label, such as data-layout-option.
    attrs?: Record<string, string>;
  };
</script>

<script lang="ts">
  import { cn } from '$lib/utils.js';

  let {
    name,
    options,
    value = $bindable(),
    onchange,
    disabled = false,
    label,
    class: className,
  }: {
    name: string;
    options: ChoiceChipOption[];
    value: string;
    onchange?: (value: string) => void;
    disabled?: boolean;
    label?: string;
    class?: string;
  } = $props();
</script>

<!--
  One segmented control: a shaded track with the chosen option raised on it.
  Real radio inputs sit inside each segment, so arrow keys, screen readers,
  the terminal client and selectors like input[name="theme"][value="dark"]
  keep working. The input is hidden with opacity rather than sr-only, because
  the terminal client drops sr-only elements entirely.
-->
<div
  role="radiogroup"
  aria-label={label}
  class={cn(
    'choice-chips inline-flex w-fit max-w-full flex-wrap gap-0.5 rounded-lg p-0.5',
    className,
  )}
  data-slot="choice-chips"
>
  {#each options as option (option.value)}
    {@const Icon = option.icon}
    <label
      {...option.attrs}
      data-slot="choice-chip"
      class={cn(
        'choice-chip relative inline-flex cursor-pointer select-none items-center gap-1.5 rounded-md px-3 py-1 text-sm transition-[background-color,color,box-shadow]',
        'has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50',
        'has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50',
      )}
    >
      <input
        type="radio"
        {name}
        value={option.value}
        checked={value === option.value}
        {disabled}
        onchange={() => {
          // Set the bound value first so the parent's save handler reads it.
          value = option.value;
          onchange?.(option.value);
        }}
        class="choice-chip-input absolute inset-0 m-0 cursor-pointer appearance-none opacity-0"
      />
      {#if Icon}
        <Icon class="h-4 w-4 shrink-0" />
      {/if}
      <span>{option.label}</span>
    </label>
  {/each}
</div>

<style>
  /* Light: a grey track with a white segment. Dark: the darkest step for the
   * track and the lightest for the segment, so the choice still lifts. */
  .choice-chips {
    background: var(--surface-sunken, var(--color-muted));
    box-shadow: inset 0 0 0 1px var(--border-default, transparent);
  }

  .choice-chip {
    color: var(--fg-secondary, inherit);
  }

  .choice-chip:hover {
    color: var(--fg-primary, inherit);
  }

  .choice-chip:has(:checked) {
    background: var(--surface-overlay, var(--color-background));
    color: var(--fg-primary, inherit);
    font-weight: 600;
    box-shadow:
      0 1px 2px rgb(7 11 22 / 0.14),
      0 0 0 1px var(--border-default, transparent);
  }
</style>
