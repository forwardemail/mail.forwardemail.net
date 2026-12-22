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

import { i18n } from '../utils/i18n';
import ICAL from '../utils/ical';
import { Remote } from '../utils/remote';
import { storedDavServerFor } from './dav-account';
import {
  davCollections,
  davCreateAddressBook,
  davDelete,
  davGet,
  davHome,
  davPut,
} from './dav-engine';
import { davId, hrefOfDavId } from './calendar';
import { DavCollectionSync } from './dav-sync';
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

/**
 * A card with a UID, as CardDAV requires (RFC 6352 section 5.1). It goes after
 * VERSION, which has to come right after BEGIN (RFC 6350 section 6.7.9).
 */
export function withVCardUid(content: string, uid: string): string {
  if (/^UID[;:]/im.test(content)) return content;
  const afterVersion = content.replace(
    /^VERSION:[^\r\n]*\r?\n/im,
    (version) => `${version}UID:${uid}\r\n`,
  );
  if (afterVersion !== content) return afterVersion;
  return content.replace(/^BEGIN:VCARD\r?\n/i, (begin) => `${begin}UID:${uid}\r\n`);
}

const uidOf = (content: string) => /^UID[^:\r\n]*:(.+)$/im.exec(content)?.[1]?.trim() || '';

/**
 * An address book a server app fills in by itself. Nextcloud keeps "Recently
 * contacted" in each account's home under a name that starts this way. It is
 * a list of addresses mail was sent to, not contacts anyone saved, and it
 * would show each of those people a second time.
 */
const madeByAnApp = (href: string) =>
  /^z-app-generated--/i.test(href.split('/').filter(Boolean).pop() || '');

const bookOf = (href: string) => href.slice(0, href.lastIndexOf('/') + 1);

interface Book {
  href: string;
  readOnly: boolean;
  synced: DavCollectionSync<ContactRecord>;
}

/**
 * The CardDAV address books of one account: every one in its home, as other
 * CardDAV apps show them, so a shared or second address book is not left
 * out. A new contact goes in the first one the account may change. What was
 * read is kept on this device (dav-sync.ts), so opening Contacts, now or
 * after a restart, only fetches what changed.
 */
export class DavContacts implements ContactsBackend {
  private readonly account: string;
  private books: Book[] | null = null;

  constructor(account: string) {
    this.account = account;
  }

  /** `fresh` lists them again, so one added or removed elsewhere is noticed. */
  private async addressBooks({ fresh = false } = {}): Promise<Book[]> {
    if (this.books && !fresh) return this.books;
    const found = (await davCollections(this.account, 'contacts')).filter(
      (c) => !madeByAnApp(c.href),
    );
    let list = found.map((c) => ({ href: c.href, readOnly: c.readOnly === true }));
    if (!list.length) {
      // A new account on some servers (Radicale, for one) has a home for
      // address books but none in it. Other clients create one, and so does
      // this one, so Contacts works the first time it is opened.
      const home = await davHome(this.account, 'contacts');
      if (!home) {
        throw new MailEngineError('unsupported', i18n.t('ui.utils.backends.serverNoAddressBook'));
      }
      const first = `${home.endsWith('/') ? home : `${home}/`}contacts/`;
      await davCreateAddressBook(this.account, first, 'Contacts');
      list = [{ href: first, readOnly: false }];
    }
    const before = this.books || [];
    this.books = list.map((book) => ({
      ...book,
      synced:
        before.find((b) => b.href === book.href)?.synced ||
        new DavCollectionSync(this.account, 'contacts', book.href, contactRecordFromVCard),
    }));
    for (const gone of before.filter((b) => !list.some((book) => book.href === b.href))) {
      await gone.synced.forget();
    }
    return this.books;
  }

  /** The address book a card is in, which its href says. */
  private async bookFor(href: string): Promise<Book> {
    const books = await this.addressBooks();
    return books.find((b) => b.href === bookOf(href)) || books[0];
  }

  private mustTakeChanges(book: Book): void {
    if (book.readOnly) {
      throw new MailEngineError('readonly', i18n.t('ui.utils.backends.addressBookReadOnly'));
    }
  }

  async listContacts({ isCurrent = () => true }: ContactListOptions = {}) {
    const all: ContactRecord[] = [];
    for (const book of await this.addressBooks({ fresh: true })) {
      let contacts: ContactRecord[] | null;
      try {
        contacts = await book.synced.sync({ isCurrent });
      } catch (err) {
        if (!(err instanceof MailEngineError) || err.kind !== 'missing') throw err;
        // This one is gone from the server; the others are still there.
        await book.synced.forget();
        this.books = null;
        continue;
      }
      if (contacts === null || !isCurrent()) return null;
      // Said on each contact, so the screen offers no edit it would refuse.
      all.push(...(book.readOnly ? contacts.map((c) => ({ ...c, read_only: true })) : contacts));
    }
    return all;
  }

  private async etagOf(book: Book, href: string): Promise<string | null> {
    const known = book.synced.get(href);
    if (known?.etag) return known.etag;
    const [fetched] = await davGet(this.account, 'contacts', book.href, [href]);
    return fetched?.etag || null;
  }

  private async remember(book: Book, href: string, content: string, etag: string | null) {
    let latestEtag = etag;
    let latest = content;
    if (!latestEtag) {
      // The server did not say the new etag; read back what it stored.
      const [fetched] = await davGet(this.account, 'contacts', book.href, [href]);
      latestEtag = fetched?.etag || null;
      latest = fetched?.data || content;
    }
    const record = contactRecordFromVCard(latest, href, latestEtag) || {
      id: davId(href),
      href,
      content: latest,
    };
    await book.synced.set(href, { etag: latestEtag, record });
    return record;
  }

  async createContact(payload: ContactPayload) {
    const books = await this.addressBooks();
    const book = books.find((b) => !b.readOnly) || books[0];
    this.mustTakeChanges(book);
    const uid = payload.uid || uidOf(payload.content) || crypto.randomUUID();
    const content = withVCardUid(payload.content, uid);
    const safe = /^[A-Za-z0-9._@-]{1,200}$/.test(uid) ? uid : crypto.randomUUID();
    const base = book.href.endsWith('/') ? book.href : `${book.href}/`;
    const href = `${base}${encodeURIComponent(safe).replace(/%40/g, '@')}.vcf`;
    const etag = await davPut(this.account, 'contacts', href, content, null);
    return this.remember(book, href, content, etag);
  }

  async updateContact(id: string, payload: ContactPayload) {
    const href = hrefOfDavId(id);
    const book = await this.bookFor(href);
    this.mustTakeChanges(book);
    const known = book.synced.get(href);
    // Keep the UID the card already has; the server matches on it.
    const uid = uidOf(known?.record.content || '') || payload.uid || crypto.randomUUID();
    const content = withVCardUid(payload.content, uid);
    const etag = await this.etagOf(book, href);
    const next = await davPut(this.account, 'contacts', href, content, etag);
    return this.remember(book, href, content, next);
  }

  async deleteContact(id: string) {
    const href = hrefOfDavId(id);
    const book = await this.bookFor(href);
    this.mustTakeChanges(book);
    const etag = await this.etagOf(book, href);
    if (etag) await davDelete(this.account, 'contacts', href, etag);
    await book.synced.delete(href);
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
