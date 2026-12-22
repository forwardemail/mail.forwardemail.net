<script lang="ts">
  /**
   * The AI summary of the open conversation, under its subject: a few
   * points, each linked to the message it comes from, and what it asks of
   * the reader, with Add to calendar when it gives a date.
   *
   * Asked for only when the user presses Summarize; a summary already made
   * this session for the same conversation is shown again without asking
   * (utils/ai/summary.ts). Text from the model is shown as text.
   */
  import { Button } from '$lib/components/ui/button';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import X from '@lucide/svelte/icons/x';
  import { onDestroy } from 'svelte';
  import { mailboxReader } from '../../stores/aiChatStore';
  import { calendarDraft } from '../../stores/calendarDraft';
  import { AiError, isAiAbort } from '../../utils/ai/client';
  import { aiDestinationLabel, aiEndpoint, loadAiConfig } from '../../utils/ai/config';
  import {
    cachedSummary,
    summarizeThread,
    summaryKey,
    type ThreadSummary,
  } from '../../utils/ai/summary';
  import type { ChatSource } from '../../utils/ai/tools';
  import { openNotificationTarget } from '../../utils/notification-open';
  import { i18n, t } from '../../utils/i18n';

  interface Props {
    account: string;
    messageId: string;
    subject: string;
    /** Changes when the conversation gets a new message, so a new summary is made. */
    version: string;
    open: boolean;
    onClose: () => void;
    onReply: () => void;
    replyLabel: string;
    navigate: (path: string) => void;
  }

  let {
    account,
    messageId,
    subject,
    version,
    open,
    onClose,
    onReply,
    replyLabel,
    navigate,
  }: Props = $props();

  let summary = $state.raw<ThreadSummary | null>(null);
  let error = $state('');
  let running = $state(false);
  // Stopped by the user before it finished.
  let stopped = $state(false);
  let controller: AbortController | null = null;

  const key = $derived(summaryKey(account, messageId, version));

  const run = async () => {
    controller?.abort();
    const request = new AbortController();
    controller = request;
    running = true;
    stopped = false;
    error = '';
    summary = null;
    try {
      const result = await summarizeThread({
        account,
        id: messageId,
        endpoint: aiEndpoint(account),
        reader: mailboxReader,
        systemPrompt: loadAiConfig(account).systemPrompt,
        signal: request.signal,
        key,
      });
      if (controller !== request) return;
      summary = result;
    } catch (err) {
      if (controller !== request || isAiAbort(err)) return;
      error = err instanceof AiError ? err.message : i18n.t('ui.aiPanels.summary.failed');
    } finally {
      if (controller === request) {
        controller = null;
        running = false;
      }
    }
  };

  const stop = () => {
    controller?.abort();
    controller = null;
    running = false;
    stopped = true;
  };

  // A summary belongs to one conversation: another one, or Hide, stops it.
  $effect(() => {
    void key;
    if (!open) {
      controller?.abort();
      controller = null;
      running = false;
      return;
    }
    const known = cachedSummary(key);
    if (known) {
      controller?.abort();
      summary = known;
      error = '';
      running = false;
    } else {
      void run();
    }
  });

  onDestroy(() => controller?.abort());

  const openSource = (source: ChatSource) =>
    openNotificationTarget({ account, folder: source.folder, messageId: source.id });

  const dueText = (due: string) => {
    const date = new Date(due);
    if (Number.isNaN(date.getTime())) return due;
    const hasTime = !/T00:00(:00)?$/.test(due);
    return date.toLocaleString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      ...(hasTime ? { hour: 'numeric', minute: '2-digit' } : {}),
    });
  };

  const addToCalendar = (text: string, due: string) => {
    calendarDraft.set({
      title: text.slice(0, 200),
      start: due,
      description: subject
        ? i18n.t('ui.aiPanels.summary.fromEmail', { subject: subject.slice(0, 200) })
        : '',
      at: Date.now(),
    });
    navigate('/calendar');
  };
</script>

