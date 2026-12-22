/**
 * The lifetime of a series after it is created: edit one occurrence, delete
 * one, delete one and everything after it. Each edit rewrites the stored ICS,
 * and the calendar shows whatever expanding that ICS gives, so these tests
 * check both the ICS and what it expands to.
 */
import { describe, expect, it } from 'vitest';
import {
  addExdateToMaster,
  addOverrideToMaster,
  applyOccurrenceInvite,
  endMasterBefore,
  expandRecurringEvents,
} from '../../src/utils/recurrence';

// A rule the repeat chips cannot build, as another app would write it:
// January, April, July and October, on the first Saturday.
const QUARTERLY_RULE = 'RRULE:FREQ=MONTHLY;BYMONTH=1,4,7,10;BYDAY=1SA';
const quarterly = (rule = QUARTERLY_RULE) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Other App//EN',
    'BEGIN:VEVENT',
    'UID:quarterly@example.com',
    'DTSTART:20260103T150000Z',
    'DTEND:20260103T160000Z',
    rule,
    'SUMMARY:Quarterly review',
    'LOCATION:Room 4',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'DESCRIPTION:Reminder',
    'TRIGGER:-PT15M',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n') + '\r\n';

const win = [new Date('2026-01-01T00:00:00Z'), new Date('2028-01-01T00:00:00Z')] as const;

const show = (ical: string) =>
  expandRecurringEvents(
    [{ id: 'api-1', title: 'Quarterly review', location: 'Room 4', is_recurring: true, ical }],
    win[0],
    win[1],
  ) as Array<Record<string, string>>;

const dates = (ical: string) => show(ical).map((e) => e.start.slice(0, 10));

