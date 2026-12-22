import { describe, it, expect, vi } from 'vitest';
import ICAL from '../../src/utils/ical';
import {
  parseIcs,
  isCalendarAttachment,
  normalizeIcsForCalendar,
  buildReplyIcs,
  mergeReplyIntoIcs,
  fetchAttachmentText,
  findMatchingCachedEvent,
  findConflictingEvents,
} from '../../src/utils/ics-parser';

const sampleIcs = [
  'BEGIN:VCALENDAR',
  'PRODID:-//Test//EN',
  'VERSION:2.0',
  'METHOD:REQUEST',
  'BEGIN:VEVENT',
  'UID:abc123@example.com',
  'DTSTAMP:20260101T000000Z',
  'DTSTART:20260520T150000Z',
  'DTEND:20260520T160000Z',
  'SUMMARY:Quarterly Review',
  'DESCRIPTION:Discuss roadmap',
  'LOCATION:Zoom',
  'URL:https://zoom.us/j/12345',
  'ORGANIZER;CN=Alice:mailto:alice@example.com',
  'ATTENDEE;CN=Bob;PARTSTAT=NEEDS-ACTION;ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:bob@example.com',
  'ATTENDEE;CN=Carol;PARTSTAT=ACCEPTED:mailto:carol@example.com',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'TRIGGER:-PT15M',
  'END:VALARM',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

const allDayIcs = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:allday@x',
  'DTSTART;VALUE=DATE:20260601',
  'DTEND;VALUE=DATE:20260602',
  'SUMMARY:Holiday',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

const recurringIcs = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:rec@x',
  'DTSTART:20260520T150000Z',
  'DTEND:20260520T160000Z',
  'SUMMARY:Weekly Sync',
  'RRULE:FREQ=WEEKLY;BYDAY=MO',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

describe('isCalendarAttachment', () => {
  it('matches text/calendar content type', () => {
    expect(isCalendarAttachment({ contentType: 'text/calendar' })).toBe(true);
    expect(isCalendarAttachment({ contentType: 'text/calendar; method=REQUEST' })).toBe(true);
    expect(isCalendarAttachment({ contentType: 'TEXT/CALENDAR' })).toBe(true);
  });

  it('matches application/ics', () => {
    expect(isCalendarAttachment({ contentType: 'application/ics' })).toBe(true);
  });

  it('matches by .ics / .ical / .ifb extension', () => {
    expect(isCalendarAttachment({ filename: 'invite.ics' })).toBe(true);
    expect(isCalendarAttachment({ filename: 'INVITE.ICAL' })).toBe(true);
    expect(isCalendarAttachment({ filename: 'busy.ifb' })).toBe(true);
    expect(isCalendarAttachment({ name: 'invite.ics' })).toBe(true);
  });

  it('rejects unrelated attachments', () => {
    expect(isCalendarAttachment({ contentType: 'image/png', filename: 'logo.png' })).toBe(false);
    expect(isCalendarAttachment({ contentType: 'application/pdf' })).toBe(false);
    expect(isCalendarAttachment({})).toBe(false);
  });
});

describe('parseIcs', () => {
  it('returns null for invalid input', () => {
    expect(parseIcs('')).toBeNull();
    expect(parseIcs('not ics')).toBeNull();
    expect(parseIcs(null as unknown as string)).toBeNull();
  });

  it('extracts core event fields', () => {
    const parsed = parseIcs(sampleIcs);
    expect(parsed).not.toBeNull();
    expect(parsed!.uid).toBe('abc123@example.com');
    expect(parsed!.summary).toBe('Quarterly Review');
    expect(parsed!.description).toBe('Discuss roadmap');
    expect(parsed!.location).toBe('Zoom');
    expect(parsed!.url).toBe('https://zoom.us/j/12345');
    expect(parsed!.method).toBe('REQUEST');
  });

  it('parses organizer with CN and strips mailto:', () => {
    const parsed = parseIcs(sampleIcs)!;
    expect(parsed.organizer).toEqual({ name: 'Alice', email: 'alice@example.com' });
  });

  it('parses attendees with all parameters', () => {
    const parsed = parseIcs(sampleIcs)!;
    expect(parsed.attendees).toHaveLength(2);
    expect(parsed.attendees[0]).toMatchObject({
      email: 'bob@example.com',
      name: 'Bob',
      partstat: 'NEEDS-ACTION',
      role: 'REQ-PARTICIPANT',
      rsvp: true,
    });
    expect(parsed.attendees[1]).toMatchObject({
      email: 'carol@example.com',
      partstat: 'ACCEPTED',
    });
  });

  it('extracts DTSTART/DTEND as JS Dates', () => {
    const parsed = parseIcs(sampleIcs)!;
    expect(parsed.startDate?.toISOString()).toBe('2026-05-20T15:00:00.000Z');
    expect(parsed.endDate?.toISOString()).toBe('2026-05-20T16:00:00.000Z');
    expect(parsed.allDay).toBe(false);
  });

  it('detects allDay events via VALUE=DATE', () => {
    const parsed = parseIcs(allDayIcs)!;
    expect(parsed.allDay).toBe(true);
    expect(parsed.summary).toBe('Holiday');
  });

  it('extracts RRULE recurrence as a string', () => {
    const parsed = parseIcs(recurringIcs)!;
    expect(parsed.recurrence).toMatch(/FREQ=WEEKLY/);
    expect(parsed.recurrence).toMatch(/BYDAY=MO/);
  });

  it('preserves the raw ICS for round-tripping', () => {
    const parsed = parseIcs(sampleIcs)!;
    expect(parsed.raw).toBe(sampleIcs);
  });

  it('returns null when there is no VEVENT', () => {
    const noEvent = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'END:VCALENDAR'].join('\r\n');
    expect(parseIcs(noEvent)).toBeNull();
  });
});

