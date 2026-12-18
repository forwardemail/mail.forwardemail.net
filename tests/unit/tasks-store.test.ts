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
