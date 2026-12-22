/**
 * Calendars of an account on a custom server come from its CalDAV server
 * through the mail engine. The engine is stood in for by a small server that
 * keeps etags and sync tokens the way RFC 4791 and RFC 6578 describe; the
 * backend, the id mapping and the iCalendar reading are the real code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  remoteRequest: vi.fn(),
  accounts: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../src/utils/storage', () => ({
  Local: { get: () => null },
  Accounts: { getAll: () => h.accounts },
}));
vi.mock('../../src/utils/platform.js', () => ({ isTauriDesktop: false }));
vi.mock('../../src/utils/remote', () => ({
  Remote: { request: (...a: unknown[]) => h.remoteRequest(...a) },
}));

import { setMailEngineForTests } from '../../src/backends/engine-bridge';
import { setDavSyncStoreForTests } from '../../src/backends/dav-sync';
import {
  calendarBackendFor,
  davId,
  eventRecordFromIcal,
  forwardEmailCalendar,
  hrefOfDavId,
  resetCalendarBackend,
} from '../../src/backends/calendar';

const ADA = 'ada@example.org';
const HOME = '/dav/cal/ada/';
const WORK = `${HOME}work/`;
const HOMECAL = `${HOME}home/`;

const ics = (uid: string, summary: string, start = 'DTSTART:20261105T120000Z') =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    start,
    'DTEND:20261105T130000Z',
    `SUMMARY:${summary}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');

/** A CalDAV server in miniature: what the engine commands would reach. */
function fakeServer() {
  let rev = 0;
  const calendars = new Map<
    string,
    { name: string; color: string; readOnly?: boolean; components?: string[] }
  >([
    [WORK, { name: 'Work', color: '#CC3333FF' }],
    [HOMECAL, { name: 'Home', color: '#3366CCFF' }],
  ]);
  const items = new Map<string, { data: string; etag: string; rev: number }>();
  const removed = new Map<string, number>();
  const write = (href: string, data: string) => {
    rev += 1;
    items.set(href, { data, etag: `"e${rev}"`, rev });
    removed.delete(href);
  };
  write(`${WORK}standup.ics`, ics('standup', 'Stand-up'));
  write(`${WORK}review.ics`, ics('review', 'Review'));
  write(`${HOMECAL}dentist.ics`, ics('dentist', 'Dentist'));
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const inCollection = (collection: string, href: string) =>
    href.startsWith(collection) && !href.slice(collection.length).includes('/');

  const invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case 'dav_open':
        return {
          handle: 'h1',
          calendars: true,
          contacts: false,
          calendarHome: HOME,
          contactsHome: null,
        };
      case 'dav_collections':
        return [...calendars].map(([href, c]) => ({
          href,
          name: c.name,
          color: c.color,
          description: null,
          order: null,
          syncToken: `t${rev}`,
          supportsSync: true,
          etag: null,
          readOnly: c.readOnly === true,
          components: c.components ?? [],
        }));
      case 'dav_changes': {
        const collection = String(args.href);
        const since = args.token ? Number(String(args.token).slice(1)) : null;
        const changed = [...items]
          .filter(([href, i]) => inCollection(collection, href) && (since == null || i.rev > since))
          .map(([href, i]) => ({ href, etag: i.etag }));
        const deleted =
          since == null
            ? []
            : [...removed]
                .filter(([href, r]) => inCollection(collection, href) && r > since)
                .map(([href]) => href);
        return { full: since == null, token: `t${rev}`, changed, deleted };
      }
      case 'dav_get':
        return (args.hrefs as string[]).map((href) => {
          const item = items.get(href);
          return item
            ? { href, etag: item.etag, data: item.data, status: null }
            : { href, etag: null, data: null, status: 404 };
        });
      case 'dav_put': {
        const href = String(args.href);
        const existing = items.get(href);
        if (args.etag == null && existing) throw { kind: 'conflict', message: 'exists' };
        if (args.etag != null && existing?.etag !== args.etag) {
          throw { kind: 'conflict', message: 'changed elsewhere' };
        }
        write(href, String(args.data));
        return items.get(href)!.etag;
      }
      case 'dav_delete': {
        const href = String(args.href);
        const existing = items.get(href);
        if (existing && existing.etag !== args.etag) throw { kind: 'conflict', message: 'x' };
        items.delete(href);
        rev += 1;
        removed.set(href, rev);
        return null;
      }
      case 'dav_create_calendar':
        calendars.set(String(args.href), { name: String(args.name), color: String(args.color) });
        return null;
      case 'dav_delete_collection':
        calendars.delete(String(args.href));
        return null;
      default:
        throw { kind: 'input', message: `unexpected ${cmd}` };
    }
  };
  return { invoke, calls, items, write, calendars };
}