describe('normalizeIcsForCalendar', () => {
  it('strips METHOD line so the ICS can be PUT to user calendar', () => {
    const out = normalizeIcsForCalendar(sampleIcs);
    expect(out).not.toMatch(/^METHOD:/m);
    expect(out).toMatch(/BEGIN:VEVENT/);
  });

  it('emits CRLF line endings', () => {
    const lf = sampleIcs.replace(/\r\n/g, '\n');
    const out = normalizeIcsForCalendar(lf);
    expect(out.split(/\r\n/).length).toBeGreaterThan(5);
  });

  it('moves a Google Meet URL from LOCATION to URL when URL is empty', () => {
    const meetIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'METHOD:REQUEST',
      'BEGIN:VEVENT',
      'UID:meet@x',
      'DTSTART:20260520T150000Z',
      'DTEND:20260520T160000Z',
      'SUMMARY:Meet',
      'LOCATION:https://meet.google.com/abc-defg-hij',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const out = normalizeIcsForCalendar(meetIcs);
    expect(out).toMatch(/URL:https:\/\/meet\.google\.com\/abc-defg-hij/);
    expect(out).not.toMatch(/LOCATION:/);
  });

  it('moves a Zoom URL from LOCATION to URL', () => {
    const zoomIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:z@x',
      'DTSTART:20260520T150000Z',
      'DTEND:20260520T160000Z',
      'SUMMARY:Zoom',
      'LOCATION:https://zoom.us/j/12345',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const out = normalizeIcsForCalendar(zoomIcs);
    expect(out).toMatch(/URL:https:\/\/zoom\.us\/j\/12345/);
    expect(out).not.toMatch(/LOCATION:/);
  });

  it('leaves a non-URL LOCATION untouched', () => {
    const physicalIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:p@x',
      'DTSTART:20260520T150000Z',
      'DTEND:20260520T160000Z',
      'SUMMARY:Office',
      'LOCATION:Conference Room B',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const out = normalizeIcsForCalendar(physicalIcs);
    expect(out).toMatch(/LOCATION:Conference Room B/);
    expect(out).not.toMatch(/^URL:/m);
  });

  it('does not overwrite an existing URL property', () => {
    const bothIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:b@x',
      'DTSTART:20260520T150000Z',
      'DTEND:20260520T160000Z',
      'SUMMARY:Both',
      'LOCATION:https://meet.google.com/xyz-abc-def',
      'URL:https://example.com/details',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const out = normalizeIcsForCalendar(bothIcs);
    expect(out).toMatch(/LOCATION:https:\/\/meet\.google\.com\/xyz-abc-def/);
    expect(out).toMatch(/URL:https:\/\/example\.com\/details/);
  });
});

