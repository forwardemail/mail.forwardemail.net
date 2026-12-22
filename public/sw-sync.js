/* Background sync helper for fetching folders/messages into IndexedDB.
 *
 * Imported by workbox-generated sw.js via workbox.config.cjs importScripts.
 * This file is plain JS (no bundler) and uses bare IndexedDB APIs to avoid
 * pulling in Dexie inside the service worker.
 */

(() => {
  // IMPORTANT: Must match src/utils/db-constants.ts SCHEMA_VERSION.
  // The main app uses `webmail-cache-v${SCHEMA_VERSION}` in production.
  const SCHEMA_VERSION = 1;
  const DB_NAME = `webmail-cache-v${SCHEMA_VERSION}`;
  const MANIFEST_STORE = 'syncManifests';
  const MESSAGES_STORE = 'messages';
  const BODIES_STORE = 'messageBodies';
  const FOLDERS_STORE = 'folders';
  const META_STORE = 'meta';
  // Written by src/utils/db-crypto-bridge.js. When App Lock is enabled the
  // main app stores message data encrypted (a key this SW never has), so
  // background content sync must not write plaintext records behind it.
  const APP_LOCK_FLAG_KEY = 'app_lock_enabled';
  const state = new Map(); // folderKey -> { cancelled, running }
  const LOG = false;

  // Track every successful IDBDatabase handle so a `close-idb` message
  // from the main app (during recovery) can force all of them closed —
  // otherwise `indexedDB.deleteDatabase()` on the main thread stays
  // blocked waiting for the SW's handles to release.
  const openDbHandles = new Set();
  let allowOpen = true;
  // Safety net: if `close-idb` arrives but the matching `reopen-idb` never does
  // (older client, lost message, tab closed mid-recovery), auto re-enable opens
  // so background sync isn't disabled forever. Cleared when `reopen-idb` lands.
  let reopenSafetyTimer = null;
  const REOPEN_SAFETY_MS = 10000;

  const DEFAULT_PAGE_SIZE = 100;

  const postToClients = async (payload) => {
    const clientsList = await self.clients.matchAll({ type: 'window' });
    clientsList.forEach((client) => client.postMessage(payload));
  };

  /**
   * Open database with robust error handling
   * - Handles VersionError gracefully by opening without version
   * - Handles blocked state with retry logic
   * - Falls back to read-only mode if necessary
   */
  const openDb = () =>
    new Promise((resolve, reject) => {
      if (!allowOpen) {
        reject(new Error('SW IDB closed for recovery — try again after reopen'));
        return;
      }
      let retryCount = 0;
      const maxRetries = 3;
      const retryDelay = 500;

      const attemptOpen = () => {
        // Open without forcing a version to avoid VersionError when users already have a newer schema.
        const req = indexedDB.open(DB_NAME);

        req.onupgradeneeded = (event) => {
          const db = req.result;
          // Only create stores if this is a fresh database (version 0 -> 1)
          // Don't try to create stores during upgrades from higher versions
          if (event.oldVersion === 0 || !db.objectStoreNames.contains(MANIFEST_STORE)) {
            try {
              db.createObjectStore(MANIFEST_STORE, { keyPath: ['account', 'folder'] });
            } catch (err) {
              LOG && console.warn('[SW sync] Could not create manifest store:', err.message);
              // Don't reject - the store might already exist
            }
          }
        };

        req.onsuccess = () => {
          const db = req.result;
          openDbHandles.add(db);

          // Handle version change events (another tab upgrading the database)
          db.onversionchange = () => {
            LOG && console.log('[SW sync] Database version change detected, closing connection');
            db.close();
            openDbHandles.delete(db);
          };

          // If manifest store is missing (older DB), upgrade by bumping version by 1.
          if (!db.objectStoreNames.contains(MANIFEST_STORE)) {
            const nextVersion = db.version + 1;
            db.close();
            const upgradeReq = indexedDB.open(DB_NAME, nextVersion);

            upgradeReq.onupgradeneeded = () => {
              const udb = upgradeReq.result;
              if (!udb.objectStoreNames.contains(MANIFEST_STORE)) {
                try {
                  udb.createObjectStore(MANIFEST_STORE, { keyPath: ['account', 'folder'] });
                } catch (err) {
                  LOG &&
                    console.warn(
                      '[SW sync] Could not create manifest store during upgrade:',
                      err.message,
                    );
                }
              }
            };

            upgradeReq.onsuccess = () => {
              const udb = upgradeReq.result;
              openDbHandles.add(udb);
              udb.onversionchange = () => {
                LOG &&
                  console.log('[SW sync] Database version change detected, closing connection');
                udb.close();
                openDbHandles.delete(udb);
              };
              resolve(udb);
            };

            upgradeReq.onerror = () => {
              const error = upgradeReq.error;
              console.error('[SW sync] IndexedDB upgrade failed:', error);
              // If upgrade failed due to version error, try to use the database anyway
              if (error?.name === 'VersionError') {
                LOG && console.log('[SW sync] Retrying open without version requirement');
                const retryReq = indexedDB.open(DB_NAME);
                retryReq.onsuccess = () => {
                  const rdb = retryReq.result;
                  openDbHandles.add(rdb);
                  rdb.onversionchange = () => {
                    LOG &&
                      console.log('[SW sync] Database version change detected, closing connection');
                    rdb.close();
                    openDbHandles.delete(rdb);
                  };
                  resolve(rdb);
                };
                retryReq.onerror = () => reject(retryReq.error);
              } else {
                reject(error || new Error('IndexedDB upgrade failed'));
              }
            };

            upgradeReq.onblocked = () => {
              LOG &&
                console.warn(
                  '[SW sync] IndexedDB upgrade blocked, waiting for connections to close',
                );
              // Don't reject immediately - wait for unblock
            };

            return;
          }

          resolve(db);
        };

        req.onerror = () => {
          const error = req.error;
          console.error('[SW sync] IndexedDB open failed:', error);

          // Retry on certain errors
          if (
            retryCount < maxRetries &&
            (error?.name === 'AbortError' || error?.name === 'UnknownError')
          ) {
            retryCount++;
            LOG &&
              console.log(`[SW sync] Retrying database open (attempt ${retryCount}/${maxRetries})`);
            setTimeout(attemptOpen, retryDelay * retryCount);
            return;
          }

          reject(error || new Error('IndexedDB open failed'));
        };

        req.onblocked = () => {
          LOG && console.warn('[SW sync] IndexedDB open blocked; will retry on next message');
          // Don't reject - the open might still succeed after other connections close

          // Set a timeout to reject if we stay blocked too long
          setTimeout(() => {
            if (req.readyState === 'pending') {
              console.error('[SW sync] IndexedDB open blocked for too long');
              reject(new Error('IndexedDB open blocked'));
            }
          }, 10000); // 10 second timeout
        };
      };

      attemptOpen();
    });

  /**
   * Execute a function with access to database stores
   * Includes robust error handling and fallback mechanisms
   */
  const withStore = async (storeNames, mode, fn) => {
    let db;
    try {
      db = await openDb();
    } catch (err) {
      console.error('[SW sync] Failed to open database:', err);
      // Notify main thread about database issues
      await postToClients({
        type: 'dbError',
        error: err.message,
        errorName: err.name,
        recoverable: ['VersionError', 'InvalidStateError', 'NotFoundError'].includes(err.name),
      });
      throw err;
    }

    return new Promise((resolve, reject) => {
      // Verify the required stores exist
      const missingStores = storeNames.filter((name) => !db.objectStoreNames.contains(name));
      if (missingStores.length > 0) {
        console.error('[SW sync] Missing object stores:', missingStores);
        // Notify main thread that stores are missing (schema mismatch)
        postToClients({
          type: 'dbError',
          error: `Missing object stores: ${missingStores.join(', ')}`,
          errorName: 'NotFoundError',
          recoverable: true,
        });
        reject(new Error(`Missing object stores: ${missingStores.join(', ')}`));
        return;
      }

      try {
        const tx = db.transaction(storeNames, mode);

        tx.oncomplete = () => resolve();

        tx.onerror = () => {
          const error = tx.error;
          console.error('[SW sync] Transaction error:', error);
          reject(error || new Error('Transaction failed'));
        };

        tx.onabort = () => {
          const error = tx.error;
          console.error('[SW sync] Transaction aborted:', error);
          reject(error || new Error('Transaction aborted'));
        };

        fn(tx);
      } catch (err) {
        console.error('[SW sync] Error creating transaction:', err);
        reject(err);
      }
    });
  };

  const readManifest = async (account, folder) => {
    try {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(MANIFEST_STORE, 'readonly');
        const store = tx.objectStore(MANIFEST_STORE);
        const req = store.get([account, folder]);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (err) {
      LOG && console.warn('[SW sync] readManifest failed', err);
      return null;
    }
  };

  const writeManifest = async (manifest) => {
    const toWrite = {
      ...manifest,
      updatedAt: Date.now(),
    };
    await withStore([MANIFEST_STORE], 'readwrite', (tx) => {
      tx.objectStore(MANIFEST_STORE).put(toWrite);
    });
  };

  const isCancelled = (folderKey) => state.get(folderKey)?.cancelled;

  // Message normalization lives in the shared sw-message-normalize.js
  // (loaded first via workbox importScripts) so the SW and the canonical
  // src/utils/sync-helpers.ts agree on the data-integrity fields. See that file
  // and tests/unit/message-normalize-contract.test.ts.
  const normalizeMessage = (raw, account, folder) =>
    self.normalizeMessageRecord(raw, folder, account);

  // What a cached row takes from the server's copy. The rest stays: the row may
  // hold what a list never has (a decrypted subject, the PGP badge, the preview
  // of a downloaded body).
  const SERVER_STATE_FIELDS = [
    'folder',
    'folder_id',
    'uid',
    'flags',
    'is_unread',
    'is_unread_index',
    'is_starred',
    'is_flagged',
    'is_answered',
    'modseq',
    'updatedAt',
  ];

  const writeMessages = async (messages) => {
    if (!messages?.length) return;
    await withStore([MESSAGES_STORE], 'readwrite', (tx) => {
      const store = tx.objectStore(MESSAGES_STORE);
      messages.forEach((msg) => {
        const req = store.get([msg.account, msg.id]);
        req.onsuccess = () => {
          const row = req.result ? { ...req.result } : msg;
          if (req.result) SERVER_STATE_FIELDS.forEach((field) => (row[field] = msg[field]));
          store.put(row);
        };
      });
    });
  };

  const writeBodies = async (bodies) => {
    if (!bodies?.length) return;
    await withStore([BODIES_STORE], 'readwrite', (tx) => {
      const store = tx.objectStore(BODIES_STORE);
      bodies.forEach((body) => store.put(body));
    });
  };

  const fetchMessageDetail = async (apiBase, headers, messageId, folder) => {
    const url = `${trimApiBase(apiBase)}/v1/messages/${encodeURIComponent(messageId)}?folder=${encodeURIComponent(folder)}`;
    return fetchJson(url, headers);
  };

  const fetchBodiesForMessages = async (messages, { apiBase, headers, accountId, folderId }) => {
    const bodies = [];
    for (const msg of messages) {
      if (!msg?.id) continue;
      if (isCancelled(`${accountId}:${folderId}`)) break;
      try {
        const detail = await fetchMessageDetail(apiBase, headers, msg.id, folderId);
        const result = detail?.Result || detail || {};
        const serverText =
          result?.Plain ||
          result?.text ||
          result?.body ||
          result?.preview ||
          result?.nodemailer?.text ||
          result?.nodemailer?.preview ||
          '';
        const rawBody =
          result?.html ||
          result?.Html ||
          result?.textAsHtml ||
          result?.nodemailer?.html ||
          result?.nodemailer?.textAsHtml ||
          serverText ||
          msg.snippet ||
          '';
        const detailAttachments = result?.nodemailer?.attachments || result?.attachments || [];
        const attachments = (detailAttachments || []).map((att) => ({
          name: att.name || att.filename,
          filename: att.filename,
          size: att.size,
          contentId: att.cid || att.contentId,
          href: att.url || '',
          contentType: att.contentType || att.mimeType || att.type,
        }));
        bodies.push({
          account: accountId,
          id: msg.id,
          folder: folderId,
          body: rawBody,
          textContent: serverText || rawBody,
          attachments,
          updatedAt: Date.now(),
        });
      } catch (err) {
        LOG && console.warn('[SW sync] fetch body failed', err);
      }
    }
    if (bodies.length) {
      await writeBodies(bodies);
    }
  };

  const fetchJson = async (url, headers) => {
    const res = await fetch(url, { headers });
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText);
      throw new Error(`Request failed ${res.status}: ${text}`);
    }
    return res.json();
  };

  const trimApiBase = (apiBase = '') => {
    if (!apiBase) return '';
    return apiBase.endsWith('/') ? apiBase.slice(0, -1) : apiBase;
  };

  const fetchFolders = async (apiBase, headers) => {
    return fetchJson(`${trimApiBase(apiBase)}/v1/folders`, headers);
  };

  const fetchMessagesPage = async (apiBase, headers, folder, page, limit) => {
    const url = new URL(`${trimApiBase(apiBase)}/v1/messages`);
    url.searchParams.set('folder', folder);
    url.searchParams.set('page', page);
    url.searchParams.set('limit', limit);
    // Use lightweight mode to skip expensive MIME rebuild + attachment fetching.
    // Bodies are fetched separately in the fetchBodiesForMessages() pass.
    url.searchParams.set('lightweight', 'true');
    return fetchJson(url.toString(), headers);
  };

  /**
   * True when the main app has App Lock (at-rest encryption) enabled.
   * Read from the plaintext meta flag; on any error default to false so a
   * missing flag never disables background sync for the common case.
   */
  const isAppLockEnabled = async () => {
    try {
      const db = await openDb();
      if (!db.objectStoreNames.contains(META_STORE)) return false;
      return await new Promise((resolve) => {
        const tx = db.transaction(META_STORE, 'readonly');
        const req = tx.objectStore(META_STORE).get(APP_LOCK_FLAG_KEY);
        req.onsuccess = () => resolve(req.result?.value === true);
        req.onerror = () => resolve(false);
      });
    } catch {
      return false;
    }
  };

  const startSync = async (opts) => {
    const {
      accountId,
      folderId,
      fetchBodies = false,
      apiBase,
      authToken,
      pageSize = DEFAULT_PAGE_SIZE,
      maxMessages,
    } = opts;

    if (await isAppLockEnabled()) {
      LOG && console.log('[SW sync] Skipped: App Lock at-rest encryption is enabled');
      await postToClients({
        type: 'syncProgress',
        folderId,
        status: 'skipped-app-lock',
        pagesDone: 0,
        messagesDone: 0,
      });
      return;
    }
    const folderKey = `${accountId}:${folderId}`;
    state.set(folderKey, { cancelled: false, running: true });
    await postToClients({
      type: 'syncProgress',
      folderId,
      status: 'running',
      pagesDone: 0,
      messagesDone: 0,
    });

    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (authToken) {
      headers.Authorization = `Basic ${btoa(authToken)}`;
    }

    try {
      if (!authToken) throw new Error('Missing auth token for sync');
      const cleanedApiBase = trimApiBase(apiBase);
      LOG && console.log('[SW sync] start', { accountId, folderId, fetchBodies });
      // Step 1: ensure folders are cached (best effort)
      try {
        const folderRes = await fetchFolders(cleanedApiBase, headers);
        const list = folderRes?.Result || folderRes?.folders || folderRes || [];
        if (Array.isArray(list) && list.length) {
          await withStore([FOLDERS_STORE], 'readwrite', (tx) => {
            const store = tx.objectStore(FOLDERS_STORE);
            list.forEach((f) => {
              const path = f.path || f.name || f.Path || f.Name;
              if (!path) return;
              // As the sync worker keeps it (fetchFolders), with every field the
              // server sent: the counts, special_use, retention
              store.put({
                ...f,
                account: accountId,
                path,
                name: f.name || f.Name || path,
                updatedAt: Date.now(),
              });
            });
          });
        }
      } catch (err) {
        LOG && console.warn('[SW sync] folder fetch skipped', err);
      }

      // Always start from page 1 to keep list fresh
      let manifest = {
        account: accountId,
        folder: folderId,
        lastUID: null,
        lastSyncAt: Date.now(),
        pagesFetched: 0,
        messagesFetched: 0,
        hasBodiesPass: false,
      };

      let page = 1;
      let totalMessages = manifest.messagesFetched || 0;
      let continuePaging = true;

      while (continuePaging) {
        if (isCancelled(folderKey)) {
          await postToClients({
            type: 'syncCancelled',
            folderId,
            pagesDone: manifest.pagesFetched,
            messagesDone: manifest.messagesFetched,
          });
          state.set(folderKey, { cancelled: false, running: false });
          return;
        }

        const res = await fetchMessagesPage(cleanedApiBase, headers, folderId, page, pageSize);
        const list =
          res?.Result?.List || res?.Result?.list || res?.Result || res?.List || res || [];
        if (!Array.isArray(list) || !list.length) {
          continuePaging = false;
          break;
        }

        const mapped = list.map((raw) => normalizeMessage(raw, accountId, folderId));
        // A message with a change still in the offline queue keeps its local
        // row. The server's copy predates the change, and writing it put a
        // moved message back in its old folder, or a read one back to unread.
        const queuedIds = await readQueuedMessageIds(accountId);
        await writeMessages(
          queuedIds.size
            ? mapped.filter((m) => !queuedIds.has(String(m.id)) && !queuedIds.has(String(m.uid)))
            : mapped,
        );
        if (fetchBodies) {
          await fetchBodiesForMessages(mapped, {
            apiBase: cleanedApiBase,
            headers,
            accountId,
            folderId,
          });
        }

        manifest = {
          ...manifest,
          lastSyncAt: Date.now(),
          pagesFetched: page,
          messagesFetched: totalMessages + mapped.length,
          lastUID: mapped[0]?.id || manifest.lastUID,
        };
        // The app keeps its own progress here (lastModSeq, how far the folder's
        // history was read). Only a folder it never synced starts from this one.
        await writeManifest({
          ...manifest,
          ...(await readManifest(accountId, folderId)),
          lastSyncAt: manifest.lastSyncAt,
        });
        await postToClients({
          type: 'syncProgress',
          folderId,
          status: 'running',
          pagesDone: manifest.pagesFetched,
          messagesDone: manifest.messagesFetched,
          lastUID: manifest.lastUID,
        });

        totalMessages += mapped.length;
        page += 1;

        if (maxMessages && totalMessages >= maxMessages) break;
      }

      await postToClients({
        type: 'syncComplete',
        folderId,
        messagesDone: manifest.messagesFetched,
        lastUID: manifest.lastUID,
        lastSyncAt: manifest.lastSyncAt,
      });
      state.set(folderKey, { cancelled: false, running: false });
    } catch (err) {
      console.error('[SW sync] sync failed', err);
      await postToClients({
        type: 'syncProgress',
        folderId,
        status: 'error',
        error: err.message,
        pagesDone: 0,
        messagesDone: 0,
      });
      state.set(folderKey, { cancelled: false, running: false });
    }
  };

  // ── Background Sync: process offline mutation queue ──────────────────
  // (META_STORE is declared with the other store names at the top.)
  const MUTATION_QUEUE_PREFIX = 'mutation_queue_';
  const MUTATION_MAX_RETRIES = 5;
  const MUTATION_BASE_BACKOFF_MS = 3000;
  const MUTATION_MAX_BACKOFF_MS = 2 * 60 * 1000;

  // Mirrors src/utils/backoff.js's exponentialBackoff. Duplicated rather than
  // imported: this file is a plain script (no bundler) loaded via
  // importScripts, so it can't pull in the ESM util the main thread uses.
  const mutationBackoff = (retryCount) => {
    const delay = Math.min(
      MUTATION_BASE_BACKOFF_MS * Math.pow(2, retryCount),
      MUTATION_MAX_BACKOFF_MS,
    );
    return Math.floor(delay + delay * Math.random() * 0.2);
  };

  /**
   * Read all mutation queue entries from the meta store.
   * Returns an array of { key, queue } objects.
   */
  const readAllMutationQueues = async () => {
    const db = await openDb();
    if (!db.objectStoreNames.contains(META_STORE)) return [];

    return new Promise((resolve, reject) => {
      const tx = db.transaction(META_STORE, 'readonly');
      const store = tx.objectStore(META_STORE);
      const results = [];
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve(results);
          return;
        }
        const record = cursor.value;
        if (
          record?.key &&
          typeof record.key === 'string' &&
          record.key.startsWith(MUTATION_QUEUE_PREFIX) &&
          Array.isArray(record.value)
        ) {
          results.push({ key: record.key, queue: record.value });
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  };

  // Ids (API and local) with a change waiting in this account's queue
  const readQueuedMessageIds = async (accountId) => {
    const ids = new Set();
    try {
      const queues = await readAllMutationQueues();
      for (const { key, queue } of queues) {
        if (key !== `${MUTATION_QUEUE_PREFIX}${accountId}`) continue;
        for (const m of queue) {
          if (m?.payload?.messageId != null) ids.add(String(m.payload.messageId));
          if (m?.payload?.internalId != null) ids.add(String(m.payload.internalId));
        }
      }
    } catch (err) {
      LOG && console.warn('[SW sync] queue read failed', err);
    }
    return ids;
  };

  // ── Rules shared with src/utils/sync-core.js ──
  // The tab (src/utils/mutation-queue.js), this worker and the desktop shim
  // drain the same queue record. This file cannot import sync-core.js, so the
  // rules are repeated here; keep the two in step.
  //
  // MUTATION_RUN_LOCK is held for a whole run so only one of them sends queued
  // changes at a time; the tab's online handler used to drain the queue at the
  // same moment as this worker and send every change twice.
  // MUTATION_WRITE_LOCK is held for each read-modify-write of a queue record.
  const MUTATION_RUN_LOCK = 'mutation-queue';
  const MUTATION_WRITE_LOCK = 'mutation-queue-write';

  const withNamedLock = (name, fn) => {
    const locks = self.navigator?.locks;
    if (locks && typeof locks.request === 'function') {
      return locks.request(name, () => fn());
    }
    return Promise.resolve().then(fn);
  };

  const isExhaustedMutation = (m) =>
    m?.status === 'failed' && (m.retryCount || 0) >= MUTATION_MAX_RETRIES;

  // The message is gone from the server: a delete, move, flag or label change
  // on it has nothing left to do. Counting it as a failure ended with the
  // change reverted, which put a deleted message back in the list.
  const isGoneStatus = (status) => status === 404 || status === 410;

  // An entry is sent as the account whose queue holds it. One whose account
  // cannot be told apart is dropped rather than sent with unknown credentials.
  const resolveMutationAccount = (mutation, queueAccount) => {
    const own = mutation?.payload?.account;
    const keyed = queueAccount && queueAccount !== 'default' ? queueAccount : '';
    if (typeof own === 'string' && own && own !== 'default') {
      if (keyed && keyed !== own) return null;
      return own;
    }
    return keyed || null;
  };

  const mutationTarget = (m) => {
    const id = m?.payload?.messageId;
    return id === undefined || id === null || id === '' ? null : String(id);
  };

  const settleMutation = (mutation, outcome, now) => {
    const result = outcome?.result;
    if (result === 'done' || result === 'drop') return { id: mutation.id, remove: true };
    if (result === 'skip') return { id: mutation.id, remove: false, entry: mutation };
    const retryCount = (mutation.retryCount || 0) + 1;
    const entry = { ...mutation, retryCount };
    if (retryCount >= MUTATION_MAX_RETRIES) {
      // Kept, not pruned: this worker has no Dexie/store access to revert the
      // optimistic local change. A tab notices and reverts it (see
      // reconcilePermanentlyFailedMutations in src/utils/mutation-queue.js).
      entry.status = 'failed';
      entry.lastError = outcome?.status ? `HTTP ${outcome.status}` : 'Failed';
    } else {
      entry.status = 'pending';
      entry.nextRetryAt = now + mutationBackoff(retryCount);
    }
    return { id: mutation.id, remove: false, entry };
  };

  const applySettled = (queue, settled) => {
    const list = Array.isArray(queue) ? queue : [];
    if (!list.some((m) => m?.id === settled.id)) return null;
    if (settled.remove) return list.filter((m) => m?.id !== settled.id);
    return list.map((m) => (m?.id === settled.id ? settled.entry : m));
  };

  /**
   * Write one processed entry back to its queue record, in one transaction on
   * a fresh read. Writing the whole snapshot back dropped changes queued while
   * this ran and brought back entries the tab had already removed.
   */
  const writeSettledMutation = async (key, settled) => {
    const db = await openDb();
    if (!db.objectStoreNames.contains(META_STORE)) return;

    return withNamedLock(
      MUTATION_WRITE_LOCK,
      () =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(META_STORE, 'readwrite');
          const store = tx.objectStore(META_STORE);
          const req = store.get(key);
          req.onsuccess = () => {
            const next = applySettled(req.result?.value, settled);
            if (next) store.put({ key, value: next, updatedAt: Date.now() });
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        }),
    );
  };

  const isStillQueued = async (key, mutation) => {
    try {
      const db = await openDb();
      const record = await new Promise((resolve, reject) => {
        const req = db.transaction(META_STORE, 'readonly').objectStore(META_STORE).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const current = (Array.isArray(record?.value) ? record.value : []).find(
        (m) => m?.id === mutation.id,
      );
      return Boolean(current) && current.status !== 'completed' && !isExhaustedMutation(current);
    } catch {
      return false;
    }
  };

  /**
   * Fetch with a timeout to prevent hung requests from blocking the mutation queue.
   */
  const MUTATION_FETCH_TIMEOUT_MS = 30_000;
  const fetchWithTimeout = (url, options = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MUTATION_FETCH_TIMEOUT_MS);
    return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
  };

  // Mirrors src/utils/message-changes.ts (this file cannot import it): what
  // changed is sent next to the whole list, so the server applies only that
  // and a change another client made in the meantime is not undone. No
  // folder is sent with it, which the server would take as a move.
  const listOf = (value) => (Array.isArray(value) ? value : []);
  const keywordOf = (value) =>
    String(value ?? '')
      .trim()
      .toLowerCase();

  const flagChangeBody = (flags, { add = [], remove = [] } = {}) => {
    const body = { flags: listOf(flags) };
    if (listOf(add).length > 0) body.flags_add = listOf(add);
    if (listOf(remove).length > 0) body.flags_remove = listOf(remove);
    return body;
  };

  // flags only added; without the message's flags only the addition is sent
  const addFlagsBody = (flags, add) =>
    Array.isArray(flags) ? flagChangeBody(flags, { add }) : { flags_add: listOf(add) };

  const labelChangeBody = (labels, previous) => {
    const body = { labels: listOf(labels) };
    if (!Array.isArray(previous)) return body;
    const before = new Set(previous.map(keywordOf).filter(Boolean));
    const after = new Set(listOf(labels).map(keywordOf).filter(Boolean));
    const add = [...after].filter((label) => !before.has(label));
    const remove = [...before].filter((label) => !after.has(label));
    if (add.length > 0) body.labels_add = add;
    if (remove.length > 0) body.labels_remove = remove;
    return body;
  };

  // isUnread and isStarred are the state before the toggle: an unread
  // message was marked read, a starred one was unstarred
  const queuedToggleBody = (type, payload = {}) => {
    const flag = type === 'toggleRead' ? '\\Seen' : '\\Flagged';
    const set = type === 'toggleRead' ? Boolean(payload.isUnread) : !payload.isStarred;
    const others = listOf(payload.flags).filter((f) => f !== flag);
    return set
      ? flagChangeBody([...others, flag], { add: [flag] })
      : flagChangeBody(others, { remove: [flag] });
  };

  /**
   * Execute a single mutation via fetch from the SW context.
   */
  const outcomeOfResponse = (res) => {
    if (res?.ok) return { result: 'done' };
    if (isGoneStatus(res?.status)) return { result: 'done' };
    return { result: 'error', status: res?.status };
  };

  const executeMutationSW = async (mutation, queueAccount) => {
    const { type, payload, apiBase, authHeader } = mutation;
    if (!resolveMutationAccount(mutation, queueAccount)) {
      LOG && console.warn('[SW sync] Dropping a queued change with no account', mutation.id);
      return { result: 'drop' };
    }
    // The header was stored with the entry for its own account. Without one,
    // leave the entry for a tab, which reads that account's credentials.
    if (!apiBase || !authHeader) return { result: 'skip' };
    // This replays over the REST API. A change queued for another kind of
    // server is left for the tab, which sends it through that account's backend.
    if (mutation.backend && mutation.backend !== 'forwardemail') return { result: 'skip' };

    const base = apiBase.endsWith('/') ? apiBase.slice(0, -1) : apiBase;
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: authHeader,
    };

    const msgPath = `/v1/messages/${encodeURIComponent(payload.messageId)}`;

    switch (type) {
      // a queued "mark as read" was sent as "mark as unread" (see above)
      case 'toggleRead':
      case 'toggleStar': {
        const res = await fetchWithTimeout(`${base}${msgPath}`, {
          method: 'PUT',
          headers,
          body: JSON.stringify(queuedToggleBody(type, payload)),
        });
        return outcomeOfResponse(res);
      }
      case 'addFlags': {
        const res = await fetchWithTimeout(`${base}${msgPath}`, {
          method: 'PUT',
          headers,
          body: JSON.stringify(addFlagsBody(payload.flags, payload.add)),
        });
        return outcomeOfResponse(res);
      }
      case 'move': {
        const res = await fetchWithTimeout(`${base}${msgPath}`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ folder: payload.targetFolder }),
        });
        return outcomeOfResponse(res);
      }
      case 'delete': {
        const path = payload.permanent ? `${msgPath}?permanent=1` : msgPath;
        const res = await fetchWithTimeout(`${base}${path}`, {
          method: 'DELETE',
          headers,
        });
        return outcomeOfResponse(res);
      }
      case 'label': {
        const res = await fetchWithTimeout(`${base}${msgPath}`, {
          method: 'PUT',
          headers,
          body: JSON.stringify(labelChangeBody(payload.labels, payload.previousLabels)),
        });
        return outcomeOfResponse(res);
      }
      default:
        return { result: 'drop' };
    }
  };

  /**
   * Process all mutation queues from IndexedDB.
   * Called by the Background Sync event when connectivity returns.
   *
   * Changes to one message go out in the order they were made: while an
   * earlier change to it waits out a backoff or fails, later ones wait too.
   */
  const processMutationsSW = () =>
    withNamedLock(MUTATION_RUN_LOCK, async () => {
      let queues;
      try {
        queues = await readAllMutationQueues();
      } catch (err) {
        LOG && console.warn('[SW sync] Failed to read mutation queues', err);
        return;
      }

      for (const { key, queue } of queues) {
        const queueAccount = key.slice(MUTATION_QUEUE_PREFIX.length);
        const waiting = new Set();
        for (const mutation of queue) {
          if (!mutation || mutation.status === 'completed' || isExhaustedMutation(mutation))
            continue;
          const target = mutationTarget(mutation);
          if (target && waiting.has(target)) continue;
          if (mutation.nextRetryAt && Date.now() < mutation.nextRetryAt) {
            if (target) waiting.add(target);
            continue;
          }
          if (!(await isStillQueued(key, mutation))) continue;

          let outcome;
          try {
            outcome = await executeMutationSW(mutation, queueAccount);
          } catch {
            outcome = { result: 'error' };
          }
          const settled = settleMutation(mutation, outcome, Date.now());
          if (!settled.remove && target) waiting.add(target);
          try {
            await writeSettledMutation(key, settled);
          } catch (err) {
            LOG && console.warn('[SW sync] Failed to write mutation queue', err);
          }
        }
      }

      // Notify open tabs to refresh their queue count
      await postToClients({ type: 'mutationQueueProcessed' });
    });

  // Runtime image/font caches once matched every origin, so they filled up
  // with remote email images and tracking pixels (stored unencrypted, and as
  // opaque responses that browsers charge heavily against storage quota).
  // The routes are same-origin now; drop what the old ones stored.
  const purgeCrossOriginRuntimeEntries = async () => {
    try {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => /^(images-|app-icons-|fonts-)/.test(name))
          .map(async (name) => {
            const cache = await caches.open(name);
            const requests = await cache.keys();
            await Promise.all(
              requests
                .filter((request) => {
                  try {
                    return new URL(request.url).origin !== self.location.origin;
                  } catch {
                    return true;
                  }
                })
                .map((request) => cache.delete(request)),
            );
          }),
      );
    } catch (err) {
      LOG && console.warn('[SW] runtime cache cleanup failed', err);
    }
  };

  self.addEventListener('activate', (event) => {
    event.waitUntil(purgeCrossOriginRuntimeEntries());
  });

  // Background Sync event — fired when connectivity returns
  self.addEventListener('sync', (event) => {
    if (event.tag === 'mutation-queue') {
      event.waitUntil(processMutationsSW());
    }
  });

  // Clicking a web notification. The page draws these through
  // registration.showNotification (notification-bridge.js) with the target it
  // points at in data.target ({ account, folder, messageId, appPath }).
  // Without this handler a click only closed the notification. An open app
  // window is focused and told what to open; otherwise a new window opens
  // with the target in its URL (notification-open.ts reads it at start).
  const NOTIFICATION_URL_MAX = 2048;
  const notificationTargetUrl = (target) => {
    const scope = self.registration?.scope || self.location.origin + '/';
    const url = new URL('mailbox', scope);
    if (target && typeof target === 'object') {
      try {
        const json = JSON.stringify({
          account: target.account,
          folder: target.folder,
          messageId: target.messageId,
          appPath: target.appPath,
        });
        if (json.length <= NOTIFICATION_URL_MAX) url.searchParams.set('fe_notify', json);
      } catch {
        // open the mailbox without a target
      }
    }
    return url.href;
  };

  // ── Web Push (browser build) ──────────────────────────────────────────
  //
  // The server sends RFC 8291 encrypted JSON: { event, title, body, alias_id,
  // message_id, mailbox, ... } (buildPayload in forwardemail.net). Silent
  // events are never sent to browsers. The page shares which account each
  // alias ID belongs to (push-accounts message) so a click opens the right
  // mailbox; it is kept in Cache Storage because the worker can be stopped
  // between pushes.
  const PUSH_META_CACHE = 'fe-push-meta-v1';
  const PUSH_ACCOUNTS_KEY = new URL(
    '__fe-push-accounts',
    self.registration?.scope || self.location.origin + '/',
  ).href;
  const PUSH_TEXT_MAX = 255;

  const savePushAccounts = async (accounts) => {
    try {
      const cache = await caches.open(PUSH_META_CACHE);
      const clean = {};
      if (accounts && typeof accounts === 'object') {
        for (const [aliasId, email] of Object.entries(accounts)) {
          if (typeof aliasId === 'string' && typeof email === 'string' && email.includes('@')) {
            clean[aliasId.slice(0, 64)] = email.slice(0, 320);
          }
        }
      }
      await cache.put(
        PUSH_ACCOUNTS_KEY,
        new Response(JSON.stringify(clean), { headers: { 'Content-Type': 'application/json' } }),
      );
    } catch (err) {
      LOG && console.warn('[SW] could not store push accounts', err);
    }
  };

  const readPushAccounts = async () => {
    try {
      const cache = await caches.open(PUSH_META_CACHE);
      const response = await cache.match(PUSH_ACCOUNTS_KEY);
      return response ? await response.json() : {};
    } catch {
      return {};
    }
  };

  // What a new-mail alert may show (Settings > Privacy & Security), shared by
  // the page (push-preview message) with the App Lock state. Kept in Cache
  // Storage because the worker can be stopped between pushes.
  const PUSH_PREVIEW_KEY = new URL(
    '__fe-push-preview',
    self.registration?.scope || self.location.origin + '/',
  ).href;
  const PREVIEW_LEVELS = ['full', 'sender_subject', 'sender', 'none'];
  const previewLevel = (value, fallback) => (PREVIEW_LEVELS.includes(value) ? value : fallback);

  const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;
  // Quiet hours and muted accounts (Settings > Notifications), as the page
  // keeps them in notification-rules.ts.
  const cleanRules = (rules) => {
    const quiet = rules && typeof rules.quietHours === 'object' ? rules.quietHours : {};
    return {
      mutedAccounts: Array.isArray(rules?.mutedAccounts)
        ? rules.mutedAccounts
            .filter((a) => typeof a === 'string' && a.includes('@'))
            .map((a) => a.trim().toLowerCase().slice(0, 320))
            .slice(0, 64)
        : [],
      quietHours: {
        enabled: quiet?.enabled === true,
        from: HH_MM.test(quiet?.from) ? quiet.from : '22:00',
        to: HH_MM.test(quiet?.to) ? quiet.to : '07:00',
      },
    };
  };

  // The same reading of quiet hours as inQuietHours in notification-rules.ts.
  const inQuietHours = (quiet, at = new Date()) => {
    if (!quiet.enabled) return false;
    const minutes = (time) => {
      const [, h, m] = HH_MM.exec(time) || [];
      return Number(h) * 60 + Number(m);
    };
    const from = minutes(quiet.from);
    const to = minutes(quiet.to);
    if (from === to) return false;
    const now = at.getHours() * 60 + at.getMinutes();
    return from < to ? now >= from && now < to : now >= from || now < to;
  };

  const savePushPreview = async (preview, clientId) => {
    try {
      const clean = {
        unlocked: previewLevel(preview?.unlocked, 'sender_subject'),
        locked: previewLevel(preview?.locked, 'none'),
        lockEnabled: preview?.lockEnabled === true,
        lockedNow: preview?.lockedNow === true,
        // The window that reported the state; see currentPreviewLevel.
        clientId: typeof clientId === 'string' ? clientId : '',
        rules: cleanRules(preview?.rules),
      };
      const cache = await caches.open(PUSH_META_CACHE);
      await cache.put(
        PUSH_PREVIEW_KEY,
        new Response(JSON.stringify(clean), { headers: { 'Content-Type': 'application/json' } }),
      );
    } catch (err) {
      LOG && console.warn('[SW] could not store notification preview', err);
    }
  };

  const readPushPreview = async () => {
    try {
      const cache = await caches.open(PUSH_META_CACHE);
      const response = await cache.match(PUSH_PREVIEW_KEY);
      return response ? await response.json() : {};
    } catch {
      return {};
    }
  };

  // The level for a push arriving now. With App Lock on, "unlocked" is only
  // believed while the window that said so is still open: a closed window's
  // last word says nothing about a new one, which starts at the lock screen.
  const currentPreviewLevel = async (saved) => {
    const unlocked = previewLevel(saved.unlocked, 'sender_subject');
    const locked = previewLevel(saved.locked, 'none');
    if (!saved.lockEnabled) return unlocked;
    if (saved.lockedNow || !saved.clientId) return locked;
    try {
      return (await self.clients.get(saved.clientId)) ? unlocked : locked;
    } catch {
      return locked;
    }
  };

  const pushText = (value) =>
    typeof value === 'string'
      ? value
          // eslint-disable-next-line no-control-regex
          .replace(/[\u0000-\u001F\u007F]/g, ' ')
          .trim()
          .slice(0, PUSH_TEXT_MAX)
      : '';

  // Where a clicked push notification leads (same shape the page uses).
  const pushTarget = (data, account) => {
    const event = pushText(data.event);
    const id = pushText(data.message_id);
    const base = account ? { account } : {};
    if (/^calendar/i.test(event)) return { ...base, appPath: '/calendar' };
    if (/^(?:contact|addressBook)/i.test(event)) return { ...base, appPath: '/contacts' };
    // Mail delivered to temporary storage has no id yet; the page finds it by
    // subject and sender.
    const lookup = id
      ? { messageId: id }
      : { subject: pushText(data.subject), sender: pushText(data.sender) };
    return { ...base, folder: pushText(data.mailbox) || 'INBOX', ...lookup };
  };

  // Chromium and Firefox (outside iOS) do not require a notification while a
  // window of the site is focused, and the page shows its own in-app toast
  // then. WebKit (Safari, and every browser and Home Screen app on iOS and
  // iPadOS) revokes subscriptions whose pushes show no notification, so
  // anything not positively identified as Blink or Gecko always shows one.
  const mayStayQuietWhenFocused = () => {
    const ua = self.navigator?.userAgent || '';
    return /(?:Chrome|Chromium|Firefox)\//.test(ua) && !/iPhone|iPad|iPod/.test(ua);
  };

  self.addEventListener('push', (event) => {
    let data = {};
    try {
      data = event.data ? event.data.json() : {};
    } catch {
      data = {};
    }
    if (!data || typeof data !== 'object') data = {};
    if (data.silent === true || data.silent === 'true') return;

    event.waitUntil(
      (async () => {
        if (mayStayQuietWhenFocused()) {
          const windows = await self.clients.matchAll({
            type: 'window',
            includeUncontrolled: true,
          });
          if (windows.some((client) => client.focused && client.visibilityState === 'visible')) {
            return;
          }
        }

        const accounts = await readPushAccounts();
        const aliasId = pushText(data.alias_id);
        const account = aliasId && typeof accounts[aliasId] === 'string' ? accounts[aliasId] : '';
        let title = pushText(data.title) || 'New message';
        let body = pushText(data.body);
        const id = pushText(data.message_id);
        // Cut down to what the notification privacy setting allows. For new
        // mail the server sends the sender as the title and the subject (then
        // any preview) as the body. Calendar and contact alerts keep their
        // text unless the level is "none".
        const saved = await readPushPreview();
        const level = await currentPreviewLevel(saved);
        const event = pushText(data.event);
        const newMail = !/^calendar/i.test(event) && !/^(?:contact|addressBook)/i.test(event);
        // New mail for a muted account, or during quiet hours. A browser must
        // show something for each push (WebKit, and Chromium and Firefox in
        // the end, take the subscription away otherwise), so the alert is
        // shown without sound or vibration instead of not at all.
        const rules = cleanRules(saved.rules);
        const hushed =
          newMail &&
          ((account && rules.mutedAccounts.includes(account.toLowerCase())) ||
            inQuietHours(rules.quietHours));
        if (!newMail) {
          if (level === 'none') {
            title = /^calendar/i.test(event) ? 'Calendar updated' : 'Contacts updated';
            body = '';
          }
        } else {
          const subject =
            pushText(data.subject) ||
            (typeof data.body === 'string' ? pushText(data.body.split(/\r?\n/)[0]) : '');
          if (level === 'none') {
            title = 'New email';
            body = '';
          } else if (level === 'sender') {
            body = '';
          } else if (level === 'sender_subject') {
            body = subject;
          }
        }
        await self.registration.showNotification(title, {
          body,
          ...(hushed ? { silent: true } : {}),
          icon: '/icons/icon-192.png',
          // one notification per message, even if the push is retried
          tag: id ? `push-${id}` : undefined,
          data: { target: pushTarget(data, account) },
        });
      })(),
    );
  });

  // The browser rotated the subscription: subscribe again with the same key
  // and tell open windows so they register the new one with the server.
  self.addEventListener('pushsubscriptionchange', (event) => {
    event.waitUntil(
      (async () => {
        try {
          const applicationServerKey = event.oldSubscription?.options?.applicationServerKey;
          if (applicationServerKey && !event.newSubscription) {
            await self.registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey,
            });
          }
        } catch (err) {
          LOG && console.warn('[SW] push resubscribe failed', err);
        }
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        windows.forEach((client) => client.postMessage({ type: 'push-subscription-changed' }));
      })(),
    );
  });

  self.addEventListener('notificationclick', (event) => {
    const target = event.notification?.data?.target || null;
    event.notification?.close?.();
    event.waitUntil(
      (async () => {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const origin = self.location.origin;
        const client = windows.find((c) => {
          try {
            return new URL(c.url).origin === origin;
          } catch {
            return false;
          }
        });
        if (client) {
          try {
            await client.focus();
          } catch {
            // focus can be refused; the message still gets there
          }
          client.postMessage({ type: 'notification-click', target });
          return;
        }
        if (self.clients.openWindow) await self.clients.openWindow(notificationTargetUrl(target));
      })(),
    );
  });

  //
  // One-click unsubscribe (RFC 8058): the POST a mailing list asks for, sent
  // here for the reader's Unsubscribe button (src/utils/list-unsubscribe.ts)
  // because the page's CSP allows connections to the Forward Email API only.
  //
  // Only a top-level window of the app may ask (never a message's iframe,
  // which shares this worker), one request at a time, and only for an https
  // URL on a public host name (the rule of isOneClickUrl in
  // list-unsubscribe.ts): never an IP address or a local name, which could
  // reach a device on the user's own network. The request carries no
  // cookies and no referrer, only the body RFC 8058 defines.
  //
  const ONE_CLICK_MAX_URL = 2048;
  const ONE_CLICK_TIMEOUT_MS = 15000;
  const ONE_CLICK_LOCAL_NAMES =
    /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|private|arpa)$/;
  let oneClickInFlight = false;

  function oneClickUrl(value) {
    if (typeof value !== 'string' || value.length > ONE_CLICK_MAX_URL) return '';
    let url;
    try {
      url = new URL(value);
    } catch {
      return '';
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
    const host = url.hostname.toLowerCase();
    const labels = host.split('.');
    const tld = labels[labels.length - 1] || '';
    if (
      labels.length < 2 ||
      labels.some((label) => label.length === 0) ||
      host.includes(':') ||
      host.startsWith('[') ||
      !/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld) ||
      ONE_CLICK_LOCAL_NAMES.test(host)
    )
      return '';
    return url.href;
  }

  function sendOneClickUnsubscribe(event, data) {
    const port = event.ports && event.ports[0];
    const reply = (ok) => {
      try {
        if (port) port.postMessage({ ok });
      } catch {
        /* the window went away */
      }
    };

    const source = event.source;
    const url = oneClickUrl(data.url);
    let fromApp = false;
    try {
      fromApp =
        Boolean(source) &&
        source.type === 'window' &&
        source.frameType === 'top-level' &&
        new URL(source.url).origin === self.location.origin;
    } catch {
      fromApp = false;
    }

    if (!port || !url || !fromApp || oneClickInFlight) {
      reply(false);
      return;
    }

    oneClickInFlight = true;
    const abort = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => {
      if (abort) abort.abort();
    }, ONE_CLICK_TIMEOUT_MS);
    // (an opaque response: one the list's server received resolves. A
    // redirect by that server is followed: `redirect: 'error'` or 'manual'
    // makes a no-cors request fail before it is sent, see docs/SECURITY.md)
    const sent = fetch(url, {
      method: 'POST',
      mode: 'no-cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
      ...(abort ? { signal: abort.signal } : {}),
    })
      .then(
        () => reply(true),
        () => reply(false),
      )
      .finally(() => {
        clearTimeout(timer);
        oneClickInFlight = false;
      });
    if (event.waitUntil) event.waitUntil(sent);
  }

  self.addEventListener('message', (event) => {
    const data = event.data || {};
    if (!data.type) return;
    if (data.type === 'one-click-unsubscribe') {
      sendOneClickUnsubscribe(event, data);
    } else if (data.type === 'startSync') {
      startSync(data);
    } else if (data.type === 'cancelSync') {
      const key = `${data.accountId}:${data.folderId}`;
      const current = state.get(key) || {};
      current.cancelled = true;
      state.set(key, current);
    } else if (data.type === 'syncStatus') {
      readManifest(data.accountId, data.folderId).then((manifest) => {
        postToClients({
          type: 'syncProgress',
          folderId: data.folderId,
          status: 'idle',
          pagesDone: manifest?.pagesFetched || 0,
          messagesDone: manifest?.messagesFetched || 0,
          lastUID: manifest?.lastUID || null,
          lastSyncAt: manifest?.lastSyncAt || null,
        });
      });
    } else if (data.type === 'push-preview') {
      const saved = savePushPreview(data.preview, event.source?.id);
      if (event.waitUntil) event.waitUntil(saved);
    } else if (data.type === 'push-accounts') {
      const saved = savePushAccounts(data.accounts);
      if (event.waitUntil) event.waitUntil(saved);
    } else if (data.type === 'close-idb') {
      // Main app is about to call indexedDB.deleteDatabase() for recovery.
      // Close every tracked handle so the delete isn't blocked by us.
      // allowOpen=false refuses any in-flight openDb() calls until reopened.
      allowOpen = false;
      openDbHandles.forEach((db) => {
        try {
          db.close();
        } catch {
          /* ignore — browser will close on worker teardown */
        }
      });
      openDbHandles.clear();
      clearTimeout(reopenSafetyTimer);
      reopenSafetyTimer = setTimeout(() => {
        allowOpen = true;
      }, REOPEN_SAFETY_MS);
      event.ports?.[0]?.postMessage?.({ ok: true });
    } else if (data.type === 'reopen-idb') {
      clearTimeout(reopenSafetyTimer);
      reopenSafetyTimer = null;
      allowOpen = true;
      event.ports?.[0]?.postMessage?.({ ok: true });
    }
  });
})();
