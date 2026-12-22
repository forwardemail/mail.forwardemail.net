/**
 * The invitation card on a message, for an account on a custom mail server.
 *
 * That account has no calendar in this app: the calendar is Forward Email's
 * API. The card must still show the event and answer the organizer, and it
 * must not ask the Forward Email API for anything.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';

const h = vi.hoisted(() => ({
  remoteRequest: vi.fn(),
  queueEmail: vi.fn(),
  downloadFile: vi.fn(),
  metaGet: vi.fn(),
  localSet: vi.fn(),
}));

vi.mock('../../src/utils/storage', () => ({
  Local: {
    get: (key: string) => (key === 'email' ? 'me@example.org' : null),
    set: (...a: unknown[]) => h.localSet(...a),
  },
}));
vi.mock('../../src/utils/remote', () => ({
  Remote: { request: (...a: unknown[]) => h.remoteRequest(...a) },
}));
vi.mock('../../src/utils/db', () => ({
  db: { meta: { get: (...a: unknown[]) => h.metaGet(...a), put: vi.fn() } },
}));
vi.mock('../../src/utils/outbox-service', () => ({
  queueEmail: (...a: unknown[]) => h.queueEmail(...a),
}));
vi.mock('../../src/utils/download', () => ({
  downloadFile: (...a: unknown[]) => h.downloadFile(...a),
}));
vi.mock('../../src/utils/demo-mode', () => ({ isDemoBlockedError: () => false }));

import CalendarInviteCard from '../../src/svelte/components/CalendarInviteCard.svelte';
import { parseIcs } from '../../src/utils/ics-parser';
import en from '../../src/locales/en.json';

const ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Example Corp//Calendar//EN',
  'METHOD:REQUEST',
  'BEGIN:VEVENT',
  'UID:quarterly-review-2026@example.com',
  'DTSTAMP:20261110T090000Z',
  'DTSTART:20261203T150000Z',
  'DTEND:20261203T160000Z',
  'SUMMARY:Quarterly review',
  'LOCATION:Room 4',
  'ORGANIZER;CN=Dana Whitfield:mailto:dana@example.com',
  'ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.org',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

let card: ReturnType<typeof mount> | null = null;
const show = async (calendar: boolean, ics = ICS, props = {}) => {
  const invite = parseIcs(ics);
  if (!invite) throw new Error('the fixture did not parse');
  card = mount(CalendarInviteCard, {
    target: document.body,
    props: { invite, calendar, ...props },
  });
  for (let i = 0; i < 5; i += 1) await tick();
  flushSync();
  return invite;
};
const button = (label: string) =>
  Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);
const settle = async () => {
  for (let i = 0; i < 10; i += 1) await tick();
  flushSync();
};

beforeEach(() => {
  h.remoteRequest.mockReset().mockResolvedValue([]);
  h.queueEmail.mockReset().mockResolvedValue({ id: 'outbox_1' });
  h.downloadFile.mockReset().mockReturnValue(true);
  h.localSet.mockReset();
  h.metaGet.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  if (card) unmount(card);
  card = null;
  document.body.innerHTML = '';
});

describe('with no calendar for the account', () => {
  it('shows the event without asking the Forward Email API', async () => {
    await show(false);

    expect(document.body.textContent).toContain('Quarterly review');
    expect(document.body.textContent).toContain('Room 4');
    expect(button('Add to calendar')).toBeUndefined();
    expect(h.remoteRequest).not.toHaveBeenCalled();
    expect(h.metaGet).not.toHaveBeenCalled();
  });

  it('offers the event as a file for the user’s own calendar app', async () => {
    const invite = await show(false);
    button('Save event file (.ics)')?.click();
    await settle();

    expect(h.downloadFile).toHaveBeenCalledWith(
      invite.raw,
      'Quarterly_review.ics',
      'text/calendar',
    );
    expect(h.remoteRequest).not.toHaveBeenCalled();
  });

  it('says so when the file could not be saved, and nothing when the user cancelled', async () => {
    await show(false);
    h.downloadFile.mockResolvedValue(null);
    button('Save event file (.ics)')?.click();
    await settle();
    const failed = en.ui.calendar.invite.saveFileFailed;
    expect(document.body.textContent).not.toContain(failed);

    h.downloadFile.mockResolvedValue(false);
    button('Save event file (.ics)')?.click();
    await settle();
    expect(document.body.textContent).toContain(failed);
  });

  it('answers the organizer by email, from the account’s own address', async () => {
    await show(false);
    button('Yes')?.click();
    await settle();

    expect(h.queueEmail).toHaveBeenCalledTimes(1);
    const [email] = h.queueEmail.mock.calls[0] as [Record<string, unknown>];
    expect(email).toMatchObject({
      from: 'me@example.org',
      to: ['dana@example.com'],
      subject: 'Accepted: Quarterly review',
    });
    const [reply] = email.attachments as Array<{ content: string; contentType: string }>;
    expect(reply.contentType).toContain('method=REPLY');
    const ics = atob(reply.content);
    expect(ics).toContain('METHOD:REPLY');
    expect(ics).toMatch(/ATTENDEE[^\r\n]*PARTSTAT=ACCEPTED[^\r\n]*me@example\.org/i);
    expect(h.remoteRequest).not.toHaveBeenCalled();
  });
});

describe('with a calendar (a Forward Email account)', () => {
  it('still offers to add the event, and loads the calendar list for it', async () => {
    await show(true);
    expect(button('Add to calendar')).toBeDefined();
    expect(button('Save event file (.ics)')).toBeUndefined();
    // Paged like the Calendar screen, so an account with many calendars
    // sees all of them in the picker.
    expect(h.remoteRequest).toHaveBeenCalledWith('Calendars', expect.objectContaining({ page: 1 }));
  });
});

describe('adding an event', () => {
  const calendars = (...list: Array<Record<string, unknown>>) =>
    h.remoteRequest.mockImplementation(async (action: string) =>
      action === 'Calendars' ? list : action === 'CalendarEvents' ? [] : { id: 'ev1' },
    );
  const lookOnly = { id: 'shared', name: 'Shared', read_only: true };
  const tasks = { id: 'reminders', name: 'Reminders', components: ['VTODO'] };

  it('goes to a calendar that takes events, and says it was added', async () => {
    calendars(lookOnly, tasks, { id: 'home', name: 'Home', components: ['VEVENT'] });
    await show(true);
    button('Add to calendar')?.click();
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(en.ui.calendar.invite.addedToCalendar),
    );
    expect(sent('CalendarEventCreate').map((params) => params.calendar_id)).toEqual(['home']);
    expect(h.localSet).toHaveBeenCalledWith(expect.stringContaining('default_calendar'), 'home');
  });

  it('says so when no calendar takes events', async () => {
    calendars(lookOnly, tasks);
    await show(true);
    button('Add to calendar')?.click();
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(en.ui.calendar.invite.noCalendarFound),
    );
    expect(sent('CalendarEventCreate')).toEqual([]);
  });

  it('keeps the default calendar when the event could not be added', async () => {
    calendars({ id: 'home', name: 'Home' });
    const answer = h.remoteRequest.getMockImplementation()!;
    h.remoteRequest.mockImplementation(async (action: string) => {
      if (action === 'CalendarEventCreate') throw new Error('Refused');
      return answer(action);
    });
    await show(true);
    button('Add to calendar')?.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Refused'));
    expect(h.localSet).not.toHaveBeenCalled();
  });
});

const STANDUP = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:standup@example.com',
  'DTSTAMP:20261101T090000Z',
  'DTSTART;TZID=America/New_York:20261102T090000',
  'DTEND;TZID=America/New_York:20261102T093000',
  'RRULE:FREQ=WEEKLY',
  'SUMMARY:Standup',
  'END:VEVENT',
  'END:VCALENDAR',
  '',
].join('\r\n');

const occurrence = (method: string, lines: string[] = []) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `METHOD:${method}`,
    'BEGIN:VEVENT',
    'UID:standup@example.com',
    'DTSTAMP:20261110T090000Z',
    'RECURRENCE-ID:20261116T140000Z',
    'DTSTART:20261116T160000Z',
    'DTEND:20261116T163000Z',
    'SUMMARY:Standup (moved)',
    'ORGANIZER:mailto:dana@example.com',
    ...lines,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

/** An account whose calendar "work" holds the event, and whose default is "home". */
const onCalendar = (uid: string, ical: string) => {
  const stored = { id: 'ev1', uid, calendar_id: 'work', ical };
  h.metaGet.mockResolvedValue({ value: [{ id: 'ev1', uid, calendarId: 'work', raw: stored }] });
  h.remoteRequest.mockImplementation(async (action: string) => {
    if (action === 'Calendars') {
      return [
        { id: 'home', name: 'Calendar' },
        { id: 'work', name: 'Work' },
      ];
    }
    return action === 'CalendarEvents' ? [stored] : {};
  });
};
const sent = (action: string) =>
  h.remoteRequest.mock.calls.filter(([name]) => name === action).map(([, params]) => params);
