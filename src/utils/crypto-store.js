/**
 * Crypto Store - Client-Side Encryption Layer
 *
 * Provides encryption for sensitive localStorage values using libsodium
 * crypto_secretbox (XSalsa20-Poly1305), and supplies the key material for
 * the IndexedDB at-rest layer (db-crypto.ts, AES-256-GCM) via
 * getIdbCryptoMaterial() + db-crypto-bridge.js.
 *
 * Architecture:
 *   - Envelope encryption: a random Data Encryption Key (DEK) encrypts all data
 *   - The DEK is itself encrypted by a Key Encryption Key (KEK) derived from
 *     the user's PIN (via Argon2id) or passkey (via WebAuthn PRF)
 *   - The encrypted DEK + salt are stored in localStorage (the "vault")
 *   - On unlock the KEK is re-derived, the DEK decrypted, and held in memory
 *   - On lock the DEK is wiped from memory
 *
 * What gets encrypted (non-indexed fields):
 *   - Email bodies, subjects, snippets, from addresses
 *   - Attachment metadata, draft content
 *   - PGP keys and passphrases
 *   - Account credentials in localStorage
 *
 * What stays in plaintext (indexed fields required for queries):
 *   - Primary keys, compound index keys
 *   - Message UIDs, folder paths, timestamps, flags
 */

import { ARGON2_SALT_BYTES as ARGON2_SALT_BYTES_SHARED, deriveArgon2Key } from './argon2-kdf.js';
import { localCredentialsBelongToTab } from './storage.js';
import { sealForDevice, unsealFromDevice } from './device-seal';

const VAULT_KEY = 'webmail_crypto_vault';
const LOCK_PREFS_KEY = 'webmail_lock_prefs';
const ENCRYPTED_PREFIX = '\x00ENC\x01';

// Fields that MUST remain unencrypted because they are used as Dexie indexes.
// Derived from the schema in db.worker.ts.
const INDEX_FIELDS_BY_TABLE = {
  accounts: new Set(['id', 'email', 'createdAt', 'updatedAt']),
  folders: new Set(['account', 'path', 'parentPath', 'unread_count', 'specialUse', 'updatedAt']),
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
  searchIndex: new Set(['account', 'key', 'updatedAt']),
  indexMeta: new Set(['account', 'key', 'updatedAt']),
  meta: new Set(['key', 'updatedAt']),
  syncManifests: new Set([
    'account',
    'folder',
    'lastUID',
    'lastSyncAt',
    'pagesFetched',
    'messagesFetched',
    'hasBodiesPass',
    'updatedAt',
  ]),
  labels: new Set(['account', 'id', 'name', 'color', 'createdAt', 'updatedAt']),
  settings: new Set(['account', 'updatedAt']),
  settingsLabels: new Set(['account', 'updatedAt']),
  outbox: new Set([
    'account',
    'id',
    'status',
    'retryCount',
    'nextRetryAt',
    'sendAt',
    // See the matching note in db-crypto.ts: these guard against sending a
    // server-scheduled email twice, so they must survive a locked read.
    'serverId',
    'serverScheduled',
    'createdAt',
    'updatedAt',
  ]),
};

// Sensitive localStorage keys that should be encrypted when lock is enabled
const SENSITIVE_LOCAL_KEYS = new Set([
  'api_key',
  'alias_auth',
  'authToken',
  // Multi-account list. It carries apiKey + aliasAuth for EVERY signed-in
  // account (storage.js Accounts), so it must be protected like the
  // active-account credentials above.
  'accounts',
  // Domain-wide catch-all passwords (catchall-credentials.ts). Each one can
  // send as any address on its domain.
  'catchall_credentials',
  // PGP keys are stored as pgp_keys_{email} and pgp_passphrases_{email}
]);

const isSensitiveLocalKey = (key) => {
  if (SENSITIVE_LOCAL_KEYS.has(key)) return true;
  if (key.startsWith('pgp_keys_')) return true;
  if (key.startsWith('pgp_passphrases_')) return true;
  // The AI Assistant's API key and chat history, per account (utils/ai/config.ts)
  if (key.startsWith('ai_key_')) return true;
  if (key.startsWith('ai_chat_')) return true;
  return false;
};

const SESSION_UNLOCKED_KEY = 'webmail_lock_session_unlocked';
// Base64 DEK stash for the same-tab-reload case: wasUnlockedThisSession
// deliberately skips the lock screen on SPA-style reloads, but the in-memory
// DEK is gone. Without this stash the (now really encrypted) cache would be
// unreadable behind no lock screen. Same accepted-risk class as
// restoreSessionCredentials(), which already places plaintext credentials in
// sessionStorage while a session is unlocked. Cleared on lock/tab close.
const SESSION_DEK_KEY = 'webmail_lock_session_dek';

let _sodium = null;
let _dek = null; // Data Encryption Key - held in memory only while unlocked
let _initialized = false;
let _enabled = false;

/**
 * Stash the DEK for same-tab reload continuity (see SESSION_DEK_KEY).
 */
function stashSessionDek() {
  if (!_dek || !_sodium) return;
  try {
    sessionStorage.setItem(SESSION_DEK_KEY, _sodium.to_base64(_dek));
  } catch {
    // ignore; worst case the next reload shows the lock screen
  }
}

