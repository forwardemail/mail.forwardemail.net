/**
 * Dates on the Tasks page: grouping, the quick-add words, and a deadline
 * read from an email. "Now" is Friday 18 December 2026, 10:00 on this device.
 */
import { describe, expect, it } from 'vitest';
import {
  bucketOf,
  dueLabel,
  parseQuickTask,
  suggestDueFromText,
  titleFromSubject,
} from '../../src/utils/tasks/task-dates';

const NOW = new Date(2026, 11, 18, 10, 0, 0);
const at = (y: number, m: number, d: number, h: number, min = 0) =>
  new Date(y, m - 1, d, h, min).toISOString();

describe('grouping', () => {
  it('puts a task in the day it is due, on this device', () => {
    const bucket = (due: string | null, dueHasTime = false) => bucketOf({ due, dueHasTime }, NOW);
    expect(bucket('2026-12-17')).toBe('overdue');
    expect(bucket('2026-12-18')).toBe('today');
    expect(bucket(at(2026, 12, 18, 9), true)).toBe('overdue');
    expect(bucket(at(2026, 12, 18, 17), true)).toBe('today');
    expect(bucket('2026-12-19')).toBe('tomorrow');
    expect(bucket('2026-12-25')).toBe('week');
    expect(bucket('2026-12-26')).toBe('later');
    expect(bucket(null)).toBe('none');
  });

  it('reads due dates the way people say them', () => {
    expect(dueLabel({ due: '2026-12-18', dueHasTime: false }, NOW)).toBe('Today');
    expect(dueLabel({ due: '2026-12-17', dueHasTime: false }, NOW)).toBe('Yesterday');
    expect(dueLabel({ due: at(2026, 12, 19, 15), dueHasTime: true }, NOW)).toMatch(
      /^Tomorrow, 3:00/,
    );
    expect(dueLabel({ due: '2027-01-04', dueHasTime: false }, NOW)).toMatch(/2027/);
  });
});

describe('the quick-add field', () => {
  it('takes the date, time, list and priority out of the title', () => {
    expect(
      parseQuickTask('Call Sam about the venue tomorrow 3pm #offsite !high', NOW),
    ).toMatchObject({
      title: 'Call Sam about the venue',
      due: at(2026, 12, 19, 15),
      dueHasTime: true,
      list: 'offsite',
      priority: 'high',
    });
  });

  it('understands weekdays, next week, in N days and month days', () => {
    const due = (text: string) => parseQuickTask(text, NOW).due;
    expect(due('Report monday')).toBe('2026-12-21');
    // Friday on a Friday is next week's.
    expect(due('Report friday')).toBe('2026-12-25');
    expect(due('Report next tue')).toBe('2026-12-22');
    expect(due('Report next week')).toBe('2026-12-21');
    expect(due('Report in 3 days')).toBe('2026-12-21');
    expect(due('Report dec 31')).toBe('2026-12-31');
    // A day that has passed this year is next year's.
    expect(due('Report 2 jan')).toBe('2027-01-02');
  });

  it('leaves words that only look like dates in the title', () => {
    const parsed = parseQuickTask('Fix the sun shade sat on the deck', NOW);
    expect(parsed.title).toBe('Fix the sun shade sat on the deck');
    expect(parsed.due).toBeNull();
    expect(parseQuickTask('Buy 2 lamps', NOW)).toMatchObject({ title: 'Buy 2 lamps', due: null });
  });

  it('puts a time alone today, or tomorrow once it has passed', () => {
    expect(parseQuickTask('Call at 4pm', NOW).due).toBe(at(2026, 12, 18, 16));
    expect(parseQuickTask('Call 9:30', NOW).due).toBe(at(2026, 12, 19, 9, 30));
  });
});

describe('a deadline in an email', () => {
  const due = (text: string) => suggestDueFromText(text, NOW);

  it('finds the deadline and says where it read it', () => {
    expect(due('Please review the proposal by end of day.')).toEqual({
      due: '2026-12-18',
      phrase: 'by end of day',
    });
    expect(due('Can you send it by Tuesday? Thanks')).toMatchObject({ due: '2026-12-22' });
    expect(due('Please reply no later than January 5th')).toMatchObject({ due: '2027-01-05' });
    expect(due('Deadline: 20 December')).toMatchObject({ due: '2026-12-20' });
    expect(due('We need this before next week')).toMatchObject({ due: '2026-12-21' });
  });

  it('takes the first deadline, and ignores dates mentioned in passing', () => {
    expect(due('Due tomorrow. The final copy is due Friday.')).toMatchObject({ due: '2026-12-19' });
    expect(due('We met on Monday and talked about December 20.')).toBeNull();
  });
});

describe('a title from a subject', () => {
  it('drops reply and forward prefixes', () => {
    expect(titleFromSubject('Re: Fwd: RE: Venue for the offsite')).toBe('Venue for the offsite');
    expect(titleFromSubject('AW: Re[2]: Angebot')).toBe('Angebot');
    expect(titleFromSubject('Retrospective notes')).toBe('Retrospective notes');
  });
});
