/**
 * A weekly series made without picking days repeats on the weekday it
 * starts on where it lives, whatever zone the device is in.
 *
 * The day was read in the device's zone. On a UTC device, Monday 23:00 in Los
 * Angeles is Tuesday 07:00 UTC, so the rule said BYDAY=TU and the series
 * moved to Tuesdays.
 */
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildRrule,
  expandRecurringMaster,
  DEFAULT_RECURRENCE,
  type RecurrenceSpec,
} from '../../src/utils/recurrence';
import { buildVTimezone } from '../../src/utils/ical-datetime';

const weekly: RecurrenceSpec = { ...DEFAULT_RECURRENCE, mode: 'weekly', byday: [] };

const original = process.env.TZ;
afterAll(() => {
  process.env.TZ = original;
});

const window = (ical: string) =>
  expandRecurringMaster(ical, new Date('2026-12-01T00:00:00Z'), new Date('2026-12-31T00:00:00Z'));

function event(dtstart: string, dtend: string, rrule: string, zone?: string): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    ...(zone ? buildVTimezone(zone, 2026) : []),
    'BEGIN:VEVENT',
    'UID:weekday-test',
    'DTSTAMP:20261201T000000Z',
    dtstart,
    dtend,
    rrule,
    'SUMMARY:Late call',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

for (const device of ['UTC', 'Asia/Tokyo', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
  describe(`on a device in ${device}`, () => {
    it('keeps a late Monday evening in Los Angeles on Mondays', () => {
      process.env.TZ = device;
      // Monday 7 December 2026, 23:00 in Los Angeles: Tuesday 07:00 UTC.
      const rrule = buildRrule(weekly, new Date('2026-12-08T07:00:00Z'), {
        timezone: 'America/Los_Angeles',
        startValue: '20261207T230000',
      });
      expect(rrule).toBe('RRULE:FREQ=WEEKLY;BYDAY=MO');
      const ical = event(
        'DTSTART;TZID=America/Los_Angeles:20261207T230000',
        'DTEND;TZID=America/Los_Angeles:20261207T233000',
        rrule,
        'America/Los_Angeles',
      );
      expect(window(ical).map((o) => o.start.toISOString())).toEqual([
        '2026-12-08T07:00:00.000Z',
        '2026-12-15T07:00:00.000Z',
        '2026-12-22T07:00:00.000Z',
        '2026-12-29T07:00:00.000Z',
      ]);
    });

    it('finds the weekday in the zone without the time as written', () => {
      process.env.TZ = device;
      // Saturday 12 December, 08:00 in Tokyo: Friday 23:00 UTC.
      expect(buildRrule(weekly, new Date('2026-12-11T23:00:00Z'), { timezone: 'Asia/Tokyo' })).toBe(
        'RRULE:FREQ=WEEKLY;BYDAY=SA',
      );
    });

    it('takes the date of an all-day series as written', () => {
      process.env.TZ = device;
      expect(
        buildRrule(weekly, new Date('2026-12-07T00:00:00Z'), {
          allDay: true,
          startValue: '20261207',
        }),
      ).toBe('RRULE:FREQ=WEEKLY;BYDAY=MO');
    });

    it('reads a series kept in UTC in UTC, and ends it there', () => {
      process.env.TZ = device;
      // 20:00 UTC on Wednesday 16 December, every week until 23 December.
      const rrule = buildRrule(
        { ...weekly, ends: 'on', until: '2026-12-23' },
        new Date('2026-12-16T20:00:00Z'),
        { timezone: 'UTC' },
      );
      expect(rrule).toBe('RRULE:FREQ=WEEKLY;BYDAY=WE;UNTIL=20261223T235959Z');
      const ical = event('DTSTART:20261216T200000Z', 'DTEND:20261216T210000Z', rrule);
      expect(window(ical).map((o) => o.start.toISOString())).toEqual([
        '2026-12-16T20:00:00.000Z',
        '2026-12-23T20:00:00.000Z',
      ]);
    });
  });
}
