<script lang="ts">
  /**
   * Shown under a message that still has blanks: how many, a way to the first
   * one, and in a reply the AI Assistant's offer to find them in the email
   * being answered. What it finds is listed here and goes into the message
   * only when it is accepted.
   */
  import { Button } from '$lib/components/ui/button';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import { onDestroy, untrack } from 'svelte';
  import { isAiAbort } from '../../utils/ai/client';
  import { aiDestinationLabel, aiEndpoint, loadAiConfig } from '../../utils/ai/config';
  import { findBlankValues } from '../../utils/ai/template-ai';
  import { t } from '../../utils/i18n';

  interface Props {
    names: string[];
    account: string;
    tabHint: boolean;
    /** The draft and the email it answers, or null when there is nothing to read. */
    source: (() => { draft: string; email: string } | null) | null;
    onNext: () => void;
    onFill: (values: Record<string, string>) => void;
  }

  let { names, account, tabHint, source, onNext, onFill }: Props = $props();

  let request: AbortController | null = null;
  let reading = $state(false);
  let error = $state('');
  let values = $state<Record<string, string> | null>(null);

  // Only the blanks that are still there: one may be filled by hand meanwhile.
  const found = $derived(names.filter((name) => values?.[name]));
  const missing = $derived(names.filter((name) => !values?.[name]));

  const discard = () => {
    request?.abort();
    request = null;
    reading = false;
    error = '';
    values = null;
  };
  onDestroy(discard);
  $effect(() => {
    void account;
    untrack(discard);
  });

  const read = async () => {
    const from = source?.();
    if (!from) return;
    discard();
    const own = new AbortController();
    request = own;
    reading = true;
    try {
      const answer = await findBlankValues(
        aiEndpoint(account),
        { names: [...names], ...from, systemPrompt: loadAiConfig(account).systemPrompt },
        { signal: own.signal },
      );
      if (request === own) values = answer;
    } catch (err) {
      if (request === own && !isAiAbort(err)) error = (err as Error).message;
    } finally {
      if (request === own) reading = false;
    }
  };
</script>

<div
  class="flex shrink-0 flex-col gap-2 border-t border-border bg-muted/40 px-4 py-2 text-sm"
  data-testid="template-blanks"
>
  <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
    <span role="status">
      {names.length === 1
        ? $t('templates.blanksOne')
        : $t('templates.blanksMany', { count: names.length })}
    </span>
    {#if tabHint}
      <span class="hidden text-muted-foreground md:inline">{$t('templates.tabHint')}</span>
    {/if}
    <span class="flex-1"></span>
    {#if source}
      <Button
        variant="outline"
        size="sm"
        disabled={reading}
        onclick={read}
        data-testid="template-ai-fill"
      >
        <Sparkles class="mr-2 h-4 w-4" />
        {reading ? $t('templates.reading') : $t('templates.fillFromEmail')}
      </Button>
    {/if}
    {#if reading}
      <Button variant="ghost" size="sm" onclick={discard}>{$t('common.cancel')}</Button>
    {:else}
      <Button variant="ghost" size="sm" onclick={onNext} data-testid="template-next-blank">
        {$t('templates.fillIn')}
      </Button>
    {/if}
  </div>
  {#if source && !values && !error}
    <p class="text-xs text-muted-foreground">
      {$t('templates.fillNote', { destination: aiDestinationLabel(account) })}
    </p>
  {/if}
  {#if error}<p class="text-destructive" role="alert">{error}</p>{/if}
  {#if values}
    <div class="space-y-2 border border-border bg-background p-3" data-testid="template-ai-found">
      <p class="font-medium" role="status">
        {found.length
          ? $t('templates.found', { found: found.length, count: names.length })
          : $t('templates.foundNone')}
      </p>
      {#if found.length}
        <dl class="grid max-h-40 grid-cols-[auto_1fr] gap-x-3 gap-y-1 overflow-y-auto">
          {#each found as name (name)}
            <dt class="text-muted-foreground">{name}</dt>
            <dd class="min-w-0 break-words">{values[name]}</dd>
          {/each}
        </dl>
        {#if missing.length}
          <p class="text-xs text-muted-foreground">
            {$t('templates.notFound', { names: missing.join(', ') })}
          </p>
        {/if}
      {/if}
      <div class="flex gap-2">
        {#if found.length}
          <Button
            size="sm"
            onclick={() => {
              const use = Object.fromEntries(found.map((name) => [name, values?.[name] || '']));
              discard();
              onFill(use);
            }}
            data-testid="template-ai-accept"
          >
            {$t('templates.accept')}
          </Button>
        {/if}
        <Button variant="ghost" size="sm" onclick={discard}>{$t('compose.discard')}</Button>
      </div>
    </div>
  {/if}
</div>
