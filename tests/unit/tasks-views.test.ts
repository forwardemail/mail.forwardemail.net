/**
 * The views shared by the Tasks page and the tasks tab on a phone. "Now" is
 * Friday 18 December 2026, 10:00 on this device.
 */
import { describe, expect, it } from 'vitest';
import {
  countViews,
  emptyMessage,
  groupTasks,
  inView,
  matchesQuery,
} from '../../src/utils/tasks/task-views';
import type { TaskItem } from '../../src/utils/tasks/task-model';

const NOW = new Date(2026, 11, 18, 10, 0, 0);

const task = (id: string, extra: Partial<TaskItem> = {}): TaskItem => ({
  id,
  uid: `${id}@example.com`,
  calendarId: 'work',
  title: id,
  notes: '',
  due: null,
  dueHasTime: false,
  done: false,
  completedAt: null,
  priority: 'none',
  reminder: 0,
  recurring: false,
  email: null,
  url: '',
  created: null,
  ical: '',
  ...extra,
});

const TASKS = [
  task('passport', { due: '2026-12-16', calendarId: 'home' }),
  task('invoice', { due: '2026-12-18' }),
  task('call', { due: new Date(2026, 11, 18, 15).toISOString(), dueHasTime: true }),
  task('trains', { due: '2026-12-19', calendarId: 'home' }),
  task('review', {
    due: '2027-01-04',
    email: { messageId: 'm@x', folder: 'INBOX', id: '3', subject: 'Proposal', from: 'Boss' },
  }),
  task('someday'),
  task('old', { done: true, completedAt: '2026-12-10T09:00:00.000Z' }),
  task('older', { done: true, completedAt: '2026-12-01T09:00:00.000Z' }),
];

const ids = (list: TaskItem[]) => list.map((t) => t.id);

describe('views', () => {
  it('Today holds what is overdue and due today; Upcoming whatever has a date', () => {
    const today = TASKS.filter((t) => inView(t, 'today', NOW));
    expect(ids(today)).toEqual(['passport', 'invoice', 'call']);
    const upcoming = TASKS.filter((t) => inView(t, 'upcoming', NOW));
    expect(ids(upcoming)).toEqual(['passport', 'invoice', 'call', 'trains', 'review']);
  });

  it('From email, a list, and Completed', () => {
    expect(ids(TASKS.filter((t) => inView(t, 'email', NOW)))).toEqual(['review']);
    expect(ids(TASKS.filter((t) => inView(t, 'list:home', NOW)))).toEqual(['passport', 'trains']);
    expect(ids(TASKS.filter((t) => inView(t, 'done', NOW)))).toEqual(['old', 'older']);
  });

  it('counts open tasks only', () => {
    expect(countViews(TASKS, ['work', 'home'], NOW)).toEqual({
      today: 3,
      upcoming: 5,
      all: 6,
      email: 1,
      work: 4,
      home: 2,
    });
  });

  it('searches the title, notes and the email it came from', () => {
    expect(ids(TASKS.filter((t) => matchesQuery(t, 'proposal')))).toEqual(['review']);
    expect(ids(TASKS.filter((t) => matchesQuery(t, '  ')))).toHaveLength(TASKS.length);
  });
});

describe('groups', () => {
  it('orders open tasks by day, earliest first', () => {
    const open = TASKS.filter((t) => inView(t, 'all', NOW));
    expect(groupTasks(open, 'all', NOW).map((g) => [g.key, ids(g.tasks)])).toEqual([
      ['overdue', ['passport']],
      ['today', ['call', 'invoice']],
      ['tomorrow', ['trains']],
      ['later', ['review']],
      ['none', ['someday']],
    ]);
  });

  it('puts the most recently completed first', () => {
    const done = TASKS.filter((t) => inView(t, 'done', NOW));
    expect(groupTasks(done, 'done', NOW)).toEqual([
      { key: 'done', label: 'Completed', tasks: [done[0], done[1]] },
    ]);
    expect(groupTasks([], 'done', NOW)).toEqual([]);
  });

  it('says why a view is empty', () => {
    expect(emptyMessage('today')).toBe('Nothing due today.');
    expect(emptyMessage('all', 'venue')).toBe('No tasks match “venue”.');
  });
});
