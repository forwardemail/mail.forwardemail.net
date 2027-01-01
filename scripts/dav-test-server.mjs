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
 *   /moved/                 301 to /dav/ on another host name for this server
 *                           (127.0.0.1 and localhost), as a parked domain
 *                           could send discovery to someone else's server
 *   /dav/...                CalDAV
 *   /spaced/                an account whose name has a space in it, with one
 *                           calendar, shared with it to read
 *   /cut/                   a principal whose homes cannot be asked for: the
 *                           connection is closed without an answer
 *   /away/                  a principal on the other host name
 *   /named/                 a principal that is not a collection and answers
 *                           only as it was named (".../ada%40example.com/user",
 *                           nothing at ".../ada@example.com/user/"), as
 *                           Google's does
 *
 * On a second, plain HTTP port that serves nothing else (like ImapKit's
 * control port):
 *   POST /__test/reset      put the calendars back as below
 *   GET  /__test/events/:calendarId   what the server holds, for assertions
 *   GET  /__test/signed-in-at         the host names a password was sent to
 *   POST /__test/sync/:mode           how sync-collection answers until the
 *                                     next reset: "parts" gives one event,
 *                                     then the rest (RFC 6578 section 3.6);
 *                                     "refuse-412" refuses any token with 412
 */
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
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
    // Everything inside each object's VCALENDAR: its events, tasks and time
    // zones. Taking only from the first VEVENT on left a task's whole
    // VCALENDAR inside the reply's.
    const bodies = events.map((e) =>
      e.ical
        .replace(/^[\s\S]*?(BEGIN:(?:VEVENT|VTODO|VTIMEZONE))/, '$1')
        .replace(/END:VCALENDAR\s*$/, ''),
    );
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', ...bodies, 'END:VCALENDAR', ''].join('\r\n');
  },
};

/** Host names (without the port) that were sent a password since the last reset. */
const signedInAt = new Set();
/** How sync-collection answers: see the comment at the top. */
let syncMode = 'normal';
const PART_TOKEN = 'http://dav-test-server.invalid/part/1';

const escapeXml = (text) =>
  String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const responseFor = ({ href, etag }) =>
  `<D:response><D:href>${escapeXml(href)}</D:href><D:propstat><D:prop>` +
  `<D:getetag>${escapeXml(etag)}</D:getetag></D:prop>` +
  `<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;

/**
 * Answers a sync-collection REPORT itself in the modes other than "normal".
 * Returns false to leave the request to caldav-adapter.
 */
function syncOverride(ctx, body) {
  if (!/sync-collection/.test(body)) return false;
  const token = /<[^>]*sync-token>([^<]*)</.exec(body)?.[1]?.trim() ?? '';
  if (syncMode === 'refuse-412') {
    if (!token) return false;
    ctx.status = 412;
    return true;
  }
  if (syncMode !== 'parts') return false;
  const id = new RegExp(`^/dav/cal/${PRINCIPAL}/([^/]+)/$`).exec(ctx.path)?.[1];
  const calendar = id && calendars.get(decodeURIComponent(id));
  if (!calendar || (token && token !== PART_TOKEN)) return false;
  const events = live(calendar).sort((a, b) => a.href.localeCompare(b.href));
  const responses = token
    ? events.slice(1).map(responseFor)
    : [
        responseFor(events[0]),
        `<D:response><D:href>${escapeXml(ctx.path)}</D:href>` +
          `<D:status>HTTP/1.1 507 Insufficient Storage</D:status>` +
          `<D:error><D:number-of-matches-within-limits/></D:error></D:response>`,
      ];
  ctx.status = 207;
  ctx.type = 'application/xml; charset=utf-8';
  ctx.body =
    `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">` +
    responses.join('') +
    `<D:sync-token>${escapeXml(token ? calendar.synctoken : PART_TOKEN)}</D:sync-token>` +
    `</D:multistatus>`;
  return true;
}

const SPACED_HOME = '/spaced/cal/Ada%20Lovelace/';
const PROPERTIES = {
  '/spaced/':
    '<D:current-user-principal><D:href>/spaced/p/Ada%20Lovelace/</D:href></D:current-user-principal>',
  '/spaced/p/Ada%20Lovelace/': `<C:calendar-home-set><D:href>${SPACED_HOME}</D:href></C:calendar-home-set>`,
  [`${SPACED_HOME}team_shared_by_Bob%20Stone/`]:
    '<D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>Team</D:displayname>' +
    '<D:current-user-privilege-set><D:privilege><D:read/></D:privilege></D:current-user-privilege-set>' +
    '<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>',
  '/cut/': '<D:current-user-principal><D:href>/cut/p/</D:href></D:current-user-principal>',
  '/named/':
    '<D:current-user-principal><D:href>/named/ada%40example.com/user</D:href></D:current-user-principal>',
  '/named/ada%40example.com/user': `<C:calendar-home-set><D:href>${SPACED_HOME}</D:href></C:calendar-home-set>`,
};

/** Answers the paths above that are not caldav-adapter's. False for any other. */
function fixedAnswer(ctx) {
  // As it was sent: ctx.path is the same, still encoded.
  let href = ctx.path;
  if (href === '/cut/p/') {
    ctx.respond = false;
    ctx.req.socket.destroy();
    return true;
  }
  if (href === SPACED_HOME) href += 'team_shared_by_Bob%20Stone/';
  let properties = PROPERTIES[href];
  if (href === '/away/') {
    const other = ctx.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
    const port = ctx.host.slice(ctx.host.lastIndexOf(':') + 1);
    properties = `<D:current-user-principal><D:href>https://${other}:${port}/dav/p/${PRINCIPAL}/</D:href></D:current-user-principal>`;
  }
  if (!properties) return false;
  ctx.status = 207;
  ctx.type = 'application/xml; charset=utf-8';
  ctx.body =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
    `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${properties}</D:prop>` +
    '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>';
  return true;
}

function controlApp() {
  const app = new Koa();
  app.use(async (ctx) => {
    if (ctx.path === '/__test/reset' && ctx.method === 'POST') {
      reset();
      signedInAt.clear();
      syncMode = 'normal';
      ctx.status = 204;
      return;
    }
    const mode = /^\/__test\/sync\/([a-z0-9-]+)$/.exec(ctx.path);
    if (mode && ctx.method === 'POST') {
      syncMode = mode[1];
      ctx.status = 204;
      return;
    }
    if (ctx.path === '/__test/signed-in-at' && ctx.method === 'GET') {
      ctx.body = [...signedInAt].sort();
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
  app.use(async (ctx, next) => {
    if (ctx.get('authorization')) signedInAt.add(ctx.hostname);
    if (ctx.path === '/moved/') {
      const other = ctx.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
      const port = ctx.host.slice(ctx.host.lastIndexOf(':') + 1);
      ctx.status = 301;
      ctx.redirect(`https://${other}:${port}/dav/`);
      return;
    }
    if (fixedAnswer(ctx)) return;
    if (syncMode !== 'normal' && ctx.method === 'REPORT') {
      const chunks = [];
      for await (const chunk of ctx.req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      if (syncOverride(ctx, body.toString('utf8'))) return;
      // Read here, so given back for caldav-adapter to read again.
      ctx.req = Readable.from([body]);
    }
    await next();
  });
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
