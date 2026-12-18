/**
 * The views of the Tasks page and of the tasks tab on a phone: which tasks
 * each shows, how many are left in it, and how they are grouped.
 */
import { BUCKET_LABELS, bucketOf, compareTasks, type TaskBucket } from './task-dates';
import type { TaskItem } from './task-model';

export type SmartView = 'today' | 'upcoming' | 'all' | 'email' | 'done';
export type TaskView = SmartView | `list:${string}`;

export const SMART_VIEWS: { id: SmartView; label: string; short: string }[] = [
  { id: 'today', label: 'Today', short: 'Today' },
  { id: 'upcoming', label: 'Upcoming', short: 'Upcoming' },
  { id: 'all', label: 'All tasks', short: 'All' },
  { id: 'email', label: 'From email', short: 'From email' },
  { id: 'done', label: 'Completed', short: 'Done' },
];

export function inView(task: TaskItem, view: TaskView, now = new Date()): boolean {
  if (view === 'done') return task.done;
  if (task.done) return false;
  if (view === 'today') {
    const bucket = bucketOf(task, now);
    return bucket === 'overdue' || bucket === 'today';
  }
  if (view === 'upcoming') return Boolean(task.due);
  if (view === 'email') return Boolean(task.email);
  if (view === 'all') return true;
  return task.calendarId === view.slice(5);
}

export function matchesQuery(task: TaskItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [task.title, task.notes, task.email?.subject, task.email?.from]
    .filter(Boolean)
    .some((text) => String(text).toLowerCase().includes(q));
}

/** The open tasks in each smart view and each list. */
export function countViews(
  tasks: TaskItem[],
  listIds: string[],
  now = new Date(),
): Record<string, number> {
  const open = tasks.filter((task) => !task.done);
  const out: Record<string, number> = {};
  for (const view of SMART_VIEWS) {
    if (view.id !== 'done') out[view.id] = open.filter((t) => inView(t, view.id, now)).length;
  }
  for (const id of listIds) out[id] = open.filter((task) => task.calendarId === id).length;
  return out;
}

export interface TaskGroup {
  key: TaskBucket | 'done';
  label: string;
  tasks: TaskItem[];
}

const ORDER: TaskBucket[] = ['overdue', 'today', 'tomorrow', 'week', 'later', 'none'];

/**
 * Open tasks by when they are due, earliest first; completed ones in one
 * group, the most recently completed first.
 */
export function groupTasks(tasks: TaskItem[], view: TaskView, now = new Date()): TaskGroup[] {
  if (view === 'done') {
    const sorted = [...tasks].sort((a, b) =>
      String(b.completedAt || '').localeCompare(String(a.completedAt || '')),
    );
    return sorted.length ? [{ key: 'done', label: 'Completed', tasks: sorted }] : [];
  }
  const byBucket = new Map<TaskBucket, TaskItem[]>();
  for (const task of [...tasks].sort(compareTasks)) {
    const bucket = bucketOf(task, now);
    byBucket.set(bucket, [...(byBucket.get(bucket) || []), task]);
  }
  return ORDER.filter((bucket) => byBucket.has(bucket)).map((bucket) => ({
    key: bucket,
    label: BUCKET_LABELS[bucket],
    tasks: byBucket.get(bucket)!,
  }));
}

/** What the empty view says. */
export function emptyMessage(view: TaskView, query = ''): string {
  if (query.trim()) return `No tasks match “${query.trim()}”.`;
  if (view === 'today') return 'Nothing due today.';
  if (view === 'email')
    return 'Tasks made from an email show here. Open an email and choose “Add to tasks”.';
  if (view === 'done') return 'Tasks you complete show here.';
  if (view === 'upcoming') return 'No tasks with a due date.';
  return 'No tasks yet.';
}
