/**
 * "Edit this and following events": the series is split at the occurrence.
 * The first half ends the second before it (endMasterBefore), the rest is a
 * series of its own under a new UID (startSeriesAt). Between them they hold
 * exactly the occurrences the series had, skipped and edited ones included.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { endMasterBefore, expandRecurringMaster, startSeriesAt } from '../../src/utils/recurrence';
import { buildVTimezone } from '../../src/utils/ical-datetime';

// A weekly meeting as Thunderbird stores it: two weeks skipped, one moved.
const series = (rrule: string) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Mozilla.org/NONSGML Mozilla Calendar V1.1//EN',
    ...buildVTimezone('Europe/Berlin', 2026),
    'BEGIN:VEVENT',
    'UID:platform-sync',
    'DTSTAMP:20260820T090000Z',
    'DTSTART;TZID=Europe/Berlin:20260901T100000',
    'DTEND;TZID=Europe/Berlin:20260901T104500',
    rrule,
    'EXDATE;TZID=Europe/Berlin:20260915T100000,20261013T100000',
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

const WEEKLY = series('RRULE:FREQ=WEEKLY;BYDAY=TU');
// 6 October, 10:00 in Berlin
const OCT_6 = new Date('2026-10-06T08:00:00Z');
const window = (ical: string) =>
  expandRecurringMaster(ical, new Date('2026-08-01T00:00:00Z'), new Date('2026-11-30T00:00:00Z'));
const when = (ical: string) =>
  window(ical).map((o) => `${o.start.toISOString()}${o.isOverride ? ' edited' : ''}`);

const DEVICE_ZONES = ['Europe/Berlin', 'America/New_York', 'Asia/Tokyo', 'UTC'];
const original = process.env.TZ;
afterAll(() => {
  process.env.TZ = original;
});

for (const device of DEVICE_ZONES) {
  describe(`on a device in ${device}`, () => {
    it('starts the rest at the occurrence, with its skipped and edited weeks', () => {
      process.env.TZ = device;
      const rest = startSeriesAt(WEEKLY, OCT_6, 'platform-sync-2')!;
      expect(rest).toContain('DTSTART;TZID=Europe/Berlin:20261006T100000\r\n');
      expect(rest).toContain('DTEND;TZID=Europe/Berlin:20261006T104500\r\n');
      expect(rest).toContain('EXDATE;TZID=Europe/Berlin:20261013T100000\r\n');
      expect(rest).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20261020T100000\r\n');
      expect(rest).not.toContain('UID:platform-sync\r\n');
      expect(rest.match(/^UID:platform-sync-2$/gm)).toHaveLength(2);
      expect(rest).toContain('BEGIN:VTIMEZONE');
    });

    it('splits without losing or adding an occurrence', () => {
      process.env.TZ = device;
      const first = endMasterBefore(WEEKLY, OCT_6)!;
      const rest = startSeriesAt(WEEKLY, OCT_6, 'platform-sync-2')!;
      expect([...when(first), ...when(rest)]).toEqual(when(WEEKLY));
      // and the moved week is in the second half only
      expect(when(rest)).toContain('2026-10-21T12:00:00.000Z edited');
      expect(when(first).every((w) => w < '2026-10-06')).toBe(true);
    });

    it('gives the rest what was left of a COUNT', () => {
      process.env.TZ = device;
      // Ten weeks from 1 September. Five came before 6 October, the skipped
      // 15 September among them: a COUNT counts the weeks the rule makes.
      const counted = series('RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=10');
      const rest = startSeriesAt(counted, OCT_6, 'platform-sync-2')!;
      expect(rest).toContain('RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=5\r\n');
      const first = endMasterBefore(counted, OCT_6)!;
      expect([...when(first), ...when(rest)]).toEqual(when(counted));
    });
  });
}

describe('an all-day series', () => {
  it('splits on the day', () => {
    const bins = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:market',
      'DTSTART;VALUE=DATE:20261205',
      'DTEND;VALUE=DATE:20261206',
      'RRULE:FREQ=WEEKLY;BYDAY=SA',
      'EXDATE;VALUE=DATE:20261226',
      'SUMMARY:Holiday market',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const rest = startSeriesAt(bins, new Date('2026-12-19T00:00:00Z'), 'market-2')!;
    expect(rest).toContain('DTSTART;VALUE=DATE:20261219\r\n');
    expect(rest).toContain('DTEND;VALUE=DATE:20261220\r\n');
    expect(rest).toContain('EXDATE;VALUE=DATE:20261226\r\n');
  });
});

describe('nothing left', () => {
  it('is null once a COUNT has run out', () => {
    const short = series('RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=3');
    expect(startSeriesAt(short, OCT_6, 'platform-sync-2')).toBeNull();
  });
});
