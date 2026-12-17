<script lang="ts">
  /**
   * The AI Assistant's chat: a button in the corner of the mailbox that
   * opens a panel to ask about the mail of the account on screen
   * (stores/aiChatStore.ts). Rendered only when the chat is on for that
   * account.
   *
   * Everything the model writes is shown as plain text.
   */
  import { Button } from '$lib/components/ui/button';
  import { Textarea } from '$lib/components/ui/textarea';
  import Mic from '@lucide/svelte/icons/mic';
  import Send from '@lucide/svelte/icons/send';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import Square from '@lucide/svelte/icons/square';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import X from '@lucide/svelte/icons/x';
  import { onDestroy, onMount, tick } from 'svelte';
  import { aiChatStore } from '../../stores/aiChatStore';
  import { aiConfigVersion, aiFeatureOn, loadAiConfig } from '../../utils/ai/config';
  import { isLoopbackUrl } from '../../utils/ai/providers';
  import { startDictation, voiceSupported, type Dictation } from '../../utils/ai/voice';

  interface Props {
    account: string;
  }

  const { account }: Props = $props();
  const { turns, streaming, activity, busy, error } = aiChatStore.state;
  const { setAccount, send, stop, clear, lock } = aiChatStore.actions;

  const enabled = $derived.by(() => {
    void $aiConfigVersion;
    return aiFeatureOn(account, 'chat');
  });
  const canDictate = $derived.by(() => {
    void $aiConfigVersion;
    return voiceSupported() && aiFeatureOn(account, 'voice');
  });
  const destination = $derived.by(() => {
    void $aiConfigVersion;
    const { baseUrl } = loadAiConfig(account);
    if (isLoopbackUrl(baseUrl)) return 'the model on this computer';
    try {
      return new URL(baseUrl).host;
    } catch {
      return 'your AI provider';
    }
  });

  let open = $state(false);
  let draft = $state('');
  let listening = $state(false);
  let dictation: Dictation | null = null;
  let inputEl = $state<HTMLTextAreaElement | null>(null);
  let buttonEl = $state<HTMLButtonElement | null>(null);
  let logEl = $state<HTMLElement | null>(null);

  // The conversation follows the account; with the chat off there is none.
  $effect(() => {
    setAccount(enabled ? account : '');
    if (!enabled) open = false;
  });

  // Keep the newest text in view.
  $effect(() => {
    void $turns;
    void $streaming;
    void $activity;
    if (open) tick().then(() => logEl?.scrollTo({ top: logEl.scrollHeight }));
  });

  const onLocked = () => {
    lock();
    open = false;
  };

  onMount(() => {
    window.addEventListener('fe:vault-locked', onLocked);
    return () => window.removeEventListener('fe:vault-locked', onLocked);
  });

  onDestroy(() => {
    dictation?.stop();
    stop();
  });

  const show = async () => {
    open = true;
    await tick();
    inputEl?.focus();
  };

  const hide = async () => {
    open = false;
    dictation?.stop();
    await tick();
    buttonEl?.focus();
  };

  const submit = () => {
    const question = draft.trim();
    if (!question || $busy) return;
    draft = '';
    void send(question);
  };

  const dictate = () => {
    if (listening) {
      dictation?.stop();
      return;
    }
    const before = draft.trim();
    dictation = startDictation({
      // The words go in the box to be read and sent by hand.
      onText: (heard) => {
        draft = before ? `${before} ${heard}` : heard;
      },
      onEnd: () => {
        listening = false;
        dictation = null;
        inputEl?.focus();
      },
    });
    listening = dictation !== null;
  };
</script>

