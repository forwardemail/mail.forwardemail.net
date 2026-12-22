/**
 * Forward Email — Recurrence
 *
 * Expands recurring VEVENTs (and VTODOs) on the client so the calendar
 * grid shows every occurrence, not just the master. The backend stores
 * the master + overrides as a single ICS blob with multiple VEVENT
 * subcomponents (one master with RRULE, N overrides identified by
 * RECURRENCE-ID), and returns the raw ICS to the client. This module
 * parses that ICS, fans out instances via rrule.js, applies EXDATEs and
 * RECURRENCE-ID overrides, and returns concrete event records ready to
 * render. It also exposes write-side helpers that build RRULE lines and
 * mutate a master's ICS to add EXDATEs or RECURRENCE-ID overrides.
 *
 * Caveats:
 *   - Window-bounded: callers must supply a [windowStart, windowEnd]
 *     range. We never expand an unbounded RRULE for all eternity.
 *   - rrule.js gives each occurrence of a zoned or floating series back
 *     with its UTC fields set to the wall-clock on this device (10:00 in
 *     Berlin comes back as 10:00Z in Berlin and 04:00Z in New York).
 *     expandRecurringMaster turns those into real instants; a series in
 *     UTC or of whole days comes back as it is. Zone names are resolved
 *     with the runtime's own zone data (Intl), not the VTIMEZONE.
 *   - "This and following" series splits aren't implemented here.
 *   - Set `localStorage['debug:recurrence'] = '1'` to log expansion
 *     timing and override merging.
 */

import { rrulestr, type RRule, type RRuleSet } from 'rrule';
import { tzidParam, zoneOffsetMinutes } from './ical-datetime';
import { colonOf, mergeEditedIcal } from './ical-merge';
import { i18n } from './i18n';

const debug = (...args: unknown[]) => {
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('debug:recurrence') === '1') {
      console.info('[recurrence]', ...args);
    }
  } catch {
    /* ignore */
  }
};

export interface RecurrenceMaster {
  uid: string;
  dtstart: Date;
  dtend: Date | null;
  durationMs: number;
  rruleText: string; // full set: DTSTART:... \n RRULE:... \n EXDATE:... lines
  hasRrule: boolean;
}

export interface RecurrenceOverride {
  uid: string;
  recurrenceId: Date; // the original occurrence this override replaces
  dtstart: Date;
  dtend: Date | null;
  rawProps: Record<string, string>;
}

export interface ExpandedInstance {
  id: string; // `${masterUid}::${occurrenceISO}` — unique per occurrence
  masterUid: string;
  occurrence: Date; // original occurrence anchor (used to match overrides)
  start: Date;
  end: Date;
  isOverride: boolean;
  /**
   * Whole days, with `start` and `end` at UTC midnight (`end` exclusive).
   * Their calendar dates are the UTC ones, whatever zone the device is in.
   */
  allDay: boolean;
  // What an edited occurrence says about itself. An override is a whole
  // event of its own, so a property it leaves out is empty, not inherited.
  overrideFields?: { title?: string; description: string; location: string; url: string };
}

// ── ICS parsing ────────────────────────────────────────────────────────────
//
// Lightweight regex-based parser. We only need a handful of properties
// (UID, SUMMARY, DTSTART, DTEND, DUE, RRULE, EXDATE, RECURRENCE-ID) and
// don't want to add ical.js (~150KB) to the client just for this. The
// ICS format unfolds with leading whitespace continuation lines per
// RFC 5545 §3.1; we handle that explicitly before splitting.

function unfoldIcs(ical: string): string[] {
  // Per RFC 5545: lines that begin with whitespace are continuations.
  return ical
    .replace(/\r\n[ \t]/g, '')
    .replace(/\n[ \t]/g, '')
    .split(/\r?\n/)
    .filter(Boolean);
}

interface VComponent {
  kind: 'VEVENT' | 'VTODO';
  lines: string[];
}

function extractVComponents(ical: string): VComponent[] {
  const lines = unfoldIcs(ical);
  const comps: VComponent[] = [];
  let active: VComponent | null = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      active = { kind: 'VEVENT', lines: [] };
      continue;
    }
    if (line === 'BEGIN:VTODO') {
      active = { kind: 'VTODO', lines: [] };
      continue;
    }
    if (line === 'END:VEVENT' || line === 'END:VTODO') {
      if (active) comps.push(active);
      active = null;
      continue;
    }
    if (active) active.lines.push(line);
  }
  return comps;
}

function findProp(lines: string[], propName: string): string | undefined {
  const upper = propName.toUpperCase();
  return lines.find((l) => {
    const colon = colonOf(l);
    const semi = l.indexOf(';');
    const nameEnd = semi !== -1 && semi < colon ? semi : colon;
    if (nameEnd === -1) return false;
    return l.slice(0, nameEnd).toUpperCase() === upper;
  });
}

function findAllProps(lines: string[], propName: string): string[] {
  const upper = propName.toUpperCase();
  return lines.filter((l) => {
    const colon = colonOf(l);
    const semi = l.indexOf(';');
    const nameEnd = semi !== -1 && semi < colon ? semi : colon;
    if (nameEnd === -1) return false;
    return l.slice(0, nameEnd).toUpperCase() === upper;
  });
}

function getPropValue(line: string | undefined): string {
  if (!line) return '';
  const colon = colonOf(line);
  return colon === -1 ? '' : line.slice(colon + 1);
}

function unescapeIcsText(val: string): string {
  return (val || '').replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));
}

// Properties of one component only, not of an alarm nested inside it
function ownProps(lines: string[]): string[] {
  const out: string[] = [];
  let depth = 0;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper.startsWith('BEGIN:')) depth++;
    else if (upper.startsWith('END:')) depth--;
    else if (depth === 0) out.push(line);
  }
  return out;
}

const TZID_PARAM = /;TZID=("[^"]*"|[^;:]+)/i;

/** The zone a TZID parameter names, or '' when the line has none. */
function tzidOf(line: string): string {
  const colon = colonOf(line);
  const head = colon === -1 ? line : line.slice(0, colon);
  const match = TZID_PARAM.exec(head);
  return match ? match[1].replace(/^"|"$/g, '') : '';
}

/** A line without its TZID, its value as it was. */
function withoutZone(line: string): string {
  const colon = colonOf(line);
  return colon === -1 ? line : line.slice(0, colon).replace(TZID_PARAM, '') + line.slice(colon);
}

/**
 * The instant a wall-clock in `tzid` names, or null when the runtime does
 * not know the zone. Worked out twice so a time near a change to or from
 * summer time settles.
 */
function zonedInstant(tzid: string, wall: number): Date | null {
  const first = zoneOffsetMinutes(tzid, new Date(wall));
  if (first === null) return null;
  const second = zoneOffsetMinutes(tzid, new Date(wall - first * 60000)) ?? first;
  return new Date(wall - second * 60000);
}

// Parse a CalDAV date or datetime value (local floating, UTC, or
// TZID-anchored) into a JS Date. A TZID time is read in that zone; a zone
// the runtime does not know is read as this device's, as a floating time is.
export function parseIcalDate(line: string | undefined): Date | null {
  if (!line) return null;
  const value = getPropValue(line);
  if (!value) return null;
  // YYYYMMDDTHHMMSS or YYYYMMDDTHHMMSSZ or YYYYMMDD
  const m = value.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/);
  if (!m) {
    // Fallback to standard parsing
    const d = new Date(value);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  const [, yy, mm, dd, hh, mi, ss, z] = m;
  const year = Number(yy);
  const month = Number(mm) - 1;
  const day = Number(dd);
  // A whole day is UTC midnight here, as the series' days are once expanded
  // (see toRruleDtstartLine). Read as this device's midnight, an edited day
  // of an all-day series matched no day of it outside UTC and was dropped.
  if (hh === undefined) return new Date(Date.UTC(year, month, day));
  const hour = Number(hh);
  const min = Number(mi);
  const sec = Number(ss);
  if (z === 'Z') return new Date(Date.UTC(year, month, day, hour, min, sec));
  const tzid = tzidOf(line);
  if (tzid) {
    const zoned = zonedInstant(tzid, Date.UTC(year, month, day, hour, min, sec));
    if (zoned) return zoned;
  }
  return new Date(year, month, day, hour, min, sec);
}

