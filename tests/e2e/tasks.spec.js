import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
  selectMessageBySubject,
  waitForReaderToOpen,
} from '../fixtures/mailbox-helpers.js';

// The Tasks page and "Add to tasks" in the reader, against a calendar server
// faked in the test: tasks are VTODOs in the account's calendars, and what
// the app writes is read back from the requests it made.

const pad = (n) => String(n).padStart(2, '0');
const dayStamp = (date) => `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
const addDays = (date, days) => {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
};

const todo = (uid, summary, lines = []) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Example//Tasks//EN',
    'BEGIN:VTODO',
    `UID:${uid}`,
    'DTSTAMP:20261201T090000Z',
    `SUMMARY:${summary}`,
    ...lines,
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n');

/** A calendar server holding two lists and the tasks given. */
async function fakeCalendarServer(page, { failUpdates = false, now = new Date() } = {}) {
  const today = new Date(now);
  const calendars = [
    { id: 'personal', name: 'Personal', color: '#2f9e44' },
    { id: 'tasks', name: 'DEFAULT_TASK_CALENDAR_NAME' },
  ];
  const events = [
    {
      id: 'task-invoice',
      calendar_id: 'tasks',
      ical: todo('invoice@example.com', 'Pay the venue invoice', [
        `DUE;VALUE=DATE:${dayStamp(today)}`,
        'STATUS:NEEDS-ACTION',
        // Another app's own property: an edit here must keep it.
        'X-EXAMPLE-SORT:7',
      ]),
    },
    {
      id: 'task-overdue',
      calendar_id: 'personal',
      ical: todo('renew@example.com', 'Renew passport', [
        `DUE;VALUE=DATE:${dayStamp(addDays(today, -2))}`,
        'STATUS:NEEDS-ACTION',
      ]),
    },
    {
      id: 'event-1',
      calendar_id: 'personal',
      ical: [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'BEGIN:VEVENT',
        'UID:standup@example.com',
        'SUMMARY:Standup',
        `DTSTART:${dayStamp(today)}T150000Z`,
        `DTEND:${dayStamp(today)}T151500Z`,
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n'),
    },
  ];
  const writes = [];
  let reads = 0;
  const json = (route, body, status = 200) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

  await page.route('**/v1/calendars**', (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      const created = { id: `cal-${calendars.length}`, ...body };
      calendars.push(created);
      writes.push({ method: 'POST', path: 'calendars', body });
      return json(route, { Result: created }, 201);
    }
    return json(route, { Result: calendars });
  });
  await page.route('**/v1/calendar-events**', (route) => {
    const request = route.request();
    const method = request.method();
    const id = new URL(request.url()).pathname.split('/').pop();
    if (method === 'GET') {
      reads += 1;
      return json(route, { Result: events });
    }
    const body = method === 'DELETE' ? null : request.postDataJSON();
    writes.push({ method, id, body });
    if (method === 'POST') {
      const created = { id: `task-new-${events.length}`, ...body };
      events.push(created);
      return json(route, { Result: created }, 201);
    }
    if (failUpdates) return json(route, { message: 'The server is busy.' }, 503);
    const index = events.findIndex((event) => event.id === id);
    if (method === 'PUT' && index >= 0) {
      events[index] = { ...events[index], ...body };
      return json(route, { Result: events[index] });
    }
    if (method === 'DELETE' && index >= 0) {
      events.splice(index, 1);
      return json(route, { Result: { success: true } });
    }
    return json(route, { message: 'Not found' }, 404);
  });
  return { writes, events, reads: () => reads };
}

/** "Add to tasks" is in the reader's message actions menu. */
async function openAddToTask(page) {
  await page.getByRole('button', { name: 'Message actions' }).first().click();
  await page.getByTestId('action-menu-add-task').click();
}

const row = (page, title) => page.getByTestId('task-row').filter({ hasText: title });

async function openTasks(page) {
  await page.goto('/tasks');
  await expect(page.getByTestId('tasks-header')).toBeVisible({ timeout: 15000 });
}

// The app's service worker would fetch for the page once it takes over,
// and WebKit does not let the routes above see those requests.
test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await setupAuthenticatedMailbox(page);
});

test.describe('Tasks page', () => {
  test.skip(({ isMobile }) => isMobile, 'Web and desktop only: phones keep the tasks tab');

  test('shows tasks by day, not events, with the lists from the calendars', async ({ page }) => {
    await fakeCalendarServer(page);
    await openTasks(page);
    await expect(page.getByTestId('tasks-view-title')).toHaveText('Today');
    await expect(page.getByTestId('tasks-group-overdue')).toContainText('Renew passport');
    await expect(page.getByTestId('tasks-group-today')).toContainText('Pay the venue invoice');
    await expect(page.getByText('Standup')).toHaveCount(0);
    await expect(page.getByTestId('tasks-list-tasks')).toContainText('Tasks');
    await expect(page.getByTestId('tasks-list-personal')).toContainText('Personal');
  });

  test('adds a task from plain words, then ticks it off', async ({ page }) => {
    const server = await fakeCalendarServer(page);
    await openTasks(page);
    const quick = page.getByTestId('tasks-quick-add');
    await quick.fill('Send the deck to Sam tomorrow !high');
    await expect(page.getByTestId('tasks-quick-chip')).toHaveText(['Tomorrow', 'High priority']);
    await quick.press('Enter');
    await expect(quick).toHaveValue('');

    // (the field clears at once; the request reaches the server a moment later)
    await expect.poll(() => server.writes.filter((w) => w.method === 'POST').length).toBe(1);
    const post = server.writes.find((w) => w.method === 'POST');
    expect(post.body.calendar_id).toBe('tasks');
    expect(post.body.ical).toContain('BEGIN:VTODO');
    expect(post.body.ical).not.toContain('BEGIN:VEVENT');
    expect(post.body.ical).toContain('SUMMARY:Send the deck to Sam');
    expect(post.body.ical).toContain(`DUE;VALUE=DATE:${dayStamp(addDays(new Date(), 1))}`);
    expect(post.body.ical).toContain('PRIORITY:1');

    await page.getByTestId('tasks-view-upcoming').click();
    const added = row(page, 'Send the deck to Sam');
    await expect(added.getByTestId('task-due')).toHaveText('Tomorrow');
    await added.getByTestId('task-check').click();
    await expect(added).toHaveCount(0);
    await expect
      .poll(() => server.writes.filter((w) => w.method === 'PUT').length)
      .toBeGreaterThan(0);
    const put = server.writes.find((w) => w.method === 'PUT');
    expect(put.body.ical).toContain('STATUS:COMPLETED');

    await page.getByTestId('tasks-view-done').click();
    await expect(row(page, 'Send the deck to Sam')).toBeVisible();
  });

  test('edits a task and keeps what another app stored in it', async ({ page }) => {
    const server = await fakeCalendarServer(page);
    await openTasks(page);
    await row(page, 'Pay the venue invoice').getByTestId('task-title').click();
    const title = page.getByTestId('task-detail-title');
    await title.fill('Pay the venue deposit');
    await title.press('Enter');
    await expect(row(page, 'Pay the venue deposit')).toBeVisible();
    await page.getByTestId('task-priority-medium').click();

    await expect.poll(() => server.writes.filter((w) => w.method === 'PUT').length).toBe(2);
    const last = server.writes.filter((w) => w.method === 'PUT').pop();
    expect(last.id).toBe('task-invoice');
    expect(last.body.ical).toContain('SUMMARY:Pay the venue deposit');
    expect(last.body.ical).toContain('PRIORITY:5');
    expect(last.body.ical).toContain('UID:invoice@example.com');
    expect(last.body.ical).toContain('X-EXAMPLE-SORT:7');

    await page.getByTestId('task-delete').click();
    // Asked first: nothing is deleted until the answer.
    const confirm = page.getByTestId('task-delete-confirm');
    await expect(confirm).toBeVisible();
    expect(server.writes.some((w) => w.method === 'DELETE')).toBe(false);
    await confirm.click();
    await expect(row(page, 'Pay the venue deposit')).toHaveCount(0);
    await expect
      .poll(() => server.writes.some((w) => w.method === 'DELETE' && w.id === 'task-invoice'))
      .toBe(true);
  });

  test('puts a task back and says so when the server refuses the change', async ({ page }) => {
    await fakeCalendarServer(page, { failUpdates: true });
    await openTasks(page);
    const task = row(page, 'Pay the venue invoice');
    await task.getByTestId('task-check').click();
    await expect(page.getByTestId('toast-message')).toContainText('The server is busy');
    await expect(task.getByTestId('task-check')).toHaveAttribute('aria-checked', 'false');
  });
});

test.describe('Add to tasks from an email', () => {
  test.skip(({ isMobile }) => isMobile, 'Web and desktop only: phones keep the tasks tab');

  test('makes a linked task, marks the email, and opens it again from the task', async ({
    page,
  }, testInfo) => {
    const server = await fakeCalendarServer(page);
    await navigateToMailbox(page);
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);

    await openAddToTask(page);
    const popover = page.getByTestId('add-task-popover');
    await expect(popover.getByTestId('add-task-title')).toHaveValue('Welcome to Webmail');
    await popover.getByTestId('add-task-title').fill('Try the keyboard shortcuts');
    await popover.locator('[data-testid="add-task-due"]', { hasText: 'Tomorrow' }).click();
    await popover.getByTestId('add-task-submit').click();
    await expect(popover).toHaveCount(0);

    const post = server.writes.find((w) => w.method === 'POST');
    expect(post.body.ical).toContain('SUMMARY:Try the keyboard shortcuts');
    expect(post.body.ical).toContain('X-FORWARDEMAIL-EMAIL-ID:msg-1');
    expect(post.body.ical).toContain('X-FORWARDEMAIL-EMAIL-FOLDER:INBOX');
    expect(post.body.ical).toContain('X-FORWARDEMAIL-EMAIL-SUBJECT:Welcome to Webmail');

    // The email shows its task, and so does its row in the list.
    const strip = page.getByTestId('reader-task-strip');
    await expect(strip).toContainText('Try the keyboard shortcuts');
    await expect(strip).toContainText('Tomorrow');
    await expect(page.getByTestId('row-task').first()).toHaveAttribute('data-task-state', 'open');

    await strip.getByTestId('reader-task-open').click();
    await expect(page).toHaveURL(/\/tasks$/);
    await page.getByTestId('tasks-view-email').click();
    await row(page, 'Try the keyboard shortcuts').getByTestId('task-title').click();
    await expect(page.getByTestId('task-detail-email')).toContainText('Welcome to Webmail');
    await page.getByTestId('task-open-email').click();
    await expect(page).toHaveURL(/\/mailbox#INBOX\/msg-1$/);
  });

  test("a row's task icon is named in the app's language", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('webmail_language', 'de'));
    const server = await fakeCalendarServer(page);
    server.events.push({
      id: 'task-linked',
      calendar_id: 'tasks',
      ical: todo('linked@example.com', 'Antworten', [
        'STATUS:NEEDS-ACTION',
        'X-FORWARDEMAIL-EMAIL-ID:msg-1',
        'X-FORWARDEMAIL-EMAIL-FOLDER:INBOX',
      ]),
    });
    // (the Tasks page loads the tasks; the mailbox then marks their emails)
    await openTasks(page);
    await navigateToMailbox(page);
    const icon = page.getByTestId('row-task').first();
    await expect(icon).toHaveAttribute('data-task-state', 'open', { timeout: 15000 });
    await expect(icon).toHaveAttribute('aria-label', 'Hat eine Aufgabe');
  });

  test('offers the deadline the email states', async ({ page }, testInfo) => {
    await fakeCalendarServer(page);
    await page.route(/\/v1\/messages\/msg-3(\?|$)/, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          html: '<p>Please review the proposal and reply by end of day.</p>',
          attachments: [],
        }),
      }),
    );
    await navigateToMailbox(page);
    await selectMessageBySubject(page, 'Starred important message');
    await waitForReaderToOpen(page, testInfo);
    await expect(page.locator('iframe').first()).toBeVisible();
    await openAddToTask(page);
    const popover = page.getByTestId('add-task-popover');
    await expect(popover.getByTestId('add-task-hint')).toContainText('by end of day');
    // The day the email was sent, two hours ago.
    const sent = new Date(Date.now() - 7200 * 1000);
    await expect(
      popover.locator('[data-testid="add-task-due"][aria-checked="true"]'),
    ).toHaveAttribute(
      'data-due',
      `${sent.getFullYear()}-${pad(sent.getMonth() + 1)}-${pad(sent.getDate())}`,
    );
    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);
  });
});

test.describe('on a phone or in a narrow window', () => {
  // The desktop project sees the same view in a window too narrow for the page.
  test.beforeEach(async ({ page }, testInfo) => {
    if (!isMobileProject(testInfo)) await page.setViewportSize({ width: 600, height: 900 });
  });

  const nextMonday = (now) => addDays(now, (1 - now.getDay() + 7) % 7 || 7);

  test('/tasks shows the tasks in one column', async ({ page }) => {
    await fakeCalendarServer(page);
    await page.goto('/tasks');
    const compact = page.getByTestId('tasks-compact');
    await expect(compact).toBeVisible({ timeout: 15000 });
    await expect(page).toHaveURL(/\/tasks$/);
    await expect(page.getByTestId('tasks-header')).toBeVisible();
    await expect(page.getByTestId('tasks-nav')).toHaveCount(0);
    await expect(compact.getByTestId('tasks-group-overdue')).toContainText('Renew passport');
    await expect(compact.getByTestId('tasks-group-today')).toContainText('Pay the venue invoice');
    await expect(compact.getByText('Standup')).toHaveCount(0);
    await expect(compact.getByTestId('tasks-view-today')).toHaveAttribute('aria-pressed', 'true');
  });

  test('a link to the old tab in Calendar opens the page, and Calendar has no such tab', async ({
    page,
  }) => {
    await fakeCalendarServer(page);
    await page.goto('/calendar#tasks');
    await expect(page.getByTestId('tasks-compact')).toBeVisible({ timeout: 15000 });
    await expect(page).toHaveURL(/\/tasks$/);
    await page.goto('/calendar');
    await expect(page.getByTestId('calendar-ready')).toBeVisible({ timeout: 15000 });
    await expect(
      page.locator('#calendar-root').getByRole('button', { name: 'Tasks', exact: true }),
    ).toHaveCount(0);
  });

  test('adds a task at the bottom, edits it in a sheet and ticks it off', async ({ page }) => {
    // A Wednesday: on a Sunday "next week" is tomorrow, the due date the task
    // already has, so choosing it rightly changes nothing
    const now = new Date();
    now.setDate(now.getDate() + ((3 - now.getDay() + 7) % 7));
    now.setHours(10, 0, 0, 0);
    await page.clock.setFixedTime(now);
    const server = await fakeCalendarServer(page, { now });
    await page.goto('/tasks');
    const compact = page.getByTestId('tasks-compact');
    await expect(compact.getByTestId('tasks-group-today')).toBeVisible({ timeout: 15000 });

    await compact.getByTestId('tasks-quick-add').fill('Call Sam about the venue tomorrow');
    await expect(compact.getByTestId('tasks-quick-chip')).toHaveText(['Tomorrow']);
    await compact.getByTestId('tasks-quick-submit').click();
    await expect.poll(() => server.writes.filter((w) => w.method === 'POST').length).toBe(1);
    const post = server.writes.find((w) => w.method === 'POST');
    expect(post.body.ical).toContain('SUMMARY:Call Sam about the venue');
    expect(post.body.ical).toContain(`DUE;VALUE=DATE:${dayStamp(addDays(now, 1))}`);

    await compact.getByTestId('tasks-view-upcoming').click();
    const added = row(page, 'Call Sam about the venue');
    await expect(added.getByTestId('task-due')).toHaveText('Tomorrow');

    await added.getByTestId('task-title').click();
    const sheet = page.getByRole('dialog', { name: 'Task details' });
    await expect(sheet.getByTestId('task-detail')).toHaveAttribute('data-layout', 'sheet');
    await sheet.getByTestId('task-due-next-week').click();
    await expect
      .poll(() => server.writes.filter((w) => w.method === 'PUT').length)
      .toBeGreaterThan(0);
    expect(server.writes.find((w) => w.method === 'PUT').body.ical).toContain(
      `DUE;VALUE=DATE:${dayStamp(nextMonday(now))}`,
    );
    await sheet.getByTestId('task-detail-close').click();
    await expect(sheet).toHaveCount(0);

    // Calendar shows the change too: it reads its events again.
    const gets = () => server.reads();
    const before = gets();
    await row(page, 'Call Sam about the venue').getByTestId('task-check').click();
    await expect
      .poll(() => server.writes.filter((w) => w.method === 'PUT').pop().body.ical)
      .toContain('STATUS:COMPLETED');
    await expect.poll(gets, { timeout: 5000 }).toBeGreaterThan(before);
    // Ticking a task off leaves the page where it is.
    await expect(page).toHaveURL(/\/tasks$/);
    await expect(compact).toBeVisible();

    await compact.getByTestId('tasks-view-done').click();
    await expect(row(page, 'Call Sam about the venue')).toBeVisible();
  });

  test('Add to tasks on an email opens as a sheet', async ({ page }, testInfo) => {
    const server = await fakeCalendarServer(page);
    await navigateToMailbox(page);
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    await openAddToTask(page);
    const sheet = page.getByTestId('add-task-popover');
    await expect(sheet).toHaveAttribute('data-layout', 'sheet');
    await expect(sheet.getByTestId('add-task-title')).toHaveValue('Welcome to Webmail');
    await sheet.locator('[data-testid="add-task-due"]', { hasText: 'Today' }).click();
    await sheet.getByTestId('add-task-submit').click();
    await expect(sheet).toHaveCount(0);
    const post = server.writes.find((w) => w.method === 'POST');
    expect(post.body.ical).toContain('X-FORWARDEMAIL-EMAIL-ID:msg-1');
    await expect(page.getByTestId('reader-task-strip')).toContainText('Welcome to Webmail');
  });
});
