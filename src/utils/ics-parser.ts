import ICAL from './ical';
import { zonedWallClockToUTC } from './ical-datetime';
import { expandRecurringMaster, parseIcalDate, withOverrideAt } from './recurrence';

export interface InviteAttendee {
  name?: string;
  email: string;
  partstat?: string;
  role?: string;
  rsvp?: boolean;
}

export interface InviteOrganizer {
  name?: string;
  email?: string;
}

export interface ParsedInvite {
  uid: string;
  summary: string;
  description: string;
  location: string;
  url: string;
  organizer: InviteOrganizer | null;
  attendees: InviteAttendee[];
  startDate: Date | null;
  endDate: Date | null;
  allDay: boolean;
  method: string;
  recurrence: string | null;
  /** Only about some occurrences of a series, not the series itself. */
  occurrenceOnly: boolean;
  raw: string;
}

const stripMailto = (value: unknown): string => {
  const s = typeof value === 'string' ? value : '';
  return s.replace(/^mailto:/i, '').trim();
};

const readPersonProperty = (
  prop: ICAL.Property | null | undefined,
): { name?: string; email: string } | null => {
  if (!prop) return null;
  const email = stripMailto(prop.getFirstValue());
  if (!email) return null;
  const name = (prop.getParameter('cn') as string | undefined) || undefined;
  return name ? { name, email } : { email };
};

const decodeDataUrlIcs = (href: string): string | null => {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/i.exec(href);
  if (!match) return null;
  const [, , base64Flag, payload] = match;
  try {
    if (base64Flag) {
      const binary = atob(payload);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return new TextDecoder('utf-8').decode(bytes);
    }
    return decodeURIComponent(payload);
  } catch {
    return null;
  }
};

export const isCalendarAttachment = (att: {
  contentType?: string;
  filename?: string;
  name?: string;
}): boolean => {
  const ct = (att.contentType || '').toLowerCase();
  if (ct.startsWith('text/calendar') || ct.includes('application/ics')) return true;
  const filename = (att.filename || att.name || '').toLowerCase();
  return filename.endsWith('.ics') || filename.endsWith('.ical') || filename.endsWith('.ifb');
};