/** The length a component's own DURATION gives (RFC 5545 3.3.6), or null. */
function durationOf(lines: string[]): number | null {
  const m = /^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(
    getPropValue(findProp(ownProps(lines), 'DURATION')).trim(),
  );
  if (!m) return null;
  const [weeks, days, hours, minutes, seconds] = m.slice(1).map((n) => Number(n || 0));
  return ((((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/** An instant as the wall-clock in `tzid`, written into the UTC fields of a Date. */
function wallIn(tzid: string, at: Date): Date | null {
  const offset = zoneOffsetMinutes(tzid, at);
  return offset === null ? null : new Date(at.getTime() + offset * 60000);
}

/** A wall-clock in the UTC fields of a Date, as an iCalendar value without a zone. */
const icsWall = (wall: Date) => wall.toISOString().replace(/[-:]/g, '').slice(0, 15);

/**
 * An EXDATE or RDATE line of a series in `tzid`, with its values as that
 * zone's wall-clock and no zone of its own. A value without a zone is taken
 * as already in the series' zone, which is what the servers that write them
 * mean.
 */
function floatingIn(tzid: string, line: string): string {
  const colon = colonOf(line);
  if (colon === -1 || /;VALUE=PERIOD/i.test(line.slice(0, colon))) return line;
  const head = line.slice(0, colon).replace(TZID_PARAM, '');
  const lineZone = tzidOf(line);
  const values = getPropValue(line)
    .split(',')
    .map((raw) => {
      const value = raw.trim();
      const m = value.match(/^(\d{8}T\d{6})(Z?)$/);
      if (!m) return value;
      if (!m[2] && (!lineZone || lineZone === tzid)) return m[1];
      const at = parseIcalDate(`X${lineZone && !m[2] ? tzidParam(lineZone) : ''}:${value}`);
      const wall = at && wallIn(tzid, at);
      return wall ? icsWall(wall) : m[1];
    });
  return `${head}:${values.join(',')}`;
}

/**
 * rrule.js ignores `DTSTART;VALUE=DATE` and then uses parse-time as its
 * recurrence anchor. Imported all-day series consequently materialize on the
 * current day, regardless of their real anniversary date. Normalise RFC 5545
 * date-only DTSTART values to an explicit UTC midnight datetime before passing
 * them to rrule.js, while retaining the original ICS for storage and display.
 */
function toRruleDtstartLine(line: string): string {
  const value = getPropValue(line);
  if (!/^\d{8}$/.test(value)) return line;
  return `DTSTART:${value}T000000Z`;
}

function parseExdates(lines: string[]): Date[] {
  const out: Date[] = [];
  for (const line of findAllProps(lines, 'EXDATE')) {
    // EXDATE may have multiple comma-separated values, all in the line's zone.
    const value = getPropValue(line);
    const tzid = tzidOf(line);
    for (const v of value.split(',')) {
      const d = parseIcalDate(`X${tzid ? tzidParam(tzid) : ''}:${v.trim()}`);
      if (d) out.push(d);
    }
  }
  return out;
}

// ── Expansion limits ───────────────────────────────────────────────────────

/**
 * Most instances one series yields for one window. A daily event over the
 * calendar's 455-day window is 455 and an hourly one 10 920; an attacker
 * invite with FREQ=SECONDLY was 39 million, built as objects on the main
 * thread.
 */
export const MAX_INSTANCES_PER_SERIES = 12000;

/** Most instances all series together add for one window. */
export const MAX_TOTAL_INSTANCES = 100000;

/**
 * Most candidate dates rrule.js may step through for one series. It always
 * iterates from DTSTART, including the dates before the window, so a dense
 * rule that started long ago costs that much even when the window holds few.
 * An hourly rule over ten years is under 90 000.
 */
export const MAX_RRULE_CANDIDATES = 200000;

const DAY_MS = 86400000;

interface RuleOptionsLike {
  freq: number;
  interval?: number;
  dtstart?: Date | null;
  until?: Date | null;
  count?: number | null;
  byhour?: number[] | null;
  byminute?: number[] | null;
  bysecond?: number[] | null;
  bymonth?: number[] | null;
  bymonthday?: number[] | null;
  bynmonthday?: number[] | null;
  byyearday?: number[] | null;
  byweekno?: number[] | null;
  byweekday?: unknown[] | null;
  bynweekday?: unknown[] | null;
  bysetpos?: number[] | null;
  byeaster?: number | null;
}

// day filters can make a rule's dates rare, so the walk is not ended by COUNT
const DAY_FILTERS = [
  'bymonth',
  'bymonthday',
  'bynmonthday',
  'byyearday',
  'byweekno',
  'byweekday',
  'bynweekday',
  'bysetpos',
] as const;

/**
 * Upper bound on the dates rrule.js steps through for one rule from DTSTART up
 * to `windowEnd` (or UNTIL). SECONDLY, MINUTELY and HOURLY step one interval at
 * a time; coarser rules yield at most one date per BYHOUR × BYMINUTE ×
 * BYSECOND slot per day.
 */
export function estimateRuleCandidates(options: RuleOptionsLike, windowEnd: Date): number {
  const start = options.dtstart?.getTime();
  if (start === undefined || !Number.isFinite(start)) return Infinity;
  let end = windowEnd.getTime();
  const until = options.until?.getTime();
  if (until !== undefined && Number.isFinite(until)) end = Math.min(end, until);
  const spanMs = Math.max(0, end - start);
  const interval = Math.max(1, Number(options.interval) || 1);
  const len = (list?: number[] | null) => (Array.isArray(list) && list.length) || 1;
  // An HOURLY or finer rule without day filters gives at least one date at
  // every step, so COUNT ends the walk (FREQ=MINUTELY;COUNT=5 from years ago).
  const count = Number(options.count);
  const countBound =
    options.freq >= 4 &&
    count > 0 &&
    (options.byeaster === null || options.byeaster === undefined) &&
    DAY_FILTERS.every((key) => {
      const value = options[key];
      return !Array.isArray(value) || value.length === 0;
    })
      ? count
      : Infinity;
  // rrule.js Frequency: YEARLY 0 … DAILY 3, HOURLY 4, MINUTELY 5, SECONDLY 6
  switch (options.freq) {
    case 6:
      return Math.min(countBound, spanMs / 1000 / interval + 1);
    case 5:
      return Math.min(countBound, (spanMs / 60000 / interval + 1) * len(options.bysecond));
    case 4:
      return Math.min(
        countBound,
        (spanMs / 3600000 / interval + 1) * len(options.byminute) * len(options.bysecond),
      );
    default:
      return (
        (spanMs / DAY_MS + 1) * len(options.byhour) * len(options.byminute) * len(options.bysecond)
      );
  }
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Detect whether a calendar event is the master of a recurring series.
 * Trusts the backend's `is_recurring` flag when present, falls back to
 * scanning the raw ICS for an RRULE: line.
 */
export function isRecurringEvent(event: Record<string, unknown> | undefined): boolean {
  if (!event) return false;
  if (event.is_recurring === true) return true;
  const raw = event.raw as Record<string, unknown> | undefined;
  if (raw?.is_recurring === true) return true;
  const ical =
    (typeof raw?.ical === 'string' && (raw.ical as string)) ||
    (typeof event.ical === 'string' && (event.ical as string)) ||
    '';
  return /\nRRULE[:;]/i.test('\n' + ical);
}

function getEventIcal(event: Record<string, unknown>): string {
  const raw = event.raw as Record<string, unknown> | undefined;
  const candidate =
    (typeof raw?.ical === 'string' && (raw.ical as string)) ||
    (typeof event.ical === 'string' && (event.ical as string)) ||
    '';
  return candidate;
}

/**
 * Expand a recurring master into concrete instances within the window.
 * Applies EXDATEs and merges RECURRENCE-ID overrides found in the same
 * VCALENDAR blob.
 */
export function expandRecurringMaster(
  ical: string,
  windowStart: Date,
  windowEnd: Date,
): ExpandedInstance[] {
  return expandSeries(ical, windowStart, windowEnd) ?? [];
}

/**
 * As above, but null where the master itself is what there is to show: the
 * rule cannot be expanded, or has no date in the window. An empty list means
 * the series' dates here, its first one included, were taken out of it.
 */
function expandSeries(ical: string, windowStart: Date, windowEnd: Date): ExpandedInstance[] | null {
  const components = extractVComponents(ical);
  if (!components.length) return null;

  // Separate master (no RECURRENCE-ID) from overrides.
  let master: VComponent | undefined;
  const overrides: VComponent[] = [];
  for (const c of components) {
    const rid = findProp(c.lines, 'RECURRENCE-ID');
    if (rid) overrides.push(c);
    else if (!master) master = c;
  }
  if (!master) return null;

  const dtstartLine = findProp(master.lines, 'DTSTART');
  const dtendLine = findProp(master.lines, 'DTEND') || findProp(master.lines, 'DUE'); /* VTODO */
  const dtstart = parseIcalDate(dtstartLine);
  if (!dtstart) return null;
  const dtend = parseIcalDate(dtendLine);
  const durationMs = dtend
    ? Math.max(0, dtend.getTime() - dtstart.getTime())
    : (durationOf(master.lines) ?? 0);

  const rruleLine = findProp(master.lines, 'RRULE');
  if (!rruleLine) return null;

  // An edited occurrence takes place even where the master also has an EXDATE
  // for its date, as Forward Email's server stores it, unless the edit
  // cancelled it. Without the edit, that EXDATE takes the date out.
  const edited = new Set(
    overrides
      .filter((ov) => !/^CANCELLED$/i.test(getPropValue(findProp(ownProps(ov.lines), 'STATUS'))))
      .map((ov) => parseIcalDate(findProp(ov.lines, 'RECURRENCE-ID'))?.getTime()),
  );
  const exdateLines = findAllProps(master.lines, 'EXDATE').flatMap((line) => {
    const head = line.slice(0, colonOf(line));
    const kept = getPropValue(line)
      .split(',')
      .filter((v) => !edited.has(parseIcalDate(`${head}:${v.trim()}`)?.getTime()));
    return kept.length ? [`${head}:${kept.join(',')}`] : [];
  });

  // Build the rule set text for rrule.js. It accepts a multi-line string
  // with DTSTART, RRULE, RDATE, EXDATE — same format the backend uses at
  // calendar-events.js:282-306.
  // A series kept in a zone goes to rrule.js as that zone's wall-clock with
  // no zone, and each occurrence is placed in the zone afterwards. Given the
  // TZID, rrule.js converts every date it steps through with
  // toLocaleString, which made a calendar of a few hundred such series take
  // seconds to draw, on every change.
  const startForm = detectIcsDateFormat(dtstartLine);
  const zone =
    startForm.zone === 'tzid' &&
    startForm.tzid &&
    zoneOffsetMinutes(startForm.tzid, dtstart) !== null
      ? startForm.tzid
      : '';
  const ruleLines = (
    zone
      ? [
          `DTSTART:${getPropValue(dtstartLine)}`,
          rruleLine.replace(/UNTIL=(\d{8}T\d{6})Z/i, (whole, value) => {
            const at = parseIcalDate(`X:${value}Z`);
            const wall = at && wallIn(zone, at);
            return wall ? `UNTIL=${icsWall(wall)}` : whole;
          }),
          ...exdateLines.map((line) => floatingIn(zone, line)),
          ...findAllProps(master.lines, 'RDATE').map((line) => floatingIn(zone, line)),
        ]
      : [
          // Without a zone rrule.js cannot use: it gives up on a name with a
          // space in it. EXDATEs are checked again below, in their own zone.
          withoutZone(toRruleDtstartLine(dtstartLine!)),
          rruleLine,
          ...exdateLines.map(withoutZone),
          ...findAllProps(master.lines, 'RDATE').map(withoutZone),
        ]
  ).filter(Boolean) as string[];

  let rruleSet;
  try {
    rruleSet = rrulestr(ruleLines.join('\n'), { forceset: true });
  } catch (err) {
    debug('rrulestr failed', err);
    return null;
  }

  // A rule too dense to step through (FREQ=SECONDLY from an invite, or a
  // fine rule with a DTSTART decades back) is not expanded: the master is
  // shown as a single event instead of hanging or crashing the calendar.
  // (an RRuleSet, as `forceset` is set above)
  const candidates = (rruleSet as RRuleSet)
    .rrules()
    .reduce((sum: number, rule: RRule) => sum + estimateRuleCandidates(rule.options, windowEnd), 0);
  if (!(candidates <= MAX_RRULE_CANDIDATES)) {
    debug(`not expanding: rule would step through ~${Math.round(candidates)} dates`);
    return null;
  }

  // rrule.js reads and returns a floating series as this device's
  // wall-clock written into the UTC fields of a Date (see the top of the
  // file), and a series in a zone (made floating above) as that zone's. The
  // window goes in that way and the occurrences come back out of it; a
  // series in UTC, or of whole days (made UTC above), needs neither. The
  // zone's window is a day wider on each side, as its offset is not known
  // until the dates are, and the occurrences outside are dropped after.
  const wallClock = !zone && (startForm.zone === 'tzid' || startForm.zone === 'floating');
  const DAY = 86_400_000;
  const toRrule = (d: Date, widen: number) =>
    zone
      ? new Date((wallIn(zone, d) ?? d).getTime() + widen * DAY)
      : wallClock
        ? new Date(
            Date.UTC(
              d.getFullYear(),
              d.getMonth(),
              d.getDate(),
              d.getHours(),
              d.getMinutes(),
              d.getSeconds(),
            ),
          )
        : d;
  const fromRrule = (d: Date) =>
    zone
      ? (zonedInstant(zone, d.getTime()) ?? d)
      : wallClock
        ? new Date(
            d.getUTCFullYear(),
            d.getUTCMonth(),
            d.getUTCDate(),
            d.getUTCHours(),
            d.getUTCMinutes(),
            d.getUTCSeconds(),
          )
        : d;

  // Window expansion — never run the rule unbounded.
  let occurrences: Date[] = [];
  try {
    occurrences = rruleSet
      .between(
        toRrule(windowStart, -1),
        toRrule(windowEnd, 1),
        true,
        (_date, index) => index < MAX_INSTANCES_PER_SERIES,
      )
      .map(fromRrule);
    if (zone) {
      const from = windowStart.getTime();
      const to = windowEnd.getTime();
      occurrences = occurrences.filter((d) => d.getTime() >= from && d.getTime() <= to);
    }
  } catch (err) {
    debug('rrulestr.between failed', err);
    return null;
  }

  // Filter out EXDATEs (rrulestr handles these already, but iCloud
  // sometimes emits EXDATE values without TZID that don't bind, so we
  // double-check with a manual exclude set).
  const exdateSet = new Set(parseExdates(exdateLines).map((d) => d.getTime()));
  occurrences = occurrences.filter((d) => !exdateSet.has(d.getTime()));

  const masterUid = getPropValue(findProp(master.lines, 'UID')) || `master-${dtstart.getTime()}`;

  // Index overrides by their RECURRENCE-ID for O(1) match.
  const overrideMap = new Map<number, VComponent>();
  for (const ov of overrides) {
    const ridDate = parseIcalDate(findProp(ov.lines, 'RECURRENCE-ID'));
    if (ridDate) overrideMap.set(ridDate.getTime(), ov);
  }

  const allDay = detectIcsDateFormat(dtstartLine).zone === 'date-only';
  const out: ExpandedInstance[] = [];
  for (const occurrence of occurrences) {
    const ovKey = occurrence.getTime();
    const override = overrideMap.get(ovKey);
    if (override) {
      const own = ownProps(override.lines);
      // The organizer called this date off
      if (getPropValue(findProp(own, 'STATUS')).trim().toUpperCase() === 'CANCELLED') {
        exdateSet.add(ovKey);
        continue;
      }
      const ovStartLine = findProp(override.lines, 'DTSTART');
      const ovStart = parseIcalDate(ovStartLine) || occurrence;
      const ovEnd =
        parseIcalDate(findProp(override.lines, 'DTEND')) ||
        parseIcalDate(findProp(override.lines, 'DUE')) ||
        new Date(ovStart.getTime() + (durationOf(override.lines) ?? durationMs));
      const text = (name: string) => unescapeIcsText(getPropValue(findProp(own, name)));
      out.push({
        id: `${masterUid}::${occurrence.toISOString()}`,
        masterUid,
        occurrence,
        start: ovStart,
        end: ovEnd,
        isOverride: true,
        // An edited day of an all-day series may have been given times
        allDay: ovStartLine ? detectIcsDateFormat(ovStartLine).zone === 'date-only' : allDay,
        overrideFields: {
          title: text('SUMMARY') || undefined,
          description: text('DESCRIPTION'),
          location: text('LOCATION'),
          url: getPropValue(findProp(own, 'URL')),
        },
      });
      continue;
    }
    const start = occurrence;
    const end = new Date(start.getTime() + durationMs);
    out.push({
      id: `${masterUid}::${occurrence.toISOString()}`,
      masterUid,
      occurrence,
      start,
      end,
      isOverride: false,
      allDay,
    });
  }
  debug(
    `expanded ${masterUid}: ${out.length} occurrences (${overrideMap.size} overrides) in window`,
    { windowStart, windowEnd },
  );
  return out.length || exdateSet.has(dtstart.getTime()) ? out : null;
}

/**
 * Replace recurring masters in the input list with their expanded
 * instances. Non-recurring events pass through unchanged.
 *
 * Each generated instance carries the original master event's metadata
 * (title, description, calendarId, etc.) merged with the expanded
 * start/end. The id uses `masterUid::occurrenceISO` so subsequent edits
 * can identify both which series and which occurrence.
 */
export function expandRecurringEvents<T extends Record<string, unknown>>(
  events: T[],
  windowStart: Date,
  windowEnd: Date,
): T[] {
  const startTime = typeof performance !== 'undefined' ? performance.now() : 0;
  const out: T[] = [];
  let expandedCount = 0;
  for (const ev of events) {
    if (!isRecurringEvent(ev)) {
      out.push(ev);
      continue;
    }
    const ical = getEventIcal(ev);
    if (!ical || expandedCount >= MAX_TOTAL_INSTANCES) {
      // No raw ICS available (or the window already holds as many instances
      // as it can) — pass the master through as a single event.
      out.push(ev);
      continue;
    }
    const instances = expandSeries(ical, windowStart, windowEnd)?.slice(
      0,
      MAX_TOTAL_INSTANCES - expandedCount,
    );
    if (!instances) {
      out.push(ev);
      continue;
    }
    // The API identifies events by `ev.id` (a mongo ObjectId); the iCal
    // UID is a separate field. The expander returns ids built from the
    // iCal UID, but instance ids must round-trip back to the API for
    // edit/delete — so we use ev.id as the prefix here. Fall back to
    // the iCal UID only when the API didn't return an id (should not
    // happen for events that came from the list endpoint).
    const apiId = String(ev.id || ev.uid || '');
    for (const inst of instances) {
      const occISO = inst.occurrence.toISOString();
      const instId = apiId ? `${apiId}::${occISO}` : inst.id;
      const fields = inst.overrideFields;
      out.push({
        ...ev,
        ...(fields && {
          title: fields.title ?? ev.title,
          description: fields.description,
          location: fields.location,
          url: fields.url,
        }),
        id: instId,
        start: inst.start.toISOString(),
        end: inst.end.toISOString(),
        // Tag for downstream consumers (modal will know it's a recurring
        // instance and can show the "↻ repeats..." badge).
        recurrenceMasterId: inst.masterUid,
        recurrenceOccurrence: inst.occurrence.toISOString(),
        recurrenceIsOverride: inst.isOverride,
        // Each day of an all-day series by its own dates (the last one
        // inclusive, as the calendar takes them). Read from the instant in
        // this device's zone, a day at UTC midnight is the evening before
        // anywhere west of UTC.
        ...(inst.allDay
          ? {
              allDay: true,
              allDayStart: utcDateOf(inst.start),
              allDayEnd: utcDateOf(
                new Date(Math.max(inst.start.getTime(), inst.end.getTime() - 86400000)),
              ),
            }
          : ev.allDay
            ? { allDay: false, allDayStart: '', allDayEnd: '' }
            : {}),
      } as unknown as T);
      expandedCount++;
    }
  }
  if (expandedCount > 0) {
    const ms = typeof performance !== 'undefined' ? Math.round(performance.now() - startTime) : 0;
    debug(`expanded ${events.length} → ${out.length} (+${expandedCount} instances) in ${ms}ms`);
  }
  return out;
}

/**
 * Human-readable summary of an event's RRULE, e.g. "Weekly on Monday".
 * Used by the event modal to show why an event is part of a series.
 * Returns '' if the event has no RRULE or rrule.js can't render it.
 */
export function getRecurrenceText(event: Record<string, unknown> | undefined): string {
  if (!event) return '';
  const ical = getEventIcal(event);
  if (!ical) return '';
  const components = extractVComponents(ical);
  const master = components.find((c) => !findProp(c.lines, 'RECURRENCE-ID'));
  if (!master) return '';
  const dtstartLine = findProp(master.lines, 'DTSTART');
  const rruleLine = findProp(master.lines, 'RRULE');
  if (!dtstartLine || !rruleLine) return '';
  try {
    const rule = rrulestr([dtstartLine, rruleLine].join('\n'));
    return typeof rule.toText === 'function' ? rule.toText() : '';
  } catch {
    return '';
  }
}

// ── Write-side composer ────────────────────────────────────────────────────
//
// The webmail-facing recurrence model. Maps to the simple subset of
// RFC 5545 that covers the vast majority of real-world recurring events.
// "Custom" rules from other clients (BYSETPOS, BYYEARDAY, etc.) are
// preserved byte-for-byte on round-trip but can't be edited via the
// chip composer — the modal shows them as "Custom recurrence (read-only)".

export type RecurrenceMode = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'custom';

export type RecurrenceEnds = 'never' | 'on' | 'after';

export interface RecurrenceSpec {
  mode: RecurrenceMode;
  interval: number; // every N days/weeks/months/years (default 1)
  byday: string[]; // weekly only — RFC tokens: SU MO TU WE TH FR SA
  ends: RecurrenceEnds;
  until: string; // ISO date when ends === 'on' (date-only "YYYY-MM-DD")
  count: number; // when ends === 'after'
  rawRrule: string; // present when mode === 'custom' — preserve verbatim
  // The rule's week start as it was read (Google writes WKST=SU). It decides
  // which weeks an every-other-week rule with several days lands on, so it is
  // written back as it came.
  wkst?: string;
}

export const DEFAULT_RECURRENCE: RecurrenceSpec = {
  mode: 'none',
  interval: 1,
  byday: [],
  ends: 'never',
  until: '',
  count: 0,
  rawRrule: '',
};

const WEEKDAY_TOKENS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;

const SUPPORTED_PARTS = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'WKST']);

/**
 * Map a JS Date's day-of-week to the RFC 5545 weekday token used in
 * BYDAY (e.g. "MO", "TU", ..., "SU"). Same convention rrule.js uses.
 */
export function jsDayToRfcWeekday(date: Date): string {
  return WEEKDAY_TOKENS[date.getDay()];
}

/**
 * Build a single RRULE line (no DTSTART) from a RecurrenceSpec.
 * Returns '' for mode === 'none'. For mode === 'custom', returns the
 * stored rawRrule verbatim so unrecognized rules round-trip unchanged.
 *
 * @param spec — recurrence configuration
 * @param dtstart — used to derive a default BYDAY for weekly when the
 *   user hasn't manually selected weekdays (RFC requires DTSTART's
 *   weekday to be in BYDAY for FREQ=WEEKLY).
 */
/** How the series' start is written, which decides how its end date is. */
export interface RruleContext {
  /** DTSTART is a plain date. */
  allDay?: boolean;
  /**
   * The zone the series lives in: DTSTART's TZID, or 'UTC' for an event kept
   * in UTC. Without one (and not all-day) the start was entered on this
   * device and is written as UTC.
   */
  timezone?: string;
  /**
   * DTSTART's value as written (20261214 or 20261214T230000), when it is a
   * plain date or a wall-clock time in `timezone`. Its date is the day the
   * series starts on where it lives.
   */
  startValue?: string;
}

/**
 * The weekday a series starts on, where it lives. The device's own zone
 * gave the wrong day near midnight: Monday 23:00 in Los Angeles is Tuesday
 * in UTC, so a weekly rule made on a UTC device said BYDAY=TU and the series
 * repeated on Tuesdays.
 */
function startWeekday(dtstart: Date, ctx: RruleContext): string {
  const literal = ctx.startValue?.match(/^(\d{4})(\d{2})(\d{2})/);
  if (literal && (ctx.allDay || ctx.timezone)) {
    return WEEKDAY_TOKENS[
      new Date(Date.UTC(+literal[1], +literal[2] - 1, +literal[3])).getUTCDay()
    ];
  }
  if (ctx.timezone) {
    const offset = zoneOffsetMinutes(ctx.timezone, dtstart);
    if (offset !== null) {
      return WEEKDAY_TOKENS[new Date(dtstart.getTime() + offset * 60000).getUTCDay()];
    }
  }
  // An all-day start without its date is this device's midnight; a timed one
  // entered on this device is written in UTC, and its rule is read in UTC.
  return ctx.allDay ? jsDayToRfcWeekday(dtstart) : WEEKDAY_TOKENS[dtstart.getUTCDay()];
}

/**
 * UNTIL for an "ends on" date. It has the form RFC 5545 3.3.10 asks for given
 * DTSTART: a plain date for an all-day series, else UTC. As UTC it is the last
 * second of that date where the series lives, so the last occurrence is kept
 * in any zone. (23:59:59 UTC, as written before, ends a series in Honolulu
 * before its evening occurrence on that date.)
 */
function untilFor(ymd: string, ctx: RruleContext): string {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  if (ctx.allDay) return `${m[1]}${m[2]}${m[3]}`;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  if (ctx.timezone) {
    const wall = Date.UTC(y, mo, d, 23, 59, 59);
    // The offset at the result, not at the wall-clock time read as UTC: the
    // two differ on the day the clocks change.
    const first = zoneOffsetMinutes(ctx.timezone, new Date(wall));
    if (first !== null) {
      const guess = wall - first * 60000;
      const offset = zoneOffsetMinutes(ctx.timezone, new Date(guess)) ?? first;
      return formatIcsDateUtc(new Date(wall - offset * 60000));
    }
  }
  return formatIcsDateUtc(new Date(y, mo, d, 23, 59, 59));
}

/**
 * The "ends on" date an UNTIL stands for, where the series lives. The
 * inverse of untilFor.
 */
function untilDate(raw: string, dtstartLine: string | undefined): string {
  const m = raw.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/);
  if (!m) return '';
  const literal = `${m[1]}-${m[2]}-${m[3]}`;
  // A plain date, a floating time, or 23:59:59 UTC (what this app wrote for
  // every series before, meaning the date as written) is the date it says.
  if (!m[4] || !m[7] || `${m[4]}${m[5]}${m[6]}` === '235959') return literal;
  const at = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), +m[4], +m[5], +m[6]));
  const fmt = detectIcsDateFormat(dtstartLine);
  const offset = fmt.zone === 'tzid' && fmt.tzid ? zoneOffsetMinutes(fmt.tzid, at) : null;
  const local =
    offset !== null
      ? new Date(at.getTime() + offset * 60000)
      : new Date(Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()));
  return `${local.getUTCFullYear()}-${pad2(local.getUTCMonth() + 1)}-${pad2(local.getUTCDate())}`;
}

