/**
 * Tasks as stored on the calendar server: what the Tasks page reads from a
 * VTODO, what it writes, and that an edit keeps what the page does not show.
 */
import { describe, expect, it } from 'vitest';
import {
  buildTaskIcal,
  completionIcal,
  isTaskRecord,
  taskFromRecord,
  type TaskItem,
} from '../../src/utils/tasks/task-model';

const NOW = new Date('2026-12-18T10:00:00Z');

// Written by another app: a category, a subtask link and its own property,
// none of which the Tasks page shows.
const APPLE_TODO = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Apple Inc.//Reminders//EN',
  'BEGIN:VTODO',
  'UID:apple-1',
  'DTSTAMP:20261201T090000Z',
  'CREATED:20261201T090000Z',
  'SUMMARY:Book trains',
  'DESCRIPTION:Two seats\\, window',
  'DUE;VALUE=DATE:20261219',
  'PRIORITY:5',
  'CATEGORIES:Travel',
  'RELATED-TO;RELTYPE=PARENT:offsite-1',
  'X-APPLE-SORT-ORDER:42',
  'STATUS:NEEDS-ACTION',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'DESCRIPTION:Book trains',
  'TRIGGER;RELATED=END:-PT30M',
  'END:VALARM',
  'END:VTODO',
  'END:VCALENDAR',
].join('\r\n');

const record = (ical: string, extra: Record<string, unknown> = {}) => ({
  id: 'srv-1',
  calendar_id: 'cal-1',
  ical,
  component_type: 'VTODO',
  ...extra,
});

describe('reading a task', () => {
  it('reads what another app stored', () => {
    const task = taskFromRecord(record(APPLE_TODO))!;
    expect(task).toMatchObject({
      id: 'srv-1',
      uid: 'apple-1',
      calendarId: 'cal-1',
      title: 'Book trains',
      notes: 'Two seats, window',
      due: '2026-12-19',
      dueHasTime: false,
      done: false,
      priority: 'medium',
      reminder: 30,
      recurring: false,
      email: null,
    });
  });

  it('reads and writes a due time in a zone Outlook names', () => {
    for (const timezone of ['Eastern Standard Time', '(UTC-05:00) Eastern Time (US & Canada)']) {
      const ical = buildTaskIcal(
        { title: 'Call', due: '2026-12-18T16:00:00.000Z', dueHasTime: true },
        { uid: 'u-2', timezone, now: NOW },
      );
      expect(ical).toMatch(/DUE;TZID=[^\r]*Eastern[^\r]*:20261218T110000\r\n/);
      expect(taskFromRecord(record(ical))!.due).toBe('2026-12-18T16:00:00.000Z');
    }
  });

  it('reads a due time in its zone, and an email link', () => {
    const ical = buildTaskIcal(
      {
        title: 'Review the proposal',
        due: '2026-12-18T16:00:00.000Z',
        dueHasTime: true,
        priority: 'high',
        email: {
          messageId: '<abc@mail.example.com>',
          folder: 'INBOX',
          id: 'msg-3',
          subject: 'Starred, important; message',
          from: 'Boss <boss@example.com>',
        },
      },
      { uid: 'u-1', timezone: 'America/New_York', now: NOW },
    );
    expect(ical).toContain('DUE;TZID=America/New_York:20261218T110000');
    expect(ical).toContain('URL:mid:abc%40mail.example.com');
    const task = taskFromRecord(record(ical))!;
    expect(task.due).toBe('2026-12-18T16:00:00.000Z');
    expect(task.dueHasTime).toBe(true);
    expect(task.priority).toBe('high');
    expect(task.url).toBe('');
    expect(task.email).toEqual({
      messageId: 'abc@mail.example.com',
      folder: 'INBOX',
      id: 'msg-3',
      subject: 'Starred, important; message',
      from: 'Boss <boss@example.com>',
    });
  });

  it('is not a task when the object is an event, or holds both', () => {
    expect(isTaskRecord(record(APPLE_TODO, { component_type: 'VEVENT' }))).toBe(false);
    expect(
      taskFromRecord({ id: 'e', ical: 'BEGIN:VCALENDAR\nBEGIN:VEVENT\nEND:VEVENT\nEND:VCALENDAR' }),
    ).toBeNull();
    expect(
      isTaskRecord({ id: 'x', ical: 'BEGIN:VEVENT\nEND:VEVENT\nBEGIN:VTODO\nEND:VTODO' }),
    ).toBe(false);
  });

  it('falls back to the fields the API sends when there is no iCalendar text', () => {
    expect(
      taskFromRecord({
        id: 't9',
        calendar_id: 'c',
        component_type: 'VTODO',
        summary: 'Plain',
        due: '2026-12-20',
        status: 'COMPLETED',
      }),
    ).toMatchObject({ title: 'Plain', due: '2026-12-20', dueHasTime: false, done: true });
  });
});