describe('buildReplyIcs', () => {
  it('returns empty string for missing inputs', () => {
    expect(
      buildReplyIcs(
        { raw: '' } as unknown as ReturnType<typeof parseIcs> & object,
        'a@b',
        'ACCEPTED',
      ),
    ).toBe('');
  });

  it('produces METHOD:REPLY with a single ATTENDEE bearing chosen PARTSTAT', () => {
    const invite = parseIcs(sampleIcs)!;
    const reply = buildReplyIcs(invite, 'bob@example.com', 'ACCEPTED');
    expect(reply).toMatch(/METHOD:REPLY/);
    const attendees = reply.match(/^ATTENDEE.*$/gm) || [];
    expect(attendees).toHaveLength(1);
    expect(attendees[0]).toMatch(/PARTSTAT=ACCEPTED/);
    expect(attendees[0]).toMatch(/mailto:bob@example.com/);
  });

  it('preserves UID, SUMMARY, and DTSTART from the original', () => {
    const invite = parseIcs(sampleIcs)!;
    const reply = buildReplyIcs(invite, 'bob@example.com', 'TENTATIVE');
    expect(reply).toMatch(/UID:abc123@example.com/);
    expect(reply).toMatch(/SUMMARY:Quarterly Review/);
    expect(reply).toMatch(/DTSTART:20260520T150000Z/);
  });

  it('strips DESCRIPTION and VALARM per RFC 5546 best practice', () => {
    const invite = parseIcs(sampleIcs)!;
    const reply = buildReplyIcs(invite, 'bob@example.com', 'DECLINED');
    expect(reply).not.toMatch(/DESCRIPTION:/);
    expect(reply).not.toMatch(/BEGIN:VALARM/);
  });

  it('refreshes DTSTAMP in UTC', () => {
    const invite = parseIcs(sampleIcs)!;
    const reply = buildReplyIcs(invite, 'bob@example.com', 'ACCEPTED');
    expect(reply).toMatch(/DTSTAMP:\d{8}T\d{6}Z/);
  });

  it('keeps CN parameter from the matched attendee', () => {
    const invite = parseIcs(sampleIcs)!;
    const reply = buildReplyIcs(invite, 'bob@example.com', 'ACCEPTED');
    expect(reply).toMatch(/CN=Bob/);
  });

  it('matches user email case-insensitively', () => {
    const invite = parseIcs(sampleIcs)!;
    const reply = buildReplyIcs(invite, 'BOB@example.com', 'ACCEPTED');
    expect(reply).toMatch(/mailto:BOB@example.com/);
    // CN comes from the matched attendee even when the casing differs
    expect(reply).toMatch(/CN=Bob/);
  });
});

// ical.js line-folds properties past the 75-octet limit (RFC 5545) onto a
// continuation line prefixed with a space — unfold before matching whole
// property lines by regex, or a folded ATTENDEE's mailto: ends up truncated
// onto its own line.
const unfold = (ics: string): string => ics.replace(/\r\n[ \t]/g, '');