export function buildRrule(
  spec: RecurrenceSpec,
  dtstart: Date | null,
  ctx: RruleContext = {},
): string {
  if (spec.mode === 'none') return '';
  if (spec.mode === 'custom') return spec.rawRrule || '';

  const parts: string[] = [];
  switch (spec.mode) {
    case 'daily':
      parts.push('FREQ=DAILY');
      break;
    case 'weekly':
      parts.push('FREQ=WEEKLY');
      break;
    case 'monthly':
      parts.push('FREQ=MONTHLY');
      break;
    case 'yearly':
      parts.push('FREQ=YEARLY');
      break;
  }

  const interval = Math.max(1, Math.floor(Number(spec.interval) || 1));
  if (interval > 1) parts.push(`INTERVAL=${interval}`);

  if (spec.mode === 'weekly') {
    const byday = (spec.byday || []).filter((d) =>
      WEEKDAY_TOKENS.includes(d as (typeof WEEKDAY_TOKENS)[number]),
    );
    // RFC 5545 §3.3.10: WEEKLY without explicit BYDAY defaults to the
    // weekday of DTSTART. Including it explicitly keeps every CalDAV
    // client (Apple, Google, Thunderbird) on the same page.
    if (byday.length > 0) {
      parts.push(`BYDAY=${byday.join(',')}`);
    } else if (dtstart) {
      parts.push(`BYDAY=${startWeekday(dtstart, ctx)}`);
    }
  }

  if (spec.wkst && WEEKDAY_TOKENS.includes(spec.wkst as (typeof WEEKDAY_TOKENS)[number])) {
    parts.push(`WKST=${spec.wkst}`);
  }

  if (spec.ends === 'after' && spec.count > 0) {
    parts.push(`COUNT=${Math.floor(spec.count)}`);
  } else if (spec.ends === 'on' && spec.until) {
    const until = untilFor(spec.until, ctx);
    if (until) parts.push(`UNTIL=${until}`);
  }

  return `RRULE:${parts.join(';')}`;
}

