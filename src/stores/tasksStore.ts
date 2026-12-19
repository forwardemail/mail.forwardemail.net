/**
 * The tasks of the account on screen, for the Tasks page and for "Add to
 * tasks" in the reader.
 *
 * Tasks are the VTODOs in the account's calendars, read and written through
 * the same calendar backend as Calendar (backends/calendar.ts). Each list
 * is a calendar. Changes show at once and are rolled back when the server
 * refuses them; writes to one task run in order, so a quick tick and untick
 * cannot land the wrong way round.
 *
 * What was last read is kept on this device under a `calendar_events_` key,
 * the family Calendar's caches use, so it is encrypted while App Lock is on
 * and removed with the account. The reader reads only that copy to mark the
 * messages that have a task: opening the mailbox makes no request for it.
 */
import { derived, get, writable } from 'svelte/store';
import { calendarBackendFor, type CalendarBackend } from '../backends/calendar';
import { db } from '../utils/db';
import { isDemoBlockedError } from '../utils/demo-mode';
import { i18n } from '../utils/i18n';
import { currentAccount } from './mailboxActions';
import {
  bareMessageId,
  buildTaskIcal,
  completionIcal,
  newTaskUid,
  taskFromRecord,
  type TaskFields,
  type TaskItem,
} from '../utils/tasks/task-model';

export interface TaskList {
  id: string;
  name: string;
  color: string;
  readOnly: boolean;
}

export interface TasksState {
  account: string;
  lists: TaskList[];
  tasks: TaskItem[];
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string;
}

const EMPTY: TasksState = { account: '', lists: [], tasks: [], status: 'idle', error: '' };
const FRESH_MS = 60_000;

/** Calendar colours, the same order Calendar gives calendars without one. */
const PALETTE = ['#1c7ed6', '#f59f00', '#d6336c', '#2f9e44', '#5f3dc4', '#0ca678'];

export const tasksState = writable<TasksState>({ ...EMPTY });

/** The tasks that link to each email, by Message-ID and by server id. */
export const tasksByEmail = derived(tasksState, ($s) => {
  const map = new Map<string, TaskItem[]>();
  const add = (key: string, task: TaskItem) => {
    if (!key) return;
    const list = map.get(key) || [];
    list.push(task);
    map.set(key, list);
  };
  for (const task of $s.tasks) {
    if (!task.email) continue;
    add(`mid:${task.email.messageId.toLowerCase()}`, task);
    if (task.email.id) add(`id:${task.email.folder}/${task.email.id}`, task);
  }
  return map;
});

/** The tasks made from this message. */
export function tasksForMessage(
  map: Map<string, TaskItem[]>,
  message: { messageId?: string | null; folder?: string | null; id?: string | number | null },
): TaskItem[] {
  const mid = bareMessageId(message.messageId).toLowerCase();
  const byMid = mid ? map.get(`mid:${mid}`) : undefined;
  if (byMid?.length) return byMid;
  return map.get(`id:${message.folder || ''}/${message.id ?? ''}`) || [];
}

const cacheKey = (account: string) => `calendar_events_${account}_tasks`;

let loadedAt = 0;
let generation = 0;
let inflight: Promise<void> | null = null;
let hydrated = '';

/** Optimistic changes the server has not confirmed: null is a delete. */
const pending = new Map<string, { token: number; task: TaskItem | null; insert?: boolean }>();
let token = 0;
const writeChains = new Map<string, Promise<unknown>>();

const listName = (name: string) =>
  name === 'DEFAULT_TASK_CALENDAR_NAME'
    ? 'Tasks'
    : name === 'DEFAULT_CALENDAR_NAME'
      ? 'Calendar'
      : name || 'Tasks';

function listsFrom(records: unknown[]): TaskList[] {
  return (records || [])
    .map((raw, index) => {
      const c = (raw || {}) as Record<string, unknown>;
      const id = String(c.id || c.calendar_id || c.uid || '');
      const color = typeof c.color === 'string' && /^#?[0-9a-f]{6}$/i.test(c.color) ? c.color : '';
      return {
        id,
        name: listName(String(c.name || c.displayName || '')),
        color: color
          ? color.startsWith('#')
            ? color
            : `#${color}`
          : PALETTE[index % PALETTE.length],
        readOnly: c.read_only === true,
        // A calendar that says it takes no tasks is not a list.
        takesTasks: c.has_vtodo !== false,
      };
    })
    .filter((list) => list.id && list.takesTasks)
    .map(({ takesTasks: _takesTasks, ...list }) => list);
}

