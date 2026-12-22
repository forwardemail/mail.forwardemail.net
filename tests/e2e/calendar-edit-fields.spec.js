import { expect, test } from '@playwright/test';

import { openNewEventModal, setupAuthenticatedSession } from '../fixtures/calendar-helpers.js';
import { mockApi } from './mockApi.js';

// The edit dialog for an existing event, on a phone and on a desktop. Date and
// time fields are the browser's own inputs and open their picker from a click
// anywhere in the field. Delete has to be reachable on both.

const calendars = [{ id: 'calendar', calendar_id: 'calendar', name: 'Calendar' }];
const events = [
  {
    id: 'dentist',
    uid: 'dentist',
    calendar_id: 'calendar',
    summary: 'Dentist appointment',
    start_date: '2026-08-12T15:30:00.000Z',
    end_date: '2026-08-12T16:30:00.000Z',
    ical: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:dentist',
      'DTSTART:20260812T153000Z',
      'DTEND:20260812T163000Z',
      'SUMMARY:Dentist appointment',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  },
];

async function openEditDialog(page) {
  // Record which inputs asked for their native picker. Headless browsers do
  // not draw one, so the call is what can be checked.
  await page.addInitScript(() => {
    window.__pickers = [];
    HTMLInputElement.prototype.showPicker = function () {
      window.__pickers.push(this.type);
    };
  });
  await page.clock.install({ time: new Date('2026-08-12T12:00:00.000Z') });
  await setupAuthenticatedSession(page);
  await mockApi(page, { calendars, events });
  await page.goto('/calendar');
  await expect(page.getByTestId('calendar-ready')).toBeVisible({ timeout: 10_000 });
  await page.getByText('Dentist appointment', { exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Edit event' })).toBeVisible();
  return dialog;
}

const pickers = (page) => page.evaluate(() => window.__pickers);

for (const [name, viewport] of [
  ['phone', { width: 390, height: 844 }],
  ['desktop', { width: 1280, height: 800 }],
]) {
  test.describe(`edit event on a ${name}`, () => {
    test.use({ viewport });

    test('times are native time fields holding the event times', async ({ page }) => {
      const dialog = await openEditDialog(page);
      const times = dialog.locator('input[type="time"]');
      await expect(times).toHaveCount(2);
      // Local times of 15:30Z and 16:30Z, in whatever zone the run uses
      const local = (iso) =>
        new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      await expect(times.nth(0)).toHaveValue(local(events[0].start_date));
      await expect(times.nth(1)).toHaveValue(local(events[0].end_date));
      // The old typed-time fields and their AM/PM selects are gone
      await expect(dialog.getByPlaceholder('12:00')).toHaveCount(0);
    });

    test('a click on the date or time field opens its picker', async ({ page }) => {
      const dialog = await openEditDialog(page);
      // Click the left edge of the field, away from the picker icon
      const startDate = dialog.locator('input[type="date"]').first();
      await startDate.click({ position: { x: 12, y: 12 } });
      await dialog
        .locator('input[type="time"]')
        .first()
        .click({ position: { x: 12, y: 12 } });
      expect(await pickers(page)).toEqual(['date', 'time']);
    });

    test('a new start time moves the end time with it', async ({ page }) => {
      await openEditDialog(page);
      await page.keyboard.press('Escape');
      const dialog = await openNewEventModal(page);
      const times = dialog.locator('input[type="time"]');
      await times.nth(0).fill('07:45');
      // A new event keeps its one hour length when the start moves
      await expect(times.nth(1)).toHaveValue('08:45');
    });

    test('Delete is reachable and asks before deleting', async ({ page }) => {
      const dialog = await openEditDialog(page);
      const remove = dialog.getByLabel('Delete', { exact: true });
      await expect(remove).toBeVisible();
      await remove.click();
      await expect(page.getByRole('heading', { name: 'Delete event?' })).toBeVisible();
    });
  });
}

// A rule the repeat chips cannot represent, like one made in another app.
// It cannot be saved from here, but deleting never rewrites the rule.
const quarterlyIcal = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:quarterly',
  'DTSTART:20260103T150000Z',
  'DTEND:20260103T160000Z',
  'RRULE:FREQ=MONTHLY;BYMONTH=1,4,7,10;BYDAY=1SA',
  'SUMMARY:Quarterly review',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

async function openQuarterlyOccurrence(page) {
  await page.clock.install({ time: new Date('2026-10-03T12:00:00.000Z') });
  await setupAuthenticatedSession(page);
  await mockApi(page, {
    calendars,
    events: [
      {
        id: 'quarterly',
        uid: 'quarterly',
        calendar_id: 'calendar',
        summary: 'Quarterly review',
        start_date: '2026-01-03T15:00:00.000Z',
        end_date: '2026-01-03T16:00:00.000Z',
        ical: quarterlyIcal,
      },
    ],
  });
  await page.goto('/calendar');
  await expect(page.getByTestId('calendar-ready')).toBeVisible({ timeout: 10_000 });
  await page.getByText('Quarterly review', { exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/1st Saturday/)).toBeVisible();
  return dialog;
}

test.describe('a series with a custom repeat rule', () => {
  test('one occurrence can be deleted', async ({ page }) => {
    const dialog = await openQuarterlyOccurrence(page);
    await dialog.getByLabel('Delete', { exact: true }).click();
    const put = page.waitForRequest(
      (r) => r.method() === 'PUT' && r.url().includes('/v1/calendar-events/quarterly'),
    );
    await page.getByRole('button', { name: 'Only this event' }).click();
    const ical = (await put).postDataJSON().ical;
    // The rule is kept as it was and only this Saturday is excluded
    expect(ical).toContain('RRULE:FREQ=MONTHLY;BYMONTH=1,4,7,10;BYDAY=1SA');
    expect(ical).toContain('EXDATE:20261003T150000Z');
  });

  test('one occurrence can be edited, but the series not moved', async ({ page }) => {
    const dialog = await openQuarterlyOccurrence(page);
    await dialog.getByRole('textbox').first().fill('Quarterly review, offsite');
    // Moving the series would need its rule moved too
    await dialog.locator('input[type="time"]').nth(0).fill('16:00');
    await dialog.locator('input[type="time"]').nth(1).fill('17:00');
    await dialog.getByRole('button', { name: 'Update' }).click();
    // The tooltip trigger wraps the button, so the button itself is the last match
    await expect(
      page.getByRole('button', { name: 'All events in the series' }).last(),
    ).toBeDisabled();
    const put = page.waitForRequest(
      (r) => r.method() === 'PUT' && r.url().includes('/v1/calendar-events/quarterly'),
    );
    await page.getByRole('button', { name: 'This event', exact: true }).click();
    const ical = (await put).postDataJSON().ical;
    expect(ical).toContain('RRULE:FREQ=MONTHLY;BYMONTH=1,4,7,10;BYDAY=1SA');
    expect(ical).toContain('RECURRENCE-ID:20261003T150000Z');
    expect(ical).toContain('SUMMARY:Quarterly review\\, offsite');
    // The calendar shows the edit on that date
    await expect(page.getByText('Quarterly review, offsite', { exact: true })).toBeVisible();
  });

  test('the whole series can be renamed, and keeps its rule', async ({ page }) => {
    const dialog = await openQuarterlyOccurrence(page);
    await dialog.getByRole('textbox').first().fill('Quarterly business review');
    await dialog.getByRole('button', { name: 'Update' }).click();
    const put = page.waitForRequest(
      (r) => r.method() === 'PUT' && r.url().includes('/v1/calendar-events/quarterly'),
    );
    await page.getByRole('button', { name: 'All events in the series' }).click();
    const ical = (await put).postDataJSON().ical;
    expect(ical).toContain('SUMMARY:Quarterly business review');
    expect(ical).toContain('RRULE:FREQ=MONTHLY;BYMONTH=1,4,7,10;BYDAY=1SA\r\n');
    expect(ical).toContain('DTSTART:20260103T150000Z');
    expect(ical).not.toContain('RECURRENCE-ID');
  });

  test('an occurrence and the ones after it can be deleted', async ({ page }) => {
    const dialog = await openQuarterlyOccurrence(page);
    await dialog.getByLabel('Delete', { exact: true }).click();
    const put = page.waitForRequest(
      (r) => r.method() === 'PUT' && r.url().includes('/v1/calendar-events/quarterly'),
    );
    await page.getByRole('button', { name: 'This and following events' }).click();
    const ical = (await put).postDataJSON().ical;
    // The series now stops the second before this Saturday
    expect(ical).toContain('RRULE:FREQ=MONTHLY;BYMONTH=1,4,7,10;BYDAY=1SA;UNTIL=20261003T145959Z');
    await expect(page.getByText('Quarterly review', { exact: true })).toHaveCount(0);
  });

  test('the whole series can be deleted', async ({ page }) => {
    const dialog = await openQuarterlyOccurrence(page);
    await dialog.getByLabel('Delete', { exact: true }).click();
    await page.getByRole('button', { name: 'All events in the series' }).click();
    const del = page.waitForRequest(
      (r) => r.method() === 'DELETE' && r.url().includes('/v1/calendar-events/quarterly'),
    );
    await page
      .getByRole('dialog')
      .filter({ hasText: 'Delete event?' })
      .getByRole('button', { name: 'Delete', exact: true })
      .click();
    expect(new URL((await del).url()).pathname).toBe('/v1/calendar-events/quarterly');
    await expect(page.getByText('Quarterly review', { exact: true })).toHaveCount(0);
  });
});

test('a series still shows far from today', async ({ page }) => {
  test.setTimeout(90_000);
  await page.clock.install({ time: new Date('2026-10-07T12:00:00.000Z') });
  await setupAuthenticatedSession(page);
  await mockApi(page, {
    calendars,
    events: [
      {
        id: 'standup',
        uid: 'standup',
        calendar_id: 'calendar',
        summary: 'Weekly standup',
        start_date: '2025-01-06T15:00:00.000Z',
        end_date: '2025-01-06T15:30:00.000Z',
        ical: [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'BEGIN:VEVENT',
          'UID:standup',
          'DTSTART:20250106T150000Z',
          'DTEND:20250106T153000Z',
          'RRULE:FREQ=WEEKLY;BYDAY=MO',
          'SUMMARY:Weekly standup',
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\r\n'),
      },
    ],
  });
  await page.goto('/calendar');
  await expect(page.getByTestId('calendar-ready')).toBeVisible({ timeout: 10_000 });
  const standup = page.getByText('Weekly standup', { exact: true });
  await expect(standup.first()).toBeVisible();
  // Page the month view back to May, past the 90 days before today that are
  // always shown, and check its Mondays are still there
  const back = page.locator('.sx__forward-backward-navigation button').first();
  for (let i = 0; i < 5; i++) await back.click();
  // (the calendar's own heading: the sidebar's month follows it too)
  await expect(page.getByTestId('calendar-ready').getByText('May 2026')).toBeVisible();
  // The May grid runs from Monday April 27 to Sunday June 7: six Mondays
  await expect(standup).toHaveCount(6);
});

test.describe('editing a whole weekly series from a later week', () => {
  // The browser runs in the series' zone, as most people editing their own
  // meetings do, so the form shows the times the server holds.
  test.use({ timezoneId: 'Europe/Berlin' });

  const weeklyIcal = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Mozilla.org/NONSGML Mozilla Calendar V1.1//EN',
    'BEGIN:VTIMEZONE',
    'TZID:Europe/Berlin',
    'BEGIN:DAYLIGHT',
    'TZOFFSETFROM:+0100',
    'TZOFFSETTO:+0200',
    'TZNAME:CEST',
    'DTSTART:19700329T020000',
    'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
    'END:DAYLIGHT',
    'BEGIN:STANDARD',
    'TZOFFSETFROM:+0200',
    'TZOFFSETTO:+0100',
    'TZNAME:CET',
    'DTSTART:19701025T030000',
    'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
    'END:STANDARD',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    'UID:platform-sync',
    'DTSTAMP:20260820T090000Z',
    'DTSTART;TZID=Europe/Berlin:20260901T100000',
    'DTEND;TZID=Europe/Berlin:20260901T104500',
    'RRULE:FREQ=WEEKLY;BYDAY=TU',
    'EXDATE;TZID=Europe/Berlin:20260915T100000',
    'SEQUENCE:1',
    'SUMMARY:Platform sync',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  async function saveSeriesFromOctober(page, change) {
    await page.clock.install({ time: new Date('2026-10-06T06:00:00.000Z') });
    await setupAuthenticatedSession(page);
    await mockApi(page, {
      calendars,
      events: [
        {
          id: 'platform-sync',
          uid: 'platform-sync',
          calendar_id: 'calendar',
          summary: 'Platform sync',
          start_date: '2026-09-01T08:00:00.000Z',
          end_date: '2026-09-01T08:45:00.000Z',
          ical: weeklyIcal,
        },
      ],
    });
    await page.goto('/calendar');
    await expect(page.getByTestId('calendar-ready')).toBeVisible({ timeout: 10_000 });
    // This week's occurrence, five weeks after the series began
    await page.getByText('Platform sync', { exact: true }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Edit event' })).toBeVisible();
    await change(dialog);
    await dialog.getByRole('button', { name: 'Update' }).click();
    const put = page.waitForRequest(
      (r) => r.method() === 'PUT' && r.url().includes('/v1/calendar-events/platform-sync'),
    );
    await page.getByRole('button', { name: 'All events in the series' }).click();
    return (await put).postDataJSON().ical;
  }

  test('a new title keeps the series start and the skipped week', async ({ page }) => {
    const ical = await saveSeriesFromOctober(page, (dialog) =>
      dialog.getByRole('textbox').first().fill('Platform weekly'),
    );
    expect(ical).toContain('SUMMARY:Platform weekly');
    // Not moved to 6 October: the September weeks stay
    expect(ical).toContain('DTSTART;TZID=Europe/Berlin:20260901T100000');
    expect(ical).toContain('EXDATE;TZID=Europe/Berlin:20260915T100000');
  });

  test('a new time moves the series and the skipped week with it', async ({ page }) => {
    const ical = await saveSeriesFromOctober(page, async (dialog) => {
      const times = dialog.locator('input[type="time"]');
      await times.nth(0).fill('11:00');
      await times.nth(1).fill('11:45');
    });
    expect(ical).toContain('DTSTART;TZID=Europe/Berlin:20260901T110000');
    expect(ical).toContain('DTEND;TZID=Europe/Berlin:20260901T114500');
    expect(ical).toContain('EXDATE;TZID=Europe/Berlin:20260915T110000');
  });

  // The week the dialog opens on is the first one shown: 29 September, the
  // fourth week held (15 September was skipped).
  async function saveFollowingAt11(page, extra = async () => {}) {
    await page.clock.install({ time: new Date('2026-10-06T06:00:00.000Z') });
    await setupAuthenticatedSession(page);
    await mockApi(page, {
      calendars,
      events: [
        {
          id: 'platform-sync',
          uid: 'platform-sync',
          calendar_id: 'calendar',
          summary: 'Platform sync',
          start_date: '2026-09-01T08:00:00.000Z',
          end_date: '2026-09-01T08:45:00.000Z',
          ical: weeklyIcal,
        },
      ],
    });
    await page.goto('/calendar');
    await expect(page.getByTestId('calendar-ready')).toBeVisible({ timeout: 10_000 });
    await page.getByText('Platform sync', { exact: true }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Edit event' })).toBeVisible();
    await expect(dialog.locator('input[type="date"]').first()).toHaveValue('2026-09-29');
    const times = dialog.locator('input[type="time"]');
    await times.nth(0).fill('11:00');
    await times.nth(1).fill('11:45');
    await extra(dialog);
    await dialog.getByRole('button', { name: 'Update' }).click();
  }

  test('"This and following" ends the series there and starts the rest anew', async ({ page }) => {
    await saveFollowingAt11(page);
    const post = page.waitForRequest(
      (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/v1/calendar-events',
    );
    const put = page.waitForRequest(
      (r) => r.method() === 'PUT' && r.url().includes('/v1/calendar-events/platform-sync'),
    );
    await page.getByRole('button', { name: 'This and following events' }).click();

    const rest = (await post).postDataJSON().ical;
    expect(rest).toContain('DTSTART;TZID=Europe/Berlin:20260929T110000');
    expect(rest).toContain('DTEND;TZID=Europe/Berlin:20260929T114500');
    expect(rest).toContain('RRULE:FREQ=WEEKLY;BYDAY=TU');
    expect(rest).not.toMatch(/^UID:platform-sync\r?$/m);
    // The skipped week is before it, in the first half
    expect(rest).not.toContain('EXDATE');

    const first = (await put).postDataJSON().ical;
    // 29 September 10:00 in Berlin is 08:00 UTC: the first half stops a second before
    expect(first).toContain('RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20260929T075959Z');
    expect(first).toContain('DTSTART;TZID=Europe/Berlin:20260901T100000');
    expect(first).toContain('EXDATE;TZID=Europe/Berlin:20260915T100000');
    await expect(page.getByText('Events updated')).toBeVisible();
  });

  test('"This and following" leaves nothing behind when the series cannot be shortened', async ({
    page,
  }) => {
    await saveFollowingAt11(page);
    // (after the mock API's routes, so it comes before them)
    await page.route('**/v1/calendar-events/platform-sync', (route) =>
      route.request().method() === 'PUT'
        ? route.fulfill({ status: 500, body: '{"message":"Server error"}' })
        : route.fallback(),
    );
    const removed = page.waitForRequest(
      (r) => r.method() === 'DELETE' && r.url().includes('/v1/calendar-events/evt-'),
    );
    await page.getByRole('button', { name: 'This and following events' }).click();
    // The new series repeated the old one's weeks: it is taken away again
    await removed;
    await expect(page.getByText('Server error')).toBeVisible();
  });

  test('"This and following" shows the new series as edited at once', async ({ page }) => {
    await saveFollowingAt11(page, async (dialog) => {
      await dialog.locator('textarea').first().fill('Agenda in the team doc');
    });
    const post = page.waitForRequest(
      (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/v1/calendar-events',
    );
    await page.getByRole('button', { name: 'This and following events' }).click();
    expect((await post).postDataJSON().ical).toContain('DESCRIPTION:Agenda in the team doc');
    await expect(page.getByText('Events updated')).toBeVisible();
    // A later week of the new series opens with the new text, not the old
    await page.getByText('Platform sync', { exact: true }).first().click();
    const again = page.getByRole('dialog');
    await expect(again.locator('input[type="date"]').first()).toHaveValue('2026-09-29');
    await expect(again.locator('textarea').first()).toHaveValue('Agenda in the team doc');
  });

  test('a move to Wednesday makes it a Wednesday series', async ({ page }) => {
    // One day later than the Tuesday that was opened
    const ical = await saveSeriesFromOctober(page, async (dialog) => {
      const date = dialog.locator('input[type="date"]').first();
      const opened = await date.inputValue();
      const next = new Date(Date.parse(`${opened}T00:00:00Z`) + 86400000);
      await date.fill(next.toISOString().slice(0, 10));
    });
    expect(ical).toContain('DTSTART;TZID=Europe/Berlin:20260902T100000');
    // Not one Wednesday and then Tuesdays again
    expect(ical).toContain('RRULE:FREQ=WEEKLY;BYDAY=WE');
    expect(ical).toContain('EXDATE;TZID=Europe/Berlin:20260916T100000');
  });
});

test.describe('editing a whole weekly task series from a later week', () => {
  test.use({ timezoneId: 'Europe/Berlin' });

  // A weekly chore as Thunderbird stores a repeating task
  const taskIcal = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Mozilla.org/NONSGML Mozilla Calendar V1.1//EN',
    'BEGIN:VTODO',
    'UID:bins-out',
    'DTSTAMP:20260820T090000Z',
    'DTSTART;TZID=Europe/Berlin:20260901T180000',
    'DUE;TZID=Europe/Berlin:20260901T183000',
    'RRULE:FREQ=WEEKLY;BYDAY=TU',
    'STATUS:NEEDS-ACTION',
    'SUMMARY:Bins out',
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n');

  test('a new title keeps the series start', async ({ page }) => {
    await page.clock.install({ time: new Date('2026-10-06T06:00:00.000Z') });
    await setupAuthenticatedSession(page);
    await mockApi(page, {
      calendars,
      events: [
        {
          id: 'bins-out',
          uid: 'bins-out',
          calendar_id: 'calendar',
          summary: 'Bins out',
          component_type: 'VTODO',
          start_date: '2026-09-01T16:00:00.000Z',
          end_date: '2026-09-01T16:30:00.000Z',
          ical: taskIcal,
        },
      ],
    });
    await page.goto('/calendar');
    await expect(page.getByTestId('calendar-ready')).toBeVisible({ timeout: 10_000 });
    // This week's occurrence, five weeks after the series began
    await page.getByText('Bins out', { exact: true }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: /Edit (task|event)/ })).toBeVisible();
    await dialog.getByRole('textbox').first().fill('Bins and recycling out');
    await dialog.getByRole('button', { name: 'Update' }).click();
    const put = page.waitForRequest(
      (r) => r.method() === 'PUT' && r.url().includes('/v1/calendar-events/bins-out'),
    );
    await page.getByRole('button', { name: 'All events in the series' }).click();
    const ical = (await put).postDataJSON().ical;
    expect(ical).toContain('SUMMARY:Bins and recycling out');
    // Not moved to 6 October: the September weeks stay
    expect(ical).toContain('DTSTART;TZID=Europe/Berlin:20260901T180000');
    expect(ical).toContain('DUE;TZID=Europe/Berlin:20260901T183000');
    expect(ical).toContain('RRULE:FREQ=WEEKLY;BYDAY=TU');
  });
});

test.describe('a repeating all-day event', () => {
  // Every day of a conference week, all day
  const conference = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:conference',
    'DTSTAMP:20261101T090000Z',
    'DTSTART;VALUE=DATE:20261207',
    'DTEND;VALUE=DATE:20261208',
    'RRULE:FREQ=DAILY;UNTIL=20261211',
    'SUMMARY:Conference',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  test('a new end date for the series leaves each day one day long', async ({ page }) => {
    await page.clock.install({ time: new Date('2026-12-09T12:00:00.000Z') });
    await setupAuthenticatedSession(page);
    await mockApi(page, {
      calendars,
      events: [
        {
          id: 'conference',
          uid: 'conference',
          calendar_id: 'calendar',
          summary: 'Conference',
          start_date: '2026-12-07T00:00:00.000Z',
          end_date: '2026-12-08T00:00:00.000Z',
          ical: conference,
        },
      ],
    });
    await page.goto('/calendar');
    await expect(page.getByTestId('calendar-ready')).toBeVisible({ timeout: 10_000 });
    await page.getByText('Conference', { exact: true }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Edit event' })).toBeVisible();
    // For a repeating event the second date is when the series ends
    const ends = dialog.locator('input[type="date"]').nth(1);
    await expect(ends).toHaveValue('2026-12-11');
    await ends.fill('2026-12-13');
    await dialog.getByRole('button', { name: 'Update' }).click();
    const put = page.waitForRequest(
      (r) => r.method() === 'PUT' && r.url().includes('/v1/calendar-events/conference'),
    );
    await page.getByRole('button', { name: 'All events in the series' }).click();
    const ical = (await put).postDataJSON().ical;
    expect(ical).toContain('RRULE:FREQ=DAILY;UNTIL=20261213');
    expect(ical).toContain('DTSTART;VALUE=DATE:20261207');
    expect(ical).toContain('DTEND;VALUE=DATE:20261208');
  });
});

// On a laptop screen the event dialogs are taller than the window: the
// fields scroll inside them and Save and Cancel stay on screen.
test.describe('event dialogs on a 1280 by 720 screen', () => {
  test.use({ viewport: { width: 1280, height: 720 } });

  const footerOnScreen = async (dialog, save) => {
    await expect(save).toBeInViewport({ ratio: 1 });
    // without scrolling the dialog as a whole
    expect(await dialog.evaluate((node) => node.scrollTop)).toBe(0);
  };

  test('a new event shows Save without scrolling', async ({ page }) => {
    await page.clock.install({ time: new Date('2026-08-12T12:00:00.000Z') });
    await setupAuthenticatedSession(page);
    await mockApi(page, { calendars, events });
    await page.goto('/calendar');
    await expect(page.getByTestId('calendar-ready')).toBeVisible({ timeout: 10_000 });
    const dialog = await openNewEventModal(page);
    // with every field showing
    await dialog.getByRole('button', { name: 'More details' }).click();
    await expect(dialog.getByText('Location', { exact: true })).toBeVisible();
    await footerOnScreen(dialog, dialog.getByRole('button', { name: 'Save', exact: true }));
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport({ ratio: 1 });
  });

  test('an event being edited shows Save without scrolling', async ({ page }) => {
    const dialog = await openEditDialog(page);
    await footerOnScreen(dialog, dialog.getByRole('button', { name: 'Update', exact: true }));
  });
});

test('a description cannot cover the event dialog with the classes of the app', async ({
  page,
}) => {
  await page.clock.install({ time: new Date('2026-08-12T12:00:00.000Z') });
  await setupAuthenticatedSession(page);
  const cover = '<div class="fixed inset-0 z-50 bg-background">Sign in again</div>';
  await mockApi(page, { calendars, events: [{ ...events[0], description: cover }] });
  await page.goto('/calendar');
  await expect(page.getByTestId('calendar-ready')).toBeVisible({ timeout: 10_000 });
  await page.getByText('Dentist appointment', { exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Sign in again')).toBeAttached();
  const update = dialog.getByRole('button', { name: 'Update', exact: true });
  await expect(update).toBeVisible();
  expect(
    await update.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return node === top || node.contains(top);
    }),
  ).toBe(true);
});
