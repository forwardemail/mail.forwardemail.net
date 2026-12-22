<script lang="ts">
  /**
   * The tasks tab in Calendar on a phone, and in a window too narrow for the
   * Tasks page: one column of the same tasks, the views as chips along the
   * top, the add field at the bottom where the thumb is, and a task opened
   * in a sheet from the bottom of the screen.
   */
  import { onDestroy } from 'svelte';
  import { currentAccount } from '../../../stores/mailboxActions';
  import { t } from '../../../utils/i18n';
  import {
    createTask,
    defaultListId,
    hydrateTasks,
    loadTasks,
    setTaskDone,
    setTasksPageActive,
    tasksState,
  } from '../../../stores/tasksStore';
  import { bucketOf, dayOf, dueLabel, parseQuickTask } from '../../../utils/tasks/task-dates';
  import { taskKey, type TaskItem } from '../../../utils/tasks/task-model';
  import {
    countViews,
    groupTasks,
    inView,
    SMART_VIEWS,
    type SmartView,
  } from '../../../utils/tasks/task-views';
  import TaskEditor from './TaskEditor.svelte';
  import { Button } from '$lib/components/ui/button';
  import CheckCircle from '@lucide/svelte/icons/check-circle-2';
  import Mail from '@lucide/svelte/icons/mail';
  import Flag from '@lucide/svelte/icons/flag';
  import Plus from '@lucide/svelte/icons/plus';

  interface ToastApi {
    show?: (message: string, type?: string, options?: unknown) => void;
  }

  interface Props {
    /** True while the tab is on screen. */
    active: boolean;
    navigate: (path: string) => void;
    toasts?: ToastApi | null;
  }

  let { active, navigate, toasts = null }: Props = $props();

  let view = $state<SmartView>('today');
  let listFilter = $state('');
  let quick = $state('');
  let selectedKey = $state('');
  let now = $state(new Date());

  const clock = setInterval(() => {
    const next = new Date();
    if (dayOf(next) !== dayOf(now) || next.getMinutes() !== now.getMinutes()) now = next;
  }, 30_000);
  onDestroy(() => {
    clearInterval(clock);
    setTasksPageActive(false, 'calendar');
  });

  $effect(() => {
    const account = $currentAccount;
    if (!active || !account) {
      setTasksPageActive(false, 'calendar');
      return;
    }
    void hydrateTasks(account).then(() => setTasksPageActive(true, 'calendar'));
  });

  // The account changed: what was open belongs to the other one.
  let lastAccount = '';
  $effect(() => {
    const account = $currentAccount;
    if (account === lastAccount) return;
    lastAccount = account;
    selectedKey = '';
    listFilter = '';
  });

  const lists = $derived($tasksState.lists);
  const listById = $derived(new Map(lists.map((list) => [list.id, list])));
  const writableLists = $derived(lists.filter((list) => !list.readOnly));
  const inList = (task: TaskItem) => !listFilter || task.calendarId === listFilter;
  const counts = $derived(countViews($tasksState.tasks.filter(inList), [], now));
  const groups = $derived(
    groupTasks(
      $tasksState.tasks.filter((task) => inList(task) && inView(task, view, now)),
      view,
      now,
    ),
  );
  const selected = $derived(
    $tasksState.tasks.find((task) => taskKey(task) === selectedKey) || null,
  );
  const parsed = $derived(parseQuickTask(quick, now));

  // "Today", "Tomorrow" and "Yesterday" in a due label, in the chosen language.
  const DUE_WORDS: Record<string, string> = {
    Today: 'time.today',
    Tomorrow: 'ui.tasks.due.tomorrow',
    Yesterday: 'time.yesterday',
  };
  const dueText = (label: string) =>
    label.replace(/^(Today|Tomorrow|Yesterday)(?=,|$)/, (word) => $t(DUE_WORDS[word]));

  // What the add field understood, in the chosen language.
  const chipText = (chip: { kind: string; text: string }) =>
    chip.kind === 'due'
      ? dueText(chip.text)
      : chip.kind === 'priority'
        ? $t(`ui.tasksPage.priorityChip.${parsed.priority}`)
        : chip.text;

  const emptyText = (shown: string) =>
    $t(
      `ui.tasksPage.empty.${['today', 'email', 'done', 'upcoming'].includes(shown) ? shown : 'none'}`,
    );
  const targetListId = $derived.by(() => {
    const named = parsed.list
      ? writableLists.find((list) => list.name.toLowerCase() === parsed.list.toLowerCase())
      : undefined;
    return named?.id || defaultListId($tasksState, listFilter);
  });

  const report = (err: unknown) => {
    toasts?.show?.((err as Error)?.message || $t('ui.tasksPage.somethingWentWrong'), 'error');
  };

  async function add(event?: Event) {
    event?.preventDefault();
    const text = quick.trim();
    if (!text) return;
    const info = parseQuickTask(text, now);
    if (!info.title) {
      toasts?.show?.($t('ui.tasksPage.nameRequired'), 'info');
      return;
    }
    const due = info.due || (view === 'today' ? dayOf(now) : null);
    quick = '';
    try {
      await createTask(
        {
          title: info.title,
          due,
          dueHasTime: info.due ? info.dueHasTime : false,
          priority: info.priority,
        },
        targetListId,
      );
    } catch (err) {
      quick = text;
      report(err);
    }
  }

  async function toggle(task: TaskItem) {
    try {
      await setTaskDone(task.id, !task.done, task.calendarId);
    } catch (err) {
      report(err);
    }
  }

  // The sheet closes with Escape and with the system back gesture's key.
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && selectedKey && !event.defaultPrevented) {
      event.stopPropagation();
      // The title and notes are saved as their field loses focus.
      (document.activeElement as HTMLElement | null)?.blur();
      selectedKey = '';
    }
  };
