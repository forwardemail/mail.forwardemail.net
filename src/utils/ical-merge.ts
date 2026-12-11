/**
 * Saving an edited event or task without losing what the form does not show.
 *
 * The edit form holds a handful of fields. The stored object may hold far
 * more: an organizer, each attendee's answer, categories, exception dates,
 * edited occurrences, extra alarms and whatever another app added. So an
 * edit is written into the stored object, and only the lines the form
 * decides are replaced. The UID is never one of them (RFC 4791 section
 * 4.1: it identifies the object on the server).
 */

interface Component {
  name: string;
  /** Property lines and nested components, in the order they were stored. */
  items: Array<string | Component>;
}

/** The logical lines of an iCalendar text, with folded lines joined. */
export function unfoldLines(text: string): string[] {
  const out: string[] = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) out[out.length - 1] += line.slice(1);
    else if (line) out.push(line);
  }
  return out;
}

const encoder = new TextEncoder();

/** One line folded at 75 octets (RFC 5545 section 3.1), never inside a character. */
export function foldLine(line: string): string {
  if (encoder.encode(line).length <= 75) return line;
  const parts: string[] = [];
  let part = '';
  let size = 0;
  for (const char of line) {
    const width = encoder.encode(char).length;
    // Later parts start with the space that marks them, so hold one less.
    if (size + width > (parts.length ? 74 : 75)) {
      parts.push(part);
      part = '';
      size = 0;
    }
    part += char;
    size += width;
  }
  parts.push(part);
  return parts.join('\r\n ');
}

/** Where the name and parameters end: the first colon outside quotes. */
function colonOf(line: string): number {
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ':' && !quoted) return i;
  }
  return -1;
}

const nameOf = (line: string): string => {
  const colon = colonOf(line);
  const head = colon === -1 ? line : line.slice(0, colon);
  return head.split(';')[0].toUpperCase();
};

const valueOf = (line: string): string => {
  const colon = colonOf(line);
  return colon === -1 ? '' : line.slice(colon + 1);
};

function parse(text: string): Component | null {
  const root: Component = { name: '', items: [] };
  const open: Component[] = [root];
  for (const line of unfoldLines(text)) {
    const upper = line.toUpperCase();
    const top = open[open.length - 1];
    if (upper.startsWith('BEGIN:')) {
      const child: Component = { name: upper.slice(6).trim(), items: [] };
      top.items.push(child);
      open.push(child);
    } else if (upper.startsWith('END:')) {
      if (open.length === 1 || top.name !== upper.slice(4).trim()) return null;
      open.pop();
    } else {
      top.items.push(line);
    }
  }
  if (open.length !== 1) return null;
  const calendar = root.items.find(
    (item): item is Component => typeof item !== 'string' && item.name === 'VCALENDAR',
  );
  return calendar || null;
}

function write(component: Component, out: string[]): void {
  out.push(`BEGIN:${component.name}`);
  for (const item of component.items) {
    if (typeof item === 'string') out.push(foldLine(item));
    else write(item, out);
  }
  out.push(`END:${component.name}`);
}

const children = (component: Component, name?: string): Component[] =>
  component.items.filter(
    (item): item is Component => typeof item !== 'string' && (!name || item.name === name),
  );

const props = (component: Component, name: string): string[] =>
  component.items.filter(
    (item): item is string => typeof item === 'string' && nameOf(item) === name,
  );

const isMain = (component: Component) => component.name === 'VEVENT' || component.name === 'VTODO';

/** The address of an ATTENDEE line, lower case and without `mailto:`. */
const attendeeOf = (line: string): string =>
  valueOf(line)
    .trim()
    .replace(/^mailto:/i, '')
    .toLowerCase();

/**
 * Minutes before the event that an alarm rings, or 0 when its trigger is
 * anything else (a set time, or after the start). This is the number the
 * form shows for the first alarm.
 */
