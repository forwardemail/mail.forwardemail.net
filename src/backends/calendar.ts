/**
 * Where an account's calendars live (docs/custom-imap-smtp-architecture.md,
 * section 6).
 *
 * A Forward Email account's are on the Forward Email API. An account on a
 * custom server keeps them on its own CalDAV server, through the mail engine.
 * Both answer with the objects the API has always returned (an event has
 * `id`, `uid`, `calendar_id`, `ical` and the parsed fields), so the Calendar
 * screen reads them the same way.
 */

import { i18n } from '../utils/i18n';
import ICAL from '../utils/ical';
import { Remote } from '../utils/remote';
import { icalUid } from '../utils/calendar-pending';
import { attendeesOfIcal, withoutMethod } from '../utils/ical-merge';
import { icalTimeToDate } from '../utils/ics-parser';
import { storedDavServerFor } from './dav-account';
import {
  davCollections,
  davCreateCalendar,
  davDelete,
  davDeleteCollection,
  davGet,
  davHome,
  davPut,
} from './dav-engine';
import { DavCollectionSync } from './dav-sync';
import { MailEngineError } from './engine-bridge';
import { imapSettingsFor } from './imap-account';
import { base64ToBytes, bytesToBase64 } from './imap-mapping';

export interface CalendarRecord {
  id: string;
  name: string;
  color?: string;
  description?: string;
  order?: number | null;
  [key: string]: unknown;
}

export interface CalendarEventRecord {
  id: string;
  uid?: string;
  calendar_id: string;
  ical: string;
  [key: string]: unknown;
}

export interface ListOptions {
  /** Returns false once the caller no longer wants the answer. */
  isCurrent?: () => boolean;
}

export interface CalendarBackend {
  /** Null when `isCurrent` turned false part way. */
  listCalendars(opts?: ListOptions): Promise<CalendarRecord[] | null>;
  /** Every event, or the events of one calendar. */
  listEvents(calendarId: string | null, opts?: ListOptions): Promise<unknown[] | null>;
  createEvent(calendarId: string, ical: string): Promise<unknown>;
  updateEvent(id: string, calendarId: string, ical: string): Promise<unknown>;
  deleteEvent(id: string, calendarId: string): Promise<void>;
  createCalendar(input: { name: string; color?: string }): Promise<unknown>;
  deleteCalendar(id: string): Promise<void>;
  /** The event with this iCalendar UID, or null. Errors count as not found. */
  findEventByUid(uid: string): Promise<Record<string, unknown> | null>;
}

const matchesUid = (ev: Record<string, unknown>, target: string) =>
  [ev.uid, ev.UID, ev.id, ev.event_id].some(
    (c) => typeof c === 'string' && c.toLowerCase() === target,
  );

// ---------------------------------------------------------------------------
// Forward Email: the API calls the Calendar screen has always made.

const MAX_PAGES = 10_000;
const CALENDARS_PAGE_SIZE = 50;
const EVENTS_PAGE_SIZE = 500;

const listOf = (response: unknown, key: 'calendars' | 'events'): unknown[] => {
  if (Array.isArray(response)) return response;
  const r = response as Record<string, unknown> | null;
  const list = (r?.Result as unknown[]) || (r?.[key] as unknown[]);
  return Array.isArray(list) ? list : [];
};

async function paginate(
  action: 'Calendars' | 'CalendarEvents',
  params: Record<string, unknown>,
  pageSize: number,
  key: 'calendars' | 'events',
  isCurrent: () => boolean,
): Promise<unknown[] | null> {
  const items: unknown[] = [];
  for (let page = 1; page < MAX_PAGES; page += 1) {
    const response = await Remote.request(action, { ...params, page, limit: pageSize });
    if (!isCurrent()) return null;
    const batch = listOf(response, key);
    items.push(...batch);
    if (batch.length < pageSize) break;
  }
  return items;
}

