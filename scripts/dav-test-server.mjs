/**
 * An in-memory CalDAV server for the engine's live tests.
 *
 * The protocol side is caldav-adapter, the CalDAV middleware Forward Email
 * maintains and runs. This file only supplies the storage it asks for, kept
 * in memory and reset to the calendars below before each test.
 *
 * Served over HTTPS with ImapKit's test certificate (localhost), so the tests
 * reach it the same way they reach the IMAP server, or with the `credentials`
 * ({ key, cert }) given to startDavServer.
 *
 *   /.well-known/caldav     301 to /dav/
 *   /dav/...                CalDAV
 *
 * On a second, plain HTTP port that serves nothing else (like ImapKit's
 * control port):
 *   POST /__test/reset      put the calendars back as below
 *   GET  /__test/events/:calendarId   what the server holds, for assertions
 */
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import Koa from 'koa';
import caldavAdapter from 'caldav-adapter';

const require = createRequire(import.meta.url);
const certDir = path.join(path.dirname(require.resolve('imapkit/package.json')), 'cert');

export const DAV_USER = 'testuser';
export const DAV_PASSWORD = 'testpass';
const PRINCIPAL = 'testuser';

const event = (uid, summary, start, end, extra = []) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Forward Email//dav-test-server//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20261101T090000Z',
    `DTSTART:${start}`,
    `DTEND:${end}`,
    `SUMMARY:${summary}`,
    ...extra,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');

function seed() {
  return [
    {
      calendarId: 'personal',
      name: 'Personal',
      description: 'Things at home',
      color: '#3366CCFF',
      order: 1,
      events: [
        ['lunch-1', 'Lunch with Bob', '20261105T120000Z', '20261105T130000Z'],
        ['dentist-1', 'Dentist', '20261112T090000Z', '20261112T093000Z'],
      ],
    },
    {
      calendarId: 'work',
      name: 'Work',
      description: '',
      color: '#CC3333FF',
      order: 2,
      events: [
        [
          'standup-1',
          'Stand-up',
          '20261102T090000Z',
          '20261102T091500Z',
          ['RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'],
        ],
        // Non-ASCII text, as a server stores it
        ['reunion-1', 'Réunion du comité', '20261103T083000Z', '20261103T093000Z'],
      ],
    },
  ];
}

let revision = 0;
let calendars = new Map();

const syncToken = (rev) => `http://dav-test-server.invalid/sync/${rev}`;
const revisionOf = (token) => {
  const match = /\/sync\/(\d+)$/.exec(String(token || ''));
  return match ? Number(match[1]) : null;
};

function bump(calendar) {
  revision += 1;
  calendar.rev = revision;
  calendar.synctoken = syncToken(revision);
  return revision;
}

export function reset() {
  revision = 0;
  calendars = new Map();
  for (const spec of seed()) {
    const calendar = {
      _id: spec.calendarId,
      calendarId: spec.calendarId,
      name: spec.name,
      description: spec.description,
      color: spec.color,
      order: spec.order,
      timezone: '',
      readonly: false,
      has_vevent: true,
      events: new Map(),
    };
    bump(calendar);
    for (const [uid, summary, start, end, extra] of spec.events) {
      const eventId = `${uid}.ics`;
      write(
        calendar,
        eventId,
        `/dav/cal/${PRINCIPAL}/${spec.calendarId}/${eventId}`,
        event(uid, summary, start, end, extra),
      );
    }
    calendars.set(spec.calendarId, calendar);
  }
}

reset();

const live = (calendar) => [...calendar.events.values()].filter((e) => !e.deleted_at);

/** First DTSTART and DTEND of an event, as epoch ms. Enough for range queries. */
function bounds(ical) {
  const read = (name) => {
    const match = new RegExp(`^${name}[^:\\r\\n]*:(\\d{8})(?:T(\\d{6})Z?)?`, 'm').exec(ical);
    if (!match) return null;
    const [d, t = '000000'] = [match[1], match[2]];
    return Date.UTC(
      +d.slice(0, 4),
      +d.slice(4, 6) - 1,
      +d.slice(6, 8),
      +t.slice(0, 2),
      +t.slice(2, 4),
      +t.slice(4, 6),
    );
  };
  const start = read('DTSTART');
  return { start, end: read('DTEND') ?? start, recurring: /^RRULE:/m.test(ical) };
}

function write(calendar, eventId, href, ical) {
  const rev = bump(calendar);
  const record = { eventId, href, ical, etag: `e${rev}`, rev, deleted_at: null };
  calendar.events.set(eventId, record);
  return record;
}

