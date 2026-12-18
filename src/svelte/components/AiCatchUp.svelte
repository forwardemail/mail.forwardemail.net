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
  let results = $state<Record<string, string>>({});
  let busyGroup = $state('');
  let controller: AbortController | null = null;

  const run = async () => {
    controller?.abort();
    const request = new AbortController();
    controller = request;
    running = true;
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
      error = err instanceof AiError ? err.message : 'Could not sort your unread mail.';
    } finally {
      if (controller === request) {
        controller = null;
        running = false;
      }
    }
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
      const verb = action === 'archive' ? 'Archived' : 'Marked as read';
      results = {
        ...results,
        [group.id]:
          message ||
          `${verb}: ${done} ${done === 1 ? 'message' : 'messages'}${failed ? `, ${failed} failed` : ''}.`,
      };
    } catch {
      results = { ...results, [group.id]: 'That did not work. Try again.' };
    } finally {
      busyGroup = '';
    }
  };
</script>

<section
  class="flex max-h-[60vh] flex-col gap-3 overflow-y-auto border-b border-border bg-muted/30 px-4 py-3 text-sm"
  aria-label="Catch me up"
  data-testid="ai-catch-up"
>
  <div class="flex items-center gap-2">
    <Sparkles class="h-4 w-4 shrink-0 text-fg-link" aria-hidden="true" />
    <h2 class="text-sm font-semibold">
      Catch me up{#if groups && total}{' · '}<span class="font-normal text-muted-foreground">
          {total} unread{total >= CATCH_UP_LIMIT ? ', newest first' : ''}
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
      aria-label="Close Catch me up"
      onclick={onClose}
      data-testid="ai-catch-up-close"
    >
      <X class="h-4 w-4" />
    </Button>
  </div>

  {#if running}
    <p class="text-muted-foreground" role="status" aria-live="polite">
      Reading subjects and previews…
    </p>
  {:else if error}
    <div class="flex flex-wrap items-center gap-2">
      <p class="flex-1 text-destructive" role="alert">{error}</p>
      <Button size="sm" variant="outline" onclick={run}>Try again</Button>
    </div>
  {:else if groups && !groups.length}
    <p class="text-muted-foreground" data-testid="ai-catch-up-empty">
      Nothing unread in the inbox on this device.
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
              Mark read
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
                Archive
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
                  {item.from || 'Unknown sender'}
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