describe('mergeReplyIntoIcs', () => {
  it('merges the replying attendee PARTSTAT while preserving all other attendees', () => {
    const invite = parseIcs(sampleIcs)!;
    const reply = buildReplyIcs(invite, 'bob@example.com', 'ACCEPTED');
    const merged = mergeReplyIntoIcs(sampleIcs, reply);
    const attendees = unfold(merged).match(/^ATTENDEE.*$/gm) || [];
    expect(attendees).toHaveLength(2);
    expect(attendees.find((a) => a.includes('bob@example.com'))).toMatch(/PARTSTAT=ACCEPTED/);
    expect(attendees.find((a) => a.includes('carol@example.com'))).toMatch(/PARTSTAT=ACCEPTED/);
    expect(merged).toMatch(/SUMMARY:Quarterly Review/);
  });

  it('matches attendee email case-insensitively', () => {
    const invite = parseIcs(sampleIcs)!;
    const reply = buildReplyIcs(invite, 'BOB@EXAMPLE.COM', 'DECLINED');
    const merged = mergeReplyIntoIcs(sampleIcs, reply);
    const attendees = unfold(merged).match(/^ATTENDEE.*$/gm) || [];
    expect(attendees).toHaveLength(2);
    expect(attendees.find((a) => /bob@example\.com/i.test(a))).toMatch(/PARTSTAT=DECLINED/);
  });

  it('appends an unrecognized replying attendee instead of dropping the RSVP', () => {
    const reply = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'METHOD:REPLY',
      'BEGIN:VEVENT',
      'UID:abc123@example.com',
      'DTSTAMP:20260102T000000Z',
      'ORGANIZER;CN=Alice:mailto:alice@example.com',
      'ATTENDEE;CN=Dave;PARTSTAT=ACCEPTED:mailto:dave@example.com',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const merged = mergeReplyIntoIcs(sampleIcs, reply);
    const attendees = unfold(merged).match(/^ATTENDEE.*$/gm) || [];
    expect(attendees).toHaveLength(3);
    expect(attendees.find((a) => a.includes('dave@example.com'))).toMatch(/PARTSTAT=ACCEPTED/);
    expect(attendees.find((a) => a.includes('bob@example.com'))).toMatch(/PARTSTAT=NEEDS-ACTION/);
    expect(attendees.find((a) => a.includes('carol@example.com'))).toMatch(/PARTSTAT=ACCEPTED/);
  });

  it('refreshes DTSTAMP on merge and leaves unrelated fields untouched', () => {
    const invite = parseIcs(sampleIcs)!;
    const reply = buildReplyIcs(invite, 'carol@example.com', 'TENTATIVE');
    const merged = mergeReplyIntoIcs(sampleIcs, reply);
    expect(merged).not.toMatch(/DTSTAMP:20260101T000000Z/);
    expect(merged).toMatch(/DTSTAMP:\d{8}T\d{6}Z/);
    expect(merged).toMatch(/LOCATION:Zoom/);
    expect(merged).toMatch(/ATTENDEE;CN=Bob/);
  });

  it('updates only the matching RECURRENCE-ID override, leaving the master and other overrides intact', () => {
    const recurringWithOverride = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:rec2@x',
      'DTSTAMP:20260101T000000Z',
      'DTSTART:20260504T150000Z',
      'DTEND:20260504T160000Z',
      'SUMMARY:Weekly Sync',
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:bob@example.com',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:rec2@x',
      'RECURRENCE-ID:20260511T150000Z',
      'DTSTAMP:20260101T000000Z',
      'DTSTART:20260511T150000Z',
      'DTEND:20260511T160000Z',
      'SUMMARY:Weekly Sync (moved)',
      'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:bob@example.com',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const replyForOverride = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'METHOD:REPLY',
      'BEGIN:VEVENT',
      'UID:rec2@x',
      'RECURRENCE-ID:20260511T150000Z',
      'DTSTAMP:20260102T000000Z',
      'ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@example.com',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const merged = mergeReplyIntoIcs(recurringWithOverride, replyForOverride);
    const veventBlocks = merged.split('BEGIN:VEVENT').slice(1);
    const master = veventBlocks.find((v) => !v.includes('RECURRENCE-ID'))!;
    const override = veventBlocks.find((v) => v.includes('RECURRENCE-ID'))!;
    expect(master).toMatch(/PARTSTAT=NEEDS-ACTION/);
    expect(override).toMatch(/PARTSTAT=ACCEPTED/);
  });

  it('returns the existing ics unchanged for malformed input rather than throwing', () => {
    expect(mergeReplyIntoIcs('not ics', 'also not ics')).toBe('not ics');
    expect(() => mergeReplyIntoIcs(sampleIcs, 'garbage')).not.toThrow();
  });
});

describe('findMatchingCachedEvent', () => {
  const invite = parseIcs(sampleIcs)!;

  it('matches by ev.uid', () => {
    const events = [{ id: '1', uid: 'abc123@example.com' }];
    const match = findMatchingCachedEvent(invite, events);
    expect(match?.id).toBe('1');
  });

  it('matches by ev.raw.uid (server payload)', () => {
    const events = [{ id: '2', raw: { uid: 'abc123@example.com' } }];
    const match = findMatchingCachedEvent(invite, events);
    expect(match?.id).toBe('2');
  });

  it('matches by ev.id when the server uses the UID as the id', () => {
    // Calendar.svelte's mapCalendarEvents collapses uid into id
    const events = [{ id: 'abc123@example.com', title: 'Quarterly Review' }];
    const match = findMatchingCachedEvent(invite, events);
    expect(match?.id).toBe('abc123@example.com');
  });

  it('is case-insensitive', () => {
    const events = [{ id: '3', uid: 'ABC123@example.com' }];
    expect(findMatchingCachedEvent(invite, events)?.id).toBe('3');
  });

  it('returns null when no match', () => {
    expect(findMatchingCachedEvent(invite, [{ id: '4', uid: 'other@x' }])).toBeNull();
    expect(findMatchingCachedEvent(invite, [])).toBeNull();
  });

  it('returns null when invite has no UID', () => {
    const noUidInvite = { ...invite, uid: '' };
    expect(findMatchingCachedEvent(noUidInvite, [{ id: '5', uid: 'x' }])).toBeNull();
  });
});

