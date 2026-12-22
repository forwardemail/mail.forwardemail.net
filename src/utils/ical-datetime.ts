/**
 * ical-datetime.ts — pure iCalendar date/time builders that are intentionally
 * independent of the host (device) timezone.
 *
 * Why this exists: the calendar save path used to build JS `Date` objects from
 * the wall-clock components the user typed (`new Date(y, m, d, h, min)`), which
 * JavaScript interprets in the *device* zone, then re-expressed that instant in
 * the user-selected zone for the `DTSTART;TZID=` line. When the device zone and
 * the selected zone differed, the saved wall-clock drifted by
 * (selectedOffset − deviceOffset) — e.g. a phone on America/Phoenix (no DST)
 * saving an America/Denver event in summer landed exactly 1 hour ahead. And
 * "all-day" events were emitted as midnight→23:59 DATE-TIME values instead of
 * RFC 5545 `VALUE=DATE`, so they rendered as spanning two days.
 *
 * These helpers work on the literal components / the selected zone directly, so
 * the wall-clock the user types is preserved verbatim and all-day events use the
 * correct date-only form. Pure + side-effect free so they can be unit tested.
 */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{1,2}):(\d{2})$/;
const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 'YYYY-MM-DD' → 'YYYYMMDD' (iCal DATE value). Returns '' on bad input. */
export function toICalDate(dateStr: string): string {
  const m = DATE_RE.exec(String(dateStr || '').trim());
  return m ? `${m[1]}${m[2]}${m[3]}` : '';
}

/**
 * Add `days` to a 'YYYY-MM-DD' date and return 'YYYY-MM-DD'. Uses UTC math so it
 * never depends on the host zone (negative days supported). '' on bad input.
 */