describe('writing a task', () => {
  it('writes a day as a date, not a time that a zone could move', () => {
    const ical = buildTaskIcal({ title: 'Pay rent', due: '2026-12-31' }, { uid: 'u', now: NOW });
    expect(ical).toContain('DUE;VALUE=DATE:20261231');
    expect(ical).toContain('STATUS:NEEDS-ACTION');
    expect(ical).not.toContain('BEGIN:VEVENT');
    expect(ical).not.toContain('METHOD:');
  });

  it('keeps what the page does not show when it saves an edit', () => {
    const before = taskFromRecord(record(APPLE_TODO))!;
    const ical = buildTaskIcal(
      {
        title: 'Book trains for the offsite',
        notes: before.notes,
        due: '2026-12-21',
        priority: 'none',
        reminder: before.reminder,
      },
      { uid: before.uid, stored: before.ical, now: NOW },
    );
    const after = taskFromRecord(record(ical))!;
    expect(after).toMatchObject({
      title: 'Book trains for the offsite',
      due: '2026-12-21',
      priority: 'none',
      reminder: 30,
    });
    for (const kept of [
      'CATEGORIES:Travel',
      'RELATED-TO;RELTYPE=PARENT:offsite-1',
      'X-APPLE-SORT-ORDER:42',
    ]) {
      expect(ical).toContain(kept);
    }
    expect(ical).toContain('UID:apple-1');
    expect(ical).not.toContain('PRIORITY');
    expect(ical.match(/BEGIN:VALARM/g)).toHaveLength(1);
  });

  it('changes the reminder, or removes it, when the edit says so', () => {
    const before = taskFromRecord(record(APPLE_TODO))!;
    const fields = { title: before.title, due: before.due, priority: before.priority };
    const later = buildTaskIcal(
      { ...fields, reminder: 60 },
      { uid: before.uid, stored: before.ical },
    );
    expect(taskFromRecord(record(later))!.reminder).toBe(60);
    const none = buildTaskIcal(
      { ...fields, reminder: 0 },
      { uid: before.uid, stored: before.ical },
    );
    expect(none).not.toContain('BEGIN:VALARM');
  });

  it('keeps the email link when an edit does not touch it', () => {
    const linked = buildTaskIcal(
      {
        title: 'A',
        email: { messageId: 'm@x', folder: 'INBOX', id: '1', subject: 'S', from: 'F' },
      },
      { uid: 'u', now: NOW },
    );
    const edited = buildTaskIcal({ title: 'B' }, { uid: 'u', stored: linked, now: NOW });
    expect(taskFromRecord(record(edited))!.email?.messageId).toBe('m@x');
  });

  it('ticks a task off by its status alone', () => {
    const before = taskFromRecord(record(APPLE_TODO))!;
    const done = completionIcal(before, true, NOW);
    const after = taskFromRecord(record(done))!;
    expect(after.done).toBe(true);
    expect(after.completedAt).toBe(NOW.toISOString());
    expect(done).toContain('PERCENT-COMPLETE:100');
    expect(done).toContain('DUE;VALUE=DATE:20261219');
    expect(done).toContain('CATEGORIES:Travel');
    const reopened = taskFromRecord(record(completionIcal(after as TaskItem, false, NOW)))!;
    expect(reopened.done).toBe(false);
    expect(reopened.completedAt).toBeNull();
  });
});
