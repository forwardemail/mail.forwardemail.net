<script lang="ts">
  /**
   * The AI Assistant in the message editor: a sparkles button that opens a
   * small panel to draft from a prompt or to rework what is written.
   *
   * Rendered only when the assistant's compose help is on for the account
   * the message is written from. What the model writes streams into a
   * preview, as text, and reaches the message only when the user accepts
   * it. Closing the panel, or Cancel, stops the request.
   */
  import { Button } from '$lib/components/ui/button';
  import { Textarea } from '$lib/components/ui/textarea';
  import * as Popover from '$lib/components/ui/popover';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import Mic from '@lucide/svelte/icons/mic';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import { onDestroy, untrack } from 'svelte';
  import { withFixedShortcut } from '../../stores/shortcutTooltips';
  import { AiError, chat, isAiAbort } from '../../utils/ai/client';
  import type { ApplyTarget, EditorSnapshot } from '../../utils/ai/compose-edit';
  import { aiConfigVersion, aiEndpoint, aiFeatureOn, loadAiConfig } from '../../utils/ai/config';
  import {
    COMPOSE_ACTIONS,
    cleanOutput,
    composeMessages,
    estimateTokens,
    type ComposeAction,
  } from '../../utils/ai/prompts';
  import { startDictation, voiceSupported, type Dictation } from '../../utils/ai/voice';

  interface Context {
    snapshot: EditorSnapshot;
    subject: string;
    to: string[];
    isReply: boolean;
  }

  interface Props {
    account: string;
    open?: boolean;
    /** The message as it is now, or null while the editor is not ready. */
    read: () => Context | null;
    apply: (snapshot: EditorSnapshot, text: string, target: ApplyTarget) => 'replaced' | 'inserted';
    setSubject: (subject: string) => void;
    onToast?: (message: string, type?: string) => void;
  }

  let { account, open = $bindable(false), read, apply, setSubject, onToast }: Props = $props();

  const enabled = $derived.by(() => {
    void $aiConfigVersion;
    return aiFeatureOn(account, 'compose');
  });
  const canDictate = $derived.by(() => {
    void $aiConfigVersion;
    return voiceSupported() && aiFeatureOn(account, 'voice');
  });

  let prompt = $state('');
  let context = $state.raw<Context | null>(null);
  let running = $state<ComposeAction | null>(null);
  let finished = $state<ComposeAction | null>(null);
  let output = $state('');
  let error = $state('');
  let listening = $state(false);
  let controller: AbortController | null = null;
  let dictation: Dictation | null = null;
  let promptEl = $state<HTMLTextAreaElement | null>(null);
  let anchor = $state<HTMLElement | null>(null);

  const selected = $derived(context?.snapshot.selection.text || '');
  const working = $derived(selected || context?.snapshot.own.text || '');
  const quoted = $derived(context?.isReply ? context.snapshot.quoted : '');
  const tokens = $derived(estimateTokens(`${working}${quoted}${prompt}`));
  const scope = $derived(
    selected
      ? 'Works on the text you selected.'
      : working
        ? 'Works on what you wrote, not on the quoted message or your signature.'
        : 'Nothing is written yet.',
  );

  const stop = () => {
    controller?.abort();
    controller = null;
    dictation?.stop();
    dictation = null;
    listening = false;
  };

  const reset = () => {
    stop();
    running = null;
    finished = null;
    output = '';
    error = '';
  };

  // Opening reads the message once; closing stops whatever is running.
  $effect(() => {
    if (open) {
      // (untracked: typing in the message must not run this again)
      context = untrack(read);
      queueMicrotask(() => promptEl?.focus());
    } else {
      untrack(reset);
    }
  });

  // The panel belongs to one account's assistant.
  $effect(() => {
    void account;
    if (!enabled) open = false;
  });

  onDestroy(stop);

  const run = async (action: ComposeAction) => {
    if (running) return;
    // Read again: the selection may have moved since the panel opened.
    context = read() || context;
    if (!context) return;
    reset();
    const text = context.snapshot.selection.text || context.snapshot.own.text;
    const request = new AbortController();
    controller = request;
    running = action;
    try {
      const result = await chat(
        aiEndpoint(account),
        composeMessages({
          action,
          prompt,
          text,
          quoted: action === 'reply' ? context.snapshot.quoted : '',
          subject: context.subject,
          to: context.to,
          systemPrompt: loadAiConfig(account).systemPrompt,
        }),
        {
          signal: request.signal,
          onText: (piece) => {
            if (controller === request) output += piece;
          },
        },
      );
      if (controller !== request) return;
      output = cleanOutput(result.text, action);
      if (output) finished = action;
      else error = 'The model returned nothing. Try again, or try another model.';
    } catch (err) {
      if (controller !== request && !isAiAbort(err)) return;
      // Cancelled: what arrived so far stays in the preview, for the user to take or leave.
      if (isAiAbort(err)) {
        output = cleanOutput(output, action);
        if (output) finished = action;
      } else {
        error = err instanceof AiError ? err.message : 'Something went wrong. Try again.';
      }
    } finally {
      if (controller === request) controller = null;
      if (running === action) running = null;
    }
  };

  const cancel = () => {
    controller?.abort();
  };

  const accept = () => {
    if (!context || !finished || !output) return;
    if (finished === 'subject') {
      setSubject(output);
    } else {
      const rewrite = finished !== 'draft' && finished !== 'reply';
      const target: ApplyTarget = !rewrite
        ? 'insert'
        : context.snapshot.selection.text
          ? 'selection'
          : 'own';
      const result = apply(context.snapshot, output, target);
      if (rewrite && result === 'inserted') {
        onToast?.(
          'The message changed while the assistant was writing, so its text was added instead of replacing yours',
          'info',
        );
      }
    }
    open = false;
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
        if (failure) error = failure;
        promptEl?.focus();
      },
    });
    listening = dictation !== null;
  };

  const primary = $derived<ComposeAction>(quoted ? 'reply' : 'draft');
  const acceptLabel = $derived(
    finished === 'subject'
      ? 'Use as subject'
      : finished === 'draft' || finished === 'reply'
        ? 'Insert'
        : 'Replace',
  );