export function addDaysISO(dateStr: string, days: number): string {
  const m = DATE_RE.exec(String(dateStr || '').trim());
  if (!m) return '';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  d.setUTCDate(d.getUTCDate() + days);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/**
 * Build the all-day DTSTART/DTEND pair as iCal DATE values ('YYYYMMDD').
 * RFC 5545 §3.8.2.2: DTEND is exclusive, so a single-day event ends on the
 * *next* day. `endDate` (inclusive last day) defaults to `startDate`.
 * Returns null on bad input.
 */
export function buildAllDayRange(
  startDate: string,
  endDate?: string,
): { dtstart: string; dtend: string } | null {
  const dtstart = toICalDate(startDate);
  if (!dtstart) return null;
  const lastDay = endDate && String(endDate).trim() ? endDate : startDate;
  const exclusiveEndISO = addDaysISO(lastDay, 1);
  const dtend = toICalDate(exclusiveEndISO);
  return dtend ? { dtstart, dtend } : null;
}

/**
 * Build a timed wall-clock value 'YYYYMMDDTHHMMSS' directly from the typed
 * date ('YYYY-MM-DD') + 24-hour time ('H:MM' or 'HH:MM') components.
 *
 * Crucially this does NOT route through a JS `Date` instant, so the value is the
 * literal wall-clock the user entered, independent of the device zone. Tag the
 * result with `;TZID=<selected zone>`. Returns '' on bad input.
 */
export function buildLocalDateTime(dateStr: string, time24: string): string {
  const dm = DATE_RE.exec(String(dateStr || '').trim());
  const tm = TIME_RE.exec(String(time24 || '').trim());
  if (!dm || !tm) return '';
  const hh = pad2(Math.min(23, Math.max(0, Number(tm[1]))));
  const mm = pad2(Math.min(59, Math.max(0, Number(tm[2]))));
  return `${dm[1]}${dm[2]}${dm[3]}T${hh}${mm}00`;
}

/**
 * The IANA zone of each Windows zone name. Outlook and Exchange write these
 * as the TZID, and the runtime only knows IANA names. The server has the same
 * list (helpers/generate-vtimezone.js), from Unicode CLDR windowsZones.xml.
 */
const WINDOWS_ZONES: Record<string, string> = {
  'Dateline Standard Time': 'Etc/GMT+12',
  'UTC-11': 'Etc/GMT+11',
  'Aleutian Standard Time': 'America/Adak',
  'Hawaiian Standard Time': 'Pacific/Honolulu',
  'Marquesas Standard Time': 'Pacific/Marquesas',
  'Alaskan Standard Time': 'America/Anchorage',
  'UTC-09': 'Etc/GMT+9',
  'Pacific Standard Time (Mexico)': 'America/Tijuana',
  'UTC-08': 'Etc/GMT+8',
  'Pacific Standard Time': 'America/Los_Angeles',
  'US Mountain Standard Time': 'America/Phoenix',
  'Mountain Standard Time (Mexico)': 'America/Chihuahua',
  'Mountain Standard Time': 'America/Denver',
  'Central America Standard Time': 'America/Guatemala',
  'Central Standard Time': 'America/Chicago',
  'Easter Island Standard Time': 'Pacific/Easter',
  'Central Standard Time (Mexico)': 'America/Mexico_City',
  'Canada Central Standard Time': 'America/Regina',
  'SA Pacific Standard Time': 'America/Bogota',
  'Eastern Standard Time (Mexico)': 'America/Cancun',
  'Eastern Standard Time': 'America/New_York',
  'Haiti Standard Time': 'America/Port-au-Prince',
  'Cuba Standard Time': 'America/Havana',
  'US Eastern Standard Time': 'America/Indianapolis',
  'Turks And Caicos Standard Time': 'America/Grand_Turk',
  'Paraguay Standard Time': 'America/Asuncion',
  'Atlantic Standard Time': 'America/Halifax',
  'Venezuela Standard Time': 'America/Caracas',
  'Central Brazilian Standard Time': 'America/Cuiaba',
  'SA Western Standard Time': 'America/La_Paz',
  'Pacific SA Standard Time': 'America/Santiago',
  'Newfoundland Standard Time': 'America/St_Johns',
  'Tocantins Standard Time': 'America/Araguaina',
  'E. South America Standard Time': 'America/Sao_Paulo',
  'SA Eastern Standard Time': 'America/Cayenne',
  'Argentina Standard Time': 'America/Buenos_Aires',
  'Greenland Standard Time': 'America/Godthab',
  'Montevideo Standard Time': 'America/Montevideo',
  'Magallanes Standard Time': 'America/Punta_Arenas',
  'Saint Pierre Standard Time': 'America/Miquelon',
  'Bahia Standard Time': 'America/Bahia',
  'UTC-02': 'Etc/GMT+2',
  'Azores Standard Time': 'Atlantic/Azores',
  'Cape Verde Standard Time': 'Atlantic/Cape_Verde',
  'GMT Standard Time': 'Europe/London',
  'Greenwich Standard Time': 'Atlantic/Reykjavik',
  'Sao Tome Standard Time': 'Africa/Sao_Tome',
  'Morocco Standard Time': 'Africa/Casablanca',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Central Europe Standard Time': 'Europe/Budapest',
  'Romance Standard Time': 'Europe/Paris',
  'Central European Standard Time': 'Europe/Warsaw',
  'W. Central Africa Standard Time': 'Africa/Lagos',
  'Jordan Standard Time': 'Asia/Amman',
  'GTB Standard Time': 'Europe/Bucharest',
  'Middle East Standard Time': 'Asia/Beirut',
  'Egypt Standard Time': 'Africa/Cairo',
  'E. Europe Standard Time': 'Europe/Chisinau',
  'Syria Standard Time': 'Asia/Damascus',
  'West Bank Standard Time': 'Asia/Hebron',
  'South Africa Standard Time': 'Africa/Johannesburg',
  'FLE Standard Time': 'Europe/Kiev',
  'Israel Standard Time': 'Asia/Jerusalem',
  'Kaliningrad Standard Time': 'Europe/Kaliningrad',
  'Sudan Standard Time': 'Africa/Khartoum',
  'Libya Standard Time': 'Africa/Tripoli',
  'Namibia Standard Time': 'Africa/Windhoek',
  'Arabic Standard Time': 'Asia/Baghdad',
  'Turkey Standard Time': 'Europe/Istanbul',
  'Arab Standard Time': 'Asia/Riyadh',
  'Belarus Standard Time': 'Europe/Minsk',
  'Russian Standard Time': 'Europe/Moscow',
  'E. Africa Standard Time': 'Africa/Nairobi',
  'Iran Standard Time': 'Asia/Tehran',
  'Arabian Standard Time': 'Asia/Dubai',
  'Astrakhan Standard Time': 'Europe/Astrakhan',
  'Azerbaijan Standard Time': 'Asia/Baku',
  'Russia Time Zone 3': 'Europe/Samara',
  'Mauritius Standard Time': 'Indian/Mauritius',
  'Saratov Standard Time': 'Europe/Saratov',
  'Georgian Standard Time': 'Asia/Tbilisi',
  'Volgograd Standard Time': 'Europe/Volgograd',
  'Caucasus Standard Time': 'Asia/Yerevan',
  'Afghanistan Standard Time': 'Asia/Kabul',
  'West Asia Standard Time': 'Asia/Tashkent',
  'Ekaterinburg Standard Time': 'Asia/Yekaterinburg',
  'Pakistan Standard Time': 'Asia/Karachi',
  'Qyzylorda Standard Time': 'Asia/Qyzylorda',
  'India Standard Time': 'Asia/Calcutta',
  'Sri Lanka Standard Time': 'Asia/Colombo',
  'Nepal Standard Time': 'Asia/Katmandu',
  'Central Asia Standard Time': 'Asia/Almaty',
  'Bangladesh Standard Time': 'Asia/Dhaka',
  'Omsk Standard Time': 'Asia/Omsk',
  'Myanmar Standard Time': 'Asia/Rangoon',
  'SE Asia Standard Time': 'Asia/Bangkok',
  'Altai Standard Time': 'Asia/Barnaul',
  'W. Mongolia Standard Time': 'Asia/Hovd',
  'North Asia Standard Time': 'Asia/Krasnoyarsk',
  'N. Central Asia Standard Time': 'Asia/Novosibirsk',
  'Tomsk Standard Time': 'Asia/Tomsk',
  'China Standard Time': 'Asia/Shanghai',
  'North Asia East Standard Time': 'Asia/Irkutsk',
  'Singapore Standard Time': 'Asia/Singapore',
  'W. Australia Standard Time': 'Australia/Perth',
  'Taipei Standard Time': 'Asia/Taipei',
  'Ulaanbaatar Standard Time': 'Asia/Ulaanbaatar',
  'Aus Central W. Standard Time': 'Australia/Eucla',
  'Transbaikal Standard Time': 'Asia/Chita',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'North Korea Standard Time': 'Asia/Pyongyang',
  'Korea Standard Time': 'Asia/Seoul',
  'Yakutsk Standard Time': 'Asia/Yakutsk',
  'Cen. Australia Standard Time': 'Australia/Adelaide',
  'AUS Central Standard Time': 'Australia/Darwin',
  'E. Australia Standard Time': 'Australia/Brisbane',
  'AUS Eastern Standard Time': 'Australia/Sydney',
  'West Pacific Standard Time': 'Pacific/Port_Moresby',
  'Tasmania Standard Time': 'Australia/Hobart',
  'Vladivostok Standard Time': 'Asia/Vladivostok',
  'Lord Howe Standard Time': 'Australia/Lord_Howe',
  'Bougainville Standard Time': 'Pacific/Bougainville',
  'Russia Time Zone 10': 'Asia/Srednekolymsk',
  'Magadan Standard Time': 'Asia/Magadan',
  'Norfolk Standard Time': 'Pacific/Norfolk',
  'Sakhalin Standard Time': 'Asia/Sakhalin',
  'Central Pacific Standard Time': 'Pacific/Guadalcanal',
  'Russia Time Zone 11': 'Asia/Kamchatka',
  'New Zealand Standard Time': 'Pacific/Auckland',
  'UTC+12': 'Etc/GMT-12',
  'Fiji Standard Time': 'Pacific/Fiji',
  'Chatham Islands Standard Time': 'Pacific/Chatham',
  'UTC+13': 'Etc/GMT-13',
  'Tonga Standard Time': 'Pacific/Tongatapu',
  'Samoa Standard Time': 'Pacific/Apia',
  'Line Islands Standard Time': 'Pacific/Kiritimati',
  'Yukon Standard Time': 'America/Whitehorse',
  'Mid-Atlantic Standard Time': 'Etc/GMT+2',
  'South Sudan Standard Time': 'Africa/Juba',
  'Kamchatka Standard Time': 'Asia/Kamchatka',
  // The names Windows shows for the common ones, which Outlook also writes,
  // after an offset: "(UTC-05:00) Eastern Time (US & Canada)"
  Hawaii: 'Pacific/Honolulu',
  Alaska: 'America/Anchorage',
  'Pacific Time (US & Canada)': 'America/Los_Angeles',
  Arizona: 'America/Phoenix',
  'Mountain Time (US & Canada)': 'America/Denver',
  'Central Time (US & Canada)': 'America/Chicago',
  'Eastern Time (US & Canada)': 'America/New_York',
  'Atlantic Time (Canada)': 'America/Halifax',
  Newfoundland: 'America/St_Johns',
  Brasilia: 'America/Sao_Paulo',
  'Dublin, Edinburgh, Lisbon, London': 'Europe/London',
  'Amsterdam, Berlin, Bern, Rome, Stockholm, Vienna': 'Europe/Berlin',
  'Belgrade, Bratislava, Budapest, Ljubljana, Prague': 'Europe/Budapest',
  'Brussels, Copenhagen, Madrid, Paris': 'Europe/Paris',
  'Sarajevo, Skopje, Warsaw, Zagreb': 'Europe/Warsaw',
  'Athens, Bucharest': 'Europe/Bucharest',
  'Helsinki, Kyiv, Riga, Sofia, Tallinn, Vilnius': 'Europe/Kiev',
  Jerusalem: 'Asia/Jerusalem',
  Istanbul: 'Europe/Istanbul',
  'Moscow, St. Petersburg': 'Europe/Moscow',
  'Abu Dhabi, Muscat': 'Asia/Dubai',
  'Chennai, Kolkata, Mumbai, New Delhi': 'Asia/Calcutta',
  'Bangkok, Hanoi, Jakarta': 'Asia/Bangkok',
  'Beijing, Chongqing, Hong Kong, Urumqi': 'Asia/Shanghai',
  'Kuala Lumpur, Singapore': 'Asia/Singapore',
  Perth: 'Australia/Perth',
  'Osaka, Sapporo, Tokyo': 'Asia/Tokyo',
  Seoul: 'Asia/Seoul',
  Brisbane: 'Australia/Brisbane',
  'Canberra, Melbourne, Sydney': 'Australia/Sydney',
  'Auckland, Wellington': 'Pacific/Auckland',
};
const windowsZones = new Map(
  Object.entries(WINDOWS_ZONES).map(([name, zone]) => [name.toLowerCase(), zone]),
);

/**
 * The zone name to give Intl for a TZID: the IANA zone of a Windows name, and
 * any other name as it is. A TZID is stored and written back as it was.
 */
export function ianaZone(tzid: string): string {
  const name = tzid
    .replace(/^\/microsoft\/|^tzone:\/\/microsoft\//i, '')
    .replace(/^\((?:UTC|GMT)[^)]*\)\s*/i, '')
    .trim()
    .toLowerCase();
  if (name === 'utc') return 'UTC';
  return windowsZones.get(name) ?? tzid;
}

/** The TZID parameter for a zone, quoted where its name needs it (RFC 5545 3.2). */
export const tzidParam = (tzid: string): string =>
  /[:;,]/.test(tzid) ? `;TZID="${tzid}"` : `;TZID=${tzid}`;

/**
 * One formatter per zone. Making an Intl.DateTimeFormat costs far more than
 * using one, and a calendar of series kept in a zone asks for offsets
 * thousands of times each time it is drawn. A zone the runtime does not know
 * throws here, as it did when the formatter was made on each call.
 */
const zoneFormatters = new Map<string, Intl.DateTimeFormat>();
function zoneFormatter(tzid: string): Intl.DateTimeFormat {
  let dtf = zoneFormatters.get(tzid);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: ianaZone(tzid),
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    zoneFormatters.set(tzid, dtf);
  }
  return dtf;
}