describe('findConflictingEvents', () => {
  const invite = parseIcs(sampleIcs)!;
  // invite is 2026-05-20 15:00–16:00 UTC

  it('finds events overlapping the invite range', () => {
    const events = [
      // overlaps end
      { id: '1', start: '2026-05-20T15:30:00Z', end: '2026-05-20T16:30:00Z' },
      // contained
      { id: '2', start: '2026-05-20T15:10:00Z', end: '2026-05-20T15:50:00Z' },
      // touching the start (ends at invite start) — half-open: NOT a conflict
      { id: '3', start: '2026-05-20T14:00:00Z', end: '2026-05-20T15:00:00Z' },
      // unrelated
      { id: '4', start: '2026-05-21T15:00:00Z', end: '2026-05-21T16:00:00Z' },
    ];
    const found = findConflictingEvents(invite, events);
    expect(found.map((e) => e.id).sort()).toEqual(['1', '2']);
  });

  it('excludes events with the same UID as the invite', () => {
    const events = [
      {
        id: '1',
        uid: 'abc123@example.com',
        start: '2026-05-20T15:30:00Z',
        end: '2026-05-20T16:30:00Z',
      },
      { id: '2', uid: 'other@x', start: '2026-05-20T15:30:00Z', end: '2026-05-20T16:30:00Z' },
    ];
    const found = findConflictingEvents(invite, events);
    expect(found.map((e) => e.id)).toEqual(['2']);
  });

  it('ignores events with invalid dates', () => {
    const events = [
      { id: '1', start: 'garbage', end: 'also garbage' },
      { id: '2', start: '2026-05-20T15:30:00Z', end: '2026-05-20T16:30:00Z' },
    ];
    const found = findConflictingEvents(invite, events);
    expect(found.map((e) => e.id)).toEqual(['2']);
  });

  it('returns empty when invite has no time range', () => {
    const noRange = { ...invite, startDate: null, endDate: null };
    expect(
      findConflictingEvents(noRange, [
        { id: '1', start: '2026-05-20T15:30:00Z', end: '2026-05-20T16:30:00Z' },
      ]),
    ).toEqual([]);
  });
});

describe('fetchAttachmentText', () => {
  it('decodes a base64 data: URL', async () => {
    const text = 'BEGIN:VCALENDAR\r\nEND:VCALENDAR';
    const b64 = btoa(unescape(encodeURIComponent(text)));
    const href = `data:text/calendar;base64,${b64}`;
    expect(await fetchAttachmentText(href)).toBe(text);
  });

  it('decodes a plain (URL-encoded) data: URL', async () => {
    const text = 'BEGIN:VCALENDAR';
    const href = `data:text/calendar,${encodeURIComponent(text)}`;
    expect(await fetchAttachmentText(href)).toBe(text);
  });

  it('returns null for empty input', async () => {
    expect(await fetchAttachmentText('')).toBeNull();
  });
});