export const fetchAttachmentText = async (href: string): Promise<string | null> => {
  if (!href) return null;
  if (href.startsWith('data:')) return decodeDataUrlIcs(href);
  try {
    const res = await fetch(href);
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
};

/** The instant of a time that names the zone `tzid`. */
export const icalTimeToDate = (time: ICAL.Time, tzid: string | null): Date => {
  if (!time.isDate && tzid) {
    // ical.js only converts a TZID it has a VTIMEZONE for, and otherwise
    // treats the time as floating. The zone database converts it properly.
    const pad = (n: number, size = 2) => String(n).padStart(size, '0');
    const utc = zonedWallClockToUTC(
      `${pad(time.year, 4)}-${pad(time.month)}-${pad(time.day)}`,
      `${pad(time.hour)}:${pad(time.minute)}`,
      tzid,
    );
    if (utc) return utc;
  }
  // Floating time: the wall clock on this device, which is what it means.
  return time.toJSDate();
};

export const parseIcs = (ics: string): ParsedInvite | null => {
  if (!ics || typeof ics !== 'string') return null;
  let comp: ICAL.Component;
  try {
    const jcal = ICAL.parse(ics);
    comp = new ICAL.Component(jcal);
  } catch {
    return null;
  }

  const vevent = comp.getFirstSubcomponent('vevent');
  if (!vevent) return null;

  let event: ICAL.Event;
  try {
    event = new ICAL.Event(vevent);
  } catch {
    return null;
  }

  const organizer = readPersonProperty(vevent.getFirstProperty('organizer'));

  const attendees: InviteAttendee[] = vevent.getAllProperties('attendee').map((prop) => {
    const email = stripMailto(prop.getFirstValue());
    const name = (prop.getParameter('cn') as string | undefined) || undefined;
    const partstat = (prop.getParameter('partstat') as string | undefined) || undefined;
    const role = (prop.getParameter('role') as string | undefined) || undefined;
    const rsvpRaw = prop.getParameter('rsvp');
    const rsvp = typeof rsvpRaw === 'string' ? rsvpRaw.toUpperCase() === 'TRUE' : undefined;
    const a: InviteAttendee = { email };
    if (name) a.name = name;
    if (partstat) a.partstat = partstat;
    if (role) a.role = role;
    if (typeof rsvp === 'boolean') a.rsvp = rsvp;
    return a;
  });

  const startTime = event.startDate || null;
  const endTime = event.endDate || null;
  const tzidOf = (name: string) =>
    (vevent.getFirstProperty(name)?.getParameter('tzid') as string | undefined) || null;
  const startDate = startTime ? icalTimeToDate(startTime, tzidOf('dtstart')) : null;
  // (an end worked out from DURATION is in the zone of the start)
  let endDate = endTime
    ? icalTimeToDate(endTime, tzidOf(vevent.hasProperty('dtend') ? 'dtend' : 'dtstart'))
    : null;
  // (a DURATION can be longer than any date goes)
  if (Number.isNaN(endDate?.getTime())) endDate = null;
  const allDay = !!(startTime && startTime.isDate);

  const rrule = vevent.getFirstPropertyValue('rrule');
  const recurrence = rrule ? rrule.toString() : null;

  const method = (comp.getFirstPropertyValue('method') as string) || '';

  return {
    uid: (event.uid as string) || '',
    summary: (event.summary as string) || '',
    description: (event.description as string) || '',
    location: (event.location as string) || '',
    url: (vevent.getFirstPropertyValue('url') as string) || '',
    organizer,
    attendees,
    startDate,
    endDate,
    allDay,
    method: method.toUpperCase(),
    recurrence,
    occurrenceOnly: comp
      .getAllSubcomponents('vevent')
      .every((part) => part.hasProperty('recurrence-id')),
    raw: ics,
  };
};

const VIDEO_CONFERENCE_HOSTS = [
  'meet.google.com',
  'teams.microsoft.com',
  'teams.live.com',
  'zoom.us',
  'zoom.com',
  'webex.com',
  'gotomeeting.com',
  'whereby.com',
  'jit.si',
  'meet.jit.si',
];

const isVideoConferenceUrl = (value: unknown): boolean => {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const url = new URL(trimmed);
    const host = url.hostname.toLowerCase();
    return VIDEO_CONFERENCE_HOSTS.some((h) => host === h || host.endsWith('.' + h));
  } catch {
    return false;
  }
};

//
// `noSchedulingFor`: the user's address.  An invite that arrived by email and
// names the user as its ORGANIZER is a copy, and possibly a forged one, so
// adding it to the calendar must not make the server send invitations from
// the user to its attendees (RFC 6638 Section 7.1, SCHEDULE-AGENT=CLIENT).
//
export const normalizeIcsForCalendar = (
  ics: string,
  { noSchedulingFor = '' }: { noSchedulingFor?: string } = {},
): string => {
  let cal: ICAL.Component;
  try {
    cal = new ICAL.Component(ICAL.parse(ics));
  } catch {
    return ics
      .replace(/^METHOD:[^\r\n]*\r?\n?/im, '')
      .replace(/\r\n/g, '\n')
      .replace(/\n/g, '\r\n');
  }

  const methodProp = cal.getFirstProperty('method');
  if (methodProp) cal.removeProperty(methodProp);

  const user = noSchedulingFor.trim().toLowerCase();
  cal.getAllSubcomponents('vevent').forEach((vevent) => {
    const organizerProp = vevent.getFirstProperty('organizer');
    if (user && organizerProp && stripMailto(organizerProp.getFirstValue()).toLowerCase() === user)
      organizerProp.setParameter('schedule-agent', 'CLIENT');

    const locationProp = vevent.getFirstProperty('location');
    const urlProp = vevent.getFirstProperty('url');
    if (locationProp && !urlProp) {
      const loc = locationProp.getFirstValue();
      if (isVideoConferenceUrl(loc)) {
        vevent.addPropertyWithValue('url', String(loc).trim());
        vevent.removeProperty(locationProp);
      }
    }
  });

  return cal.toString();
};

