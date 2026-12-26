/**
 * A task as the Tasks page uses it, read from and written to the VTODO the
 * account's calendar server stores (RFC 5545 section 3.6.2).
 *
 * Tasks stay plain CalDAV tasks so the same lists work in Apple Reminders,
 * Thunderbird or Tasks.org. What this app adds is kept in standard places
 * where there is one:
 *   - priority in PRIORITY (1 high, 5 medium, 9 low, RFC 5545 section 3.8.1.9)
 *   - the email a task came from in URL as a `mid:` link (RFC 2392), which
 *     names the message by its Message-ID wherever it is filed
 * and in X- properties where there is none: the folder and server id of the
 * message, to open it without a search, and its subject and sender, to show
 * them when the message is not on this device. Another app keeps X-
 * properties as they are and ignores them.
 *
 * An edit is written into the stored object (utils/ical-merge.ts), so what
 * this page does not show (subtasks, categories, other apps' properties,
 * repeat rules) is kept.
 */
import ICAL from '../ical';
import { mergeEditedIcal } from '../ical-merge';
import { expandRecurringMaster } from '../recurrence';
import {
  buildVTimezone,
  detectDeviceTimezone,
  ianaZone,
  tzidParam,
  zonedWallClockToUTC,
} from '../ical-datetime';

export type TaskPriority = 'high' | 'medium' | 'low' | 'none';

export interface TaskEmailLink {
  /** The Message-ID, without angle brackets. */
  messageId: string;
  folder: string;
  /** The message's id on the server when the task was made. */
  id: string;
  subject: string;
  from: string;
}

export interface TaskItem {
  /** The server's id for the stored object. */
  id: string;
  uid: string;
  calendarId: string;
  title: string;
  notes: string;
  /** 'YYYY-MM-DD' for a day, an ISO instant for a time, null for none. */
  due: string | null;
  dueHasTime: boolean;
  /**
   * When a repeating task is next due, or was last once the series is over.
   * For the lists only: an edit is of the series, whose own date is `due`.
   */
  nextDue?: string | null;
  done: boolean;
  completedAt: string | null;
  priority: TaskPriority;
  /** Minutes before the due time, 0 for none. */
  reminder: number;
  recurring: boolean;
  email: TaskEmailLink | null;
  /** A link other than the email one, kept as it is. */
  url: string;
  created: string | null;
  ical: string;
}

export const X_EMAIL = {
  folder: 'X-FORWARDEMAIL-EMAIL-FOLDER',
  id: 'X-FORWARDEMAIL-EMAIL-ID',
  subject: 'X-FORWARDEMAIL-EMAIL-SUBJECT',
  from: 'X-FORWARDEMAIL-EMAIL-FROM',
} as const;

/** The properties the Tasks page decides when it saves an edit. */
export const TASK_EDIT_FIELDS = [
  'SUMMARY',
  'DESCRIPTION',
  'DUE',
  'STATUS',
  'PERCENT-COMPLETE',
  'COMPLETED',
  'PRIORITY',
];
const EMAIL_FIELDS = ['URL', ...Object.values(X_EMAIL)];

const pad = (n: number) => String(n).padStart(2, '0');
const str = (value: unknown) => (value == null ? '' : String(value));

/** A Message-ID as compared and stored: no angle brackets, no spaces. */
export const bareMessageId = (value: unknown) => str(value).trim().replace(/^<|>$/g, '').trim();

export const priorityFromIcal = (value: unknown): TaskPriority => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 'none';
  if (n <= 4) return 'high';
  if (n === 5) return 'medium';
  return 'low';
};

const PRIORITY_VALUE: Record<TaskPriority, number> = { high: 1, medium: 5, low: 9, none: 0 };