describe('emailed invites cannot schedule on the user’s behalf', () => {
  const forged = sampleIcs.replace(
    'ORGANIZER;CN=Alice:mailto:alice@example.com',
    'ORGANIZER;CN=Victim:mailto:Victim@Example.com',
  );

  it('marks an invite naming the user as organizer as client-scheduled', () => {
    const out = unfold(normalizeIcsForCalendar(forged, { noSchedulingFor: 'victim@example.com' }));
    expect(out).toMatch(
      /^ORGANIZER;[^\r\n]*SCHEDULE-AGENT=CLIENT[^\r\n]*:mailto:Victim@Example\.com$/m,
    );
  });

  it('leaves invites from other organizers as they are', () => {
    const out = unfold(
      normalizeIcsForCalendar(sampleIcs, { noSchedulingFor: 'victim@example.com' }),
    );
    expect(out).not.toMatch(/SCHEDULE-AGENT/);
    expect(unfold(normalizeIcsForCalendar(forged))).not.toMatch(/SCHEDULE-AGENT/);
  });

  it('only takes the answer of the attendee who sent the reply', () => {
    const reply = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'METHOD:REPLY',
      'BEGIN:VEVENT',
      'UID:abc123@example.com',
      'DTSTAMP:20260102T000000Z',
      'ORGANIZER;CN=Alice:mailto:alice@example.com',
      'ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@example.com',
      'ATTENDEE;PARTSTAT=DECLINED:mailto:carol@example.com',
      'ATTENDEE;PARTSTAT=ACCEPTED:mailto:stranger@example.net',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const merged = mergeReplyIntoIcs(sampleIcs, reply, 'Bob@Example.com');
    const attendees = unfold(merged).match(/^ATTENDEE.*$/gm) || [];
    expect(attendees).toHaveLength(2);
    expect(attendees.find((a) => a.includes('bob@example.com'))).toMatch(/PARTSTAT=ACCEPTED/);
    expect(attendees.find((a) => a.includes('carol@example.com'))).toMatch(/PARTSTAT=ACCEPTED/);
    expect(merged).not.toMatch(/stranger@example\.net/);

    // (a reply without a known sender changes nothing)
    const unknown = unfold(mergeReplyIntoIcs(sampleIcs, reply, ''));
    expect(unknown).not.toMatch(/stranger@example\.net/);
    expect(unknown).toMatch(/PARTSTAT=NEEDS-ACTION[^\r\n]*:mailto:bob@example\.com/);
  });
});

describe('an invitation with a TZID and no VTIMEZONE', () => {
  const inZone = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:zone@example.com',
    'DTSTART;TZID=America/New_York:20261203T150000',
    'DURATION:PT1H',
    'SUMMARY:Call',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  it('is read in that zone, not in this device one', () => {
    const invite = parseIcs(inZone)!;
    expect(invite.startDate?.toISOString()).toBe('2026-12-03T20:00:00.000Z');
    expect(invite.endDate?.toISOString()).toBe('2026-12-03T21:00:00.000Z');
  });

  it('is read in the zone Outlook names', () => {
    for (const name of ['Eastern Standard Time', '"(UTC-05:00) Eastern Time (US & Canada)"']) {
      const invite = parseIcs(inZone.replace('America/New_York', name))!;
      expect(invite.startDate?.toISOString()).toBe('2026-12-03T20:00:00.000Z');
    }
  });
});

describe('a reply for one date of a series', () => {
  const series = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:weekly@example.com',
    'DTSTAMP:20260101T000000Z',
    'DTSTART;TZID=America/New_York:20260504T110000',
    'DTEND;TZID=America/New_York:20260504T120000',
    'SUMMARY:Weekly sync',
    'RRULE:FREQ=WEEKLY;BYDAY=MO',
    'ORGANIZER:mailto:alice@example.com',
    'ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@example.com',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  // (named in UTC, as some apps do)
  const declined = (date: string) =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'METHOD:REPLY',
      'BEGIN:VEVENT',
      'UID:weekly@example.com',
      `RECURRENCE-ID:${date}`,
      'DTSTAMP:20260102T000000Z',
      'ATTENDEE;PARTSTAT=DECLINED:mailto:bob@example.com',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

  it('is kept on that date and leaves the series accepted', () => {
    const merged = unfold(
      mergeReplyIntoIcs(series, declined('20260511T150000Z'), 'bob@example.com'),
    );
    const [master, override, ...rest] = merged.split('BEGIN:VEVENT').slice(1);
    expect(rest).toEqual([]);
    expect(master).toContain('RRULE:');
    expect(master).toContain('PARTSTAT=ACCEPTED');
    expect(override).toContain('RECURRENCE-ID;TZID=America/New_York:20260511T110000');
    expect(override).toContain('DTSTART;TZID=America/New_York:20260511T110000');
    expect(override).toContain('DTEND;TZID=America/New_York:20260511T120000');
    expect(override).toContain('SUMMARY:Weekly sync');
    expect(override).toContain('PARTSTAT=DECLINED');
    expect(override).not.toContain('RRULE');
  });

  it('changes nothing when the series has no such date', () => {
    const merged = mergeReplyIntoIcs(series, declined('20260512T150000Z'), 'bob@example.com');
    expect(merged).not.toContain('DECLINED');
    expect(merged).not.toContain('RECURRENCE-ID');
  });
});

