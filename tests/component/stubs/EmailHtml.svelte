<script lang="ts">
  // Stands in for the email frame: the body in the page, where a test can read it.
  let { html = '', plainText = false, text = '' } = $props();
</script>

<div data-testid="email-html">{plainText ? text : html}</div>
