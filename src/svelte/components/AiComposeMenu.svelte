<script lang="ts">
  /**
   * The AI Assistant in the message editor: a sparkles button (Ctrl+J) that
   * opens a small panel to draft from a prompt, rework what is written or
   * the selection, change its tone or translate it.
   *
   * Rendered only when the assistant's compose help is on for the account
   * the message is written from. In the rich editor the result is written
   * into the message as a proposal to keep or drop (AiReviewBar); in plain
   * text it is shown here. Either way nothing changes until it is accepted.
   */
  import { Button } from '$lib/components/ui/button';
  import { Textarea } from '$lib/components/ui/textarea';
  import * as Popover from '$lib/components/ui/popover';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import Mic from '@lucide/svelte/icons/mic';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import { onDestroy, untrack } from 'svelte';
  import { withFixedShortcut } from '../../stores/shortcutTooltips';
  import type { ComposeAi, ComposeContext } from '../../utils/ai/compose-session';
  import { aiConfigVersion, aiDestinationLabel, aiFeatureOn } from '../../utils/ai/config';
  import { markdownToPlain } from '../../utils/ai/format';
  import {
    COMPOSE_ACTIONS,
    COMPOSE_TONES,
    TRANSLATE_LANGUAGES,
    estimateTokens,
    type ComposeAction,
    type ComposeTone,
  } from '../../utils/ai/prompts';
  import { startDictation, voiceSupported, type Dictation } from '../../utils/ai/voice';
  import { t } from '../../utils/i18n';

  interface Props {
    account: string;
    session: ComposeAi;
    /** The message as it is now, or null while the editor is not ready. */
    read: () => ComposeContext | null;
  }

  let { account, session, read }: Props = $props();

  const ai = $derived(session.state);
  const panelOpen = $derived(session.panelOpen);

  const enabled = $derived.by(() => {
    void $aiConfigVersion;
    return aiFeatureOn(account, 'compose');
  });
  const canDictate = $derived.by(() => {
    void $aiConfigVersion;
    return voiceSupported() && aiFeatureOn(account, 'voice');
  });
  const destination = $derived.by(() => {
    void $aiConfigVersion;
    return enabled ? aiDestinationLabel(account) : '';
  });

  let prompt = $state('');
  let instruction = $state('');
  let context = $state.raw<ComposeContext | null>(null);
  let dictationError = $state('');
  let listening = $state(false);
  let dictation: Dictation | null = null;
  let promptEl = $state<HTMLTextAreaElement | null>(null);
  let anchor = $state<HTMLElement | null>(null);

  const selected = $derived(context?.snapshot.selection.text || '');
  const working = $derived(selected || context?.snapshot.own.text || '');
  const quoted = $derived(context?.isReply ? context.snapshot.quoted : '');
  const tokens = $derived(estimateTokens(`${working}${quoted}${prompt}`));
  const scope = $derived(
    selected
      ? $t('ui.cards.aiCompose.scopeSelection')
      : working
        ? $t('ui.cards.aiCompose.scopeOwn')
        : $t('ui.cards.aiCompose.scopeEmpty'),
  );
  const primary = $derived<ComposeAction>(selected ? 'rewrite' : quoted ? 'reply' : 'draft');
  const primaryLabel = $derived(
    primary === 'rewrite'
      ? $t('ui.aiPanels.composeMenu.rewriteSelection')
      : primary === 'reply'
        ? $t('ui.cards.aiCompose.writeReply')
        : $t('ui.cards.aiCompose.draft'),
  );
  const busy = $derived($ai.status === 'running');
  const inPanel = $derived($ai.where === 'panel' && $ai.status !== 'idle');

  const stopDictation = () => {
    dictation?.stop();
    dictation = null;
    listening = false;
  };

  // Opening reads the message once; closing stops dictation.
  $effect(() => {
    if ($panelOpen) {
      // (untracked: typing in the message must not run this again)
      context = untrack(read);
      dictationError = '';
      queueMicrotask(() => promptEl?.focus());
    } else {
      untrack(stopDictation);
    }
  });

  // The panel belongs to one account's assistant.
  $effect(() => {
    void account;
    if (!enabled) untrack(() => session.setPanelOpen(false));
  });

  onDestroy(stopDictation);

  const run = (action: ComposeAction, options: { tone?: ComposeTone; language?: string } = {}) => {
    if (busy) return;
    // Read again: the selection may have moved since the panel opened.
    context = read() || context;
    stopDictation();
    if (action === 'subject') session.setPanelOpen(false);
    void session.run(action, { prompt, ...options });
  };

  const submit = () => {
    if (primary === 'draft' && !prompt.trim()) return;
    if (primary === 'rewrite' && !prompt.trim()) return;
    run(primary);
  };

  const dictate = () => {
    if (listening) {
      dictation?.stop();
      return;
    }
    const before = prompt.trim();
    dictation = startDictation({
      onText: (heard) => {
        prompt = before ? `${before} ${heard}` : heard;
      },
      onEnd: (failure) => {
        listening = false;
        dictation = null;
        if (failure) dictationError = failure;
        promptEl?.focus();
      },
    });
    listening = dictation !== null;
  };

  const pick = (event: Event, apply: (value: string) => void) => {
    const select = event.currentTarget as HTMLSelectElement;
    const value = select.value;
    select.value = '';
    if (value) apply(value);
  };

  const adjust = (value: string) => {
    const text = value.trim();
    if (!text) return;
    instruction = '';
    void session.adjust(text);
  };

  const selectClass =
    'h-8 border border-input bg-background px-2 text-sm disabled:opacity-50 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';
