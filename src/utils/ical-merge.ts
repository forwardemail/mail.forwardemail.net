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

import { zoneOffsetMinutes } from './ical-datetime';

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
export function colonOf(line: string): number {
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

/**
 * A date or date-time value as stored: `wall` is its wall-clock fields read
 * as if they were UTC, so two values in the same zone subtract as the clock
 * on the wall does, across a change to or from summer time too.
 */
interface When {
  date: boolean;
  utc: boolean;
  /** The zone name, without quotes. Empty for a date, UTC or a floating time. */
  tzid: string;
  /** The TZID parameter as written, quotes and all, to write it back the same. */
  tzParam: string;
  wall: number;
}

const WHEN_RE = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/i;

function paramsOf(line: string): string[] {
  const colon = colonOf(line);
  const head = colon === -1 ? line : line.slice(0, colon);
  const out: string[] = [];
  let quoted = false;
  let part = '';
  for (const char of head) {
    if (char === '"') quoted = !quoted;
    if (char === ';' && !quoted) {
      out.push(part);
      part = '';
    } else part += char;
  }
  out.push(part);
  return out.slice(1);
}

function whenOf(params: string[], value: string): When | null {
  const m = WHEN_RE.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, sec, z] = m;
  const date = h === undefined;
  const utc = Boolean(z);
  const tzParam = date || utc ? '' : params.find((p) => /^TZID=/i.test(p)) || '';
  return {
    date,
    utc,
    tzParam,
    tzid: tzParam.slice(5).replace(/^"|"$/g, ''),
    wall: Date.UTC(+y, +mo - 1, +d, +(h || 0), +(mi || 0), +(sec || 0)),
  };
}

const whenOfLine = (line: string | null | undefined): When | null =>
  line ? whenOf(paramsOf(line), valueOf(line)) : null;

const sameForm = (a: When, b: When) => a.date === b.date && a.utc === b.utc && a.tzid === b.tzid;

/** The instant a value names, or null for a date, which names a day and not an instant. */
function instantOf(w: When): number | null {
  if (w.date) return null;
  if (w.utc) return w.wall;
  if (w.tzid) {
    // Twice, so a time near a change to or from summer time settles.
    let offset = zoneOffsetMinutes(w.tzid, new Date(w.wall));
    if (offset !== null) {
      offset = zoneOffsetMinutes(w.tzid, new Date(w.wall - offset * 60000)) ?? offset;
      return w.wall - offset * 60000;
    }
  }
  // Floating: the same clock time wherever the reader is; this device's.
  const f = new Date(w.wall);
  return new Date(
    f.getUTCFullYear(),
    f.getUTCMonth(),
    f.getUTCDate(),
    f.getUTCHours(),
    f.getUTCMinutes(),
    f.getUTCSeconds(),
  ).getTime();
}

/** The wall-clock of `w` as read in the zone of `zone`. */
function wallIn(w: When, zone: When): number {
  if (w.date || zone.date) return w.wall;
  if (w.utc === zone.utc && w.tzid === zone.tzid) return w.wall;
  const at = instantOf(w);
  if (at === null) return w.wall;
  if (zone.utc) return at;
  if (zone.tzid) {
    const offset = zoneOffsetMinutes(zone.tzid, new Date(at));
    if (offset !== null) return at + offset * 60000;
  }
  const d = new Date(at);
  return Date.UTC(
    d.getFullYear(),
    d.getMonth(),
    d.getDate(),
    d.getHours(),
    d.getMinutes(),
    d.getSeconds(),
  );
}

const pad = (n: number, size = 2) => String(n).padStart(size, '0');

/** A wall-clock written the way `form` is: its parameters and its value. */
function inForm(wall: number, form: When): { params: string; value: string } {
  const d = new Date(wall);
  const day = `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  if (form.date) return { params: ';VALUE=DATE', value: day };
  const time = `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return {
    params: form.tzParam ? `;${form.tzParam}` : '',
    value: `${day}${time}${form.utc ? 'Z' : ''}`,
  };
}

/**
 * A line of dates (EXDATE, RDATE, RECURRENCE-ID, DTSTART...) with each value
 * read in the zone of `from`, moved by `delta` and written the way `to` is.
 * Other parameters (RANGE, for one) stay. A line that cannot be read, or a
 * list of periods, is kept as it was.
 */
function movedLine(line: string, from: When, to: When, delta: number): string {
  const params = paramsOf(line);
  if (params.some((p) => /^VALUE=PERIOD$/i.test(p))) return line;
  const values = valueOf(line).split(',');
  const out: Array<{ params: string; value: string }> = [];
  for (const value of values) {
    const w = whenOf(params, value);
    if (!w) return line;
    out.push(inForm(wallIn(w, from) + delta, to));
  }
  const colon = colonOf(line);
  const name = (colon === -1 ? line : line.slice(0, colon)).split(';')[0];
  const kept = params.filter((p) => !/^(TZID|VALUE)=/i.test(p)).map((p) => `;${p}`);
  return `${name}${kept.join('')}${out[0].params}:${out.map((o) => o.value).join(',')}`;
}

