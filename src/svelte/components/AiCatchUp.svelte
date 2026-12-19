<script lang="ts">
  /**
   * "Catch me up" over the inbox list: the unread messages stored on this
   * device, sorted by the AI into what needs a reply, what is worth knowing,
   * and newsletters (utils/ai/catch-up.ts). Each message opens on click;
   * Mark read and Archive act on a whole group, only when pressed.
   */
  import { Button } from '$lib/components/ui/button';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import X from '@lucide/svelte/icons/x';
  import { onDestroy } from 'svelte';
  import { AiError, isAiAbort } from '../../utils/ai/client';
  import {
    catchUp,
    CATCH_UP_LIMIT,
    type CatchUpGroup,
    type CatchUpRow,
  } from '../../utils/ai/catch-up';
  import { runChatAction } from '../../utils/ai/chat-actions';
  import { aiDestinationLabel, aiEndpoint, loadAiConfig } from '../../utils/ai/config';
  import { openNotificationTarget } from '../../utils/notification-open';
  import { i18n, t } from '../../utils/i18n';

  interface Props {
    account: string;
    /** The unread rows to sort, newest first. */
    loadRows: () => Promise<CatchUpRow[]>;
    onClose: () => void;
  }

  let { account, loadRows, onClose }: Props = $props();

  let groups = $state<CatchUpGroup[] | null>(null);
  let total = $state(0);
  let error = $state('');
  let running = $state(false);
  // Stopped by the user before it finished.
  let stopped = $state(false);
  let results = $state<Record<string, string>>({});
  let busyGroup = $state('');
  let controller: AbortController | null = null;

  const run = async () => {
    controller?.abort();
    const request = new AbortController();
    controller = request;
    running = true;
    stopped = false;
    error = '';
    groups = null;
    results = {};
    try {
      const rows = await loadRows();
      if (controller !== request) return;
      total = rows.length;
      groups = rows.length
        ? await catchUp(aiEndpoint(account), rows, {
            signal: request.signal,
            systemPrompt: loadAiConfig(account).systemPrompt,
          })
        : [];
    } catch (err) {
      if (controller !== request || isAiAbort(err)) return;
      error = err instanceof AiError ? err.message : i18n.t('ui.aiPanels.catchUp.sortFailed');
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

  // Once per account: a new account starts over.
  $effect(() => {
    void account;
    void run();
  });

  onDestroy(() => controller?.abort());

  const act = async (group: CatchUpGroup, action: 'archive' | 'mark_read') => {
    busyGroup = group.id;
    try {
      const { done, failed, message } = await runChatAction(account, {
        action,
        ids: group.items.map((item) => item.id),
        reason: group.label,
        sample: [],
      });
      const verb = action === 'archive' ? 'archived' : 'markedRead';
      results = {
        ...results,
        [group.id]:
          message ||
          i18n.t(`ui.aiPanels.catchUp.${verb}${done === 1 ? 'One' : 'Many'}`, {
            count: done,
            failed: failed ? i18n.t('ui.aiPanels.catchUp.failedSuffix', { count: failed }) : '',
          }),
      };
    } catch {
      results = { ...results, [group.id]: i18n.t('ui.aiPanels.catchUp.actionFailed') };
    } finally {
      busyGroup = '';
    }
  };
</script>

<section
  class="flex max-h-[60vh] flex-col gap-3 overflow-y-auto border-b border-border bg-muted/30 px-4 py-3 text-sm"
  aria-label={$t('ui.aiPanels.catchUp.title')}
  data-testid="ai-catch-up"
>
  <div class="flex items-center gap-2">
    <Sparkles class="h-4 w-4 shrink-0 text-fg-link" aria-hidden="true" />
    <h2 class="text-sm font-semibold">
      {$t('ui.aiPanels.catchUp.title')}{#if groups && total}{' · '}<span
          class="font-normal text-muted-foreground"
        >
          {total >= CATCH_UP_LIMIT
            ? $t('ui.aiPanels.catchUp.unreadNewest', { count: total })
            : $t('sidebar.unreadCount', { count: total })}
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
      aria-label={$t('ui.aiPanels.catchUp.close')}
      onclick={onClose}
      data-testid="ai-catch-up-close"
    >
      <X class="h-4 w-4" />
    </Button>
  </div>

  {#if running}
    <div class="flex flex-wrap items-center gap-2">
      <p class="flex-1 text-muted-foreground" role="status" aria-live="polite">
        {$t('ui.aiPanels.catchUp.reading')}
      </p>
      <Button size="sm" variant="destructive" onclick={stop} data-testid="ai-catch-up-stop">
        {$t('ui.cards.aiChat.stop')}
      </Button>
    </div>
  {:else if stopped}
    <div class="flex flex-wrap items-center gap-2">
      <p class="flex-1 text-muted-foreground" role="status" data-testid="ai-catch-up-stopped">
        {$t('ui.aiDock.stopped')}
      </p>
      <Button size="sm" variant="outline" onclick={run}>{$t('common.tryAgain')}</Button>
    </div>
  {:else if error}
    <div class="flex flex-wrap items-center gap-2">
      <p class="flex-1 text-destructive" role="alert">{error}</p>
      <Button size="sm" variant="outline" onclick={run}>{$t('common.tryAgain')}</Button>
    </div>
  {:else if groups && !groups.length}
    <p class="text-muted-foreground" data-testid="ai-catch-up-empty">
      {$t('ui.aiPanels.catchUp.empty')}
    </p>
  {:else if groups}
    {#each groups as group (group.id)}
      <div class="flex flex-col gap-1" data-testid={`ai-catch-up-${group.id}`}>
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {group.label} · {group.items.length}
          </h3>
          <span class="flex-1"></span>
          {#if results[group.id]}
            <span
              class="text-xs text-muted-foreground"
              role="status"
              data-testid="ai-catch-up-result"
            >
              {results[group.id]}
            </span>
          {:else}
            <Button
              size="sm"
              variant="ghost"
              class="h-7"
              disabled={busyGroup !== ''}
              onclick={() => act(group, 'mark_read')}
              data-testid="ai-catch-up-read"
            >
              {$t('actions.markRead')}
            </Button>
            {#if group.id !== 'reply'}
              <Button
                size="sm"
                variant="ghost"
                class="h-7"
                disabled={busyGroup !== ''}
                onclick={() => act(group, 'archive')}
                data-testid="ai-catch-up-archive"
              >
                {$t('actions.archive')}
              </Button>
            {/if}
          {/if}
        </div>
        <ul class="flex flex-col">
          {#each group.items as item (item.id)}
            <li>
              <button
                type="button"
                class="flex w-full min-w-0 items-baseline gap-2 px-2 py-1 text-left hover:bg-accent"
                onclick={() =>
                  openNotificationTarget({ account, folder: item.folder, messageId: item.id })}
                data-testid="ai-catch-up-item"
              >
                <span class="w-32 shrink-0 truncate font-medium">
                  {item.from || $t('ui.messages.notifications.unknownSender')}
                </span>
                <span class="min-w-0 flex-1 truncate">{item.line}</span>
              </button>
            </li>
          {/each}
        </ul>
      </div>
    {/each}
  {/if}
</section>
