import { expect, test } from '@playwright/test';

import { setupAuthenticatedSession } from '../fixtures/calendar-helpers.js';
import { mockApi } from './mockApi.js';

// The calendar's left sidebar (new event, month grid, calendars) and the view
// chips that replace Schedule-X's view menu on desktop and web.

const calendars = [
  { id: 'home', calendar_id: 'home', name: 'Home', color: '#2563eb' },
  { id: 'work', calendar_id: 'work', name: 'Work', color: '#16a34a' },
];
const event = (id, calendarId, summary, start, end) => ({
  id,
  uid: id,
  calendar_id: calendarId,
  summary,
  start_date: start,
  end_date: end,
  ical: [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    `UID:${id}`,
    `DTSTART:${start.replace(/[-:]/g, '').replace('.000', '')}`,
    `DTEND:${end.replace(/[-:]/g, '').replace('.000', '')}`,
    `SUMMARY:${summary}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n'),
});
const events = [
  event('dentist', 'home', 'Dentist', '2026-08-12T15:00:00.000Z', '2026-08-12T16:00:00.000Z'),
  event('standup', 'work', 'Standup', '2026-08-13T15:00:00.000Z', '2026-08-13T15:30:00.000Z'),
  event(
    'review',
    'work',
    'Quarterly review',
    '2026-09-16T15:00:00.000Z',
    '2026-09-16T16:00:00.000Z',
  ),
];

async function openCalendar(page) {
  await page.clock.install({ time: new Date('2026-08-12T12:00:00.000Z') });
  await setupAuthenticatedSession(page);
  await mockApi(page, { calendars, events });
  await page.goto('/calendar');
  await expect(page.getByTestId('calendar-ready')).toBeVisible({ timeout: 10_000 });
}

const viewChip = (page, view) => page.locator(`input[name="calendar-view"][value="${view}"]`);

test.describe('calendar sidebar on a desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('the view chips replace the view menu and switch the view', async ({ page }) => {
    await openCalendar(page);
    await expect(page.locator('.sx__view-selection')).toBeHidden();
    await expect(viewChip(page, 'month-grid')).toBeChecked();

    await page.getByTestId('calendar-view-week').click();
    await expect(viewChip(page, 'week')).toBeChecked();
    await expect(page.locator('.sx__week-grid')).toBeVisible();

    await page.getByTestId('calendar-view-day').click();
    await expect(viewChip(page, 'day')).toBeChecked();
    await expect(page.locator('.sx__week-grid .sx__time-grid-day')).toHaveCount(1);
  });

  test('a day in the month grid moves the calendar there', async ({ page }) => {
    await openCalendar(page);
    const sidebar = page.getByTestId('calendar-sidebar');
    await expect(sidebar.getByTestId('calendar-mini-month')).toContainText('August 2026');
    await expect(sidebar.locator('[aria-current="date"]')).toHaveAttribute(
      'data-date',
      '2026-08-12',
    );

    // Paging the small grid leaves the calendar where it is.
    await sidebar.getByTestId('mini-month-next').click();
    await expect(sidebar.getByTestId('calendar-mini-month')).toContainText('September 2026');
    await expect(page.getByText('Quarterly review')).toHaveCount(0);

    // A day in it moves the calendar, in the view it was in.
    await sidebar.locator('[data-date="2026-09-16"]').click();
    await expect(page.getByText('Quarterly review').first()).toBeVisible();
    await expect(viewChip(page, 'month-grid')).toBeChecked();
    await expect(sidebar.locator('[data-date="2026-09-16"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  test("today is marked in the app's colour in the dark theme, as in the sidebar", async ({
    page,
  }) => {
    await page.addInitScript(() => localStorage.setItem('webmail_theme', 'dark'));
    await openCalendar(page);
    const fill = (locator) =>
      locator.evaluate((element) => getComputedStyle(element).backgroundColor);
    const sidebarToday = page.getByTestId('calendar-sidebar').locator('[aria-current="date"]');
    const expected = await fill(sidebarToday);
    await expect
      .poll(() => fill(page.locator('.sx__month-grid-day__header-date.sx__is-today')))
      .toBe(expected);
    await page.getByTestId('calendar-view-week').click();
    await expect
      .poll(() => fill(page.locator('.sx__week-grid__date--is-today .sx__week-grid__date-number')))
      .toBe(expected);
  });

  test('the calendars list hides and shows a calendar', async ({ page }) => {
    await openCalendar(page);
    const list = page.getByTestId('calendar-sidebar-calendars');
    const work = list.getByRole('checkbox', { name: 'Work' });
    await expect(list.getByRole('checkbox')).toHaveCount(2);
    await expect(work).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('Standup').first()).toBeVisible();

    await work.click();
    await expect(work).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByText('Standup')).toHaveCount(0);
    await expect(page.getByText('Dentist').first()).toBeVisible();

    await work.click();
    await expect(page.getByText('Standup').first()).toBeVisible();
    // The header dropdown is not shown beside the sidebar.
    await expect(page.locator('.calendar-filter')).toHaveCount(0);
  });

  test('New event opens the new event dialog', async ({ page }) => {
    await openCalendar(page);
    await page.getByTestId('calendar-sidebar-new-event').click();
    await expect(
      page.getByRole('dialog').getByRole('heading', { name: 'New Event' }),
    ).toBeVisible();
  });
});

test.describe('calendar between tablet and laptop width', () => {
  test.use({ viewport: { width: 900, height: 800 } });

  test('keeps the chips and the calendars dropdown, with no sidebar', async ({ page }) => {
    await openCalendar(page);
    await expect(page.getByTestId('calendar-sidebar')).toHaveCount(0);
    await expect(page.locator('.calendar-filter')).toBeVisible();
    await expect(page.getByTestId('calendar-view-week')).toBeVisible();
  });
});

test.describe('calendar on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('keeps Schedule-X view menu and has no sidebar or chips', async ({ page }) => {
    await openCalendar(page);
    await expect(page.getByTestId('calendar-sidebar')).toHaveCount(0);
    await expect(page.locator('input[name="calendar-view"]')).toHaveCount(0);
    await expect(page.locator('.sx__view-selection')).toBeVisible();
  });
});
