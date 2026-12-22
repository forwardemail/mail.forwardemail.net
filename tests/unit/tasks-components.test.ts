/** The task sheet and the "Add to tasks" form, over a fake calendar server. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { get, writable } from 'svelte/store';

const h = vi.hoisted(() => ({
  server: null as null | Record<string, ReturnType<typeof vi.fn>>,
}));

vi.mock('../../src/backends/calendar', () => ({ calendarBackendFor: () => h.server }));
vi.mock('../../src/utils/db', () => ({
  db: { meta: { get: async () => undefined, put: async () => {} } },
}));
vi.mock('../../src/stores/mailboxActions', () => ({
  currentAccount: writable('ada@example.com'),
}));

import AddToTaskPopover from '../../src/svelte/components/AddToTaskPopover.svelte';
import ReaderTaskStrip from '../../src/svelte/components/ReaderTaskStrip.svelte';
import Tasks from '../../src/svelte/Tasks.svelte';
import TasksList from '../../src/svelte/components/TasksList.svelte';
import TasksCompact from '../../src/svelte/components/tasks/TasksCompact.svelte';
import { loadTasks, resetTasksStore, tasksState } from '../../src/stores/tasksStore';
import { addDays, dayOf } from '../../src/utils/tasks/task-dates';
import { buildTaskIcal } from '../../src/utils/tasks/task-model';

let shown: ReturnType<typeof mount> | null = null;
const byId = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await tick();
  flushSync();
};

beforeEach(async () => {
  resetTasksStore();
  h.server = {
    listCalendars: vi.fn(async () => [{ id: 'work', name: 'Work' }]),
    listEvents: vi.fn(async () => [
      {
        id: 't1',
        calendar_id: 'work',
        component_type: 'VTODO',
        ical: buildTaskIcal({ title: 'Send contract', due: dayOf(new Date()) }, { uid: 'u1' }),
      },
    ]),
    updateEvent: vi.fn(async () => ({})),
    deleteEvent: vi.fn(async () => {}),
  };
  await loadTasks({ force: true });
});
afterEach(async () => {
  if (shown) await unmount(shown);
  shown = null;
  document.body.innerHTML = '';
});

const openSheet = async () => {
  shown = mount(TasksCompact, {
    target: document.body,
    props: { active: true, navigate: () => {} },
  });
  await settle();
  (document.querySelector('[data-testid="task-title"]') as HTMLElement).click();
  await settle();
  expect(byId('task-detail')).not.toBeNull();
};
const escape = (from: Element) =>
  from.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );

describe('the task sheet', () => {
  it('saves the notes being typed when Escape closes it', async () => {
    await openSheet();
    const notes = byId('task-detail-notes') as HTMLTextAreaElement;
    notes.focus();
    notes.value = 'Ask Dana first';
    notes.dispatchEvent(new Event('input', { bubbles: true }));
    const saved = h.server!.updateEvent;
    // WebKit fires no blur for a focused field that is taken away.
    const stop = (event: Event) => {
      if (!notes.isConnected) event.stopImmediatePropagation();
    };
    window.addEventListener('blur', stop, true);
    escape(notes);
    await settle();
    window.removeEventListener('blur', stop, true);
    expect(byId('task-detail')).toBeNull();
    expect(saved).toHaveBeenCalledTimes(1);
    expect(saved.mock.calls[0][2]).toContain('DESCRIPTION:Ask Dana first');
  });

  it('asks before it deletes a task', async () => {
    await openSheet();
    byId('task-delete')!.click();
    await settle();
    expect(h.server!.deleteEvent).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('This task will be permanently removed');

    byId('task-delete-confirm')!.click();
    await vi.waitFor(() => expect(h.server!.deleteEvent).toHaveBeenCalledWith('t1', 'work'));
  });

  it('stays open when Escape closes the question', async () => {
    await openSheet();
    byId('task-delete')!.click();
    await settle();
    escape(byId('task-delete-confirm')!);
    await settle();
    expect(byId('task-detail')).not.toBeNull();
    expect(h.server!.deleteEvent).not.toHaveBeenCalled();
  });
});

describe('one task id in two lists', () => {
  beforeEach(async () => {
    const day = dayOf(new Date());
    h.server!.listCalendars.mockResolvedValue([
      { id: 'work', name: 'Work' },
      { id: 'home', name: 'Home' },
    ]);
    h.server!.listEvents.mockResolvedValue(
      ['work', 'home'].map((calendar_id) => ({
        id: 't1',
        calendar_id,
        component_type: 'VTODO',
        ical: buildTaskIcal({ title: `In ${calendar_id}`, due: day }, { uid: 'u1' }),
      })),
    );
    await loadTasks({ force: true });
  });
  const props = { active: true, navigate: () => {}, onError: () => {} };

  it.each([
    ['the Tasks page', Tasks, '[data-testid="task-check"]'],
    ['the tasks of Calendar', TasksCompact, '[data-testid="task-check"]'],
    ['the open email', ReaderTaskStrip, '[data-testid="reader-task-check"]'],
  ])('shows both on %s and ticks off the one picked', async (_name, component, check) => {
    shown = mount(component as typeof Tasks, {
      target: document.body,
      props: { ...props, tasks: get(tasksState).tasks } as never,
    });
    await settle();
    const boxes = [...document.querySelectorAll<HTMLElement>(check)];
    expect(boxes).toHaveLength(2);
    boxes.find((box) => /In home/.test(box.getAttribute('aria-label')!))!.click();
    await vi.waitFor(() =>
      expect(h.server!.updateEvent).toHaveBeenCalledWith('t1', 'home', expect.any(String)),
    );
  });

  it('shows both in the list of Calendar', async () => {
    shown = mount(TasksList, {
      target: document.body,
      props: { tasks: get(tasksState).tasks as never },
    });
    await settle();
    expect(document.body.textContent).toMatch(/In work[^]*In home/);
  });

  it('marks a task without a time as overdue only once its day is over', async () => {
    const task = (id: string, day: string) => ({ id, title: id, end: `${day}T00:00:00` });
    shown = mount(TasksList, {
      target: document.body,
      props: {
        tasks: [
          task('today', dayOf(new Date())),
          task('yesterday', dayOf(addDays(new Date(), -1))),
        ],
      },
    });
    await settle();
    const overdue = [...document.querySelectorAll('.text-destructive')];
    expect(overdue.map((el) => el.textContent?.trim())).toEqual(['Yesterday']);
  });

  it('opens the one picked', async () => {
    shown = mount(TasksCompact, { target: document.body, props });
    await settle();
    for (const title of ['In home', 'In work']) {
      [...document.querySelectorAll<HTMLElement>('[data-testid="task-title"]')]
        .find((el) => el.textContent?.includes(title))!
        .click();
      await settle();
      expect((byId('task-detail-title') as HTMLTextAreaElement).value).toBe(title);
    }
  });
});

describe('Add to tasks', () => {
  it('counts "tomorrow" from the day the email was sent', async () => {
    const sent = addDays(new Date(), -30);
    shown = mount(AddToTaskPopover, {
      target: document.body,
      props: {
        account: 'ada@example.com',
        message: { id: 'm1', subject: 'Invoice', date: sent.toISOString() },
        bodyHtml: '<p>This is due tomorrow.</p>',
        onClose: () => {},
        onAdded: () => {},
        onError: () => {},
      },
    });
    await settle();
    const chosen = document.querySelector('[data-testid="add-task-due"][aria-checked="true"]');
    expect(chosen?.getAttribute('data-due')).toBe(dayOf(addDays(sent, 1)));
  });
});
