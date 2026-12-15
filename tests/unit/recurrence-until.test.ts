/**
 * "Ends on" a date: the series keeps its occurrence on that date, wherever
 * the series lives and whatever zone the device is in, and the editor shows
 * the same date again.
 *
 * The end used to be written as 23:59:59 UTC on that date. A series in
 * Honolulu at 18:00 has its last occurrence at 04:00 UTC the next day, so it
 * lost it. An all-day series must end on a plain date (RFC 5545 3.3.10).
 */
import { afterAll, describe, expect, it } from 'vitest';
import {
  addExdateToMaster,
  addOverrideToMaster,
  buildRrule,
  expandRecurringEvents,
  expandRecurringMaster,
  parseRrule,
  DEFAULT_RECURRENCE,
  type RecurrenceSpec,
} from '../../src/utils/recurrence';
import { buildVTimezone } from '../../src/utils/ical-datetime';

const daily = (until: string): RecurrenceSpec => ({
  ...DEFAULT_RECURRENCE,
  mode: 'daily',
  ends: 'on',
  until,
});

// The event as the calendar writes it: DTSTART in the event's zone with its
// VTIMEZONE, or a plain date for a whole day.
function seriesIn(zone: string, start: string, end: string, rrule: string): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Forward Email//Webmail//EN',
    ...buildVTimezone(zone, 2026),
    'BEGIN:VEVENT',
    'UID:until-test',
    'DTSTAMP:20261201T000000Z',
    `DTSTART;TZID=${zone}:${start}`,
    `DTEND;TZID=${zone}:${end}`,
    rrule,
    'SUMMARY:Standup',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

function allDaySeries(start: string, end: string, rrule: string): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:until-allday',
    'DTSTAMP:20261201T000000Z',
    `DTSTART;VALUE=DATE:${start}`,
    `DTEND;VALUE=DATE:${end}`,
    rrule,
    'SUMMARY:Holiday market',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

const DEVICE_ZONES = ['Pacific/Honolulu', 'America/New_York', 'Europe/Berlin', 'Asia/Tokyo', 'UTC'];
const original = process.env.TZ;
afterAll(() => {
  process.env.TZ = original;
});

const december = (ical: string) =>
  expandRecurringMaster(ical, new Date('2026-12-14T00:00:00Z'), new Date('2027-01-05T00:00:00Z'));

for (const device of DEVICE_ZONES) {
  describe(`on a device in ${device}`, () => {
    it('keeps the evening occurrence on the last date of a series in Honolulu', () => {
      process.env.TZ = device;
      const rrule = buildRrule(daily('2026-12-20'), null, { timezone: 'Pacific/Honolulu' });
      // 23:59:59 on 20 December in Honolulu (UTC-10)
      expect(rrule).toBe('RRULE:FREQ=DAILY;UNTIL=20261221T095959Z');
      const ical = seriesIn('Pacific/Honolulu', '20261216T180000', '20261216T183000', rrule);
      const starts = december(ical).map((o) => o.start.toISOString());
      // 16 to 20 December, 18:00 in Honolulu is 04:00 UTC the next day
      expect(starts).toEqual([
        '2026-12-17T04:00:00.000Z',
        '2026-12-18T04:00:00.000Z',
        '2026-12-19T04:00:00.000Z',
        '2026-12-20T04:00:00.000Z',
        '2026-12-21T04:00:00.000Z',
      ]);
      expect(parseRrule({ ical }).until).toBe('2026-12-20');
    });

    it('does not run a day over in a zone ahead of UTC', () => {
      process.env.TZ = device;
      const rrule = buildRrule(daily('2026-12-20'), null, { timezone: 'Asia/Tokyo' });
      expect(rrule).toBe('RRULE:FREQ=DAILY;UNTIL=20261220T145959Z');
      const ical = seriesIn('Asia/Tokyo', '20261218T080000', '20261218T083000', rrule);
      // 08:00 in Tokyo on 18, 19 and 20 December, and not 21 December
      expect(december(ical).map((o) => o.start.toISOString())).toEqual([
        '2026-12-17T23:00:00.000Z',
        '2026-12-18T23:00:00.000Z',
        '2026-12-19T23:00:00.000Z',
      ]);
      expect(parseRrule({ ical }).until).toBe('2026-12-20');
    });

    it('ends an all-day series on a plain date and keeps that day', () => {
      process.env.TZ = device;
      const rrule = buildRrule(
        { ...DEFAULT_RECURRENCE, mode: 'weekly', byday: ['SA'], ends: 'on', until: '2026-12-26' },
        null,
        { allDay: true },
      );
      expect(rrule).toBe('RRULE:FREQ=WEEKLY;BYDAY=SA;UNTIL=20261226');
      const ical = allDaySeries('20261219', '20261220', rrule);
      const days = december(ical).map((o) => o.start.toISOString().slice(0, 10));
      expect(days).toEqual(['2026-12-19', '2026-12-26']);
      expect(parseRrule({ ical }).until).toBe('2026-12-26');
    });

    it('reads an end the app wrote before as the date it was written for', () => {
      process.env.TZ = device;
      // 23:59:59 UTC on 20 December is already 21 December in Tokyo. Shown as
      // the 21st, the next save would make the series a day longer.
      const ical = seriesIn(
        'Asia/Tokyo',
        '20261218T080000',
        '20261218T083000',
        'RRULE:FREQ=DAILY;UNTIL=20261220T235959Z',
      );
      expect(parseRrule({ ical }).until).toBe('2026-12-20');
    });
  });
}

