/**
 * What the Calendar screen writes when an event is made, edited, copied or
 * imported. The calendar grid (Schedule-X), the store of events and the
 * outbox are stood in for; the forms and the iCalendar text are the real code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import ICAL from 'ical.js';

process.env.TZ = 'America/New_York';
// (a short list: every zone is a row in the form)
vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue(['Europe/London', 'Asia/Tokyo']);

vi.setConfig({ testTimeout: 60_000 });

const h = vi.hoisted(() => ({
  events: [] as Array<Record<string, unknown>>,
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  calendars: [] as Array<{ id: string; name: string }>,
  queued: [] as Array<{ text: string; attachments: Array<{ content: string }> }>,
  download: vi.fn(),
  reads: 0,
  // The calendar grid's own object, which reports a click on an item
  grid: null as null | {
    events: { getAll(): Array<Record<string, unknown>> };
    $app: { config: { callbacks: { onEventClick(event: unknown, e: unknown): void } } };
  },
}));

vi.mock('@schedule-x/svelte', async () => ({
  ScheduleXCalendar: (await import('svelte')).createRawSnippet((props: unknown) => {
    h.grid = (props as { calendarApp: typeof h.grid }).calendarApp;
    return { render: () => '<div></div>' };
  }),
}));
vi.mock('../../src/backends/calendar', () => ({
  calendarBackendFor: () => ({
    listCalendars: async () => structuredClone(h.calendars),
    listEvents: async () => {
      h.reads += 1;
      return structuredClone(h.events);
    },
    createEvent: (...a: unknown[]) => h.create(...a),
    updateEvent: (...a: unknown[]) => h.update(...a),
    deleteEvent: (...a: unknown[]) => h.remove(...a),
  }),
}));
// Nothing here may reach a server (contacts are looked up for the attendees)
vi.mock('../../src/utils/remote', () => ({
  Remote: { request: async () => Promise.reject(new Error('offline')) },
}));
vi.stubGlobal('fetch', async () => Promise.reject(new Error('offline')));
vi.mock('$lib/components/ui/popover', async () => {
  const Always = (await import('./stubs/Always.svelte')).default;
  return { Popover: Always, PopoverContent: Always, PopoverTrigger: Always };
});
vi.mock('../../src/utils/db', () => ({
  db: { meta: { get: async () => undefined, put: async () => undefined } },
}));
vi.mock('../../src/utils/outbox-service', () => ({
  queueEmail: async (mail: (typeof h.queued)[number]) => void h.queued.push(mail),
}));
vi.mock('../../src/utils/download', () => ({
  downloadFile: (...a: unknown[]) => h.download(...a),
}));

// A summary already made, with a deadline that is a day and no time
vi.mock('../../src/utils/ai/summary', async (original) => {
  const summary = await original<typeof import('../../src/utils/ai/summary')>();
  const answer = '{"needs":[{"text":"Send the draft","due":"2027-01-20"}]}';
  return {
    ...summary,
    cachedSummary: () => ({ ...summary.parseSummary(answer, () => undefined), count: 1 }),
  };
});

import AiSummaryCard from '../../src/svelte/components/AiSummaryCard.svelte';
import Calendar from '../../src/svelte/Calendar.svelte';
import { i18n } from '../../src/utils/i18n';

const toasts = { show: vi.fn() };
type Api = { prefillQuickEvent: () => void };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-01-12T12:00:00-05:00'));
  vi.clearAllMocks();
  h.events = [];
  h.queued = [];
  h.create.mockImplementation(async (_calendar: string, ical: string) => ({
    id: 'new-1',
    uid: 'new-1',
    ical,
  }));
  h.update.mockResolvedValue({});
  h.remove.mockResolvedValue(undefined);
  h.calendars = [{ id: 'cal', name: 'Calendar' }];
  localStorage.setItem('webmail_alias_auth', 'me@example.com:x');
  localStorage.setItem('webmail_email', 'me@example.com');
  // jsdom has no layout; the dialogs only need these to exist
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  history.replaceState(null, '', '/');
});

const vevent = (uid: string, lines: string[], kind = 'VEVENT') => [
  `BEGIN:${kind}`,
  `UID:${uid}`,
  'DTSTAMP:20270101T000000Z',
  ...lines,
  `END:${kind}`,
];
const calendar = (...lines: string[]) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', ...lines, 'END:VCALENDAR'].join('\r\n');
const stored = (uid: string, summary: string, start: string, end: string, ical: string, x = {}) =>
  h.events.push({
    id: `id-${uid}`,
    uid,
    calendar_id: 'cal',
    summary,
    start_date: start,
    end_date: end,
    ical,
    ...x,
  });

/** The screen with the item `id` open. */
async function openItem(id: string) {
  history.replaceState(null, '', `/calendar#event=${encodeURIComponent(id)}`);
  render(Calendar, { active: true, toasts });
  return screen.findByRole('dialog', {}, { timeout: 10_000 });
}

