/**
 * The tasks store against a fake calendar server: what it shows as tasks,
 * that changes show at once and roll back when the server refuses them,
 * and that writes to one task reach the server in the order they were made.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';

const h = vi.hoisted(() => ({
  server: null as null | Record<string, ReturnType<typeof vi.fn>>,
  meta: new Map<string, unknown>(),
}));

vi.mock('../../src/backends/calendar', () => ({
  calendarBackendFor: () => h.server,
}));
vi.mock('../../src/utils/db', () => ({
  db: {
    meta: {
      get: async (key: string) => (h.meta.has(key) ? { key, value: h.meta.get(key) } : undefined),
      put: async ({ key, value }: { key: string; value: unknown }) => void h.meta.set(key, value),
    },
  },
}));
vi.mock('../../src/stores/mailboxActions', () => ({
  currentAccount: writable('ada@example.com'),
}));

import {
  createTask,
  deleteTask,
  loadTasks,
  moveTask,
  resetTasksStore,
  setTaskDone,
  tasksByEmail,
  tasksForMessage,
  tasksState,
  updateTask,
  watchCalendarWrites,
} from '../../src/stores/tasksStore';
import { buildTaskIcal } from '../../src/utils/tasks/task-model';

const todo = (id: string, calendarId: string, title: string, extra = {}) => ({
  id,
  calendar_id: calendarId,
  component_type: 'VTODO',
  ical: buildTaskIcal({ title, ...extra }, { uid: `${id}-uid` }),
});

const CALENDARS = [
  { id: 'work', name: 'Work', color: '#2563eb' },
  { id: 'cal', name: 'DEFAULT_CALENDAR_NAME' },
  { id: 'events-only', name: 'Holidays', has_vtodo: false },
];

function fakeServer(events: unknown[]) {
  return {
    listCalendars: vi.fn(async () => CALENDARS),
    listEvents: vi.fn(async () => events),
    createEvent: vi.fn(async (calendarId: string, ical: string) => ({
      id: 'srv-new',
      calendar_id: calendarId,
      ical,
      component_type: 'VTODO',
    })),
    updateEvent: vi.fn(async () => ({})),
    deleteEvent: vi.fn(async () => {}),
    createCalendar: vi.fn(async () => ({})),
  };
}

beforeEach(() => {
  resetTasksStore();
  h.meta.clear();
});

describe('loading', () => {
  it('shows the tasks of the lists that take tasks, and no events', async () => {
    h.server = fakeServer([
      todo('t1', 'work', 'Send contract'),
      todo('t2', 'events-only', 'Not a list'),
      {
        id: 'e1',
        calendar_id: 'work',
        component_type: 'VEVENT',
        ical: 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:e1\r\nEND:VEVENT\r\nEND:VCALENDAR',
      },
    ]);
    await loadTasks({ force: true });
    const state = get(tasksState);
    expect(state.status).toBe('ready');
    expect(state.lists.map((l) => [l.id, l.name])).toEqual([
      ['work', 'Work'],
      ['cal', 'Calendar'],
    ]);
    expect(state.tasks.map((t) => t.title)).toEqual(['Send contract']);
    // Kept on this device for the reader.
    expect(h.meta.get('calendar_events_ada@example.com_tasks')).toMatchObject({
      tasks: [expect.objectContaining({ title: 'Send contract' })],
    });
  });

  it('shows every task when one holds values it cannot read', async () => {
    const odd = todo('odd', 'work', 'From another app');
    odd.ical = odd.ical
      .replace(/CREATED:.*/, 'CREATED:20261222')
      .replace('STATUS:', 'URL:mid:100%@example.com\r\nSTATUS:');
    h.server = fakeServer([odd, todo('t1', 'work', 'Send contract')]);
    await loadTasks({ force: true });
    const state = get(tasksState);
    expect(state.status).toBe('ready');
    expect(state.tasks.map((t) => t.title)).toEqual(['From another app', 'Send contract']);
    expect(state.tasks[0]).toMatchObject({
      created: null,
      email: { messageId: '100%@example.com' },
    });
  });

  it('says why when the account has no calendar server', async () => {
    h.server = null;
    await loadTasks({ force: true });
    expect(get(tasksState)).toMatchObject({
      status: 'error',
      error: expect.stringMatching(/no calendar/),
    });
  });
});

