import { describe, expect, it } from 'vitest';
import {
  attendeesOfIcal,
  foldLine,
  mergeEditedIcal,
  unfoldLines,
  withoutMethod,
} from '../../src/utils/ical-merge';

const text = (lines: string[]) => `${lines.join('\r\n')}\r\n`;

// A weekly meeting as Thunderbird stores it on a CalDAV server after an
// invitation was answered: organizer, attendees with their answers, a
// skipped week, one moved week, two alarms and Thunderbird's own lines.
const ZONE = [
  'BEGIN:VTIMEZONE',
  'TZID:Europe/Berlin',
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:+0100',
  'TZOFFSETTO:+0200',
  'TZNAME:CEST',
  'DTSTART:19700329T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'TZNAME:CET',
  'DTSTART:19701025T030000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
  'END:STANDARD',
  'END:VTIMEZONE',
];
const STORED = text([
  'BEGIN:VCALENDAR',
  'PRODID:-//Mozilla.org/NONSGML Mozilla Calendar V1.1//EN',
  'VERSION:2.0',
  ...ZONE,
  'BEGIN:VEVENT',
  'CREATED:20261002T081500Z',
  'LAST-MODIFIED:20261020T101112Z',
  'DTSTAMP:20261020T101112Z',
  'UID:6b1f0c5e-8d2a-4c7b-9f3e-2a1d4e5f6a7b',
  'SUMMARY:Platform sync',
  'ORGANIZER;CN=Ines Hartmann:mailto:ines@example.org',
  'ATTENDEE;CN=Ines Hartmann;PARTSTAT=ACCEPTED;ROLE=CHAIR:mailto:ines@example.org',
  'ATTENDEE;CN=Tomasz Zielinski;PARTSTAT=TENTATIVE;ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:Tomasz@example.org',
  'ATTENDEE;CN="Okafor, Ada";PARTSTAT=DECLINED;ROLE=OPT-PARTICIPANT:mailto:ada@example.org',
  'RRULE:FREQ=WEEKLY;BYDAY=TU',
  'EXDATE;TZID=Europe/Berlin:20261117T100000',
  'DTSTART;TZID=Europe/Berlin:20261006T100000',
  'DTEND;TZID=Europe/Berlin:20261006T104500',
  'CATEGORIES:Work,Platform',
  'CLASS:PRIVATE',
  'TRANSP:OPAQUE',
  'SEQUENCE:2',
  'LOCATION:Room 4',
  'DESCRIPTION;ALTREP="data:text/html,%3Cb%3EAgenda%3C%2Fb%3E":Agenda',
  'X-MOZ-GENERATION:3',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'TRIGGER:-PT15M',
  'DESCRIPTION:Platform sync',
  'X-MOZ-LASTACK:20261013T074500Z',
  'END:VALARM',
  'BEGIN:VALARM',
  'ACTION:EMAIL',
  'TRIGGER:-P1D',
  'SUMMARY:Tomorrow: Platform sync',
  'DESCRIPTION:Platform sync',
  'ATTENDEE:mailto:ines@example.org',
  'END:VALARM',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:6b1f0c5e-8d2a-4c7b-9f3e-2a1d4e5f6a7b',
  'RECURRENCE-ID;TZID=Europe/Berlin:20261103T100000',
  'DTSTAMP:20261020T101112Z',
  'SUMMARY:Platform sync (moved)',
  'DTSTART;TZID=Europe/Berlin:20261104T140000',
  'DTEND;TZID=Europe/Berlin:20261104T144500',
  'END:VEVENT',
  'END:VCALENDAR',
]);

/**
 * What the edit form sends for that event (Calendar.svelte,
 * generateICalEvent): its own shell with a METHOD, the row's id where the
 * UID goes, and only the fields the form holds.
 */
const edited = (changes: {
  summary?: string;
  times?: string[];
  location?: string | null;
  description?: string;
  attendees?: string[];
  alarm?: string | null;
  zone?: string[];
}) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Forward Email//Webmail//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    ...(changes.zone || ZONE),
    'BEGIN:VEVENT',
    'UID:L2Rhdi9jYWxlbmRhcnMvaW5lcy93b3JrLzZiMWYwYzVlLmljcw',
    'DTSTAMP:20261211T140000Z',
    ...(changes.times || [
      'DTSTART;TZID=Europe/Berlin:20261006T100000',
      'DTEND;TZID=Europe/Berlin:20261006T104500',
    ]),
    `SUMMARY:${changes.summary ?? 'Platform sync'}`,
    `DESCRIPTION:${changes.description ?? 'Agenda'}`,
    ...(changes.location === null ? [] : [`LOCATION:${changes.location ?? 'Room 4'}`]),
    'RRULE:FREQ=WEEKLY;BYDAY=TU',
    ...(changes.attendees ?? ['ines@example.org', 'tomasz@example.org', 'ada@example.org']).map(
      (a) => `ATTENDEE;CN=${a}:mailto:${a}`,
    ),
    ...(changes.alarm === null
      ? []
      : [
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          'DESCRIPTION:Platform sync',
          `TRIGGER:${changes.alarm ?? '-PT15M'}`,
          'END:VALARM',
        ]),
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