export type RsvpStatus = 'ACCEPTED' | 'DECLINED' | 'TENTATIVE';

const findUserAttendee = (invite: ParsedInvite, userEmail: string): InviteAttendee | undefined => {
  const target = userEmail.toLowerCase();
  return invite.attendees.find((a) => (a.email || '').toLowerCase() === target);
};

export const buildReplyIcs = (
  invite: ParsedInvite,
  userEmail: string,
  partstat: RsvpStatus,
): string => {
  if (!invite?.raw || !userEmail) return '';
  const jcal = ICAL.parse(invite.raw);
  const cal = new ICAL.Component(jcal);

  const methodProp = cal.getFirstProperty('method');
  if (methodProp) methodProp.setValue('REPLY');
  else cal.addPropertyWithValue('method', 'REPLY');

  const vevent = cal.getFirstSubcomponent('vevent');
  if (!vevent) return '';

  vevent.getAllProperties('attendee').forEach((p) => vevent.removeProperty(p));
  ['description', 'attach', 'x-alt-desc', 'valarm'].forEach((name) => {
    vevent.getAllProperties(name).forEach((p) => vevent.removeProperty(p));
  });
  vevent.getAllSubcomponents('valarm').forEach((sub) => vevent.removeSubcomponent(sub));

  const attendeeProp = new ICAL.Property('attendee', vevent);
  attendeeProp.setParameter('partstat', partstat);
  const matched = findUserAttendee(invite, userEmail);
  if (matched?.name) attendeeProp.setParameter('cn', matched.name);
  attendeeProp.setValue(`mailto:${userEmail}`);
  vevent.addProperty(attendeeProp);

  const dtstamp = ICAL.Time.fromJSDate(new Date(), true);
  const dtstampProp = vevent.getFirstProperty('dtstamp');
  if (dtstampProp) dtstampProp.setValue(dtstamp);
  else vevent.addPropertyWithValue('dtstamp', dtstamp);

  return cal.toString();
};

