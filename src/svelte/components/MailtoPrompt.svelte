<script>
  import { Button } from '$lib/components/ui/button';
  import Mail from '@lucide/svelte/icons/mail';
  import X from '@lucide/svelte/icons/x';
  import { t } from '../../utils/i18n';
  import {
    shouldShowMailtoPrompt,
    registerAsMailtoHandler,
    markPromptShown,
  } from '../../utils/mailto-handler.js';

  /** @type {string} Current user account email */
  let { account = '' } = $props();

  let visible = $state(false);
  /** @type {string | null} */
  let instructionMessage = $state(null);

  // Use $effect so the timer is cleaned up on account change (re-runs when account changes)
  $effect(() => {
    const currentAccount = account;
    visible = false;
    instructionMessage = null;
    if (shouldShowMailtoPrompt(currentAccount)) {
      const timer = setTimeout(() => {
        visible = true;
      }, 2000);
      return () => clearTimeout(timer);
    }
  });

  async function handleSetDefault() {
    const result = await registerAsMailtoHandler();

    if (result.method === 'open_mail_settings' || (result.success === false && result.message)) {
      // What is left to do, or why it failed: show it inline, don't dismiss yet
      instructionMessage = result.message || null;
      markPromptShown(account);
    } else {
      markPromptShown(account);
      visible = false;
    }
  }

  function handleDismiss() {
    markPromptShown(account);
    visible = false;
    instructionMessage = null;
  }
</script>

{#if visible}
  <div
    class="fe-bottom-overlay fixed bottom-4 left-1/2 z-50 w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 transform"
    role="alert"
    aria-live="polite"
  >
    <div class="flex flex-col gap-2 rounded-lg border border-border bg-card px-4 py-3 shadow-lg">
      <div class="flex items-center gap-3">
        <Mail class="h-5 w-5 shrink-0 text-fg-link" />
        <p class="min-w-0 flex-1 text-sm">{$t('ui.cards.mailtoPrompt.question')}</p>
        <div class="flex shrink-0 gap-2">
          <Button size="sm" onclick={handleSetDefault}>
            {$t('ui.cards.mailtoPrompt.setDefault')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onclick={handleDismiss}
            aria-label={$t('ui.cards.mailtoPrompt.dismiss')}
          >
            <X class="h-4 w-4" />
          </Button>
        </div>
      </div>
      {#if instructionMessage}
        <p class="text-xs text-muted-foreground">{instructionMessage}</p>
      {/if}
    </div>
  </div>
{/if}
