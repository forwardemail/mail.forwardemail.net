import ICAL from 'ical.js';

//
// ical.js with a limit on the work a calendar object can take. Import it from
// here, never from 'ical.js'.
//
// Anyone can send an invite, and ical.js expands the rules of its VTIMEZONE
// when a time in that zone is converted or compared. How long that takes
// cannot be told from the rules (`FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30` never
// matches and never returns), and nothing can stop it from outside. The steps
// that every such loop goes through are therefore counted. (Not timed: a slow
// device would then get another time for the same event than a fast one.)
//
// All zones of one calendar object share one budget, for expanding them only:
// looking a date up in an expanded zone is a short search, so a calendar can
// have any number of dates. Once the budget is spent nothing is expanded
// again: a zone keeps the changes it has, or else has one fixed offset. An
// ordinary zone takes a few thousand steps. The server has the same rule and
// numbers (helpers/recurrence-budget.js).
//
export const MAX_ZONE_STEPS = 250_000;

// Outlook starts its zones in 1601. For a date from 1970 on, a plain yearly
// rule is only followed from here. (A leap year, for rules on 29 February.)
const FIRST_YEAR = 1968;

const spentOn = new WeakMap<object, number>();
const fromOwnStart = new WeakSet<object>();

// while a zone is expanded: the steps of its calendar object, what each one
// costs, and whether the rules are followed from their own start
let counting = false;
let steps = 0;
let stepCost = 1;
let ownStart = false;

const countSteps = (cost: number) => {
  if (!counting) return;
  steps += cost;
  if (steps > MAX_ZONE_STEPS) throw new Error('time zone takes too many steps');
};

/** `method` of `target`, counted as a step. */
function withStepCount(target: object, method: string) {
  const methods = target as Record<string, (...args: unknown[]) => unknown>;
  const original = methods[method];
  methods[method] = function (this: unknown, ...args: unknown[]) {
    countSteps(stepCost);
    return original.apply(this, args);
  };
}

withStepCount(ICAL.Time, 'daysInMonth');
withStepCount(ICAL.Time.prototype, 'dayOfYear');
withStepCount(ICAL.RecurIterator.prototype, 'ruleDayOfWeek');
withStepCount(ICAL.Timezone, 'adjust_change');

const { iterator } = ICAL.Recur.prototype;

ICAL.Recur.prototype.iterator = function (this: ICAL.Recur, start: ICAL.Time) {
  if (!counting) return iterator.call(this, start);
  // (some steps go through all values of the rule)
  const values = Object.values(this.parts as Record<string, unknown[]>).flat().length;
  stepCost += Math.floor(values / 10);
  const plain =
    this.freq === 'YEARLY' &&
    this.interval === 1 &&
    !this.count &&
    !(this.until && this.until.year < 1970) &&
    // (its weekday comes from the start)
    !('BYWEEKNO' in this.parts);
  if (!plain || start.year >= FIRST_YEAR || ownStart) {
    return iterator.call(this, start);
  }
  const later = start.clone();
  later.year = FIRST_YEAR;
  return iterator.call(this, later);
};

type ZoneChange = Pick<ICAL.Time, 'year' | 'month' | 'day' | 'hour' | 'minute' | 'second'> & {
  is_daylight: boolean;
  utcOffset: number;
  prevUtcOffset: number;
  /** The local time it starts at, as a number that sorts. */
  start: number;
};

type ZoneInternals = {
  component: ICAL.Component;
  changes: ZoneChange[];
  expandedUntilYear: number;
  _ensureCoverage(year: number): void;
  _expandComponent(observance: ICAL.Component, year: number, changes: unknown[]): unknown;
  _findNearbyChange(time: ZoneChange): number;
};

const zoneMethods = ICAL.Timezone.prototype as unknown as ZoneInternals;
const { _ensureCoverage, _expandComponent } = zoneMethods;
const { adjust_change: adjustChange } = ICAL.Timezone as unknown as {
  adjust_change(change: ZoneChange, d: number, h: number, m: number, s: number): void;
};

const sortable = ({ year, month, day, hour, minute, second }: ZoneChange) =>
  ((((year * 100 + month) * 100 + day) * 100 + hour) * 100 + minute) * 100 + second;

