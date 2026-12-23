import { expect, test } from '@playwright/test';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';

// The rest of the Tasks page: every field of a task as it reaches the
// calendar server, search, a new list, and what shows when there is nothing
// to show or the server does not answer.

const pad = (n) => String(n).padStart(2, '0');
const addDays = (days) => {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return date;
};
const inputDay = (date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const icalDay = (date) => inputDay(date).replaceAll('-', '');

const todo = (uid, summary, lines = []) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Example//Tasks//EN',
    'BEGIN:VTODO',
    `UID:${uid}@example.com`,
    'DTSTAMP:20261201T090000Z',
    `SUMMARY:${summary}`,
    ...lines,
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n');

/** A calendar server with two lists. `server.down` makes it refuse to answer. */
async function calendarServer(page, tasks) {
  const calendars = [
    { id: 'tasks', name: 'Work' },
    { id: 'home', name: 'Home' },
  ];
  const server = { events: [...tasks], calendars, writes: [], down: false };
  const json = (route, body, status = 200) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

  await page.route('**/v1/calendars**', (route) => {
    if (server.down) return json(route, { message: 'The server is busy.' }, 503);
    if (route.request().method() === 'POST') {
      const created = { id: `cal-${calendars.length}`, ...route.request().postDataJSON() };
      calendars.push(created);
      return json(route, { Result: created }, 201);
    }
    return json(route, { Result: calendars });
  });
  await page.route('**/v1/calendar-events**', (route) => {
    if (server.down) return json(route, { message: 'The server is busy.' }, 503);
    const request = route.request();
    const method = request.method();
    if (method === 'GET') return json(route, { Result: server.events });
    const id = new URL(request.url()).pathname.split('/').pop();
    const body = method === 'DELETE' ? null : request.postDataJSON();
    server.writes.push({ method, id, body });
    if (method === 'POST') {
      const created = { id: `made-${server.writes.length}`, ...body };
      server.events.push(created);
      return json(route, { Result: created }, 201);
    }
    const index = server.events.findIndex((event) => event.id === id);
    if (index < 0) return json(route, { message: 'Not found' }, 404);
    if (method === 'DELETE') {
      server.events.splice(index, 1);
      return json(route, { Result: { success: true } });
    }
    server.events[index] = { ...server.events[index], ...body };
    return json(route, { Result: server.events[index] });
  });
  /** The task as the server holds it now. */
  server.ical = (summary) =>
    server.events.find((event) => event.ical.includes(`SUMMARY:${summary}`))?.ical || '';
  return server;
}

const row = (page, title) => page.getByTestId('task-row').filter({ hasText: title });

const openTasks = async (page) => {
  await page.goto('/tasks');
  await expect(page.getByTestId('tasks-header')).toBeVisible({ timeout: 15_000 });
};

const TASKS = [
  {
    id: 'invoice',
    calendar_id: 'tasks',
    ical: todo('invoice', 'Pay the venue invoice', [
      `DUE;VALUE=DATE:${icalDay(new Date())}`,
      'DESCRIPTION:Ask for the Zürich address',
    ]),
  },
  {
    id: 'plants',
    calendar_id: 'home',
    ical: todo('plants', 'Water the plants', [`DUE;VALUE=DATE:${icalDay(new Date())}`]),
  },
];

test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith('mobile'), 'Phones keep the tasks tab');
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await setupAuthenticatedMailbox(page);
});

test('a date, a time, a reminder and notes all reach the server', async ({ page }) => {
  const server = await calendarServer(page, TASKS);
  await openTasks(page);
  await row(page, 'Pay the venue invoice').getByTestId('task-title').click();
  const ical = () => server.ical('Pay the venue invoice');

  // A day on its own stays a day, without a time zone to move it.
  const day = addDays(3);
  await page.getByTestId('task-detail-date').fill(inputDay(day));
  await page.getByTestId('task-detail-date').blur();
  await expect.poll(ical).toContain(`DUE;VALUE=DATE:${icalDay(day)}`);

  // With a time it is that time in this device's zone, and says which zone.
  await page.getByTestId('task-detail-time').fill('16:45');
  await page.getByTestId('task-detail-time').blur();
  const zone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const at = `${icalDay(day)}T164500`;
  await expect.poll(ical).toMatch(new RegExp(`DUE(;TZID=${zone})?:${at}`));
  // Without a zone it would be another moment on another device.
  if (zone !== 'UTC') expect(ical()).toContain(`DUE;TZID=${zone}:`);

  await page.getByTestId('task-detail-reminder').selectOption('30');
  await expect.poll(ical).toContain('BEGIN:VALARM');
  expect(ical()).toMatch(/TRIGGER[^:]*:-PT30M/);

  await page.getByTestId('task-detail-notes').fill('Bring the contract; ask about parking');
  await page.getByTestId('task-detail-notes').blur();
  await expect.poll(ical).toContain('DESCRIPTION:Bring the contract\\; ask about parking');
  // The earlier changes are still there.
  expect(ical()).toContain(`:${at}`);
  expect(ical()).toContain('BEGIN:VALARM');

  // The same after the page is opened again.
  await openTasks(page);
  await page.getByTestId('tasks-list-tasks').click();
  await row(page, 'Pay the venue invoice').getByTestId('task-title').click();
  await expect(page.getByTestId('task-detail-date')).toHaveValue(inputDay(day));
  await expect(page.getByTestId('task-detail-time')).toHaveValue('16:45');
  await expect(page.getByTestId('task-detail-reminder')).toHaveValue('30');
  await expect(page.getByTestId('task-detail-notes')).toHaveValue(
    'Bring the contract; ask about parking',
  );

  // Without a date there is nothing to be reminded of.
  await page.getByTestId('task-due-clear').click();
  await expect.poll(ical).not.toContain('DUE');
  expect(ical()).not.toContain('VALARM');
  await expect(page.getByTestId('task-detail-time')).toBeDisabled();
});