/** The screen with a new event open. */
async function openNew() {
  let api: Api | undefined;
  render(Calendar, { active: true, toasts, registerApi: (a: unknown) => (api = a as Api) });
  await waitFor(
    () => {
      api!.prefillQuickEvent();
      expect(title()).toBeTruthy();
    },
    { timeout: 10_000 },
  );
}
const title = () => document.getElementById('event-title') as HTMLInputElement;
const type = (el: HTMLElement, value: string) => fireEvent.input(el, { target: { value } });
const button = (name: string | RegExp) =>
  within(screen.getAllByRole('dialog').at(-1)!).getAllByRole('button', { name }).at(-1)!;
const lines = (ical: string) => ical.replace(/\r\n[ \t]/g, '').split('\r\n');
const lastIcal = (fn: typeof h.create, at: number) => String(fn.mock.calls.at(-1)![at]);

const save = async (name = 'Save') => {
  // (the dialog before it may still be closing)
  await fireEvent.click(await waitFor(() => button(name)));
};
const wholeSeries = async () => {
  await fireEvent.click(await screen.findByText('All events in the series'));
};

describe('a new event from its title', () => {
  it('starts and ends tomorrow', async () => {
    await openNew();
    await type(title(), 'Lunch tomorrow 1pm');
    await fireEvent.keyDown(title(), { key: 'Enter' });
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
    const ical = lines(lastIcal(h.create, 1));
    expect(ical).toContain('SUMMARY:Lunch');
    expect(ical).toContain('DTSTART;TZID=America/New_York:20270113T130000');
    expect(ical).toContain('DTEND;TZID=America/New_York:20270113T140000');
  });

  it('may run past midnight', async () => {
    await openNew();
    await type(title(), 'Party tomorrow 11pm-1am');
    await fireEvent.keyDown(title(), { key: 'Enter' });
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
    const ical = lines(lastIcal(h.create, 1));
    expect(ical).toContain('DTSTART;TZID=America/New_York:20270113T230000');
    expect(ical).toContain('DTEND;TZID=America/New_York:20270114T010000');
  });
});

it('a copied task without a date gets one from its new title', async () => {
  stored('sam', 'Call Sam', '', '', calendar(...vevent('sam', ['SUMMARY:Call Sam'], 'VTODO')), {
    component_type: 'VTODO',
  });
  await openItem('id-sam');
  await fireEvent.click(button('Duplicate'));
  await type(title(), 'Call Sam tomorrow 3pm');
  await fireEvent.keyDown(title(), { key: 'Enter' });
  await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
  const ical = lines(lastIcal(h.create, 1));
  expect(ical).toContain('SUMMARY:Call Sam');
  expect(ical).toContain('DUE;TZID=America/New_York:20270113T150000');
});

it('has no Tasks tab: tasks have a page of their own', async () => {
  render(Calendar, { active: true, toasts });
  await waitFor(() => expect(h.grid).toBeTruthy(), { timeout: 10_000 });
  expect(screen.queryByRole('button', { name: /^(new )?tasks?$/i })).toBeNull();
  expect(screen.queryByRole('tab', { name: 'Tasks' })).toBeNull();
});

it('reads its items again for a task changed on the Tasks page while it is hidden', async () => {
  // (the task's reminder is scheduled from what it reads)
  let api: { reload(): void } | undefined;
  render(Calendar, { active: false, toasts, registerApi: (a: unknown) => (api = a as typeof api) });
  h.reads = 0;
  api!.reload();
  await waitFor(() => expect(h.reads).toBeGreaterThan(0));
  await new Promise((r) => setTimeout(r, 300));
  const before = h.reads;
  window.dispatchEvent(
    new CustomEvent('webmail:calendar-events-changed', { detail: { source: 'tasks' } }),
  );
  await waitFor(() => expect(h.reads).toBeGreaterThan(before), { timeout: 5_000 });
});

const setTimes = async (dialog: HTMLElement, from: string, to: string) => {
  const inputs = [...dialog.querySelectorAll('input[type="time"]')] as HTMLInputElement[];
  for (const [el, value] of [
    [inputs[0], from],
    [inputs[1], to],
  ] as const) {
    await type(el, value);
    await fireEvent.change(el);
  }
};

describe('a deadline from a summary', () => {
  it('stays on its day', async () => {
    const card = render(AiSummaryCard, {
      account: 'me@example.com',
      messageId: 'm1',
      subject: 'Draft',
      version: '1',
      open: true,
      onClose: () => {},
      onReply: () => {},
      replyLabel: 'Reply',
      navigate: () => {},
    });
    const needs = await screen.findByTestId('ai-summary-needs');
    expect(needs.textContent).toContain('Jan 20');
    expect(needs.textContent).not.toContain('12:00');
    await fireEvent.click(screen.getByTestId('ai-summary-calendar'));
    card.unmount();

    render(Calendar, { active: true, toasts });
    const dialog = await screen.findByRole('dialog', {}, { timeout: 10_000 });
    expect(title().value).toBe('Send the draft');
    expect((dialog.querySelector('input[type="date"]') as HTMLInputElement).value).toBe(
      '2027-01-20',
    );
  });
});