const press = async (label: string) => {
  button(label)?.click();
  await vi.waitFor(() =>
    expect(document.body.textContent).toMatch(/(Updated on|Removed from) your/),
  );
};

describe('an invite for one occurrence of a series', () => {
  it('cancelled, leaves that day out and keeps the series', async () => {
    onCalendar('standup@example.com', STANDUP);
    await show(true, occurrence('CANCEL'));
    await press('Remove from calendar');

    expect(sent('CalendarEventDelete')).toEqual([]);
    const [update] = sent('CalendarEventUpdate');
    expect(update.calendar_id).toBe('work');
    expect(update.ical).toContain('RRULE:FREQ=WEEKLY');
    expect(update.ical).toContain('EXDATE;TZID=America/New_York:20261116T090000');
  });

  it('moved, changes that day and keeps the series', async () => {
    onCalendar('standup@example.com', STANDUP);
    await show(true, occurrence('REQUEST'));
    await press('Update event');

    const [update] = sent('CalendarEventUpdate');
    expect(update.ical).toContain('RRULE:FREQ=WEEKLY');
    expect(update.ical).toContain('DTSTART;TZID=America/New_York:20261102T090000');
    expect(update.ical).toContain('RECURRENCE-ID:20261116T140000Z');
    expect(update.ical).toContain('DTSTART:20261116T160000Z');
  });

  it('is deleted when the calendar held only that occurrence', async () => {
    onCalendar('standup@example.com', occurrence('PUBLISH'));
    await show(true, occurrence('CANCEL'));
    await press('Remove from calendar');

    expect(sent('CalendarEventUpdate')).toEqual([]);
    expect(sent('CalendarEventDelete')).toHaveLength(1);
  });
});