const overlay = (tasks: TaskItem[]) => {
  if (!pending.size) return tasks;
  const out = tasks
    .map((task) => (pending.has(task.id) ? pending.get(task.id)!.task : task))
    .filter((task): task is TaskItem => Boolean(task));
  for (const [id, entry] of pending) {
    if (entry.insert && entry.task && !out.some((t) => t.id === id || t.uid === entry.task!.uid)) {
      out.push(entry.task);
    }
  }
  return out;
};

const backend = (account: string): CalendarBackend => {
  const found = calendarBackendFor(account);
  if (!found) throw new Error(i18n.t('ui.tasksPage.errors.noServer'));
  return found;
};

const persist = (state: TasksState) => {
  if (!state.account) return;
  db.meta
    .put({
      key: cacheKey(state.account),
      value: { lists: state.lists, tasks: state.tasks.filter((t) => !t.id.startsWith('pending:')) },
      updatedAt: Date.now(),
    })
    .catch(() => {});
};

const update = (fn: (state: TasksState) => TasksState, save = true) => {
  tasksState.update((state) => {
    const next = fn(state);
    if (save) persist(next);
    return next;
  });
};

/** Show this account's tasks as last read on this device. Makes no request. */
export async function hydrateTasks(account: string): Promise<void> {
  if (!account) return;
  if (get(tasksState).account !== account) {
    generation += 1;
    loadedAt = 0;
    pending.clear();
    hydrated = '';
    tasksState.set({ ...EMPTY, account });
  }
  if (hydrated === account) return;
  hydrated = account;
  const mine = generation;
  try {
    const cached = await db.meta.get(cacheKey(account));
    if (mine !== generation) return;
    const value = cached?.value as { lists?: TaskList[]; tasks?: TaskItem[] } | undefined;
    if (value && get(tasksState).status !== 'ready') {
      tasksState.update((state) => ({
        ...state,
        lists: Array.isArray(value.lists) ? value.lists : [],
        tasks: overlay(Array.isArray(value.tasks) ? value.tasks : []),
      }));
    }
  } catch {
    // No copy on this device yet: the page loads one.
  }
}

/** Read the lists and tasks from the server, unless they were read a moment ago. */
export async function loadTasks({ force = false }: { force?: boolean } = {}): Promise<void> {
  const account = get(currentAccount) || get(tasksState).account;
  if (!account) return;
  await hydrateTasks(account);
  if (!force && Date.now() - loadedAt < FRESH_MS && get(tasksState).status === 'ready') return;
  if (inflight && !force) return inflight;
  const mine = generation;
  const isCurrent = () => mine === generation;
  tasksState.update((state) => ({ ...state, status: 'loading', error: '' }));
  const run = (async () => {
    try {
      const server = backend(account);
      const calendars = await server.listCalendars({ isCurrent });
      if (!calendars || !isCurrent()) return;
      const lists = listsFrom(calendars);
      const events = await server.listEvents(null, { isCurrent });
      if (!events || !isCurrent()) return;
      const tasks = events
        .map((record) => taskFromRecord(record))
        .filter((task): task is TaskItem => Boolean(task))
        .filter((task) => lists.some((list) => list.id === task.calendarId));
      loadedAt = Date.now();
      update((state) => ({ ...state, lists, tasks: overlay(tasks), status: 'ready', error: '' }));
    } catch (err) {
      if (!isCurrent()) return;
      tasksState.update((state) => ({
        ...state,
        status: 'error',
        error: (err as Error)?.message || i18n.t('ui.tasksPage.errors.loadFailed'),
      }));
    }
  })();
  inflight = run;
  try {
    await run;
  } finally {
    if (inflight === run) inflight = null;
  }
}

/** Mark the copy stale, so the next look at the page reads the server again. */
export function invalidateTasks(): void {
  loadedAt = 0;
}

/**
 * Tell Calendar a task changed here, so its views and the reminders it
 * schedules follow. Calendar reloads only while it is on screen.
 */
const tellCalendar = () => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('webmail:calendar-events-changed', { detail: { source: 'tasks' } }),
  );
};

/**
 * Calendar's own backend, marking this copy stale after each write it makes,
 * so a task changed in Calendar shows changed here.
 */
