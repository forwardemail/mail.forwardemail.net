/**
 * The service worker prefetches the inbox of the accounts that are not open.
 * This runs the real public/sw-sync.js against an in-memory IndexedDB: what
 * the app already cached for such an account must survive the prefetch.
 */
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { inboxUnreadFrom } from '../../src/utils/account-unread';

const ACCOUNT = 'other@example.com';
const read = (name) => readFileSync(resolve(process.cwd(), 'public', name), 'utf8');
const done = (req) =>
  new Promise((ok, fail) => {
    req.onsuccess = () => ok(req.result);
    req.onerror = () => fail(req.error);
  });

let db;
const get = (store, key) => done(db.transaction(store).objectStore(store).get(key));

beforeAll(async () => {
  const open = indexedDB.open('webmail-cache-v1', 1);
  open.onupgradeneeded = () => {
    const stores = {
      syncManifests: ['account', 'folder'],
      messages: ['account', 'id'],
      messageBodies: ['account', 'id'],
      folders: ['account', 'path'],
      meta: 'key',
    };
    for (const [name, keyPath] of Object.entries(stores)) {
      open.result.createObjectStore(name, { keyPath });
    }
  };
  db = await done(open);
  const tx = db.transaction(['messages', 'syncManifests'], 'readwrite');
  tx.objectStore('messages').put({
    account: ACCOUNT,
    id: 'm1',
    folder: 'INBOX',
    subject: 'Real subject',
    pgpEncrypted: true,
    bodyIndexed: true,
    flags: [],
    is_unread: true,
  });
  tx.objectStore('syncManifests').put({
    account: ACCOUNT,
    folder: 'INBOX',
    lastUID: 7,
    lastModSeq: 50,
    backfillComplete: true,
  });
  await new Promise((ok) => (tx.oncomplete = ok));

  const messages = [];
  const handlers = {};
  const self = {
    addEventListener: (type, handler) => (handlers[type] ||= []).push(handler),
    location: { origin: 'https://mail.example.com' },
    registration: { scope: 'https://mail.example.com/' },
    navigator: { userAgent: 'test' },
    clients: { matchAll: async () => [{ postMessage: (m) => messages.push(m) }] },
  };
  const fetch = async (url) =>
    new Response(
      JSON.stringify(
        String(url).endsWith('/v1/folders')
          ? [{ path: 'INBOX', name: 'INBOX', unseen_count: 7, special_use: '\\Inbox', total: 9 }]
          : [
              { id: 'm1', subject: '...', flags: ['\\Seen'], modseq: 60 },
              { id: 'm2', subject: 'New', flags: [], modseq: 61 },
            ],
      ),
    );
  const context = vm.createContext({
    ...{ self, fetch, indexedDB, IDBKeyRange, Response, URL, console, btoa, atob },
    ...{ setTimeout, clearTimeout, TextDecoder, AbortController, caches: {} },
  });
  vm.runInContext(read('sw-message-normalize.js'), context);
  self.normalizeMessageRecord = context.normalizeMessageRecord;
  vm.runInContext(read('sw-sync.js'), context);
  const data = {
    ...{ type: 'startSync', accountId: ACCOUNT, folderId: 'INBOX', authToken: 'x:y' },
    ...{ apiBase: 'https://api.example.com', pageSize: 2, maxMessages: 2 },
  };
  for (const handler of handlers.message) handler({ data, waitUntil() {}, source: null });
  await vi.waitFor(() => expect(messages.map((m) => m.type)).toContain('syncComplete'));
});

describe('prefetching an account that is not open', () => {
  it('keeps the counts and the special use of its folders', async () => {
    const row = await get('folders', [ACCOUNT, 'INBOX']);
    expect(row).toMatchObject({ special_use: '\\Inbox', total: 9 });
    expect(inboxUnreadFrom([row])).toBe(7);
  });

  it('updates the flags of a cached message and leaves the rest of it', async () => {
    expect(await get('messages', [ACCOUNT, 'm1'])).toMatchObject({
      subject: 'Real subject',
      pgpEncrypted: true,
      bodyIndexed: true,
      is_unread: false,
      flags: ['\\Seen'],
    });
    expect(await get('messages', [ACCOUNT, 'm2'])).toMatchObject({ subject: 'New' });
  });

  it('keeps how far the app synced the folder', async () => {
    expect(await get('syncManifests', [ACCOUNT, 'INBOX'])).toMatchObject({
      lastUID: 7,
      lastModSeq: 50,
      backfillComplete: true,
    });
  });
});