describe('an event already on a calendar', () => {
  it('stays on it when it is updated', async () => {
    onCalendar('quarterly-review-2026@example.com', ICS);
    await show(true);
    await press('Update event');
    expect(sent('CalendarEventUpdate')[0].calendar_id).toBe('work');
  });

  it('moves when the user picks another calendar', async () => {
    onCalendar('quarterly-review-2026@example.com', ICS);
    await show(true);
    await vi.waitFor(() => expect(document.querySelector('select')).not.toBeNull());
    const picker = document.querySelector('select') as HTMLSelectElement;
    expect(picker.value).toBe('work');
    picker.value = 'home';
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    await press('Update event');
    expect(sent('CalendarEventUpdate')[0].calendar_id).toBe('home');
  });
});

describe('an invite sent to another account than the one on screen', () => {
  it('is answered from that account, and never goes on the calendar on screen', async () => {
    await show(true, ICS.replace('me@example.org', 'other@example.net'), {
      account: 'other@example.net',
    });
    expect(button('Add to calendar')).toBeUndefined();
    expect(button('Save event file (.ics)')).toBeDefined();
    expect(h.remoteRequest).not.toHaveBeenCalled();

    button('Yes')?.click();
    await settle();
    expect(h.queueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ from: 'other@example.net' }),
      { sendAs: 'other@example.net' },
    );
  });
});

describe('what the card shows and sends', () => {
  it('sends the title as text, never as markup', async () => {
    await show(
      false,
      ICS.replace(
        'SUMMARY:Quarterly review',
        'SUMMARY:</strong><a href="https://evil.example">Q&A</a>',
      ),
    );
    button('Yes')?.click();
    await settle();
    const [email] = h.queueEmail.mock.calls[0] as [Record<string, string>];
    expect(email.html).not.toContain('<a ');
    expect(email.html).toContain('Q&amp;A');
  });

  it('says in words how a meeting repeats', async () => {
    await show(false, ICS.replace('SUMMARY:', 'RRULE:FREQ=WEEKLY;BYDAY=MO\r\nSUMMARY:'));
    expect(document.body.textContent).toMatch(/Recurring: Every week on Mon/);
    expect(document.body.textContent).not.toContain('FREQ=');
  });

  it('shows the last day of an event of whole days', async () => {
    const days = (start: string, end: string) =>
      ICS.replace(/DTSTART.*/, `DTSTART;VALUE=DATE:${start}`).replace(
        /DTEND.*/,
        `DTEND;VALUE=DATE:${end}`,
      );
    await show(false, days('20261201', '20261204'));
    expect(document.body.textContent).toMatch(/Dec 1, 2026 – \S+ Dec 3, 2026/);
    if (card) unmount(card);
    await show(false, days('20261201', '20261202'));
    expect(document.body.textContent).toContain('Dec 1, 2026');
    expect(document.body.textContent).not.toContain('–');
  });
});