</script>

{#if enabled}
  <div class="relative" bind:this={anchor}>
    <Tooltip.Root>
      <Tooltip.Trigger>
        <Button
          variant="ghost"
          size="icon"
          class={$panelOpen ? 'bg-accent' : ''}
          aria-label={$t('settingsNav.ai')}
          aria-haspopup="dialog"
          aria-expanded={$panelOpen}
          onclick={() => session.setPanelOpen(!$panelOpen)}
          data-testid="compose-ai"
        >
          <Sparkles class="h-4 w-4" />
        </Button>
      </Tooltip.Trigger>
      <Tooltip.Content><p>{$withFixedShortcut($t('settingsNav.ai'), 'ctrl+j')}</p></Tooltip.Content>
    </Tooltip.Root>
  </div>
  <Popover.Root open={$panelOpen} onOpenChange={(value) => session.setPanelOpen(value)}>
    <Popover.Content
      class="z-[10000] w-[26rem] max-w-[calc(100vw-1.5rem)] space-y-3"
      align="start"
      side="top"
      customAnchor={anchor}
      aria-label={$t('settingsNav.ai')}
      onInteractOutside={(event) => {
        // The button toggles the panel itself.
        if (anchor?.contains(event.target as globalThis.Node)) event.preventDefault();
      }}
      data-testid="compose-ai-panel"
    >
      <form
        class="space-y-2"
        onsubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <label class="text-sm font-medium" for="compose-ai-prompt">
          {primary === 'rewrite'
            ? $t('ui.aiPanels.composeMenu.promptRewrite')
            : primary === 'reply'
              ? $t('ui.cards.aiCompose.promptReply')
              : $t('ui.cards.aiCompose.promptMessage')}
        </label>
        <div class="flex items-start gap-2">
          <Textarea
            id="compose-ai-prompt"
            rows={2}
            class="min-h-0"
            placeholder={primary === 'rewrite'
              ? $t('ui.aiPanels.composeMenu.placeholderRewrite')
              : primary === 'reply'
                ? $t('ui.cards.aiCompose.placeholderReply')
                : $t('ui.cards.aiCompose.placeholderMessage')}
            bind:value={prompt}
            bind:ref={promptEl}
            disabled={busy}
            onkeydown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            data-testid="compose-ai-prompt"
          />
          {#if canDictate}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class={listening ? 'bg-accent text-destructive' : ''}
              aria-label={listening
                ? $t('ui.cards.aiCompose.stopDictating')
                : $t('ui.cards.aiCompose.dictate')}
              aria-pressed={listening}
              disabled={busy}
              onclick={dictate}
              data-testid="compose-ai-mic"
            >
              <Mic class="h-4 w-4" />
            </Button>
          {/if}
        </div>
        <div class="flex flex-wrap gap-2">
          <Button
            type="submit"
            size="sm"
            disabled={busy || (primary !== 'reply' && !prompt.trim())}
            data-testid="compose-ai-draft"
          >
            {primaryLabel}
          </Button>
          {#each COMPOSE_ACTIONS as action (action.id)}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || !working}
              onclick={() => run(action.id)}
              data-testid={`compose-ai-${action.id}`}
            >
              {$t(`ui.cards.aiCompose.actions.${action.id}`)}
            </Button>
          {/each}
          <select
            class={selectClass}
            aria-label={$t('ui.aiPanels.composeMenu.toneLabel')}
            disabled={busy || !working}
            onchange={(event) => pick(event, (tone) => run('tone', { tone: tone as ComposeTone }))}
            data-testid="compose-ai-tone"
          >
            <option value="">{$t('ui.aiPanels.composeMenu.toneOption')}</option>
            {#each COMPOSE_TONES as tone (tone.id)}
              <option value={tone.id}>{$t(`ui.aiPanels.tones.${tone.id}`)}</option>
            {/each}
          </select>
          <select
            class={selectClass}
            aria-label={$t('ui.aiPanels.composeMenu.translateLabel')}
            disabled={busy || !working}
            onchange={(event) => pick(event, (language) => run('translate', { language }))}
            data-testid="compose-ai-translate"
          >
            <option value="">{$t('ui.aiPanels.composeMenu.translateOption')}</option>
            {#each TRANSLATE_LANGUAGES as language (language)}
              <option value={language}>{language}</option>
            {/each}
          </select>
        </div>
        <p class="text-xs text-muted-foreground" data-testid="compose-ai-scope">
          {scope}
          {#if working || quoted}{$t('ui.aiPanels.composeMenu.tokens', {
              count: tokens.toLocaleString(),
              destination,
            })}{/if}
        </p>
      </form>

      {#if inPanel}
        {#if $ai.status === 'running' || $ai.output}
          <div
            class="max-h-48 overflow-y-auto whitespace-pre-wrap break-words border border-border bg-muted/30 p-2 text-sm"
            role="status"
            aria-live="polite"
            aria-busy={busy}
            data-testid="compose-ai-preview"
          >
            {$ai.output ? markdownToPlain($ai.output) : $t('ui.cards.aiCompose.writing')}
          </div>
        {/if}
        {#if $ai.status === 'running'}
          <Button
            size="sm"
            variant="outline"
            onclick={session.cancel}
            data-testid="compose-ai-cancel"
          >
            {$t('common.cancel')}
          </Button>
        {:else if $ai.status === 'review'}
          {#if $ai.cutOff}
            <p class="text-sm text-destructive" role="alert" data-testid="compose-ai-cut-off">
              {$t('ui.utils.ai.compose.cutOff')}
            </p>
          {/if}
          <div class="flex flex-wrap gap-2">
            <Button size="sm" onclick={session.accept} data-testid="compose-ai-accept">
              {$ai.rewrite ? $t('ui.cards.aiCompose.replace') : $t('ui.cards.aiCompose.insert')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onclick={session.discard}
              data-testid="compose-ai-discard"
            >
              {$t('ui.cards.aiCompose.discard')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onclick={session.retry}
              data-testid="compose-ai-retry"
            >
              {$t('common.tryAgain')}
            </Button>
          </div>
          <form
            class="flex gap-2"
            onsubmit={(event) => {
              event.preventDefault();
              adjust(instruction);
            }}
          >
            <label for="compose-ai-panel-adjust" class="sr-only">
              {$t('ui.aiPanels.composeMenu.whatToChange')}
            </label>
            <input
              id="compose-ai-panel-adjust"
              class="h-8 min-w-0 flex-1 border border-input bg-background px-2 text-sm"
              placeholder={$t('ui.aiPanels.composeMenu.adjustPlaceholder')}
              bind:value={instruction}
              data-testid="compose-ai-adjust"
            />
            <Button size="sm" variant="outline" type="submit">{$t('common.change')}</Button>
          </form>
        {/if}
      {/if}
      {#if inPanel && $ai.error}
        <p class="text-sm text-destructive" role="alert" data-testid="compose-ai-error">
          {$ai.error}
        </p>
      {/if}
      {#if dictationError}
        <p class="text-sm text-destructive" role="alert">{dictationError}</p>
      {/if}
    </Popover.Content>
  </Popover.Root>
{/if}