const FORM_ATTENDEES = ['ines@example.org', 'tomasz@example.org', 'ada@example.org'];
const merge = (changes: Parameters<typeof edited>[0], before = FORM_ATTENDEES) =>
  mergeEditedIcal(STORED, edited(changes), { attendeesBefore: before });

/** The lines of `after` that are not in `before`, and the other way round. */
const diff = (before: string, after: string) => {
  const a = unfoldLines(before);
  const b = unfoldLines(after);
  return {
    added: b.filter((line) => !a.includes(line)),
    removed: a.filter((line) => !b.includes(line)),
  };
};

describe('an edit is written into the stored event', () => {
  it('changes the title and the time stamps, and nothing else', () => {
    const result = merge({ summary: 'Platform sync (weekly)' });
    expect(diff(STORED, result)).toEqual({
      added: [
        'LAST-MODIFIED:20261211T140000Z',
        'DTSTAMP:20261211T140000Z',
        'SUMMARY:Platform sync (weekly)',
      ],
      removed: [
        'LAST-MODIFIED:20261020T101112Z',
        // The edited occurrence has the same stamp, and keeps it.
        'SUMMARY:Platform sync',
      ],
    });
    // The occurrence that was moved is still there with its own stamp.
    expect(result).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20261103T100000');
    expect(unfoldLines(result).filter((l) => l === 'DTSTAMP:20261020T101112Z')).toHaveLength(1);
  });

  it('keeps the UID the server knows the event by', () => {
    const result = merge({ summary: 'Renamed' });
    expect(unfoldLines(result).filter((l) => l.startsWith('UID:'))).toEqual([
      'UID:6b1f0c5e-8d2a-4c7b-9f3e-2a1d4e5f6a7b',
      'UID:6b1f0c5e-8d2a-4c7b-9f3e-2a1d4e5f6a7b',
    ]);
  });

  it("does not bring the form's METHOD or product name into the stored object", () => {
    const result = merge({ summary: 'Renamed' });
    expect(result).not.toMatch(/^METHOD/m);
    expect(result).toContain('PRODID:-//Mozilla.org/NONSGML Mozilla Calendar V1.1//EN');
    expect(result).not.toContain('Forward Email');
  });

  it('saves an event nobody changed as it was, but for the time stamps', () => {
    const { added, removed } = diff(STORED, merge({}));
    expect(added).toEqual(['LAST-MODIFIED:20261211T140000Z', 'DTSTAMP:20261211T140000Z']);
    expect(removed).toEqual(['LAST-MODIFIED:20261020T101112Z']);
  });

  it('counts a move in time as a new revision', () => {
    const result = merge({
      times: [
        'DTSTART;TZID=Europe/Berlin:20261006T110000',
        'DTEND;TZID=Europe/Berlin:20261006T114500',
      ],
    });
    expect(result).toContain('DTSTART;TZID=Europe/Berlin:20261006T110000');
    expect(result).not.toContain('DTSTART;TZID=Europe/Berlin:20261006T100000');
    expect(result).toContain('SEQUENCE:3');
    expect(result).not.toContain('SEQUENCE:2');
  });

  it('does not count a new title as a new revision', () => {
    expect(merge({ summary: 'Renamed' })).toContain('SEQUENCE:2');
  });

  it('removes a field the user emptied', () => {
    const result = merge({ location: null });
    expect(result).not.toMatch(/^LOCATION/m);
    expect(result).toContain('SEQUENCE:3');
  });

  it('keeps the parameters of a description that did not change', () => {
    expect(merge({ summary: 'Renamed' })).toContain(
      'DESCRIPTION;ALTREP="data:text/html,%3Cb%3EAgenda%3C%2Fb%3E":Agenda',
    );
  });

  it('replaces an end given as a length when the form sends an end time', () => {
    const withLength = STORED.replace(
      'DTEND;TZID=Europe/Berlin:20261006T104500\r\nCATEGORIES',
      'DURATION:PT45M\r\nCATEGORIES',
    );
    const result = mergeEditedIcal(withLength, edited({}));
    const main = result.slice(0, result.indexOf('END:VEVENT'));
    // Both at once is not allowed (RFC 5545 section 3.6.1).
    expect(main).not.toContain('DURATION:PT45M');
    expect(main).toContain('DTEND;TZID=Europe/Berlin:20261006T104500');
  });
});

