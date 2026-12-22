/**
 * Schema tests of the production database (src/utils/db-engine.ts), opened
 * on a real IndexedDB stack via `fake-indexeddb` the way an existing install
 * opens it: with data written under version 1 already on disk.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Dexie from 'dexie';
import { executeOperation } from '../../../src/utils/db-engine';
import { DB_NAME, DEXIE_VERSION } from '../../../src/utils/db-constants';

// What version 1 left on disk (tables these tests write to). Never changes.
const V1_STORES = {
  messages:
    '[account+id],id,folder,account,[account+folder],[account+folder+date],[account+folder+is_unread_index],date',
  meta: 'key,updatedAt',
};

// The primary key and indexes of every table. Changing one in db-engine.ts
// needs a new DEXIE_VERSION there, or installs that already have the database
// never get it.
const INDEXES: Record<string, string[]> = {
  accounts: ['id'],
  drafts: ['[account+id]', 'account'],
  folders: ['[account+path]', 'account'],
  indexMeta: ['[account+key]', 'account'],
  labels: ['[account+id]', 'account'],
  messageBodies: ['[account+id]', '[account+folder]', 'account'],
  messages: [
    '[account+id]',
    '[account+folder+date]',
    '[account+folder+is_unread_index]',
    '[account+folder]',
    'account',
    'folder',
    'from',
  ],
  meta: ['key'],
  outbox: ['[account+id]', 'account'],
  searchIndex: ['[account+key]', 'account'],
  settings: ['account'],
  settingsLabels: ['account'],
  syncManifests: ['[account+folder]', 'account'],
};

// Opened without a declared schema, Dexie reads the one on disk.
let disk: Dexie;

beforeAll(async () => {
  const v1 = new Dexie(DB_NAME);
  v1.version(1).stores(V1_STORES);
  await v1.open();
  await v1.table('messages').bulkPut([
    { account: 'a', id: '1', folder: 'INBOX', date: 100, is_unread_index: 1, subject: 'keep me' },
    { account: 'a', id: '2', folder: 'INBOX', date: 200 },
    { account: 'a', id: '3', folder: 'INBOX', date: 300 },
    { account: 'a', id: '4', folder: 'Archive', date: 400 },
    { account: 'b', id: '1', folder: 'INBOX', date: 500 },
  ]);
  v1.close();

  expect(await executeOperation({ action: 'init' })).toEqual({ success: true });
  disk = await new Dexie(DB_NAME).open();
});

afterAll(() => disk?.close());

describe('production database', () => {
  it('has the expected version, tables and indexes', () => {
    const onDisk = Object.fromEntries(
      disk.tables.map(({ name, schema }) => [
        name,
        [schema.primKey.name, ...schema.indexes.map((index) => index.name).sort()],
      ]),
    );
    expect(disk.verno).toBe(DEXIE_VERSION);
    expect(onDisk).toEqual(INDEXES);
  });

  it('keeps the data of a version 1 install and drops its unused indexes', async () => {
    const messages = disk.table('messages');
    expect(await messages.count()).toBe(5);
    expect((await messages.get(['a', '1'])).subject).toBe('keep me');
    await expect(messages.where('date').equals(100).toArray()).rejects.toThrow();
  });

  it('answers the folder queries from the compound indexes', async () => {
    const messages = disk.table('messages');
    const inbox = await messages.where('[account+folder]').equals(['a', 'INBOX']).toArray();
    expect(inbox.map((m) => m.id).sort()).toEqual(['1', '2', '3']);

    const newest = await messages
      .where('[account+folder+date]')
      .between(['a', 'INBOX', Dexie.minKey], ['a', 'INBOX', Dexie.maxKey], true, true)
      .reverse()
      .limit(2)
      .toArray();
    expect(newest.map((m) => m.date)).toEqual([300, 200]);

    const unread = messages.where('[account+folder+is_unread_index]').equals(['a', 'INBOX', 1]);
    expect(await unread.count()).toBe(1);
  });
});

describe('SCHEMA_VERSION consistency (tripwire)', () => {
  // This test enforces that src/utils/db-constants.ts and public/sw-sync.js
  // declare the same SCHEMA_VERSION. If they ever drift, the SW and the app
  // will talk to different databases — a subtle, data-loss-class bug.
  it('main app and service worker agree on SCHEMA_VERSION', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const constants = await import('../../../src/utils/db-constants.ts');

    const swSyncPath = path.resolve(process.cwd(), 'public/sw-sync.js');
    const swSync = await fs.readFile(swSyncPath, 'utf-8');

    const match = swSync.match(/SCHEMA_VERSION\s*=\s*(\d+)/);
    expect(match, 'SCHEMA_VERSION not found in public/sw-sync.js').toBeTruthy();
    const swVersion = Number(match![1]);
    expect(swVersion).toBe(constants.SCHEMA_VERSION);
  });
});