let server: ReturnType<typeof fakeServer>;

const signInAda = (caldav: Record<string, unknown> | null) => {
  h.accounts = [
    {
      email: ADA,
      kind: 'imap',
      imap: { host: 'mail.example.org', port: 993, security: 'tls', username: ADA, password: 'pw' },
      ...(caldav ? { caldav } : {}),
    },
  ];
};

/** Sync state kept in memory, standing in for IndexedDB. */
const saved = new Map<string, unknown>();
const memoryStore = {
  get: async (key: string) => structuredClone(saved.get(key)),
  put: async (key: string, value: unknown) => void saved.set(key, structuredClone(value)),
  delete: async (key: string) => void saved.delete(key),
};
setDavSyncStoreForTests(memoryStore);

beforeEach(() => {
  saved.clear();
  server = fakeServer();
  setMailEngineForTests(server.invoke);
  h.remoteRequest.mockReset();
  signInAda({ url: 'https://caldav.example.org', username: ADA });
  resetCalendarBackend(ADA);
});

afterEach(() => setMailEngineForTests(null));

const titles = (events: unknown[] | null) =>
  (events || []).map((e) => (e as { summary: string }).summary).sort();

describe('which calendar an account has', () => {
  it('is the Forward Email API for a Forward Email account', () => {
    h.accounts = [{ email: 'bob@forwardemail.net', aliasAuth: 'bob@forwardemail.net:pw' }];
    expect(calendarBackendFor('bob@forwardemail.net')).toBe(forwardEmailCalendar);
  });

  it('is none for an account on a custom server with no calendar server', () => {
    signInAda(null);
    expect(calendarBackendFor(ADA)).toBeNull();
  });

  it('is its CalDAV server otherwise, and nothing is asked of the API', async () => {
    const backend = calendarBackendFor(ADA)!;
    expect(backend).not.toBe(forwardEmailCalendar);
    await backend.listCalendars();
    await backend.listEvents(null);
    expect(h.remoteRequest).not.toHaveBeenCalled();
    // No password was saved for it, so the incoming mail password is used.
    expect(server.calls.find((c) => c.cmd === 'dav_open')!.args).toMatchObject({
      kind: 'calendar',
      dav: { url: 'https://caldav.example.org', password: 'pw' },
    });
  });
});

describe('an event saved through the Forward Email API', () => {
  // What the event form builds for an event with a guest: the METHOD is
  // for the invitation that goes out by mail, not for the stored copy.
  const invitation = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Forward Email//Webmail//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:planning-1',
    'DTSTART:20261105T120000Z',
    'DTEND:20261105T130000Z',
    'SUMMARY:Planning',
    'ORGANIZER:mailto:bob@forwardemail.net',
    'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:grace@example.org',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const sentIcal = () => String(h.remoteRequest.mock.calls.at(-1)![1].ical);

  it('is stored without the METHOD line, and with everything else', async () => {
    h.remoteRequest.mockResolvedValue({});
    await forwardEmailCalendar.createEvent('cal-1', invitation);
    expect(h.remoteRequest.mock.calls.at(-1)![1]).toMatchObject({ calendar_id: 'cal-1' });
    expect(sentIcal()).toBe(invitation.replace('METHOD:REQUEST\r\n', ''));

    await forwardEmailCalendar.updateEvent('ev-1', 'cal-1', invitation);
    expect(h.remoteRequest.mock.calls.at(-1)![1]).toMatchObject({ id: 'ev-1' });
    expect(sentIcal()).toBe(invitation.replace('METHOD:REQUEST\r\n', ''));
  });

  it('is sent as it is when there is no METHOD', async () => {
    h.remoteRequest.mockResolvedValue({});
    await forwardEmailCalendar.createEvent('cal-1', ics('plain', 'Plain'));
    expect(sentIcal()).toBe(ics('plain', 'Plain'));
  });
});