//
// `from`: the address the reply was sent from.  Only that attendee's answer
// is taken from it: a reply naming other attendees (or new ones, which the
// organizer's server would then invite) could otherwise be sent by anyone.
//
export const mergeReplyIntoIcs = (existingIcs: string, replyIcs: string, from?: string): string => {
  let existingCal: ICAL.Component;
  let replyVevents: ICAL.Component[];
  // Which occurrence an event is about, as an instant: one side may name it
  // in UTC and the other in a zone. Null for the event or series itself.
  const occurrenceOf = (vevent: ICAL.Component): number | null => {
    const prop = vevent.getFirstProperty('recurrence-id');
    return (prop && parseIcalDate(prop.toICALString())?.getTime()) ?? null;
  };
  try {
    replyVevents = new ICAL.Component(ICAL.parse(replyIcs)).getAllSubcomponents('vevent');
    // An answer for one date of a series goes on that date, which gets an
    // event of its own when it has none yet.
    let withDates = existingIcs;
    for (const occurrence of replyVevents.map(occurrenceOf)) {
      if (occurrence === null) continue;
      const at = new Date(occurrence);
      if (expandRecurringMaster(existingIcs, at, at).length) {
        withDates = withOverrideAt(withDates, at);
      }
    }
    existingCal = new ICAL.Component(ICAL.parse(withDates));
  } catch {
    return existingIcs;
  }

  const existingVevents = existingCal.getAllSubcomponents('vevent');
  if (!existingVevents.length || !replyVevents.length) return existingIcs;

  replyVevents.forEach((replyVevent) => {
    const occurrence = occurrenceOf(replyVevent);
    const targetVevent =
      existingVevents.find((v) => occurrenceOf(v) === occurrence) ||
      existingVevents.find((v) => occurrenceOf(v) === null) ||
      existingVevents[0];
    // (a date the series does not have: nobody declined the whole series)
    if (occurrence !== null && occurrenceOf(targetVevent) !== occurrence) {
      if (targetVevent.hasProperty('rrule') || targetVevent.hasProperty('recurrence-id')) return;
    }

    let touched = false;
    replyVevent.getAllProperties('attendee').forEach((replyAttendeeProp) => {
      const email = stripMailto(replyAttendeeProp.getFirstValue());
      const partstat = replyAttendeeProp.getParameter('partstat') as string | undefined;
      if (!email || !partstat) return;
      const target = email.toLowerCase();
      if (from !== undefined && target !== from.trim().toLowerCase()) return;

      const match = targetVevent
        .getAllProperties('attendee')
        .find((p) => stripMailto(p.getFirstValue()).toLowerCase() === target);

      if (match) {
        match.setParameter('partstat', partstat);
      } else {
        // Replying attendee isn't on our copy (e.g. invite forwarded outside
        // the original list) — add them instead of silently dropping the RSVP.
        const newProp = new ICAL.Property('attendee', targetVevent);
        newProp.setParameter('partstat', partstat);
        const cn = replyAttendeeProp.getParameter('cn') as string | undefined;
        if (cn) newProp.setParameter('cn', cn);
        newProp.setValue(`mailto:${email}`);
        targetVevent.addProperty(newProp);
      }
      touched = true;
    });

    if (touched) {
      const dtstamp = ICAL.Time.fromJSDate(new Date(), true);
      const dtstampProp = targetVevent.getFirstProperty('dtstamp');
      if (dtstampProp) dtstampProp.setValue(dtstamp);
      else targetVevent.addPropertyWithValue('dtstamp', dtstamp);
    }
  });

  return existingCal.toString();
};

export const findMatchingCachedEvent = (
  invite: ParsedInvite,
  cachedEvents: Array<Record<string, unknown>>,
): Record<string, unknown> | null => {
  if (!invite.uid || !Array.isArray(cachedEvents)) return null;
  const target = invite.uid.toLowerCase();
  return (
    cachedEvents.find((ev) => {
      const candidates = [
        ev.uid,
        ev.UID,
        ev.id,
        ev.event_id,
        (ev.raw as Record<string, unknown>)?.uid,
        (ev.raw as Record<string, unknown>)?.UID,
        (ev.raw as Record<string, unknown>)?.id,
      ];
      return candidates.some((c) => typeof c === 'string' && c.toLowerCase() === target);
    }) || null
  );
};

export const findConflictingEvents = (
  invite: ParsedInvite,
  cachedEvents: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> => {
  if (!invite.startDate || !invite.endDate || !Array.isArray(cachedEvents)) return [];
  const inviteStart = invite.startDate.getTime();
  const inviteEnd = invite.endDate.getTime();
  if (!Number.isFinite(inviteStart) || !Number.isFinite(inviteEnd)) return [];
  const target = (invite.uid || '').toLowerCase();
  return cachedEvents.filter((ev) => {
    const uid = (ev.uid as string) || '';
    if (typeof uid === 'string' && uid.toLowerCase() === target) return false;
    const startRaw = (ev.start || ev.startDate || ev.dtstart) as string | number | Date | undefined;
    const endRaw = (ev.end || ev.endDate || ev.dtend) as string | number | Date | undefined;
    const start = startRaw ? new Date(startRaw).getTime() : NaN;
    const end = endRaw ? new Date(endRaw).getTime() : NaN;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
    return start < inviteEnd && end > inviteStart;
  });
};