function clearSessionDek() {
  try {
    sessionStorage.removeItem(SESSION_DEK_KEY);
  } catch {
    // ignore
  }
}

/**
 * Propagate the current lock state to the DB engine's at-rest encryption
 * (and the SW gate flag). Dynamic import avoids a static cycle: the bridge
 * imports this module.
 *
 * Bounded: unlock paths await this so the engine has the key before the
 * mailbox reads IndexedDB, but if the DB client is still initializing we
 * give up after a short window instead of holding the unlock hostage. In
 * that case no reads have happened yet either, and db-worker-client
 * re-applies the config right after init completes.
 */
const NOTIFY_BRIDGE_TIMEOUT_MS = 2000;

function notifyDbCryptoBridge() {
  // Every lock and unlock comes through here. Notification wording follows the
  // lock (notification-manager.js), so tell listeners it changed.
  try {
    globalThis.dispatchEvent?.(new CustomEvent('fe:lock-state-changed'));
  } catch {
    // No DOM (worker or test context) — nothing is listening anyway.
  }
  const sync = import('./db-crypto-bridge.js')
    .then((bridge) => bridge.syncDbCryptoState())
    .catch((err) => {
      console.error('[crypto-store] Failed to sync DB crypto state:', err);
    });
  return Promise.race([
    sync,
    new Promise((resolve) => setTimeout(resolve, NOTIFY_BRIDGE_TIMEOUT_MS)),
  ]);
}

/**
 * Load and initialize libsodium-wrappers.
 * Cached after first call.
 */
async function getSodium() {
  if (_sodium) return _sodium;
  const mod = await import('libsodium-wrappers');
  const sodium = mod.default || mod;
  await sodium.ready;
  _sodium = sodium;
  return sodium;
}

/**
 * Check whether the crypto vault has been set up (i.e. the user has
 * configured a PIN or passkey at least once).
 */
function isVaultConfigured() {
  try {
    const raw = localStorage.getItem(VAULT_KEY);
    if (!raw) return false;
    const vault = JSON.parse(raw);
    return Boolean(vault && vault.encryptedDek);
  } catch {
    return false;
  }
}

/**
 * Check whether app lock is enabled in user preferences.
 */
function isLockEnabled() {
  try {
    const raw = localStorage.getItem(LOCK_PREFS_KEY);
    if (!raw) return false;
    const prefs = JSON.parse(raw);
    return prefs.enabled === true;
  } catch {
    return false;
  }
}

/**
 * Get lock preferences (timeout, lock-on-minimize, etc.)
 */
function getLockPrefs() {
  try {
    const raw = localStorage.getItem(LOCK_PREFS_KEY);
    if (!raw) {
      return {
        enabled: false,
        timeoutMs: 5 * 60 * 1000, // default 5 minutes
        lockOnMinimize: false,
        pinLength: 6,
        hasPasskey: false,
      };
    }
    return JSON.parse(raw);
  } catch {
    return {
      enabled: false,
      timeoutMs: 5 * 60 * 1000,
      lockOnMinimize: false,
      pinLength: 6,
      hasPasskey: false,
    };
  }
}

/**
 * Save lock preferences.
 */
function setLockPrefs(prefs) {
  try {
    localStorage.setItem(LOCK_PREFS_KEY, JSON.stringify(prefs));
  } catch (err) {
    console.error('[crypto-store] Failed to save lock prefs:', err);
  }
  // Nudge mounted views to re-read lock state. isLockEnabled() and
  // isVaultConfigured() are plain localStorage reads with no reactive backing,
  // and routes are hidden with display:none rather than unmounted, so a view
  // can outlive several preference changes without ever re-evaluating them.
  // disableLock() also routes through here, so this covers enable and disable.
  try {
    globalThis.dispatchEvent?.(new CustomEvent('fe:lock-state-changed'));
  } catch {
    // No DOM (worker or test context) — nothing is listening anyway.
  }
}

// =========================================================================
// Key Derivation
// =========================================================================

/**
 * Derive a 256-bit Key Encryption Key from a PIN using Argon2id.
 *
 * @param {string} pin - The user's PIN
 * @param {Uint8Array} salt - 16-byte salt (stored in the vault)
 * @returns {Promise<Uint8Array>} 32-byte KEK
 */
// Argon2id salt length, re-exported for existing callers.
const ARGON2_SALT_BYTES = ARGON2_SALT_BYTES_SHARED;

async function deriveKekFromPin(pin, salt) {
  if (!pin || typeof pin !== 'string') {
    throw new Error('PIN is required');
  }
  // Shared with the QR pairing-code wrap so the app has ONE Argon2id cost
  // profile, by construction rather than by keeping two copies in sync.
  return deriveArgon2Key(pin, salt, 32 /* crypto_secretbox_KEYBYTES */);
}

/**
 * Derive a 256-bit KEK from a WebAuthn PRF output.
 *
 * The PRF extension returns a raw secret; we feed it through HKDF
 * (implemented via crypto_generichash / BLAKE2b) to produce a
 * fixed-length key.
 *
 * @param {Uint8Array} prfOutput - Raw PRF secret from WebAuthn
 * @returns {Promise<Uint8Array>} 32-byte KEK
 */
