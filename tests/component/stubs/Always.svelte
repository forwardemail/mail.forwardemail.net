<script lang="ts">
  // Stand-in for the parts of a popover: always open, without the placement
  // that jsdom takes a minute to work out.
  let { children } = $props();
</script>

{@render children?.()}
