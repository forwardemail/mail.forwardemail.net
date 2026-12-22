/** When a reminder from a stored alarm rings: once, and at its own time. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const notify = vi.hoisted(() => vi.fn());
vi.mock('../../src/utils/notification-bridge.js', () => ({
  notify,
  requestPermission: vi.fn(async () => 'granted'),
}));

import { clearTaskReminders, refreshTaskReminders } from '../../src/utils/task-reminders';

const DAY = 86_400_000;
const NOW = new Date('2026-12-01T09:00:00Z');

const event = (trigger: string, inDays: number, componentType = 'VEVENT') => {
  const at = new Date(NOW.getTime() + inDays * DAY).toISOString();
  const ical = [
    `BEGIN:${componentType}`,
    'BEGIN:VALARM',
    trigger,
    'END:VALARM',
    `END:${componentType}`,
  ].join('\r\n');
  return { id: 'one', title: 'Review', componentType, start: at, end: at, raw: { ical } };
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  notify.mockReset();
});
afterEach(() => {
  clearTaskReminders();
  vi.useRealTimers();
});

describe('a reminder', () => {
  it('further away than a timer can wait rings at its time, not before', () => {
    refreshTaskReminders([event('TRIGGER:-PT15M', 40, 'VTODO')]);
    vi.advanceTimersByTime(25 * DAY);
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(15 * DAY - 16 * 60_000);
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2 * 60_000);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it.each(['TRIGGER:PT0S', 'TRIGGER:-PT0M'])('at the time of the event (%s) rings then', (line) => {
    refreshTaskReminders([event(line, 1)]);
    vi.advanceTimersByTime(DAY - 1000);
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('set in weeks rings that many weeks before', () => {
    refreshTaskReminders([event('TRIGGER:-P1W', 10)]);
    vi.advanceTimersByTime(3 * DAY - 1000);
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it.each(['SUMMARY:No alarm', 'TRIGGER:PT15M'])('does not ring for %s', (line) => {
    refreshTaskReminders([event(line, 1)]);
    vi.advanceTimersByTime(2 * DAY);
    expect(notify).not.toHaveBeenCalled();
  });
});