function timeToDue(prop: ICAL.Property | null): { due: string | null; hasTime: boolean } {
  if (!prop) return { due: null, hasTime: false };
  const time = prop.getFirstValue() as ICAL.Time | null;
  if (!time) return { due: null, hasTime: false };
  const date = `${String(time.year).padStart(4, '0')}-${pad(time.month)}-${pad(time.day)}`;
  if (time.isDate) return { due: date, hasTime: false };
  if (time.zone?.tzid === 'UTC' || time.zone === ICAL.Timezone.utcTimezone) {
    return { due: time.toJSDate().toISOString(), hasTime: true };
  }
  const tzid = (prop.getParameter('tzid') as string) || '';
  if (tzid) {
    const utc = zonedWallClockToUTC(date, `${pad(time.hour)}:${pad(time.minute)}`, tzid);
    if (utc) return { due: utc.toISOString(), hasTime: true };
  }
  // Floating: the wall clock on this device.
  return { due: time.toJSDate().toISOString(), hasTime: true };
}

function reminderOf(todo: ICAL.Component): number {
  const alarm = todo.getFirstSubcomponent('valarm');
  const trigger = alarm?.getFirstPropertyValue('trigger') as ICAL.Duration | null | undefined;
  if (!trigger || typeof (trigger as ICAL.Duration).toSeconds !== 'function') return 0;
  const seconds = (trigger as ICAL.Duration).toSeconds();
  return seconds < 0 ? Math.round(-seconds / 60) : 0;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object';

/**
 * What `read` returns, or `fallback` when it throws. Another app may store a
 * value ical.js cannot read; the task then goes without that value.
 */
function attempt<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** The record's iCalendar text, wherever the server put it. */
export const icalOfRecord = (record: Record<string, unknown>): string => {
  const raw = isRecord(record.raw) ? record.raw : null;
  return str(record.ical || raw?.ical);
};

/** Whether a stored calendar object is a task. */
export function isTaskRecord(record: unknown): boolean {
  if (!isRecord(record)) return false;
  const type = str(record.componentType || record.component_type).toUpperCase();
  if (type) return type === 'VTODO';
  return /BEGIN:VTODO/i.test(icalOfRecord(record)) && !/BEGIN:VEVENT/i.test(icalOfRecord(record));
}

/** What tells tasks apart: two calendars can hold the same task id. */
export const taskKey = (task: { id: string; calendarId: string }): string =>
  `${task.calendarId}:${task.id}`;

const DAY = 86_400_000;
const YEARS = 2 * 366 * DAY;

/** The first date of a series from today on, or else its last one. */
function nextDueOf(ical: string, due: string, hasTime: boolean, now = new Date()): string | null {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // A day is midnight UTC in the series, and a task may start before it is due.
  const firstDue = Date.parse(due);
  const text = (date: Date) => (hasTime ? date.toISOString() : date.toISOString().slice(0, 10));
  const from = hasTime
    ? today.getTime()
    : Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  if (!(firstDue < from)) return null;
  const between = (start: number, end: number) =>
    (expandRecurringMaster(ical, new Date(start), new Date(end)) || []).map((one) =>
      one.end.getTime(),
    );
  const ahead = between(from - 31 * DAY, from + YEARS).filter((time) => time >= from);
  if (ahead.length) return text(new Date(Math.min(...ahead)));
  const past = between(Math.max(firstDue - 31 * DAY, from - YEARS), from);
  return past.length ? text(new Date(Math.max(...past))) : null;
}

/** A task from what the calendar backend returns, or null when it is not one. */
export function taskFromRecord(record: unknown, calendarId = ''): TaskItem | null {
  if (!isTaskRecord(record)) return null;
  const r = record as Record<string, unknown>;
  const ical = icalOfRecord(r);
  const id = str(r.id || r.uid || r.event_id);
  const fromRecord = (): TaskItem | null => {
    if (!id) return null;
    const dueRaw = str(r.due || r.end_date || r.end || r.dtend || r.start_date || r.start);
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(dueRaw);
    const due = dateOnly ? dueRaw : attempt(() => new Date(dueRaw).toISOString(), null);
    const status = str(r.status || r.task_status).toUpperCase();
    return {
      id,
      uid: str(r.uid || id),
      calendarId: str(r.calendar_id || r.calendarId || calendarId),
      title: str(r.summary || r.title) || 'Untitled task',
      notes: str(r.description),
      due,
      dueHasTime: Boolean(due) && !dateOnly,
      done: status === 'COMPLETED',
      completedAt: str(r.completed || r.completed_at) || null,
      priority: priorityFromIcal(r.priority),
      reminder: 0,
      recurring: false,
      email: null,
      url: str(r.url),
      created: str(r.created_at || r.created) || null,
      ical,
    };
  };
  if (!ical) return fromRecord();

  let todo: ICAL.Component | undefined;
  try {
    const root = new ICAL.Component(ICAL.parse(ical));
    const todos = root.getAllSubcomponents('vtodo');
    todo = todos.find((c) => !c.hasProperty('recurrence-id')) || todos[0];
  } catch {
    return fromRecord();
  }
  if (!todo) return fromRecord();

  // (ical.js keeps property names in lower case)
  const main = todo;
  const text = (name: string) =>
    attempt(() => str(main.getFirstPropertyValue(name.toLowerCase())).trim(), '');
  const instant = (name: string) =>
    attempt(
      () =>
        (main.getFirstPropertyValue(name) as ICAL.Time | null)?.toJSDate().toISOString() ?? null,
      null,
    );
  const { due, hasTime } = attempt(
    () => timeToDue(main.getFirstProperty('due') || main.getFirstProperty('dtstart')),
    { due: null, hasTime: false },
  );
  // ical.js leaves the text of an X- property escaped.
  const xText = (name: string) =>
    text(name).replace(/\\([nN]|[\\,;])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
  const status = text('status').toUpperCase();
  const recurring = todo.hasProperty('rrule');
  const url = text('url');
  // (a link with a bare percent sign is not encoded: it is read as it is)
  const link = url.slice(4);
  const mid = /^mid:/i.test(url)
    ? bareMessageId(attempt(() => decodeURIComponent(link), link))
    : '';
  const email: TaskEmailLink | null =
    mid || text(X_EMAIL.id)
      ? {
          messageId: mid,
          folder: xText(X_EMAIL.folder),
          id: xText(X_EMAIL.id),
          subject: xText(X_EMAIL.subject),
          from: xText(X_EMAIL.from),
        }
      : null;
  return {
    id: id || text('uid'),
    uid: text('uid') || id,
    calendarId: str(r.calendar_id || r.calendarId || calendarId),
    title: text('summary') || 'Untitled task',
    notes: text('description'),
    due,
    dueHasTime: hasTime,
    ...(recurring && due && status !== 'COMPLETED'
      ? { nextDue: attempt(() => nextDueOf(ical, due, hasTime), null) }
      : {}),
    done: status === 'COMPLETED',
    completedAt: instant('completed'),
    priority: priorityFromIcal(text('priority')),
    reminder: attempt(() => reminderOf(main), 0),
    recurring,
    email,
    url: mid ? '' : url,
    created: instant('created'),
    ical,
  };
}

// ---------------------------------------------------------------------------
// Writing

export interface TaskFields {
  title: string;
  notes?: string;
  due?: string | null;
  dueHasTime?: boolean;
  done?: boolean;
  completedAt?: string | null;
  priority?: TaskPriority;
  reminder?: number;
  email?: TaskEmailLink | null;
}

const escapeText = (value: string) =>
  value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

const utcStamp = (date: Date) => date.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

/** The wall clock of an instant in a zone, as an iCalendar local date-time. */
function wallClock(instant: Date, tzid: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ianaZone(tzid),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  return `${get('year')}${get('month')}${get('day')}T${get('hour')}${get('minute')}${get('second')}`;
}

export const newTaskUid = () =>
  `${typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Date.now()}@forwardemail.net`;

/**
 * A VTODO with these fields. With `stored`, the fields are written into the
 * stored object and everything else in it is kept.
 */
export function buildTaskIcal(
  fields: TaskFields,
  options: { uid?: string; stored?: string; timezone?: string; now?: Date } = {},
): string {
  const now = options.now || new Date();
  const uid = options.uid || newTaskUid();
  const tz = options.timezone || detectDeviceTimezone(now);
  const zoned = Boolean(fields.due && fields.dueHasTime && tz && tz !== 'UTC');
  const zoneLines = zoned ? buildVTimezone(tz) : [];
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Forward Email//Webmail//EN',
    'CALSCALE:GREGORIAN',
    ...zoneLines,
    'BEGIN:VTODO',
    `UID:${uid}`,
    `DTSTAMP:${utcStamp(now)}`,
  ];
  if (!options.stored) lines.push(`CREATED:${utcStamp(now)}`);
  lines.push(`SUMMARY:${escapeText(fields.title.trim() || 'Untitled task')}`);
  if (fields.notes?.trim()) lines.push(`DESCRIPTION:${escapeText(fields.notes.trim())}`);
  if (fields.due) {
    if (!fields.dueHasTime) {
      lines.push(`DUE;VALUE=DATE:${fields.due.slice(0, 10).replace(/-/g, '')}`);
    } else {
      const instant = new Date(fields.due);
      lines.push(
        zoneLines.length
          ? `DUE${tzidParam(tz)}:${wallClock(instant, tz)}`
          : `DUE:${utcStamp(instant)}`,
      );
    }
  }
  if (fields.done) {
    lines.push('STATUS:COMPLETED', 'PERCENT-COMPLETE:100');
    lines.push(`COMPLETED:${utcStamp(fields.completedAt ? new Date(fields.completedAt) : now)}`);
  } else {
    lines.push('STATUS:NEEDS-ACTION');
  }
  const priority = PRIORITY_VALUE[fields.priority || 'none'];
  if (priority) lines.push(`PRIORITY:${priority}`);
  const email = fields.email;
  if (email) {
    if (email.messageId)
      lines.push(`URL:mid:${encodeURIComponent(bareMessageId(email.messageId))}`);
    if (email.folder) lines.push(`${X_EMAIL.folder}:${escapeText(email.folder)}`);
    if (email.id) lines.push(`${X_EMAIL.id}:${escapeText(email.id)}`);
    if (email.subject) lines.push(`${X_EMAIL.subject}:${escapeText(email.subject.slice(0, 300))}`);
    if (email.from) lines.push(`${X_EMAIL.from}:${escapeText(email.from.slice(0, 200))}`);
  }
  if (fields.reminder && fields.reminder > 0 && fields.due) {
    lines.push(
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${escapeText(fields.title.trim() || 'Task reminder')}`,
      `TRIGGER;RELATED=END:-PT${Math.round(fields.reminder)}M`,
      'END:VALARM',
    );
  }
  lines.push('END:VTODO', 'END:VCALENDAR');
  const built = lines.join('\r\n');
  if (!options.stored) return built;
  // The email link is decided only when the edit sets one: an edit from a
  // form that never showed it does not drop it.
  return mergeEditedIcal(options.stored, built, {
    only: TASK_EDIT_FIELDS,
    also: email ? EMAIL_FIELDS : [],
    alarms: true,
  });
}

/** The ICS a task has once only its done state changed. */
export function completionIcal(task: TaskItem, done: boolean, now = new Date()): string {
  const built = buildTaskIcal(
    { title: task.title, done, completedAt: done ? now.toISOString() : null },
    { uid: task.uid, now },
  );
  return task.ical
    ? mergeEditedIcal(task.ical, built, { only: ['STATUS', 'PERCENT-COMPLETE', 'COMPLETED'] })
    : built;
}