export function watchCalendarWrites<T extends object>(backend: T): T {
  const writes = new Set(['createEvent', 'updateEvent', 'deleteEvent']);
  return new Proxy(backend, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (!writes.has(String(prop))) return value.bind(target);
      return (...args: unknown[]) => {
        const result = value.apply(target, args);
        return Promise.resolve(result).finally(invalidateTasks);
      };
    },
  });
}

const serialize = (id: string, run: () => Promise<unknown>) => {
  const previous = writeChains.get(id) || Promise.resolve();
  const next = previous.then(run, run);
  const tail = next.catch(() => {});
  writeChains.set(id, tail);
  tail.then(() => {
    if (writeChains.get(id) === tail) writeChains.delete(id);
  });
  return next;
};

const replaceTask = (id: string, task: TaskItem | null) =>
  update((state) => ({
    ...state,
    tasks: task
      ? state.tasks.some((t) => t.id === id)
        ? state.tasks.map((t) => (t.id === id ? task : t))
        : [...state.tasks, task]
      : state.tasks.filter((t) => t.id !== id),
  }));

const findTask = (id: string) => get(tasksState).tasks.find((task) => task.id === id) || null;

const failure = (err: unknown, fallback: string) => {
  if (isDemoBlockedError(err)) return new Error(i18n.t('ui.tasksPage.errors.demo'));
  return err instanceof Error && err.message ? err : new Error(fallback);
};

/** A writable list for a new task: the one asked for, else the first that takes one. */
export function defaultListId(state: TasksState, wanted = ''): string {
  const writable = state.lists.filter((list) => !list.readOnly);
  const byName = (name: string) =>
    writable.find((list) => list.name.toLowerCase() === name.toLowerCase());
  return (
    writable.find((list) => list.id === wanted)?.id ||
    (wanted && byName(wanted)?.id) ||
    byName('Tasks')?.id ||
    writable[0]?.id ||
    ''
  );
}

/** Add a task. Resolves with it once the server has it. */
export async function createTask(fields: TaskFields, listId: string): Promise<TaskItem> {
  const state = get(tasksState);
  const account = state.account;
  if (!listId) throw new Error(i18n.t('ui.tasksPage.errors.noListToAdd'));
  const uid = newTaskUid();
  const ical = buildTaskIcal(fields, { uid });
  const provisional = taskFromRecord({
    id: `pending:${uid}`,
    calendar_id: listId,
    ical,
    component_type: 'VTODO',
  })!;
  const mine = ++token;
  pending.set(provisional.id, { token: mine, task: provisional, insert: true });
  replaceTask(provisional.id, provisional);
  try {
    const response = (await backend(account).createEvent(listId, ical)) as Record<
      string,
      unknown
    > | null;
    if (account !== get(tasksState).account) return provisional;
    const result = (response?.Result as Record<string, unknown>) || response || {};
    const real = result.id
      ? taskFromRecord({ component_type: 'VTODO', ical, calendar_id: listId, ...result })
      : null;
    pending.delete(provisional.id);
    update((s) => ({
      ...s,
      tasks: s.tasks
        .filter((t) => t.id !== provisional.id)
        .concat(real ? [{ ...real, calendarId: listId }] : []),
    }));
    // A server that answers without the new object's id: read it back.
    if (!real) void loadTasks({ force: true });
    tellCalendar();
    return real || provisional;
  } catch (err) {
    pending.delete(provisional.id);
    replaceTask(provisional.id, null);
    throw failure(err, i18n.t('ui.tasksPage.errors.addFailed'));
  }
}

async function write(task: TaskItem, ical: string, fallback: string): Promise<TaskItem> {
  const account = get(tasksState).account;
  const next = taskFromRecord({
    id: task.id,
    calendar_id: task.calendarId,
    ical,
    component_type: 'VTODO',
    created: task.created,
  })!;
  const mine = ++token;
  pending.set(task.id, { token: mine, task: next });
  replaceTask(task.id, next);
  try {
    await serialize(task.id, () => backend(account).updateEvent(task.id, task.calendarId, ical));
    if (pending.get(task.id)?.token === mine) pending.delete(task.id);
    tellCalendar();
    return next;
  } catch (err) {
    // A later change sends the whole task, so only the latest rolls back.
    if (pending.get(task.id)?.token === mine) {
      pending.delete(task.id);
      if (account === get(tasksState).account) replaceTask(task.id, task);
    }
    throw failure(err, fallback);
  }
}

