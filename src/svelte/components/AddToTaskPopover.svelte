<script lang="ts">
  /**
   * "Add to tasks" in the reader: a task from the open email, linked to it,
   * with the deadline the email states offered as its due date.
   *
   * The deadline is read on this device from the message text
   * (utils/tasks/task-dates.ts). Nothing is sent anywhere but the account's
   * own calendar server.
   */
  import { onMount } from 'svelte';
  import {
    createTask,
    defaultListId,
    hydrateTasks,
    loadTasks,
    tasksState,
  } from '../../stores/tasksStore';
  import {
    addDays,
    dayOf,
    dueLabel,
    suggestDueFromText,
    titleFromSubject,
  } from '../../utils/tasks/task-dates';
  import type { TaskItem } from '../../utils/tasks/task-model';
  import { emailLinkFor } from '../../utils/tasks/task-email';
  import { portal } from '../../utils/portal';
  import { t } from '../../utils/i18n';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';

  interface Props {
    account: string;
    message: Record<string, unknown>;
    /** The message as shown, to read a deadline from. */
    bodyHtml?: string;
    /** Text the user selected in the message, to use as the title. */
    selectedText?: string;
    canArchive?: boolean;
    /** A sheet from the bottom of the screen (phones), not a popover. */
    sheet?: boolean;
    onClose: () => void;
    onAdded: (task: TaskItem, options: { archive: boolean }) => void;
    onError: (message: string) => void;
  }

  let {
    account,
    message,
    bodyHtml = '',
    selectedText = '',
    canArchive = true,
    sheet = false,
    onClose,
    onAdded,
    onError,
  }: Props = $props();

  const now = new Date();
  const today = dayOf(now);
  const tomorrow = dayOf(addDays(now, 1));

  const plainText = (html: string) => {
    if (!html) return '';
    try {
      // DOMParser runs no scripts and loads nothing.
      return new DOMParser().parseFromString(html, 'text/html').body.textContent || '';
    } catch {
      return '';
    }
  };

  const subject = String(message.subject || '');
  // "Tomorrow" in the email is the day after it was sent, not after today.
  const sentAt = new Date((message.dateMs || message.date || now) as string | number | Date);
  const suggestion = suggestDueFromText(
    `${subject}\n${selectedText}\n${plainText(bodyHtml)}`,
    Number.isNaN(sentAt.getTime()) ? now : sentAt,
  );

  let title = $state(
    selectedText.trim().replace(/\s+/g, ' ').slice(0, 200) || titleFromSubject(subject) || subject,
  );
  let due = $state<string>(suggestion?.due || '');
  let listId = $state('');
  let linkEmail = $state(true);
  let archive = $state(false);
  let busy = $state(false);
  let titleInput = $state<HTMLInputElement | null>(null);

  const writableLists = $derived($tasksState.lists.filter((list) => !list.readOnly));
  $effect(() => {
    if (!listId || !writableLists.some((list) => list.id === listId)) {
      listId = defaultListId($tasksState);
    }
  });

  onMount(() => {
    // On a phone the keyboard would cover the sheet's choices.
    if (!sheet) {
      titleInput?.focus();
      titleInput?.select();
    }
    void hydrateTasks(account).then(() => loadTasks());
  });

  // "Today", "Tomorrow" and "Yesterday" in a due label, in the chosen language.
  const DUE_WORDS: Record<string, string> = {
    Today: 'time.today',
    Tomorrow: 'ui.tasks.due.tomorrow',
    Yesterday: 'time.yesterday',
  };
  const dueText = (label: string) =>
    label.replace(/^(Today|Tomorrow|Yesterday)(?=,|$)/, (word) => $t(DUE_WORDS[word]));

  const choices = $derived.by(() => {
    const out: { value: string; label: string; hint?: string }[] = [
      { value: today, label: $t('time.today') },
      { value: tomorrow, label: $t('ui.tasks.due.tomorrow') },
    ];
    if (suggestion && suggestion.due !== today && suggestion.due !== tomorrow) {
      out.push({
        value: suggestion.due,
        label: dueText(dueLabel({ due: suggestion.due, dueHasTime: false }, now)),
        hint: suggestion.phrase,
      });
    }
    out.push({ value: '', label: $t('ui.tasksPage.noDate') });
    return out;
  });

  const onKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
    }
  };

  async function add(event?: Event) {
    event?.preventDefault();
    if (busy) return;
    if (!title.trim()) {
      titleInput?.focus();
      return;
    }
    if (!listId) {
      onError($tasksState.status === 'error' ? $tasksState.error : $t('ui.tasksPage.add.noList'));
      return;
    }
    busy = true;
    try {
      const task = await createTask(
        {
          title: title.trim(),
          due: due || null,
          dueHasTime: false,
          email: linkEmail ? emailLinkFor(message) : null,
        },
        listId,
      );
      onAdded(task, { archive: canArchive && archive });
    } catch (err) {
      onError((err as Error)?.message || $t('ui.tasksPage.errors.addFailed'));
    } finally {
      busy = false;
    }
  }