describe('reading', () => {
  it('lists calendars with ids that lead back to their hrefs', async () => {
    const calendars = (await calendarBackendFor(ADA)!.listCalendars())!;
    expect(calendars.map((c) => [c.name, c.color])).toEqual([
      ['Work', '#CC3333'],
      ['Home', '#3366CC'],
    ]);
    expect(hrefOfDavId(calendars[0].id)).toBe(WORK);
    // (no component set said: any)
    expect(calendars.map((c) => c.components)).toEqual([[], []]);
  });

  // iCloud keeps tasks in calendars of their own that refuse events.
  it('says what each calendar takes, where the server says', async () => {
    server.calendars.set(WORK, { ...server.calendars.get(WORK)!, components: ['VTODO'] });
    const listed = (await calendarBackendFor(ADA)!.listCalendars())!;
    expect(listed.find((c) => c.name === 'Work')?.components).toEqual(['VTODO']);
  });

  it('reads every calendar once, then fetches only what changed', async () => {
    const backend = calendarBackendFor(ADA)!;
    expect(titles(await backend.listEvents(null))).toEqual(['Dentist', 'Review', 'Stand-up']);
    const fetchedFirst = server.calls.filter((c) => c.cmd === 'dav_get');
    expect(fetchedFirst.flatMap((c) => c.args.hrefs as string[])).toHaveLength(3);

    // Another device edits one event and adds one.
    server.write(`${WORK}review.ics`, ics('review', 'Review (moved)'));
    server.write(`${WORK}retro.ics`, ics('retro', 'Retro'));
    server.calls.length = 0;

    expect(titles(await backend.listEvents(null))).toEqual([
      'Dentist',
      'Retro',
      'Review (moved)',
      'Stand-up',
    ]);
    const refetched = server.calls
      .filter((c) => c.cmd === 'dav_get')
      .flatMap((c) => c.args.hrefs as string[])
      .sort();
    expect(refetched).toEqual([`${WORK}retro.ics`, `${WORK}review.ics`]);
  });

  it('drops an event the server reports removed', async () => {
    const backend = calendarBackendFor(ADA)!;
    const events = (await backend.listEvents(davId(WORK))) as Array<{ id: string; etag: string }>;
    const standup = events.find((e) => hrefOfDavId(e.id).endsWith('standup.ics'))!;
    await server.invoke('dav_delete', { href: hrefOfDavId(standup.id), etag: standup.etag });
    expect(titles(await backend.listEvents(davId(WORK)))).toEqual(['Review']);
  });
});