export const forwardEmailCalendar: CalendarBackend = {
  async listCalendars({ isCurrent = () => true } = {}) {
    return (await paginate('Calendars', {}, CALENDARS_PAGE_SIZE, 'calendars', isCurrent)) as
      CalendarRecord[] | null;
  },
  listEvents(calendarId, { isCurrent = () => true } = {}) {
    return paginate(
      'CalendarEvents',
      calendarId ? { calendar_id: calendarId } : {},
      EVENTS_PAGE_SIZE,
      'events',
      isCurrent,
    );
  },
  createEvent(calendarId, ical) {
    return Remote.request(
      'CalendarEventCreate',
      // A stored event has no METHOD (RFC 4791 section 4.1). The API serves
      // what it is given to CalDAV clients, which take one with a METHOD for
      // an invitation.
      { calendar_id: calendarId, ical: withoutMethod(ical) },
      { method: 'POST' },
    );
  },
  updateEvent(id, calendarId, ical) {
    return Remote.request(
      'CalendarEventUpdate',
      { id, calendar_id: calendarId, ical: withoutMethod(ical) },
      { method: 'PUT', pathOverride: `/v1/calendar-events/${id}` },
    );
  },
  async deleteEvent(id, calendarId) {
    await Remote.request(
      'CalendarEventDelete',
      { calendar_id: calendarId },
      { method: 'DELETE', pathOverride: `/v1/calendar-events/${id}` },
    );
  },
  createCalendar({ name, color }) {
    return Remote.request('CalendarCreate', { name, color });
  },
  async deleteCalendar(id) {
    await Remote.request(
      'CalendarDelete',
      {},
      { method: 'DELETE', pathOverride: `/v1/calendars/${encodeURIComponent(id)}` },
    );
  },
  // Walks the paginated list and stops at the first page with a match.
  async findEventByUid(uid) {
    if (!uid) return null;
    const target = uid.toLowerCase();
    const PAGE_SIZE = 100;
    const MAX_UID_PAGES = 20;
    for (let page = 1; page <= MAX_UID_PAGES; page += 1) {
      let response: unknown;
      try {
        response = await Remote.request('CalendarEvents', { page, limit: PAGE_SIZE });
      } catch {
        return null;
      }
      const list = listOf(response, 'events') as Array<Record<string, unknown>>;
      const match = list.find((ev) => matchesUid(ev, target));
      if (match) return match;
      if (list.length < PAGE_SIZE) return null;
    }
    return null;
  },
};

// ---------------------------------------------------------------------------
// CalDAV, through the mail engine.

/** Ids are the server's hrefs, made safe to use anywhere an id goes. */
export const davId = (href: string): string =>
  bytesToBase64(new TextEncoder().encode(href))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

export const hrefOfDavId = (id: string): string => {
  try {
    const b64 = id.replace(/-/g, '+').replace(/_/g, '/');
    return new TextDecoder('utf-8', { fatal: true }).decode(
      base64ToBytes(b64 + '='.repeat((4 - (b64.length % 4)) % 4)),
    );
  } catch {
    return '';
  }
};

const iso = (time: ICAL.Time | null | undefined, tzid: string | null): string => {
  if (!time) return '';
  if (time.isDate) {
    // All-day: the screen reads the date from the iCalendar text itself
    // (parseAllDayFromIcal). This is only used to sort.
    const y = String(time.year).padStart(4, '0');
    const m = String(time.month).padStart(2, '0');
    const d = String(time.day).padStart(2, '0');
    return `${y}-${m}-${d}T00:00:00`;
  }
  if (time.zone?.tzid === 'UTC' || time.zone === ICAL.Timezone.utcTimezone) {
    return time.toJSDate().toISOString();
  }
  return icalTimeToDate(time, tzid).toISOString();
};

/**
 * One stored event as the API would return it. The main component is the
 * first VEVENT or VTODO without a RECURRENCE-ID; overrides stay in `ical`,
 * where the screen's recurrence code reads them. Null for text that cannot
 * be read, a date in it included (ical.js reads values when they are asked
 * for), so one such event does not keep the others from showing.
 */