describe('attendees', () => {
  const people = (ical: string) =>
    unfoldLines(ical.slice(0, ical.indexOf('BEGIN:VALARM'))).filter((l) =>
      l.startsWith('ATTENDEE'),
    );

  it("keeps each person's answer when the list is unchanged", () => {
    expect(people(merge({}))).toEqual(people(STORED));
  });

  it('removes the person the user removed and adds the one the user added', () => {
    const result = merge({
      attendees: ['ines@example.org', 'tomasz@example.org', 'chen@example.org'],
    });
    expect(people(result)).toEqual([
      'ATTENDEE;CN=Ines Hartmann;PARTSTAT=ACCEPTED;ROLE=CHAIR:mailto:ines@example.org',
      'ATTENDEE;CN=Tomasz Zielinski;PARTSTAT=TENTATIVE;ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:Tomasz@example.org',
      'ATTENDEE;CN=chen@example.org:mailto:chen@example.org',
    ]);
  });

  it('keeps people the form never showed', () => {
    // The form opened with an empty list (an older cached copy of the event).
    const result = merge({ attendees: [] }, []);
    expect(people(result)).toEqual(people(STORED));
  });

  it("lists the main event's attendees for the form", () => {
    expect(attendeesOfIcal(STORED)).toEqual([
      'ines@example.org',
      'tomasz@example.org',
      'ada@example.org',
    ]);
  });
});

describe('alarms', () => {
  const alarms = (ical: string) => ical.match(/BEGIN:VALARM[\s\S]*?END:VALARM/g) || [];

  it('keeps every alarm when the reminder is unchanged', () => {
    expect(alarms(merge({}))).toEqual(alarms(STORED));
  });

  it('replaces the alarm the form shows and keeps the other', () => {
    const result = alarms(merge({ alarm: '-PT30M' }));
    expect(result).toHaveLength(2);
    expect(result[0]).toContain('TRIGGER:-PT30M');
    expect(result[0]).not.toContain('X-MOZ-LASTACK');
    expect(result[1]).toBe(alarms(STORED)[1]);
  });

  it('removes the alarm the form shows when the reminder is turned off', () => {
    expect(alarms(merge({ alarm: null }))).toEqual([alarms(STORED)[1]]);
  });

  it('keeps an alarm at a set time, which the form shows as none, and adds the new one', () => {
    const fixed = STORED.replace('TRIGGER:-PT15M', 'TRIGGER;VALUE=DATE-TIME:20261006T070000Z');
    const unchanged = alarms(mergeEditedIcal(fixed, edited({ alarm: null })));
    expect(unchanged).toEqual(alarms(fixed));
    const added = alarms(mergeEditedIcal(fixed, edited({ alarm: '-PT10M' })));
    expect(added).toHaveLength(3);
    expect(added[0]).toContain('TRIGGER;VALUE=DATE-TIME:20261006T070000Z');
    expect(added[2]).toContain('TRIGGER:-PT10M');
  });
});

describe('time zones', () => {
  it('adds the definition of a zone the edit names, and keeps the ones in use', () => {
    const lisbon = [
      'BEGIN:VTIMEZONE',
      'TZID:Europe/Lisbon',
      'BEGIN:STANDARD',
      'TZOFFSETFROM:+0100',
      'TZOFFSETTO:+0000',
      'DTSTART:19701025T020000',
      'END:STANDARD',
      'END:VTIMEZONE',
    ];
    const result = merge({
      zone: lisbon,
      times: [
        'DTSTART;TZID=Europe/Lisbon:20261006T090000',
        'DTEND;TZID=Europe/Lisbon:20261006T094500',
      ],
    });
    expect(result).toContain('TZID:Europe/Lisbon');
    // The moved occurrence is still in Berlin time.
    expect(result).toContain('TZID:Europe/Berlin');
    expect(result.indexOf('TZID:Europe/Lisbon')).toBeLessThan(result.indexOf('BEGIN:VEVENT'));
  });

  it('does not add a zone twice', () => {
    expect(merge({}).match(/^TZID:Europe\/Berlin$/gm)).toHaveLength(1);
  });
});