describe('a custom series over its lifetime', () => {
  it('starts with every first Saturday of the quarter', () => {
    expect(dates(quarterly())).toEqual([
      '2026-01-03',
      '2026-04-04',
      '2026-07-04',
      '2026-10-03',
      '2027-01-02',
      '2027-04-03',
      '2027-07-03',
      '2027-10-02',
    ]);
  });

  it('shows an edited occurrence with its own title and place, and leaves the rest alone', () => {
    const ical = addOverrideToMaster(quarterly(), new Date('2026-07-04T15:00:00Z'), {
      summary: 'Quarterly review, offsite; bring laptops',
      location: 'Lake house',
      start: new Date('2026-07-04T17:00:00Z'),
      end: new Date('2026-07-04T19:00:00Z'),
    });
    const events = show(ical);
    const july = events.find((e) => e.start.startsWith('2026-07-04'))!;
    expect(july.title).toBe('Quarterly review, offsite; bring laptops');
    expect(july.location).toBe('Lake house');
    expect(july.start).toBe('2026-07-04T17:00:00.000Z');
    // The edit stays tied to its original date so it can be edited again
    expect(july.id).toBe('api-1::2026-07-04T15:00:00.000Z');
    const april = events.find((e) => e.start.startsWith('2026-04-04'))!;
    expect(april.title).toBe('Quarterly review');
    expect(april.location).toBe('Room 4');
    expect(ical).toContain(QUARTERLY_RULE);
  });

  it('does not take the title of a reminder inside an edited occurrence', () => {
    const ical = addOverrideToMaster(quarterly(), new Date('2026-04-04T15:00:00Z'), {
      start: new Date('2026-04-04T15:00:00Z'),
      end: new Date('2026-04-04T16:00:00Z'),
      description: 'Agenda to follow',
      reminderMinutes: 30,
    });
    const april = show(ical).find((e) => e.start.startsWith('2026-04-04'))!;
    expect(april.description).toBe('Agenda to follow');
    // No SUMMARY of its own, so it keeps the series title
    expect(april.title).toBe('Quarterly review');
    // An edited occurrence is a whole event: no LOCATION means none
    expect(april.location).toBe('');
  });

  it('deletes one occurrence, edited or not', () => {
    let ical = addOverrideToMaster(quarterly(), new Date('2026-07-04T15:00:00Z'), {
      summary: 'Moved',
      start: new Date('2026-07-04T17:00:00Z'),
      end: new Date('2026-07-04T18:00:00Z'),
    });
    ical = addExdateToMaster(ical, new Date('2026-04-04T15:00:00Z'));
    ical = addExdateToMaster(ical, new Date('2026-07-04T15:00:00Z'));
    expect(dates(ical)).toEqual([
      '2026-01-03',
      '2026-10-03',
      '2027-01-02',
      '2027-04-03',
      '2027-07-03',
      '2027-10-02',
    ]);
    expect(ical).toContain(QUARTERLY_RULE);
  });

  // Forward Email's server adds an EXDATE for each edited occurrence
  it.each([
    ['in UTC', 'DTSTART:20261102T140000Z', ':20261116T140000Z', ':20261117T140000Z'],
    [
      'in a zone',
      'DTSTART;TZID=America/New_York:20261102T090000',
      ';TZID=America/New_York:20261116T090000',
      ';TZID=America/New_York:20261117T090000',
    ],
    ['all day', 'DTSTART;VALUE=DATE:20261102', ';VALUE=DATE:20261116', ';VALUE=DATE:20261117'],
  ])('shows a moved occurrence stored with an EXDATE of its own, %s', (_, start, date, moved) => {
    const event = (...lines: string[]) => [
      'BEGIN:VEVENT',
      'UID:weekly@example.com',
      ...lines,
      'SUMMARY:Weekly',
      'END:VEVENT',
    ];
    const calendar = (...lines: string[]) =>
      ['BEGIN:VCALENDAR', ...lines, 'END:VCALENDAR'].join('\r\n') + '\r\n';
    const other = date.replace('20261116', '20261109');
    const series = event(start, 'RRULE:FREQ=WEEKLY;COUNT=4', `EXDATE${other}`, `EXDATE${date}`);
    const override = (...more: string[]) =>
      event(`RECURRENCE-ID${date}`, `DTSTART${moved}`, ...more);
    const stored = calendar(...series, ...override());
    const occurrence = new Date(start.includes('DATE:') ? '2026-11-16' : '2026-11-16T14:00:00Z');

    expect(dates(calendar(...series))).toEqual(['2026-11-02', '2026-11-23']);
    expect(dates(stored)).toEqual(['2026-11-02', '2026-11-17', '2026-11-23']);
    expect(dates(calendar(...series, ...override('STATUS:CANCELLED')))).toEqual([
      '2026-11-02',
      '2026-11-23',
    ]);

    // Deleting it takes the edit along, or it would still show
    const deleted = addExdateToMaster(stored, occurrence);
    expect(deleted).toBe(calendar(...series));
    expect(addExdateToMaster(deleted, occurrence)).toBe(deleted);

    // An invitation for a date that was deleted puts it back
    expect(
      dates(applyOccurrenceInvite(calendar(...series), calendar(...override()), false)),
    ).toEqual(['2026-11-02', '2026-11-17', '2026-11-23']);
  });

  it('deletes an occurrence and everything after it, keeping the rule', () => {
    let ical = addOverrideToMaster(quarterly(), new Date('2026-04-04T15:00:00Z'), {
      summary: 'Kept edit',
      start: new Date('2026-04-04T15:00:00Z'),
      end: new Date('2026-04-04T16:00:00Z'),
    });
    ical = addOverrideToMaster(ical, new Date('2027-01-02T15:00:00Z'), {
      summary: 'Edit after the cut',
      start: new Date('2027-01-02T15:00:00Z'),
      end: new Date('2027-01-02T16:00:00Z'),
    });
    const ended = endMasterBefore(ical, new Date('2026-10-03T15:00:00Z'))!;
    expect(dates(ended)).toEqual(['2026-01-03', '2026-04-04', '2026-07-04']);
    expect(ended).toContain('RRULE:FREQ=MONTHLY;BYMONTH=1,4,7,10;BYDAY=1SA;UNTIL=20261003T145959Z');
    expect(ended).toContain('SUMMARY:Kept edit');
    expect(ended).not.toContain('Edit after the cut');
    // The series' own reminder and the calendar wrapper are untouched
    expect(ended).toContain('TRIGGER:-PT15M');
    expect(ended).toContain('PRODID:-//Other App//EN');
    expect(ended.trimEnd().endsWith('END:VCALENDAR')).toBe(true);
  });

  it('replaces a COUNT or an earlier UNTIL rather than adding a second end', () => {
    const counted = endMasterBefore(
      quarterly('RRULE:FREQ=MONTHLY;COUNT=6;BYMONTH=1,4,7,10;BYDAY=1SA'),
      new Date('2026-07-04T15:00:00Z'),
    )!;
    expect(counted).toContain(
      'RRULE:FREQ=MONTHLY;BYMONTH=1,4,7,10;BYDAY=1SA;UNTIL=20260704T145959Z',
    );
    expect(dates(counted)).toEqual(['2026-01-03', '2026-04-04']);
  });

  it('leaves nothing to keep when cut at the first occurrence', () => {
    expect(endMasterBefore(quarterly(), new Date('2026-01-03T15:00:00Z'))).toBeNull();
  });

  it('ends an all-day series on the day before', () => {
    const allDay = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:bins',
      'DTSTART;VALUE=DATE:20260105',
      'DTEND;VALUE=DATE:20260106',
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      'SUMMARY:Bins out',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const ended = endMasterBefore(allDay, new Date('2026-01-19T00:00:00Z'))!;
    expect(ended).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20260118');
  });
});