describe('changing tasks', () => {
  it('shows a new task at once, then under the id the server gave it', async () => {
    h.server = fakeServer([]);
    await loadTasks({ force: true });
    let resolve!: () => void;
    const gate = new Promise<void>((r) => (resolve = r));
    const create = h.server.createEvent;
    create.mockImplementationOnce(async (calendarId: string, ical: string) => {
      await gate;
      return { id: 'srv-9', calendar_id: calendarId, ical, component_type: 'VTODO' };
    });
    const done = createTask({ title: 'Call Sam', due: '2026-12-19' }, 'work');
    await Promise.resolve();
    expect(get(tasksState).tasks).toEqual([
      expect.objectContaining({ id: expect.stringMatching(/^pending:/), title: 'Call Sam' }),
    ]);
    resolve();
    const task = await done;
    expect(task.id).toBe('srv-9');
    expect(get(tasksState).tasks.map((t) => t.id)).toEqual(['srv-9']);
    expect(create.mock.calls[0][1]).toContain('DUE;VALUE=DATE:20261219');
  });

  it('puts a task back when the server refuses the change', async () => {
    h.server = fakeServer([todo('t1', 'work', 'Send contract')]);
    await loadTasks({ force: true });
    h.server.updateEvent.mockRejectedValueOnce(new Error('Server said no'));
    await expect(updateTask('t1', { title: 'Renamed' })).rejects.toThrow('Server said no');
    expect(get(tasksState).tasks[0].title).toBe('Send contract');

    h.server.deleteEvent.mockRejectedValueOnce(new Error('offline'));
    await expect(deleteTask('t1')).rejects.toThrow('offline');
    expect(get(tasksState).tasks.map((t) => t.id)).toEqual(['t1']);
  });

  it('sends a quick tick and untick in the order they were made', async () => {
    h.server = fakeServer([todo('t1', 'work', 'Send contract')]);
    await loadTasks({ force: true });
    const order: string[] = [];
    let first = true;
    h.server.updateEvent.mockImplementation(async (_id: string, _c: string, ical: string) => {
      // The first write is the slow one.
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 20));
      }
      order.push(/STATUS:COMPLETED/.test(ical) ? 'done' : 'open');
    });
    const tick = setTaskDone('t1', true);
    const untick = setTaskDone('t1', false);
    await Promise.all([tick, untick]);
    expect(order).toEqual(['done', 'open']);
    expect(get(tasksState).tasks[0].done).toBe(false);
  });
});

describe('tasks made from an email', () => {
  it('are found by Message-ID wherever the email is filed, or by its id', async () => {
    const email = {
      messageId: '<abc@example.com>',
      folder: 'INBOX',
      id: '42',
      subject: 'S',
      from: 'F',
    };
    h.server = fakeServer([todo('t1', 'work', 'Review', { email })]);
    await loadTasks({ force: true });
    const map = get(tasksByEmail);
    expect(
      tasksForMessage(map, { messageId: 'ABC@example.com', folder: 'Archive', id: '7' }),
    ).toHaveLength(1);
    expect(tasksForMessage(map, { messageId: '', folder: 'INBOX', id: '42' })).toHaveLength(1);
    expect(
      tasksForMessage(map, { messageId: 'other@example.com', folder: 'INBOX', id: '43' }),
    ).toHaveLength(0);
  });
});

describe('with Calendar', () => {
  it('tells Calendar once a change here is saved, and not when it fails', async () => {
    h.server = fakeServer([todo('t1', 'work', 'Send contract')]);
    await loadTasks({ force: true });
    const heard: unknown[] = [];
    const listen = (event: Event) => heard.push((event as CustomEvent).detail);
    window.addEventListener('webmail:calendar-events-changed', listen);
    try {
      await setTaskDone('t1', true);
      expect(heard).toEqual([{ source: 'tasks' }]);
      h.server.updateEvent.mockRejectedValueOnce(new Error('offline'));
      await expect(setTaskDone('t1', false)).rejects.toThrow('offline');
      expect(heard).toHaveLength(1);
    } finally {
      window.removeEventListener('webmail:calendar-events-changed', listen);
    }
  });

  it('reads the server again after Calendar changes a task', async () => {
    h.server = fakeServer([todo('t1', 'work', 'Send contract')]);
    await loadTasks({ force: true });
    // Read a moment ago: no new request.
    await loadTasks();
    expect(h.server.listEvents).toHaveBeenCalledTimes(1);

    // Calendar's backend is a class whose methods use `this`.
    class Backend {
      calls: string[] = [];
      async updateEvent(id: string) {
        this.calls.push(id);
        return {};
      }
      name() {
        return this.calls.length;
      }
    }
    const raw = new Backend();
    const watched = watchCalendarWrites(raw);
    await watched.updateEvent('t1');
    expect(raw.calls).toEqual(['t1']);
    expect(watched.name()).toBe(1);

    await loadTasks();
    expect(h.server.listEvents).toHaveBeenCalledTimes(2);
  });
});