describe('ticking a task off', () => {
  // A repeating task from Tasks.org (DAVx5), with a reminder.
  const TASK = text([
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:+//IDN bitfire.at//ical4android (org.tasks)',
    'BEGIN:VTODO',
    'DTSTAMP:20261201T070000Z',
    'UID:8170334221908763541',
    'CREATED:20261101T070000Z',
    'LAST-MODIFIED:20261201T070000Z',
    'SUMMARY:Water the plants',
    'PRIORITY:5',
    'DUE;VALUE=DATE:20261212',
    'RRULE:FREQ=WEEKLY;BYDAY=SA',
    'STATUS:NEEDS-ACTION',
    'X-APPLE-SORT-ORDER:689324400',
    'BEGIN:VALARM',
    'TRIGGER;RELATED=END:PT9H',
    'ACTION:DISPLAY',
    'DESCRIPTION:Default Tasks.org description',
    'END:VALARM',
    'END:VTODO',
    'END:VCALENDAR',
  ]);
  // What Calendar.svelte builds for a completion: no alarm, no recurrence,
  // the due date turned into a time.
  const completion = (done: boolean) =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Forward Email//Webmail//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'BEGIN:VTODO',
      'UID:L2Rhdi90YXNrcy84MTcwMzM0MjIxOTA4NzYzNTQxLmljcw',
      'DTSTAMP:20261211T150000Z',
      'SUMMARY:Water the plants',
      'DUE:20261212T000000Z',
      `STATUS:${done ? 'COMPLETED' : 'NEEDS-ACTION'}`,
      `PERCENT-COMPLETE:${done ? 100 : 0}`,
      ...(done ? ['COMPLETED:20261211T150000Z'] : []),
      'END:VTODO',
      'END:VCALENDAR',
    ].join('\r\n');
  const only = { only: ['STATUS', 'PERCENT-COMPLETE', 'COMPLETED'] };

  it('changes its status and leaves its due date, repeat and reminder alone', () => {
    const done = mergeEditedIcal(TASK, completion(true), only);
    expect(diff(TASK, done)).toEqual({
      added: [
        'DTSTAMP:20261211T150000Z',
        'LAST-MODIFIED:20261211T150000Z',
        'STATUS:COMPLETED',
        'PERCENT-COMPLETE:100',
        'COMPLETED:20261211T150000Z',
      ],
      removed: [
        'DTSTAMP:20261201T070000Z',
        'LAST-MODIFIED:20261201T070000Z',
        'STATUS:NEEDS-ACTION',
      ],
    });
  });

  it('takes the completion time away again when the task is reopened', () => {
    const done = mergeEditedIcal(TASK, completion(true), only);
    const reopened = mergeEditedIcal(done, completion(false), only);
    expect(reopened).not.toMatch(/^COMPLETED:/m);
    expect(reopened).toContain('STATUS:NEEDS-ACTION');
    expect(reopened).toContain('PERCENT-COMPLETE:0');
    expect(reopened).toContain('RRULE:FREQ=WEEKLY;BYDAY=SA');
  });

  it('writes a full task edit without touching its repeat, which the form has no field for', () => {
    const result = mergeEditedIcal(TASK, completion(false).replace('Water', 'Feed'));
    expect(result).toContain('SUMMARY:Feed the plants');
    expect(result).toContain('RRULE:FREQ=WEEKLY;BYDAY=SA');
    expect(result).toContain('PRIORITY:5');
  });
});

describe('what cannot be merged is sent as the form wrote it', () => {
  it('when the stored text is not iCalendar', () => {
    const edit = edited({});
    expect(mergeEditedIcal('', edit)).toBe(edit);
    expect(mergeEditedIcal('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VCALENDAR', edit)).toBe(edit);
  });

  it('when the stored object is a task and the edit an event', () => {
    const task = text(['BEGIN:VCALENDAR', 'BEGIN:VTODO', 'UID:1', 'END:VTODO', 'END:VCALENDAR']);
    const edit = edited({});
    expect(mergeEditedIcal(task, edit)).toBe(edit);
  });
});

describe('lines', () => {
  it('are folded at 75 octets and never inside a character', () => {
    const line = `DESCRIPTION:${'Grüße aus Köln, 東京 und São Paulo. '.repeat(6)}`;
    const folded = foldLine(line);
    const parts = folded.split('\r\n');
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(75);
    }
    expect(parts.slice(1).every((part) => part.startsWith(' '))).toBe(true);
    expect(unfoldLines(folded)).toEqual([line]);
  });

  it('keep a space that follows a fold', () => {
    expect(unfoldLines('SUMMARY:Lunch\r\n  with Ada\r\n')).toEqual(['SUMMARY:Lunch with Ada']);
  });

  it('stored folded are read whole', () => {
    const folded = STORED.replace('SUMMARY:Platform sync\r\n', 'SUMMARY:Platf\r\n orm sync\r\n');
    expect(diff(STORED, mergeEditedIcal(folded, edited({}))).added).not.toContain(
      'SUMMARY:Platform sync',
    );
  });
});