/**
 * UTC offset in minutes (positive east of UTC) of a zone (an IANA name, or a
 * Windows one) at an instant.
 * Returns null when the runtime cannot resolve the zone. Callers must not
 * treat that as zero: a silent zero here sent the typed wall-clock to the
 * server as a UTC instant, which showed up hours off on every device.
 */
export function zoneOffsetMinutes(tzid: string, at: Date): number | null {
  if (!tzid) return null;
  if (tzid === 'UTC') return 0;
  try {
    const dtf = zoneFormatter(tzid);
    const m: Record<string, string> = {};
    for (const part of dtf.formatToParts(at)) m[part.type] = part.value;
    const asUtc = Date.UTC(
      Number(m.year),
      Number(m.month) - 1,
      Number(m.day),
      Number(m.hour) === 24 ? 0 : Number(m.hour),
      Number(m.minute),
      Number(m.second),
    );
    if (!Number.isFinite(asUtc)) return null;
    return Math.round((asUtc - at.getTime()) / 60000);
  } catch {
    return null;
  }
}

/**
 * The device's IANA zone, validated. Returns '' when the runtime reports a
 * zone it cannot itself resolve, or one whose offset disagrees with the
 * clock the JS engine actually uses. Some Android WebViews report 'UTC' or
 * 'Etc/Unknown' from Intl when the zone lookup fails; stamping that on an
 * event turned "8:00 AM" into "8:00 UTC" and rendered it at 2:00 AM. With an
 * empty zone the calendar falls back to device-local instants, which are
 * always right for the device that typed the time.
 */
