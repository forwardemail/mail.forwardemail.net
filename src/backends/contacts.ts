/**
 * Where an account's contacts live (docs/custom-imap-smtp-architecture.md,
 * section 6).
 *
 * A Forward Email account's are on the Forward Email API. An account on a
 * custom server keeps them in an address book on its own CardDAV server,
 * through the mail engine. Both answer with the objects the API has always
 * returned (`id`, `uid`, `full_name`, `emails`, `phone_numbers` and the vCard
 * text in `content`), so the Contacts screen and the compose address cache
 * read them the same way.
 */

import ICAL from 'ical.js';
import { Remote } from '../utils/remote';
import { storedDavServerFor } from './dav-account';
import {
  davChanges,
  davCollections,
  davCreateAddressBook,
  davDelete,
  davGet,
  davHome,
  davPut,
} from './dav-engine';
import { davId, hrefOfDavId } from './calendar';
import { MailEngineError } from './engine-bridge';
import { imapSettingsFor } from './imap-account';

export type ContactRecord = Record<string, unknown> & { id: string; content?: string };

export interface ContactPayload {
  content: string;
  full_name?: string;
  emails?: Array<{ value: string }>;
  phone_numbers?: Array<{ value: string }>;
  uid?: string;
}

export interface ContactListOptions {
  /** Returns false once the caller no longer wants the answer. */
  isCurrent?: () => boolean;
  /** Forward Email only: sign the requests in as this account. */
  authHeader?: string;
}