function minutesBefore(alarm: Component | undefined): number {
  const trigger = alarm ? props(alarm, 'TRIGGER')[0] : undefined;
  const match = /^-P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:\d+S)?)?$/i.exec(
    valueOf(trigger || '').trim(),
  );
  if (!match) return 0;
  const [, weeks, days, hours, minutes] = match;
  return (
    Number(weeks || 0) * 10080 +
    Number(days || 0) * 1440 +
    Number(hours || 0) * 60 +
    Number(minutes || 0)
  );
}

/** What the form decides for an event, and for a task. */
const EVENT_FIELDS = [
  'SUMMARY',
  'DESCRIPTION',
  'LOCATION',
  'URL',
  'DTSTART',
  'DTEND',
  'DURATION',
  'RRULE',
];
const TASK_FIELDS = [
  'SUMMARY',
  'DESCRIPTION',
  'LOCATION',
  'URL',
  'DTSTART',
  'DUE',
  'DURATION',
  'STATUS',
  'PERCENT-COMPLETE',
  'COMPLETED',
];

/** A change to any of these is one other people's calendars must notice. */
const RESCHEDULES = ['DTSTART', 'DTEND', 'DUE', 'DURATION', 'RRULE', 'LOCATION'];

/** Time and place are compared with their parameters: a TZID is part of the time. */
const WHOLE_LINE = new Set(['DTSTART', 'DTEND', 'DUE']);

export interface MergeOptions {
  /**
   * The only properties this edit decides, when it is narrower than the
   * form: ticking a task off decides its status and nothing else. Alarms
   * and attendees are then left as stored.
   */
  only?: string[];
  /**
   * The attendees the form opened with. Someone is removed only if they
   * were in this list and are not in the edit, so an attendee the form
   * never showed is kept.
   */
  attendeesBefore?: string[];
}

/**
 * The stored object with an edit written into it.
 *
 * `edited` is what the form produced on its own: one VEVENT or VTODO with
 * the fields it holds. The answer is `stored` with those fields replaced in
 * its main component (the one without a RECURRENCE-ID). Everything else is
 * kept as it was. When `stored` cannot be read, or holds no component of
 * the same kind, the answer is `edited`.
 */
