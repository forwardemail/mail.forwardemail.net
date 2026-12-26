/**
 * At-rest encryption for the IndexedDB cache (context-agnostic).
 *
 * Runs wherever db-engine runs: the db worker on most platforms, the main
 * thread on the WebKitGTK fallback. That means it must not touch localStorage or any
 * window-only API. Uses WebCrypto AES-256-GCM instead of libsodium: available
 * in every worker context, hardware-accelerated, and adds zero bytes to the
 * inlined worker bundles.
 *
 * Key handling: the main thread derives a dedicated IDB subkey from the App
 * Lock DEK (see crypto-store.js getIdbCryptoMaterial) and pushes it here via
 * the 'configureCrypto' engine action. The key is imported non-extractable and
 * held in module memory only.
 *
 * Envelope format (whole-record): fields required by queried indexes stay
 * plaintext; every other field is serialized to JSON and sealed into a single
 * `_enc: { v, iv, data }` field. Legacy plaintext records (no `_enc`) pass
 * through reads unchanged, so enabling encryption needs no migration cliff;
 * the reencryptAll sweep upgrades them in the background.
 *
 * Fail-closed: when the vault is enabled (`required`) but no key has been
 * pushed (locked), writes to sensitive tables throw DbLockedError instead of
 * silently persisting plaintext.
 */

export class DbLockedError extends Error {
  code = 'DB_LOCKED';
  constructor() {
    super('Database is locked: at-rest encryption is enabled and no key is available');
    this.name = 'DbLockedError';
  }
}

const ENVELOPE_VERSION = 1;
const IV_BYTES = 12;

// iv/data are base64 strings, NOT typed arrays: envelope records flow through
// Dexie's Collection.modify deepClone, worker structured clone, and the raw-
// IndexedDB code paths, and strings are the only representation that survives
// all of them intact (Dexie's deepClone corrupts typed arrays).
interface Envelope {
  v: number;
  iv: string;
  data: string;
}

type DbRecord = Record<string, unknown> & { _enc?: Envelope };

// Fields that MUST stay plaintext because a real query path uses them:
// primary-key components, queried indexes ([account+folder+date],
// [account+folder+is_unread_index], the where('from') repair sweep), and
// fields used by sortBy call sites. Everything else is sealed. This list
// tracks the Dexie version 2 index keep-list in db-engine.ts; both come from
// the same audit of every .where() call in the app and workers. One caveat:
// `from` stays sealed here even though its index survives, so the repair
// sweep only matches legacy plaintext rows (acceptable, it exists to fix
// records written by an old bug).
const PLAINTEXT_FIELDS: Record<string, Set<string>> = {
  messages: new Set([
    'account',
    'id',
    'folder',
    'date',
    'flags',
    'is_unread',
    'is_unread_index',
    'has_attachment',
    'modseq',
    'updatedAt',
    'bodyIndexed',
    'labels',
  ]),
  messageBodies: new Set([
    'account',
    'id',
    'folder',
    'updatedAt',
    'sanitizedAt',
    'trackingPixelCount',
    'blockedRemoteImageCount',
  ]),
  drafts: new Set(['account', 'id', 'folder', 'updatedAt']),
  outbox: new Set([
    'account',
    'id',
    'status',
    'retryCount',
    'nextRetryAt',
    'sendAt',
    // Delivery ownership has to stay readable even when the vault is locked:
    // if we could not tell that the server already holds a scheduled email we
    // would send it a second time. Both are opaque bookkeeping, not content.
    'serverId',
    'serverScheduled',
    'createdAt',
    'updatedAt',
  ]),
  searchIndex: new Set(['account', 'key', 'updatedAt']),
  // The cached account settings blob is free-form server data (signatures,
  // alias defaults and whatever else the API grows), so only the key stays
  // readable.
  settings: new Set(['account', 'updatedAt']),
  meta: new Set(['key', 'updatedAt']),
};

// The meta table is a grab-bag key-value store; only these key families hold
// sensitive content (queued mutations embed auth headers, contact cache,
// attachment blobs, saved searches, the calendar list and event caches that
// Calendar.svelte and CalendarInviteCard.svelte keep). Everything else
// (migration flags, probe records, sweep progress, the app_lock_enabled flag
// the SW reads, calendar_prefs_ which only holds calendar ids) stays plaintext.
export const SENSITIVE_META_KEY_PREFIXES = [
  'mutation_queue_',
  'contacts_',
  'recent_recipients_v1_',
  'att_blob_',
  'att_cache_manifest',
  'saved_search_',
  'calendars_',
  'calendar_events_',
  // Events and cards from a CalDAV or CardDAV server (src/backends/dav-sync.ts).
  'dav_sync_',
];

let aesKey: CryptoKey | null = null;
let encryptionRequired = false;
let loggedLockedRead = false;
// When false the key is still used to open sealed records but new writes are
// stored as plaintext. Set while App Lock is being turned off, so a write that
// races the decrypt sweep is not sealed with a key that is about to be thrown
// away.
let sealWrites = true;