export interface ContactsBackend {
  /** Null when `isCurrent` turned false part way. */
  listContacts(opts?: ContactListOptions): Promise<ContactRecord[] | null>;
  createContact(payload: ContactPayload): Promise<ContactRecord>;
  updateContact(id: string, payload: ContactPayload): Promise<ContactRecord>;
  deleteContact(id: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Forward Email: the API calls the Contacts screen has always made.

const PAGE_SIZE = 500;
const MAX_PAGES = 10_000;

const listOf = (response: unknown): ContactRecord[] => {
  if (Array.isArray(response)) return response as ContactRecord[];
  const r = response as Record<string, unknown> | null;
  const list = (r?.Result as unknown[]) || (r?.contacts as unknown[]);
  return (Array.isArray(list) ? list : []) as ContactRecord[];
};

export const forwardEmailContacts: ContactsBackend = {
  async listContacts({ isCurrent = () => true, authHeader } = {}) {
    const all: ContactRecord[] = [];
    for (let page = 1; page < MAX_PAGES; page += 1) {
      const response = await Remote.request(
        'Contacts',
        { page, limit: PAGE_SIZE },
        ...(authHeader ? [{ authHeader }] : []),
      );
      if (!isCurrent()) return null;
      const batch = listOf(response);
      all.push(...batch);
      if (batch.length < PAGE_SIZE) break;
    }
    return all;
  },
  async createContact(payload) {
    return (await Remote.request('ContactsCreate', payload, {
      method: 'POST',
      pathOverride: '/v1/contacts',
    })) as ContactRecord;
  },
  async updateContact(id, payload) {
    return (await Remote.request('ContactsUpdate', payload, {
      method: 'PUT',
      pathOverride: `/v1/contacts/${encodeURIComponent(id)}`,
    })) as ContactRecord;
  },
  async deleteContact(id) {
    await Remote.request(
      'ContactsDelete',
      {},
      { method: 'DELETE', pathOverride: `/v1/contacts/${encodeURIComponent(id)}` },
    );
  },
};

// ---------------------------------------------------------------------------
// CardDAV, through the mail engine.

/** One stored card as the API would return it, or null for text that is not a vCard. */
export function contactRecordFromVCard(
  content: string,
  href: string,
  etag: string | null,
): ContactRecord | null {
  let card: ICAL.Component;
  try {
    const parsed = ICAL.parse(content);
    // A file may hold several cards; a CardDAV resource holds one.
    const first = Array.isArray(parsed) && Array.isArray(parsed[0]) ? parsed[0] : parsed;
    card = new ICAL.Component(first);
  } catch {
    return null;
  }
  if (card.name !== 'vcard') return null;
  const values = (name: string) =>
    card
      .getAllProperties(name)
      .map((p) =>
        String(p.getFirstValue() ?? '')
          .replace(/^mailto:/i, '')
          .trim(),
      )
      .filter(Boolean);
  const fn = String(card.getFirstPropertyValue('fn') ?? '').trim();
  return {
    id: davId(href),
    uid: String(card.getFirstPropertyValue('uid') ?? ''),
    href,
    etag,
    content,
    full_name: fn,
    emails: values('email').map((value) => ({ value })),
    phone_numbers: values('tel')
      .map((v) => v.replace(/^tel:/i, ''))
      .map((value) => ({ value })),
  };
}

/** A card with a UID, as CardDAV requires (RFC 6352 section 5.1). */
export function withVCardUid(content: string, uid: string): string {
  if (/^UID[;:]/im.test(content)) return content;
  return content.replace(/^BEGIN:VCARD\r?\n/i, (begin) => `${begin}UID:${uid}\r\n`);
}

const uidOf = (content: string) => /^UID[^:\r\n]*:(.+)$/im.exec(content)?.[1]?.trim() || '';

interface HeldContact {
  etag: string | null;
  record: ContactRecord;
}

/**
 * The CardDAV address book of one account: the first one in its home, which
 * is the default on every server seen so far. What was read is kept for the
 * life of the page, so opening Contacts again only fetches what changed.
 */
export class DavContacts implements ContactsBackend {
  private readonly account: string;
  private book: string | null = null;
  private token: string | null = null;
  private held = new Map<string, HeldContact>();

  constructor(account: string) {
    this.account = account;
  }

  private async addressBook(): Promise<string> {
    if (this.book) return this.book;
    const books = await davCollections(this.account, 'contacts');
    let first = books[0]?.href;
    if (!first) {
      // A new account on some servers (Radicale, for one) has a home for
      // address books but none in it. Other clients create one, and so does
      // this one, so Contacts works the first time it is opened.
      const home = await davHome(this.account, 'contacts');
      if (!home) {
        throw new MailEngineError(
          'unsupported',
          'This server has no address book for this account',
        );
      }
      first = `${home.endsWith('/') ? home : `${home}/`}contacts/`;
      await davCreateAddressBook(this.account, first, 'Contacts');
    }
    this.book = first;
    return first;
  }

  async listContacts({ isCurrent = () => true }: ContactListOptions = {}) {
    const book = await this.addressBook();
    const changes = await davChanges(this.account, 'contacts', book, this.token);
    if (!isCurrent()) return null;
    const next = changes.full ? new Map<string, HeldContact>() : new Map(this.held);
    for (const href of changes.deleted) next.delete(href);
    const toFetch: string[] = [];
    for (const { href, etag } of changes.changed) {
      const known = this.held.get(href);
      if (known && etag && known.etag === etag) next.set(href, known);
      else toFetch.push(href);
    }
    if (toFetch.length) {
      const fetched = await davGet(this.account, 'contacts', book, toFetch);
      if (!isCurrent()) return null;
      for (const item of fetched) {
        if (!item.data) {
          next.delete(item.href);
          continue;
        }
        const record = contactRecordFromVCard(item.data, item.href, item.etag);
        if (record) next.set(item.href, { etag: item.etag, record });
      }
    }
    this.held = next;
    this.token = changes.token;
    return [...next.values()].map((c) => c.record);
  }

  private async etagOf(href: string): Promise<string | null> {
    const known = this.held.get(href);
    if (known?.etag) return known.etag;
    const [fetched] = await davGet(this.account, 'contacts', await this.addressBook(), [href]);
    return fetched?.etag || null;
  }

  private async remember(href: string, content: string, etag: string | null) {
    let latestEtag = etag;
    let latest = content;
    if (!latestEtag) {
      // The server did not say the new etag; read back what it stored.
      const [fetched] = await davGet(this.account, 'contacts', await this.addressBook(), [href]);
      latestEtag = fetched?.etag || null;
      latest = fetched?.data || content;
    }
    const record = contactRecordFromVCard(latest, href, latestEtag) || {
      id: davId(href),
      href,
      content: latest,
    };
    this.held.set(href, { etag: latestEtag, record });
    return record;
  }

  async createContact(payload: ContactPayload) {
    const book = await this.addressBook();
    const uid = payload.uid || uidOf(payload.content) || crypto.randomUUID();
    const content = withVCardUid(payload.content, uid);
    const safe = /^[A-Za-z0-9._@-]{1,200}$/.test(uid) ? uid : crypto.randomUUID();
    const href = `${book.endsWith('/') ? book : `${book}/`}${encodeURIComponent(safe).replace(/%40/g, '@')}.vcf`;
    const etag = await davPut(this.account, 'contacts', href, content, null);
    return this.remember(href, content, etag);
  }

  async updateContact(id: string, payload: ContactPayload) {
    const href = hrefOfDavId(id);
    const known = this.held.get(href);
    // Keep the UID the card already has; the server matches on it.
    const uid = uidOf(known?.record.content || '') || payload.uid || crypto.randomUUID();
    const content = withVCardUid(payload.content, uid);
    const etag = await this.etagOf(href);
    const next = await davPut(this.account, 'contacts', href, content, etag);
    return this.remember(href, content, next);
  }

  async deleteContact(id: string) {
    const href = hrefOfDavId(id);
    const etag = await this.etagOf(href);
    if (etag) await davDelete(this.account, 'contacts', href, etag);
    this.held.delete(href);
  }
}

const davBackends = new Map<string, DavContacts>();

/** Where this account's contacts are, or null when it has none. */
export function contactsBackendFor(account?: string | null): ContactsBackend | null {
  const key = String(account || '').toLowerCase();
  if (storedDavServerFor(key, 'contacts')) {
    let backend = davBackends.get(key);
    if (!backend) {
      backend = new DavContacts(key);
      davBackends.set(key, backend);
    }
    return backend;
  }
  // An account on a custom server without an address book has none.
  if (imapSettingsFor(key)) return null;
  return forwardEmailContacts;
}

/** Forget what was read, after sign-out or a change of server. */
export function resetContactsBackend(account?: string | null): void {
  davBackends.delete(String(account || '').toLowerCase());
}