describe('withoutMethod', () => {
  it('drops the METHOD line and nothing else', () => {
    const ical = edited({});
    const stored = withoutMethod(ical);
    expect(stored).not.toMatch(/^METHOD/m);
    expect(stored.split('\r\n')).toHaveLength(ical.split('\r\n').length - 1);
    expect(withoutMethod(stored)).toBe(stored);
  });

  it('leaves a description that mentions a method', () => {
    const ical =
      'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDESCRIPTION:Our\\nMETHOD: agile\r\nEND:VEVENT\r\nEND:VCALENDAR';
    expect(withoutMethod(ical)).toBe(ical);
  });
});

describe('moving a recurring series', () => {
  // The fixture with a second edited week: retitled, still at its own time.
  const RETITLED = [
    'BEGIN:VEVENT',
    'UID:6b1f0c5e-8d2a-4c7b-9f3e-2a1d4e5f6a7b',
    'RECURRENCE-ID;TZID=Europe/Berlin:20261110T100000',
    'DTSTAMP:20261020T101112Z',
    'SUMMARY:Platform sync (with design)',
    'DTSTART;TZID=Europe/Berlin:20261110T100000',
    'DTEND;TZID=Europe/Berlin:20261110T104500',
    'END:VEVENT',
  ];
  const stored = STORED.replace('END:VCALENDAR', `${RETITLED.join('\r\n')}\r\nEND:VCALENDAR`);
  const times = (start: string, end: string) => [
    `DTSTART;TZID=Europe/Berlin:${start}`,
    `DTEND;TZID=Europe/Berlin:${end}`,
  ];
  /** The lines named `name` in the events, in order; not the zone's own. */
  const lines = (ical: string, name: string) => {
    let depth = 0;
    return unfoldLines(ical).filter((l) => {
      if (l === 'BEGIN:VTIMEZONE') depth += 1;
      if (l === 'END:VTIMEZONE') depth -= 1;
      return depth === 0 && l.split(/[;:]/)[0] === name;
    });
  };

  it('moves the skipped week and the edited weeks with it to the new time', () => {
    const result = mergeEditedIcal(
      stored,
      edited({ times: times('20261006T110000', '20261006T114500') }),
      { attendeesBefore: FORM_ATTENDEES },
    );
    expect(lines(result, 'DTSTART')[0]).toBe('DTSTART;TZID=Europe/Berlin:20261006T110000');
    // The skipped week stays skipped instead of coming back at 11:00.
    expect(lines(result, 'EXDATE')).toEqual(['EXDATE;TZID=Europe/Berlin:20261117T110000']);
    expect(lines(result, 'RECURRENCE-ID')).toEqual([
      'RECURRENCE-ID;TZID=Europe/Berlin:20261103T110000',
      'RECURRENCE-ID;TZID=Europe/Berlin:20261110T110000',
    ]);
    // The week moved to Wednesday 14:00 stays where it was put; the week
    // that was only retitled moves with the rest.
    expect(lines(result, 'DTSTART').slice(1)).toEqual([
      'DTSTART;TZID=Europe/Berlin:20261104T140000',
      'DTSTART;TZID=Europe/Berlin:20261110T110000',
    ]);
    expect(lines(result, 'DTEND').slice(1)).toEqual([
      'DTEND;TZID=Europe/Berlin:20261104T144500',
      'DTEND;TZID=Europe/Berlin:20261110T114500',
    ]);
    expect(lines(result, 'SEQUENCE')).toEqual(['SEQUENCE:3']);
  });

  it('changes nothing about the dates when edited from a later week without moving it', () => {
    // The form opened on the week of 1 December and only the title changed.
    const week = times('20261201T100000', '20261201T104500');
    const result = mergeEditedIcal(stored, edited({ times: week, summary: 'Platform weekly' }), {
      attendeesBefore: FORM_ATTENDEES,
      opened: edited({ times: week }),
    });
    // The series still starts in October: the weeks before December stay.
    expect(lines(result, 'DTSTART')[0]).toBe('DTSTART;TZID=Europe/Berlin:20261006T100000');
    expect(lines(result, 'DTEND')[0]).toBe('DTEND;TZID=Europe/Berlin:20261006T104500');
    expect(lines(result, 'EXDATE')).toEqual(['EXDATE;TZID=Europe/Berlin:20261117T100000']);
    expect(lines(result, 'SEQUENCE')).toEqual(['SEQUENCE:2']);
    expect(result).toContain('SUMMARY:Platform weekly');
  });

  it('applies a new time set on a later week to the whole series from its start', () => {
    const result = mergeEditedIcal(
      stored,
      edited({ times: times('20261201T113000', '20261201T120000') }),
      {
        attendeesBefore: FORM_ATTENDEES,
        opened: edited({ times: times('20261201T100000', '20261201T104500') }),
      },
    );
    expect(lines(result, 'DTSTART')[0]).toBe('DTSTART;TZID=Europe/Berlin:20261006T113000');
    // The new length too: half an hour.
    expect(lines(result, 'DTEND')[0]).toBe('DTEND;TZID=Europe/Berlin:20261006T120000');
    expect(lines(result, 'EXDATE')).toEqual(['EXDATE;TZID=Europe/Berlin:20261117T113000']);
  });

  it('reads an exception written in UTC in the series zone, across the change of clocks', () => {
    // The series starts in summer time (UTC+2); 17 November is winter time
    // (UTC+1), so 10:00 there is 09:00Z.
    const utcSkip = stored.replace(
      'EXDATE;TZID=Europe/Berlin:20261117T100000',
      'EXDATE:20261117T090000Z',
    );
    const result = mergeEditedIcal(
      utcSkip,
      edited({ times: times('20261006T110000', '20261006T114500') }),
      { attendeesBefore: FORM_ATTENDEES },
    );
    expect(lines(result, 'EXDATE')).toEqual(['EXDATE;TZID=Europe/Berlin:20261117T110000']);
  });

  it('writes every exception as a time when an all-day series gets one', () => {
    const allDay = text([
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Apple Inc.//macOS 15.1//EN',
      'BEGIN:VEVENT',
      'UID:2C1D6E1B-74A0-4E7B-9E59-3E2F0D7C5B11',
      'DTSTAMP:20251220T090000Z',
      'DTSTART;VALUE=DATE:20260105',
      'DTEND;VALUE=DATE:20260106',
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      'EXDATE;VALUE=DATE:20260112',
      'SUMMARY:Team planning',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:2C1D6E1B-74A0-4E7B-9E59-3E2F0D7C5B11',
      'RECURRENCE-ID;VALUE=DATE:20260119',
      'DTSTAMP:20251220T090000Z',
      'DTSTART;VALUE=DATE:20260119',
      'DTEND;VALUE=DATE:20260120',
      'SUMMARY:Team planning (offsite)',
      'END:VEVENT',
      'END:VCALENDAR',
    ]);
    const form = text([
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Forward Email//Webmail//EN',
      ...ZONE,
      'BEGIN:VEVENT',
      'UID:x',
      'DTSTAMP:20261211T140000Z',
      'DTSTART;TZID=Europe/Berlin:20260105T090000',
      'DTEND;TZID=Europe/Berlin:20260105T100000',
      'SUMMARY:Team planning',
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      'END:VEVENT',
      'END:VCALENDAR',
    ]);
    const result = mergeEditedIcal(allDay, form);
    // RFC 5545: EXDATE and RECURRENCE-ID have the same value type as DTSTART.
    expect(lines(result, 'DTSTART')).toEqual([
      'DTSTART;TZID=Europe/Berlin:20260105T090000',
      'DTSTART;TZID=Europe/Berlin:20260119T090000',
    ]);
    expect(lines(result, 'EXDATE')).toEqual(['EXDATE;TZID=Europe/Berlin:20260112T090000']);
    expect(lines(result, 'RECURRENCE-ID')).toEqual([
      'RECURRENCE-ID;TZID=Europe/Berlin:20260119T090000',
    ]);
    expect(lines(result, 'DTEND')).toEqual([
      'DTEND;TZID=Europe/Berlin:20260105T100000',
      'DTEND;TZID=Europe/Berlin:20260119T100000',
    ]);
    // The zone the times name is now in the object.
    expect(result).toContain('TZID:Europe/Berlin');
  });

  it('leaves the dates of an event that does not repeat alone', () => {
    const once = STORED.replace('RRULE:FREQ=WEEKLY;BYDAY=TU\r\n', '');
    const result = mergeEditedIcal(
      once,
      edited({ times: times('20261006T110000', '20261006T114500') }),
      { attendeesBefore: FORM_ATTENDEES },
    );
    expect(lines(result, 'EXDATE')).toEqual(['EXDATE;TZID=Europe/Berlin:20261117T100000']);
  });
});