export function eventRecordFromIcal(
  ical: string,
  href: string,
  calendarHref: string,
  etag: string | null,
): CalendarEventRecord | null {
  try {
    return readEventRecord(ical, href, calendarHref, etag);
  } catch {
    return null;
  }
}

function readEventRecord(
  ical: string,
  href: string,
  calendarHref: string,
  etag: string | null,
): CalendarEventRecord | null {
  const root = new ICAL.Component(ICAL.parse(ical));
  const parts = [...root.getAllSubcomponents('vevent'), ...root.getAllSubcomponents('vtodo')];
  const main = parts.find((c) => !c.hasProperty('recurrence-id')) || parts[0];
  if (!main) return null;
  const text = (name: string) => {
    const value = main.getFirstPropertyValue(name);
    return value == null ? '' : String(value);
  };
  const timeOf = (name: string): { value: ICAL.Time | null; tzid: string | null } => {
    const prop = main.getFirstProperty(name);
    if (!prop) return { value: null, tzid: null };
    return {
      value: prop.getFirstValue() as ICAL.Time,
      tzid: (prop.getParameter('tzid') as string) || null,
    };
  };
  const isTodo = main.name === 'vtodo';
  const start = timeOf('dtstart');
  const end = timeOf(isTodo ? 'due' : 'dtend');
  const duration = main.getFirstPropertyValue('duration') as ICAL.Duration | null;
  if (!end.value && start.value && duration) {
    end.value = start.value.clone();
    end.value.addDuration(duration);
    end.tzid = start.tzid;
  }
  const percent = Number(main.getFirstPropertyValue('percent-complete') || 0);
  const completed = timeOf('completed');
  return {
    id: davId(href),
    uid: text('uid'),
    calendar_id: davId(calendarHref),
    ical,
    etag,
    href,
    summary: text('summary'),
    description: text('description'),
    location: text('location'),
    url: text('url'),
    attendees: attendeesOfIcal(ical).join(', '),
    status: text('status'),
    component_type: isTodo ? 'VTODO' : 'VEVENT',
    start_date: iso(start.value, start.tzid),
    end_date: iso(end.value, end.tzid) || iso(start.value, start.tzid),
    timezone: start.tzid || '',
    percent_complete: Number.isFinite(percent) ? percent : 0,
    completed: iso(completed.value, completed.tzid),
  };
}

/** A safe file name for a new event: its UID when that is plain enough. */
function hrefForNewEvent(calendarHref: string, ical: string): string {
  const uid = icalUid(ical) || '';
  const safe = /^[A-Za-z0-9._@-]{1,200}$/.test(uid) ? uid : crypto.randomUUID();
  const base = calendarHref.endsWith('/') ? calendarHref : `${calendarHref}/`;
  return `${base}${encodeURIComponent(safe).replace(/%40/g, '@')}.ics`;
}

/** How long a calendar listing's sync tokens are trusted to skip a sync. */
const MARKERS_FRESH_MS = 10_000;

/**
 * The CalDAV calendars of one account. What was read is kept on this
 * device (dav-sync.ts), so opening the calendar, now or after a restart,
 * only fetches what changed.
 */
export class DavCalendar implements CalendarBackend {
  private readonly account: string;
  private readonly synced = new Map<string, DavCollectionSync<CalendarEventRecord>>();
  private calendarHrefs: string[] = [];
  /** Each calendar's own sync token, from the last listing, and when it was read. */
  private markers = new Map<string, string | null>();
  private markersAt = 0;
  /** Calendars the server lets this account read and not change. */
  private readOnly = new Set<string>();

  constructor(account: string) {
    this.account = account;
  }

  private collection(calendarHref: string): DavCollectionSync<CalendarEventRecord> {
    let sync = this.synced.get(calendarHref);
    if (!sync) {
      sync = new DavCollectionSync(this.account, 'calendar', calendarHref, (data, href, etag) =>
        eventRecordFromIcal(data, href, calendarHref, etag),
      );
      this.synced.set(calendarHref, sync);
    }
    return sync;
  }