describe('moving a task to another list', () => {
  const weekly = () => {
    const task = todo('t1', 'work', 'Water the plants');
    task.ical = task.ical.replace(
      'STATUS:',
      'RRULE:FREQ=WEEKLY\r\nCATEGORIES:Home\r\nRELATED-TO:parent-uid\r\nSTATUS:',
    );
    return task;
  };

  it('keeps all that is stored in it, and its UID', async () => {
    const task = weekly();
    h.server = fakeServer([task]);
    await loadTasks({ force: true });
    const moved = await moveTask('t1', 'cal');
    expect(h.server.updateEvent).toHaveBeenCalledWith('t1', 'cal', task.ical);
    expect(h.server.createEvent).not.toHaveBeenCalled();
    expect(h.server.deleteEvent).not.toHaveBeenCalled();
    expect(moved).toMatchObject({ id: 't1', uid: 't1-uid', calendarId: 'cal', recurring: true });
  });

  it('follows the id a CalDAV server gives it there', async () => {
    h.server = fakeServer([weekly()]);
    h.server.updateEvent.mockResolvedValue({ id: 'cal-t1' });
    await loadTasks({ force: true });
    expect((await moveTask('t1', 'cal')).id).toBe('cal-t1');
    expect(get(tasksState).tasks.map((t) => [t.id, t.calendarId])).toEqual([['cal-t1', 'cal']]);
  });

  it('stays where it was when the server refuses', async () => {
    h.server = fakeServer([weekly()]);
    h.server.updateEvent.mockRejectedValue(new Error('The server is busy'));
    await loadTasks({ force: true });
    await expect(moveTask('t1', 'cal')).rejects.toThrow('The server is busy');
    expect(get(tasksState).tasks.map((t) => [t.id, t.calendarId])).toEqual([['t1', 'work']]);
  });
});

describe('one task id in two lists', () => {
  beforeEach(async () => {
    h.server = fakeServer([todo('t1', 'work', 'In Work'), todo('t1', 'cal', 'In Calendar')]);
    await loadTasks({ force: true });
  });
  const shown = () => get(tasksState).tasks.map((t) => [t.calendarId, t.title, t.done]);

  it('changes and deletes the one that was picked', async () => {
    await setTaskDone('t1', true, 'cal');
    expect(h.server!.updateEvent.mock.calls[0].slice(0, 2)).toEqual(['t1', 'cal']);
    expect(shown()).toEqual([
      ['work', 'In Work', false],
      ['cal', 'In Calendar', true],
    ]);
    await deleteTask('t1', 'cal');
    expect(h.server!.deleteEvent).toHaveBeenCalledWith('t1', 'cal');
    expect(shown()).toEqual([['work', 'In Work', false]]);
  });

  it('keeps a change to one of them apart in a list read meanwhile', async () => {
    let finish!: () => void;
    h.server!.deleteEvent.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    const deleting = deleteTask('t1', 'cal');
    await loadTasks({ force: true });
    expect(shown()).toEqual([['work', 'In Work', false]]);
    finish();
    await deleting;
  });

  it('never lists one twice after a move onto the other', async () => {
    let finish!: (value: object) => void;
    h.server!.updateEvent.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    const moving = moveTask('t1', 'cal', 'work');
    expect(shown()).toEqual([['cal', 'In Work', false]]);
    await loadTasks({ force: true });
    expect(shown()).toEqual([['cal', 'In Work', false]]);
    finish({});
    await moving;
  });
});

it('a task edited while it moves shows the edit in a list read meanwhile', async () => {
  h.server = fakeServer([todo('t1', 'work', 'Send contract')]);
  await loadTasks({ force: true });
  const finish: Array<(value: object) => void> = [];
  h.server.updateEvent.mockImplementation(() => new Promise((r) => finish.push(r)));
  const moving = moveTask('t1', 'cal');
  const editing = updateTask('t1', { title: 'Renamed' });
  await loadTasks({ force: true });
  expect(get(tasksState).tasks.map((t) => [t.calendarId, t.title])).toEqual([['cal', 'Renamed']]);
  await vi.waitFor(() => expect(finish).toHaveLength(1));
  finish[0]({});
  await moving;
  await vi.waitFor(() => expect(finish).toHaveLength(2));
  finish[1]({});
  await editing;
});