describe('a repeating task edited from a later week', () => {
  // A weekly chore as Thunderbird stores it: half an hour from 18:00.
  const task = text([
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VTODO',
    'UID:bins-out',
    'DTSTAMP:20260820T090000Z',
    'DTSTART:20260901T160000Z',
    'DUE:20260901T163000Z',
    'RRULE:FREQ=WEEKLY;BYDAY=TU',
    'SUMMARY:Bins out',
    'END:VTODO',
    'END:VCALENDAR',
  ]);
  // The task form has one time, so it writes the due time as the start
  const form = (summary: string, at: string) =>
    text([
      'BEGIN:VCALENDAR',
      'BEGIN:VTODO',
      'UID:bins-out',
      'DTSTAMP:20261006T060000Z',
      `DTSTART:${at}`,
      `DUE:${at}`,
      `SUMMARY:${summary}`,
      'END:VTODO',
      'END:VCALENDAR',
    ]);
  const line = (ical: string, name: string) =>
    ical.split('\r\n').find((l) => l.startsWith(`${name}:`));

  it('keeps the series start and its half hour when only the title changed', () => {
    const out = mergeEditedIcal(task, form('Bins and recycling out', '20260929T160000Z'), {
      opened: form('Bins out', '20260929T160000Z'),
    });
    expect(line(out, 'SUMMARY')).toBe('SUMMARY:Bins and recycling out');
    expect(line(out, 'DTSTART')).toBe('DTSTART:20260901T160000Z');
    expect(line(out, 'DUE')).toBe('DUE:20260901T163000Z');
  });

  it('moves both by the hour the time was moved', () => {
    const out = mergeEditedIcal(task, form('Bins out', '20260929T170000Z'), {
      opened: form('Bins out', '20260929T160000Z'),
    });
    expect(line(out, 'DTSTART')).toBe('DTSTART:20260901T170000Z');
    expect(line(out, 'DUE')).toBe('DUE:20260901T173000Z');
  });
});

