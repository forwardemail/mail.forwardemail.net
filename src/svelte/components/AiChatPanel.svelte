<script lang="ts">
  /**
   * The AI Assistant's chat: a button in the corner of the mailbox that
   * opens a panel to ask about the mail of the account on screen
   * (stores/aiChatStore.ts). Rendered only when the chat is on for that
   * account.
   *
   * What the model writes is shown as text with a little formatting
   * (paragraphs, lists, bold), escaped before any of it is read
   * (utils/ai/format.ts). A number it cites, [2], links to the message it
   * came from; the messages an answer cites are listed under it. A change
   * it suggests is a card that does nothing until Confirm is pressed.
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
  import type { ChatFocus } from '../../utils/ai/chat';
  import { markdownToHtml } from '../../utils/ai/format';
  import type { ChatSource } from '../../utils/ai/tools';
  import { openNotificationTarget } from '../../utils/notification-open';
  import { aiChatRequest } from '../../stores/aiChatRequest';
  import { aiConfigVersion, aiFeatureOn, loadAiConfig } from '../../utils/ai/config';
  import { isLoopbackUrl } from '../../utils/ai/providers';
  import { startDictation, voiceSupported, type Dictation } from '../../utils/ai/voice';

  interface Props {
    account: string;
    /** The message open on screen, which "this email" refers to. */
    focus?: ChatFocus | null;
  }

  const { account, focus = null }: Props = $props();
  const { turns, streaming, activity, busy, error } = aiChatStore.state;
  const { setAccount, send, stop, clear, lock, confirmAction, cancelAction } = aiChatStore.actions;

  // The open message goes with the next question unless the user takes it off.
  let useFocus = $state(true);
  $effect(() => {
    void focus?.id;
    useFocus = true;
  });
  const focusShown = $derived(focus && useFocus ? focus : null);

  const SUGGEST_FOCUSED = [
    'Summarize this thread',
    'What does this email want from me?',
    'Find earlier messages about this',
  ];
  const SUGGEST = [
    'What needs a reply from me?',
    'Catch me up on unread mail',
    'Find invoices from last month',
  ];
  const suggestions = $derived(focusShown ? SUGGEST_FOCUSED : SUGGEST);

  const escape = (value: string) =>
    value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  /**
   * An answer as HTML: formatted by markdownToHtml, which escapes every
   * character first, with the numbers it cites turned into links to them.
   */
  const answerHtml = (content: string, sources: ChatSource[] | undefined, index: number) => {
    const known = new Map((sources || []).map((source) => [source.ref, source]));
    return markdownToHtml(content).replace(/\[(\d{1,3})\]/g, (whole, ref) => {
      const source = known.get(Number(ref));
      if (!source) return whole;
      const label = escape(`Open source ${ref}: ${source.subject || 'message'}`);
      return `<button type="button" class="fe-cite" data-turn="${index}" data-ref="${ref}" aria-label="${label}">${ref}</button>`;
    });
  };

  const openSource = (source: ChatSource) => {
    openNotificationTarget({ account, folder: source.folder, messageId: source.id });
  };

  const onLogClick = (event: MouseEvent) => {
    const cite = (event.target as HTMLElement | null)?.closest?.(
      'button.fe-cite',
    ) as HTMLElement | null;
    if (!cite) return;
    const turn = $turns[Number(cite.dataset.turn)];
    const source = turn?.sources?.find((item) => item.ref === Number(cite.dataset.ref));
    if (source) openSource(source);
  };

  const shortDate = (iso: string) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? ''
      : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  };

  const actionTitle = (action: { action: string; ids: string[]; folder?: string }) => {
    const count = `${action.ids.length} ${action.ids.length === 1 ? 'message' : 'messages'}`;
    if (action.action === 'archive') return `Archive ${count}`;
    if (action.action === 'move') return `Move ${count} to ${action.folder}`;
    return `Mark ${count} as read`;
  };

  const ask = (question: string) => {
    if (!question.trim() || $busy) return;
    void send(question, { focus: focusShown });
  };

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
    ask(question);
  };

  // Another part of the app (the reader's summary, Catch me up) asks a question here.
  $effect(() => {
    const request = $aiChatRequest;
    if (!request || !enabled) return;
    aiChatRequest.set(null);
    void show().then(() => ask(request.question));
  });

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

      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
      <div
        class="flex-1 space-y-3 overflow-y-auto px-3 py-3"
        role="log"
        aria-live="polite"
        aria-busy={$busy}
        onclick={onLogClick}
        bind:this={logEl}
        data-testid="ai-chat-log"
      >
        <p class="text-xs text-muted-foreground" data-testid="ai-chat-notice">
          Ask about the mail of {account} that is stored on this device. What the assistant reads to answer
          is sent to {destination}. It can search and read. It can suggest archiving, moving or
          marking messages as read, which happens only when you confirm; it cannot send or delete
          anything.
        </p>
        {#if !$turns.length && !$busy}
          <div class="flex flex-wrap gap-2" data-testid="ai-chat-suggestions">
            {#each suggestions as suggestion (suggestion)}
              <button
                type="button"
                class="border border-border bg-background px-3 py-1.5 text-left text-xs hover:bg-accent"
                onclick={() => ask(suggestion)}
              >
                {suggestion}
              </button>
            {/each}
          </div>
        {/if}
        {#each $turns as turn, index (index)}
          {#if turn.role === 'user'}
            <div
              class="ml-8 whitespace-pre-wrap break-words bg-primary px-3 py-2 text-sm text-primary-foreground"
              data-testid="ai-chat-user"
            >
              <span class="sr-only">You:</span>
              {turn.content}
            </div>
          {:else}
            <div class="mr-8 flex flex-col gap-2">
              <div
                class="fe-ai-answer break-words bg-muted px-3 py-2 text-sm"
                data-testid="ai-chat-assistant"
              >
                <span class="sr-only">Assistant:</span>
                {@html answerHtml(turn.content, turn.sources, index)}
              </div>
              {#if turn.sources?.length}
                <ul class="flex flex-col gap-1" aria-label="Sources" data-testid="ai-chat-sources">
                  {#each turn.sources as source (source.ref)}
                    <li>
                      <button
                        type="button"
                        class="flex w-full items-start gap-2 border border-border bg-background px-2 py-1.5 text-left hover:border-ring"
                        onclick={() => openSource(source)}
                        data-testid="ai-chat-source"
                      >
                        <span class="fe-cite shrink-0" aria-hidden="true">{source.ref}</span>
                        <span class="flex min-w-0 flex-col">
                          <span class="truncate text-xs font-medium">
                            {source.from || 'Unknown sender'}
                          </span>
                          <span class="truncate text-xs text-muted-foreground">
                            {source.subject || '(no subject)'}{source.date
                              ? ` · ${shortDate(source.date)}`
                              : ''}
                          </span>
                        </span>
                      </button>
                    </li>
                  {/each}
                </ul>
              {/if}
              {#each turn.actions || [] as action (action.key)}
                <section
                  class="flex flex-col gap-2 border border-border bg-background p-3 text-sm"
                  aria-label="Suggested change"
                  data-testid="ai-chat-action"
                >
                  <div class="font-medium">{actionTitle(action)}</div>
                  {#if action.reason}
                    <div class="text-xs text-muted-foreground">{action.reason}</div>
                  {/if}
                  <ul class="flex flex-col gap-0.5 text-xs text-muted-foreground">
                    {#each action.sample as item, sampleIndex (sampleIndex)}
                      <li class="truncate">{item.from}: {item.subject || '(no subject)'}</li>
                    {/each}
                    {#if action.ids.length > action.sample.length}
                      <li>and {action.ids.length - action.sample.length} more</li>
                    {/if}
                  </ul>
                  {#if action.status === 'pending'}
                    <div class="flex gap-2">
                      <Button
                        size="sm"
                        onclick={() => confirmAction(action.key)}
                        data-testid="ai-chat-action-confirm"
                      >
                        {actionTitle(action).split(' ')[0]}
                        {action.ids.length}
                      </Button>
                      <Button size="sm" variant="outline" onclick={() => cancelAction(action.key)}>
                        Cancel
                      </Button>
                    </div>
                    <div class="text-xs text-muted-foreground">
                      Nothing changes until you press the button.
                    </div>
                  {:else if action.status === 'running'}
                    <div class="text-xs text-muted-foreground" role="status">Working…</div>
                  {:else if action.status === 'cancelled'}
                    <div class="text-xs text-muted-foreground">Cancelled. Nothing was changed.</div>
                  {:else}
                    <div
                      class="text-xs {action.status === 'failed'
                        ? 'text-destructive'
                        : 'text-muted-foreground'}"
                      role="status"
                      data-testid="ai-chat-action-result"
                    >
                      {action.result}
                    </div>
                  {/if}
                </section>
              {/each}
            </div>
          {/if}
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

      {#if focusShown}
        <div class="flex items-center gap-2 border-t border-border px-2 pt-2 text-xs">
          <span
            class="inline-flex min-w-0 items-center gap-1 bg-muted px-2 py-1"
            data-testid="ai-chat-focus"
          >
            <span class="shrink-0 text-muted-foreground">About:</span>
            <span class="truncate">{focusShown.subject || '(no subject)'}</span>
            <button
              type="button"
              class="ml-1 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label="Do not ask about this message"
              onclick={() => (useFocus = false)}
            >
              <X class="h-3 w-3" />
            </button>
          </span>
        </div>
      {/if}
      <form
        class="flex items-end gap-2 border-t border-border p-2 {focusShown ? 'border-t-0' : ''}"
        onsubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Textarea
          rows={2}
          class="min-h-0 flex-1"
          placeholder={focusShown ? 'Ask about this message or your mail' : 'Ask about your mail'}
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

<style>
  .fe-ai-answer :global(p) {
    margin: 0 0 0.5rem;
  }
  .fe-ai-answer :global(p:last-child) {
    margin-bottom: 0;
  }
  .fe-ai-answer :global(ul),
  .fe-ai-answer :global(ol) {
    margin: 0 0 0.5rem;
    padding-left: 1.25rem;
  }
  .fe-ai-answer :global(ul) {
    list-style: disc;
  }
  .fe-ai-answer :global(ol) {
    list-style: decimal;
  }
  .fe-ai-answer :global(li p) {
    margin: 0;
  }
</style>