async function deriveKekFromPrf(prfOutput) {
  const sodium = await getSodium();
  if (!prfOutput || prfOutput.length < 16) {
    throw new Error('PRF output too short');
  }
  // BLAKE2b-256 keyed hash acts as a KDF
  return sodium.crypto_generichash(
    sodium.crypto_secretbox_KEYBYTES,
    prfOutput,
    // Use a fixed context string as the key for domain separation
    sodium.from_string('ForwardEmail-CryptoStore-KEK-v1'),
  );
}

// =========================================================================
// Vault Management
// =========================================================================

/**
 * Create a new vault: generate a random DEK, encrypt it with the KEK,
 * and store the result in localStorage.
 *
 * @param {Uint8Array} kek - 32-byte Key Encryption Key
 * @returns {Promise<void>}
 */
async function createVault(kek) {
  const sodium = await getSodium();

  // Generate random DEK
  const dek = sodium.crypto_secretbox_keygen();

  // Encrypt DEK with KEK
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const encryptedDek = sodium.crypto_secretbox_easy(dek, nonce, kek);

  // Generate a new salt for future PIN derivations
  const salt = sodium.randombytes_buf(ARGON2_SALT_BYTES);

  const vault = {
    encryptedDek: sodium.to_base64(encryptedDek),
    nonce: sodium.to_base64(nonce),
    salt: sodium.to_base64(salt),
    version: 1,
    createdAt: Date.now(),
  };

  localStorage.setItem(VAULT_KEY, JSON.stringify(vault));

  // Hold DEK in memory
  _dek = dek;
  _enabled = true;
  _initialized = true;
  try {
    sessionStorage.setItem(SESSION_UNLOCKED_KEY, '1');
  } catch {
    // ignore
  }
  stashSessionDek();
}

/**
 * Open an existing vault by decrypting the DEK with the provided KEK.
 *
 * @param {Uint8Array} kek - 32-byte Key Encryption Key
 * @returns {Promise<boolean>} true if unlock succeeded
 */
async function openVault(kek) {
  const sodium = await getSodium();
  const raw = localStorage.getItem(VAULT_KEY);
  if (!raw) throw new Error('No vault found');

  const vault = JSON.parse(raw);
  if (!vault.encryptedDek || !vault.nonce) {
    throw new Error('Corrupt vault');
  }

  const encryptedDek = sodium.from_base64(vault.encryptedDek);
  const nonce = sodium.from_base64(vault.nonce);

  try {
    const dek = sodium.crypto_secretbox_open_easy(encryptedDek, nonce, kek);
    _dek = dek;
    _enabled = true;
    _initialized = true;
    // Mark this tab session as unlocked so in-app page reloads
    // don't re-prompt (cleared on tab close by sessionStorage).
    try {
      sessionStorage.setItem(SESSION_UNLOCKED_KEY, '1');
    } catch {
      // ignore
    }
    stashSessionDek();
    // Restore decrypted credentials to sessionStorage so Local.get()
    // returns plaintext values for auth headers.
    restoreSessionCredentials();
    // Sweep any sensitive values that were written in plaintext while locked
    // (e.g. a token refresh).
    encryptExistingLocalStorage().catch(() => {});
    // Hand the key to the DB engine BEFORE reporting the unlock as done.
    // Fire-and-forget here let the mailbox read IndexedDB ahead of the key
    // push, so sealed messages rendered as empty rows (no subject or sender)
    // until a refresh.
    await notifyDbCryptoBridge();
    return true;
  } catch {
    // Wrong PIN / passkey — decryption failed
    return false;
  }
}

/**
 * Get the salt stored in the vault (needed for PIN derivation).
 */
function getVaultSalt() {
  try {
    const raw = localStorage.getItem(VAULT_KEY);
    if (!raw) return null;
    const vault = JSON.parse(raw);
    if (!vault.salt) return null;
    // Lazy-load sodium for from_base64
    // Since this is sync and sodium may not be loaded yet, return the base64
    return vault.salt;
  } catch {
    return null;
  }
}

/**
 * Get the vault salt as a Uint8Array (async, loads sodium if needed).
 */
async function getVaultSaltBytes() {
  const sodium = await getSodium();
  const b64 = getVaultSalt();
  if (!b64) return null;
  return sodium.from_base64(b64);
}

/**
 * Lock the app: wipe the DEK from memory.
 */
function lock() {
  if (_dek) {
    // Best-effort memory wipe
    try {
      _dek.fill(0);
    } catch {
      // Uint8Array.fill may throw in some edge cases
    }
    _dek = null;
  }
  clearSessionDek();
  // Clear session unlock flag so the next page load shows the lock screen
  try {
    sessionStorage.removeItem(SESSION_UNLOCKED_KEY);
  } catch {
    // ignore
  }
  // Drop the engine's key so sensitive writes fail closed while locked.
  notifyDbCryptoBridge();
  // The mail engine holds the passwords of accounts on custom servers, and
  // open connections signed in with them. Whoever owns it lets go of both.
  try {
    globalThis.dispatchEvent?.(new CustomEvent('fe:vault-locked'));
  } catch {
    // No window (a worker, a test).
  }
}

/**
 * Check if the store is currently unlocked (DEK in memory).
 */
function isUnlocked() {
  return _dek !== null && _enabled;
}

/** Whether the key that reveals App Lock values is in memory. */
function hasDataKey() {
  return _dek !== null;
}