/**
 * The weekdays of a weekly rule after the series was moved from one date
 * (YYYY-MM-DD) to another: each moves by as many days as the series did, so
 * "Mondays and Wednesdays" moved a day later is "Tuesdays and Thursdays".
 * Left as they were, a series moved from a Tuesday to a Wednesday had one
 * Wednesday and then Tuesdays again.
 */
export function shiftWeekdays(spec: RecurrenceSpec, from: string, to: string): RecurrenceSpec {
  if (spec.mode !== 'weekly' || !spec.byday?.length || !from || !to || from === to) return spec;
  const days = Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000,
  );
  if (!Number.isFinite(days) || days % 7 === 0) return spec;
  const byday = spec.byday.map((token) => {
    const at = WEEKDAY_TOKENS.indexOf(token as (typeof WEEKDAY_TOKENS)[number]);
    return at === -1 ? token : WEEKDAY_TOKENS[(((at + days) % 7) + 7) % 7];
  });
  // In week order, as the rule is usually written
  const order = (t: string) =>
    (WEEKDAY_TOKENS.indexOf(t as (typeof WEEKDAY_TOKENS)[number]) + 6) % 7;
  return { ...spec, byday: [...new Set(byday)].sort((a, b) => order(a) - order(b)) };
}

/**
 * Reverse of buildRrule: read an RRULE line out of an event's ICS and
 * produce a RecurrenceSpec the composer can preselect. Rules outside
 * the chip set's vocabulary collapse to mode === 'custom' with the
 * original RRULE preserved in `rawRrule` for round-trip.
 */