// Boot gate. The main thread arms it at init when it is going to push a crypto
// config. Until that config arrives we do not know whether the vault is on, so
// a sensitive write could land as plaintext and a sealed read would come back
// stripped. Both wait here instead. If the config never arrives the wait gives
// up and the operation fails closed.
const CRYPTO_GATE_TIMEOUT_MS = 20_000;
let gatePending = false;
let gatePromise: Promise<void> | null = null;
let releaseGate: (() => void) | null = null;

/** Hold sensitive reads and writes until configureDbCrypto runs. */
export function armCryptoGate(): void {
  if (gatePending) return;
  gatePending = true;
  gatePromise = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
}

function openCryptoGate(): void {
  gatePending = false;
  releaseGate?.();
  releaseGate = null;
  gatePromise = null;
}

export function isCryptoGatePending(): boolean {
  return gatePending;
}

async function waitForCryptoGate(): Promise<void> {
  if (!gatePending || !gatePromise) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timedOut = await Promise.race([
    gatePromise.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), CRYPTO_GATE_TIMEOUT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (timedOut && gatePending) throw new DbLockedError();
}

export function isSensitiveTable(table: string | undefined | null): boolean {
  return Boolean(table && PLAINTEXT_FIELDS[table]);
}

function metaKeyIsSensitive(key: unknown): boolean {
  if (typeof key !== 'string') return false;
  return SENSITIVE_META_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * True when every one of `fields` is stored in the clear for `table`, so they
 * can be read from stored rows without decrypting them.
 */
export function fieldsArePlaintext(table: string, fields: readonly string[]): boolean {
  if (!fields.length) return false;
  if (!isSensitiveTable(table)) return true;
  const plain = PLAINTEXT_FIELDS[table];
  return fields.every((field) => plain.has(field));
}

export function recordIsSensitive(table: string, record: DbRecord): boolean {
  if (!isSensitiveTable(table)) return false;
  if (table === 'meta') return metaKeyIsSensitive(record?.key);
  return true;
}

/**
 * True when any key in a `changes` object (Table.update / Collection.modify)
 * would land in the sealed portion of a record. Dotted keypaths count by
 * their root segment.
 */
export function changesTouchSensitiveFields(table: string, changes: unknown): boolean {
  if (!isSensitiveTable(table) || !changes || typeof changes !== 'object') return false;
  const plain = PLAINTEXT_FIELDS[table];
  return Object.keys(changes).some((key) => !plain.has(key.split('.')[0]));
}

export function isDbCryptoActive(): boolean {
  return aesKey !== null || encryptionRequired || gatePending;
}

export function getDbCryptoState(): { required: boolean; hasKey: boolean; sealWrites: boolean } {
  return { required: encryptionRequired, hasKey: aesKey !== null, sealWrites };
}

/**
 * Install (or clear) the encryption key and the fail-closed requirement.
 * Called via the 'configureCrypto' engine action from the main thread.
 */
export async function configureDbCrypto(options: {
  required?: boolean;
  rawKey?: ArrayBuffer | Uint8Array | null;
  sealWrites?: boolean;
}): Promise<{ required: boolean; hasKey: boolean; sealWrites: boolean }> {
  encryptionRequired = Boolean(options?.required);
  sealWrites = options?.sealWrites !== false;
  const raw = options?.rawKey ?? null;
  if (raw) {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (bytes.byteLength !== 32) {
      throw new Error('db-crypto key must be 32 bytes');
    }
    aesKey = await crypto.subtle.importKey(
      'raw',
      bytes as Uint8Array<ArrayBuffer>,
      { name: 'AES-GCM' },
      false,
      ['encrypt', 'decrypt'],
    );
  } else {
    aesKey = null;
  }
  loggedLockedRead = false;
  openCryptoGate();
  return getDbCryptoState();
}

function isEnvelope(value: unknown): value is Envelope {
  const env = value as Envelope | null;
  return Boolean(
    env &&
    typeof env === 'object' &&
    typeof env.v === 'number' &&
    typeof env.iv === 'string' &&
    typeof env.data === 'string',
  );
}

// Chunked conversions: String.fromCharCode(...bytes) overflows the call stack
// on multi-MB attachment blobs.
const BASE64_CHUNK = 0x8000;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function encryptFields(secret: Record<string, unknown>): Promise<Envelope> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const encoded = new TextEncoder().encode(JSON.stringify(secret));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey!, encoded);
  return {
    v: ENVELOPE_VERSION,
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(ciphertext)),
  };
}

async function decryptFields(envelope: Envelope): Promise<Record<string, unknown>> {
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(envelope.iv) },
    aesKey!,
    base64ToBytes(envelope.data),
  );
  return JSON.parse(new TextDecoder().decode(plaintext));
}

function splitRecord(table: string, record: DbRecord) {
  const plainFields = PLAINTEXT_FIELDS[table];
  const plain: DbRecord = {};
  const secret: Record<string, unknown> = {};
  let hasSecret = false;
  for (const [key, value] of Object.entries(record)) {
    if (key === '_enc') continue;
    if (plainFields.has(key)) {
      plain[key] = value;
    } else if (value !== undefined) {
      secret[key] = value;
      hasSecret = true;
    }
  }
  return { plain, secret, hasSecret };
}