export function mergeEditedIcal(stored: string, edited: string, options: MergeOptions = {}) {
  const base = parse(stored);
  const edit = parse(edited);
  const from = edit ? children(edit).find(isMain) : undefined;
  const into = from
    ? children(base || { name: '', items: [] }, from.name).find(
        (c) => !props(c, 'RECURRENCE-ID').length,
      )
    : undefined;
  if (!base || !from || !into) return edited;

  const narrow = Boolean(options.only);
  const decided = new Set(
    (options.only || (from.name === 'VTODO' ? TASK_FIELDS : EVENT_FIELDS)).map((n) =>
      n.toUpperCase(),
    ),
  );

  // The line each decided property ends up with: the stored line when the
  // edit says the same thing, so its parameters and spelling stay as they
  // were, and otherwise the edited one. Null when the edit has none.
  const result = new Map<string, string | null>();
  for (const name of decided) {
    const was = props(into, name)[0];
    const now = props(from, name)[0];
    if (now === undefined) result.set(name, null);
    else if (was !== undefined && !WHOLE_LINE.has(name) && valueOf(was) === valueOf(now)) {
      result.set(name, was);
    } else result.set(name, now);
  }
  const changed = (name: string) =>
    decided.has(name) && (result.get(name) ?? null) !== (props(into, name)[0] ?? null);

  const stamp = valueOf(props(from, 'DTSTAMP')[0] || '');
  const sequence = Number(valueOf(props(into, 'SEQUENCE')[0] || '')) || 0;
  const computed = new Map<string, string | null>([
    ['DTSTAMP', stamp ? `DTSTAMP:${stamp}` : null],
    ['LAST-MODIFIED', stamp ? `LAST-MODIFIED:${stamp}` : null],
    // RFC 5545 section 3.8.7.4: the count goes up when the time or place moves.
    ['SEQUENCE', RESCHEDULES.some(changed) ? `SEQUENCE:${sequence + 1}` : null],
  ]);

  // Attendees: keep each stored line (it carries the person's answer), drop
  // the ones the user removed, add the ones the user added.
  const editedPeople = narrow ? [] : props(from, 'ATTENDEE');
  const stillListed = new Set(editedPeople.map(attendeeOf));
  const removed = new Set(
    narrow
      ? []
      : (options.attendeesBefore || [])
          .map((a) => a.trim().toLowerCase())
          .filter((a) => a && !stillListed.has(a)),
  );
  const storedPeople = new Set(props(into, 'ATTENDEE').map(attendeeOf));
  const added = editedPeople.filter((line) => !storedPeople.has(attendeeOf(line)));

  // Alarms: the form shows the first one as minutes before. If that number
  // is unchanged every alarm is kept. If it changed, the first alarm is the
  // one replaced, unless the form could not show it, and then it is kept
  // and the new one added.
  const storedAlarms = children(into, 'VALARM');
  const editedAlarm = children(from, 'VALARM')[0];
  const shown = minutesBefore(storedAlarms[0]);
  const alarmChanged = !narrow && minutesBefore(editedAlarm) !== shown;
  const replaced = alarmChanged && shown > 0 ? storedAlarms[0] : null;

  const items: Array<string | Component> = [];
  const written = new Set<string>();
  for (const item of into.items) {
    if (typeof item !== 'string') {
      if (item === replaced) {
        if (editedAlarm) items.push(editedAlarm);
      } else items.push(item);
      continue;
    }
    const name = nameOf(item);
    const next = decided.has(name) ? result : computed.has(name) ? computed : null;
    if (next) {
      // A computed line with nothing new to say stays as stored.
      const line = next.get(name) ?? (next === computed ? item : null);
      if (!written.has(name) && line) items.push(line);
      written.add(name);
    } else if (name === 'ATTENDEE' && removed.has(attendeeOf(item))) {
      continue;
    } else if (name === 'X-ALT-DESC' && changed('DESCRIPTION')) {
      // A rich text copy of the old description would now disagree with it.
      continue;
    } else {
      items.push(item);
    }
  }

  // What the stored component did not have goes after its last property.
  const fresh: string[] = [];
  for (const next of [result, computed]) {
    for (const [name, line] of next) if (line && !written.has(name)) fresh.push(line);
  }
  fresh.push(...added);
  const firstChild = items.findIndex((item) => typeof item !== 'string');
  items.splice(firstChild === -1 ? items.length : firstChild, 0, ...fresh);
  if (alarmChanged && !replaced && editedAlarm) items.push(editedAlarm);
  into.items = items;

  // A zone the edit names needs its definition in the same object.
  const known = new Set(children(base, 'VTIMEZONE').map((z) => valueOf(props(z, 'TZID')[0] || '')));
  const zones = children(edit!, 'VTIMEZONE').filter(
    (z) => !known.has(valueOf(props(z, 'TZID')[0] || '')),
  );
  if (zones.length) {
    const firstMain = base.items.findIndex((item) => typeof item !== 'string' && isMain(item));
    base.items.splice(firstMain === -1 ? base.items.length : firstMain, 0, ...zones);
  }

  const out: string[] = [];
  write(base, out);
  return `${out.join('\r\n')}\r\n`;
}

/** The addresses of the attendees of the main event, as the form lists them. */
export function attendeesOfIcal(ical: string): string[] {
  const calendar = parse(ical);
  const mains = calendar ? children(calendar).filter(isMain) : [];
  const main = mains.find((c) => !props(c, 'RECURRENCE-ID').length) || mains[0];
  if (!main) return [];
  return [...new Set(props(main, 'ATTENDEE').map(attendeeOf).filter(Boolean))];
}

/** The text without a METHOD line: a stored object must not have one (RFC 4791 section 4.1). */
export const withoutMethod = (ical: string): string =>
  ical.replace(/^METHOD[;:][^\r\n]*(\r?\n|$)/im, '');
