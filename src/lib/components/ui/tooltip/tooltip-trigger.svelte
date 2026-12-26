<script lang="ts">
  import { Tooltip as TooltipPrimitive } from 'bits-ui';
  import type { FocusEventHandler } from 'svelte/elements';

  // The trigger is a button around what it describes, usually a button too.
  // That one is the Tab stop, and its focus shows the tooltip. A trigger with
  // nothing to focus inside takes tabindex={0}.
  let {
    ref = $bindable(null),
    tabindex = -1,
    children,
    ...restProps
  }: TooltipPrimitive.TriggerProps = $props();
</script>

<TooltipPrimitive.Trigger bind:ref data-slot="tooltip-trigger" {tabindex} {...restProps}>
  {#snippet child({ props: { onfocus, onblur, ...props } })}
    <button
      {...props}
      onfocusin={onfocus as FocusEventHandler<HTMLButtonElement>}
      onfocusout={onblur as FocusEventHandler<HTMLButtonElement>}
    >
      {@render children?.()}
    </button>
  {/snippet}
</TooltipPrimitive.Trigger>