describe('a task that does not repeat', () => {
  // The task form has one date and time, written as both start and due
  const form = (summary: string, at: string) =>
    text([
      'BEGIN:VCALENDAR',
      'BEGIN:VTODO',
      'UID:quarterly-report',
      'DTSTAMP:20261213T090000Z',
      `DTSTART;TZID=Europe/Berlin:${at}`,
      `DUE;TZID=Europe/Berlin:${at}`,
      `SUMMARY:${summary}`,
      'END:VTODO',
      'END:VCALENDAR',
    ]);
  const line = (ical: string, name: string) =>
    ical.split('\r\n').find((l) => l.startsWith(`${name}:`) || l.startsWith(`${name};`));

  // Started Monday morning, due Friday afternoon
  const report = text([
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VTODO',
    'UID:quarterly-report',
    'DTSTAMP:20261201T090000Z',
    'DTSTART;TZID=Europe/Berlin:20261214T090000',
    'DUE;TZID=Europe/Berlin:20261218T170000',
    'SUMMARY:Quarterly report',
    'END:VTODO',
    'END:VCALENDAR',
  ]);

  it('keeps its due date when only the title changed', () => {
    const out = mergeEditedIcal(report, form('Q4 report', '20261214T090000'), {
      opened: form('Quarterly report', '20261214T090000'),
    });
    expect(line(out, 'SUMMARY')).toBe('SUMMARY:Q4 report');
    expect(line(out, 'DTSTART')).toBe('DTSTART;TZID=Europe/Berlin:20261214T090000');
    expect(line(out, 'DUE')).toBe('DUE;TZID=Europe/Berlin:20261218T170000');
  });

  it('moved a day later, is due a day later', () => {
    const out = mergeEditedIcal(report, form('Quarterly report', '20261215T090000'), {
      opened: form('Quarterly report', '20261214T090000'),
    });
    expect(line(out, 'DTSTART')).toBe('DTSTART;TZID=Europe/Berlin:20261215T090000');
    expect(line(out, 'DUE')).toBe('DUE;TZID=Europe/Berlin:20261219T170000');
  });

  // Apple Reminders: a due day, no time and no start
  const reminder = text([
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VTODO',
    'UID:quarterly-report',
    'DTSTAMP:20261201T090000Z',
    'DUE;VALUE=DATE:20261215',
    'SUMMARY:Quarterly report',
    'END:VTODO',
    'END:VCALENDAR',
  ]);

  it('a due day without a time stays one, and gets no start', () => {
    const out = mergeEditedIcal(reminder, form('Q4 report', '20261215T000000'), {
      opened: form('Quarterly report', '20261215T000000'),
    });
    expect(line(out, 'DUE')).toBe('DUE;VALUE=DATE:20261215');
    expect(line(out, 'DTSTART')).toBeUndefined();
  });

  it('a due day moved in the form moves as a day', () => {
    const out = mergeEditedIcal(reminder, form('Quarterly report', '20261217T000000'), {
      opened: form('Quarterly report', '20261215T000000'),
    });
    expect(line(out, 'DUE')).toBe('DUE;VALUE=DATE:20261217');
  });
});

