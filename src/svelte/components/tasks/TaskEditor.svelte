<script lang="ts">
  /**
   * The fields of one task: beside the list on the Tasks page, and in a
   * sheet from the bottom of the screen on a phone. Each change is saved as
   * it is made.
   */
  import { currentAccount } from '../../../stores/mailboxActions';
  import {
    deleteTask,
    moveTask,
    setTaskDone,
    updateTask,
    type TaskList,
  } from '../../../stores/tasksStore';
  import { addDays, dayOf, nextWeekday } from '../../../utils/tasks/task-dates';
  import { taskKey, type TaskItem, type TaskPriority } from '../../../utils/tasks/task-model';
  import { mailboxPathFor } from '../../../utils/tasks/task-email';
  import { t } from '../../../utils/i18n';
  import { Button } from '$lib/components/ui/button';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Input } from '$lib/components/ui/input';
  import { Textarea } from '$lib/components/ui/textarea';
  import Mail from '@lucide/svelte/icons/mail';
  import CheckCircle from '@lucide/svelte/icons/check-circle-2';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import X from '@lucide/svelte/icons/x';

  interface ToastApi {
    show?: (message: string, type?: string, options?: unknown) => void;
  }

  interface Props {
    task: TaskItem;
    lists: TaskList[];
    layout?: 'pane' | 'sheet';
    navigate: (path: string) => void;
    toasts?: ToastApi | null;
    onClose: () => void;
    /** The task moved to another list, or back: its key (taskKey) before and now. */
    onMoved?: (from: string, to: string) => void;
  }

  let { task, lists, layout = 'pane', navigate, toasts = null, onClose, onMoved }: Props = $props();

  const REMINDERS = $derived([
    { value: 0, label: $t('ui.tasksPage.editor.reminders.none') },
    { value: 10, label: $t('ui.tasksPage.editor.reminders.min10') },
    { value: 15, label: $t('ui.tasksPage.editor.reminders.min15') },
    { value: 30, label: $t('ui.tasksPage.editor.reminders.min30') },
    { value: 60, label: $t('ui.tasksPage.editor.reminders.hour1') },
    { value: 1440, label: $t('ui.tasksPage.editor.reminders.day1') },
  ]);

  const PRIORITIES: { value: TaskPriority; label: string }[] = $derived([
    { value: 'none', label: $t('ui.tasksPage.editor.priorities.none') },
    { value: 'low', label: $t('ui.tasksPage.editor.priorities.low') },
    { value: 'medium', label: $t('ui.tasksPage.editor.priorities.medium') },
    { value: 'high', label: $t('ui.tasksPage.editor.priorities.high') },
  ]);

  const sheet = $derived(layout === 'sheet');
  const list = $derived(lists.find((l) => l.id === task.calendarId));
  const writableLists = $derived(lists.filter((l) => !l.readOnly));
  const locked = $derived(Boolean(list?.readOnly) || task.id.startsWith('pending:'));

  const report = (err: unknown) => {
    toasts?.show?.((err as Error)?.message || $t('ui.tasksPage.somethingWentWrong'), 'error');
  };

  async function toggle() {
    try {
      await setTaskDone(task.id, !task.done, task.calendarId);
    } catch (err) {
      report(err);
    }
  }

  async function save(fields: Partial<TaskItem>) {
    const next = { ...task, ...fields };
    if (
      next.title === task.title &&
      next.notes === task.notes &&
      next.due === task.due &&
      next.dueHasTime === task.dueHasTime &&
      next.priority === task.priority &&
      next.reminder === task.reminder
    ) {
      return;
    }
    try {
      await updateTask(
        task.id,
        {
          title: next.title.trim() || task.title,
          notes: next.notes,
          due: next.due,
          dueHasTime: next.dueHasTime,
          done: task.done,
          completedAt: task.completedAt,
          priority: next.priority,
          reminder: next.due ? next.reminder : 0,
        },
        task.calendarId,
      );
    } catch (err) {
      report(err);
    }
  }

  // The date and time fields, in this device's days.
  const dateField = $derived(
    !task.due ? '' : task.dueHasTime ? dayOf(new Date(task.due)) : task.due.slice(0, 10),
  );
  const timeField = $derived.by(() => {
    if (!task.due || !task.dueHasTime) return '';
    const at = new Date(task.due);
    return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  });

  function setDue(date: string, time: string) {
    if (!date) {
      void save({ due: null, dueHasTime: false, reminder: 0 });
      return;
    }
    if (!time) {
      void save({ due: date, dueHasTime: false });
      return;
    }
    const [y, m, d] = date.split('-').map(Number);
    const [hh, mm] = time.split(':').map(Number);
    void save({ due: new Date(y, m - 1, d, hh, mm).toISOString(), dueHasTime: true });
  }

  // Moving a task on keeps the time it had.
  const now = new Date();
  const QUICK_DAYS = $derived([
    { id: 'today', label: $t('time.today'), day: dayOf(now) },
    { id: 'tomorrow', label: $t('ui.tasks.due.tomorrow'), day: dayOf(addDays(now, 1)) },
    {
      id: 'next-week',
      label: $t('ui.tasksPage.editor.nextWeek'),
      day: dayOf(nextWeekday(now, 1)),
    },
  ]);

  async function changeList(listId: string) {
    const { id, calendarId } = task;
    if (listId === calendarId) return;
    const from = taskKey(task);
    const to = taskKey({ id, calendarId: listId });
    try {
      // (it shows in the other list at once)
      const moving = moveTask(id, listId, calendarId);
      onMoved?.(from, to);
      onMoved?.(to, taskKey(await moving));
    } catch (err) {
      onMoved?.(to, from);
      report(err);
    }
  }

  let confirmDelete = $state(false);

  async function remove() {
    const { id, calendarId } = task;
    confirmDelete = false;
    onClose();
    try {
      await deleteTask(id, calendarId);
      toasts?.show?.($t('ui.tasksPage.editor.deleted'), 'success');
    } catch (err) {
      report(err);
    }
  }

  async function openEmail() {
    if (!task.email) return;
    const path = await mailboxPathFor($currentAccount, task.email);
    if (path) navigate(path);
    else toasts?.show?.($t('ui.tasksPage.editor.emailNotOnDevice'), 'info');
  }

  const field = $derived(sheet ? 'h-10 text-base' : 'h-8');
