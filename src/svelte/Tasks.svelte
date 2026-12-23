<script lang="ts">
  /**
   * The Tasks page (web and desktop): the account's tasks in its lists, with
   * a quick-add field that reads dates in plain words, and the email a task
   * was made from one click away.
   *
   * Lists are the account's calendars that take tasks, so the same tasks
   * show on the days of the Calendar and in other CalDAV apps. A phone or a
   * narrow window gets one column (components/tasks/TasksCompact.svelte).
   */
  import { onDestroy, tick } from 'svelte';
  import { titlebarOverlay } from '../utils/titlebar';
  import { t } from '../utils/i18n';
  import { currentAccount } from '../stores/mailboxActions';
  import {
    createTask,
    createTaskList,
    defaultListId,
    loadTasks,
    setTaskDone,
    tasksState,
  } from '../stores/tasksStore';
  import { bucketOf, dayOf, dueLabel, parseQuickTask } from '../utils/tasks/task-dates';
  import { taskKey, type TaskItem, type TaskPriority } from '../utils/tasks/task-model';
  import {
    countViews,
    groupTasks,
    inView,
    matchesQuery,
    SMART_VIEWS,
    type SmartView,
    type TaskView,
  } from '../utils/tasks/task-views';
  import TaskEditor from './components/tasks/TaskEditor.svelte';
  import TasksCompact from './components/tasks/TasksCompact.svelte';
  import { isTauriMobile } from '../utils/platform.js';
  import { DRAWER_MAX_WIDTH, getLayoutWidth, onLayoutWidthChange } from '../utils/viewport-guard';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import Sun from '@lucide/svelte/icons/sun';
  import CalendarDays from '@lucide/svelte/icons/calendar-days';
  import Inbox from '@lucide/svelte/icons/inbox';
  import Mail from '@lucide/svelte/icons/mail';
  import CheckCircle from '@lucide/svelte/icons/check-circle-2';
  import Plus from '@lucide/svelte/icons/plus';
  import Search from '@lucide/svelte/icons/search';
  import Flag from '@lucide/svelte/icons/flag';
  import Bell from '@lucide/svelte/icons/bell';
  import Repeat from '@lucide/svelte/icons/repeat';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';

  interface ToastApi {
    show?: (message: string, type?: string, options?: unknown) => void;
  }

  interface Props {
    navigate?: (path: string) => void;
    toasts?: ToastApi | null;
  }

  let { navigate = () => {}, toasts = null }: Props = $props();

  const ICONS: Record<SmartView, typeof Sun> = {
    today: Sun,
    upcoming: CalendarDays,
    all: Inbox,
    email: Mail,
    done: CheckCircle,
  };

  let view = $state<TaskView>('today');
  let query = $state('');
  let quick = $state('');
  let quickInput = $state<HTMLInputElement | null>(null);
  let selectedKey = $state('');
  let newListName = $state('');
  let addingList = $state(false);
  let now = $state(new Date());

  // "Today" moves on at midnight with the page open.
  const clock = setInterval(() => {
    const next = new Date();
    if (dayOf(next) !== dayOf(now) || next.getMinutes() !== now.getMinutes()) now = next;
  }, 30_000);

  const fitsColumns = () => !isTauriMobile && getLayoutWidth() > DRAWER_MAX_WIDTH;
  let compact = $state(!fitsColumns());
  const measure = () => (compact = !fitsColumns());
  const stopLayoutWidth = onLayoutWidthChange(measure);

  onDestroy(() => {
    clearInterval(clock);
    stopLayoutWidth();
  });

  const lists = $derived($tasksState.lists);
  const listById = $derived(new Map(lists.map((list) => [list.id, list])));
  const writableLists = $derived(lists.filter((list) => !list.readOnly));
  const counts = $derived(
    countViews(
      $tasksState.tasks,
      lists.map((list) => list.id),
      now,
    ),
  );

  const shown = $derived(
    $tasksState.tasks.filter((task) => inView(task, view, now) && matchesQuery(task, query)),
  );

  const groups = $derived(groupTasks(shown, view, now));

  const viewTitle = $derived(
    view.startsWith('list:')
      ? listById.get(view.slice(5))?.name || $t('ui.tasksPage.listFallback')
      : $t(`ui.tasksPage.views.${view}`),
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

  const emptyText = (shown: string, search = '') => {
    if (search.trim()) return $t('ui.tasksPage.empty.noMatch', { query: search.trim() });
    return $t(
      `ui.tasksPage.empty.${['today', 'email', 'done', 'upcoming'].includes(shown) ? shown : 'none'}`,
    );
  };

  // A new task goes in the list on screen, or the one named after #.
  const targetListId = $derived.by(() => {
    const named = parsed.list
      ? writableLists.find((list) => list.name.toLowerCase() === parsed.list.toLowerCase())
      : undefined;
    if (named) return named.id;
    return defaultListId($tasksState, view.startsWith('list:') ? view.slice(5) : '');
  });

  // The account changed: what was selected belongs to the other one.
  let lastAccount = '';
  $effect(() => {
    const account = $currentAccount;
    if (account === lastAccount) return;
    lastAccount = account;
    selectedKey = '';
    if (view.startsWith('list:')) view = 'today';
  });

  const report = (err: unknown) => {
    toasts?.show?.((err as Error)?.message || $t('ui.tasksPage.somethingWentWrong'), 'error');
  };

  async function addQuick(event?: Event) {
    event?.preventDefault();
    const text = quick.trim();
    if (!text) return;
    const info = parseQuickTask(text, now);
    if (!info.title) {
      toasts?.show?.($t('ui.tasksPage.nameRequired'), 'info');
      return;
    }
    // A task added in the Today view without a date is for today.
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

  async function addList(event: Event) {
    event.preventDefault();
    const name = newListName.trim();
    if (!name) return;
    addingList = false;
    newListName = '';
    try {
      await createTaskList(name);
    } catch (err) {
      report(err);
    }
  }

  const isTyping = (target: EventTarget | null) => {
    const el = target as HTMLElement | null;
    return Boolean(
      el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || '')),
    );
  };

  async function onKey(event: KeyboardEvent) {
    const root = document.querySelector('#tasks-root') as HTMLElement | null;
    if (compact || !root || root.style.display === 'none') return;
    // (a dialog that Escape closes takes the key)
    if (event.defaultPrevented) return;
    if (event.key === 'Escape' && selectedKey && !isTyping(event.target)) {
      selectedKey = '';
      return;
    }
    if (isTyping(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'n' || event.key === '/') {
      event.preventDefault();
      await tick();
      quickInput?.focus();
    }
  }

  const PRIORITY_CLASS: Record<TaskPriority, string> = {
    high: 'text-destructive',
    medium: 'text-amber-600 dark:text-amber-400',
    low: 'text-sky-600 dark:text-sky-400',
    none: '',
  };

  const accountLabel = $derived($currentAccount);
</script>

<svelte:window onkeydown={onKey} onresize={measure} />

<div class="fe-tasks flex h-full flex-col" style="min-height: 0; overflow: hidden;">
  <div
    class="flex h-14 shrink-0 items-center justify-between border-b border-border bg-background px-4"
    data-fe-page-header
    data-tauri-drag-region={$titlebarOverlay ? '' : undefined}
    style="padding-top: env(safe-area-inset-top, 0px); box-sizing: content-box;"
  >
    <div class="flex items-center gap-3">
      <Button
        variant="ghost"
        size="icon"
        onclick={() => navigate('/mailbox')}
        aria-label={$t('common.back')}
        data-fe-back
      >
        <ChevronLeft class="h-5 w-5" />
      </Button>
      <div class="flex flex-col">
        <h1 class="text-lg font-semibold" data-testid="tasks-header">{$t('ui.tasksPage.title')}</h1>
        <span class="text-xs text-muted-foreground">{accountLabel}</span>
      </div>
    </div>
    <div class="flex items-center gap-2">
      {#if !compact}
        <div class="relative">
          <Search
            class="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            class="h-8 w-56 pl-8"
            placeholder={$t('ui.tasksPage.searchTasks')}
            aria-label={$t('ui.tasksPage.searchTasks')}
            data-testid="tasks-search"
            bind:value={query}
          />
        </div>
      {/if}
      <Button
        variant="ghost"
        size="icon"
        aria-label={$t('actions.refresh')}
        data-tooltip={$t('actions.refresh')}
        onclick={() => void loadTasks({ force: true })}
      >
        <RefreshCw class="h-4 w-4 {$tasksState.status === 'loading' ? 'animate-spin' : ''}" />
      </Button>
    </div>
  </div>

  {#if compact}
    <div class="fe-mobile-page-scroll fe-above-footer flex min-h-0 min-w-0 flex-1 flex-col p-4">
      <TasksCompact {navigate} {toasts} />
    </div>
  {:else}
    <div class="flex min-h-0 flex-1">
      <!-- Views and lists -->
      <nav
        class="flex w-56 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-border p-2"
        aria-label={$t('ui.tasksPage.taskLists')}
        data-testid="tasks-nav"
      >
        {#each SMART_VIEWS as smart (smart.id)}
          {@const Icon = ICONS[smart.id]}
          <button
            type="button"
            class="fe-tasks-nav-item"
            aria-current={view === smart.id ? 'page' : undefined}
            data-testid="tasks-view-{smart.id}"
            onclick={() => (view = smart.id)}
          >
            <Icon class="h-4 w-4 shrink-0" />
            <span class="flex-1 truncate">{$t(`ui.tasksPage.views.${smart.id}`)}</span>
            {#if counts[smart.id]}
              <span class="text-xs text-muted-foreground">{counts[smart.id]}</span>
            {/if}
          </button>
        {/each}

        <div
          class="mt-4 px-2 pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground"
        >
          {$t('ui.tasksPage.lists')}
        </div>
        {#each lists as list (list.id)}
          <button
            type="button"
            class="fe-tasks-nav-item"
            aria-current={view === `list:${list.id}` ? 'page' : undefined}
            data-testid="tasks-list-{list.id}"
            onclick={() => (view = `list:${list.id}`)}
          >
            <span class="h-2.5 w-2.5 shrink-0 rounded-full" style="background: {list.color}"></span>
            <span class="flex-1 truncate">{list.name}</span>
            {#if counts[list.id]}
              <span class="text-xs text-muted-foreground">{counts[list.id]}</span>
            {/if}
          </button>
        {/each}
        {#if addingList}
          <form class="px-1 pt-1" onsubmit={addList}>
            <!-- svelte-ignore a11y_autofocus -->
            <Input
              class="h-8"
              placeholder={$t('ui.tasksPage.listName')}
              aria-label={$t('ui.tasksPage.newListName')}
              data-testid="tasks-new-list-name"
              autofocus
              bind:value={newListName}
              onblur={() => {
                if (!newListName.trim()) addingList = false;
              }}
              onkeydown={(event: KeyboardEvent) => {
                if (event.key === 'Escape') addingList = false;
              }}
            />
          </form>
        {:else}
          <button
            type="button"
            class="fe-tasks-nav-item text-muted-foreground"
            data-testid="tasks-new-list"
            onclick={() => (addingList = true)}
          >
            <Plus class="h-4 w-4" />
            <span>{$t('ui.tasksPage.newList')}</span>
          </button>
        {/if}
      </nav>

      <!-- The tasks -->
      <section class="flex min-w-0 flex-1 flex-col" aria-label={viewTitle}>
        <div class="shrink-0 px-6 pb-2 pt-5">
          <h2 class="text-xl font-semibold" data-testid="tasks-view-title">{viewTitle}</h2>
          {#if view === 'today'}
            <p class="text-sm text-muted-foreground">
              {now.toLocaleDateString(undefined, {
                weekday: 'long',
                month: 'long',
                day: 'numeric',
              })}
            </p>
          {/if}
        </div>

        {#if view !== 'done'}
          <form class="shrink-0 px-6 pb-3" onsubmit={addQuick}>
            <div
              class="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 focus-within:ring-2 focus-within:ring-ring"
            >
              <Plus class="h-4 w-4 shrink-0 text-muted-foreground" />
              <input
                bind:this={quickInput}
                bind:value={quick}
                class="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                placeholder={$t('ui.tasksPage.quickAddPlaceholder')}
                aria-label={$t('ui.tasksPage.addATask')}
                data-testid="tasks-quick-add"
                disabled={!writableLists.length}
              />
              {#each parsed.understood as chip (chip.kind)}
                <span
                  class="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                  data-testid="tasks-quick-chip"
                >
                  {chip.kind === 'list' &&
                  !writableLists.some((l) => l.name.toLowerCase() === chip.text.toLowerCase())
                    ? `#${chip.text}?`
                    : chipText(chip)}
                </span>
              {/each}
            </div>
            {#if quick.trim() && writableLists.length > 1}
              <p class="mt-1 text-xs text-muted-foreground">
                {$t('ui.tasksPage.addsTo', {
                  list: listById.get(targetListId)?.name || $t('ui.tasksPage.title'),
                })}
              </p>
            {/if}
          </form>
        {/if}

        <div class="min-h-0 flex-1 overflow-y-auto px-4 pb-8" data-testid="tasks-list">
          {#if $tasksState.status === 'error' && !$tasksState.tasks.length}
            <div
              class="px-2 py-10 text-center text-sm text-muted-foreground"
              data-testid="tasks-error"
            >
              <p>{$tasksState.error}</p>
              <Button
                class="mt-3"
                variant="outline"
                size="sm"
                onclick={() => void loadTasks({ force: true })}
              >
                {$t('common.tryAgain')}
              </Button>
            </div>
          {:else if $tasksState.status === 'loading' && !$tasksState.tasks.length}
            <p class="px-2 py-10 text-center text-sm text-muted-foreground">
              {$t('ui.tasksPage.loading')}
            </p>
          {:else if !groups.length}
            <div
              class="px-2 py-16 text-center text-sm text-muted-foreground"
              data-testid="tasks-empty"
            >
              {emptyText(view, query)}
              {#if view === 'today' && !query.trim()}
                {$t('ui.tasksPage.todayHint')}
              {/if}
            </div>
          {:else}
            {#each groups as group (group.key)}
              <div class="mt-3" data-testid="tasks-group-{group.key}">
                <h3
                  class="px-2 pb-1 text-xs font-semibold uppercase tracking-wide {group.key ===
                  'overdue'
                    ? 'text-destructive'
                    : 'text-muted-foreground'}"
                >
                  {$t(`ui.tasksPage.groups.${group.key}`)}
                  <span class="font-normal">{group.tasks.length}</span>
                </h3>
                <ul class="flex flex-col">
                  {#each group.tasks as task (taskKey(task))}
                    {@const list = listById.get(task.calendarId)}
                    <li
                      class="fe-task-row group"
                      class:is-selected={taskKey(task) === selectedKey}
                      class:is-done={task.done}
                      data-testid="task-row"
                      data-task-id={task.id}
                    >
                      <button
                        type="button"
                        class="fe-task-check"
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
                        {#if task.done}<CheckCircle class="h-4 w-4" />{/if}
                      </button>
                      <button
                        type="button"
                        class="flex min-w-0 flex-1 flex-col items-start text-left"
                        onclick={() => (selectedKey = taskKey(task))}
                      >
                        <span class="w-full truncate text-sm" data-testid="task-title">
                          {task.title}
                        </span>
                        <span
                          class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground"
                        >
                          {#if task.due}
                            <span
                              class:text-destructive={!task.done &&
                                bucketOf(task, now) === 'overdue'}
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
                          {#if task.reminder}<Bell
                              class="h-3 w-3"
                              aria-label={$t('ui.tasksPage.hasReminder')}
                            />{/if}
                          {#if task.recurring}<Repeat
                              class="h-3 w-3"
                              aria-label={$t('ui.tasksPage.repeats')}
                            />{/if}
                          {#if !view.startsWith('list:') && list && lists.length > 1}
                            <span class="flex items-center gap-1">
                              <span
                                class="h-1.5 w-1.5 rounded-full"
                                style="background: {list.color}"
                              ></span>
                              {list.name}
                            </span>
                          {/if}
                        </span>
                      </button>
                      {#if task.priority !== 'none'}
                        <Flag
                          class="h-3.5 w-3.5 shrink-0 {PRIORITY_CLASS[task.priority]}"
                          aria-label={$t(`ui.tasksPage.priorityLabel.${task.priority}`)}
                        />
                      {/if}
                    </li>
                  {/each}
                </ul>
              </div>
            {/each}
          {/if}
        </div>
      </section>

      <!-- The task picked -->
      {#if selected}
        <aside
          class="flex w-80 shrink-0 flex-col overflow-y-auto border-l border-border p-4"
          aria-label={$t('ui.tasksPage.taskDetails')}
        >
          <TaskEditor
            task={selected}
            {lists}
            {navigate}
            {toasts}
            onClose={() => (selectedKey = '')}
            onMoved={(from, to) => {
              if (selectedKey === from) selectedKey = to;
            }}
          />
        </aside>
      {/if}
    </div>
  {/if}
</div>

<style>
  .fe-tasks-nav-item {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    width: 100%;
    border-radius: 0.375rem;
    padding: 0.375rem 0.5rem;
    font-size: 0.875rem;
    text-align: left;
  }
  .fe-tasks-nav-item:hover {
    background: var(--muted);
  }
  .fe-tasks-nav-item[aria-current='page'] {
    background: var(--accent);
    color: var(--accent-foreground);
    font-weight: 500;
  }
  .fe-task-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    border-radius: 0.5rem;
    padding: 0.5rem;
  }
  .fe-task-row:hover {
    background: var(--muted);
  }
  .fe-task-row.is-selected {
    background: var(--accent);
  }
  .fe-task-row.is-done [data-testid='task-title'] {
    color: var(--muted-foreground);
    text-decoration: line-through;
  }
</style>