describe('a series kept in UTC, renamed on a device in another zone', () => {
  // A feed that writes every time in UTC; the form shows it in Denver time
  const stored = text([
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:standup',
    'DTSTAMP:20261101T090000Z',
    'DTSTART:20260105T150000Z',
    'DTEND:20260105T153000Z',
    'RRULE:FREQ=WEEKLY;BYDAY=MO',
    'SEQUENCE:2',
    'SUMMARY:Standup',
    'END:VEVENT',
    'END:VCALENDAR',
  ]);
  const form = (summary: string, from: string, to: string) =>
    text([
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:standup',
      'DTSTAMP:20261214T090000Z',
      `DTSTART;TZID=America/Denver:${from}`,
      `DTEND;TZID=America/Denver:${to}`,
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      `SUMMARY:${summary}`,
      'END:VEVENT',
      'END:VCALENDAR',
    ]);
  const line = (ical: string, name: string) =>
    ical.split('\r\n').find((l) => l.startsWith(`${name}:`) || l.startsWith(`${name};`));

  it('keeps its times in UTC and its sequence', () => {
    // 14 December, 08:00 in Denver, is this week's 15:00Z
    const out = mergeEditedIcal(
      stored,
      form('Daily standup', '20261214T080000', '20261214T083000'),
      {
        opened: form('Standup', '20261214T080000', '20261214T083000'),
      },
    );
    expect(line(out, 'SUMMARY')).toBe('SUMMARY:Daily standup');
    expect(line(out, 'DTSTART')).toBe('DTSTART:20260105T150000Z');
    expect(line(out, 'DTEND')).toBe('DTEND:20260105T153000Z');
    expect(line(out, 'SEQUENCE')).toBe('SEQUENCE:2');
  });

  it('a new time still moves it', () => {
    const out = mergeEditedIcal(stored, form('Standup', '20261214T090000', '20261214T093000'), {
      opened: form('Standup', '20261214T080000', '20261214T083000'),
    });
    expect(line(out, 'DTSTART')).not.toBe('DTSTART:20260105T150000Z');
    expect(line(out, 'SEQUENCE')).toBe('SEQUENCE:3');
  });
});

describe('a series that has a DURATION and no end', () => {
  it('keeps its length when only the title changes', () => {
    const event = (lines: string[]) =>
      text(['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:d', ...lines, 'END:VEVENT', 'END:VCALENDAR']);
    const form = (summary: string) =>
      event([
        'DTSTART:20261006T100000Z',
        'DTEND:20261006T110000Z',
        'RRULE:FREQ=WEEKLY',
        `SUMMARY:${summary}`,
      ]);
    const merged = mergeEditedIcal(
      event(['DTSTART:20261006T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=WEEKLY', 'SUMMARY:Old']),
      form('New'),
      { opened: form('Old') },
    );
    expect(merged).toContain('SUMMARY:New');
    expect(merged).toContain('DURATION:PT1H');
  });
});

describe('a series with no end at all', () => {
  const event = (lines: string[]) =>
    text(['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:p', ...lines, 'END:VEVENT', 'END:VCALENDAR']);
  const form = (start: string, end: string) =>
    event([`DTSTART:${start}`, `DTEND:${end}`, 'RRULE:FREQ=WEEKLY', 'SUMMARY:Pill']);
  const stored = event(['DTSTART:20270105T100000Z', 'RRULE:FREQ=WEEKLY', 'SUMMARY:Pill']);
  const opened = form('20270105T100000Z', '20270106T100000Z');

  it('still has none after it moved to another time', () => {
    const out = mergeEditedIcal(stored, form('20270105T110000Z', '20270106T110000Z'), { opened });
    expect(out).toContain('DTSTART:20270105T110000Z');
    expect(out).not.toContain('DTEND');
  });

  it('gets the length the user gives it', () => {
    const out = mergeEditedIcal(stored, form('20270105T110000Z', '20270105T113000Z'), { opened });
    expect(out).toContain('DTEND:20270105T113000Z');
  });
});