/** The stored line when the new one says the same thing, so its spelling stays. */
const sameOr = (stored: string | undefined, next: string) =>
  stored !== undefined && whenEqual(stored, next) ? stored : next;

function whenEqual(a: string, b: string): boolean {
  const x = whenOfLine(a);
  const y = whenOfLine(b);
  return Boolean(x && y && sameForm(x, y) && x.wall === y.wall);
}

export interface MergeOptions {
  /**
   * The only properties this edit decides, when it is narrower than the
   * form: ticking a task off decides its status and nothing else. Alarms
   * and attendees are then left as stored.
   */
  only?: string[];
  /**
   * Properties this edit decides on top of the usual ones, without
   * narrowing it the way `only` does: the Tasks page also sets the
   * priority and the email a task came from.
   */
  also?: string[];
  /** With `only`: the edit decides the first alarm as well, as a full edit does. */
  alarms?: boolean;
  /**
   * The attendees the form opened with. Someone is removed only if they
   * were in this list and are not in the edit, so an attendee the form
   * never showed is kept.
   */
  attendeesBefore?: string[];
  /**
   * For a whole recurring series: what the form would have written had
   * nothing been changed. The form opens on one occurrence and shows that
   * occurrence's date, so its start is not the series start; what the user
   * changed is the difference between this and `edited`, and only that
   * difference is applied to the series start. Without it the series start
   * is taken as what the form opened with.
   */
  opened?: string;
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
    [
      ...(options.only || (from.name === 'VTODO' ? TASK_FIELDS : EVENT_FIELDS)),
      ...(options.also || []),
    ].map((n) => n.toUpperCase()),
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