/** Order the changes by the local time ical.js compares them by. */
function sortChanges(changes: ZoneChange[]) {
  for (const change of changes) {
    const local = { ...change };
    adjustChange(local, 0, 0, 0, Math.min(change.utcOffset, change.prevUtcOffset));
    change.start = sortable(local);
  }
  changes.sort((a, b) => a.start - b.start);
}

/** The standard offset a zone names, as its only change. */
function fixedOffsetOf(zone: ZoneInternals): ZoneChange {
  const part = zone.component.getFirstSubcomponent('standard');
  const value = part?.getFirstPropertyValue('tzoffsetto') as ICAL.UtcOffset | null | undefined;
  const offset = value?.toSeconds?.() || 0;
  return {
    year: -1,
    month: 1,
    day: 1,
    hour: 0,
    minute: 0,
    second: 0,
    is_daylight: false,
    utcOffset: offset,
    prevUtcOffset: offset,
    start: -Infinity,
  };
}

zoneMethods._ensureCoverage = function (this: ZoneInternals, year: number) {
  if (year < 1970 && !fromOwnStart.has(this)) {
    fromOwnStart.add(this);
    this.expandedUntilYear = 0;
  }
  const { changes, expandedUntilYear } = this;
  if (expandedUntilYear > 0 && expandedUntilYear >= year) return;

  // (a rule can start at a time in another zone, which is then expanded on
  // the steps of this one)
  const outer = { counting, stepCost, ownStart };
  const owner = (this.component as unknown as { parent?: object }).parent || this.component;
  if (!counting) steps = spentOn.get(owner) || 0;
  counting = true;
  stepCost = 1;
  ownStart = fromOwnStart.has(this);
  // (each expansion adds all changes since the start)
  this.changes = [];
  // (a rule can start at a time in its own zone)
  this.expandedUntilYear = Infinity;
  try {
    countSteps(1);
    // (the next ones go further ahead, so dates years apart need few of them)
    _ensureCoverage.call(this, changes.length ? year + 30 : year);
    sortChanges(this.changes);
  } catch {
    // (out of steps, or a rule that ical.js cannot read)
    this.changes = changes.length ? changes : [fixedOffsetOf(this)];
    this.expandedUntilYear = Infinity;
  } finally {
    ({ counting, stepCost, ownStart } = outer);
    if (!counting) spentOn.set(owner, steps);
  }
};

zoneMethods._expandComponent = function (this: ZoneInternals, observance, year, changes) {
  const { length } = observance.jCal[1] as unknown[];
  stepCost = 1;
  countSteps(1 + length);
  // (some steps go through all its properties)
  stepCost += Math.floor(length / 100);
  return _expandComponent.call(this, observance, year, changes);
};

/** The last change before a time: ical.js walks the changes from there. */
zoneMethods._findNearbyChange = function (this: ZoneInternals, time) {
  const at = sortable(time);
  let low = 0;
  let high = this.changes.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (this.changes[middle].start <= at) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, low - 1);
};

// A time is normalized month by month, which does not end in any useful time
// for `DURATION:P999999999999999D`. The Gregorian calendar repeats every 400
// years, so whole cycles are skipped, and a date past those JavaScript has
// (100 million days from 1970) is an invalid one.
const CYCLE_DAYS = 146_097;
const MAX_DAYS = 1e9;
const { adjust } = ICAL.Time.prototype;

type TimeParts = Pick<ICAL.Time, 'year' | 'day' | 'hour' | 'minute' | 'second' | 'isDate'>;

ICAL.Time.prototype.adjust = function (
  this: ICAL.Time,
  days: number,
  hours: number,
  minutes: number,
  seconds: number,
  other?: number,
) {
  // (typed as a number, but these are the parts of a time)
  const time = (other || (this as unknown as { _time: unknown })._time) as TimeParts;
  let total = time.day + days;
  if (!time.isDate) {
    total +=
      (time.hour + hours) / 24 + (time.minute + minutes) / 1440 + (time.second + seconds) / 86_400;
  }
  if (Math.abs(total) > MAX_DAYS) {
    time.day = Number.NaN;
  } else if (Math.abs(total) > CYCLE_DAYS) {
    const cycles = Math.trunc(total / CYCLE_DAYS);
    time.day -= cycles * CYCLE_DAYS;
    time.year += cycles * 400;
  }
  return adjust.call(this, days, hours, minutes, seconds, other);
};

export default ICAL;
