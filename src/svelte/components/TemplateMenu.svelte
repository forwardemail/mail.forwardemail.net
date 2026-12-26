<script lang="ts">
  /**
   * The list of templates in the message editor. It opens two ways: from the
   * Templates button (search field, list and preview), and from "/" typed on
   * an empty line, where the message keeps the focus and what is typed after
   * the slash is the search. On a phone the button's list is a sheet at the
   * bottom of the screen, where a tap uses a template right away.
   */
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import * as Dialog from '$lib/components/ui/dialog';
  import * as Popover from '$lib/components/ui/popover';
  import { untrack } from 'svelte';
  import { t } from '../../utils/i18n';
  import type { MailTemplate } from '../../utils/templates';
  import { templatesFor } from '../../utils/templates';
  import { cleanTemplateHtml, searchTemplates } from '../../utils/template-html';
  import { templates } from '../../stores/templatesStore';

  interface Props {
    account: string;
    open?: boolean;
    /** What the list hangs from: the button, or the caret when typing "/". */
    anchor: HTMLElement | { getBoundingClientRect: () => DOMRect } | null;
    /** What is typed after "/"; null when opened from the button. */
    slash?: string | null;
    phone?: boolean;
    canSave?: boolean;
    onPick: (template: MailTemplate) => void;
    onSave: () => void;
    onManage?: () => void;
    onClose: () => void;
  }

  let {
    account,
    open = false,
    anchor,
    slash = null,
    phone = false,
    canSave = false,
    onPick,
    onSave,
    onManage,
    onClose,
  }: Props = $props();

  let typed = $state('');
  let at = $state(0);
  let listEl = $state<HTMLElement | null>(null);

  const typing = $derived(slash !== null);
  const available = $derived(templatesFor($templates, account));
  const found = $derived(searchTemplates(available, slash ?? typed));
  const current = $derived(found[Math.min(at, found.length - 1)] ?? null);
  // Typing "/" on a line that matches nothing is just a line with a slash.
  const shown = $derived(open && (!typing || found.length > 0));

  $effect(() => {
    void open;
    typed = '';
  });
  $effect(() => {
    void slash;
    void typed;
    void open;
    untrack(() => (at = 0));
  });

  const move = (step: number) => {
    if (!found.length) return;
    at = (Math.min(at, found.length - 1) + step + found.length) % found.length;
    listEl?.children[at]?.scrollIntoView({ block: 'nearest' });
  };

  /** Keys for the list. True when the key was used. */
  export const handleKey = (event: KeyboardEvent): boolean => {
    if (!shown || event.ctrlKey || event.metaKey || event.altKey) return false;
    if (event.key === 'ArrowDown') move(1);
    else if (event.key === 'ArrowUp') move(-1);
    else if (event.key === 'Escape') onClose();
    else if ((event.key === 'Enter' || (typing && event.key === 'Tab')) && current) onPick(current);
    else return false;
    return true;
  };

  const onKeydown = (event: KeyboardEvent) => {
    // (Escape is left to the dialog; buttons keep their own Enter)
    if (event.key === 'Escape' || event.isComposing) return;
    if (event.key === 'Enter' && !(event.target instanceof HTMLInputElement)) return;
    if (!handleKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
  };
</script>

{#snippet list()}
  {#if !available.length}
    <p class="p-3 text-sm text-muted-foreground" data-testid="templates-empty">
      {$t('templates.empty')}
    </p>
  {:else if !found.length}
    <p class="p-3 text-sm text-muted-foreground">{$t('templates.noMatch')}</p>
  {:else}
    <div
      class="min-h-0 flex-1 overflow-y-auto p-1"
      role="listbox"
      id="template-list"
      aria-label={$t('templates.title')}
      bind:this={listEl}
    >
      {#each found as template, index (template.id)}
        <button
          type="button"
          role="option"
          id={`template-option-${index}`}
          tabindex="-1"
          aria-selected={template === current}
          class="flex w-full items-center justify-between gap-3 px-2 text-left text-sm {phone
            ? 'min-h-11'
            : 'min-h-8'} {template === current ? 'bg-accent text-accent-foreground' : ''}"
          onmousedown={(event) => event.preventDefault()}
          onclick={() => {
            if (phone || typing) onPick(template);
            else at = index;
          }}
          ondblclick={() => onPick(template)}
          data-testid="template-option"
        >
          <span class="min-w-0 truncate">{template.name}</span>
          {#if template.shortcut}
            <span class="shrink-0 text-xs text-muted-foreground">/{template.shortcut}</span>
          {/if}
        </button>
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet search()}
  <Input
    type="search"
    placeholder={$t('templates.search')}
    aria-label={$t('templates.search')}
    role="combobox"
    aria-expanded="true"
    aria-controls="template-list"
    aria-activedescendant={current ? `template-option-${found.indexOf(current)}` : undefined}
    bind:value={typed}
    data-testid="template-search"
  />
{/snippet}

{#snippet footer()}
  <div class="flex flex-wrap items-center justify-between gap-1 border-t border-border p-1">
    <Button
      variant="ghost"
      size="sm"
      disabled={!canSave}
      onclick={onSave}
      data-testid="template-save-message"
    >
      {$t('templates.saveMessage')}
    </Button>
    {#if onManage}
      <Button variant="ghost" size="sm" onclick={onManage} data-testid="template-manage">
        {$t('templates.manage')}
      </Button>
    {/if}
  </div>
{/snippet}

{#if phone && !typing}
  <Dialog.Root {open} onOpenChange={(value) => !value && onClose()}>
    <!-- At the foot of what the on-screen keyboard leaves free (viewport-guard.ts) -->
    <Dialog.Content
      class="top-[calc(var(--fe-vv-top,0px)+var(--fe-vv-height,100dvh))] flex max-h-[min(75dvh,calc(var(--fe-vv-height,100dvh)-1rem))] max-w-full translate-y-[-100%] flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
      onkeydown={onKeydown}
      data-testid="template-menu"
    >
      <Dialog.Header>
        <Dialog.Title>{$t('templates.title')}</Dialog.Title>
      </Dialog.Header>
      {#if available.length}{@render search()}{/if}
      {@render list()}
      {@render footer()}
    </Dialog.Content>
  </Dialog.Root>
{:else}
  <Popover.Root open={shown} onOpenChange={(value) => !value && onClose()}>
    <Popover.Content
      class="z-[10000] flex max-w-[calc(100vw-1.5rem)] flex-col p-0 {typing
        ? 'max-h-60 w-72'
        : available.length
          ? 'max-h-[24rem] w-[36rem]'
          : 'w-[28rem]'}"
      align="start"
      side={typing ? 'bottom' : 'top'}
      customAnchor={anchor}
      trapFocus={!typing}
      aria-label={$t('templates.title')}
      onOpenAutoFocus={(event) => typing && event.preventDefault()}
      onCloseAutoFocus={(event) => event.preventDefault()}
      onInteractOutside={(event) => {
        // The button opens and closes the list itself.
        const target = event.target as globalThis.Node;
        if (anchor instanceof HTMLElement && anchor.contains(target)) event.preventDefault();
      }}
      onkeydown={onKeydown}
      data-testid="template-menu"
    >
      {#if typing}
        {@render list()}
      {:else}
        {#if available.length}<div class="p-2">{@render search()}</div>{/if}
        <div class="flex min-h-0 flex-1">
          <div class="flex min-h-0 min-w-0 flex-1 flex-col">{@render list()}</div>
          {#if current}
            <div class="flex w-1/2 min-w-0 flex-col gap-2 border-l border-border p-3">
              {#if current.subject}
                <p class="truncate text-sm font-medium">{current.subject}</p>
              {/if}
              <div
                class="fe-rich-text prose prose-sm dark:prose-invert min-h-0 max-w-none flex-1 overflow-y-auto break-words text-sm [contain:paint]"
                data-testid="template-preview"
              >
                <!-- eslint-disable-next-line svelte/no-at-html-tags -- sanitized by cleanTemplateHtml -->
                {@html cleanTemplateHtml(current.html)
                  .replaceAll('⟦@first_name⟧', `⟦${$t('templates.firstName')}⟧`)
                  .replaceAll('⟦@today⟧', `⟦${$t('templates.today')}⟧`)}
              </div>
              <Button
                size="sm"
                class="self-end"
                onclick={() => current && onPick(current)}
                data-testid="template-insert"
              >
                {$t('templates.insert')}
              </Button>
            </div>
          {/if}
        </div>
        {@render footer()}
      {/if}
    </Popover.Content>
  </Popover.Root>
{/if}