  async listCalendars({ isCurrent = () => true }: ListOptions = {}) {
    const collections = await davCollections(this.account, 'calendar');
    if (!isCurrent()) return null;
    this.calendarHrefs = collections.map((c) => c.href);
    this.markers = new Map(collections.map((c) => [c.href, c.syncToken]));
    this.markersAt = Date.now();
    this.readOnly = new Set(collections.filter((c) => c.readOnly).map((c) => c.href));
    return collections
      .sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9))
      .map((c) => ({
        id: davId(c.href),
        name: c.name || decodeURIComponent(c.href.split('/').filter(Boolean).pop() || 'Calendar'),
        // Servers store #RRGGBBAA; the screen wants #rrggbb.
        color: (c.color || '').slice(0, 7) || undefined,
        description: c.description || '',
        order: c.order,
        href: c.href,
        read_only: c.readOnly === true,
        // (iCloud keeps tasks in calendars of their own that refuse events)
        components: Array.isArray(c.components) ? c.components : [],
      }));
  }

  /**
   * Stop a change to a calendar that is only shared to be looked at, before
   * it is sent: the server would refuse it with a bare "forbidden".
   */
  private mustTakeChanges(calendarHref: string): void {
    if (this.readOnly.has(calendarHref)) {
      throw new MailEngineError('readonly', i18n.t('ui.utils.backends.calendarReadOnly'));
    }
  }

  private async sync(
    calendarHref: string,
    isCurrent: () => boolean,
  ): Promise<CalendarEventRecord[] | null> {
    // A listing read just now says which calendars changed. An older one
    // may not know about changes since, so every calendar is asked. Each
    // marker serves the one sync right after the listing: a second look
    // without a new listing asks the server.
    const fresh = Date.now() - this.markersAt < MARKERS_FRESH_MS;
    const marker = fresh ? this.markers.get(calendarHref) : null;
    this.markers.delete(calendarHref);
    try {
      return await this.collection(calendarHref).sync({ marker, isCurrent });
    } catch (err) {
      if (err instanceof MailEngineError && err.kind === 'missing') {
        await this.collection(calendarHref).forget();
        this.synced.delete(calendarHref);
        return [];
      }
      throw err;
    }
  }

  async listEvents(calendarId: string | null, { isCurrent = () => true }: ListOptions = {}) {
    if (!this.calendarHrefs.length) {
      const listed = await this.listCalendars({ isCurrent });
      if (listed === null) return null;
    }
    const hrefs = calendarId ? [hrefOfDavId(calendarId)] : this.calendarHrefs;
    const out: CalendarEventRecord[] = [];
    for (const href of hrefs.filter(Boolean)) {
      const events = await this.sync(href, isCurrent);
      if (events === null || !isCurrent()) return null;
      out.push(...events);
    }
    return out;
  }

  /** The etag an event was read with, reading it first if this page never did. */
  private async etagOf(href: string, calendarHref: string): Promise<string | null> {
    const known = this.synced.get(calendarHref)?.get(href);
    if (known?.etag) return known.etag;
    const [fetched] = await davGet(this.account, 'calendar', calendarHref, [href]);
    return fetched?.etag || null;
  }

  private async remember(
    href: string,
    calendarHref: string,
    ical: string,
    etag: string | null,
  ): Promise<CalendarEventRecord> {
    let latestEtag = etag;
    let latest = ical;
    if (!latestEtag) {
      // The server did not say the new etag (allowed when it changed the
      // data as it stored it). Read back what it holds.
      const [fetched] = await davGet(this.account, 'calendar', calendarHref, [href]);
      latestEtag = fetched?.etag || null;
      latest = fetched?.data || ical;
    }
    const record = eventRecordFromIcal(latest, href, calendarHref, latestEtag) || {
      id: davId(href),
      calendar_id: davId(calendarHref),
      ical: latest,
    };
    // Kept with the old sync token: the next sync reports this change too,
    // and the matching etag means it is not fetched again.
    await this.synced.get(calendarHref)?.set(href, { etag: latestEtag, record });
    return record;
  }

  async createEvent(calendarId: string, text: string) {
    const ical = withoutMethod(text);
    const calendarHref = hrefOfDavId(calendarId);
    this.mustTakeChanges(calendarHref);
    const href = hrefForNewEvent(calendarHref, ical);
    const etag = await davPut(this.account, 'calendar', href, ical, null);
    return this.remember(href, calendarHref, ical, etag);
  }

  async updateEvent(id: string, calendarId: string, text: string) {
    const ical = withoutMethod(text);
    const href = hrefOfDavId(id);
    const targetHref = hrefOfDavId(calendarId);
    const currentHref = href.slice(0, href.lastIndexOf('/') + 1);
    if (currentHref && targetHref && currentHref !== targetHref) {
      // Checked first, or the event would be copied and never taken away.
      this.mustTakeChanges(currentHref);
      // Moved to another calendar: write it there, then remove the old copy.
      const created = await this.createEvent(calendarId, ical);
      await this.deleteEvent(id, davId(currentHref));
      return created;
    }
    const calendarHref = targetHref || currentHref;
    this.mustTakeChanges(calendarHref);
    const etag = await this.etagOf(href, calendarHref);
    const next = await davPut(this.account, 'calendar', href, ical, etag);
    return this.remember(href, calendarHref, ical, next);
  }

  async deleteEvent(id: string, calendarId: string) {
    const href = hrefOfDavId(id);
    const calendarHref = hrefOfDavId(calendarId) || href.slice(0, href.lastIndexOf('/') + 1);
    this.mustTakeChanges(calendarHref);
    const etag = await this.etagOf(href, calendarHref);
    if (etag) await davDelete(this.account, 'calendar', href, etag);
    await this.synced.get(calendarHref)?.delete(href);
  }

  async createCalendar({ name, color }: { name: string; color?: string }) {
    const calendarHome = await davHome(this.account, 'calendar');
    if (!calendarHome) {
      throw new MailEngineError('unsupported', i18n.t('ui.utils.backends.serverNoCalendars'));
    }
    const slug =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'calendar';
    const href = `${calendarHome}${slug}-${crypto.randomUUID().slice(0, 8)}/`;
    // Servers store colours as #RRGGBBAA.
    const davColor = /^#[0-9a-f]{6}$/i.test(color || '') ? `${color!.toUpperCase()}FF` : null;
    await davCreateCalendar(this.account, href, name, davColor);
    this.calendarHrefs = [...this.calendarHrefs, href];
    return { id: davId(href), name, color, href };
  }

  async findEventByUid(uid: string) {
    if (!uid) return null;
    const target = uid.toLowerCase();
    try {
      const events = ((await this.listEvents(null)) || []) as Array<Record<string, unknown>>;
      return events.find((ev) => matchesUid(ev, target)) || null;
    } catch {
      return null;
    }
  }

  async deleteCalendar(id: string) {
    const href = hrefOfDavId(id);
    await davDeleteCollection(this.account, 'calendar', href);
    this.calendarHrefs = this.calendarHrefs.filter((h) => h !== href);
    await this.collection(href).forget();
    this.synced.delete(href);
  }
}

const davBackends = new Map<string, DavCalendar>();

/** Where this account's calendars are, or null when it has none. */
export function calendarBackendFor(account?: string | null): CalendarBackend | null {
  const key = String(account || '').toLowerCase();
  if (storedDavServerFor(key, 'calendar')) {
    let backend = davBackends.get(key);
    if (!backend) {
      backend = new DavCalendar(key);
      davBackends.set(key, backend);
    }
    return backend;
  }
  // An account on a custom server without a calendar server has none.
  if (isCustomServer(key)) return null;
  return forwardEmailCalendar;
}

/** Forget what was read, after sign-out or a change of server. */
export function resetCalendarBackend(account?: string | null): void {
  davBackends.delete(String(account || '').toLowerCase());
}

const isCustomServer = (account: string) => Boolean(imapSettingsFor(account));