export function detectDeviceTimezone(now: Date = new Date()): string {
  let tz = '';
  try {
    tz = String(Intl.DateTimeFormat().resolvedOptions().timeZone || '').trim();
  } catch {
    return '';
  }
  if (!tz || /unknown/i.test(tz)) return '';
  const viaZone = zoneOffsetMinutes(tz, now);
  if (viaZone == null) return '';
  if (viaZone !== -now.getTimezoneOffset()) return '';
  return tz;
}

/**
 * Convert a wall-clock (date 'YYYY-MM-DD' + time 'H:MM'/'HH:MM') *in the given
 * IANA zone* to the corresponding UTC instant. Two-pass so it settles correctly
 * around DST transitions. Used to produce a UTC ISO for optimistic rendering /
 * caching that matches the persisted `DTSTART;TZID=` wall-clock. An explicit
 * 'UTC' zone treats the components as UTC. Returns null on bad input, when no
 * zone is given, or when the zone cannot be resolved, so the caller can fall
 * back to the device clock instead of silently using UTC.
 */
export function zonedWallClockToUTC(dateStr: string, time24: string, tzid?: string): Date | null {
  const dm = DATE_RE.exec(String(dateStr || '').trim());
  const tm = TIME_RE.exec(String(time24 || '').trim());
  if (!dm || !tm) return null;
  const guess = Date.UTC(
    Number(dm[1]),
    Number(dm[2]) - 1,
    Number(dm[3]),
    Number(tm[1]),
    Number(tm[2]),
  );
  if (!tzid) return null;
  if (tzid === 'UTC') return new Date(guess);
  let offset = zoneOffsetMinutes(tzid, new Date(guess));
  if (offset == null) return null;
  let utc = guess - offset * 60000;
  // Re-evaluate at the refined instant: the offset can differ across a DST jump.
  offset = zoneOffsetMinutes(tzid, new Date(utc));
  if (offset == null) return null;
  utc = guess - offset * 60000;
  return new Date(utc);
}