describe('closing a form with changes', () => {
  const question = () => screen.findByText('Discard changes?');
  const escape = (el: Element) => fireEvent.keyDown(el, { key: 'Escape' });
  const START = '2027-01-15T15:00:00.000Z';
  const END = '2027-01-15T16:00:00.000Z';
  const LUNCH = ['DTSTART:20270115T150000Z', 'DTEND:20270115T160000Z', 'SUMMARY:Lunch'];
  const openLunch = () => {
    stored('lunch', 'Lunch', START, END, calendar(...vevent('lunch', LUNCH)));
    return openItem('id-lunch');
  };
  const editTitle = (dialog: HTMLElement) => within(dialog).getAllByRole('textbox')[0];

  it('asks before a new event is thrown away by its X', async () => {
    await openNew();
    await type(title(), 'Dinner');
    await fireEvent.click(button('Close'));
    await question();
    await fireEvent.click(button('Cancel'));
    await waitFor(() => expect(screen.queryByText('Discard changes?')).toBeNull());
    expect(title().value).toBe('Dinner');

    await fireEvent.click(button('Close'));
    await question();
    await fireEvent.click(screen.getByTestId('confirm-remove-yes'));
    await waitFor(() => expect(title()).toBeNull());
  });

  it.each([
    ['X', () => fireEvent.click(button('Close'))],
    ['Escape', () => escape(document.activeElement ?? document.body)],
    ['Cancel', () => fireEvent.click(button('Cancel'))],
  ])('asks before an edit is thrown away by %s', async (_name, close) => {
    const dialog = await openLunch();
    await type(editTitle(dialog), 'Lunch with Sam');
    await close();
    await question();
    expect((editTitle(dialog) as HTMLInputElement).value).toBe('Lunch with Sam');
  });

  // (the dialog it was copied from may still be closing)
  const closeCopy = () => {
    const copy = title().closest<HTMLElement>('[role="dialog"]')!;
    return fireEvent.click(within(copy).getByRole('button', { name: 'Close' }));
  };

  it('asks before a copy of an edited event is thrown away', async () => {
    const dialog = await openLunch();
    await type(editTitle(dialog), 'Lunch with Sam');
    await fireEvent.click(button('Duplicate'));
    await waitFor(() => expect(title()?.value).toContain('Lunch with Sam'));
    await closeCopy();
    await question();
  });

  it('closes a copy of an event that was not changed', async () => {
    await openLunch();
    await fireEvent.click(button('Duplicate'));
    await waitFor(() => expect(title()).toBeTruthy());
    await closeCopy();
    await waitFor(() => expect(title()).toBeNull());
    expect(screen.queryByText('Discard changes?')).toBeNull();
  });

  it('closes an event that was only looked at', async () => {
    await openLunch();
    await fireEvent.click(button('Close'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('names the X in the language of the app', async () => {
    await openLunch();
    await i18n.setLocale('de');
    try {
      await waitFor(() => expect(button('Schließen')).toBeTruthy());
    } finally {
      await i18n.setLocale('en');
    }
  });
});

describe('an event kept in another time zone', () => {
  const london = (uid = 'london', extra: string[] = []) =>
    calendar(
      ...vevent(uid, [
        'DTSTART;TZID=Europe/London:20270115T150000',
        'DTEND;TZID=Europe/London:20270115T160000',
        'SUMMARY:Call',
        ...extra,
      ]),
    );
  const store = (ical = london()) =>
    stored('london', 'Call', '2027-01-15T15:00:00.000Z', '2027-01-15T16:00:00.000Z', ical, {
      timezone: 'Europe/London',
      attendees: 'sam@example.com',
    });

  it('stays at its time when only the title changes', async () => {
    store();
    const dialog = await openItem('id-london');
    expect((dialog.querySelector('input[type="time"]') as HTMLInputElement).value).toBe('10:00');
    await type(within(dialog).getAllByRole('textbox')[0], 'Call with Sam');
    await save('Update');
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    const ical = lines(lastIcal(h.update, 2));
    expect(ical).toContain('SUMMARY:Call with Sam');
    expect(ical).toContain('DTSTART;TZID=Europe/London:20270115T150000');
    expect(ical).toContain('DTEND;TZID=Europe/London:20270115T160000');
  });

  it('moves by what was typed on this clock', async () => {
    store();
    const dialog = await openItem('id-london');
    const [from, to] = [...dialog.querySelectorAll('input[type="time"]')] as HTMLInputElement[];
    for (const [el, value] of [
      [from, '11:30'],
      [to, '12:30'],
    ] as const) {
      await type(el, value);
      await fireEvent.change(el);
    }
    await save('Update');
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    expect(lines(lastIcal(h.update, 2))).toContain('DTSTART;TZID=Europe/London:20270115T163000');
  });

  it('repeats on the day it moves to in its own zone', async () => {
    stored(
      'berlin',
      'Weekly',
      '2027-01-11T22:00:00.000Z',
      '2027-01-11T22:30:00.000Z',
      calendar(
        ...vevent('berlin', [
          'DTSTART;TZID=Europe/Berlin:20270111T230000',
          'DTEND;TZID=Europe/Berlin:20270111T233000',
          'RRULE:FREQ=WEEKLY;BYDAY=MO',
          'SUMMARY:Weekly',
        ]),
      ),
      { timezone: 'Europe/Berlin' },
    );
    const edit = async (choice: string) => {
      const dialog = await openItem('id-berlin::2027-01-18T22:00:00.000Z');
      await setTimes(dialog, '19:00', '19:30');
      await save('Update');
      await fireEvent.click(await screen.findByText(choice));
    };
    await edit('All events in the series');
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    let ical = lines(lastIcal(h.update, 2));
    expect(ical).toContain('DTSTART;TZID=Europe/Berlin:20270112T010000');
    expect(ical).toContain('RRULE:FREQ=WEEKLY;BYDAY=TU');

    cleanup();
    await edit('This and following events');
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
    ical = lines(lastIcal(h.create, 1));
    expect(ical).toContain('DTSTART;TZID=Europe/Berlin:20270119T010000');
    expect(ical).toContain('RRULE:FREQ=WEEKLY;BYDAY=TU');
  });

  for (const [name, param] of [
    ['GMT Standard Time', 'GMT Standard Time'],
    [
      '(UTC+00:00) Dublin, Edinburgh, Lisbon, London',
      '"(UTC+00:00) Dublin, Edinburgh, Lisbon, London"',
    ],
  ]) {
    it(`by the name Outlook gives it moves and stays in it: ${name}`, async () => {
      stored(
        'london',
        'Call',
        '2027-01-15T15:00:00.000Z',
        '2027-01-15T16:00:00.000Z',
        london().replaceAll('TZID=Europe/London', `TZID=${param}`),
        { timezone: name },
      );
      const dialog = await openItem('id-london');
      await setTimes(dialog, '11:30', '12:30');
      await save('Update');
      await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
      const text = lastIcal(h.update, 2);
      expect(lines(text)).toContain(`DTSTART;TZID=${param}:20270115T163000`);
      const root = new ICAL.Component(ICAL.parse(text));
      const zone = root.getFirstSubcomponent('vtimezone')!;
      expect(zone.getFirstPropertyValue('tzid')).toBe(name);
    });
  }

  it('is copied at the same time', async () => {
    store();
    await openItem('id-london');
    await fireEvent.click(button('Duplicate'));
    await save();
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
    expect(lines(lastIcal(h.create, 1))).toContain('DTSTART;TZID=America/New_York:20270115T100000');
  });
});

describe('invitations', () => {
  const invitation = () =>
    lines(
      new TextDecoder().decode(
        Uint8Array.from(atob(h.queued[0].attachments[0].content), (c) => c.charCodeAt(0)),
      ),
    );
  const inviteSam = async () => {
    await fireEvent.click(button(/^More details/));
    const people = document.getElementById('new-event-attendee-input') as HTMLInputElement;
    await type(people, 'sam@example.com');
  };
  const sent = async () => {
    await save();
    await waitFor(() => expect(h.queued).toHaveLength(1));
    return invitation();
  };

  it('carry the time in the zone that was picked', async () => {
    await openNew();
    await type(title(), 'Planning 3pm');
    await inviteSam();
    const search = screen.getByPlaceholderText(/search time zones/i);
    await type(search, 'Europe/London');
    await fireEvent.click(screen.getByText('Europe/London'));
    await fireEvent.blur(title());
    const ical = await sent();
    expect(lines(lastIcal(h.create, 1))).toContain('DTSTART;TZID=Europe/London:20270112T150000');
    expect(ical).toContain('DTSTART;TZID=Europe/London:20270112T150000');
    expect(ical).toContain('DTEND;TZID=Europe/London:20270112T160000');
    expect(h.queued[0].text).toMatch(/3:00\sPM GMT/);
  });

  it('are all-day and repeat when the event does', async () => {
    await openNew();
    await type(title(), 'Conference');
    await inviteSam();
    await fireEvent.click(document.querySelector('[role="dialog"] [role="checkbox"]')!);
    await fireEvent.click(await screen.findByText('Weekly'));
    const ical = await sent();
    expect(ical).toContain('DTSTART;VALUE=DATE:20270112');
    expect(ical).toContain('DTEND;VALUE=DATE:20270113');
    expect(ical.some((l) => l.startsWith('RRULE:FREQ=WEEKLY'))).toBe(true);
  });
});

it('an all-day invitation of several days names the first and the last', async () => {
  await openNew();
  await type(title(), 'Conference');
  await fireEvent.click(button(/^More details/));
  const people = document.getElementById('new-event-attendee-input') as HTMLInputElement;
  await type(people, 'sam@example.com');
  await fireEvent.click(document.querySelector('[role="dialog"] [role="checkbox"]')!);
  const dates = document.querySelectorAll<HTMLInputElement>('[role="dialog"] input[type="date"]');
  await type(dates[1], '2027-01-15');
  await fireEvent.change(dates[1]);
  await save();
  await waitFor(() => expect(h.queued).toHaveLength(1));
  expect(h.queued[0].text).toContain('Tue, Jan 12, 2027 - Fri, Jan 15, 2027');
});

it('the link of an event is written as it is', async () => {
  const url = 'https://maps.example.com/@52.5,13.4;z=3';
  stored(
    'map',
    'Map',
    '2027-01-15T15:00:00.000Z',
    '2027-01-15T16:00:00.000Z',
    calendar(
      ...vevent('map', ['DTSTART:20270115T150000Z', 'DTEND:20270115T160000Z', 'SUMMARY:Map']),
    ),
    { url },
  );
  await openItem('id-map');
  await fireEvent.click(button('Duplicate'));
  await save();
  await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
  expect(lines(lastIcal(h.create, 1))).toContain(`URL:${url}`);
});

describe('a repeating event past midnight', () => {
  const NIGHT = ['20270105T220000', '20270106T060000'];
  const night = ([from, to] = NIGHT, start = '2027-01-06T03:00:00.000Z', end?: string) =>
    stored(
      'night',
      'Night',
      start,
      end || '2027-01-06T11:00:00.000Z',
      calendar(
        ...vevent('night', [
          `DTSTART;TZID=America/New_York:${from}`,
          `DTEND;TZID=America/New_York:${to}`,
          'RRULE:FREQ=WEEKLY;BYDAY=TU',
          'SUMMARY:Night',
        ]),
      ),
    );
  const JAN19 = 'id-night::2027-01-20T03:00:00.000Z';
  const rename = async (choice: string) => {
    const dialog = await openItem(JAN19);
    await type(within(dialog).getAllByRole('textbox')[0], 'Renamed');
    await save('Update');
    await fireEvent.click(await screen.findByText(choice));
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    return lines(lastIcal(h.update, 2));
  };

  it('can be made, whether it is made to repeat before or after its times', async () => {
    for (const repeatFirst of [true, false]) {
      await openNew();
      if (repeatFirst) await fireEvent.click(await screen.findByText('Daily'));
      if (repeatFirst) await setTimes(screen.getByRole('dialog'), '22:00', '06:00');
      else {
        await type(title(), 'Night 10pm-6am');
        await fireEvent.blur(title());
        await fireEvent.click(await screen.findByText('Daily'));
      }
      if (repeatFirst) await type(title(), 'Night');
      await save();
      await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
      const ical = lines(lastIcal(h.create, 1));
      expect(ical).toContain('DTSTART;TZID=America/New_York:20270112T220000');
      expect(ical).toContain('DTEND;TZID=America/New_York:20270113T060000');
      // (without an end: the next day is not when the series stops)
      expect(ical).toContain('RRULE:FREQ=DAILY');
      cleanup();
      h.create.mockClear();
    }
  });

  it('keeps its times when all of it gets a new title', async () => {
    night();
    const ical = await rename('All events in the series');
    expect(ical).toContain('SUMMARY:Renamed');
    expect(ical).toContain('DTSTART;TZID=America/New_York:20270105T220000');
    expect(ical).toContain('DTEND;TZID=America/New_York:20270106T060000');
  });

  it('keeps its times when one date of it gets a new title', async () => {
    night();
    const ical = await rename('This event');
    expect(ical).toContain('DTSTART;TZID=America/New_York:20270119T220000');
    expect(ical).toContain('DTEND;TZID=America/New_York:20270120T060000');
  });

  it('keeps the second night of one date', async () => {
    night(['20270105T220000', '20270107T060000'], undefined, '2027-01-07T11:00:00.000Z');
    const ical = await rename('This event');
    expect(ical).toContain('DTEND;TZID=America/New_York:20270121T060000');
  });

  it('ends the next day once it no longer repeats', async () => {
    night();
    await openItem(JAN19);
    await fireEvent.click(button("Doesn't repeat"));
    await save('Update');
    await wholeSeries();
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    const ical = lines(lastIcal(h.update, 2));
    expect(ical.some((l) => l.startsWith('RRULE:FREQ=WEEKLY'))).toBe(false);
    expect(ical).toContain('DTEND;TZID=America/New_York:20270106T060000');
  });
});

describe('a series', () => {
  const weekly = (rule = 'RRULE:FREQ=WEEKLY;BYDAY=TU') =>
    stored(
      'weekly',
      'Weekly',
      '2027-01-05T15:00:00.000Z',
      '2027-01-05T16:00:00.000Z',
      calendar(
        ...vevent('weekly', [
          'DTSTART;TZID=America/New_York:20270105T100000',
          'DTEND;TZID=America/New_York:20270105T110000',
          rule,
          'SUMMARY:Weekly',
        ]),
      ),
    );
  const JAN19 = 'id-weekly::2027-01-19T15:00:00.000Z';

  it('keeps a new title when it is edited again', async () => {
    weekly();
    let dialog = await openItem(JAN19);
    await type(within(dialog).getAllByRole('textbox')[0], 'Renamed');
    await save('Update');
    await wholeSeries();
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    expect(h.update.mock.calls[0][0]).toBe('id-weekly');

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    history.replaceState(null, '', `/calendar#event=${encodeURIComponent(JAN19)}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    dialog = await screen.findByRole('dialog');
    expect((within(dialog).getAllByRole('textbox')[0] as HTMLInputElement).value).toBe('Renamed');
    await type(dialog.querySelector('textarea')!, 'Bring notes');
    await save('Update');
    await wholeSeries();
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(2));
    const ical = lines(lastIcal(h.update, 2));
    expect(ical).toContain('SUMMARY:Renamed');
    expect(ical).toContain('DESCRIPTION:Bring notes');
    expect(ical).toContain('DTSTART;TZID=America/New_York:20270105T100000');
  });

  it('saves one date of it in the zone that was picked', async () => {
    weekly();
    const dialog = await openItem(JAN19);
    await setTimes(dialog, '09:00', '10:00');
    await fireEvent.click(await screen.findByText('Asia/Tokyo'));
    await save('Update');
    await fireEvent.click(await screen.findByText('This event'));
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    const ical = lines(lastIcal(h.update, 2));
    // 9 AM in Tokyo, in the zone of the series
    expect(ical).toContain('DTSTART;TZID=America/New_York:20270118T190000');
    expect(ical).toContain('DTEND;TZID=America/New_York:20270118T200000');
  });

  it('shows and keeps its new time once it no longer repeats', async () => {
    weekly();
    let dialog = await openItem(JAN19);
    await setTimes(dialog, '11:00', '12:00');
    await fireEvent.click(button("Doesn't repeat"));
    await save('Update');
    await wholeSeries();
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    expect(lastIcal(h.update, 2)).not.toContain('RRULE:FREQ=WEEKLY');

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    history.replaceState(null, '', '/calendar#event=id-weekly');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    dialog = await screen.findByRole('dialog');
    expect((dialog.querySelector('input[type="time"]') as HTMLInputElement).value).toBe('11:00');
    await type(within(dialog).getAllByRole('textbox')[0], 'Once');
    await save('Update');
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(2));
    const ical = lines(lastIcal(h.update, 2));
    expect(ical).toContain('SUMMARY:Once');
    expect(ical).toContain('DTSTART;TZID=America/New_York:20270105T110000');
  });

  it('ends on its day once it no longer repeats until a date', async () => {
    weekly('RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20270330T140000Z');
    await openItem(JAN19);
    await fireEvent.click(button("Doesn't repeat"));
    await save('Update');
    await wholeSeries();
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    const ical = lines(lastIcal(h.update, 2));
    expect(ical).toContain('DTSTART;TZID=America/New_York:20270105T100000');
    expect(ical).toContain('DTEND;TZID=America/New_York:20270105T110000');
  });

  it('of whole days ends on its day once it no longer repeats until a date', async () => {
    stored(
      'days',
      'Days',
      '2027-01-05T00:00:00.000Z',
      '2027-01-06T00:00:00.000Z',
      calendar(
        ...vevent('days', [
          'DTSTART;VALUE=DATE:20270105',
          'DTEND;VALUE=DATE:20270106',
          'RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20270330',
          'SUMMARY:Days',
        ]),
      ),
    );
    await openItem('id-days');
    await fireEvent.click(button("Doesn't repeat"));
    await save('Update');
    if (!h.update.mock.calls.length) await wholeSeries();
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    expect(lines(lastIcal(h.update, 2))).toContain('DTEND;VALUE=DATE:20270106');
  });

  it.each([
    ['no end', []],
    ['an end at its start', ['DTEND;TZID=America/New_York:20270105T100000']],
  ])('with %s keeps no length when one date gets a new title', async (_name, end) => {
    stored(
      'pill',
      'Pill',
      '2027-01-05T15:00:00.000Z',
      '2027-01-05T15:00:00.000Z',
      calendar(
        ...vevent('pill', [
          'DTSTART;TZID=America/New_York:20270105T100000',
          ...end,
          'RRULE:FREQ=WEEKLY;BYDAY=TU',
          'SUMMARY:Pill',
        ]),
      ),
    );
    const dialog = await openItem('id-pill::2027-01-19T15:00:00.000Z');
    await type(within(dialog).getAllByRole('textbox')[0], 'Renamed');
    await save('Update');
    await fireEvent.click(await screen.findByText('This event'));
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    const ical = lines(lastIcal(h.update, 2));
    const override = ical.slice(ical.findIndex((l) => l.startsWith('RECURRENCE-ID')));
    expect(override).toContain('SUMMARY:Renamed');
    expect(override).toContain('DTSTART;TZID=America/New_York:20270119T100000');
    expect(override.some((l) => l.startsWith('DTEND'))).toBe(false);
  });

  it('is not made a day long by an end time that is its start time', async () => {
    await openNew();
    await fireEvent.click(await screen.findByText('Daily'));
    await setTimes(screen.getByRole('dialog'), '09:00', '09:00');
    await type(title(), 'Standup');
    await save();
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
    const ical = lines(lastIcal(h.create, 1));
    expect(ical).toContain('DTSTART;TZID=America/New_York:20270112T090000');
    expect(ical).toContain('DTEND;TZID=America/New_York:20270112T100000');
  });

  it('is copied as one event on one day', async () => {
    weekly('RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20270330T140000Z');
    await openItem(JAN19);
    await fireEvent.click(button('Duplicate'));
    await save();
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
    const ical = lines(lastIcal(h.create, 1));
    expect(ical).toContain('DTSTART;TZID=America/New_York:20270119T100000');
    expect(ical).toContain('DTEND;TZID=America/New_York:20270119T110000');
  });

  it('of tasks is completed under its own id', async () => {
    stored(
      'bins',
      'Bins out',
      '2027-01-05T15:00:00.000Z',
      '2027-01-05T15:00:00.000Z',
      calendar(
        ...vevent(
          'bins',
          [
            'DTSTART;TZID=America/New_York:20270105T100000',
            'DUE;TZID=America/New_York:20270105T100000',
            'RRULE:FREQ=WEEKLY;BYDAY=TU',
            'STATUS:NEEDS-ACTION',
            'SUMMARY:Bins out',
          ],
          'VTODO',
        ),
      ),
      { component_type: 'VTODO' },
    );
    await openItem('id-bins::2027-01-19T15:00:00.000Z');
    await save('Complete');
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    expect(h.update.mock.calls[0][0]).toBe('id-bins');
    expect(lines(lastIcal(h.update, 2))).toContain('STATUS:COMPLETED');
  });

  it('a task is copied as a task', async () => {
    stored(
      'milk',
      'Buy milk',
      '2027-01-15T15:00:00.000Z',
      '2027-01-15T15:00:00.000Z',
      calendar(...vevent('milk', ['DUE:20270115T150000Z', 'SUMMARY:Buy milk'], 'VTODO')),
      { component_type: 'VTODO' },
    );
    await openItem('id-milk');
    await fireEvent.click(button('Duplicate'));
    await save();
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
    const ical = lines(lastIcal(h.create, 1));
    expect(ical).toContain('BEGIN:VTODO');
    expect(ical).toContain('DUE;TZID=America/New_York:20270115T100000');
  });
});

describe('importing a file', () => {
  const series = calendar(
    ...vevent('series@example.com', [
      'DTSTART:20270105T150000Z',
      'DTEND:20270105T160000Z',
      'RRULE:FREQ=WEEKLY',
      'SUMMARY:Series',
    ]),
    ...vevent('other@example.com', [
      'DTSTART:20270107T150000Z',
      'DTEND:20270107T160000Z',
      'SUMMARY:Other',
    ]),
    ...vevent('series@example.com', [
      'RECURRENCE-ID:20270112T150000Z',
      'DTSTART:20270113T150000Z',
      'DTEND:20270113T160000Z',
      'SUMMARY:Series, moved',
    ]),
  );
  const importFile = async (text: string) => {
    render(Calendar, { active: true, toasts });
    const input = await waitFor(() => {
      const el = document.getElementById('import-ics-input') as HTMLInputElement;
      expect(el).toBeTruthy();
      return el;
    });
    // (its calendar is loaded once the menu can make an event in it)
    await screen.findAllByText('Calendar');
    await new Promise((r) => setTimeout(r, 300));
    const file = new File([text], 'a.ics', { type: 'text/calendar' });
    file.text = async () => text;
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await fireEvent.change(input);
    await waitFor(() => expect(toasts.show).toHaveBeenCalled());
    return toasts.show.mock.calls.at(-1)!;
  };

  it('sends a series and its moved date as one event', async () => {
    expect(await importFile(series)).toEqual(['Imported 2 events', 'success']);
    const sent = h.create.mock.calls.map((c) => String(c[1]));
    expect(sent.map((ical) => ical.match(/BEGIN:VEVENT/g)!.length)).toEqual([2, 1]);
    expect(sent[0]).toContain('SUMMARY:Series, moved');
  });

  it('updates what the calendar already has', async () => {
    for (const uid of ['series@example.com', 'other@example.com']) {
      stored(uid, 'Old', '2027-01-05T15:00:00.000Z', '2027-01-05T16:00:00.000Z', '');
    }
    expect(await importFile(series)).toEqual(['Updated 2 events', 'success']);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update.mock.calls.map((c) => c[0])).toEqual([
      'id-series@example.com',
      'id-other@example.com',
    ]);
  });

  it('knows an event by the whole of a UID folded over two lines', async () => {
    const start = '0'.repeat(100);
    const event = (end: string) =>
      vevent(`${start.slice(0, 71)}\r\n ${start.slice(71)}${end}`, [
        'DTSTART:20270105T150000Z',
        'SUMMARY:Outlook',
      ]);
    stored(`${start}held`, 'Old', '2027-01-05T15:00:00.000Z', '2027-01-05T16:00:00.000Z', '');
    await importFile(calendar(...event('held'), ...event('new1'), ...event('new2')));
    expect(h.update.mock.calls.map((call) => call[0])).toEqual([`id-${start}held`]);
    expect(h.create).toHaveBeenCalledTimes(2);
  });

  it('does not write changed dates over the series they belong to', async () => {
    stored('series@example.com', 'Old', '2027-01-05T15:00:00Z', '2027-01-05T16:00:00Z', '');
    const only = calendar(
      ...vevent('series@example.com', [
        'RECURRENCE-ID:20270112T150000Z',
        'DTSTART:20270113T150000Z',
      ]),
    );
    expect((await importFile(only))[1]).toBe('error');
    expect(h.update).not.toHaveBeenCalled();
  });

  it('says so when some or all of it failed', async () => {
    h.create.mockRejectedValueOnce(new Error('no'));
    expect(await importFile(series)).toEqual(['Events imported: 1. Not imported: 1.', 'warning']);
    cleanup();
    toasts.show.mockClear();
    h.create.mockRejectedValue(new Error('no'));
    expect(await importFile(series)).toEqual(['No events imported', 'error']);
  });
});

it('an exported event reads back the same', async () => {
  const text = calendar(
    ...vevent('export', [
      'DTSTART:20270115T150000Z',
      'DTEND:20270115T160000Z',
      'SUMMARY:Lunch\\, with Sam\\; bring cake',
      'DESCRIPTION:First line\\nsecond line',
    ]),
  );
  stored(
    'export',
    'Lunch, with Sam; bring cake',
    '2027-01-15T15:00:00.000Z',
    '2027-01-15T16:00:00.000Z',
    text,
  );
  await openItem('id-export');
  await fireEvent.click(button('Export as .ics'));
  const [ical, name] = h.download.mock.calls[0];
  const event = new ICAL.Event(
    new ICAL.Component(ICAL.parse(ical)).getFirstSubcomponent('vevent')!,
  );
  expect(name).toMatch(/\.ics$/);
  expect(event.summary).toBe('Lunch, with Sam; bring cake');
  expect(event.description).toBe('First line\nsecond line');
  expect(event.startDate.toJSDate().toISOString()).toBe('2027-01-15T15:00:00.000Z');
});

it('a description of nothing but openings does not hold up the dialog', async () => {
  stored('slow', 'Slow', '2027-01-15T15:00:00.000Z', '2027-01-15T16:00:00.000Z', '', {
    description: '<a'.repeat(100_000),
  });
  const started = performance.now();
  const dialog = await openItem('id-slow');
  expect(dialog.querySelector('textarea')).toBeTruthy();
  expect(performance.now() - started).toBeLessThan(5000);
});

describe('with two calendars', () => {
  const START = '2027-01-15T15:00:00.000Z';
  const END = '2027-01-15T16:00:00.000Z';
  const ical = (uid: string, summary: string, kind = 'VEVENT') =>
    calendar(
      ...vevent(
        uid,
        [
          kind === 'VTODO' ? 'DUE:20270115T160000Z' : 'DTSTART:20270115T150000Z',
          ...(kind === 'VTODO' ? [] : ['DTEND:20270115T160000Z']),
          `SUMMARY:${summary}`,
        ],
        kind,
      ),
    );
  beforeEach(() => {
    h.calendars = [
      { id: 'cal', name: 'Calendar' },
      { id: 'team', name: 'Team' },
    ];
  });
  const pickTeam = async (dialog: HTMLElement) => {
    const trigger = [...dialog.querySelectorAll<HTMLElement>('[data-slot="select-trigger"]')].find(
      (el) => el.textContent?.includes('Calendar'),
    )!;
    trigger.focus();
    await fireEvent.keyDown(trigger, { key: 'Enter' });
    const option = await waitFor(() =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
        el.textContent?.includes('Team'),
      )!,
    );
    await fireEvent.pointerUp(option);
    await waitFor(() => expect(trigger.textContent).toContain('Team'));
  };
  const remove = async () => {
    await fireEvent.click(button('Delete'));
    await waitFor(() => expect(screen.getAllByRole('dialog').length).toBeGreaterThan(1));
    await fireEvent.click(button('Delete'));
    await waitFor(() => expect(h.remove).toHaveBeenCalledTimes(1));
  };

  it('deletes an event from the one it is in, not the one picked in its form', async () => {
    stored('lunch', 'Lunch', START, END, ical('lunch', 'Lunch'));
    const dialog = await openItem('id-lunch');
    await pickTeam(dialog);
    await remove();
    expect(h.remove).toHaveBeenCalledWith('id-lunch', 'cal');
  });

  it('opens and deletes the one of two tasks with one id that was picked', async () => {
    const todo = { component_type: 'VTODO' };
    stored('bill', 'Bill', START, END, ical('bill', 'Bill', 'VTODO'), todo);
    stored('bill', 'Team bill', START, END, ical('bill', 'Team bill', 'VTODO'), {
      ...todo,
      calendar_id: 'team',
    });
    h.grid = null;
    render(Calendar, { active: true, toasts });
    const shown = () => h.grid?.events.getAll().map((item) => item.title) ?? [];
    await waitFor(() => expect(shown().sort()).toEqual(['Bill', 'Team bill']), { timeout: 10_000 });
    const picked = h.grid!.events.getAll().find((item) => item.title === 'Team bill');
    h.grid!.$app.config.callbacks.onEventClick(picked, new MouseEvent('click'));
    await screen.findByRole('dialog');
    await remove();
    expect(h.remove).toHaveBeenCalledWith('id-bill', 'team');
    await waitFor(() => expect(shown()).toEqual(['Bill']));
  });
});