/**
 * Seal a record for storage. No-op when encryption is off or the record is
 * not sensitive; throws DbLockedError when encryption is required but the
 * key is absent.
 */
export async function sealRecord(table: string, record: unknown): Promise<unknown> {
  if (!record || typeof record !== 'object') return record;
  const rec = record as DbRecord;
  if (!recordIsSensitive(table, rec)) return record;

  await waitForCryptoGate();

  const { plain, secret, hasSecret } = splitRecord(table, rec);

  if (!aesKey) {
    if (encryptionRequired) throw new DbLockedError();
    return record;
  }

  if (!sealWrites) {
    // Leaving encryption: store plaintext. A record that still carries an
    // envelope (a cursor modify on a sealed row) is opened and merged first.
    if (!isEnvelope(rec._enc)) return record;
    const existing = await decryptFields(rec._enc);
    return { ...plain, ...existing, ...secret };
  }

  if (isEnvelope(rec._enc)) {
    // Already sealed. A cursor-path modify (Dexie applies changes to the
    // stored record) can attach plaintext fields NEXT TO an existing
    // envelope. Merge them into the sealed payload instead of dropping or
    // double-storing them.
    if (!hasSecret) return record;
    const existing = await decryptFields(rec._enc);
    const merged = { ...existing, ...secret };
    return { ...plain, _enc: await encryptFields(merged) };
  }

  if (!hasSecret) return record;
  return { ...plain, _enc: await encryptFields(secret) };
}

/**
 * Open a stored record. Legacy plaintext records pass through; sealed records
 * decrypt and merge. When locked, sealed fields are stripped (never expose
 * ciphertext to callers); the UI is behind the lock screen in that state.
 */
export async function openRecord(table: string, record: unknown): Promise<unknown> {
  if (!record || typeof record !== 'object') return record;
  const rec = record as DbRecord;
  if (!isEnvelope(rec._enc)) return record;

  await waitForCryptoGate();

  const { _enc, ...plain } = rec;
  if (!aesKey) {
    if (!loggedLockedRead) {
      loggedLockedRead = true;
      console.warn(
        `[db-crypto] Read of sealed ${table} record while locked; sealed fields omitted`,
      );
    }
    return plain;
  }

  try {
    const secret = await decryptFields(_enc);
    return { ...plain, ...secret };
  } catch (err) {
    // Wrong key (e.g. vault was reset), so surface the plaintext shell rather
    // than failing every list read.
    console.error(`[db-crypto] Failed to decrypt ${table} record:`, err);
    return plain;
  }
}

/**
 * Open a sealed record or throw. Unlike openRecord it never falls back to the
 * plaintext shell, so a sweep that is about to overwrite the stored row can
 * tell a real decrypt from a failed one and leave the row alone.
 */
export async function openRecordStrict(table: string, record: unknown): Promise<unknown> {
  if (!record || typeof record !== 'object') return record;
  const rec = record as DbRecord;
  if (!isEnvelope(rec._enc)) return record;
  if (!aesKey) throw new DbLockedError();
  const { _enc, ...plain } = rec;
  const secret = await decryptFields(_enc);
  return { ...plain, ...secret };
}

// How many records are sealed or opened at once. Each one in flight holds its
// base64 text, the ciphertext bytes, the plaintext bytes, the JSON text and the
// parsed object. Starting all of them together (Promise.all over a whole
// folder or a page of bodies) allocated every copy of every row before the
// first finished: hundreds of megabytes for a page of bodies, past the limit
// at which iOS ends the web content process (all workers with it).
const CRYPTO_CONCURRENCY = 8;
// Tables whose records can each be megabytes (bodies carry the raw message and
// attachments; a search index record is a whole account): one at a time.
const LARGE_RECORD_TABLES = new Set(['messageBodies', 'searchIndex', 'drafts', 'outbox']);

export function cryptoConcurrency(table: string): number {
  return LARGE_RECORD_TABLES.has(table) ? 1 : CRYPTO_CONCURRENCY;
}

/** map() over async work, at most `limit` items in flight, results in order */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R> | R,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index], index);
    }
  };
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, run);
  await Promise.all(runners);
  return out;
}

export async function sealRecords(table: string, records: unknown[]): Promise<unknown[]> {
  if (!isDbCryptoActive() || !isSensitiveTable(table)) return records;
  // Wait once up front so a large batch does not queue a timer per record.
  await waitForCryptoGate();
  return mapWithConcurrency(records, cryptoConcurrency(table), (r) => sealRecord(table, r));
}

export async function openRecords(table: string, records: unknown[]): Promise<unknown[]> {
  if (!isSensitiveTable(table)) return records;
  if (!records.some((r) => isEnvelope((r as DbRecord | null)?._enc))) return records.slice();
  return mapWithConcurrency(records, cryptoConcurrency(table), (r) => openRecord(table, r));
}

export const SENSITIVE_TABLES = Object.keys(PLAINTEXT_FIELDS);