/**
 * The same wall-clock interpreted on the device's own clock. This is the
 * fallback when no zone can be trusted: it is exactly what the person typing
 * the time meant on the device they typed it on. Returns null on bad input.
 */
export function deviceWallClockToUTC(dateStr: string, time24: string): Date | null {
  const dm = DATE_RE.exec(String(dateStr || '').trim());
  const tm = TIME_RE.exec(String(time24 || '').trim());
  if (!dm || !tm) return null;
  const d = new Date(
    Number(dm[1]),
    Number(dm[2]) - 1,
    Number(dm[3]),
    Number(tm[1]),
    Number(tm[2]),
    0,
    0,
  );
  return Number.isFinite(d.getTime()) ? d : null;
}

// DTSTART/DTEND carrying VALUE=DATE (all-day) — but NOT VALUE=DATE-TIME. Other
// params (TZID is illegal with VALUE=DATE, but be liberal) may appear in any
// order, hence the [^:\r\n]* spans around the VALUE=DATE token.
const DTSTART_DATE_RE = /(?:^|[\r\n])DTSTART[^:\r\n]*;VALUE=DATE(?![\w-])[^:\r\n]*:(\d{8})/i;
const DTEND_DATE_RE = /(?:^|[\r\n])DTEND[^:\r\n]*;VALUE=DATE(?![\w-])[^:\r\n]*:(\d{8})/i;

const yyyymmddToISO = (s: string): string => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;