</script>

<div class="flex flex-col gap-4" data-testid="task-detail" data-layout={layout}>
  <div class="flex items-start gap-2">
    <button
      type="button"
      class="fe-task-check {sheet ? 'fe-task-check-lg mt-2' : 'mt-1.5'}"
      role="checkbox"
      aria-checked={task.done}
      aria-label={task.done ? $t('ui.tasksPage.editor.reopen') : $t('ui.tasksPage.editor.complete')}
      data-testid="task-detail-check"
      disabled={locked}
      onclick={() => void toggle()}
    >
      {#if task.done}<CheckCircle class={sheet ? 'h-5 w-5' : 'h-4 w-4'} />{/if}
    </button>
    {#key taskKey(task)}
      <Textarea
        class="min-h-0 flex-1 resize-none border-none px-1 py-1 font-semibold shadow-none focus-visible:ring-1 {sheet
          ? 'text-lg'
          : 'text-base'}"
        rows={2}
        value={task.title}
        aria-label={$t('ui.tasksPage.editor.title')}
        data-testid="task-detail-title"
        disabled={locked}
        onkeydown={(event: KeyboardEvent) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            (event.currentTarget as HTMLTextAreaElement).blur();
          }
        }}
        onblur={(event: FocusEvent) =>
          void save({ title: (event.currentTarget as HTMLTextAreaElement).value })}
      />
    {/key}
    <Button
      variant="ghost"
      size="icon"
      aria-label={$t('common.close')}
      data-testid="task-detail-close"
      onclick={onClose}
    >
      <X class="h-4 w-4" />
    </Button>
  </div>

  <div class="flex flex-col gap-1.5 text-xs text-muted-foreground">
    <span>{$t('ui.tasksPage.due')}</span>
    <div class="flex flex-wrap gap-1.5" role="group" aria-label={$t('ui.tasksPage.editor.dueOn')}>
      {#each QUICK_DAYS as quick (quick.id)}
        <button
          type="button"
          class="fe-tasks-chip {sheet ? 'fe-tasks-chip-lg' : ''}"
          role="radio"
          aria-checked={dateField === quick.day}
          disabled={locked}
          data-testid="task-due-{quick.id}"
          onclick={() => setDue(quick.day, timeField)}
        >
          {quick.label}
        </button>
      {/each}
      {#if task.due}
        <button
          type="button"
          class="fe-tasks-chip {sheet ? 'fe-tasks-chip-lg' : ''}"
          disabled={locked}
          data-testid="task-due-clear"
          onclick={() => setDue('', '')}
        >
          {$t('ui.tasksPage.noDate')}
        </button>
      {/if}
    </div>
    <div class="flex gap-2">
      <Input
        type="date"
        class="{field} flex-1"
        value={dateField}
        disabled={locked}
        aria-label={$t('ui.tasksPage.editor.dueDate')}
        data-testid="task-detail-date"
        data-native-picker
        onchange={(event: Event) =>
          setDue((event.currentTarget as HTMLInputElement).value, timeField)}
      />
      <Input
        type="time"
        class="{field} w-28"
        value={timeField}
        disabled={locked || !task.due}
        aria-label={$t('ui.tasksPage.editor.dueTime')}
        data-testid="task-detail-time"
        data-native-picker
        onchange={(event: Event) =>
          setDue(dateField, (event.currentTarget as HTMLInputElement).value)}
      />
    </div>
  </div>

  <label class="flex flex-col gap-1 text-xs text-muted-foreground">
    {$t('ui.tasksPage.editor.reminder')}
    <select
      class="fe-tasks-select {sheet ? 'fe-tasks-select-lg' : ''}"
      value={task.reminder}
      disabled={locked || !task.due}
      data-testid="task-detail-reminder"
      onchange={(event) => void save({ reminder: Number(event.currentTarget.value) })}
    >
      {#each REMINDERS as option (option.value)}
        <option value={option.value}>{option.label}</option>
      {/each}
      {#if task.reminder && !REMINDERS.some((r) => r.value === task.reminder)}
        <option value={task.reminder}>
          {$t('ui.tasksPage.editor.reminders.minutes', { count: task.reminder })}
        </option>
      {/if}
    </select>
    {#if task.due && !task.dueHasTime && task.reminder}
      <span>{$t('ui.tasksPage.editor.reminderDayHint')}</span>
    {/if}
  </label>

  <div class="flex flex-col gap-1 text-xs text-muted-foreground">
    {$t('ui.tasksPage.editor.priority')}
    <div
      class="flex flex-wrap gap-1.5"
      role="radiogroup"
      aria-label={$t('ui.tasksPage.editor.priority')}
    >
      {#each PRIORITIES as option (option.value)}
        <button
          type="button"
          role="radio"
          aria-checked={task.priority === option.value}
          class="fe-tasks-chip {sheet ? 'fe-tasks-chip-lg' : ''}"
          disabled={locked}
          data-testid="task-priority-{option.value}"
          onclick={() => void save({ priority: option.value })}
        >
          {option.label}
        </button>
      {/each}
    </div>
  </div>

  <label class="flex flex-col gap-1 text-xs text-muted-foreground">
    {$t('ui.tasksPage.list')}
    <select
      class="fe-tasks-select {sheet ? 'fe-tasks-select-lg' : ''}"
      value={task.calendarId}
      disabled={locked || writableLists.length < 2}
      data-testid="task-detail-list"
      onchange={(event) => void changeList(event.currentTarget.value)}
    >
      {#each lists as option (option.id)}
        <option value={option.id} disabled={option.readOnly}>{option.name}</option>
      {/each}
    </select>
  </label>

  <label class="flex flex-col gap-1 text-xs text-muted-foreground">
    {$t('ui.tasksPage.editor.notes')}
    {#key taskKey(task)}
      <Textarea
        class="min-h-24 {sheet ? 'text-base' : 'text-sm'}"
        value={task.notes}
        placeholder={$t('ui.tasksPage.editor.addNotes')}
        disabled={locked}
        data-testid="task-detail-notes"
        onblur={(event: FocusEvent) =>
          void save({ notes: (event.currentTarget as HTMLTextAreaElement).value })}
      />
    {/key}
  </label>

  {#if task.email}
    <div class="rounded-lg border border-border p-3" data-testid="task-detail-email">
      <div class="flex items-center gap-2 text-xs text-muted-foreground">
        <Mail class="h-3.5 w-3.5" />
        {$t('ui.tasksPage.editor.fromEmail')}
      </div>
      <div class="mt-1 truncate text-sm font-medium">
        {task.email.subject || $t('ui.tasksPage.editor.noSubject')}
      </div>
      {#if task.email.from}
        <div class="truncate text-xs text-muted-foreground">{task.email.from}</div>
      {/if}
      <Button
        class="mt-2"
        variant="outline"
        size={sheet ? 'default' : 'sm'}
        data-testid="task-open-email"
        onclick={() => void openEmail()}
      >
        {$t('ui.tasksPage.editor.openEmail')}
      </Button>
    </div>
  {/if}

  {#if task.recurring}
    <p class="text-xs text-muted-foreground">
      {$t('ui.tasksPage.editor.repeatsHint')}
    </p>
  {/if}
  {#if list?.readOnly}
    <p class="text-xs text-muted-foreground">{$t('ui.tasksPage.editor.readOnly')}</p>
  {/if}

  <div class="flex items-center justify-between pt-2 text-xs text-muted-foreground">
    <span>
      {#if task.done && task.completedAt}
        {$t('ui.tasksPage.editor.completedOn', {
          date: new Date(task.completedAt).toLocaleDateString(),
        })}
      {:else if task.created}
        {$t('ui.tasksPage.editor.addedOn', { date: new Date(task.created).toLocaleDateString() })}
      {/if}
    </span>
    <Button
      variant="ghost"
      size={sheet ? 'default' : 'sm'}
      class="text-destructive"
      disabled={locked}
      data-testid="task-delete"
      onclick={() => (confirmDelete = true)}
    >
      <Trash2 class="mr-1 h-4 w-4" />
      {$t('actions.delete')}
    </Button>
  </div>
</div>

<Dialog.Root bind:open={confirmDelete}>
  <Dialog.Content class="sm:max-w-[400px]">
    <Dialog.Header>
      <Dialog.Title class="text-destructive">{$t('ui.tasksPage.editor.deleteTitle')}</Dialog.Title>
    </Dialog.Header>
    <p class="py-4 text-sm text-muted-foreground">{$t('ui.tasksPage.editor.deleteBody')}</p>
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (confirmDelete = false)}>{$t('common.cancel')}</Button>
      <Button variant="destructive" data-testid="task-delete-confirm" onclick={() => void remove()}>
        {$t('actions.delete')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