{#if open}
  <section
    class="mb-3 flex flex-col gap-3 border border-border bg-background p-4 text-sm"
    aria-label={$t('ui.aiPanels.summary.label')}
    data-testid="ai-summary"
  >
    <div class="flex items-center gap-2">
      <Sparkles class="h-4 w-4 shrink-0 text-fg-link" aria-hidden="true" />
      <h2 class="text-sm font-semibold">
        {$t('ui.aiPanels.summary.title')}{#if summary && summary.count > 1}
          <span class="font-normal text-muted-foreground">
            · {$t('ui.aiPanels.summary.messages', { count: summary.count })}
          </span>{/if}
      </h2>
      <span class="flex-1"></span>
      <span class="hidden text-xs text-muted-foreground sm:inline">
        {aiDestinationLabel(account)}
      </span>
      <Button
        variant="ghost"
        size="icon"
        class="h-7 w-7"
        aria-label={$t('ui.aiPanels.summary.hide')}
        onclick={onClose}
        data-testid="ai-summary-close"
      >
        <X class="h-4 w-4" />
      </Button>
    </div>

    {#if running}
      <div class="flex flex-wrap items-center gap-2">
        <p class="flex-1 text-muted-foreground" role="status" aria-live="polite">
          {$t('ui.aiPanels.summary.reading')}
        </p>
        <Button size="sm" variant="destructive" onclick={stop} data-testid="ai-summary-stop">
          {$t('ui.cards.aiChat.stop')}
        </Button>
      </div>
    {:else if stopped}
      <div class="flex flex-wrap items-center gap-2">
        <p class="flex-1 text-muted-foreground" role="status" data-testid="ai-summary-stopped">
          {$t('ui.aiDock.stopped')}
        </p>
        <Button size="sm" variant="outline" onclick={run}>{$t('ui.aiPanels.summary.again')}</Button>
      </div>
    {:else if error}
      <div class="flex flex-wrap items-center gap-2">
        <p class="flex-1 text-destructive" role="alert" data-testid="ai-summary-error">{error}</p>
        <Button size="sm" variant="outline" onclick={run}>{$t('common.tryAgain')}</Button>
      </div>
    {:else if summary}
      {#if summary.points.length}
        <ul
          class="flex list-disc flex-col gap-1 pl-5 leading-relaxed"
          data-testid="ai-summary-points"
        >
          {#each summary.points as point, index (index)}
            <li>
              {point.text}
              {#each point.sources as source (source.ref)}
                <button
                  type="button"
                  class="fe-cite"
                  aria-label={$t('ui.aiPanels.summary.openSource', {
                    from: source.from || $t('ui.aiPanels.summary.theSender'),
                    subject: source.subject || $t('ui.aiPanels.summary.noSubject'),
                  })}
                  title={`${source.from} · ${source.subject}`}
                  onclick={() => openSource(source)}
                >
                  {source.ref}
                </button>
              {/each}
            </li>
          {/each}
        </ul>
      {/if}
      {#if summary.needs.length}
        <div class="flex flex-col gap-2 border-t border-border pt-3" data-testid="ai-summary-needs">
          <h3 class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {$t('ui.aiPanels.summary.needsYou')}
          </h3>
          {#each summary.needs as need, index (index)}
            <div class="flex flex-wrap items-center gap-2">
              <span class="min-w-[12rem] flex-1">
                {need.text}{#if need.due}{' · '}<span class="font-medium">
                    {$t('ui.aiPanels.summary.by', { date: dueText(need.due) })}
                  </span>{/if}
              </span>
              {#if need.due}
                <Button
                  size="sm"
                  variant="outline"
                  onclick={() => addToCalendar(need.text, need.due!)}
                  data-testid="ai-summary-calendar"
                >
                  {$t('ui.aiPanels.summary.addToCalendar')}
                </Button>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
      <div class="flex flex-wrap gap-2">
        <Button size="sm" onclick={onReply} data-testid="ai-summary-reply">{replyLabel}</Button>
        <Button size="sm" variant="ghost" onclick={run}>
          {$t('ui.aiPanels.summary.again')}
        </Button>
      </div>
    {/if}
  </section>
{/if}
