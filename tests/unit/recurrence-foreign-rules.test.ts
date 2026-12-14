/**
 * Repeat rules written by other apps that the form cannot show. Read into
 * the form and built again they lost the part the form has no control for,
 * and the series repeated on other days. They are kept as they came.
 */
import { describe, expect, it } from 'vitest';
import {
  addOverrideToMaster,
  buildRrule,
  endMasterBefore,
  expandRecurringMaster,
  parseRrule,
  startSeriesAt,
} from '../../src/utils/recurrence';

const event = (rrule: string, extra: string[] = []) => ({
  ical: [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:team-review',
    'DTSTAMP:20261101T090000Z',
    'DTSTART:20261208T150000Z',
    'DTEND:20261208T160000Z',
    rrule,
    ...extra,
    'SUMMARY:Team review',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n'),
});
const rebuilt = (rrule: string) =>
  buildRrule(parseRrule(event(rrule)), new Date('2026-12-08T15:00:00Z'), { timezone: 'UTC' });

describe('a rule the form cannot show is written back as it came', () => {
  it.each([
    // Google: the second Tuesday of each month
    'RRULE:FREQ=MONTHLY;BYDAY=2TU',
    // Outlook: every weekday, as a daily rule
    'RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR',
    // The last Friday of the year
    'RRULE:FREQ=YEARLY;BYDAY=-1FR',
    'RRULE:FREQ=MONTHLY;BYMONTHDAY=8,22',
    'RRULE:FREQ=YEARLY;RSCALE=GREGORIAN;BYMONTH=2',
  ])('%s', (rrule) => {
    expect(parseRrule(event(rrule)).mode).toBe('custom');
    expect(rebuilt(rrule)).toBe(rrule);
  });

  it('a Google every-other-week rule keeps its week start', () => {
    // Which Sundays it lands on depends on the week starting on Sunday
    const rrule = 'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU;WKST=SU';
    expect(parseRrule(event(rrule)).mode).toBe('weekly');
    expect(rebuilt(rrule)).toBe('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU;WKST=SU');
  });

  it('the rules the form does show are still read into it', () => {
    expect(parseRrule(event('RRULE:FREQ=MONTHLY')).mode).toBe('monthly');
    expect(parseRrule(event('RRULE:FREQ=WEEKLY;BYDAY=TU,TH;COUNT=6')).mode).toBe('weekly');
  });
});

describe('splitting a series', () => {
  const DEC_22 = new Date('2026-12-22T15:00:00Z');
  const withExtras = event('RRULE:FREQ=WEEKLY;BYDAY=TU', [
    // Two extra dates, one each side of the split
    'RDATE:20261211T150000Z,20261231T150000Z',
    'BEGIN:VALARM',
    'UID:alarm-1',
    'ACTION:DISPLAY',
    'TRIGGER:-PT15M',
    'END:VALARM',
  ]).ical;
  const dates = (ical: string) =>
    expandRecurringMaster(
      ical,
      new Date('2026-12-01T00:00:00Z'),
      new Date('2027-01-10T00:00:00Z'),
    ).map((o) => o.start.toISOString());

  it('each extra date ends up in one half only', () => {
    const head = endMasterBefore(withExtras, DEC_22)!;
    const tail = startSeriesAt(withExtras, DEC_22, 'team-review-2')!;
    expect(dates(head)).toContain('2026-12-11T15:00:00.000Z');
    expect(dates(head)).not.toContain('2026-12-31T15:00:00.000Z');
    expect(dates(tail)).toContain('2026-12-31T15:00:00.000Z');
    // Together, exactly what the series had
    expect([...dates(head), ...dates(tail)].sort()).toEqual(dates(withExtras).sort());
  });

  it('the new series takes a new UID, and its alarm keeps its own', () => {
    const tail = startSeriesAt(withExtras, DEC_22, 'team-review-2')!;
    expect(tail).toContain('UID:team-review-2\r\n');
    expect(tail).toContain('UID:alarm-1\r\n');
    expect(tail).not.toContain('UID:team-review\r\n');
  });
});

describe('one edited occurrence', () => {
  it('keeps a comma in its link as it is', () => {
    const out = addOverrideToMaster(event('RRULE:FREQ=WEEKLY;BYDAY=TU').ical, DEC(15), {
      start: DEC(15),
      end: new Date('2026-12-15T16:00:00Z'),
      url: 'https://meet.example/room?a=1,2',
    })!;
    expect(out).toContain('URL:https://meet.example/room?a=1,2\r\n');
  });
});

function DEC(day: number) {
  return new Date(`2026-12-${day}T15:00:00Z`);
}
