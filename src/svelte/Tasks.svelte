<script lang="ts">
  /**
   * The Tasks page (web and desktop): the account's tasks in its lists, with
   * a quick-add field that reads dates in plain words, and the email a task
   * was made from one click away.
   *
   * Lists are the account's calendars that take tasks, so the same tasks
   * show in Calendar's tasks tab and in other CalDAV apps. Narrow screens
   * get a simpler view of the same tasks in that tab (main.ts sends /tasks
   * there; components/tasks/TasksCompact.svelte).
   */
  import { onDestroy, tick } from 'svelte';
  import { titlebarOverlay } from '../utils/titlebar';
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
  import type { TaskItem, TaskPriority } from '../utils/tasks/task-model';
  import {
    countViews,
    emptyMessage,
    groupTasks,
    inView,
    matchesQuery,
    SMART_VIEWS,
    type SmartView,
    type TaskView,
  } from '../utils/tasks/task-views';
  import TaskEditor from './components/tasks/TaskEditor.svelte';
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
  let selectedId = $state('');
  let newListName = $state('');
  let addingList = $state(false);
  let now = $state(new Date());

  // "Today" moves on at midnight with the page open.
  const clock = setInterval(() => {
    const next = new Date();
    if (dayOf(next) !== dayOf(now) || next.getMinutes() !== now.getMinutes()) now = next;
  }, 30_000);
  onDestroy(() => clearInterval(clock));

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
      ? listById.get(view.slice(5))?.name || 'List'
      : SMART_VIEWS.find((smart) => smart.id === view)?.label || 'Tasks',
  );

  const selected = $derived($tasksState.tasks.find((task) => task.id === selectedId) || null);

  const parsed = $derived(parseQuickTask(quick, now));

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
    selectedId = '';
    if (view.startsWith('list:')) view = 'today';
  });

  const report = (err: unknown) => {
    toasts?.show?.((err as Error)?.message || 'Something went wrong.', 'error');
  };

  async function addQuick(event?: Event) {
    event?.preventDefault();
    const text = quick.trim();
    if (!text) return;
    const info = parseQuickTask(text, now);
    if (!info.title) {
      toasts?.show?.('Give the task a name as well.', 'info');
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
      await setTaskDone(task.id, !task.done);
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
    if (!root || root.style.display === 'none') return;
    if (event.key === 'Escape' && selectedId && !isTyping(event.target)) {
      selectedId = '';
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

<svelte:window onkeydown={onKey} />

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
        aria-label="Back"
        data-fe-back
      >
        <ChevronLeft class="h-5 w-5" />
      </Button>
      <div class="flex flex-col">
        <h1 class="text-lg font-semibold" data-testid="tasks-header">Tasks</h1>
        <span class="text-xs text-muted-foreground">{accountLabel}</span>
      </div>
    </div>
    <div class="flex items-center gap-2">
      <div class="relative">
        <Search
          class="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          class="h-8 w-56 pl-8"
          placeholder="Search tasks"
          aria-label="Search tasks"
          data-testid="tasks-search"
          bind:value={query}
        />
      </div>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Refresh"
        data-tooltip="Refresh"
        onclick={() => void loadTasks({ force: true })}
      >
        <RefreshCw class="h-4 w-4 {$tasksState.status === 'loading' ? 'animate-spin' : ''}" />
      </Button>
    </div>
  </div>

  <div class="flex min-h-0 flex-1">
    <!-- Views and lists -->
    <nav
      class="flex w-56 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-border p-2"
      aria-label="Task lists"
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
          <span class="flex-1 truncate">{smart.label}</span>
          {#if counts[smart.id]}
            <span class="text-xs text-muted-foreground">{counts[smart.id]}</span>
          {/if}
        </button>
      {/each}

      <div class="mt-4 px-2 pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        Lists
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
            placeholder="List name"
            aria-label="New list name"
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
          <span>New list</span>
        </button>
      {/if}
    </nav>

    <!-- The tasks -->
    <section class="flex min-w-0 flex-1 flex-col" aria-label={viewTitle}>
      <div class="shrink-0 px-6 pb-2 pt-5">
        <h2 class="text-xl font-semibold" data-testid="tasks-view-title">{viewTitle}</h2>
        {#if view === 'today'}
          <p class="text-sm text-muted-foreground">
            {now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}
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
              placeholder="Add a task: “Send the deck friday 3pm !high”"
              aria-label="Add a task"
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
                  : chip.text}
              </span>
            {/each}
          </div>
          {#if quick.trim() && writableLists.length > 1}
            <p class="mt-1 text-xs text-muted-foreground">
              Adds to {listById.get(targetListId)?.name || 'Tasks'}. Press Enter.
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
              Try again
            </Button>
          </div>
        {:else if $tasksState.status === 'loading' && !$tasksState.tasks.length}
          <p class="px-2 py-10 text-center text-sm text-muted-foreground">Loading tasks…</p>
        {:else if !groups.length}
          <div
            class="px-2 py-16 text-center text-sm text-muted-foreground"
            data-testid="tasks-empty"
          >
            {emptyMessage(view, query)}
            {#if view === 'today' && !query.trim()}
              Add a task above, or use “Add to tasks” on an email.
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
                {group.label}
                <span class="font-normal">{group.tasks.length}</span>
              </h3>
              <ul class="flex flex-col">
                {#each group.tasks as task (task.id)}
                  {@const list = listById.get(task.calendarId)}
                  <li
                    class="fe-task-row group"
                    class:is-selected={task.id === selectedId}
                    class:is-done={task.done}
                    data-testid="task-row"
                    data-task-id={task.id}
                  >
                    <button
                      type="button"
                      class="fe-task-check"
                      role="checkbox"
                      aria-checked={task.done}
                      aria-label={task.done ? `Reopen ${task.title}` : `Complete ${task.title}`}
                      data-testid="task-check"
                      disabled={list?.readOnly}
                      onclick={() => void toggle(task)}
                    >
                      {#if task.done}<CheckCircle class="h-4 w-4" />{/if}
                    </button>
                    <button
                      type="button"
                      class="flex min-w-0 flex-1 flex-col items-start text-left"
                      onclick={() => (selectedId = task.id)}
                    >
                      <span class="w-full truncate text-sm" data-testid="task-title">
                        {task.title}
                      </span>
                      <span
                        class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground"
                      >
                        {#if task.due}
                          <span
                            class:text-destructive={!task.done && bucketOf(task, now) === 'overdue'}
                            data-testid="task-due"
                          >
                            {dueLabel(task, now)}
                          </span>
                        {/if}
                        {#if task.email}
                          <span class="flex min-w-0 items-center gap-1">
                            <Mail class="h-3 w-3 shrink-0" />
                            <span class="truncate">{task.email.subject || 'Email'}</span>
                          </span>
                        {/if}
                        {#if task.reminder}<Bell class="h-3 w-3" aria-label="Has a reminder" />{/if}
                        {#if task.recurring}<Repeat class="h-3 w-3" aria-label="Repeats" />{/if}
                        {#if !view.startsWith('list:') && list && lists.length > 1}
                          <span class="flex items-center gap-1">
                            <span class="h-1.5 w-1.5 rounded-full" style="background: {list.color}"
                            ></span>
                            {list.name}
                          </span>
                        {/if}
                      </span>
                    </button>
                    {#if task.priority !== 'none'}
                      <Flag
                        class="h-3.5 w-3.5 shrink-0 {PRIORITY_CLASS[task.priority]}"
                        aria-label="{task.priority} priority"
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
        aria-label="Task details"
      >
        <TaskEditor
          task={selected}
          {lists}
          {navigate}
          {toasts}
          onClose={() => (selectedId = '')}
          onMoved={(id) => (selectedId = id)}
        />
      </aside>
    {/if}
  </div>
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