describe('series written by other apps', () => {
  const series = (extra: string[], more: string[] = []) =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:daily@example.com',
      'DTSTART:20260105T100000Z',
      'RRULE:FREQ=DAILY;COUNT=2',
      'SUMMARY:Daily',
      ...extra,
      'END:VEVENT',
      ...more,
      'END:VCALENDAR',
    ].join('\r\n');
  const shown = (ical: string, from = '2026-01-01', to = '2026-02-01') =>
    expandRecurringEvents(
      [{ id: 'e', title: 'Daily', start: '2026-01-05T10:00:00.000Z', ical }],
      new Date(from),
      new Date(to),
    ) as Array<{ id: string; start: string; end: string }>;

  it('shows nothing once every date was deleted', () => {
    expect(shown(series(['EXDATE:20260105T100000Z', 'EXDATE:20260106T100000Z']))).toEqual([]);
  });

  it('still hands over a series with no date in the window', () => {
    expect(shown(series([]), '2026-06-01', '2026-07-01').map((e) => e.id)).toEqual(['e']);
  });

  it('takes the length from DURATION, not from a reminder', () => {
    const alarm = ['BEGIN:VALARM', 'TRIGGER:-PT5M', 'REPEAT:1', 'DURATION:PT5M', 'END:VALARM'];
    const first = shown(series([...alarm, 'DURATION:PT1H']))[0];
    expect(first.end).toBe('2026-01-05T11:00:00.000Z');
  });

  it('takes the length of an edited date from its own DURATION', () => {
    const second = shown(
      series(
        ['DURATION:PT1H'],
        [
          'BEGIN:VEVENT',
          'UID:daily@example.com',
          'RECURRENCE-ID:20260106T100000Z',
          'DTSTART:20260106T120000Z',
          'DURATION:P1DT30M',
          'END:VEVENT',
        ],
      ),
    )[1];
    expect(second.end).toBe('2026-01-07T12:30:00.000Z');
  });

  it('leaves out a date the organizer cancelled', () => {
    const cancelled = [
      'BEGIN:VEVENT',
      'UID:daily@example.com',
      'RECURRENCE-ID:20260106T100000Z',
      'DTSTART:20260106T100000Z',
      'STATUS:CANCELLED',
      'END:VEVENT',
    ];
    expect(shown(series([], cancelled)).map((e) => e.start)).toEqual(['2026-01-05T10:00:00.000Z']);
  });
});

describe('editing one date of a meeting', () => {
  const meeting = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:meeting@example.com',
    'DTSTART;TZID=Europe/Berlin:20260901T100000',
    'DTEND;TZID=Europe/Berlin:20260901T110000',
    'RRULE:FREQ=WEEKLY;BYDAY=TU',
    'EXDATE;TZID=Europe/Berlin:20260915T100000',
    'SUMMARY:Meeting',
    'SEQUENCE:4',
    'ORGANIZER:mailto:alice@example.com',
    'ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@example.com',
    'ATTENDEE;PARTSTAT=DECLINED:mailto:carol@example.com',
    'CATEGORIES:Work',
    'BEGIN:VALARM',
    'TRIGGER:-PT15M',
    'END:VALARM',
    'BEGIN:VALARM',
    'TRIGGER:-PT5M',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const at = new Date('2026-09-08T08:00:00Z');
  const payload = {
    summary: 'Meeting in room 4',
    start: at,
    end: new Date('2026-09-08T09:00:00Z'),
    reminderMinutes: 15,
  };
  const overridesOf = (ical: string) =>
    ical
      .split('BEGIN:VEVENT')
      .slice(1)
      .filter((v) => v.includes('RECURRENCE-ID'));

  it('keeps the organizer, the answers, the categories and the reminders', () => {
    const [override, ...rest] = overridesOf(addOverrideToMaster(meeting, at, payload));
    expect(rest).toEqual([]);
    expect(override).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20260908T100000');
    expect(override).toContain('DTSTART;TZID=Europe/Berlin:20260908T100000');
    expect(override).toContain('SUMMARY:Meeting in room 4');
    expect(override).toContain('UID:meeting@example.com');
    expect(override).toContain('ORGANIZER:mailto:alice@example.com');
    expect(override).toContain('ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@example.com');
    expect(override).toContain('ATTENDEE;PARTSTAT=DECLINED:mailto:carol@example.com');
    expect(override).toContain('CATEGORIES:Work');
    expect(override).toContain('TRIGGER:-PT5M');
    // Only the title changed: nobody needs to answer again
    expect(override).toContain('SEQUENCE:4');
    expect(override).not.toMatch(/RRULE|EXDATE/);
  });

  it('adds and removes the people changed in the form, on that date only', () => {
    const before = ['bob@example.com', 'carol@example.com'];
    const ical = addOverrideToMaster(meeting, at, {
      ...payload,
      attendees: ['bob@example.com', 'dave@example.com'],
      attendeesBefore: before,
    });
    const [override] = overridesOf(ical);
    expect(override).toContain('bob@example.com');
    expect(override).toContain('dave@example.com');
    expect(override).not.toContain('carol@example.com');
    // A later edit of the title does not bring carol back
    const again = overridesOf(
      addOverrideToMaster(ical, at, { ...payload, attendees: before, attendeesBefore: before }),
    );
    expect(again).toHaveLength(1);
    expect(again[0]).toContain('dave@example.com');
    expect(again[0]).not.toContain('carol@example.com');
  });
});