/**
 * Whether the vault is holding everything shut: app lock is on, a vault exists,
 * and the DEK is not in memory.
 *
 * This is the state in which no credential can be read back. The plaintext
 * copies live in sessionStorage, which the OS drops when it reclaims a
 * backgrounded webview, and the localStorage copies are ciphertext until the
 * DEK returns. Callers must treat a null read during this window as "unknown",
 * never as "signed out" — the difference is what keeps a sleeping phone from
 * looking like a sign-out.
 */
function isVaultLocked() {
  return isLockEnabled() && isVaultConfigured() && !isUnlocked();
}

/**
 * Check if this tab session was previously unlocked (survives page reloads
 * within the same tab but cleared on tab close).  Used by bootstrap to
 * avoid re-prompting the lock screen on SPA-style page reloads where the
 * in-memory DEK is lost but the user already authenticated.
 */
function wasUnlockedThisSession() {
  try {
    return sessionStorage.getItem(SESSION_UNLOCKED_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Check if encryption is enabled and initialized.
 */
function isEnabled() {
  return _enabled && _initialized;
}

/**
 * Restore the DEK from the same-tab session stash after a page reload.
 * Companion to wasUnlockedThisSession(): that flag suppresses the lock
 * screen on SPA-style reloads, so the DEK must survive them too or the
 * encrypted cache would be unreadable behind no lock screen.
 *
 * @returns {Promise<boolean>} true if the DEK is available afterwards
 */
async function restoreSessionDek() {
  if (_dek) return true;
  if (!isVaultConfigured() || !wasUnlockedThisSession()) return false;
  let stashed = null;
  try {
    stashed = sessionStorage.getItem(SESSION_DEK_KEY);
  } catch {
    return false;
  }
  if (!stashed) return false;
  try {
    const sodium = await getSodium();
    _dek = sodium.from_base64(stashed);
    _enabled = true;
    _initialized = true;
    restoreSessionCredentials();
    // Awaited so the engine has the key before bootstrap continues into the
    // first mailbox load (see openVault).
    await notifyDbCryptoBridge();
    return true;
  } catch (err) {
    console.error('[crypto-store] Failed to restore session DEK:', err);
    return false;
  }
}

// Domain separation for the key handed to the DB engine: the raw DEK is used
// with libsodium secretbox (localStorage values); the engine uses WebCrypto
// AES-GCM. Never share one key across two algorithms.
const IDB_SUBKEY_CONTEXT = 'ForwardEmail-CryptoStore-IDB-AESGCM-v1';

/**
 * Derive the 32-byte subkey the DB engine uses for at-rest AES-GCM.
 * Returns null while locked.
 *
 * @returns {Promise<Uint8Array|null>}
 */
async function getIdbCryptoMaterial() {
  if (!_dek) return null;
  const sodium = await getSodium();
  return sodium.crypto_generichash(
    sodium.crypto_secretbox_KEYBYTES,
    _dek,
    new TextEncoder().encode(IDB_SUBKEY_CONTEXT),
  );
}

/**
 * The IDB subkey as standard base64, for handing to the desktop compose
 * window with compose:init (compose-main.ts decodes it with atob and passes
 * it to setExternalIdbKey). Returns undefined unless App Lock is on and this
 * window is unlocked, so nothing is sent when there is no key to share.
 *
 * @returns {Promise<string|undefined>}
 */
async function getIdbKeyForComposeWindow() {
  if (!isLockEnabled() || !isVaultConfigured() || !isUnlocked()) return undefined;
  const rawKey = await getIdbCryptoMaterial();
  if (!rawKey) return undefined;
  let binary = '';
  for (const byte of rawKey) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// =========================================================================
// Setup Flows
// =========================================================================

/**
 * Set up app lock with a PIN.
 * Creates the vault and encrypts the DEK.
 *
 * @param {string} pin - User's chosen PIN
 * @returns {Promise<void>}
 */
async function setupWithPin(pin) {
  const sodium = await getSodium();
  const salt = sodium.randombytes_buf(ARGON2_SALT_BYTES);

  // Temporarily store salt for createVault
  const tempVault = {
    salt: sodium.to_base64(salt),
    version: 1,
    createdAt: Date.now(),
  };
  localStorage.setItem(VAULT_KEY, JSON.stringify(tempVault));

  const kek = await deriveKekFromPin(pin, salt);
  await createVault(kek);

  // Re-encrypt the vault with the correct salt
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const encryptedDek = sodium.crypto_secretbox_easy(_dek, nonce, kek);

  const vault = {
    encryptedDek: sodium.to_base64(encryptedDek),
    nonce: sodium.to_base64(nonce),
    salt: sodium.to_base64(salt),
    version: 1,
    createdAt: Date.now(),
  };
  localStorage.setItem(VAULT_KEY, JSON.stringify(vault));

  // Encrypt existing sensitive localStorage values
  await encryptExistingLocalStorage();

  // Seal the existing IndexedDB cache in the background (new writes are
  // sealed transparently once the bridge pushes the key).
  import('./db-crypto-bridge.js')
    .then((bridge) => bridge.encryptAllIdbData())
    .catch((err) => console.error('[crypto-store] IDB encryption sweep failed:', err));
}

/**
 * Set up or add passkey unlock (WebAuthn PRF).
 *
 * If a vault already exists and is unlocked (DEK in memory), the existing
 * DEK is re-wrapped with the passkey-derived KEK and stored as a second
 * envelope (`passkeyEncryptedDek`) alongside the PIN envelope. This
 * allows both PIN and passkey to unlock the same underlying DEK.
 *
 * If no vault exists yet, a fresh vault is created (passkey-only mode).
 *
 * @param {Uint8Array} prfOutput - PRF secret from WebAuthn authentication
 * @returns {Promise<void>}
 */
async function setupWithPasskey(prfOutput) {
  const sodium = await getSodium();
  const kek = await deriveKekFromPrf(prfOutput);

  if (_dek && isVaultConfigured()) {
    // Vault already exists and is unlocked — add passkey as additional unlock
    const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
    const encryptedDek = sodium.crypto_secretbox_easy(_dek, nonce, kek);

    const raw = localStorage.getItem(VAULT_KEY);
    const vault = JSON.parse(raw);
    vault.passkeyEncryptedDek = sodium.to_base64(encryptedDek);
    vault.passkeyNonce = sodium.to_base64(nonce);
    localStorage.setItem(VAULT_KEY, JSON.stringify(vault));
  } else {
    // No vault yet — create one from scratch with passkey
    await createVault(kek);
    await encryptExistingLocalStorage();
    import('./db-crypto-bridge.js')
      .then((bridge) => bridge.encryptAllIdbData())
      .catch((err) => console.error('[crypto-store] IDB encryption sweep failed:', err));
  }
}

/**
 * Unlock with PIN.
 *
 * @param {string} pin - User's PIN
 * @returns {Promise<boolean>} true if unlock succeeded
 */
async function unlockWithPin(pin) {
  const salt = await getVaultSaltBytes();
  if (!salt) throw new Error('No vault salt found');
  const kek = await deriveKekFromPin(pin, salt);
  return openVault(kek);
}

/**
 * Unlock with passkey PRF output.
 *
 * Checks for a passkey-specific envelope (`passkeyEncryptedDek`) first.
 * Falls back to the main envelope for passkey-only vaults.
 *
 * @param {Uint8Array} prfOutput - PRF secret from WebAuthn authentication
 * @returns {Promise<boolean>} true if unlock succeeded
 */
async function unlockWithPasskey(prfOutput) {
  const sodium = await getSodium();
  const kek = await deriveKekFromPrf(prfOutput);

  const raw = localStorage.getItem(VAULT_KEY);
  if (!raw) throw new Error('No vault found');
  const vault = JSON.parse(raw);

  // Try passkey-specific envelope first (dual-unlock vault)
  if (vault.passkeyEncryptedDek && vault.passkeyNonce) {
    try {
      const encDek = sodium.from_base64(vault.passkeyEncryptedDek);
      const nonce = sodium.from_base64(vault.passkeyNonce);
      const dek = sodium.crypto_secretbox_open_easy(encDek, nonce, kek);
      if (dek) {
        _dek = dek;
        _enabled = true;
        _initialized = true;
        // Mark session as unlocked (parity with openVault)
        try {
          sessionStorage.setItem(SESSION_UNLOCKED_KEY, '1');
        } catch {
          // ignore
        }
        stashSessionDek();
        // Restore decrypted credentials to sessionStorage so Local.get()
        // returns plaintext values for auth headers.
        restoreSessionCredentials();
        encryptExistingLocalStorage().catch(() => {});
        // Awaited so the engine has the key before the unlock resolves and
        // the mailbox starts reading IndexedDB (see openVault).
        await notifyDbCryptoBridge();
        return true;
      }
    } catch {
      // Decryption failed — wrong PRF or corrupted envelope
      return false;
    }
  }

  // Fallback: try the main envelope (passkey-only vault without separate envelope)
  return openVault(kek);
}

/**
 * Change the PIN (re-encrypt the DEK with a new KEK).
 *
 * @param {string} oldPin - Current PIN
 * @param {string} newPin - New PIN
 * @returns {Promise<boolean>} true if change succeeded
 */
async function changePin(oldPin, newPin) {
  const sodium = await getSodium();

  // Verify old PIN
  const oldSalt = await getVaultSaltBytes();
  if (!oldSalt) throw new Error('No vault found');
  const oldKek = await deriveKekFromPin(oldPin, oldSalt);
  const unlocked = await openVault(oldKek);
  if (!unlocked) return false;

  // Re-encrypt with new PIN
  const newSalt = sodium.randombytes_buf(ARGON2_SALT_BYTES);
  const newKek = await deriveKekFromPin(newPin, newSalt);
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const encryptedDek = sodium.crypto_secretbox_easy(_dek, nonce, newKek);

  // The DEK stays the same, so a passkey's own envelope is kept with it.
  const vault = {
    ...JSON.parse(localStorage.getItem(VAULT_KEY)),
    encryptedDek: sodium.to_base64(encryptedDek),
    nonce: sodium.to_base64(nonce),
    salt: sodium.to_base64(newSalt),
    version: 1,
    createdAt: Date.now(),
  };
  localStorage.setItem(VAULT_KEY, JSON.stringify(vault));
  return true;
}

/**
 * Remove the passkey envelope from the vault without affecting PIN unlock.
 * Called when the user removes their passkey from settings.
 */
function removePasskeyEnvelope() {
  try {
    const raw = localStorage.getItem(VAULT_KEY);
    if (!raw) return;
    const vault = JSON.parse(raw);
    delete vault.passkeyEncryptedDek;
    delete vault.passkeyNonce;
    localStorage.setItem(VAULT_KEY, JSON.stringify(vault));
  } catch {
    // ignore
  }
}

/**
 * Disable app lock entirely. Decrypts all data and removes the vault.
 *
 * @returns {Promise<void>}
 */
async function disableLock() {
  // A page reload can leave the session "unlocked" with the in-memory DEK
  // gone. Recover it before deciding whether we can decrypt, so we don't
  // orphan the sealed cache.
  if (!_dek) {
    try {
      await restoreSessionDek();
    } catch {
      // fall through — handled below
    }
  }

  const bridge = await import('./db-crypto-bridge.js');

  if (_dek) {
    // We have the key: unwrap the IndexedDB cache FIRST, since the DEK is
    // wiped below. If the sweep throws, decryptAllIdbData has already restored
    // the live crypto config, so we abort here WITHOUT removing the vault —
    // the encrypted data stays recoverable and the user can retry.
    await bridge.decryptAllIdbData();
    await decryptExistingLocalStorage();
  } else {
    // No key: the sealed cache is unreadable and can't be decrypted. Clear it
    // (it re-syncs from the server) and drop the engine's fail-closed flag so
    // writes stop throwing DbLockedError.
    await bridge.abandonEncryptedCache();
  }

  localStorage.removeItem(VAULT_KEY);
  lock();
  _enabled = false;
  _initialized = false;
  setLockPrefs({ ...getLockPrefs(), enabled: false });
  await notifyDbCryptoBridge();
}

// =========================================================================
// Data Encryption / Decryption
// =========================================================================

/**
 * Encrypt a value using the DEK.
 * Returns a base64 string prefixed with ENCRYPTED_PREFIX.
 *
 * @param {*} value - Any JSON-serializable value
 * @returns {string} Encrypted string
 */
function encryptValue(value) {
  if (!_dek) throw new Error('Store is locked');
  if (value === null || value === undefined) return value;

  const sodium = _sodium;
  if (!sodium) throw new Error('Sodium not initialized');

  const plaintext = typeof value === 'string' ? value : JSON.stringify(value);
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const ciphertext = sodium.crypto_secretbox_easy(sodium.from_string(plaintext), nonce, _dek);

  // Pack nonce + ciphertext and base64-encode
  const packed = new Uint8Array(nonce.length + ciphertext.length);
  packed.set(nonce, 0);
  packed.set(ciphertext, nonce.length);

  return ENCRYPTED_PREFIX + sodium.to_base64(packed);
}

/**
 * Decrypt a value that was encrypted with encryptValue.
 *
 * @param {string} encrypted - Encrypted string (with ENCRYPTED_PREFIX)
 * @returns {*} Decrypted value (parsed from JSON if applicable)
 */
function decryptValue(encrypted) {
  if (!_dek) throw new Error('Store is locked');
  if (encrypted === null || encrypted === undefined) return encrypted;
  if (typeof encrypted !== 'string') return encrypted;
  if (!encrypted.startsWith(ENCRYPTED_PREFIX)) return encrypted;

  const sodium = _sodium;
  if (!sodium) throw new Error('Sodium not initialized');

  const b64 = encrypted.slice(ENCRYPTED_PREFIX.length);
  const packed = sodium.from_base64(b64);

  const nonceLen = sodium.crypto_secretbox_NONCEBYTES;
  if (packed.length < nonceLen + 1) {
    throw new Error('Encrypted data too short');
  }

  const nonce = packed.slice(0, nonceLen);
  const ciphertext = packed.slice(nonceLen);

  const plaintext = sodium.to_string(sodium.crypto_secretbox_open_easy(ciphertext, nonce, _dek));

  // Try to parse as JSON; if it fails, return the raw string
  try {
    return JSON.parse(plaintext);
  } catch {
    return plaintext;
  }
}

/**
 * Check if a value is encrypted.
 */
function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX);
}

// =========================================================================
// IndexedDB Record Encryption
// =========================================================================

/**
 * Encrypt non-indexed fields of a database record.
 *
 * @param {string} table - Table name
 * @param {Object} record - The record to encrypt
 * @returns {Object} Record with sensitive fields encrypted
 */
function encryptRecord(table, record) {
  if (!_enabled || !_dek || !record) return record;

  const indexFields = INDEX_FIELDS_BY_TABLE[table];
  if (!indexFields) return record; // Unknown table, don't encrypt

  const encrypted = {};
  for (const [key, value] of Object.entries(record)) {
    if (indexFields.has(key) || value === null || value === undefined) {
      encrypted[key] = value;
    } else {
      encrypted[key] = encryptValue(value);
    }
  }
  return encrypted;
}

/**
 * Decrypt non-indexed fields of a database record.
 *
 * @param {string} table - Table name
 * @param {Object} record - The record to decrypt
 * @returns {Object} Record with sensitive fields decrypted
 */
function decryptRecord(table, record) {
  if (!_enabled || !_dek || !record) return record;

  const indexFields = INDEX_FIELDS_BY_TABLE[table];
  if (!indexFields) return record;

  const decrypted = {};
  for (const [key, value] of Object.entries(record)) {
    if (indexFields.has(key) || !isEncrypted(value)) {
      decrypted[key] = value;
    } else {
      try {
        decrypted[key] = decryptValue(value);
      } catch (err) {
        console.error(`[crypto-store] Failed to decrypt field ${table}.${key}:`, err);
        decrypted[key] = value; // Return encrypted value on failure
      }
    }
  }
  return decrypted;
}

/**
 * Encrypt an array of records.
 */
function encryptRecords(table, records) {
  if (!_enabled || !_dek || !Array.isArray(records)) return records;
  return records.map((r) => encryptRecord(table, r));
}

/**
 * Decrypt an array of records.
 */
function decryptRecords(table, records) {
  if (!_enabled || !_dek || !Array.isArray(records)) return records;
  return records.map((r) => decryptRecord(table, r));
}

// =========================================================================
// localStorage Encryption
// =========================================================================

/**
 * Encrypt all existing sensitive localStorage values.
 * Called once during setup.
 */
async function encryptExistingLocalStorage() {
  if (!_dek) return;
  const prefix = 'webmail_';
  for (let i = 0; i < localStorage.length; i++) {
    const fullKey = localStorage.key(i);
    if (!fullKey || !fullKey.startsWith(prefix)) continue;
    const key = fullKey.slice(prefix.length);
    if (!isSensitiveLocalKey(key)) continue;

    // A value sealed with the device key (device-seal.ts) is opened first,
    // so the vault encrypts the plaintext, not the sealed copy.
    const value = unsealFromDevice(localStorage.getItem(fullKey));
    if (value && !isEncrypted(value)) {
      try {
        localStorage.setItem(fullKey, encryptValue(value));
      } catch (err) {
        console.error(`[crypto-store] Failed to encrypt localStorage key ${key}:`, err);
      }
    }
  }
}

/**
 * Decrypt all sensitive localStorage values back to plaintext.
 * Called when disabling lock.
 */
async function decryptExistingLocalStorage() {
  if (!_dek) return;
  const prefix = 'webmail_';
  // Listed first: removing a value below shifts the index of the ones after it.
  const fullKeys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
  for (const fullKey of fullKeys) {
    if (!fullKey || !fullKey.startsWith(prefix)) continue;
    const key = fullKey.slice(prefix.length);
    if (!isSensitiveLocalKey(key)) continue;

    const value = localStorage.getItem(fullKey);
    if (value && isEncrypted(value)) {
      try {
        const decrypted = decryptValue(value);
        // Back to how values are kept without App Lock: sealed with the
        // device key where there is one, plaintext otherwise.
        localStorage.setItem(
          fullKey,
          sealForDevice(typeof decrypted === 'string' ? decrypted : JSON.stringify(decrypted)),
        );
      } catch (err) {
        console.error(`[crypto-store] Failed to decrypt localStorage key ${key}:`, err);
        // Remove undecryptable values — they were encrypted with a different
        // DEK (e.g., after a PIN change) and will never be recoverable.
        // Leaving them as encrypted blobs would cause persistent errors.
        localStorage.removeItem(fullKey);
      }
    }
  }
}

/**
 * Read a sensitive localStorage value, decrypting if necessary.
 */
function readSensitiveLocal(key) {
  const prefix = 'webmail_';
  const value = localStorage.getItem(`${prefix}${key}`);
  if (!value) return value;
  if (isEncrypted(value) && _dek) {
    try {
      return decryptValue(value);
    } catch {
      return null; // Cannot decrypt — locked or wrong key
    }
  }
  return value;
}

/**
 * Write a sensitive localStorage value, encrypting if lock is enabled.
 */
function writeSensitiveLocal(key, value) {
  const prefix = 'webmail_';
  if (_enabled && _dek && isSensitiveLocalKey(key)) {
    localStorage.setItem(`${prefix}${key}`, encryptValue(value));
  } else {
    localStorage.setItem(`${prefix}${key}`, value);
  }
}

/**
 * Return the value that should be persisted to localStorage for `key`:
 * encrypted when the vault is unlocked and the key is sensitive, otherwise
 * the value unchanged. Used by storage.js Local.set so every credential
 * write stays protected, not just the one-time setup snapshot.
 */
function protectLocalValue(key, value) {
  if (typeof value !== 'string') return value;
  if (!_enabled || !_dek || !_sodium || !isSensitiveLocalKey(key)) return value;
  try {
    return encryptValue(value);
  } catch (err) {
    // Availability over strictness for credentials: a failed encrypt must
    // not log the user out on next launch. The next unlock sweep retries.
    console.error(`[crypto-store] Failed to encrypt local value for ${key}:`, err);
    return value;
  }
}

/**
 * Reverse of protectLocalValue for reads: decrypt an encrypted localStorage
 * value back to its plaintext string form. Returns null when the value is
 * encrypted but the vault is locked (callers treat it as missing).
 */
function revealLocalValue(value) {
  if (typeof value !== 'string' || !isEncrypted(value)) return value;
  if (!_dek) return null;
  try {
    const decrypted = decryptValue(value);
    return typeof decrypted === 'string' ? decrypted : JSON.stringify(decrypted);
  } catch {
    return null;
  }
}

// Tab-scoped keys mirrored from localStorage into sessionStorage. `email`
// goes last so the ownership check runs against the tab's current account.
const SESSION_COPY_KEYS = ['alias_auth', 'api_key', 'authToken', 'email'];
const SESSION_CREDENTIAL_KEYS = new Set(['alias_auth', 'api_key', 'authToken']);

/**
 * Without App Lock, credentials sit in localStorage as plaintext. Give this
 * tab a session copy of any tab-scoped key it is missing, since the browser
 * can drop sessionStorage (memory pressure, crash recovery) and Local.get()
 * would then come up empty. Credentials are only copied when they belong to
 * the account this tab is signed in to (see localCredentialsBelongToTab).
 */
function copyPlainCredentialsToSession() {
  const prefix = 'webmail_';
  const mayAdoptCredentials = localCredentialsBelongToTab();
  for (const key of SESSION_COPY_KEYS) {
    if (SESSION_CREDENTIAL_KEYS.has(key) && !mayAdoptCredentials) continue;
    const fullKey = `${prefix}${key}`;
    try {
      if (sessionStorage.getItem(fullKey) !== null) continue;
      const localValue = unsealFromDevice(localStorage.getItem(fullKey));
      if (localValue && !isEncrypted(localValue)) {
        sessionStorage.setItem(fullKey, localValue);
      }
    } catch {
      // Storage may be unavailable
    }
  }
}

/**
 * After unlocking the vault, restore decrypted tab-scoped credentials
 * (alias_auth, api_key, authToken) into sessionStorage so that
 * Local.get() — which checks sessionStorage first — returns plaintext.
 *
 * Without this, Local.get() falls through to encrypted localStorage values
 * on fresh sessions and sends garbage auth headers (→ 401).
 */
function restoreSessionCredentials() {
  if (!_dek) return;
  // localStorage holds the credentials of whichever persistent account was
  // activated last, in any tab. When this tab is signed in to a different
  // account, leave its session copies alone. That includes `email`: the
  // decrypt branch below overwrites it, which would move the tab to the other
  // account while it still holds its own credentials. A tab with no email of
  // its own always passes this check, so a missing email is still restored.
  if (!localCredentialsBelongToTab()) return;
  const prefix = 'webmail_';
  for (const key of SESSION_COPY_KEYS) {
    const fullKey = `${prefix}${key}`;
    const localValue = localStorage.getItem(fullKey);
    if (!localValue) continue;

    if (isEncrypted(localValue)) {
      // Decrypt and write plaintext to sessionStorage
      try {
        const decrypted = decryptValue(localValue);
        const plain = typeof decrypted === 'string' ? decrypted : JSON.stringify(decrypted);
        sessionStorage.setItem(fullKey, plain);
      } catch {
        // Cannot decrypt — ignore, auth will fail gracefully
      }
    } else {
      // localStorage has plaintext (lock was never enabled, or was disabled).
      // Ensure sessionStorage also has it — the browser may have cleared
      // sessionStorage (memory pressure, crash recovery) while the tab was
      // in the background, leaving Local.get() with no session copy.
      try {
        const existing = sessionStorage.getItem(fullKey);
        const plain = unsealFromDevice(localValue);
        if (existing === null && plain !== null) {
          sessionStorage.setItem(fullKey, plain);
        }
      } catch {
        // ignore
      }
    }
  }
}

// =========================================================================
// Re-encryption (for migrating existing unencrypted data)
// =========================================================================

/**
 * Re-encrypt all existing IndexedDB data.
 * This is called after initial setup to encrypt data that was previously
 * stored in plaintext. It must be called from the db worker context
 * or via a message to the db worker.
 *
 * Returns a function that the db worker can call for each table.
 */
function createReEncryptor() {
  if (!_enabled || !_dek) {
    return null;
  }

  return {
    shouldEncrypt: (table, record) => {
      if (!record) return false;
      const indexFields = INDEX_FIELDS_BY_TABLE[table];
      if (!indexFields) return false;
      // Check if any non-index field is not yet encrypted
      for (const [key, value] of Object.entries(record)) {
        if (!indexFields.has(key) && value !== null && value !== undefined && !isEncrypted(value)) {
          return true;
        }
      }
      return false;
    },
    encrypt: (table, record) => encryptRecord(table, record),
  };
}

// =========================================================================
// Exports
// =========================================================================

export {
  // Initialization & status
  isVaultConfigured,
  isLockEnabled,
  isUnlocked,
  isVaultLocked,
  wasUnlockedThisSession,
  isEnabled,
  getSodium,

  // Lock preferences
  getLockPrefs,
  setLockPrefs,

  // Setup flows
  setupWithPin,
  setupWithPasskey,

  // Unlock flows
  unlockWithPin,
  unlockWithPasskey,

  // Lock & key management
  lock,
  changePin,
  disableLock,
  removePasskeyEnvelope,

  // Vault info
  getVaultSalt,
  getVaultSaltBytes,

  // Data encryption (for db worker integration)
  encryptRecord,
  decryptRecord,
  encryptRecords,
  decryptRecords,
  encryptValue,
  decryptValue,
  isEncrypted,

  // localStorage encryption
  readSensitiveLocal,
  writeSensitiveLocal,
  isSensitiveLocalKey,
  restoreSessionCredentials,
  copyPlainCredentialsToSession,
  protectLocalValue,
  revealLocalValue,
  hasDataKey,

  // Session continuity + DB engine key material
  restoreSessionDek,
  getIdbCryptoMaterial,
  getIdbKeyForComposeWindow,

  // Re-encryption
  createReEncryptor,

  // Key derivation (exposed for passkey-auth module)
  deriveKekFromPin,
  deriveKekFromPrf,
  openVault,
};