/**
 * Detect an all-day event from raw iCalendar text by looking for
 * `DTSTART;VALUE=DATE` (date-only, not DATE-TIME). Returns the inclusive start
 * and end calendar dates as 'YYYY-MM-DD' so the renderer can draw a single-day
 * (or multi-day) all-day bar without any timezone day-shift. `endDate` is the
 * inclusive last day (iCal DTEND is exclusive, so we subtract a day); it clamps
 * to `startDate` when DTEND is missing or not after the start.
 */
export function parseAllDayFromIcal(ical: unknown): {
  allDay: boolean;
  startDate?: string;
  endDate?: string;
} {
  if (typeof ical !== 'string' || !ical) return { allDay: false };
  const ms = DTSTART_DATE_RE.exec(ical);
  if (!ms) return { allDay: false };
  const startDate = yyyymmddToISO(ms[1]);
  let endDate = startDate;
  const me = DTEND_DATE_RE.exec(ical);
  if (me) {
    const exclusive = yyyymmddToISO(me[1]);
    const inclusive = addDaysISO(exclusive, -1);
    endDate = inclusive && inclusive >= startDate ? inclusive : startDate;
  }
  return { allDay: true, startDate, endDate };
}

/** Local calendar date ('YYYY-MM-DD') of a Date, using its local components. */
export function localDateOf(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// ── VTIMEZONE synthesis ──────────────────────────────────────────────────────
//
// Why this is non-trivial: the previous generator emitted STANDARD/DAYLIGHT
// components with one-shot 1970 DTSTARTs and NO RRULE. ical.js (and the backend,
// which uses it) then treats the single most-recent transition as permanent — so
// a summer America/Denver event resolved to MST (−0700) instead of MDT (−0600),
// storing the instant 1 hour late on every round-trip (compounding if re-saved).
// We must emit RECURRING transitions (FREQ=YEARLY...) so the right offset applies
// in every DST period. Derived purely from Intl — no tzdata dependency.

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

const fmtVtzOffset = (mins: number): string => {
  const sign = mins >= 0 ? '+' : '-';
  const abs = Math.abs(mins);
  return `${sign}${pad2(Math.floor(abs / 60))}${pad2(abs % 60)}`;
};

const zoneAbbr = (tzid: string, at: Date): string => {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: ianaZone(tzid),
      timeZoneName: 'short',
    });
    return dtf.formatToParts(at).find((p) => p.type === 'timeZoneName')?.value || '';
  } catch {
    return '';
  }
};

/**
 * Find the UTC instants in `year` where `tzid`'s offset changes (DST on/off).
 * Coarse daily scan, then binary-search each change to the second. Returns at
 * most a handful of entries; empty for zones without DST.
 */
function findZoneTransitions(
  tzid: string,
  year: number,
): Array<{ at: number; from: number; to: number }> {
  const DAY = 86_400_000;
  const start = Date.UTC(year, 0, 1);
  const end = Date.UTC(year + 1, 0, 1);
  const out: Array<{ at: number; from: number; to: number }> = [];
  // Resolution failure surfaces as a thrown error so buildVTimezone returns
  // [] rather than a VTIMEZONE built from zero offsets.
  const offsetAt = (ms: number): number => {
    const off = zoneOffsetMinutes(tzid, new Date(ms));
    if (off == null) throw new RangeError(`Cannot resolve time zone ${tzid}`);
    return off;
  };
  let prev = offsetAt(start);
  for (let t = start + DAY; t <= end; t += DAY) {
    const cur = offsetAt(t);
    if (cur !== prev) {
      let lo = t - DAY;
      let hi = t;
      while (hi - lo > 1000) {
        const mid = lo + Math.floor((hi - lo) / 2);
        if (offsetAt(mid) === prev) lo = mid;
        else hi = mid;
      }
      out.push({ at: hi, from: prev, to: offsetAt(hi) });
      prev = offsetAt(hi);
    }
  }
  return out;
}

// Anchor transition DTSTARTs in a base year so every modern event has a
// preceding occurrence — ical.js (RFC 5545) projects an RRULE forward from
// DTSTART but NOT backward, so a same-year anchor leaves pre-first-transition
// dates (e.g. January) unresolved (offset 0). The yearly RRULE carries the rule
// forward to every year.
const VTZ_ANCHOR_YEAR = 1970;

