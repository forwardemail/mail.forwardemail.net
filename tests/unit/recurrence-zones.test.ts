/**
 * A recurring event lands at the same instant whatever zone the device is in.
 *
 * rrule.js hands back a zoned or floating series as the device's wall-clock
 * in the UTC fields of each Date. Taken at face value, a 10:00 Berlin meeting
 * showed at 12:00 on a device in Berlin and at 00:00 in New York, edited
 * occurrences no longer matched their week, and "this event" wrote a
 * RECURRENCE-ID for a time the series never has.
 */
import { afterAll, describe, expect, it } from 'vitest';
import {
  addExdateToMaster,
  addOverrideToMaster,
  expandRecurringMaster,
} from '../../src/utils/recurrence';

const BERLIN = [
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
];

// A weekly meeting as Thunderbird stores it: one week skipped, one moved.
const SERIES = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Mozilla.org/NONSGML Mozilla Calendar V1.1//EN',
  ...BERLIN,
  'BEGIN:VEVENT',
  'UID:platform-sync',
  'DTSTAMP:20260820T090000Z',
  'DTSTART;TZID=Europe/Berlin:20260901T100000',
  'DTEND;TZID=Europe/Berlin:20260901T104500',
  'RRULE:FREQ=WEEKLY;BYDAY=TU',
  'EXDATE;TZID=Europe/Berlin:20261013T100000',
  'SUMMARY:Platform sync',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:platform-sync',
  'DTSTAMP:20260820T090000Z',
  'RECURRENCE-ID;TZID=Europe/Berlin:20261020T100000',
  'DTSTART;TZID=Europe/Berlin:20261021T140000',
  'DTEND;TZID=Europe/Berlin:20261021T144500',
  'SUMMARY:Platform sync (Wednesday)',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

const DEVICE_ZONES = ['Europe/Berlin', 'America/New_York', 'Asia/Tokyo', 'UTC'];
const original = process.env.TZ;
afterAll(() => {
  process.env.TZ = original;
});

const october = () =>
  expandRecurringMaster(SERIES, new Date('2026-10-05T00:00:00Z'), new Date('2026-11-01T00:00:00Z'));

for (const zone of DEVICE_ZONES) {
  describe(`on a device in ${zone}`, () => {
    it('puts each week at 10:00 Berlin time, in summer and in winter time', () => {
      process.env.TZ = zone;
      const weeks = october().map((o) => [o.start.toISOString(), o.isOverride]);
      expect(weeks).toEqual([
        ['2026-10-06T08:00:00.000Z', false],
        // 13 October was skipped
        // 20 October was moved to Wednesday 14:00
        ['2026-10-21T12:00:00.000Z', true],
        // Clocks go back on 25 October: 10:00 is now 09:00Z
        ['2026-10-27T09:00:00.000Z', false],
      ]);
    });

    it('writes a skipped or edited week in the series zone', () => {
      process.env.TZ = zone;
      const week = october()[0];
      expect(addExdateToMaster(SERIES, week.occurrence)).toContain(
        'EXDATE;TZID=Europe/Berlin:20261006T100000',
      );
      const edited = addOverrideToMaster(SERIES, week.occurrence, {
        summary: 'Platform sync (remote)',
        start: week.start,
        end: week.end,
      });
      expect(edited).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20261006T100000');
      expect(edited).toContain('DTSTART;TZID=Europe/Berlin:20261006T100000');
    });

    it('keeps a floating series at the same clock time on this device', () => {
      process.env.TZ = zone;
      const floating = SERIES.replace(/;TZID=Europe\/Berlin/g, '');
      const first = expandRecurringMaster(
        floating,
        new Date('2026-10-05T00:00:00Z'),
        new Date('2026-10-12T00:00:00Z'),
      )[0];
      expect([first.start.getHours(), first.start.getMinutes(), first.start.getDate()]).toEqual([
        10, 0, 6,
      ]);
    });
  });
}