export function parseRrule(event: Record<string, unknown> | undefined): RecurrenceSpec {
  if (!event) return { ...DEFAULT_RECURRENCE };
  const ical = getEventIcal(event);
  if (!ical) return { ...DEFAULT_RECURRENCE };
  const components = extractVComponents(ical);
  const master = components.find((c) => !findProp(c.lines, 'RECURRENCE-ID'));
  if (!master) return { ...DEFAULT_RECURRENCE };
  const rruleLine = findProp(master.lines, 'RRULE');
  if (!rruleLine) return { ...DEFAULT_RECURRENCE };

  const spec: RecurrenceSpec = { ...DEFAULT_RECURRENCE, rawRrule: rruleLine };
  const value = getPropValue(rruleLine);
  const params = new Map<string, string>();
  for (const segment of value.split(';')) {
    const eq = segment.indexOf('=');
    if (eq === -1) continue;
    params.set(segment.slice(0, eq).toUpperCase(), segment.slice(eq + 1));
  }

  const freq = params.get('FREQ');
  // Only what the form can show and write back. Anything else (a weekday
  // filter on a daily or monthly rule, such as "the second Tuesday", a month
  // or day of the month, RSCALE) is kept as it is: built again from the form
  // it would lose that part and repeat on other days.
  const supportedShape =
    [...params.keys()].every((key) => SUPPORTED_PARTS.has(key)) &&
    (!params.has('BYDAY') || freq === 'WEEKLY');

  if (!supportedShape) {
    spec.mode = 'custom';
    return spec;
  }

  switch (freq) {
    case 'DAILY':
      spec.mode = 'daily';
      break;
    case 'WEEKLY':
      spec.mode = 'weekly';
      break;
    case 'MONTHLY':
      spec.mode = 'monthly';
      break;
    case 'YEARLY':
      spec.mode = 'yearly';
      break;
    default:
      spec.mode = 'custom';
      return spec;
  }

  const wkst = (params.get('WKST') || '').toUpperCase();
  if (wkst) spec.wkst = wkst;

  const interval = Number(params.get('INTERVAL') || '1');
  spec.interval = Number.isFinite(interval) && interval >= 1 ? Math.floor(interval) : 1;

  if (spec.mode === 'weekly' && params.has('BYDAY')) {
    const byday = (params.get('BYDAY') || '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter((s) => WEEKDAY_TOKENS.includes(s as (typeof WEEKDAY_TOKENS)[number]));
    spec.byday = byday;
    // Reject ordinal weekdays like "-1TH" (last Thursday) — the chip
    // composer can't represent them; treat as custom so they round-trip
    // unchanged.
    if ((params.get('BYDAY') || '').split(',').some((s) => /^[+-]?\d/.test(s.trim()))) {
      spec.mode = 'custom';
      return spec;
    }
  }

  if (params.has('COUNT')) {
    spec.ends = 'after';
    spec.count = Math.max(1, Number(params.get('COUNT')) || 1);
  } else if (params.has('UNTIL')) {
    spec.ends = 'on';
    spec.until = untilDate(params.get('UNTIL') || '', findProp(master.lines, 'DTSTART'));
  }

  return spec;
}

/**
 * Human-readable summary of a RecurrenceSpec, e.g. "Weekly on Monday"
 * or "Every 2 days, 10 times". Used by the modal to show the user
 * what they've configured. Built from the spec rather than rrule.toText
 * so we don't need to round-trip through rrule.js for live preview.
 */
export function describeRecurrenceSpec(
  spec: RecurrenceSpec,
  dtstart: Date | null,
  // `$t` from a component, so the text follows a change of language.
  translate: (key: string, params?: Record<string, unknown>) => string = (key, params) =>
    i18n.t(key, params),
): string {
  const tr = (key: string, params?: Record<string, unknown>) =>
    translate(`ui.utils.recurrence.${key}`, params);
  if (spec.mode === 'none') return '';
  if (spec.mode === 'custom') return tr('custom');

  const interval = Math.max(1, Math.floor(Number(spec.interval) || 1));
  const unit =
    spec.mode === 'daily'
      ? 'Day'
      : spec.mode === 'weekly'
        ? 'Week'
        : spec.mode === 'monthly'
          ? 'Month'
          : 'Year';

  let text = interval === 1 ? tr(`every${unit}`) : tr(`everyMany${unit}s`, { count: interval });

  if (spec.mode === 'weekly') {
    const days = spec.byday.length > 0 ? spec.byday : dtstart ? [jsDayToRfcWeekday(dtstart)] : [];
    if (days.length > 0) {
      text = tr('onDays', {
        rule: text,
        days: days
          .map((d) => tr(`weekdays.${d}`))
          .reduce((first, next) => tr('dayJoin', { first, next })),
      });
    }
  }

  if (spec.ends === 'after' && spec.count > 0) {
    text = tr(spec.count === 1 ? 'oneTime' : 'manyTimes', { rule: text, count: spec.count });
  } else if (spec.ends === 'on' && spec.until) {
    text = tr('until', { rule: text, date: spec.until });
  }

  return text;
}

// ── Per-instance edits ─────────────────────────────────────────────────────
//
// These helpers mutate a master event's ICS string to add an EXDATE
// (delete one occurrence) or append a RECURRENCE-ID override VEVENT
// (edit one occurrence). They preserve everything else byte-for-byte so
// non-touched lines, VTIMEZONE blocks, and existing overrides round-trip.
//
// "This and following" ends the series before the occurrence
// (endMasterBefore); a save also starts the rest as a new series
// (startSeriesAt).

interface IcsDateFormat {
  zone: 'utc' | 'floating' | 'tzid' | 'date-only';
  tzid?: string;
}

function detectIcsDateFormat(line: string | undefined): IcsDateFormat {
  if (!line) return { zone: 'utc' };
  const value = getPropValue(line);
  if (!value) return { zone: 'utc' };
  if (/^\d{8}$/.test(value)) return { zone: 'date-only' };
  if (/Z$/.test(value)) return { zone: 'utc' };
  const colon = colonOf(line);
  const semi = line.indexOf(';');
  if (semi !== -1 && semi < colon) {
    const params = line.slice(semi + 1, colon);
    const tzMatch = params.match(/TZID=("[^"]*"|[^;]+)/i);
    if (tzMatch) return { zone: 'tzid', tzid: tzMatch[1].replace(/^"|"$/g, '') };
  }
  return { zone: 'floating' };
}

/** YYYY-MM-DD of an instant by its UTC fields. */
function utcDateOf(d: Date): string {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatIcsDateUtc(date: Date): string {
  return (
    `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}` +
    `T${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`
  );
}

function formatIcsDateFloating(date: Date): string {
  return (
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
  );
}

function formatIcsDateOnly(date: Date): string {
  return `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}`;
}

/**
 * Format an occurrence Date back into an ICS date/datetime string that
 * matches the format/zone of the reference DTSTART line. Necessary
 * because RECURRENCE-ID and EXDATE values *must* match the master's
 * DTSTART format exactly — off by a Z or a TZID and the binding fails.
 */
function formatOccurrenceForReference(occurrence: Date, referenceLine: string | undefined): string {
  const fmt = detectIcsDateFormat(referenceLine);
  switch (fmt.zone) {
    case 'utc':
      return formatIcsDateUtc(occurrence);
    case 'date-only':
      return formatIcsDateOnly(occurrence);
    case 'tzid': {
      // The wall-clock in the series' zone, whatever zone this device is in.
      const offset = fmt.tzid ? zoneOffsetMinutes(fmt.tzid, occurrence) : null;
      if (offset !== null) {
        return formatIcsDateUtc(new Date(occurrence.getTime() + offset * 60000)).slice(0, -1);
      }
      return formatIcsDateFloating(occurrence);
    }
    case 'floating':
      return formatIcsDateFloating(occurrence);
  }
}

/**
 * The parameters a date in the master's form needs: its TZID, or VALUE=DATE
 * for a plain date (RFC 5545 3.2.20: without it the value must be a
 * date-time, and a strict server refuses it).
 */
function dateParams(fmt: IcsDateFormat): string {
  if (fmt.zone === 'tzid' && fmt.tzid) return tzidParam(fmt.tzid);
  if (fmt.zone === 'date-only') return ';VALUE=DATE';
  return '';
}

interface MasterLocations {
  lines: string[];
  masterStart: number;
  masterEnd: number;
  vcalendarEnd: number;
  dtstartLine: string | undefined;
}

function locateMaster(masterIcal: string): MasterLocations | null {
  const lines = unfoldIcs(masterIcal);
  let masterStart = -1;
  let masterEnd = -1;
  let vcalendarEnd = -1;
  let inVevent = false;
  let foundRecurrenceId = false;
  let candidateStart = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      inVevent = true;
      foundRecurrenceId = false;
      candidateStart = i;
      continue;
    }
    if (inVevent && /^RECURRENCE-ID[;:]/i.test(line)) {
      foundRecurrenceId = true;
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (inVevent && !foundRecurrenceId && masterStart === -1) {
        masterStart = candidateStart;
        masterEnd = i;
      }
      inVevent = false;
      continue;
    }
    if (upper === 'END:VCALENDAR') {
      vcalendarEnd = i;
    }
  }
  if (masterStart === -1 || masterEnd === -1 || vcalendarEnd === -1) return null;
  const dtstartLine = findProp(lines.slice(masterStart, masterEnd), 'DTSTART');
  return { lines, masterStart, masterEnd, vcalendarEnd, dtstartLine };
}

/**
 * Add an EXDATE entry to the master event so the given occurrence is
 * skipped, and drop its override, which would show it all the same.
 * Idempotent — calling twice with the same occurrence is a no-op. Returns
 * the modified ICS string.
 *
 * Used by "Delete this event" on a recurring instance.
 */
export function addExdateToMaster(masterIcal: string, occurrence: Date): string {
  const loc = locateMaster(masterIcal);
  if (!loc) return masterIcal;

  const isOccurrence = (d: Date | null) => d?.getTime() === occurrence.getTime();
  const masterLines = loc.lines.slice(loc.masterStart + 1, loc.masterEnd);
  const excluded = parseExdates(masterLines).some(isOccurrence);

  const fmt = detectIcsDateFormat(loc.dtstartLine);
  const value = formatOccurrenceForReference(occurrence, loc.dtstartLine);
  const exdateLine = `EXDATE${dateParams(fmt)}:${value}`;

  const out: string[] = [];
  let eventAt = 0;
  loc.lines.forEach((line, i) => {
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') eventAt = out.length;
    if (i === loc.masterEnd && !excluded) out.push(exdateLine);
    out.push(line);
    if (upper !== 'END:VEVENT') return;
    const rid = parseIcalDate(findProp(out.slice(eventAt), 'RECURRENCE-ID'));
    if (isOccurrence(rid)) out.length = eventAt;
  });
  return out.join('\r\n') + '\r\n';
}

const valueAt = (line: string, value: string) => `${line.slice(0, colonOf(line))}:${value}`;

/** A series' DTSTART, DTEND or DUE line as it is for one of its occurrences. */
function timeAtOccurrence(line: string, dtstart: Date, occurrence: Date): string {
  const time = parseIcalDate(line);
  if (!time) return line;
  const at = new Date(occurrence.getTime() + (time.getTime() - dtstart.getTime()));
  return valueAt(line, formatOccurrenceForReference(at, line));
}

/**
 * The rest of a series from the given occurrence on, as a series of its own
 * under a new UID, for "Edit this and following events" (RFC 5545 has no
 * way to change part of a series; Thunderbird and Apple Calendar split it
 * the same way). It starts at the occurrence, keeps the rule, and has the
 * exception dates and edited occurrences from that date on. A COUNT becomes
 * what was left of it. The other half is endMasterBefore.
 *
 * Returns null when there is no series to read or nothing is left of it.
 */
export function startSeriesAt(masterIcal: string, occurrence: Date, uid: string): string | null {
  const loc = locateMaster(masterIcal);
  if (!loc || !loc.dtstartLine) return null;
  const dtstart = parseIcalDate(loc.dtstartLine);
  if (!dtstart) return null;
  const inMaster = (i: number) => i > loc.masterStart && i < loc.masterEnd;
  const rruleIdx = loc.lines.findIndex((l, i) => inMaster(i) && /^RRULE:/i.test(l));
  if (rruleIdx === -1) return null;

  const keepFrom = (line: string, value: string) => {
    const at = parseIcalDate(valueAt(line, value));
    return !at || at.getTime() >= occurrence.getTime();
  };

  let rrule = loc.lines[rruleIdx];
  const count = rrule.match(/(?:^RRULE:|;)COUNT=(\d+)/i);
  if (count) {
    // Occurrences the rule made before this one, skipped ones included:
    // COUNT counts them too (RFC 5545 3.8.5.3).
    const before = expandRecurringMaster(
      [
        'BEGIN:VCALENDAR',
        'BEGIN:VEVENT',
        'UID:count',
        loc.dtstartLine,
        rrule,
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n'),
      dtstart,
      new Date(occurrence.getTime() - 1),
    ).filter((o) => o.occurrence.getTime() < occurrence.getTime()).length;
    const left = Number(count[1]) - before;
    if (left <= 0) return null;
    rrule = rrule.replace(/COUNT=\d+/i, `COUNT=${left}`);
  }

  const lines = [...loc.lines];
  // Lines of the series itself: an alarm inside it has a UID of its own
  let nested = 0;
  for (let i = loc.masterStart + 1; i < loc.masterEnd; i++) {
    const line = lines[i];
    const name = line.slice(0, line.search(/[;:]/)).toUpperCase();
    if (name === 'BEGIN') nested += 1;
    else if (name === 'END') nested -= 1;
    if (nested > 0 || name === 'END') continue;
    if (i === rruleIdx) lines[i] = rrule;
    else if (name === 'UID') lines[i] = `UID:${uid}`;
    else if (name === 'DTSTART' || name === 'DTEND' || name === 'DUE') {
      lines[i] = timeAtOccurrence(line, dtstart, occurrence);
    } else if (name === 'EXDATE' || name === 'RDATE') {
      const kept = getPropValue(line)
        .split(',')
        .filter((v) => keepFrom(line, v.trim()));
      lines[i] = kept.length ? valueAt(line, kept.join(',')) : '';
    }
  }

  // Edited occurrences: the ones from this date on come along, under the
  // new UID. Everything outside the events (VTIMEZONE...) stays.
  const out: string[] = [];
  let buf: string[] | null = null;
  let keep = true;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === '') continue;
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT' && i !== loc.masterStart) {
      buf = [line];
      keep = true;
      nested = 0;
      continue;
    }
    if (buf) {
      if (/^BEGIN:/i.test(line)) nested += 1;
      else if (/^END:/i.test(line) && upper !== 'END:VEVENT') nested -= 1;
      if (nested === 0 && /^UID[;:]/i.test(line)) buf.push(`UID:${uid}`);
      else buf.push(line);
      if (/^RECURRENCE-ID[;:]/i.test(line)) {
        const rid = parseIcalDate(line);
        if (rid && rid.getTime() < occurrence.getTime()) keep = false;
      }
      if (upper === 'END:VEVENT') {
        if (keep) out.push(...buf);
        buf = null;
      }
      continue;
    }
    out.push(line);
  }
  return out.join('\r\n') + '\r\n';
}