</script>

{#snippet body()}
  <form class="flex flex-col gap-3" onsubmit={add}>
    <Input
      bind:ref={titleInput}
      bind:value={title}
      class={sheet ? 'h-11 text-base' : ''}
      aria-label={$t('ui.tasksPage.add.task')}
      placeholder={$t('ui.tasksPage.add.placeholder')}
      data-testid="add-task-title"
    />

    <div class="flex flex-col gap-1">
      <span class="text-xs text-muted-foreground">{$t('ui.tasksPage.due')}</span>
      <div class="flex flex-wrap gap-1" role="radiogroup" aria-label={$t('ui.tasksPage.due')}>
        {#each choices as choice (choice.value)}
          <button
            type="button"
            role="radio"
            aria-checked={due === choice.value}
            class="fe-tasks-chip {sheet ? 'fe-tasks-chip-lg' : ''}"
            data-testid="add-task-due"
            data-due={choice.value}
            onclick={() => (due = choice.value)}
          >
            {choice.label}
          </button>
        {/each}
        <input
          type="date"
          class="fe-tasks-chip {sheet ? 'fe-tasks-chip-lg' : ''}"
          aria-label={$t('ui.tasksPage.add.pickDate')}
          value={choices.some((c) => c.value === due) ? '' : due}
          onchange={(event) => (due = event.currentTarget.value)}
        />
      </div>
      {#if suggestion}
        <span class="text-xs text-muted-foreground" data-testid="add-task-hint">
          {$t('ui.tasksPage.add.emailSays', { phrase: suggestion.phrase })}
        </span>
      {/if}
    </div>

    {#if writableLists.length > 1}
      <label class="flex flex-col gap-1 text-xs text-muted-foreground">
        {$t('ui.tasksPage.list')}
        <select
          class="fe-tasks-select {sheet ? 'fe-tasks-select-lg' : ''}"
          bind:value={listId}
          data-testid="add-task-list"
        >
          {#each writableLists as list (list.id)}
            <option value={list.id}>{list.name}</option>
          {/each}
        </select>
      </label>
    {/if}

    <label class="flex items-center gap-2 {sheet ? 'min-h-10 text-sm' : 'text-xs'}">
      <input type="checkbox" bind:checked={linkEmail} data-testid="add-task-link" />
      {$t('ui.tasksPage.add.linkEmail')}
    </label>
    {#if canArchive}
      <label class="flex items-center gap-2 {sheet ? 'min-h-10 text-sm' : 'text-xs'}">
        <input type="checkbox" bind:checked={archive} data-testid="add-task-archive" />
        {$t('ui.tasksPage.add.archiveAfter')}
      </label>
    {/if}

    <div class="flex justify-end gap-2">
      <Button type="button" variant="ghost" size={sheet ? 'default' : 'sm'} onclick={onClose}>
        {$t('common.cancel')}
      </Button>
      <Button
        type="submit"
        size={sheet ? 'default' : 'sm'}
        disabled={busy || !title.trim()}
        data-testid="add-task-submit"
      >
        {busy ? $t('ui.tasksPage.add.adding') : $t('ui.tasksPage.addTask')}
      </Button>
    </div>
  </form>
{/snippet}

{#if sheet}
  <div use:portal>
    <div class="fixed inset-0 z-[200] bg-black/40" role="presentation" onclick={onClose}></div>
    <div
      class="fixed inset-x-0 bottom-0 z-[201] max-h-[88dvh] overflow-y-auto rounded-t-2xl border-t border-border bg-background px-4 pt-2 text-sm"
      role="dialog"
      aria-modal="true"
      aria-label={$t('ui.mail.tasks.add')}
      tabindex="-1"
      data-testid="add-task-popover"
      data-layout="sheet"
      style="padding-bottom: calc(1rem + var(--sai-bottom, env(safe-area-inset-bottom, 0px)))"
      onkeydown={onKeydown}
    >
      <div
        class="mx-auto mb-2 h-1 w-10 rounded-full bg-muted-foreground/30"
        aria-hidden="true"
      ></div>
      <h2 class="pb-3 text-base font-semibold">{$t('ui.mail.tasks.add')}</h2>
      {@render body()}
    </div>
  </div>
{:else}
  <div
    class="fe-add-task absolute right-0 top-full z-[100] mt-1 w-80 border border-border bg-popover p-3 text-sm shadow-lg"
    role="dialog"
    aria-label={$t('ui.mail.tasks.add')}
    tabindex="-1"
    data-testid="add-task-popover"
    onkeydown={onKeydown}
  >
    {@render body()}
  </div>
{/if}