// Anyone can send an invite, and it is read when the email is opened.
describe('invites made to take forever', () => {
  const invite = (zoneRules: string[], events: string[]) =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//test//EN',
      'METHOD:REQUEST',
      'BEGIN:VTIMEZONE',
      'TZID:x',
      ...zoneRules.flatMap((rule) => [
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        'TZOFFSETFROM:+0200',
        'TZOFFSETTO:+0100',
        rule,
        'END:STANDARD',
      ]),
      'END:VTIMEZONE',
      ...events.flatMap((lines, i) => [
        'BEGIN:VEVENT',
        `UID:${i}@example.com`,
        lines,
        'END:VEVENT',
      ]),
      'END:VCALENDAR',
    ].join('\r\n');
  const at = (start: string) => `DTSTART;TZID=x:${start}\r\nDTEND;TZID=x:${start}`;
  const took = (run: () => void) => {
    const began = performance.now();
    run();
    return performance.now() - began;
  };

  it.each([
    ['a day that never comes', 'FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30'],
    ['every second', 'FREQ=SECONDLY'],
    ['a second that never comes', 'FREQ=SECONDLY;BYMONTH=2;BYMONTHDAY=30'],
    ['a huge interval', 'FREQ=DAILY;INTERVAL=999999999999999'],
    ['weeks and repeated months', `FREQ=YEARLY;BYWEEKNO=2;BYMONTH=${Array(20).fill(1)}`],
    ['months ical.js cannot count', 'FREQ=MONTHLY;INTERVAL=999999999999'],
    ['20000 weekdays', `FREQ=WEEKLY;BYDAY=${Array(20000).fill('MO')}`],
    [
      '20000 days of 20000 months',
      `FREQ=YEARLY;BYMONTH=${Array(20000).fill(1)};BYMONTHDAY=${Array(20000).fill(1)}`,
    ],
  ])('returns for a zone that changes on %s', (_, rule) => {
    let parsed: ReturnType<typeof parseIcs> = null;
    expect(
      took(() => (parsed = parseIcs(invite([`RRULE:${rule}`], [at('20270111T100000')])))),
    ).toBeLessThan(2000);
    // (the zone's own standard offset)
    expect(parsed!.startDate!.toISOString()).toBe('2027-01-11T09:00:00.000Z');
  });

  it.each([
    ['rules without a match', 'RRULE:FREQ=YEARLY;UNTIL=20400101;BYDAY=MO;BYMONTHDAY=30;BYMONTH=2'],
    ['quick rules', 'RRULE:FREQ=DAILY;COUNT=2'],
    ['many changes', 'RRULE:FREQ=MINUTELY;UNTIL=19700103T000000'],
  ])('shares one time limit between all zones and events: %s', (_, rule) => {
    const ics = invite(
      Array(400).fill(rule),
      Array.from({ length: 800 }, (_, i) => at(`${2040 + i * 6}0111T100000`)),
    );
    const cal = new ICAL.Component(ICAL.parse(ics));
    expect(
      took(() => {
        for (const event of cal.getAllSubcomponents('vevent')) {
          (event.getFirstPropertyValue('dtstart') as ICAL.Time).toJSDate();
        }
      }),
    ).toBeLessThan(2000);
  });

  it('returns for an event that lasts for ages', () => {
    const lines = `DTSTART:20270111T100000Z\r\nDURATION:P${'9'.repeat(15)}D`;
    let parsed: ReturnType<typeof parseIcs> = null;
    expect(took(() => (parsed = parseIcs(invite([], [lines]))))).toBeLessThan(2000);
    expect(parsed!.startDate!.toISOString()).toBe('2027-01-11T10:00:00.000Z');
    expect(parsed!.endDate).toBeNull();
  });

  describe('with an ordinary zone that only the invite knows', () => {
    const zone = [
      'BEGIN:VTIMEZONE',
      'TZID:Office',
      'BEGIN:STANDARD',
      'DTSTART:16010101T020000',
      'TZOFFSETFROM:-0400',
      'TZOFFSETTO:-0500',
      'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11',
      'END:STANDARD',
      'BEGIN:DAYLIGHT',
      'DTSTART:16010101T020000',
      'TZOFFSETFROM:-0500',
      'TZOFFSETTO:-0400',
      'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3',
      'END:DAYLIGHT',
      'END:VTIMEZONE',
    ];
    const times = (start: string, end: string) => {
      const parsed = parseIcs(
        [
          'BEGIN:VCALENDAR',
          ...zone,
          'BEGIN:VEVENT',
          'UID:a@example.com',
          `DTSTART;TZID=Office:${start}`,
          `DTEND;TZID=Office:${end}`,
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\r\n'),
      );
      return [parsed!.startDate!.toISOString(), parsed!.endDate!.toISOString()];
    };

    it('converts winter and summer times', () => {
      expect(times('20270111T100000', '20270711T100000')).toEqual([
        '2027-01-11T15:00:00.000Z',
        '2027-07-11T14:00:00.000Z',
      ]);
    });

    it('gives the same times on a very slow device', () => {
      // (every look at the clock is a second later)
      let now = performance.now();
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 1000));
      try {
        expect(times('20270712T100000', '20280112T100000')).toEqual([
          '2027-07-12T14:00:00.000Z',
          '2028-01-12T15:00:00.000Z',
        ]);
      } finally {
        clock.mockRestore();
      }
    });

    it('converts dates around 1970 and long before', () => {
      expect(times('19700101T100000', '19690711T100000')).toEqual([
        '1970-01-01T15:00:00.000Z',
        '1969-07-11T14:00:00.000Z',
      ]);
      expect(times('20270711T100000', '19500711T100000')).toEqual([
        '2027-07-11T14:00:00.000Z',
        '1950-07-11T14:00:00.000Z',
      ]);
    });

    it('converts any number of dates in one calendar', () => {
      const cal = new ICAL.Component(
        ICAL.parse(['BEGIN:VCALENDAR', ...zone, 'END:VCALENDAR'].join('\r\n')),
      );
      const office = new ICAL.Timezone(cal.getFirstSubcomponent('vtimezone')!);
      const summer = new ICAL.Time({ year: 2027, month: 7, day: 11, hour: 10 }, office);
      const winter = new ICAL.Time({ year: 2027, month: 1, day: 11, hour: 10 }, office);
      const offsets = new Set<number>();
      for (let i = 0; i < 100_000; i += 1) offsets.add(office.utcOffset(summer));
      expect([...offsets]).toEqual([-4 * 3600]);
      expect(office.utcOffset(winter)).toBe(-5 * 3600);
    });

    it('has the right offset up to and from the second it changes', () => {
      const cal = new ICAL.Component(
        ICAL.parse(['BEGIN:VCALENDAR', ...zone, 'END:VCALENDAR'].join('\r\n')),
      );
      const office = new ICAL.Timezone(cal.getFirstSubcomponent('vtimezone')!);
      const hours = (time: string) => office.utcOffset(ICAL.Time.fromDateTimeString(time)) / 3600;
      expect(hours('2027-03-14T01:59:59')).toBe(-5);
      expect(hours('2027-03-14T03:00:00')).toBe(-4);
      expect(hours('2027-11-07T00:59:59')).toBe(-4);
      expect(hours('2027-11-07T02:00:00')).toBe(-5);
    });

    it('has room for many such zones in one calendar', () => {
      const cal = new ICAL.Component(
        ICAL.parse(
          [
            'BEGIN:VCALENDAR',
            ...Array.from({ length: 30 }, (_, i) => [
              ...zone.map((line) => line.replace('Office', `Office ${i}`)),
              'BEGIN:VEVENT',
              `DTSTART;TZID=Office ${i}:20270711T100000`,
              `DTEND;TZID=Office ${i}:20570111T100000`,
              'END:VEVENT',
            ]).flat(),
            'END:VCALENDAR',
          ].join('\r\n'),
        ),
      );
      for (const event of cal.getAllSubcomponents('vevent')) {
        const at = (name: string) =>
          (event.getFirstPropertyValue(name) as ICAL.Time).toJSDate().toISOString();
        expect(at('dtstart')).toBe('2027-07-11T14:00:00.000Z');
        expect(at('dtend')).toBe('2057-01-11T15:00:00.000Z');
      }
    });
  });
});