/**
 * End a series just before the given occurrence, for "Delete this and
 * following events". The RRULE gets an UNTIL (replacing any COUNT or UNTIL
 * it had) and edited occurrences from that date on are dropped. Every other
 * line, the rest of the rule included, is kept as it was.
 *
 * Returns null when the occurrence is the first of the series or the rule
 * cannot be found, since nothing of the series would be left. The caller
 * deletes the whole series instead.
 */
export function endMasterBefore(masterIcal: string, occurrence: Date): string | null {
  const loc = locateMaster(masterIcal);
  if (!loc) return null;
  const dtstart = parseIcalDate(loc.dtstartLine);
  if (!dtstart || occurrence.getTime() <= dtstart.getTime()) return null;
  const rruleIdx = loc.lines.findIndex(
    (l, i) => i > loc.masterStart && i < loc.masterEnd && /^RRULE:/i.test(l),
  );
  if (rruleIdx === -1) return null;

  // UNTIL is inclusive, so it stops one second (or for all-day series one
  // day) before the occurrence. It must be UTC when DTSTART has a zone
  // (RFC 5545 3.3.10), and floating or a plain date when DTSTART is.
  const fmt = detectIcsDateFormat(loc.dtstartLine);
  let until: string;
  if (fmt.zone === 'date-only') {
    until = formatIcsDateOnly(new Date(occurrence.getTime() - 24 * 60 * 60 * 1000));
  } else if (fmt.zone === 'floating') {
    until = formatIcsDateFloating(new Date(occurrence.getTime() - 1000));
  } else {
    until = formatIcsDateUtc(new Date(occurrence.getTime() - 1000));
  }
  const parts = loc.lines[rruleIdx]
    .slice('RRULE:'.length)
    .split(';')
    .filter((p) => p && !/^(UNTIL|COUNT)=/i.test(p));
  const lines = [...loc.lines];
  lines[rruleIdx] = `RRULE:${[...parts, `UNTIL=${until}`].join(';')}`;
  // UNTIL does not end extra dates (RDATE): those from the occurrence on go
  // too, or they would still show, and twice after a split.
  for (let i = loc.masterStart + 1; i < loc.masterEnd; i++) {
    if (!/^RDATE[;:]/i.test(lines[i])) continue;
    const head = lines[i].slice(0, colonOf(lines[i]));
    const kept = getPropValue(lines[i])
      .split(',')
      .filter((v) => {
        const at = parseIcalDate(`${head}:${v.trim()}`);
        return !at || at.getTime() < occurrence.getTime();
      });
    lines[i] = kept.length ? `${head}:${kept.join(',')}` : '';
  }

  // Drop overrides for occurrences the series no longer has
  const out: string[] = [];
  let buf: string[] | null = null;
  let dropBuf = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === '') continue;
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT' && i !== loc.masterStart) {
      buf = [line];
      dropBuf = false;
      continue;
    }
    if (buf) {
      buf.push(line);
      if (/^RECURRENCE-ID[;:]/i.test(line)) {
        const rid = parseIcalDate(line);
        if (rid && rid.getTime() >= occurrence.getTime()) dropBuf = true;
      }
      if (upper === 'END:VEVENT') {
        if (!dropBuf) out.push(...buf);
        buf = null;
      }
      continue;
    }
    out.push(line);
  }
  return out.join('\r\n') + '\r\n';
}