test('a task moved to another list is in that list only', async ({ page }) => {
  const server = await calendarServer(page, TASKS);
  await openTasks(page);
  await row(page, 'Water the plants').getByTestId('task-title').click();
  await page.getByTestId('task-detail-list').selectOption('tasks');

  const holding = () =>
    server.events.filter((e) => e.ical.includes('Water the plants')).map((e) => e.calendar_id);
  await expect.poll(holding).toEqual(['tasks']);
  await page.getByTestId('tasks-list-tasks').click();
  await expect(row(page, 'Water the plants')).toHaveCount(1);
  await page.getByTestId('tasks-list-home').click();
  await expect(row(page, 'Water the plants')).toHaveCount(0);

  await openTasks(page);
  await page.getByTestId('tasks-list-tasks').click();
  await expect(row(page, 'Water the plants')).toHaveCount(1);
  await page.getByTestId('tasks-list-home').click();
  await expect(page.getByTestId('tasks-empty')).toBeVisible();
});

test('ticked in its details, a task moves to Done and back', async ({ page }) => {
  const server = await calendarServer(page, TASKS);
  await openTasks(page);
  await row(page, 'Water the plants').getByTestId('task-title').click();
  const check = page.getByTestId('task-detail-check');
  await expect(check).toHaveAttribute('aria-checked', 'false');
  await check.click();
  await expect.poll(() => server.ical('Water the plants')).toContain('STATUS:COMPLETED');

  await page.getByTestId('tasks-view-done').click();
  await row(page, 'Water the plants').getByTestId('task-check').click();
  await expect.poll(() => server.ical('Water the plants')).not.toContain('COMPLETED');
  await page.getByTestId('tasks-view-today').click();
  await expect(row(page, 'Water the plants')).toBeVisible();
});

test('search looks in titles and notes, and says when nothing matches', async ({ page }) => {
  await calendarServer(page, TASKS);
  await openTasks(page);
  const search = page.getByTestId('tasks-search');
  await search.fill('plants');
  await expect(page.getByTestId('task-row')).toHaveCount(1);
  await expect(row(page, 'Water the plants')).toBeVisible();
  // Only in the notes of the other one
  await search.fill('zürich');
  await expect(page.getByTestId('task-row')).toHaveCount(1);
  await expect(row(page, 'Pay the venue invoice')).toBeVisible();
  await search.fill('nothing like this');
  await expect(page.getByTestId('tasks-empty')).toBeVisible();
  await search.fill('');
  await expect(page.getByTestId('task-row')).toHaveCount(2);
});

test('a new list is made on the server and takes tasks', async ({ page }) => {
  const server = await calendarServer(page, TASKS);
  await openTasks(page);
  // Escape leaves without making one.
  await page.getByTestId('tasks-new-list').click();
  await page.getByTestId('tasks-new-list-name').press('Escape');
  await expect(page.getByTestId('tasks-new-list-name')).toHaveCount(0);
  expect(server.calendars).toHaveLength(2);

  await page.getByTestId('tasks-new-list').click();
  await page.getByTestId('tasks-new-list-name').fill('Holiday');
  await page.getByTestId('tasks-new-list-name').press('Enter');
  const list = page.getByTestId('tasks-list-cal-2');
  await expect(list).toContainText('Holiday');
  expect(server.calendars).toHaveLength(3);

  await list.click();
  await expect(page.getByTestId('tasks-view-title')).toHaveText('Holiday');
  await page.getByTestId('tasks-quick-add').fill('Book the ferry');
  await page.getByTestId('tasks-quick-add').press('Enter');
  await expect(row(page, 'Book the ferry')).toBeVisible();
  await expect
    .poll(() => server.events.find((e) => e.ical.includes('Book the ferry'))?.calendar_id)
    .toBe('cal-2');
});

test('a server that does not answer is said so, and Try again works', async ({ page }) => {
  const server = await calendarServer(page, TASKS);
  server.down = true;
  await openTasks(page);
  const problem = page.getByTestId('tasks-error');
  await expect(problem).toBeVisible({ timeout: 20_000 });
  // Not the empty page, which would say there is nothing to do.
  await expect(page.getByTestId('tasks-empty')).toHaveCount(0);

  server.down = false;
  await problem.getByRole('button', { name: 'Try again' }).click();
  await expect(row(page, 'Pay the venue invoice')).toBeVisible({ timeout: 15_000 });
  await expect(problem).toHaveCount(0);
});
