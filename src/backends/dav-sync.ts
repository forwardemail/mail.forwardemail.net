/**
 * Keeping one CalDAV calendar or CardDAV address book in step with the
 * server, for calendar.ts and contacts.ts.
 *
 * The server hands out a sync token with every sync (RFC 6578); asked again
 * with it, it answers only what changed. The token and every item read with
 * it are kept on this device (the IndexedDB `meta` table), so starting the
 * app asks for the changes since last time instead of downloading every
 * event and card again. A collection whose own sync token has not moved
 * since the last sync is not asked at all.
 *
 * The saved copy carries the server and user it came from. A copy from
 * another server, or one the server no longer accepts the token of, is
 * replaced by a full read.
 */

import { davChanges, davGet, type DavKind } from './dav-engine';
import { storedDavServerFor } from './dav-account';

export interface Held<R> {
  etag: string | null;
  record: R;
}

interface Saved<R> {
  v: 1;
  /** `url\nusername` of the server the copy came from. */
  server: string;
  token: string | null;
  /** The collection's own sync token when `token` was taken. */
  marker: string | null;
  items: Array<[string, Held<R>]>;
}

/** Where saved copies are kept. Tests use one in memory. */
export interface DavSyncStore {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Keys are `dav_sync_<account>_<kind>_<href>`; storage.js clears them by account. */
export const DAV_SYNC_PREFIX = 'dav_sync_';

const metaStore: DavSyncStore = {
  async get(key) {
    const { db } = await import('../utils/db');
    return (await db.meta.get(key))?.value;
  },
  async put(key, value) {
    const { db } = await import('../utils/db');
    await db.meta.put({ key, value, updatedAt: Date.now() });
  },
  async delete(key) {
    const { db } = await import('../utils/db');
    await db.meta.delete(key);
  },
};

/** Without IndexedDB nothing outlives the page, so the copy stays in memory. */
function memoryStore(): DavSyncStore {
  const kept = new Map<string, unknown>();
  return {
    get: async (key) => kept.get(key),
    put: async (key, value) => void kept.set(key, value),
    delete: async (key) => void kept.delete(key),
  };
}

const defaultStore = (): DavSyncStore =>
  typeof indexedDB === 'undefined' ? memoryStore() : metaStore;

let store: DavSyncStore = defaultStore();

/**
 * The database worker has been seen to stop answering after a long uptime.
 * A sync never waits on it for longer than this: without the saved copy it
 * reads from the server, as it did before there was one.
 */
const STORE_WAIT_MS = 3_000;

function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The local database did not answer')), STORE_WAIT_MS);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Test seam: null puts the usual store back. */
export function setDavSyncStoreForTests(next: DavSyncStore | null): void {
  store = next || defaultStore();
}

export type ToRecord<R> = (data: string, href: string, etag: string | null) => R | null;

export interface SyncOptions {
  /**
   * The collection's sync token as a collection listing just reported it.
   * When it matches the one saved with the last sync, nothing changed and
   * the server is not asked.
   */
  marker?: string | null;
  isCurrent?: () => boolean;
}

export class DavCollectionSync<R> {
  private held = new Map<string, Held<R>>();
  private token: string | null = null;
  private marker: string | null = null;
  private loading: Promise<void> | null = null;
  private readonly key: string;

  constructor(
    private readonly account: string,
    private readonly kind: DavKind,
    readonly href: string,
    private readonly toRecord: ToRecord<R>,
  ) {
    this.key = `${DAV_SYNC_PREFIX}${account}_${kind}_${href}`;
  }

  private server(): string {
    const server = storedDavServerFor(this.account, this.kind);
    return server ? `${server.url}\n${server.username}` : '';
  }

  /** Read the saved copy, once. A missing or unreadable one is a fresh start. */
  private load(): Promise<void> {
    if (!this.loading) {
      this.loading = (async () => {
        try {
          const saved = (await bounded(store.get(this.key))) as Saved<R> | undefined;
          if (saved?.v !== 1 || saved.server !== this.server() || !Array.isArray(saved.items)) {
            return;
          }
          this.held = new Map(saved.items);
          this.token = saved.token;
          this.marker = saved.marker;
        } catch {
          // Read from the server instead.
        }
      })();
    }
    return this.loading;
  }

  private async save(): Promise<void> {
    const saved: Saved<R> = {
      v: 1,
      server: this.server(),
      token: this.token,
      marker: this.marker,
      items: [...this.held],
    };
    try {
      await bounded(store.put(this.key, saved));
    } catch (err) {
      // The next start reads everything again; nothing is lost.
      console.warn('[dav-sync] could not keep the sync state', err);
    }
  }

  records(): R[] {
    return [...this.held.values()].map((h) => h.record);
  }

  get(href: string): Held<R> | undefined {
    return this.held.get(href);
  }

  /** What the app itself just wrote. Kept with the old token: the next sync reports it too, and its etag matches. */
  async set(href: string, held: Held<R>): Promise<void> {
    await this.load();
    this.held.set(href, held);
    // The collection changed, so the next sync has to ask.
    this.marker = null;
    await this.save();
  }

  async delete(href: string): Promise<void> {
    await this.load();
    this.held.delete(href);
    this.marker = null;
    await this.save();
  }

  /** Forget the saved copy (the collection is gone). */
  async forget(): Promise<void> {
    this.held = new Map();
    this.token = null;
    this.marker = null;
    try {
      await bounded(store.delete(this.key));
    } catch {
      // Nothing to forget.
    }
  }

  /**
   * Bring the copy up to date and return every record. Null when
   * `isCurrent` turned false on the way (the caller moved on).
   */
  async sync({ marker = null, isCurrent = () => true }: SyncOptions = {}): Promise<R[] | null> {
    await this.load();
    if (marker && this.token && marker === this.marker) return this.records();
    const changes = await davChanges(this.account, this.kind, this.href, this.token);
    if (!isCurrent()) return null;
    const next = changes.full ? new Map<string, Held<R>>() : new Map(this.held);
    for (const href of changes.deleted) next.delete(href);
    const toFetch: string[] = [];
    let incomplete = false;
    for (const { href, etag } of changes.changed) {
      const known = this.held.get(href);
      if (known && etag && known.etag === etag) next.set(href, known);
      else toFetch.push(href);
    }
    if (toFetch.length) {
      const fetched = await davGet(this.account, this.kind, this.href, toFetch);
      if (!isCurrent()) return null;
      for (const item of fetched) {
        if (!item.data) {
          if (item.status && item.status !== 404 && item.status !== 410) {
            // Still on the server, which could not give it just now. Keep the
            // copy from before, if any, and ask again on the next sync.
            incomplete = true;
            const known = this.held.get(item.href);
            if (known) next.set(item.href, known);
          } else {
            next.delete(item.href);
          }
          continue;
        }
        const record = this.toRecord(item.data, item.href, item.etag);
        if (record) next.set(item.href, { etag: item.etag, record });
      }
    }
    const changed =
      changes.full ||
      changes.deleted.length > 0 ||
      toFetch.length > 0 ||
      changes.token !== this.token ||
      (marker || null) !== this.marker;
    this.held = next;
    // The old token makes the server report what it could not give again.
    if (!incomplete) this.token = changes.token;
    // A collection that reports no token of its own is asked every time.
    this.marker = incomplete ? null : marker || null;
    if (changed) await this.save();
    return this.records();
  }
}
