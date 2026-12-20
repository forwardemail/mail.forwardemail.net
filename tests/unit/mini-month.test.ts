import { buildMonthGrid, isSameDay, toDateKey } from '../../src/utils/mini-month';

const keys = (weeks: Date[][]) => weeks.map((week) => week.map(toDateKey));

describe('mini month grid', () => {
  it('starts on Monday and pads with the days of the months either side', () => {
    // August 2026 starts on a Saturday.
    const weeks = keys(buildMonthGrid(new Date(2026, 7, 15), 1));
    expect(weeks[0]).toEqual([
      '2026-07-27',
      '2026-07-28',
      '2026-07-29',
      '2026-07-30',
      '2026-07-31',
      '2026-08-01',
      '2026-08-02',
    ]);
    expect(weeks[5][6]).toBe('2026-09-06');
  });

  it('starts on Sunday when the week does', () => {
    const weeks = keys(buildMonthGrid(new Date(2026, 7, 1), 0));
    expect(weeks[0][0]).toBe('2026-07-26');
    expect(weeks[0][6]).toBe('2026-08-01');
  });

  it('puts the 1st first when the month starts on the first weekday', () => {
    // June 2026 starts on a Monday: no days from May.
    expect(toDateKey(buildMonthGrid(new Date(2026, 5, 20), 1)[0][0])).toBe('2026-06-01');
  });

  it('always has six full weeks, February included', () => {
    // February 2026 starts on a Sunday and fits in four Sunday-first weeks.
    const weeks = buildMonthGrid(new Date(2026, 1, 1), 0);
    expect(weeks).toHaveLength(6);
    expect(weeks.every((week) => week.length === 7)).toBe(true);
    expect(toDateKey(weeks[0][0])).toBe('2026-02-01');
  });

  it('keeps every day at local midnight across a daylight saving change', () => {
    // March 2026 holds the US and EU clock changes.
    const days = buildMonthGrid(new Date(2026, 2, 1), 1).flat();
    expect(days.every((day) => day.getHours() === 0)).toBe(true);
    expect(new Set(days.map(toDateKey)).size).toBe(42);
  });

  it('compares days, not times', () => {
    expect(isSameDay(new Date(2026, 7, 12, 23, 59), new Date(2026, 7, 12, 0, 1))).toBe(true);
    expect(isSameDay(new Date(2026, 7, 12), new Date(2026, 8, 12))).toBe(false);
  });
});