describe('after the app restarts', () => {
  const fetchedHrefs = () =>
    server.calls.filter((c) => c.cmd === 'dav_get').flatMap((c) => c.args.hrefs as string[]);

  it('asks only for what changed since the last time', async () => {
    await calendarBackendFor(ADA)!.listEvents(null);
    server.write(`${WORK}retro.ics`, ics('retro', 'Retro'));
    // A new page: nothing in memory, only what was kept on the device.
    resetCalendarBackend(ADA);
    server.calls.length = 0;

    const events = await calendarBackendFor(ADA)!.listEvents(null);

    expect(titles(events)).toEqual(['Dentist', 'Retro', 'Review', 'Stand-up']);
    expect(fetchedHrefs()).toEqual([`${WORK}retro.ics`]);
    expect(server.calls.filter((c) => c.cmd === 'dav_changes').every((c) => c.args.token)).toBe(
      true,
    );
  });

  it('does not ask a calendar whose sync token has not moved', async () => {
    const first = calendarBackendFor(ADA)!;
    await first.listCalendars();
    await first.listEvents(null);
    resetCalendarBackend(ADA);
    server.calls.length = 0;

    const backend = calendarBackendFor(ADA)!;
    await backend.listCalendars();
    const events = await backend.listEvents(null);

    expect(titles(events)).toEqual(['Dentist', 'Review', 'Stand-up']);
    expect(server.calls.map((c) => c.cmd)).toEqual(['dav_collections']);
  });

  it('asks again on the next look, even without a new listing', async () => {
    const backend = calendarBackendFor(ADA)!;
    await backend.listCalendars();
    await backend.listEvents(null);
    server.write(`${WORK}retro.ics`, ics('retro', 'Retro'));

    expect(titles(await backend.listEvents(null))).toContain('Retro');
  });

  it('reads everything again when the account now uses another server', async () => {
    await calendarBackendFor(ADA)!.listEvents(null);
    signInAda({ url: 'https://other.example.org', username: ADA });
    resetCalendarBackend(ADA);
    server.calls.length = 0;

    await calendarBackendFor(ADA)!.listEvents(null);

    expect(server.calls.filter((c) => c.cmd === 'dav_changes').map((c) => c.args.token)).toEqual([
      null,
      null,
    ]);
    expect(fetchedHrefs()).toHaveLength(3);
  });

  it('still works when nothing can be kept on the device', async () => {
    setDavSyncStoreForTests({
      get: async () => {
        throw new Error('no database');
      },
      put: async () => {
        throw new Error('no database');
      },
      delete: async () => {},
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(titles(await calendarBackendFor(ADA)!.listEvents(null))).toEqual([
        'Dentist',
        'Review',
        'Stand-up',
      ]);
    } finally {
      warn.mockRestore();
      setDavSyncStoreForTests(memoryStore);
    }
  });
});

describe('writing', () => {
  it('creates an event in the calendar, named after its UID', async () => {
    const backend = calendarBackendFor(ADA)!;
    const created = (await backend.createEvent(davId(WORK), ics('party@x.example', 'Party'))) as {
      id: string;
      calendar_id: string;
      summary: string;
    };
    expect(hrefOfDavId(created.id)).toBe(`${WORK}party@x.example.ics`);
    expect(created.calendar_id).toBe(davId(WORK));
    expect(created.summary).toBe('Party');
  });

  it('names an event after the whole of a UID folded over two lines', async () => {
    const uid = 'A'.repeat(112);
    const created = (await calendarBackendFor(ADA)!.createEvent(
      davId(WORK),
      ics(`${uid.slice(0, 71)}\r\n ${uid.slice(71)}`, 'Outlook'),
    )) as { id: string };
    expect(hrefOfDavId(created.id)).toBe(`${WORK}${uid}.ics`);
  });

  it('gives an event with an unusual UID a safe name of its own', async () => {
    const backend = calendarBackendFor(ADA)!;
    const created = (await backend.createEvent(davId(WORK), ics('a/../../b c', 'Odd'))) as {
      id: string;
    };
    const href = hrefOfDavId(created.id);
    expect(href.startsWith(WORK)).toBe(true);
    expect(href.slice(WORK.length)).toMatch(/^[0-9a-f-]{36}\.ics$/);
  });

  it('replaces an event with the etag it was read with', async () => {
    const backend = calendarBackendFor(ADA)!;
    const events = (await backend.listEvents(davId(WORK))) as Array<{ id: string; etag: string }>;
    const review = events.find((e) => hrefOfDavId(e.id).endsWith('review.ics'))!;
    await backend.updateEvent(review.id, davId(WORK), ics('review', 'Review v2'));
    const put = server.calls.find((c) => c.cmd === 'dav_put')!;
    expect(put.args.etag).toBe(review.etag);
    expect(server.items.get(`${WORK}review.ics`)!.data).toContain('Review v2');
  });

  it('stores an event without the METHOD line the form writes', async () => {
    // RFC 4791 section 4.1: a stored object must not have one. Some servers
    // refuse it, and others hand it on to clients that then treat the event
    // as an invitation.
    const backend = calendarBackendFor(ADA)!;
    const withMethod = ics('launch@x.example', 'Launch').replace(
      'BEGIN:VEVENT',
      'METHOD:PUBLISH\r\nBEGIN:VEVENT',
    );
    expect(withMethod).toContain('METHOD:PUBLISH');
    const created = (await backend.createEvent(davId(WORK), withMethod)) as { id: string };
    expect(server.items.get(`${WORK}launch@x.example.ics`)!.data).not.toContain('METHOD');
    await backend.updateEvent(created.id, davId(WORK), withMethod.replace('Launch', 'Launch 2'));
    const stored = server.items.get(`${WORK}launch@x.example.ics`)!.data;
    expect(stored).toContain('Launch 2');
    expect(stored).not.toContain('METHOD');
  });

  it('does not overwrite a change made elsewhere first', async () => {
    const backend = calendarBackendFor(ADA)!;
    const events = (await backend.listEvents(davId(WORK))) as Array<{ id: string }>;
    const review = events.find((e) => hrefOfDavId(e.id).endsWith('review.ics'))!;
    server.write(`${WORK}review.ics`, ics('review', 'Theirs'));
    await expect(
      backend.updateEvent(review.id, davId(WORK), ics('review', 'Mine')),
    ).rejects.toMatchObject({ kind: 'conflict' });
    expect(server.items.get(`${WORK}review.ics`)!.data).toContain('Theirs');
  });

  it('moves an event to another calendar by writing it there first', async () => {
    const backend = calendarBackendFor(ADA)!;
    const events = (await backend.listEvents(davId(WORK))) as Array<{ id: string }>;
    const review = events.find((e) => hrefOfDavId(e.id).endsWith('review.ics'))!;
    const moved = (await backend.updateEvent(
      review.id,
      davId(HOMECAL),
      ics('review', 'Review'),
    )) as { id: string };
    expect(hrefOfDavId(moved.id).startsWith(HOMECAL)).toBe(true);
    expect(server.items.has(`${WORK}review.ics`)).toBe(false);
    const order = server.calls.filter((c) => ['dav_put', 'dav_delete'].includes(c.cmd));
    expect(order.map((c) => c.cmd)).toEqual(['dav_put', 'dav_delete']);
  });

  it('creates and deletes a calendar under the home the server named', async () => {
    const backend = calendarBackendFor(ADA)!;
    const created = (await backend.createCalendar({
      name: 'Trips & Travel',
      color: '#33aa55',
    })) as {
      id: string;
    };
    const href = hrefOfDavId(created.id);
    expect(href).toMatch(/^\/dav\/cal\/ada\/trips-travel-[0-9a-f]{8}\/$/);
    expect(server.calendars.get(href)?.color).toBe('#33AA55FF');
    await backend.deleteCalendar(created.id);
    expect(server.calendars.has(href)).toBe(false);
  });
});

describe('a calendar shared to be looked at, not changed', () => {
  const HOLIDAYS = `${HOME}holidays_shared_by_grace/`;
  beforeEach(() => {
    server.calendars.set(HOLIDAYS, { name: 'Team holidays', color: '#33AA55FF', readOnly: true });
    server.write(`${HOLIDAYS}newyear.ics`, ics('newyear', 'New Year'));
  });
  const sent = () =>
    server.calls.filter((c) => ['dav_put', 'dav_delete'].includes(c.cmd)).map((c) => c.cmd);

  it('is listed as read-only, and its events are shown', async () => {
    const backend = calendarBackendFor(ADA)!;
    const calendars = (await backend.listCalendars())!;
    expect(calendars.map((c) => [c.name, c.read_only])).toEqual([
      ['Work', false],
      ['Home', false],
      ['Team holidays', true],
    ]);
    expect(titles(await backend.listEvents(davId(HOLIDAYS)))).toEqual(['New Year']);
  });

  it('is not sent a new event, an edit or a delete', async () => {
    const backend = calendarBackendFor(ADA)!;
    const [newYear] = (await backend.listEvents(davId(HOLIDAYS))) as Array<{ id: string }>;
    await expect(backend.createEvent(davId(HOLIDAYS), ics('mine', 'Mine'))).rejects.toMatchObject({
      kind: 'readonly',
      status: 422,
    });
    await expect(
      backend.updateEvent(newYear.id, davId(HOLIDAYS), ics('newyear', 'Changed')),
    ).rejects.toMatchObject({ kind: 'readonly' });
    await expect(backend.deleteEvent(newYear.id, davId(HOLIDAYS))).rejects.toMatchObject({
      kind: 'readonly',
    });
    expect(sent()).toEqual([]);
    expect(server.items.get(`${HOLIDAYS}newyear.ics`)!.data).toContain('New Year');
  });

  it('keeps an event that cannot be moved out of it, without leaving a copy', async () => {
    const backend = calendarBackendFor(ADA)!;
    const [newYear] = (await backend.listEvents(davId(HOLIDAYS))) as Array<{ id: string }>;
    await expect(
      backend.updateEvent(newYear.id, davId(WORK), ics('newyear', 'New Year')),
    ).rejects.toMatchObject({ kind: 'readonly' });
    expect(sent()).toEqual([]);
    expect([...server.items.keys()].filter((href) => href.includes('newyear'))).toEqual([
      `${HOLIDAYS}newyear.ics`,
    ]);
  });

  it('is not sent an event moved into it from another calendar', async () => {
    const backend = calendarBackendFor(ADA)!;
    const events = (await backend.listEvents(davId(WORK))) as Array<{ id: string }>;
    const review = events.find((e) => hrefOfDavId(e.id).endsWith('review.ics'))!;
    await expect(
      backend.updateEvent(review.id, davId(HOLIDAYS), ics('review', 'Review')),
    ).rejects.toMatchObject({ kind: 'readonly' });
    expect(sent()).toEqual([]);
  });
});

describe('reading iCalendar text into the fields the screen uses', () => {
  it('converts a time in a named zone with the zone database', () => {
    const record = eventRecordFromIcal(
      ics('z', 'Call', 'DTSTART;TZID=America/New_York:20260706T090000'),
      `${WORK}z.ics`,
      WORK,
      '"e1"',
    )!;
    // 09:00 in New York in July is 13:00 UTC (EDT, UTC-4).
    expect(record.start_date).toBe('2026-07-06T13:00:00.000Z');
    expect(record.timezone).toBe('America/New_York');
  });

  it('keeps a UTC time as it is', () => {
    const record = eventRecordFromIcal(ics('u', 'Lunch'), `${WORK}u.ics`, WORK, null)!;
    expect(record.start_date).toBe('2026-11-05T12:00:00.000Z');
    expect(record.end_date).toBe('2026-11-05T13:00:00.000Z');
  });

  it('reads a task as a task', () => {
    const todo = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VTODO',
      'UID:t1',
      'SUMMARY:File taxes',
      'DUE:20261130T170000Z',
      'STATUS:IN-PROCESS',
      'PERCENT-COMPLETE:40',
      'END:VTODO',
      'END:VCALENDAR',
    ].join('\r\n');
    const record = eventRecordFromIcal(todo, `${WORK}t1.ics`, WORK, null)!;
    expect(record).toMatchObject({
      component_type: 'VTODO',
      summary: 'File taxes',
      status: 'IN-PROCESS',
      percent_complete: 40,
      end_date: '2026-11-30T17:00:00.000Z',
    });
  });

  it('uses the series, not an override, for a recurring event', () => {
    const series = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:s1',
      'RECURRENCE-ID:20261110T090000Z',
      'DTSTART:20261110T100000Z',
      'SUMMARY:Moved once',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:s1',
      'DTSTART:20261103T090000Z',
      'RRULE:FREQ=WEEKLY',
      'SUMMARY:Weekly',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expect(eventRecordFromIcal(series, `${WORK}s1.ics`, WORK, null)!.summary).toBe('Weekly');
  });

  it('lists the attendees, so the edit form opens with them', () => {
    const ical = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:kickoff@x.example',
      'DTSTART:20261214T090000Z',
      'DTEND:20261214T100000Z',
      'SUMMARY:Kickoff',
      'ORGANIZER;CN=Ada:mailto:ada@example.org',
      'ATTENDEE;CN=Ada;PARTSTAT=ACCEPTED:mailto:ada@example.org',
      'ATTENDEE;CN=Grace;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:MAILTO:Grace@Example.org',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const record = eventRecordFromIcal(ical, `${WORK}kickoff.ics`, WORK, '"1"')!;
    expect(record.attendees).toBe('ada@example.org, grace@example.org');
  });

  it('gives back nothing for text that is not iCalendar', () => {
    expect(eventRecordFromIcal('not a calendar', `${WORK}x.ics`, WORK, null)).toBeNull();
  });
});

describe('events other apps wrote', () => {
  it('shows the other events when one has a date that cannot be read', async () => {
    server.write(`${WORK}broken.ics`, ics('broken', 'Broken', 'DTSTART:20261105'));
    const events = (await calendarBackendFor(ADA)!.listEvents(null)) as Array<{ uid: string }>;
    expect(events.map((e) => e.uid).sort()).toEqual(['dentist', 'review', 'standup']);
  });

  it('ends an event that has a DURATION and no end', () => {
    const text = ics('long', 'Long', 'DTSTART;TZID=Europe/Berlin:20261105T120000').replace(
      'DTEND:20261105T130000Z',
      'DURATION:PT1H30M',
    );
    const record = eventRecordFromIcal(text, `${WORK}long.ics`, WORK, null)!;
    expect(record.start_date).toBe('2026-11-05T11:00:00.000Z');
    expect(record.end_date).toBe('2026-11-05T12:30:00.000Z');
  });
});