export async function updateTask(id: string, fields: TaskFields): Promise<TaskItem> {
  const task = findTask(id);
  if (!task) throw new Error(i18n.t('ui.tasksPage.errors.gone'));
  if (id.startsWith('pending:')) throw new Error(i18n.t('ui.tasksPage.errors.stillAdding'));
  return write(
    task,
    buildTaskIcal(fields, { uid: task.uid, stored: task.ical }),
    i18n.t('ui.tasksPage.errors.saveFailed'),
  );
}

export async function setTaskDone(id: string, done: boolean): Promise<TaskItem> {
  const task = findTask(id);
  if (!task) throw new Error(i18n.t('ui.tasksPage.errors.gone'));
  if (task.done === done) return task;
  return write(
    task,
    completionIcal(task, done),
    done
      ? i18n.t('ui.tasksPage.errors.completeFailed')
      : i18n.t('ui.tasksPage.errors.reopenFailed'),
  );
}

export async function deleteTask(id: string): Promise<void> {
  const task = findTask(id);
  if (!task) return;
  const account = get(tasksState).account;
  const mine = ++token;
  pending.set(id, { token: mine, task: null });
  replaceTask(id, null);
  try {
    await serialize(id, () => backend(account).deleteEvent(id, task.calendarId));
    if (pending.get(id)?.token === mine) pending.delete(id);
    tellCalendar();
  } catch (err) {
    if (pending.get(id)?.token === mine) {
      pending.delete(id);
      if (account === get(tasksState).account) replaceTask(id, task);
    }
    throw failure(err, i18n.t('ui.tasksPage.errors.deleteFailed'));
  }
}

/** Put a task in another list: added there, then removed from this one. */
export async function moveTask(id: string, listId: string): Promise<TaskItem> {
  const task = findTask(id);
  if (!task) throw new Error(i18n.t('ui.tasksPage.errors.gone'));
  if (task.calendarId === listId) return task;
  const moved = await createTask(
    {
      title: task.title,
      notes: task.notes,
      due: task.due,
      dueHasTime: task.dueHasTime,
      done: task.done,
      completedAt: task.completedAt,
      priority: task.priority,
      reminder: task.reminder,
      email: task.email,
    },
    listId,
  );
  await deleteTask(id);
  return moved;
}

export async function createTaskList(name: string): Promise<void> {
  const account = get(tasksState).account;
  const used = new Set(get(tasksState).lists.map((list) => list.color));
  const color = PALETTE.find((c) => !used.has(c)) || PALETTE[0];
  try {
    await backend(account).createCalendar({ name: name.trim(), color });
  } catch (err) {
    throw failure(err, i18n.t('ui.tasksPage.errors.addListFailed'));
  }
  await loadTasks({ force: true });
}

// Another device or app changed a calendar: the copy is stale. The page on
// screen reads it again; elsewhere the next visit does.
let remoteTimer: ReturnType<typeof setTimeout> | null = null;
// Where tasks are on screen: the Tasks page, or the tasks tab in Calendar.
const activeViews = new Set<string>();
let pageActive = false;
export function setTasksPageActive(active: boolean, view: 'page' | 'calendar' = 'page'): void {
  const was = activeViews.has(view);
  if (active) activeViews.add(view);
  else activeViews.delete(view);
  pageActive = activeViews.size > 0;
  if (active && !was) void loadTasks();
}
if (typeof window !== 'undefined') {
  const onRemote = () => {
    invalidateTasks();
    if (!pageActive) return;
    if (remoteTimer) clearTimeout(remoteTimer);
    remoteTimer = setTimeout(() => void loadTasks({ force: true }), 800);
  };
  window.addEventListener('fe:calendar-event-changed', onRemote);
  window.addEventListener('fe:calendar-changed', onRemote);
  currentAccount.subscribe((account) => {
    if (account && account !== get(tasksState).account) {
      void hydrateTasks(account).then(() => {
        if (pageActive) void loadTasks();
      });
    }
  });
}

/** For tests: forget everything. */
export function resetTasksStore(): void {
  generation += 1;
  loadedAt = 0;
  pending.clear();
  writeChains.clear();
  hydrated = '';
  inflight = null;
  tasksState.set({ ...EMPTY });
}