{#if enabled}
  {#if !open}
    <!-- bottom-24: clear of the corner where toasts appear, and of the phone's tab bar -->
    <button
      type="button"
      class="fixed right-4 bottom-24 z-40 inline-flex h-12 w-12 items-center justify-center border border-border bg-primary text-primary-foreground shadow-lg hover:opacity-90 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      aria-label="Open the AI Assistant chat"
      aria-haspopup="dialog"
      data-tooltip="AI Assistant"
      bind:this={buttonEl}
      onclick={show}
      data-testid="ai-chat-button"
    >
      <Sparkles class="h-5 w-5" />
    </button>
  {:else}
    <div
      class="fixed right-0 bottom-0 z-[60] flex h-[min(36rem,100dvh)] w-full flex-col border border-border bg-background shadow-xl md:right-4 md:bottom-4 md:h-[min(36rem,calc(100dvh-2rem))] md:w-[26rem]"
      role="dialog"
      aria-label="AI Assistant chat"
      tabindex="-1"
      onkeydown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          void hide();
        }
      }}
      data-testid="ai-chat-panel"
    >
      <header class="flex items-center gap-2 border-b border-border px-3 py-2">
        <Sparkles class="h-4 w-4 shrink-0" />
        <div class="min-w-0 flex-1">
          <div class="text-sm font-medium">AI Assistant</div>
          <div class="truncate text-xs text-muted-foreground">{account}</div>
        </div>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Clear the conversation"
          disabled={!$turns.length && !$busy}
          onclick={() => {
            clear();
            // (the button is disabled now, and would take the focus with it)
            inputEl?.focus();
          }}
          data-testid="ai-chat-clear"
        >
          <Trash2 class="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Close the chat"
          onclick={hide}
          data-testid="ai-chat-close"
        >
          <X class="h-4 w-4" />
        </Button>
      </header>

      <div
        class="flex-1 space-y-3 overflow-y-auto px-3 py-3"
        role="log"
        aria-live="polite"
        aria-busy={$busy}
        bind:this={logEl}
        data-testid="ai-chat-log"
      >
        <p class="text-xs text-muted-foreground" data-testid="ai-chat-notice">
          Ask about the mail of {account} that is stored on this device. What the assistant reads to answer
          is sent to {destination}. It can search and read; it cannot send, move or delete anything.
        </p>
        {#each $turns as turn, index (index)}
          <div
            class="whitespace-pre-wrap break-words px-3 py-2 text-sm {turn.role === 'user'
              ? 'ml-8 bg-primary text-primary-foreground'
              : 'mr-8 bg-muted'}"
            data-testid={`ai-chat-${turn.role}`}
          >
            <span class="sr-only">{turn.role === 'user' ? 'You:' : 'Assistant:'}</span>
            {turn.content}
          </div>
        {/each}
        {#if $busy}
          {#each $activity as step, index (index)}
            <p class="text-xs text-muted-foreground" data-testid="ai-chat-activity">{step}</p>
          {/each}
          <div
            class="mr-8 whitespace-pre-wrap break-words bg-muted px-3 py-2 text-sm"
            data-testid="ai-chat-streaming"
          >
            {$streaming || 'Thinking\u2026'}
          </div>
        {/if}
        {#if $error}
          <p class="text-sm text-destructive" role="alert" data-testid="ai-chat-error">{$error}</p>
        {/if}
      </div>

      <form
        class="flex items-end gap-2 border-t border-border p-2"
        onsubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Textarea
          rows={2}
          class="min-h-0 flex-1"
          placeholder="Ask about your mail"
          aria-label="Message to the assistant"
          bind:value={draft}
          bind:ref={inputEl}
          onkeydown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
          data-testid="ai-chat-input"
        />
        {#if canDictate}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            class={listening ? 'bg-accent text-destructive' : ''}
            aria-label={listening ? 'Stop dictating' : 'Dictate'}
            aria-pressed={listening}
            onclick={dictate}
            data-testid="ai-chat-mic"
          >
            <Mic class="h-4 w-4" />
          </Button>
        {/if}
        {#if $busy}
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Stop"
            onclick={stop}
            data-testid="ai-chat-stop"
          >
            <Square class="h-4 w-4" />
          </Button>
        {:else}
          <Button
            type="submit"
            size="icon"
            aria-label="Send"
            disabled={!draft.trim()}
            data-testid="ai-chat-send"
          >
            <Send class="h-4 w-4" />
          </Button>
        {/if}
      </form>
    </div>
  {/if}
{/if}