const data = {
  getCalendarId: (_ctx, calendar) => calendar.calendarId,
  getETag: (_ctx, object) => `"${object.etag || `c${object.rev}`}"`,

  async getCalendar(_ctx, { calendarId }) {
    return calendars.get(calendarId) || null;
  },
  async getCalendarsForPrincipal() {
    return [...calendars.values()].sort((a, b) => a.order - b.order);
  },
  async createCalendar(ctx, props) {
    const calendarId = ctx.state.params.calendarId;
    const calendar = {
      _id: calendarId,
      calendarId,
      name: props.name || calendarId,
      description: props.description || '',
      color: props.color || '',
      timezone: props.timezone || '',
      order: calendars.size + 1,
      readonly: false,
      has_vevent: true,
      events: new Map(),
    };
    bump(calendar);
    calendars.set(calendarId, calendar);
    return calendar;
  },
  async updateCalendar(_ctx, { calendarId, updates }) {
    const calendar = calendars.get(calendarId);
    if (!calendar) return null;
    Object.assign(calendar, updates || {});
    bump(calendar);
    return calendar;
  },
  async deleteCalendar(_ctx, { calendarId }) {
    calendars.delete(calendarId);
  },

  async getEventsForCalendar(_ctx, { calendarId, showDeleted, syncToken: token }) {
    const calendar = calendars.get(calendarId);
    if (!calendar) return [];
    const since = revisionOf(token);
    const all = [...calendar.events.values()];
    if (since != null) return all.filter((e) => e.rev > since);
    return showDeleted ? all.filter((e) => !e.deleted_at) : live(calendar);
  },
  async getEventsByDate(_ctx, { calendarId, start, end }) {
    const calendar = calendars.get(calendarId);
    if (!calendar) return [];
    const from = start ? new Date(start).getTime() : -Infinity;
    const to = end ? new Date(end).getTime() : Infinity;
    return live(calendar).filter((e) => {
      const b = bounds(e.ical);
      if (b.recurring || b.start == null) return true;
      return b.start < to && b.end > from;
    });
  },
  async getEvent(_ctx, { calendarId, eventId }) {
    // caldav-adapter strips ".ics" from the href on multiget but not on PUT
    // or GET; Forward Email's storage finds the event either way, so this
    // does too.
    const events = calendars.get(calendarId)?.events;
    const record = events?.get(eventId) || events?.get(`${eventId}.ics`);
    return record && !record.deleted_at ? record : null;
  },
  async createEvent(ctx, { calendarId, eventId }) {
    const calendar = calendars.get(calendarId);
    if (!calendar) throw Object.assign(new Error('No such calendar'), { status: 404 });
    return write(calendar, eventId, ctx.path, ctx.request.body);
  },
  async updateEvent(ctx, { calendarId, eventId }) {
    const calendar = calendars.get(calendarId);
    const existing = calendar.events.get(eventId);
    return write(calendar, eventId, existing?.href || ctx.path, ctx.request.body);
  },
  async deleteEvent(_ctx, { calendarId, eventId }) {
    const calendar = calendars.get(calendarId);
    const record = calendar?.events.get(eventId);
    if (!record) return;
    // Kept as a tombstone so sync-collection can report it removed.
    const rev = bump(calendar);
    Object.assign(record, { deleted_at: new Date(), rev });
  },

  async buildICS(_ctx, events) {
    if (!Array.isArray(events)) return events.ical;
    const bodies = events.map((e) =>
      e.ical.replace(/^[\s\S]*?(BEGIN:VEVENT)/, '$1').replace(/END:VCALENDAR\s*$/, ''),
    );
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', ...bodies, 'END:VCALENDAR', ''].join('\r\n');
  },
};

function controlApp() {
  const app = new Koa();
  app.use(async (ctx) => {
    if (ctx.path === '/__test/reset' && ctx.method === 'POST') {
      reset();
      ctx.status = 204;
      return;
    }
    const peek = /^\/__test\/events\/([^/]+)$/.exec(ctx.path);
    if (peek && ctx.method === 'GET') {
      const calendar = calendars.get(decodeURIComponent(peek[1]));
      ctx.status = calendar ? 200 : 404;
      ctx.body = calendar
        ? live(calendar).map(({ eventId, href, ical, etag }) => ({ eventId, href, ical, etag }))
        : null;
      return;
    }
    ctx.status = 404;
  });
  return app;
}

export async function startDavServer({ host = '127.0.0.1', credentials } = {}) {
  const app = new Koa();
  app.use(
    caldavAdapter({
      caldavRoot: 'dav',
      calendarRoot: 'cal',
      principalRoot: 'p',
      authRealm: 'dav-test-server',
      async authenticate(_ctx, { username, password }) {
        if (username !== DAV_USER || password !== DAV_PASSWORD) return null;
        return {
          principalId: PRINCIPAL,
          principalName: 'testuser@example.org',
          email: 'testuser@example.org',
          username,
        };
      },
      data,
    }),
  );

  const server = https.createServer(
    credentials ?? {
      key: readFileSync(path.join(certDir, 'server.key')),
      cert: readFileSync(path.join(certDir, 'server.crt')),
    },
    app.callback(),
  );
  const control = http.createServer(controlApp().callback());
  await Promise.all([
    new Promise((resolve) => server.listen(0, host, resolve)),
    new Promise((resolve) => control.listen(0, host, resolve)),
  ]);
  const close = (s) => new Promise((resolve) => s.close(() => resolve()));
  return {
    port: server.address().port,
    controlPort: control.address().port,
    stop: () => Promise.all([close(server), close(control)]),
  };
}

// Run on its own for poking at by hand: node scripts/dav-test-server.mjs
if (import.meta.url === `file://${process.argv[1]}`) {
  const { port, controlPort } = await startDavServer();
  console.log(
    `CalDAV test server on https://localhost:${port}/dav/ (${DAV_USER} / ${DAV_PASSWORD})`,
  );
  console.log(`Control port http://127.0.0.1:${controlPort}/__test/reset`);
}