export interface OverridePayload {
  summary?: string;
  description?: string;
  location?: string;
  url?: string;
  start: Date;
  end: Date;
  reminderMinutes?: number;
  /**
   * The occurrence is now whole days: YYYYMMDD, the end the day after the
   * last (exclusive, as DTEND is). `start` and `end` are then not used.
   */
  allDay?: { start: string; end: string };
  /** The attendees in the form, and the ones it opened with. */
  attendees?: string[];
  attendeesBefore?: string[];
}

function escapeIcsText(val: string): string {
  return (val || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

/** Where the override of an occurrence begins and ends, or null when it has none. */
function locateOverride(lines: string[], occurrence: Date): { start: number; end: number } | null {
  let start = -1;
  let found = false;
  for (let i = 0; i < lines.length; i++) {
    const upper = lines[i].toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      start = i;
      found = false;
    } else if (start !== -1 && /^RECURRENCE-ID[;:]/i.test(lines[i])) {
      found = parseIcalDate(lines[i])?.getTime() === occurrence.getTime();
    } else if (upper === 'END:VEVENT') {
      if (found) return { start, end: i };
      start = -1;
    }
  }
  return null;
}

/**
 * The series with an override VEVENT for the given occurrence, which says
 * what the series says for that date until something is changed in it. An
 * override is a whole event (RFC 5545 3.8.4.4), so it starts as a copy of
 * the master, organizer and attendees included. One that is already there is
 * left as it is.
 */
export function withOverrideAt(masterIcal: string, occurrence: Date): string {
  const loc = locateMaster(masterIcal);
  const dtstart = parseIcalDate(loc?.dtstartLine);
  if (!loc || !dtstart || locateOverride(loc.lines, occurrence)) return masterIcal;
  const master = loc.lines.slice(loc.masterStart + 1, loc.masterEnd);
  // The override shares the master's UID
  if (!getPropValue(findProp(ownProps(master), 'UID'))) {
    debug('withOverrideAt: master has no UID, refusing to write override');
    return masterIcal;
  }
  // RECURRENCE-ID names the occurrence the way the master's DTSTART does.
  const override = [
    'BEGIN:VEVENT',
    `RECURRENCE-ID${dateParams(detectIcsDateFormat(loc.dtstartLine))}:${formatOccurrenceForReference(occurrence, loc.dtstartLine)}`,
    ...master
      .filter((line) => !/^(RRULE|EXRULE|RDATE|EXDATE)[;:]/i.test(line))
      .map((line) =>
        /^(DTSTART|DTEND)[;:]/i.test(line) ? timeAtOccurrence(line, dtstart, occurrence) : line,
      ),
    'END:VEVENT',
  ];
  const out = [...loc.lines];
  out.splice(loc.vcalendarEnd, 0, ...override);
  return out.join('\r\n') + '\r\n';
}

/**
 * Write the user's edit of one occurrence into its override VEVENT, which is
 * added when there is none yet (see withOverrideAt). Only what the form
 * decides is replaced: the organizer, each attendee's answer, categories and
 * whatever another app added stay.
 *
 * Used by "Edit this event" on a recurring instance.
 */
export function addOverrideToMaster(
  masterIcal: string,
  occurrence: Date,
  payload: OverridePayload,
): string {
  const loc = locateMaster(masterIcal);
  const lines = unfoldIcs(withOverrideAt(masterIcal, occurrence));
  const at = locateOverride(lines, occurrence);
  if (!loc || !at) return masterIcal;
  const fmt = detectIcsDateFormat(loc.dtstartLine);

  // DTSTART/DTEND in the same zone as the master, so the override round-trips
  // through every CalDAV client. An occurrence made all-day is whole days;
  // one given times in an all-day series is in UTC, since a plain date would
  // lose the time.
  let dtstartOut: string;
  let dtendOut: string | undefined;
  if (payload.allDay) {
    dtstartOut = `DTSTART;VALUE=DATE:${payload.allDay.start}`;
    dtendOut = `DTEND;VALUE=DATE:${payload.allDay.end}`;
  } else if (fmt.zone === 'date-only') {
    dtstartOut = `DTSTART:${formatIcsDateUtc(payload.start)}`;
    dtendOut = `DTEND:${formatIcsDateUtc(payload.end)}`;
  } else {
    const params = dateParams(fmt);
    dtstartOut = `DTSTART${params}:${formatOccurrenceForReference(payload.start, loc.dtstartLine)}`;
    dtendOut = `DTEND${params}:${formatOccurrenceForReference(payload.end, loc.dtstartLine)}`;
  }
  // DTEND has to be later than DTSTART: an event with no length has none
  // (RFC 5545 sections 3.6.1 and 3.8.2.2).
  if (!payload.allDay && payload.end <= payload.start) dtendOut = undefined;

  const edited: string[] = [
    'BEGIN:VEVENT',
    `UID:${getPropValue(findProp(loc.lines.slice(loc.masterStart), 'UID'))}`,
    `DTSTAMP:${formatIcsDateUtc(new Date())}`,
    dtstartOut,
    ...(dtendOut ? [dtendOut] : []),
  ];
  if (payload.summary) edited.push(`SUMMARY:${escapeIcsText(payload.summary)}`);
  if (payload.description) edited.push(`DESCRIPTION:${escapeIcsText(payload.description)}`);
  if (payload.location) edited.push(`LOCATION:${escapeIcsText(payload.location)}`);
  // URL is a URI, not TEXT (RFC 5545 3.8.4.6): a comma in it is not escaped,
  // and it is read back as written. Only line breaks are taken out.
  if (payload.url) edited.push(`URL:${payload.url.replace(/[\r\n]+/g, '')}`);
  // Only who was added or removed in the form: it shows the people of the
  // series, who may not be the ones of this date.
  const { attendees = [], attendeesBefore = [] } = payload;
  for (const email of attendees) {
    if (!attendeesBefore.includes(email)) {
      edited.push(`ATTENDEE;CN=${email}:mailto:${email}`);
    }
  }
  if (payload.reminderMinutes && payload.reminderMinutes > 0) {
    edited.push(
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${escapeIcsText(payload.summary || 'Event reminder')}`,
      `TRIGGER:-PT${Math.max(1, Math.round(payload.reminderMinutes))}M`,
      'END:VALARM',
    );
  }
  edited.push('END:VEVENT');

  const calendar = (event: string[]) => ['BEGIN:VCALENDAR', ...event, 'END:VCALENDAR'].join('\r\n');
  const stored = lines.slice(at.start, at.end + 1);
  const isRid = (line: string) => /^RECURRENCE-ID[;:]/i.test(line);
  const merged = unfoldIcs(
    mergeEditedIcal(calendar(stored.filter((line) => !isRid(line))), calendar(edited), {
      attendeesBefore: attendeesBefore.filter((email) => !attendees.includes(email)),
    }),
  ).slice(1, -1);
  merged.splice(1, 0, stored.find(isRid)!);
  lines.splice(at.start, at.end - at.start + 1, ...merged);
  return lines.join('\r\n') + '\r\n';
}

/** The blocks of one component kind, each from its BEGIN line to its END line. */
function blocksOf(lines: string[], kind: string): string[][] {
  const blocks: string[][] = [];
  let block: string[] | null = null;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === `BEGIN:${kind}`) block = [];
    block?.push(line);
    if (upper === `END:${kind}` && block) {
      blocks.push(block);
      block = null;
    }
  }
  return blocks;
}

/**
 * A stored series with an invitation for some of its occurrences applied
 * (RFC 5546 sections 3.2.2 and 3.2.5): each VEVENT of `inviteIcal` with a
 * RECURRENCE-ID takes the place of that occurrence, or with `cancelled` the
 * occurrence is left out of the series. The rest of the series is kept.
 *
 * Returns '' when no event is left: the stored object held only the
 * cancelled occurrences.
 */
export function applyOccurrenceInvite(
  storedIcal: string,
  inviteIcal: string,
  cancelled: boolean,
): string {
  const inviteLines = unfoldIcs(inviteIcal);
  const invited = new Map<number, string[]>();
  for (const block of blocksOf(inviteLines, 'VEVENT')) {
    const occurrence = parseIcalDate(findProp(block, 'RECURRENCE-ID'));
    if (occurrence) invited.set(occurrence.getTime(), block);
  }
  if (!invited.size) return storedIcal;

  let base = storedIcal;
  if (cancelled) {
    for (const time of invited.keys()) base = addExdateToMaster(base, new Date(time));
  }
  // Everything but the events, which go back in before the end.
  const out: string[] = [];
  let inEvent = false;
  for (const line of unfoldIcs(base)) {
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') inEvent = true;
    if (!inEvent) out.push(line);
    if (upper === 'END:VEVENT') inEvent = false;
  }
  const events = blocksOf(unfoldIcs(base), 'VEVENT').filter((block) => {
    const occurrence = parseIcalDate(findProp(block, 'RECURRENCE-ID'));
    return !occurrence || !invited.has(occurrence.getTime());
  });
  const zones: string[][] = [];
  if (!cancelled) {
    events.push(...invited.values());
    // The zones the new times are in, where the stored series has none.
    const known = new Set(blocksOf(out, 'VTIMEZONE').map((zone) => findProp(zone, 'TZID')));
    zones.push(
      ...blocksOf(inviteLines, 'VTIMEZONE').filter((zone) => !known.has(findProp(zone, 'TZID'))),
    );
  }
  if (!events.length) return '';
  const end = out.findIndex((line) => line.toUpperCase() === 'END:VCALENDAR');
  if (end === -1) return storedIcal;
  out.splice(end, 0, ...zones.flat(), ...events.flat());
  return out.join('\r\n') + '\r\n';
}