</script>

{#if enabled}
  <div class="relative" bind:this={anchor}>
    <Tooltip.Root>
      <Tooltip.Trigger>
        <Button
          variant="ghost"
          size="icon"
          class={open ? 'bg-accent' : ''}
          aria-label="AI Assistant"
          aria-haspopup="dialog"
          aria-expanded={open}
          onclick={() => (open = !open)}
          data-testid="compose-ai"
        >
          <Sparkles class="h-4 w-4" />
        </Button>
      </Tooltip.Trigger>
      <Tooltip.Content><p>{$withFixedShortcut('AI Assistant', 'ctrl+j')}</p></Tooltip.Content>
    </Tooltip.Root>
  </div>
  <Popover.Root bind:open>
    <Popover.Content
      class="z-[10000] w-[24rem] max-w-[calc(100vw-1.5rem)] space-y-3"
      align="start"
      side="top"
      customAnchor={anchor}
      aria-label="AI Assistant"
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
          if (prompt.trim() || primary === 'reply') void run(primary);
        }}
      >
        <label class="text-sm font-medium" for="compose-ai-prompt">
          {primary === 'reply' ? 'What should the reply say?' : 'What should the message say?'}
        </label>
        <div class="flex items-start gap-2">
          <Textarea
            id="compose-ai-prompt"
            rows={2}
            class="min-h-0"
            placeholder={primary === 'reply'
              ? 'Optional. For example: accept, and ask for the agenda'
              : 'For example: ask Sam to move the meeting to Thursday'}
            bind:value={prompt}
            bind:ref={promptEl}
            disabled={running !== null}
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
              aria-label={listening ? 'Stop dictating' : 'Dictate'}
              aria-pressed={listening}
              disabled={running !== null}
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
            disabled={running !== null || (primary === 'draft' && !prompt.trim())}
            data-testid="compose-ai-draft"
          >
            {primary === 'reply' ? 'Write reply' : 'Draft'}
          </Button>
          {#each COMPOSE_ACTIONS as action (action.id)}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={running !== null || !working}
              onclick={() => run(action.id)}
              data-testid={`compose-ai-${action.id}`}
            >
              {action.label}
            </Button>
          {/each}
        </div>
        <p class="text-xs text-muted-foreground" data-testid="compose-ai-scope">
          {scope}
          {#if working || quoted}About {tokens.toLocaleString()} tokens will be sent.{/if}
        </p>
      </form>

      {#if running || output}
        <div
          class="max-h-48 overflow-y-auto whitespace-pre-wrap break-words border border-border bg-muted/30 p-2 text-sm"
          role="status"
          aria-live="polite"
          aria-busy={running !== null}
          data-testid="compose-ai-preview"
        >
          {output || 'Writing\u2026'}
        </div>
      {/if}
      {#if error}
        <p class="text-sm text-destructive" role="alert" data-testid="compose-ai-error">{error}</p>
      {/if}
      {#if running}
        <Button size="sm" variant="outline" onclick={cancel} data-testid="compose-ai-cancel">
          Cancel
        </Button>
      {:else if finished && output}
        <div class="flex gap-2">
          <Button size="sm" onclick={accept} data-testid="compose-ai-accept">{acceptLabel}</Button>
          <Button size="sm" variant="ghost" onclick={reset} data-testid="compose-ai-discard">
            Discard
          </Button>
        </div>
      {/if}
    </Popover.Content>
  </Popover.Root>
{/if}
