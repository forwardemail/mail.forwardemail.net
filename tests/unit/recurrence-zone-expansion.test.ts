/**
 * A series kept in a zone (DTSTART;TZID=...) is expanded in that zone's
 * wall-clock and each occurrence placed in the zone afterwards, on every
 * device. rrule.js did the zone itself before, converting every date it
 * stepped through, which took seconds for a few hundred series.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { addExdateToMaster, expandRecurringMaster } from '../../src/utils/recurrence';
import { buildVTimezone, zoneOffsetMinutes } from '../../src/utils/ical-datetime';

const original = process.env.TZ;
afterAll(() => {
  process.env.TZ = original;
});

function berlin(lines: string[], start = '20261005T090000', end = '20261005T100000'): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    ...buildVTimezone('Europe/Berlin', 2026),
    'BEGIN:VEVENT',
    'UID:zoned',
    'DTSTAMP:20261001T000000Z',
    `DTSTART;TZID=Europe/Berlin:${start}`,
    `DTEND;TZID=Europe/Berlin:${end}`,
    ...lines,
    'SUMMARY:Planning',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

const starts = (ical: string, from: string, to: string) =>
  expandRecurringMaster(ical, new Date(from), new Date(to)).map((o) => o.start.toISOString());

for (const device of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo', 'Europe/Berlin']) {
  describe(`on a device in ${device}`, () => {
    it('stays at 09:00 in Berlin across the change from summer time', () => {
      process.env.TZ = device;
      const ical = berlin(['RRULE:FREQ=WEEKLY;BYDAY=MO']);
      expect(starts(ical, '2026-10-12T00:00:00Z', '2026-11-03T00:00:00Z')).toEqual([
        '2026-10-12T07:00:00.000Z',
        '2026-10-19T07:00:00.000Z',
        '2026-10-26T08:00:00.000Z',
        '2026-11-02T08:00:00.000Z',
      ]);
    });

    it('leaves out days excluded in UTC, in another zone, or in its own', () => {
      process.env.TZ = device;
      const ical = berlin([
        'RRULE:FREQ=WEEKLY;BYDAY=MO',
        'EXDATE:20261012T070000Z',
        // 04:00 in New York on 26 October (still summer time there) is 09:00 in Berlin
        'EXDATE;TZID=America/New_York:20261026T040000',
        'EXDATE;TZID=Europe/Berlin:20261109T090000',
      ]);
      expect(starts(ical, '2026-10-12T00:00:00Z', '2026-11-17T00:00:00Z')).toEqual([
        '2026-10-19T07:00:00.000Z',
        '2026-11-02T08:00:00.000Z',
        '2026-11-16T08:00:00.000Z',
      ]);
    });

    it('ends on its UNTIL and keeps the occurrence at that instant', () => {
      process.env.TZ = device;
      const ical = berlin(['RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261102T080000Z']);
      expect(starts(ical, '2026-10-20T00:00:00Z', '2026-12-31T00:00:00Z')).toEqual([
        '2026-10-26T08:00:00.000Z',
        '2026-11-02T08:00:00.000Z',
      ]);
    });

    it('adds its extra dates, wherever they are written', () => {
      process.env.TZ = device;
      const ical = berlin([
        'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=2',
        'RDATE;TZID=Europe/Berlin:20261028T150000',
        'RDATE:20261030T120000Z',
      ]);
      expect(starts(ical, '2026-10-01T00:00:00Z', '2026-11-30T00:00:00Z')).toEqual([
        '2026-10-05T07:00:00.000Z',
        '2026-10-12T07:00:00.000Z',
        '2026-10-28T14:00:00.000Z',
        '2026-10-30T12:00:00.000Z',
      ]);
    });

    it('moves a time the clocks skip to after the change, as RFC 5545 says', () => {
      process.env.TZ = device;
      // Berlin goes from 02:00 to 03:00 on 29 March 2026; 02:30 is 03:30 that day.
      const ical = berlin(['RRULE:FREQ=DAILY'], '20260327T023000', '20260327T030000');
      expect(starts(ical, '2026-03-28T00:00:00Z', '2026-03-31T00:00:00Z')).toEqual([
        '2026-03-28T01:30:00.000Z',
        '2026-03-29T01:30:00.000Z',
        '2026-03-30T00:30:00.000Z',
      ]);
    });

    it('keeps an occurrence on the edge of the window, and none outside it', () => {
      process.env.TZ = device;
      const ical = berlin(['RRULE:FREQ=DAILY']);
      expect(starts(ical, '2026-10-06T07:00:00Z', '2026-10-08T06:59:59Z')).toEqual([
        '2026-10-06T07:00:00.000Z',
        '2026-10-07T07:00:00.000Z',
      ]);
    });

    it('matches an edited occurrence to its day', () => {
      process.env.TZ = device;
      const ical = berlin(['RRULE:FREQ=WEEKLY;BYDAY=MO']).replace(
        'END:VCALENDAR',
        [
          'BEGIN:VEVENT',
          'UID:zoned',
          'RECURRENCE-ID;TZID=Europe/Berlin:20261026T090000',
          'DTSTART;TZID=Europe/Berlin:20261026T110000',
          'DTEND;TZID=Europe/Berlin:20261026T120000',
          'SUMMARY:Planning, later',
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\r\n'),
      );
      const out = expandRecurringMaster(
        ical,
        new Date('2026-10-26T00:00:00Z'),
        new Date('2026-10-27T00:00:00Z'),
      );
      expect(out).toHaveLength(1);
      expect(out[0].isOverride).toBe(true);
      expect(out[0].start.toISOString()).toBe('2026-10-26T10:00:00.000Z');
    });
  });
}

describe('a series from Outlook or Exchange', () => {
  const outlook = (param: string, extra: string[] = []) =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:outlook',
      'DTSTAMP:20260101T000000Z',
      `DTSTART;TZID=${param}:20260223T100000`,
      `DTEND;TZID=${param}:20260223T110000`,
      'RRULE:FREQ=WEEKLY;COUNT=5',
      ...extra,
      'SUMMARY:Standup',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
  const spring = (ical: string) => starts(ical, '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z');
  const NEW_YORK = [
    '2026-02-23T15:00:00.000Z',
    '2026-03-02T15:00:00.000Z',
    '2026-03-09T14:00:00.000Z',
    '2026-03-16T14:00:00.000Z',
    '2026-03-23T14:00:00.000Z',
  ];
  const DISPLAY = '"(UTC-05:00) Eastern Time (US & Canada)"';

  for (const device of ['UTC', 'America/New_York', 'Asia/Tokyo']) {
    for (const param of ['Eastern Standard Time', '"eastern standard time"', DISPLAY]) {
      it(`has every date with ${param} on a device in ${device}`, () => {
        process.env.TZ = device;
        expect(spring(outlook(param))).toEqual(NEW_YORK);
      });

      it(`goes without a deleted date with ${param} on a device in ${device}`, () => {
        process.env.TZ = device;
        const ical = addExdateToMaster(outlook(param), new Date(NEW_YORK[2]));
        expect(ical).toMatch(/EXDATE;TZID=.*:20260309T100000\r\n/);
        expect(spring(ical)).toEqual(NEW_YORK.filter((_, i) => i !== 2));
      });
    }

    it(`has every date in a zone nobody knows, by the clock in ${device}`, () => {
      process.env.TZ = device;
      const ical = outlook('Customized Time Zone', [
        'EXDATE;TZID=Customized Time Zone:20260302T100000',
      ]);
      expect(spring(ical)).toEqual(
        [23, 23 + 14, 23 + 21, 23 + 28].map((day) => new Date(2026, 1, day, 10).toISOString()),
      );
    });
  }

  it('in UTC may leave out a date in a Windows zone', () => {
    process.env.TZ = 'UTC';
    const ical = outlook('X', ['EXDATE;TZID=Eastern Standard Time:20260302T100000']).replace(
      /;TZID=X:(\d+)T1(\d)0000/g,
      ':$1T1$20000Z',
    );
    const at15 = ical.replace('T100000Z', 'T150000Z').replace('T110000Z', 'T160000Z');
    expect(spring(at15)).toHaveLength(4);
  });
});

it('knows the Windows zone names, each as a zone of its own', () => {
  const at = new Date('2026-07-01T00:00:00Z');
  expect(zoneOffsetMinutes('W. Europe Standard Time', at)).toBe(120);
  expect(zoneOffsetMinutes('India Standard Time', at)).toBe(330);
  expect(zoneOffsetMinutes('US Mountain Standard Time', at)).toBe(-420);
  expect(zoneOffsetMinutes('UTC-11', at)).toBe(-660);
  expect(zoneOffsetMinutes('tzone://Microsoft/Utc', at)).toBe(0);
  expect(zoneOffsetMinutes('Customized Time Zone', at)).toBeNull();
});