</script>

<svelte:window onkeydown={onKey} />

<div class="flex min-h-0 flex-1 flex-col" data-testid="tasks-compact">
  <div
    class="-mx-4 flex shrink-0 gap-2 overflow-x-auto px-4 pb-3"
    role="tablist"
    aria-label={$t('ui.tasksPage.taskViews')}
  >
    {#each SMART_VIEWS as smart (smart.id)}
      <button
        type="button"
        role="tab"
        aria-selected={view === smart.id}
        aria-pressed={view === smart.id}
        class="fe-tasks-chip fe-tasks-chip-lg shrink-0"
        data-testid="tasks-view-{smart.id}"
        onclick={() => (view = smart.id)}
      >
        {$t(`ui.tasksPage.viewsShort.${smart.id}`)}
        {#if counts[smart.id]}
          <span class="ml-1 opacity-70">{counts[smart.id]}</span>
        {/if}
      </button>
    {/each}
  </div>

  {#if lists.length > 1}
    <label class="flex shrink-0 items-center gap-2 pb-2 text-xs text-muted-foreground">
      {$t('ui.tasksPage.list')}
      <select
        class="fe-tasks-select fe-tasks-select-lg flex-1"
        bind:value={listFilter}
        data-testid="tasks-list-filter"
      >
        <option value="">{$t('ui.tasksPage.allLists')}</option>
        {#each lists as list (list.id)}
          <option value={list.id}>{list.name}</option>
        {/each}
      </select>
    </label>
  {/if}

  <div class="fe-mobile-page-scroll min-h-0 flex-1 overflow-y-auto" data-testid="tasks-list">
    {#if $tasksState.status === 'error' && !$tasksState.tasks.length}
      <div class="py-10 text-center text-sm text-muted-foreground" data-testid="tasks-error">
        <p>{$tasksState.error}</p>
        <Button class="mt-3" variant="outline" onclick={() => void loadTasks({ force: true })}>
          {$t('common.tryAgain')}
        </Button>
      </div>
    {:else if $tasksState.status === 'loading' && !$tasksState.tasks.length}
      <p class="py-10 text-center text-sm text-muted-foreground">
        {$t('ui.tasksPage.loading')}
      </p>
    {:else if !groups.length}
      <p class="py-12 text-center text-sm text-muted-foreground" data-testid="tasks-empty">
        {emptyText(view)}
      </p>
    {:else}
      {#each groups as group (group.key)}
        <section class="mt-2" data-testid="tasks-group-{group.key}">
          <h3
            class="pb-1 text-xs font-semibold uppercase tracking-wide {group.key === 'overdue'
              ? 'text-destructive'
              : 'text-muted-foreground'}"
          >
            {$t(`ui.tasksPage.groups.${group.key}`)}
          </h3>
          <ul>
            {#each group.tasks as task (taskKey(task))}
              {@const list = listById.get(task.calendarId)}
              <li
                class="fe-task-row-touch flex min-h-14 items-center gap-3 border-b border-border"
                class:is-done={task.done}
                data-testid="task-row"
                data-task-id={task.id}
              >
                <button
                  type="button"
                  class="-m-2.5 shrink-0 p-2.5"
                  role="checkbox"
                  aria-checked={task.done}
                  aria-label={$t(
                    task.done ? 'ui.tasksPage.reopenTask' : 'ui.tasksPage.completeTask',
                    {
                      title: task.title,
                    },
                  )}
                  data-testid="task-check"
                  disabled={list?.readOnly}
                  onclick={() => void toggle(task)}
                >
                  <span class="fe-task-check fe-task-check-lg" data-checked={task.done}>
                    {#if task.done}<CheckCircle class="h-5 w-5" />{/if}
                  </span>
                </button>
                <button
                  type="button"
                  class="flex min-w-0 flex-1 flex-col items-start gap-0.5 py-2 text-left"
                  onclick={() => (selectedKey = taskKey(task))}
                >
                  <span class="w-full truncate text-base" data-testid="task-title">
                    {task.title}
                  </span>
                  {#if task.due || task.email}
                    <span
                      class="flex min-w-0 max-w-full items-center gap-3 text-xs text-muted-foreground"
                    >
                      {#if task.due}
                        <span
                          class="shrink-0 font-medium"
                          class:text-destructive={!task.done && bucketOf(task, now) === 'overdue'}
                          data-testid="task-due"
                        >
                          {dueText(dueLabel(task, now))}
                        </span>
                      {/if}
                      {#if task.email}
                        <span class="flex min-w-0 items-center gap-1">
                          <Mail class="h-3 w-3 shrink-0" />
                          <span class="truncate">
                            {task.email.subject || $t('ui.tasksPage.emailFallback')}
                          </span>
                        </span>
                      {/if}
                    </span>
                  {/if}
                </button>
                {#if task.priority === 'high'}
                  <Flag
                    class="h-4 w-4 shrink-0 text-destructive"
                    aria-label={$t('ui.tasksPage.priorityChip.high')}
                  />
                {/if}
                {#if list && lists.length > 1}
                  <span
                    class="h-2 w-2 shrink-0 rounded-full"
                    style="background: {list.color}"
                    title={list.name}
                  ></span>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    {/if}
  </div>

  {#if view !== 'done'}
    <form class="fe-tasks-add shrink-0 border-t border-border pt-3" onsubmit={add}>
      {#if parsed.understood.length}
        <div class="flex flex-wrap gap-1 pb-2">
          {#each parsed.understood as chip (chip.kind)}
            <span
              class="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"
              data-testid="tasks-quick-chip"
            >
              {chipText(chip)}
            </span>
          {/each}
        </div>
      {/if}
      <div
        class="flex h-12 items-center gap-2 rounded-lg border border-border bg-background pl-3 pr-1.5 focus-within:ring-2 focus-within:ring-ring"
      >
        <input
          bind:value={quick}
          class="min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground"
          placeholder={$t('ui.tasksPage.addATask')}
          aria-label={$t('ui.tasksPage.addATask')}
          enterkeyhint="done"
          autocomplete="off"
          data-testid="tasks-quick-add"
          disabled={!writableLists.length}
        />
        <Button
          type="submit"
          size="sm"
          class="h-9"
          disabled={!quick.trim()}
          aria-label={$t('ui.tasksPage.addTask')}
          data-testid="tasks-quick-submit"
        >
          <Plus class="h-4 w-4" />
        </Button>
      </div>
    </form>
  {/if}
</div>

{#if selected}
  <div
    class="fixed inset-0 z-[70] bg-black/40"
    role="presentation"
    onclick={() => (selectedKey = '')}
  ></div>
  <div
    class="fe-task-sheet fixed inset-x-0 bottom-0 z-[71] max-h-[88dvh] overflow-y-auto rounded-t-2xl border-t border-border bg-background px-4 pt-2"
    role="dialog"
    aria-modal="true"
    aria-label={$t('ui.tasksPage.taskDetails')}
    style="padding-bottom: calc(1rem + var(--sai-bottom, env(safe-area-inset-bottom, 0px)))"
  >
    <div class="mx-auto mb-2 h-1 w-10 rounded-full bg-muted-foreground/30" aria-hidden="true"></div>
    <TaskEditor
      task={selected}
      {lists}
      layout="sheet"
      {navigate}
      {toasts}
      onClose={() => (selectedKey = '')}
      onMoved={(from, to) => {
        if (selectedKey === from) selectedKey = to;
      }}
    />
  </div>
{/if}

<style>
  .fe-task-row-touch.is-done [data-testid='task-title'] {
    color: var(--muted-foreground);
    text-decoration: line-through;
  }
</style>