describe('the day the clocks change', () => {
  it('ends at midnight by the clock in use that night', () => {
    // New York leaves summer time at 02:00 on 1 November: the day ends at
    // 23:59:59 EST, 04:59:59 UTC.
    expect(buildRrule(daily('2026-11-01'), null, { timezone: 'America/New_York' })).toBe(
      'RRULE:FREQ=DAILY;UNTIL=20261102T045959Z',
    );
    // And on the day it starts, 23:59:59 EDT
    expect(buildRrule(daily('2026-03-08'), null, { timezone: 'America/New_York' })).toBe(
      'RRULE:FREQ=DAILY;UNTIL=20260309T035959Z',
    );
  });
});

describe('a series written in UTC, with no zone', () => {
  it('ends at the end of the date on this device', () => {
    process.env.TZ = 'America/Los_Angeles';
    expect(buildRrule(daily('2026-12-20'), null)).toBe('RRULE:FREQ=DAILY;UNTIL=20261221T075959Z');
    const ical = [
      'BEGIN:VEVENT',
      'DTSTART:20261218T020000Z',
      'RRULE:FREQ=DAILY;UNTIL=20261221T075959Z',
      'END:VEVENT',
    ].join('\n');
    expect(parseRrule({ ical }).until).toBe('2026-12-20');
  });
});

// Saturdays in December, one of them skipped and one moved, as another app
// writes them (VALUE=DATE throughout).
const MARKET = allDaySeries('20261205', '20261206', 'RRULE:FREQ=WEEKLY;BYDAY=SA;COUNT=4')
  .replace('SUMMARY:Holiday market\r\n', 'SUMMARY:Holiday market\r\nEXDATE;VALUE=DATE:20261212\r\n')
  .replace(
    'END:VCALENDAR',
    [
      'BEGIN:VEVENT',
      'UID:until-allday',
      'DTSTAMP:20261201T000000Z',
      'RECURRENCE-ID;VALUE=DATE:20261219',
      'DTSTART;VALUE=DATE:20261220',
      'DTEND;VALUE=DATE:20261221',
      'SUMMARY:Holiday market (Sunday)',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  );

const marketDays = () =>
  expandRecurringMaster(
    MARKET,
    new Date('2026-12-01T00:00:00Z'),
    new Date('2027-01-01T00:00:00Z'),
  ).map((o) => `${o.start.toISOString().slice(0, 10)}${o.isOverride ? ' moved' : ''}`);

for (const device of DEVICE_ZONES) {
  describe(`an all-day series on a device in ${device}`, () => {
    it('skips the skipped day and moves the moved one', () => {
      process.env.TZ = device;
      expect(marketDays()).toEqual(['2026-12-05', '2026-12-20 moved', '2026-12-26']);
    });

    it('writes a skipped or edited day as a date, and it reads back', () => {
      process.env.TZ = device;
      const [first] = expandRecurringMaster(
        MARKET,
        new Date('2026-12-01T00:00:00Z'),
        new Date('2027-01-01T00:00:00Z'),
      );
      expect(addExdateToMaster(MARKET, first.occurrence)).toContain(
        'EXDATE;VALUE=DATE:20261205\r\n',
      );

      const moved = addOverrideToMaster(MARKET, first.occurrence, {
        summary: 'Holiday market (Friday)',
        start: first.start,
        end: first.end,
        allDay: { start: '20261204', end: '20261205' },
      });
      expect(moved).toContain('RECURRENCE-ID;VALUE=DATE:20261205\r\n');
      expect(moved).toContain('DTSTART;VALUE=DATE:20261204\r\n');
      expect(moved).toContain('DTEND;VALUE=DATE:20261205\r\n');
      const days = expandRecurringMaster(
        moved,
        new Date('2026-12-01T00:00:00Z'),
        new Date('2027-01-01T00:00:00Z'),
      ).map((o) => `${o.start.toISOString().slice(0, 10)}${o.isOverride ? ' moved' : ''}`);
      expect(days).toEqual(['2026-12-04 moved', '2026-12-20 moved', '2026-12-26']);
    });

    it('keeps the times given to one day of an all-day series', () => {
      process.env.TZ = device;
      const [first] = expandRecurringMaster(
        MARKET,
        new Date('2026-12-01T00:00:00Z'),
        new Date('2027-01-01T00:00:00Z'),
      );
      const timed = addOverrideToMaster(MARKET, first.occurrence, {
        summary: 'Holiday market (setup only)',
        start: new Date('2026-12-05T15:00:00Z'),
        end: new Date('2026-12-05T17:00:00Z'),
      });
      expect(timed).toContain('DTSTART:20261205T150000Z\r\n');
      const [setup] = expandRecurringMaster(
        timed,
        new Date('2026-12-01T00:00:00Z'),
        new Date('2026-12-10T00:00:00Z'),
      );
      expect([setup.start.toISOString(), setup.allDay]).toEqual([
        '2026-12-05T15:00:00.000Z',
        false,
      ]);
    });

    it('gives each day the calendar shows its own date, not the evening before', () => {
      process.env.TZ = device;
      const shown = expandRecurringEvents(
        [
          {
            id: 'evt-market',
            allDay: true,
            allDayStart: '2026-12-05',
            allDayEnd: '2026-12-05',
            ical: MARKET,
          },
        ],
        new Date('2026-12-01T00:00:00Z'),
        new Date('2027-01-01T00:00:00Z'),
      ).map((e) => {
        const x = e as Record<string, unknown>;
        return [x.allDay, x.allDayStart, x.allDayEnd, x.title];
      });
      expect(shown).toEqual([
        [true, '2026-12-05', '2026-12-05', undefined],
        [true, '2026-12-20', '2026-12-20', 'Holiday market (Sunday)'],
        [true, '2026-12-26', '2026-12-26', undefined],
      ]);
    });
  });
}