  // A recurring series moves by what the user changed, and its exception
  // dates and edited occurrences move with it. Left where they were, they
  // no longer name an occurrence: a removed occurrence comes back, and an
  // edited one shows next to the occurrence it replaced (RFC 5545 sections
  // 3.8.4.4 and 3.8.5.1, which also want them the same type as DTSTART).
  const recurring = props(into, 'RRULE').length > 0 || props(into, 'RDATE').length > 0;
  const startNow = decided.has('DTSTART') ? result.get('DTSTART') : null;
  const storedStart = props(into, 'DTSTART')[0];
  if (!narrow && recurring && startNow && storedStart) {
    const openedCal = options.opened ? parse(options.opened) : null;
    const openedMain = openedCal ? children(openedCal, from.name)[0] : undefined;
    const shown = whenOfLine(openedMain ? props(openedMain, 'DTSTART')[0] : storedStart);
    const now = whenOfLine(startNow);
    const was = whenOfLine(storedStart);
    // Nothing about when it happens was touched (only a title, a place, a
    // note): the stored times stay exactly as they are. Written in the form's
    // zone, a series kept in UTC became one in this device's zone, whose
    // occurrences across a change to or from summer time land an hour off,
    // and the sequence said it had moved.
    const sameWhen = (a: When | null, b: When | null) =>
      a === b || Boolean(a && b && sameForm(a, b) && a.wall === b.wall);
    const untouched =
      openedMain &&
      sameWhen(whenOfLine(props(openedMain, 'DTSTART')[0]), whenOfLine(startNow)) &&
      ['DTEND', 'DUE'].every((name) =>
        sameWhen(
          whenOfLine(props(openedMain, name)[0]),
          whenOfLine(decided.has(name) ? result.get(name) : null),
        ),
      );
    if (untouched) {
      for (const name of ['DTSTART', 'DTEND', 'DUE', 'DURATION']) {
        if (decided.has(name)) result.set(name, props(into, name)[0] ?? null);
      }
    } else if (shown && now && was) {
      const delta = now.wall - shown.wall;
      const start = inForm(wallIn(was, shown) + delta, now);
      const startLine = sameOr(storedStart, `DTSTART${start.params}:${start.value}`);
      result.set('DTSTART', startLine);
      // The length of an occurrence, before and after: an edited occurrence
      // that had the series' length gets its new one.
      const lengthOf = (c: Component, startLine?: string) => {
        const a = whenOfLine(startLine ?? props(c, 'DTSTART')[0]);
        const b = whenOfLine(props(c, 'DTEND')[0] ?? props(c, 'DUE')[0]);
        return a && b ? b.wall - a.wall : null;
      };
      const lengthBefore = lengthOf(into);
      const endEdited = whenOfLine(result.get('DTEND') ?? result.get('DUE'));
      const newStartWall = whenOfLine(startLine)!.wall;
      for (const name of ['DTEND', 'DUE']) {
        const endNow = decided.has(name) ? result.get(name) : null;
        const end = whenOfLine(endNow);
        if (!endNow || !end) continue;
        // Like the start, the end moves by what the user did to it. A form
        // that cannot show the stored length (a task has one time, so its
        // due time is its start) then leaves that length alone.
        const endShown = openedMain ? whenOfLine(props(openedMain, name)[0]) : null;
        const endStored = whenOfLine(props(into, name)[0]);
        // A series stored without a length keeps none, unless the user gave
        // it one: the form has to show some end time.
        const hasLength = ['DTEND', 'DUE', 'DURATION'].some((n) => props(into, n).length > 0);
        if (!hasLength && endShown && end.wall - endShown.wall === delta) {
          result.set(name, null);
          continue;
        }
        const moved =
          endShown && endStored ? wallIn(endStored, endShown) + (end.wall - endShown.wall) : null;
        // Without that, or where it would end before it starts, the end
        // keeps the length the form gave the occurrence.
        const wall =
          moved !== null && moved >= newStartWall ? moved : newStartWall + (end.wall - now.wall);
        const at = inForm(wall, end);
        result.set(name, sameOr(props(into, name)[0], `${name}${at.params}:${at.value}`));
      }
      const endAfter = whenOfLine(result.get('DTEND') ?? result.get('DUE'));
      const lengthAfter = endAfter ? endAfter.wall - newStartWall : null;
      if (delta !== 0 || !sameForm(was, now)) {
        into.items = into.items.map((item) =>
          typeof item === 'string' && (nameOf(item) === 'EXDATE' || nameOf(item) === 'RDATE')
            ? movedLine(item, shown, now, delta)
            : item,
        );
        const uid = valueOf(props(into, 'UID')[0] || '');
        for (const other of children(base, into.name)) {
          const rid = props(other, 'RECURRENCE-ID')[0];
          if (!rid || valueOf(props(other, 'UID')[0] || '') !== uid) continue;
          const ridWhen = whenOfLine(rid);
          const otherStart = whenOfLine(props(other, 'DTSTART')[0]);
          // An occurrence the user left at its time moves with the series;
          // one they moved stays where they put it.
          const unmoved =
            ridWhen && otherStart && wallIn(otherStart, shown) === wallIn(ridWhen, shown);
          const seriesLength =
            lengthBefore !== null && lengthAfter !== null && lengthOf(other) === lengthBefore;
          const newStart = unmoved
            ? movedLine(props(other, 'DTSTART')[0], shown, now, delta)
            : null;
          other.items = other.items.map((item) => {
            if (typeof item !== 'string') return item;
            const name = nameOf(item);
            if (name === 'RECURRENCE-ID') return movedLine(item, shown, now, delta);
            if (!unmoved || !newStart) return item;
            if (name === 'DTSTART') return newStart;
            if (name !== 'DTEND' && name !== 'DUE') return item;
            if (!seriesLength || !endEdited) return movedLine(item, shown, now, delta);
            const at = inForm(whenOfLine(newStart)!.wall + lengthAfter!, endEdited);
            return `${name}${at.params}:${at.value}`;
          });
        }
      }
    }
  }

  // A task that does not repeat. The task form has one date and time, which
  // it writes as both the start and the due time, so the stored dates move by
  // what the user did to that one value and otherwise stay. Taken as they
  // came, a task due Friday became due at its Monday start, a task with only
  // a due date got a start, and a due date without a time got one.
  if (!narrow && !recurring && from.name === 'VTODO' && options.opened) {
    const openedCal = parse(options.opened);
    const openedMain = openedCal ? children(openedCal, 'VTODO')[0] : undefined;
    const shown = whenOfLine(openedMain ? props(openedMain, 'DTSTART')[0] : undefined);
    const now = whenOfLine(result.get('DTSTART'));
    const storedStart = props(into, 'DTSTART')[0];
    const storedDue = props(into, 'DUE')[0];
    // (no date now: the user took it away, and the form's answer stands)
    if (shown && now && (storedStart || storedDue)) {
      const delta = now.wall - shown.wall;
      // A stored date without a time stays one while the form has no time
      const noTime = now.wall % 86_400_000 === 0;
      const moved = (line: string, name: string) => {
        const w = whenOfLine(line);
        if (!w) return line;
        const at = inForm(wallIn(w, shown) + delta, w.date && noTime ? w : now);
        return sameOr(line, `${name}${at.params}:${at.value}`);
      };
      if (storedStart) result.set('DTSTART', moved(storedStart, 'DTSTART'));
      // The form showed the due date as the task's date
      else result.set('DTSTART', null);
      if (storedDue) result.set('DUE', moved(storedDue, 'DUE'));
    }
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
  const alarmChanged = (!narrow || options.alarms === true) && minutesBefore(editedAlarm) !== shown;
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