/** The `nth` (1..4, or -1 for last) `weekday` (0=Sun) of a month, as a UTC Date. */
function nthWeekdayOfMonth(year: number, month1: number, nth: number, weekday: number): Date {
  if (nth === -1) {
    const lastDom = new Date(Date.UTC(year, month1, 0)).getUTCDate();
    const lastDow = new Date(Date.UTC(year, month1 - 1, lastDom)).getUTCDay();
    return new Date(Date.UTC(year, month1 - 1, lastDom - ((lastDow - weekday + 7) % 7)));
  }
  const firstDow = new Date(Date.UTC(year, month1 - 1, 1)).getUTCDay();
  return new Date(Date.UTC(year, month1 - 1, 1 + ((weekday - firstDow + 7) % 7) + (nth - 1) * 7));
}

function transitionComponent(
  kind: 'STANDARD' | 'DAYLIGHT',
  tr: { at: number; from: number; to: number },
  tzid: string,
): string[] {
  // The transition's wall-clock is its instant in the *from* offset.
  const wall = new Date(tr.at + tr.from * 60_000);
  const weekday = wall.getUTCDay();
  const month = wall.getUTCMonth() + 1;
  const dom = wall.getUTCDate();
  const daysInMonth = new Date(Date.UTC(wall.getUTCFullYear(), month, 0)).getUTCDate();
  // Last-of-month (EU rule) -> -1; otherwise the nth occurrence (US rule).
  const nth = dom > daysInMonth - 7 ? -1 : Math.floor((dom - 1) / 7) + 1;
  // Keep the wall-clock time-of-day, but anchor the DATE in the base year.
  const anchor = nthWeekdayOfMonth(VTZ_ANCHOR_YEAR, month, nth, weekday);
  const dtstart =
    `${anchor.getUTCFullYear()}${pad2(month)}${pad2(anchor.getUTCDate())}` +
    `T${pad2(wall.getUTCHours())}${pad2(wall.getUTCMinutes())}${pad2(wall.getUTCSeconds())}`;
  return [
    `BEGIN:${kind}`,
    `DTSTART:${dtstart}`,
    `RRULE:FREQ=YEARLY;BYMONTH=${month};BYDAY=${nth}${WEEKDAYS[weekday]}`,
    `TZOFFSETFROM:${fmtVtzOffset(tr.from)}`,
    `TZOFFSETTO:${fmtVtzOffset(tr.to)}`,
    `TZNAME:${zoneAbbr(tzid, new Date(tr.at)) || kind}`,
    `END:${kind}`,
  ];
}

/**
 * Synthesize a valid RFC 5545 VTIMEZONE for an IANA zone, with RECURRING
 * STANDARD/DAYLIGHT transitions so parsers resolve the correct offset in every
 * DST period (the prior no-RRULE form caused a 1h drift). Zones without DST get
 * a single fixed STANDARD. Returns [] for '' / 'UTC'. `year` defaults to the
 * current year; the yearly RRULE makes it apply to all years.
 */
export function buildVTimezone(tzid: string, year?: number): string[] {
  if (!tzid || tzid === 'UTC') return [];
  try {
    const refYear = year ?? new Date().getUTCFullYear();
    const transitions = findZoneTransitions(tzid, refYear);
    const lines = ['BEGIN:VTIMEZONE', `TZID:${tzid.replace(/[\\;,]/g, '\\$&')}`];
    if (transitions.length < 2) {
      // No DST observed: a single permanent STANDARD offset.
      const ref = new Date(Date.UTC(refYear, 0, 15));
      const off = zoneOffsetMinutes(tzid, ref);
      // An unresolvable zone must not become a +0000 VTIMEZONE: parsers would
      // then read the TZID wall-clock as UTC.
      if (off == null) return [];
      lines.push(
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        `TZOFFSETFROM:${fmtVtzOffset(off)}`,
        `TZOFFSETTO:${fmtVtzOffset(off)}`,
        `TZNAME:${zoneAbbr(tzid, ref) || 'GMT'}`,
        'END:STANDARD',
      );
    } else {
      // Pair the year's transitions: rise in offset => DAYLIGHT, fall => STANDARD.
      for (const tr of transitions) {
        lines.push(...transitionComponent(tr.to > tr.from ? 'DAYLIGHT' : 'STANDARD', tr, tzid));
      }
    }
    lines.push('END:VTIMEZONE');
    return lines;
  } catch {
    return [];
  }
}
