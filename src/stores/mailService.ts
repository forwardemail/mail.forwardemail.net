import { getMailBackend, requireMailBackend } from '../backends';
import { ImapBackend } from '../backends/imap';
import Dexie from 'dexie';
import { db } from '../utils/db.js';
import { filterDownloadableAttachments } from '../utils/attachment-flags';
import { Local } from '../utils/storage.js';
import { i18n } from '../utils/i18n';
import {
  sanitizeHtml,
  remoteImagesBlockedByDefault,
  restoreBlockedImages,
} from '../utils/sanitize.js';
import { isTrustedImageSender } from '../utils/remote-image-trust';
import { formatFriendlyDate } from '../utils/date.ts';
import { createPerfTracer, type PerfTracer } from '../utils/perf-logger.ts';
import { createPgpModal } from '../utils/pgp-key-prompt.ts';
import {
  copyPgpKey,
  otherAccountsPgpKeys,
  readPgpPassphrases,
  type AccountPgpKey,
} from '../utils/pgp-local';
import { navigateInApp } from '../utils/app-navigate';
import { abortIfNeeded, getMessageApiId } from '../utils/sync-helpers.ts';
import {
  sendSyncRequest,
  refreshSyncWorkerPgpKeys,
  requestPgpDecryption,
  describePgpKeys,
  unlockPgpKey,
  requestParsing,
} from '../utils/sync-worker-client.js';
import {
  bufferToDataUrl,
  applyInlineAttachments,
  extractTextContent,
} from '../utils/mime-utils.js';
import { getCachedAttachmentBlob, cacheAttachmentBlob } from '../utils/attachment-cache.js';
import { isTauri } from '../utils/platform.js';
import {
  decryptWithSystemGpg,
  pinRetriesText,
  systemGpgEnabled,
  type AskPin,
} from '../utils/pgp-system-gpg';
import { isMemoryConstrained } from '../utils/memory-profile';
import { pgpPlaintextMayPersist } from '../utils/pgp-plaintext-policy';
import {
  clearSessionDecrypts,
  getSessionDecrypt,
  setSessionDecrypt,
} from '../utils/pgp-session-cache';
import {
  apiTextPart,
  hasReadableBody,
  slimBodyMeta,
  slimCachedAttachments,
} from '../workers/sync-pure';
import type { Loose } from '../types/loose';
import type { Message, Attachment, PgpKey, PgpSignatureCheck } from '../types';
import { messages } from './messageStore';
import { writable } from 'svelte/store';
import { warn } from '../utils/logger.ts';
import { accountOfMessage, isActiveAccount } from '../utils/account-scope';
import {
  extractPgpArmor,
  isPgpEncrypted,
  sanitizeDownloadFilename,
  buildSaveDialogFilters,
  bytesFromDataUrl,
  contentToBytes,
  getPgpDismissKey,
  composeAbortSignals,
  sanitizeAttachments,
  cachedBodyForDisplay,
  cachedBodyNeedsResanitize,
} from './mail-service-helpers';
import { decryptedSource } from './mailbox-actions-helpers';

/** Delivered with a body: the sender's own plain-text part, when it has one. */
export interface BodyExtras {
  textPart?: string;
  /** The cached raw message, for a body cached before textPart was recorded. */
  raw?: unknown;
}

export interface MessageDetailCallbacks {
  onLoading?: (loading: boolean) => void;
  onBody?: (html: string, extras?: BodyExtras) => void;
  onAttachments?: (attachments: Attachment[]) => void;
  onError?: (error: Error) => void;
  onMeta?: (meta: unknown) => void;
  onImageStatus?: (status: ImageStatus) => void;
  onPgpStatus?: (status: PgpStatus) => void;
  perf?: PerfTracer;
  signal?: AbortSignal;
  allowPgpPrompt?: boolean;
  /**
   * The sender's plain-text part of a body cached before it was recorded,
   * found in the cached raw message after the body was delivered. Pass it
   * only when the reader may show that part (a plain-text message format).
   */
  onTextPart?: (textPart: string) => void;
}

export interface ImageStatus {
  hasBlockedImages: boolean;
  trackingPixelCount: number;
  blockedRemoteImageCount: number;
}

export interface PgpStatus {
  locked: boolean;
  /** Some way to decrypt is set up (a saved key, or a YubiKey via gpg): offer Retry, not Add PGP Key. */
  hasKeys?: boolean;
  /** Message was PGP-encrypted and successfully decrypted. */
  encrypted?: boolean;
  /** Signature packets present (see `signature` for whether they checked out). */
  signed?: boolean;
  /** Result of checking the signatures against the keys the user holds. */
  signature?: PgpSignatureCheck | null;
  /** Protected-headers subject from the decrypted inner MIME. */
  subject?: string;
}

interface PgpContext {
  account: string;
  allowPgpPrompt: boolean;
  tracer: PerfTracer;
  message: Message;
  signal?: AbortSignal;
  onPgpStatus?: (status: PgpStatus) => void;
  onBody?: (html: string, extras?: BodyExtras) => void;
  onImageStatus?: (status: ImageStatus) => void;
  onAttachments?: (attachments: Attachment[]) => void;
  onMeta?: (meta: unknown) => void;
}

interface DecryptResult {
  success: boolean;
  body?: string;
  textContent?: string;
  textPart?: string;
  attachments?: Attachment[];
  rawBody?: string;
  reason?: string;
  message?: string;
  keyCount?: number;
  /** Protected-headers subject parsed from the decrypted inner MIME. */
  subject?: string;
  /** What decrypting gave: the inner MIME entity, or the text. */
  plaintext?: string;
  /** Signature packets present in the decrypted message. */
  signed?: boolean;
  /** What checking them against the keys the user holds found. */
  signature?: PgpSignatureCheck | null;
}

type UnlockOptions = Parameters<typeof unlockPgpKey>[0];

interface UnlockResult {
  success?: boolean;
  alreadyUnlocked?: boolean;
  needsPassphrase?: boolean;
  retryable?: boolean;
  error?: string;
}

// Fields some lists and caches put on a row beside the declared ones
type AttachmentRow = Attachment & { name?: string; href?: string };
type MessageRow = Message & { folder_path?: string };

interface PassphraseModalOptions {
  title?: string;
  description?: string;
  label?: string;
  submitLabel?: string;
  error?: string;
  allowRemember?: boolean;
}

interface PassphraseModalRef {
  open?: (
    keyName: string,
    options?: PassphraseModalOptions,
  ) => Promise<{ passphrase?: string; remember?: boolean }>;
}

interface CachedBody {
  body?: string;
  textPart?: string;
  raw?: string;
  meta?: unknown;
  attachments?: Attachment[];
  attachmentsResolved?: boolean;
  pgpLocked?: boolean;
  blockedRemoteImageCount?: number;
  trackingPixelCount?: number;
}

// Quiet debug helpers (toggle to console.* if needed)
const debugLog = (..._args: unknown[]): void => {};
const debugWarn = (..._args: unknown[]): void => {};

// Trigger file download. Inside Tauri (desktop and mobile) this goes through
// the native save dialog plus the fs plugin; the web build uses the standard
// anchor download. Mobile must not fall through to the anchor path: the
// Android WebView wry creates has no DownloadListener and WKWebView ignores
// the download attribute, so a.click() silently does nothing there.
function triggerDownload(href: string, filename: string): void {
  if (isTauri) {
    triggerDownloadTauri(href, filename).catch((err) => {
      console.warn('[mailService] Tauri save failed:', err);
      reportSaveDialogFailure(filename, err);
    });
    return;
  }
  const a = document.createElement('a');
  a.href = href;
  // (the name comes from the email: see sanitizeDownloadFilename)
  a.download = sanitizeDownloadFilename(filename);
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

// IPC payloads above this size have been observed to destabilize macOS
// WebKit (especially x64) when passed to writeFile in a single call.
// Chunked append keeps each round-trip small even when the destination is a
// user-chosen file path.
const TAURI_WRITE_CHUNK_SIZE = 256 * 1024;

// Attachments above this size skip the JS-side base64/data-URL cache and
// write straight to disk. Building a data URL of a 100 MB binary creates
// a ~133 MB string PLUS the original buffer, easily tripling the heap
// footprint — the documented OOM cause behind the macOS attachment-open
// abort() crashes (kernel triage: mach_vm_allocate_kernel failed).
const LARGE_ATTACHMENT_BYTES = 50 * 1024 * 1024;

// Write a Uint8Array straight to a user-chosen save location on Tauri,
// or trigger a Blob-based download on the web. Bypasses bufferToDataUrl
// so we never materialize a base64 representation of the attachment.
function triggerDownloadBytes(bytes: Uint8Array, filename: string, _contentType: string): void {
  if (isTauri) {
    triggerDownloadBytesTauri(bytes, filename).catch((err) => {
      console.warn('[mailService] Tauri save failed:', err);
      reportSaveDialogFailure(filename, err);
    });
    return;
  }
  try {
    const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], {
      type: _contentType || 'application/octet-stream',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = sanitizeDownloadFilename(filename);
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (err) {
    console.error('triggerDownloadBytes failed', err);
  }
}

async function triggerDownloadBytesTauri(bytes: Uint8Array, filename: string): Promise<void> {
  const { remove, writeFile } = await import('@tauri-apps/plugin-fs');
  const { saveFileDialog } = await import('../utils/download');

  const safeFilename = sanitizeDownloadFilename(filename);
  const outputPath = await saveFileDialog({
    defaultPath: safeFilename,
    filters: buildSaveDialogFilters(safeFilename),
  });
  if (!outputPath) return;

  let startedWriting = false;
  try {
    if (bytes.byteLength <= TAURI_WRITE_CHUNK_SIZE) {
      startedWriting = true;
      await writeFile(outputPath, bytes);
      return;
    }
    for (let offset = 0; offset < bytes.byteLength; offset += TAURI_WRITE_CHUNK_SIZE) {
      const chunk = bytes.subarray(
        offset,
        Math.min(offset + TAURI_WRITE_CHUNK_SIZE, bytes.byteLength),
      );
      startedWriting = true;
      await writeFile(outputPath, chunk, { append: offset > 0 });
    }
  } catch (err) {
    if (startedWriting) {
      try {
        await remove(outputPath);
      } catch (cleanupErr) {
        console.warn('[mailService] Failed to remove partial attachment:', cleanupErr);
      }
    }

    dispatchMailServiceToast(
      i18n.t('ui.messages.mailService.saveFailed', { filename: safeFilename }),
      'error',
    );
    throw markReported(err);
  }
}

async function readDownloadBytes(href: string): Promise<Uint8Array> {
  const dataBytes = bytesFromDataUrl(href);
  if (dataBytes) return dataBytes;

  const response = await fetch(href);
  if (!response.ok) {
    throw new Error(`Attachment download failed with HTTP ${response.status}`);
  }

  return new Uint8Array(await response.arrayBuffer());
}

type WriteFileFn = (
  path: string,
  data: Uint8Array,
  options?: { append?: boolean },
) => Promise<void>;

// Stream a fetch response directly to disk in fixed-size chunks. Avoids
// materializing the entire attachment in JS memory before writing — the
// previous "buffer the whole file then chunk the IPC" approach was crashing
// macOS x64 WebKit on large attachments.
async function streamFetchToFile(
  href: string,
  outputPath: string,
  writeFile: WriteFileFn,
): Promise<boolean> {
  const response = await fetch(href);
  if (!response.ok) {
    throw new Error(`Attachment download failed with HTTP ${response.status}`);
  }
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    return false;
  }

  const reader = body.getReader();
  let pending: Uint8Array | null = null;
  let totalWritten = 0;

  const flush = async (chunk: Uint8Array, isFirst: boolean) => {
    await writeFile(outputPath, chunk, { append: !isFirst });
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      let buffer: Uint8Array = pending
        ? (() => {
            const merged = new Uint8Array(pending.byteLength + value.byteLength);
            merged.set(pending, 0);
            merged.set(value, pending.byteLength);
            return merged;
          })()
        : value;
      pending = null;

      while (buffer.byteLength >= TAURI_WRITE_CHUNK_SIZE) {
        const slice = buffer.subarray(0, TAURI_WRITE_CHUNK_SIZE);
        await flush(slice, totalWritten === 0);
        totalWritten += slice.byteLength;
        buffer = buffer.subarray(TAURI_WRITE_CHUNK_SIZE);
      }

      pending = buffer.byteLength > 0 ? buffer : null;
    }

    if (pending && pending.byteLength > 0) {
      await flush(pending, totalWritten === 0);
      totalWritten += pending.byteLength;
    } else if (totalWritten === 0) {
      // Empty response — write a zero-byte file so callers see consistent state.
      await flush(new Uint8Array(0), true);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  return true;
}

function dispatchMailServiceToast(message: string, type = 'error'): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('fe:mail-service-toast', { detail: { message, type } }));
}

// The write paths already toast their own message before rethrowing. This
// covers everything before the write starts (dialog plugin missing, the
// invoke rejected by a capability, the dialog itself throwing) so a failed
// download is never silent.
function markReported(err: unknown): unknown {
  if (err && typeof err === 'object') {
    (err as { reported?: boolean }).reported = true;
    return err;
  }
  return Object.assign(new Error(String(err)), { reported: true });
}

function reportSaveDialogFailure(filename: string, err: unknown): void {
  if (err && typeof err === 'object' && (err as { reported?: boolean }).reported) return;
  dispatchMailServiceToast(
    i18n.t('ui.messages.mailService.saveLocationFailed', { filename }),
    'error',
  );
}

async function triggerDownloadTauri(href: string, filename: string): Promise<void> {
  const { remove, writeFile } = await import('@tauri-apps/plugin-fs');
  const { saveFileDialog } = await import('../utils/download');

  const safeFilename = sanitizeDownloadFilename(filename);
  const outputPath = await saveFileDialog({
    defaultPath: safeFilename,
    filters: buildSaveDialogFilters(safeFilename),
  });

  if (!outputPath) {
    return;
  }

  let startedWriting = false;

  try {
    const writeChunked: WriteFileFn = async (path, chunk, opts) => {
      startedWriting = true;
      await writeFile(path, chunk, opts);
    };

    // Prefer streaming straight from fetch → disk. Avoids holding the whole
    // attachment in memory, which has been crashing macOS x64 WebKit.
    const isHttpHref = typeof href === 'string' && /^https?:/i.test(href);
    if (isHttpHref) {
      const streamed = await streamFetchToFile(href, outputPath, writeChunked);
      if (streamed) return;
    }

    // Fallback: data URLs (and environments without ReadableStream) — decode
    // once, then write in fixed-size chunks via the IPC bridge.
    const bytes = await readDownloadBytes(href);

    if (bytes.byteLength <= TAURI_WRITE_CHUNK_SIZE) {
      await writeChunked(outputPath, bytes);
      return;
    }

    for (let offset = 0; offset < bytes.byteLength; offset += TAURI_WRITE_CHUNK_SIZE) {
      const chunk = bytes.subarray(
        offset,
        Math.min(offset + TAURI_WRITE_CHUNK_SIZE, bytes.byteLength),
      );
      await writeChunked(outputPath, chunk, { append: offset > 0 });
    }
  } catch (err) {
    if (startedWriting) {
      try {
        await remove(outputPath);
      } catch (cleanupErr) {
        console.warn('[mailService] Failed to remove partial attachment:', cleanupErr);
      }
    }

    dispatchMailServiceToast(
      i18n.t('ui.messages.mailService.saveFailed', { filename: safeFilename }),
      'error',
    );
    throw markReported(err);
  }
}

let passphraseModalRef: PassphraseModalRef | null = null;
const pendingPassphraseModalWaiters = new Set<(modal: PassphraseModalRef | null) => void>();
// By keyCacheId: two accounts can each have a key of the same name.
const passphraseCache = new Map<string, string>();
const keyCacheId = (account: string, keyName: string): string => `${account}\u0000${keyName}`;
const missingKeyModalShownByAccount = new Set<string>();

// Track in-flight message detail requests to prevent duplicate concurrent fetches
const inFlightRequests = new Map<string, Promise<unknown>>();

// There is deliberately no "same message, skip the body" debounce here. Every
// reader (the main reader, desktop tabs, the threaded view) clears its body
// before loading, so a skipped delivery left a blank body under the header.
// EmailIframe keeps one frame mounted and swaps its document in place, so
// delivering a body again only costs a re-parse.

// Account-level AbortController — aborted on account switch to cancel stale fetches
let accountAbortController: AbortController | null = null;

function getAccountSignal(): AbortSignal {
  if (!accountAbortController) {
    accountAbortController = new AbortController();
  }
  return accountAbortController.signal;
}

// Timeout constants for preventing UI freezes
const PASSPHRASE_MODAL_TIMEOUT = 120000; // 2 minutes for user to enter passphrase

/**
 * Wrap a promise with a timeout to prevent indefinite hangs
 */
function withTimeout<T>(promise: Promise<T>, ms: number, operation = 'Operation'): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`${operation} timed out after ${ms}ms`));
    }, ms);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timeoutId);
  });
}

// Check if user has dismissed PGP modal in this session
function hasDismissedPgpModal(account: string): boolean {
  try {
    const dismissed = sessionStorage.getItem(getPgpDismissKey(account));
    return dismissed === 'true';
  } catch {
    return false;
  }
}

function setDismissedPgpModal(value: boolean, account: string): void {
  try {
    const key = getPgpDismissKey(account);
    if (value) {
      sessionStorage.setItem(key, 'true');
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore sessionStorage errors
  }
}

function waitForPassphraseModal(timeoutMs = 1500): Promise<PassphraseModalRef | null> {
  if (passphraseModalRef?.open) {
    return Promise.resolve(passphraseModalRef);
  }

  return new Promise((resolve) => {
    const resolveModal = (modal: PassphraseModalRef | null): void => {
      clearTimeout(timeoutId);
      pendingPassphraseModalWaiters.delete(resolveModal);
      resolve(modal?.open ? modal : null);
    };

    const timeoutId = setTimeout(() => {
      pendingPassphraseModalWaiters.delete(resolveModal);
      resolve(null);
    }, timeoutMs);

    pendingPassphraseModalWaiters.add(resolveModal);
  });
}

async function getPassphraseModalIfAvailable(
  allowPrompt: boolean,
): Promise<PassphraseModalRef | null> {
  if (!allowPrompt) return null;
  if (passphraseModalRef?.open) return passphraseModalRef;

  const modal = await waitForPassphraseModal();
  if (!modal?.open) {
    warn('[PGP] Passphrase modal ref not available — cannot prompt for passphrase');
    return null;
  }

  passphraseModalRef = modal;
  return modal;
}

export const setPassphraseModal = (modal: PassphraseModalRef): void => {
  passphraseModalRef = modal;
  for (const resolveModal of [...pendingPassphraseModalWaiters]) {
    resolveModal(passphraseModalRef);
  }
};

/**
 * Monotonic counter incremented when PGP keys change.
 * Mailbox watches this to re-load the selected message after returning from Settings.
 */
let _pgpKeysVersion = 0;
export const pgpKeysVersion = writable(_pgpKeysVersion);
export const getPgpKeysVersion = (): number => _pgpKeysVersion;

function bumpPgpKeysVersion(): void {
  _pgpKeysVersion++;
  pgpKeysVersion.set(_pgpKeysVersion);
}

/**
 * Clear PGP key caches when keys are updated in settings
 * This ensures fresh checks for passphrase requirements
 */
export const clearPgpKeyCache = (): void => {
  passphraseCache.clear();
  keyNeedsPassphraseCache.clear();
  missingKeyModalShownByAccount.clear();
  bumpPgpKeysVersion();
};

/**
 * Invalidate cached message bodies that contain PGP-encrypted content.
 * Called after PGP keys are added/removed so the next load re-attempts decryption.
 */
// How many cached bodies invalidatePgpCachedBodies reads at a time. Bodies can
// be large (a locked PGP body keeps its whole ciphertext), and every tab and
// worker shares one database worker, so a read of a whole account's bodies
// held up everything else, opening a message included, for many seconds.
const PGP_INVALIDATE_BATCH = 50;

// Message rows read at a time when looking for the PGP ones of an account
const PGP_MESSAGE_SCAN_BATCH = 500;

type BodyStatus = {
  bodyIsPgp?: boolean;
  pgpLocked?: boolean;
  rawIsPgp?: boolean;
  pgpDecrypted?: boolean;
} | null;

type PgpMessageRow = Message & { account?: string; pgpOuterSubject?: string | null };

// The account's messages flagged PGP-encrypted (set when this device decrypted
// them). Bodies decrypted before they carried pgpDecrypted are found through
// these, and their rows may hold the decrypted subject. Read by primary key, a
// batch at a time, so rows sync writes meanwhile do not shift a page.
const pgpMessageRows = async (account: string): Promise<PgpMessageRow[]> => {
  const keys = ((await db.messages
    .where('[account+id]')
    .between([account, Dexie.minKey], [account, Dexie.maxKey])
    .primaryKeys()) || []) as Array<[string, string]>;
  const rows: PgpMessageRow[] = [];
  for (let i = 0; i < keys.length; i += PGP_MESSAGE_SCAN_BATCH) {
    const batch = ((await db.messages.bulkGet(keys.slice(i, i + PGP_MESSAGE_SCAN_BATCH))) ||
      []) as Array<PgpMessageRow | undefined>;
    for (const row of batch) if (row?.pgpEncrypted === true && row.id != null) rows.push(row);
  }
  return rows;
};

/**
 * Drop cached bodies that depend on the saved PGP keys: copies still encrypted
 * (so the next open tries the keys again) and, with `includeDecrypted` (keys
 * removed), the copies decrypted with them. Those stayed readable on this
 * device after the keys were gone. Bodies are looked at in the db worker
 * (bodyStatuses); none is copied here. Returns the ids of the bodies dropped.
 */
export const invalidatePgpCachedBodies = async (
  account: string,
  {
    includeDecrypted = false,
    encryptedIds,
  }: { includeDecrypted?: boolean; encryptedIds?: Set<string> } = {},
): Promise<string[]> => {
  const dropped: string[] = [];
  if (!account) return dropped;
  try {
    const keys = ((await db.messageBodies
      .where('[account+id]')
      .between([account, Dexie.minKey], [account, Dexie.maxKey])
      .primaryKeys()) || []) as Array<[string, string]>;
    if (!keys.length) return dropped;
    const flagged = includeDecrypted
      ? encryptedIds || new Set((await pgpMessageRows(account)).map((row) => String(row.id)))
      : new Set<string>();
    for (let i = 0; i < keys.length; i += PGP_INVALIDATE_BATCH) {
      const batch = keys.slice(i, i + PGP_INVALIDATE_BATCH);
      const statuses = ((await db.messageBodies.bodyStatuses(batch)) || []) as BodyStatus[];
      const staleKeys = batch.filter((key, idx) => {
        const status = statuses[idx];
        if (!status) return false;
        if (status.pgpLocked || status.rawIsPgp || status.bodyIsPgp) return true;
        return includeDecrypted && (status.pgpDecrypted || flagged.has(String(key?.[1])));
      });
      if (staleKeys.length) {
        await db.messageBodies.bulkDelete(staleKeys);
        for (const key of staleKeys) dropped.push(String(key[1]));
      }
    }
  } catch (err) {
    // Not fatal: a body left behind is dropped on its next open or clean-up
    console.warn('[mailService] could not clear PGP cached bodies', err);
  }
  return dropped;
};

/**
 * The saved keys are gone: remove what this device kept of the messages they
 * decrypted. That is the decrypted bodies, and the subjects of senders that
 * encrypt them (protected headers), which were written over the placeholder
 * on the message row. A subject recorded with its placeholder gets it back; an
 * older one loses its PGP flag, so the next sync takes the server's subject.
 * Returns the message rows changed or left without a body, for the search
 * index to drop the text it took from them.
 */
export const forgetPgpPlaintext = async (account: string): Promise<Message[]> => {
  if (!account) return [];
  let rows: PgpMessageRow[] = [];
  try {
    rows = await pgpMessageRows(account);
  } catch (err) {
    console.warn('[mailService] could not read PGP messages', err);
  }
  const dropped = await invalidatePgpCachedBodies(account, {
    includeDecrypted: true,
    encryptedIds: new Set(rows.map((row) => String(row.id))),
  });

  const restored = new Map<string, Partial<Message>>();
  for (const row of rows) {
    const changes: Record<string, unknown> =
      typeof row.pgpOuterSubject === 'string'
        ? { subject: row.pgpOuterSubject, pgpOuterSubject: null }
        : { pgpEncrypted: false };
    try {
      await db.messages.update([account, row.id], changes);
      restored.set(String(row.id), changes as Partial<Message>);
    } catch (err) {
      debugWarn('[PGP] Failed to restore message envelope', err);
    }
  }
  if (restored.size) {
    try {
      messages.update((list) =>
        (list || []).map((m) => {
          const changes = restored.get(String(getMessageApiId(m as Loose)));
          return changes ? { ...m, ...changes } : m;
        }),
      );
    } catch {
      // The rows in the database are what the list shows next
    }
  }

  const changedIds = [...new Set([...restored.keys(), ...dropped])];
  const changed: Message[] = [];
  for (let i = 0; i < changedIds.length; i += PGP_MESSAGE_SCAN_BATCH) {
    try {
      const batch = ((await db.messages.bulkGet(
        changedIds.slice(i, i + PGP_MESSAGE_SCAN_BATCH).map((id) => [account, id]),
      )) || []) as Array<Message | undefined>;
      for (const row of batch) if (row) changed.push(row);
    } catch (err) {
      debugWarn('[PGP] Failed to read changed messages', err);
    }
  }
  return changed;
};

/**
 * Clear in-flight request tracking and cache hit debounce state.
 * Call on account switch to prevent stale requests from interfering.
 */
export const clearMailServiceState = (): void => {
  if (accountAbortController) {
    accountAbortController.abort();
    accountAbortController = null;
  }
  inFlightRequests.clear();
  clearSessionDecrypts();
};

/**
 * Persist what a successful decrypt revealed onto the message record: the
 * pgpEncrypted/pgpSigned badge flags and, for senders that encrypt the
 * subject via protected headers (the outer Subject is a placeholder like
 * "..."), the REAL subject from the decrypted inner MIME. Updates both the
 * cached db.messages record and the in-memory list so the row and any open
 * reader reflect it immediately.
 */
function sameSignatureCheck(a: PgpSignatureCheck | null, b: PgpSignatureCheck | null): boolean {
  if (!a || !b) return a === b;
  return a.status === b.status && a.signers.join(',') === b.signers.join(',');
}

async function persistDecryptedEnvelope(
  message: Message,
  account: string,
  decrypted: {
    subject?: string;
    signed?: boolean;
    signature?: PgpSignatureCheck | null;
    attachments?: unknown[];
  },
  // getPgpKeysVersion() when the decrypt started: keys removed since then
  // took what they decrypted with them, so this must not write it back
  keysVersion?: number,
): Promise<void> {
  const messageId = getMessageApiId(message as Loose);
  if (!messageId) return;
  if (keysVersion !== undefined && keysVersion !== getPgpKeysVersion()) return;

  // The real subject (protected headers) is plaintext too: kept only where
  // the plaintext may be (pgp-plaintext-policy.ts). The reader still shows it
  // (onPgpStatus); the list keeps the placeholder, so nothing indexes it.
  const innerSubject =
    pgpPlaintextMayPersist() &&
    typeof decrypted.subject === 'string' &&
    decrypted.subject.trim() &&
    decrypted.subject !== message.subject
      ? decrypted.subject
      : undefined;
  const signed = Boolean(decrypted.signed);
  const signature = decrypted.signature ?? null;

  // The server flags the PGP/MIME envelope parts as attachments, so the list
  // paperclip is only right once the real content is known.
  const hasRealAttachments = Array.isArray(decrypted.attachments)
    ? filterDownloadableAttachments(decrypted.attachments).length > 0
    : undefined;
  const attachmentFlagStale =
    hasRealAttachments !== undefined && Boolean(message.has_attachment) !== hasRealAttachments;

  // Nothing new to record. Avoids a write on every open of an already-flagged message.
  if (
    !attachmentFlagStale &&
    innerSubject === undefined &&
    message.pgpEncrypted &&
    message.pgpSigned === signed &&
    sameSignatureCheck(message.pgpSignature ?? null, signature)
  ) {
    return;
  }

  const changes: Partial<Message> = {
    pgpEncrypted: true,
    pgpSigned: signed,
    pgpSignature: signature,
  };
  if (attachmentFlagStale) changes.has_attachment = hasRealAttachments;
  if (innerSubject !== undefined) {
    changes.subject = innerSubject;
    // Kept so removing the keys can put the server's subject back
    if (typeof message.pgpOuterSubject !== 'string') changes.pgpOuterSubject = message.subject;
  }

  try {
    await db.messages
      .where('[account+id]')
      .equals([account, messageId])
      .modify(changes as Record<string, unknown>);
  } catch (err) {
    debugWarn('[PGP] Failed to persist decrypted envelope info', err);
  }

  try {
    messages.update((list) =>
      (list || []).map((m) =>
        getMessageApiId(m as Loose) === messageId ? { ...m, ...changes } : m,
      ),
    );
  } catch {
    // Store update is best-effort; the persisted record wins on next load.
  }
}

// How long the reader waits on its own cache read before going to the worker
const READER_CACHE_READ_CAP_MS = 1500;

/**
 * Handles cached PGP encrypted messages by attempting decryption and parsing
 */
async function handleCachedPgpRaw(
  raw: string | undefined,
  meta: unknown,
  stage: string,
  context: PgpContext,
): Promise<boolean> {
  const {
    account,
    allowPgpPrompt,
    tracer,
    message,
    signal,
    onPgpStatus,
    onBody,
    onImageStatus,
    onAttachments,
    onMeta,
  } = context;

  if (!raw || typeof raw !== 'string') return false;
  if (!isPgpEncrypted(raw)) return false;

  const shouldMeasure = Local.get('debug_perf') === '1';
  const now = (): number =>
    typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();

  // Re-check cache before attempting decryption - background task may have
  // already decrypted. Not from the cache path itself, which read this row a
  // moment ago: a second read only cloned a multi-megabyte ciphertext across
  // from the db worker again.
  const messageId = getMessageApiId(message as Loose);
  if (messageId && stage !== 'cache') {
    try {
      const freshCache = (await db.messageBodies
        .where('[account+id]')
        .equals([account, messageId])
        .first()) as CachedBody | undefined;
      if (freshCache?.body && !isPgpEncrypted(freshCache.body)) {
        // Already decrypted by background task
        // The raw was PGP and the cache holds a decrypted body, so this IS an
        // encrypted message; signed/subject were persisted at decrypt time.
        onPgpStatus?.({ locked: false, encrypted: true });

        debugLog('[PGP] Message already decrypted by background task');
        // (a row the sync worker wrote holds the body as it came)
        const display = cachedBodyForDisplay(
          freshCache,
          sanitizeHtml,
          remoteImagesBlockedByDefault(),
        );
        const hydrated = applyInlineAttachments(display.html, freshCache.attachments || []);
        onBody?.(`<div class="fe-message-canvas">${hydrated}</div>`, {
          textPart: freshCache.textPart,
          raw: freshCache.raw,
        });
        onImageStatus?.({
          hasBlockedImages: display.hasBlockedImages,
          trackingPixelCount: display.trackingPixelCount,
          blockedRemoteImageCount: display.blockedRemoteImageCount,
        });
        onAttachments?.(sanitizeAttachments(freshCache.attachments || []));
        onMeta?.(freshCache.meta || meta);
        tracer.end({ status: `${stage}_pgp_already_decrypted` });
        return true;
      }
    } catch {
      // Ignore cache lookup errors, proceed with decryption
    }
  }

  tracer.stage(`${stage}_pgp_raw`);
  const pgpArmor = extractPgpArmor(raw);
  const keysVersion = getPgpKeysVersion();
  const result = await tryDecrypt(pgpArmor, { allowPrompt: allowPgpPrompt, account });
  if (result.success) {
    debugLog('[PGP] Successfully decrypted cached message');
    onPgpStatus?.({
      locked: false,
      encrypted: true,
      signed: result.signed,
      signature: result.signature ?? null,
      subject: result.subject,
    });
    persistDecryptedEnvelope(message, account, result, keysVersion).catch(() => {});
    abortIfNeeded(signal);
    const parsed = result;
    const parsedAttachments = sanitizeAttachments(parsed.attachments || []);
    abortIfNeeded(signal);
    const sanitizeStart = shouldMeasure ? now() : 0;
    const sanitized = sanitizeHtml(parsed.body || '');
    if (shouldMeasure) {
      tracer.stage('sanitize_end', {
        duration: now() - sanitizeStart,
        source: 'pgp_cache',
        bytes: parsed.body?.length || 0,
      });
    }
    onBody?.(`<div class="fe-message-canvas">${sanitized.html}</div>`, {
      textPart: parsed.textPart,
    });
    onImageStatus?.({
      hasBlockedImages: sanitized.hasBlockedImages,
      trackingPixelCount: sanitized.trackingPixelCount,
      blockedRemoteImageCount: sanitized.blockedRemoteImageCount,
    });
    onAttachments?.(parsedAttachments);
    onMeta?.(meta);
    await cacheMessageContent(
      message,
      parsed.body || '',
      parsedAttachments,
      parsed.rawBody || '',
      parsed.textContent || '',
      meta,
      account,
      sanitized,
      { pgpDecrypted: true, keysVersion, textPart: parsed.textPart || '' },
    );

    tracer.stage('cache_write', { cached: true });
    tracer.end({ status: `${stage}_pgp_decrypted` });
    return true;
  }
  debugLog('[PGP] Cached message still locked');
  // With the YubiKey option on, offer Retry (after inserting the token),
  // not Add PGP Key.
  const hasKeys = (await getStoredKeys(account)).length > 0 || systemGpgEnabled(account);
  onPgpStatus?.({ locked: true, hasKeys });
  if (allowPgpPrompt) {
    const errorMsg =
      result.message || 'PGP encrypted message. Unable to decrypt with current keys.';
    onBody?.(`<pre style="white-space:pre-wrap">${errorMsg}</pre>`);
  }
  tracer.end({
    status: allowPgpPrompt ? `${stage}_pgp_locked` : `${stage}_pgp_locked_suppressed`,
  });
  return true;
}

/**
 * Calculate priority score for prefetch ordering.
 * Higher score = prefetch first.
 */
export const mailService = {
  setPassphraseModal(modal: PassphraseModalRef): void {
    passphraseModalRef = modal;
  },

  formatDate(value: unknown): string {
    return formatFriendlyDate(value as Parameters<typeof formatFriendlyDate>[0]);
  },

  async loadMessageDetail(
    message: MessageRow | null,
    callbacks: MessageDetailCallbacks = {},
  ): Promise<void> {
    const {
      onLoading,
      onBody: rawOnBody,
      onAttachments,
      onError,
      onMeta,
      onImageStatus: rawOnImageStatus,
      onPgpStatus,
      perf,
      signal,
      allowPgpPrompt = true,
      onTextPart,
    } = callbacks;

    if (!message) {
      return;
    }

    const account = accountOfMessage(message);
    const folder = message.folder_path || message.folder;
    const messageId = getMessageApiId(message as Loose);
    if (!messageId) {
      onError?.(new Error('Invalid message ID'));
      return;
    }
    // The keys any plaintext read or decrypted below goes with (cacheMessageContent)
    const keysVersionAtLoad = getPgpKeysVersion();

    // A delivered body also ends the loading state, on every path (cache hit,
    // re-sanitize, network fetch, PGP decrypt). Without this the skeleton
    // stayed up until the cache write after delivery finished, which could
    // take seconds while the db worker was busy, with the decrypted body ready
    // underneath it.
    //
    // Every path sanitizes with remote images blocked when that is the
    // default. For a sender the user trusts with images, the blocked images
    // are put back here (tracking pixels stay out), on whichever path the
    // body came by. So they are when the user turned blocking off: a body
    // cached while it was on still has its images blocked.
    const imagesAllowed =
      !remoteImagesBlockedByDefault() || isTrustedImageSender(message.from, account);
    const onBody = rawOnBody
      ? (html: string, extras?: BodyExtras): void => {
          const shown = imagesAllowed ? restoreBlockedImages(html) : html;
          const known = typeof extras?.textPart === 'string';
          rawOnBody(shown, { textPart: known ? extras?.textPart : '' });
          onLoading?.(false);
          // A body cached before its plain-text part was recorded: when the
          // reader may show that part, find it in the cached raw message.
          // Never from a PGP message, whose raw form is the ciphertext.
          const raw = typeof extras?.raw === 'string' ? extras.raw : '';
          if (known || !onTextPart || !raw || raw.includes('-----BEGIN PGP MESSAGE-----')) {
            return;
          }
          requestParsing({ raw, existingAttachments: [] })
            .then((parsed: { success?: boolean; textPart?: unknown }) => {
              const textPart = parsed?.success ? parsed.textPart : '';
              if (signal?.aborted || typeof textPart !== 'string' || !textPart) return;
              onTextPart(textPart);
            })
            .catch(() => {});
        }
      : undefined;
    const onImageStatus = rawOnImageStatus
      ? (status: ImageStatus): void => {
          rawOnImageStatus(
            imagesAllowed
              ? {
                  ...status,
                  hasBlockedImages: status.trackingPixelCount > 0,
                  blockedRemoteImageCount: 0,
                }
              : status,
          );
        }
      : undefined;
    const tracer =
      perf ||
      createPerfTracer('message.load', {
        id: messageId,
        folder,
        account,
        hasAttachments: message.has_attachment,
      });
    const shouldMeasure = Local.get('debug_perf') === '1';
    const now = (): number =>
      typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    let hasRenderedBody = false;

    // Compose per-message signal with account-level signal so account switch aborts all in-flight loads
    const accountSignal = getAccountSignal();
    const compositeSignal = signal ? composeAbortSignals(signal, accountSignal) : accountSignal;

    try {
      if (compositeSignal.aborted) {
        tracer.end({ status: 'aborted' });
        return;
      }
      tracer.stage('cache_lookup_start');

      const pgpContext: PgpContext = {
        account,
        allowPgpPrompt,
        tracer,
        message,
        signal: compositeSignal,
        onPgpStatus,
        onBody,
        onImageStatus,
        onAttachments,
        onMeta,
      };

      // Capped like the sync worker's own lookup: when the db worker is busy
      // (a backfill, another tab) an uncapped read left the reader on a
      // spinner with no end. Past the cap it is treated as a miss and the
      // worker or the network serves the body.
      const cached = (await Promise.race([
        db.messageBodies.where('[account+id]').equals([account, messageId]).first(),
        new Promise((resolve) => setTimeout(() => resolve(undefined), READER_CACHE_READ_CAP_MS)),
      ]).catch(() => undefined)) as CachedBody | undefined;
      // Check if cached message needs re-sanitization (missing tracking pixel data from worker cache)
      // (or one sanitized while remote images were allowed, now blocked)
      const needsResanitize = cachedBodyNeedsResanitize(cached, remoteImagesBlockedByDefault());
      // Detect stale cache: raw PGP/MIME content was incorrectly stored as body
      const isStalePgpBody =
        cached?.body && typeof cached.body === 'string' && isPgpEncrypted(cached.body);

      if (cached && hasReadableBody(cached) && !isStalePgpBody) {
        // Re-sanitize worker-cached bodies that are missing tracking pixel data
        if (needsResanitize) {
          tracer.stage('cache_resanitize');
          const sanitized = sanitizeHtml(cached.body || '');
          // Update cache with sanitized fields so next load is a full cache hit
          cacheMessageContent(
            message,
            cached.body || '',
            cached.attachments || [],
            cached.raw || cached.body || '',
            '',
            cached.meta || null,
            account,
            sanitized,
            {
              pgpDecrypted: (cached as { pgpDecrypted?: boolean }).pgpDecrypted === true,
              keysVersion: keysVersionAtLoad,
            },
          ).catch(() => {});
          const hydrated = applyInlineAttachments(sanitized.html, cached.attachments || []);
          onBody?.(`<div class="fe-message-canvas">${hydrated}</div>`, {
            textPart: cached.textPart,
            raw: cached.raw,
          });
          hasRenderedBody = true;
          onPgpStatus?.({ locked: false });
          onImageStatus?.({
            hasBlockedImages: sanitized.hasBlockedImages,
            trackingPixelCount: sanitized.trackingPixelCount,
            blockedRemoteImageCount: sanitized.blockedRemoteImageCount,
          });
          onAttachments?.(sanitizeAttachments(cached.attachments || []));
          onMeta?.(cached.meta);
          onLoading?.(false);
          tracer.end({ status: 'cache_resanitized' });
          return;
        }

        onPgpStatus?.({ locked: false });
        onMeta?.(cached.meta);
        tracer.stage('cache_hit', { fresh: true, cacheAge: 0 });

        const hydrated = applyInlineAttachments(cached.body || '', cached.attachments || []);
        onBody?.(`<div class="fe-message-canvas">${hydrated}</div>`, {
          textPart: cached.textPart,
          raw: cached.raw,
        });
        hasRenderedBody = true;
        onImageStatus?.({
          hasBlockedImages:
            (cached.blockedRemoteImageCount || 0) > 0 || (cached.trackingPixelCount || 0) > 0,
          trackingPixelCount: cached.trackingPixelCount || 0,
          blockedRemoteImageCount: cached.blockedRemoteImageCount || 0,
        });
        onAttachments?.(sanitizeAttachments(cached.attachments || []));
        onLoading?.(false);
        const needsMetaRefresh =
          !cached.meta || !(cached.meta as { nodemailer?: unknown }).nodemailer;
        if (!needsMetaRefresh) {
          tracer.stage('cache_fresh');
          tracer.end({ status: 'cache_hit' });
          return;
        }
        // Fetch metadata in background without re-rendering body
        tracer.stage('cache_meta_missing');
        mailService.loadMessageDetailNetwork?.({
          message,
          folder: folder || '',
          onMeta,
          metaOnly: true,
          signal: compositeSignal,
        });
        tracer.end({ status: 'cache_hit_meta_refresh' });
        return;
      }
      // Use cached.body as raw PGP source if it was incorrectly stored as body
      const pgpRaw = isStalePgpBody ? (cached?.body as string) : cached?.raw;
      const handled = await handleCachedPgpRaw(pgpRaw, cached?.meta, 'cache', pgpContext);
      if (handled) return;

      const requestKey = `${account}:${messageId}`;
      const existingRequest = inFlightRequests.get(requestKey);
      if (existingRequest) {
        tracer.stage('waiting_for_inflight');
        try {
          await existingRequest;
          const freshCached = (await db.messageBodies
            .where('[account+id]')
            .equals([account, messageId])
            .first()) as CachedBody | undefined;
          if (
            freshCached &&
            hasReadableBody(freshCached) &&
            !isPgpEncrypted(freshCached.body || '')
          ) {
            const display = cachedBodyForDisplay(
              freshCached,
              sanitizeHtml,
              remoteImagesBlockedByDefault(),
            );
            const hydrated = applyInlineAttachments(display.html, freshCached.attachments || []);

            onBody?.(`<div class="fe-message-canvas">${hydrated}</div>`, {
              textPart: freshCached.textPart,
              raw: freshCached.raw,
            });
            onImageStatus?.({
              hasBlockedImages: display.hasBlockedImages,
              trackingPixelCount: display.trackingPixelCount,
              blockedRemoteImageCount: display.blockedRemoteImageCount,
            });
            onAttachments?.(sanitizeAttachments(freshCached.attachments || []));
            onMeta?.(freshCached.meta);
            onLoading?.(false);
            tracer.end({ status: 'cache_after_inflight' });
            return;
          }
        } catch {
          // In-flight request failed, proceed with our own fetch
        }
      }

      if (!hasRenderedBody) {
        onLoading?.(true);
      }
      tracer.stage('worker_start');

      const messagePayload = {
        id: messageId,
        folder,
        subject: message.subject,
        from: message.from,
        to: message.to,
        cc: message.cc,
        snippet: message.snippet,
        date: message.date || message.dateMs,
        labels: message.labels || [],
      };

      const fetchPromise = (async () => {
        let workerResult: {
          body?: string;
          textPart?: string;
          attachments?: Attachment[];
          attachmentsResolved?: boolean;
          meta?: Record<string, unknown>;
          pgpLocked?: boolean;
          raw?: string;
        } | null = null;
        try {
          workerResult = await sendSyncRequest('messageDetail', {
            account,
            folder,
            message: messagePayload,
          });
        } catch {
          workerResult = null;
        }
        tracer.stage('worker_end', {
          ok: hasReadableBody(workerResult),
          pgpLocked: Boolean(workerResult?.pgpLocked),
        });

        if (hasReadableBody(workerResult) && !workerResult?.pgpLocked) {
          return { source: 'worker', workerResult };
        }

        // If worker returned raw PGP data, skip network fetch — main thread can attempt decryption
        if (workerResult?.pgpLocked && workerResult?.raw) {
          return {
            source: 'main',
            detailRes: workerResult.meta || { raw: workerResult.raw },
            workerResult,
          };
        }

        abortIfNeeded(compositeSignal);
        tracer.stage('network_start', {
          reason: workerResult?.pgpLocked ? 'pgp_locked' : 'worker_miss',
        });
        const detailRes = await requireMailBackend(account).requestMessage(messageId, {
          folder: folder || '',
          raw: true,
          signal: compositeSignal,
        });
        tracer.stage('network_end');
        return { source: 'main', detailRes, workerResult };
      })();
      inFlightRequests.set(requestKey, fetchPromise);

      let detailRes: unknown;
      let workerResult: {
        body?: string;
        textPart?: string;
        attachments?: Attachment[];
        attachmentsResolved?: boolean;
        meta?: Record<string, unknown>;
        pgpLocked?: boolean;
        raw?: string;
        pgp?: {
          encrypted?: boolean;
          subject?: string;
          signed?: boolean;
          signature?: PgpSignatureCheck | null;
        };
      } | null = null;
      let source = 'main';
      try {
        const result = await fetchPromise;
        source = result.source;
        workerResult = result.workerResult || null;
        detailRes = result.detailRes;
        if (source === 'cache') {
          return;
        }
      } finally {
        inFlightRequests.delete(requestKey);
      }
      if (source === 'worker' && workerResult) {
        onPgpStatus?.(
          workerResult.pgp?.encrypted
            ? {
                locked: false,
                encrypted: true,
                signed: workerResult.pgp.signed,
                signature: workerResult.pgp.signature ?? null,
                subject: workerResult.pgp.subject,
              }
            : { locked: false },
        );
        const workerMeta = workerResult.meta || null;
        onMeta?.(workerMeta);
        const workerAttachments = sanitizeAttachments(workerResult.attachments || []);
        const hydrated = applyInlineAttachments(workerResult.body || '', workerAttachments);
        abortIfNeeded(compositeSignal);
        const sanitizeStart = shouldMeasure ? now() : 0;
        const sanitized = sanitizeHtml(hydrated);
        if (shouldMeasure) {
          tracer.stage('sanitize_end', {
            duration: now() - sanitizeStart,
            source: 'worker',
            bytes: hydrated?.length || 0,
          });
        }
        onBody?.(`<div class="fe-message-canvas">${sanitized.html}</div>`, {
          textPart: workerResult.textPart,
          raw: workerResult.raw,
        });
        onImageStatus?.({
          hasBlockedImages: sanitized.hasBlockedImages,
          trackingPixelCount: sanitized.trackingPixelCount,
          blockedRemoteImageCount: sanitized.blockedRemoteImageCount,
        });
        onAttachments?.(workerAttachments);
        // Update IDB cache with sanitized fields so next load is a full cache hit
        cacheMessageContent(
          message,
          workerResult.body || '',
          workerAttachments,
          workerResult.body || '',
          '',
          workerMeta,
          account,
          undefined,
          {
            pgpDecrypted: Boolean(
              (workerResult as { pgp?: unknown; pgpDecrypted?: boolean }).pgp ||
              (workerResult as { pgpDecrypted?: boolean }).pgpDecrypted,
            ),
            keysVersion: keysVersionAtLoad,
            textPart: typeof workerResult.textPart === 'string' ? workerResult.textPart : undefined,
          },
        ).catch(() => {});
        if (!workerMeta?.nodemailer) {
          mailService.loadMessageDetailNetwork?.({
            message,
            folder: folder || '',
            onMeta,
            metaOnly: true,
            signal: compositeSignal,
          });
        }
        tracer.end({ status: 'worker_rendered' });
        return;
      }
      if (workerResult?.pgpLocked) {
        tracer.stage('worker_pgp_locked');
      }
      const result = ((detailRes as { Result?: unknown })?.Result || detailRes) as Record<
        string,
        unknown
      >;
      onMeta?.(result);

      let extractedPgpMessage = '';
      const rawIsString = result?.raw && typeof result.raw === 'string';
      const rawIsPgp = rawIsString && isPgpEncrypted(result.raw as string);
      if (rawIsPgp) {
        const extracted = extractPgpArmor(result.raw as string);
        if (extracted.includes('-----BEGIN PGP MESSAGE-----')) {
          extractedPgpMessage = extracted;
          debugLog(
            '[mailService] Extracted PGP message from raw field, length:',
            extractedPgpMessage.length,
          );
        }
      }

      const serverText =
        result?.Plain ||
        result?.text ||
        result?.body ||
        result?.preview ||
        (result?.nodemailer as Record<string, unknown>)?.text ||
        (result?.nodemailer as Record<string, unknown>)?.preview;
      const rawBody =
        result?.html ||
        result?.Html ||
        result?.textAsHtml ||
        (result?.nodemailer as Record<string, unknown>)?.html ||
        (result?.nodemailer as Record<string, unknown>)?.textAsHtml ||
        serverText ||
        extractedPgpMessage ||
        message.snippet ||
        '';

      const isPgp =
        rawIsPgp ||
        !!extractedPgpMessage ||
        (typeof rawBody === 'string' && isPgpEncrypted(rawBody as string)) ||
        (typeof serverText === 'string' && isPgpEncrypted(serverText as string));

      const detailAttachments = ((result?.nodemailer as Record<string, unknown>)?.attachments ||
        result?.attachments ||
        []) as unknown[];
      tracer.stage('parse_start', { isPgp, attachmentCount: detailAttachments?.length || 0 });

      const mappedAttachments = (detailAttachments || []).map((att: unknown) => {
        const a = att as Record<string, unknown>;
        const contentId = a.cid || a.contentId;
        const disposition = (a.disposition || a.contentDisposition || '').toString().toLowerCase();
        const isInline = disposition === 'inline' || !!contentId;
        const hasUrl = !!a.url;

        let href: string | undefined;
        if (hasUrl) {
          href = a.url as string;
        } else if (isInline && a.content) {
          href = bufferToDataUrl(a);
        }

        return {
          name: (a.name || a.filename) as string,
          filename: a.filename as string,
          size: (a.size ||
            (a.content as ArrayBuffer)?.byteLength ||
            (a.content as Uint8Array)?.length ||
            0) as number,
          contentId: contentId as string,
          disposition,
          href,
          contentType: (a.contentType || a.mimeType || a.type) as string,
          needsDownload: !href && !hasUrl,
        };
      });
      const attachments = sanitizeAttachments(mappedAttachments);

      if (isPgp) {
        debugLog('[PGP] Detected PGP encrypted message');
        // Prefer extracted inline armor; for PGP/MIME pass full raw so the worker
        // can do boundary parsing; last resort: rawBody/serverText
        const pgpInput =
          extractedPgpMessage ||
          (rawIsPgp ? (result.raw as string) : '') ||
          extractPgpArmor((rawBody || serverText || '') as string);
        const keysVersion = getPgpKeysVersion();
        const decryptResult = await tryDecrypt(pgpInput, {
          allowPrompt: allowPgpPrompt,
          account,
        });
        if (decryptResult.success) {
          debugLog('[PGP] Successfully decrypted');
          onPgpStatus?.({
            locked: false,
            encrypted: true,
            signed: decryptResult.signed,
            signature: decryptResult.signature ?? null,
            subject: decryptResult.subject,
          });
          persistDecryptedEnvelope(message, account, decryptResult, keysVersion).catch(() => {});
          abortIfNeeded(compositeSignal);
          const parsed = decryptResult;
          const parsedAttachments = sanitizeAttachments(parsed.attachments || []);
          abortIfNeeded(compositeSignal);
          const sanitizeStart = shouldMeasure ? now() : 0;
          const sanitized = sanitizeHtml(parsed.body || '');
          if (shouldMeasure) {
            tracer.stage('sanitize_end', {
              duration: now() - sanitizeStart,
              source: 'pgp',
              bytes: parsed.body?.length || 0,
            });
          }
          onBody?.(`<div class="fe-message-canvas">${sanitized.html}</div>`, {
            textPart: parsed.textPart,
          });
          onImageStatus?.({
            hasBlockedImages: sanitized.hasBlockedImages,
            trackingPixelCount: sanitized.trackingPixelCount,
            blockedRemoteImageCount: sanitized.blockedRemoteImageCount,
          });
          onAttachments?.(parsedAttachments);
          // Not awaited: the body is on screen, and the reader should not wait
          // on a cache write to finish loading.
          void cacheMessageContent(
            message,
            parsed.body || '',
            parsedAttachments,
            parsed.rawBody || '',
            parsed.textContent || '',
            result,
            account,
            sanitized,
            { pgpDecrypted: true, keysVersion, textPart: parsed.textPart || '' },
          ).catch((err) => console.warn('[mailService] Body cache write failed', err));
          tracer.stage('cache_write', { cached: true });
        } else {
          debugLog('[PGP] Unable to decrypt with current keys');
          onPgpStatus?.({
            locked: true,
            hasKeys: (await getStoredKeys(account)).length > 0 || systemGpgEnabled(account),
          });
          // Don't cache encrypted raw — next access will re-fetch from API
          const errorMsg =
            decryptResult.message || 'PGP encrypted message. Unable to decrypt with current keys.';
          onBody?.(`<pre style="white-space:pre-wrap">${errorMsg}</pre>`);
        }
      } else {
        onPgpStatus?.({ locked: false });
        debugLog('[MIME] Parsing via worker');
        abortIfNeeded(compositeSignal);
        const parseStart = shouldMeasure ? now() : 0;
        const rawMime =
          result?.raw && typeof result.raw === 'string' && !isPgp
            ? (result.raw as string)
            : (rawBody as string);
        const parseResult = (await requestParsing({
          raw: rawMime,
          existingAttachments: attachments,
        })) as DecryptResult;
        const parsed = parseResult.success ? parseResult : null;
        if (shouldMeasure) {
          tracer.stage('parse_end', {
            duration: now() - parseStart,
            source: 'mime',
            bytes: (rawBody as string)?.length || 0,
          });
        }
        if (parsed) {
          const parsedAttachments = sanitizeAttachments(parsed.attachments || []);
          abortIfNeeded(compositeSignal);
          const sanitizeStart = shouldMeasure ? now() : 0;
          const sanitized = sanitizeHtml(parsed.body || '');
          if (shouldMeasure) {
            tracer.stage('sanitize_end', {
              duration: now() - sanitizeStart,
              source: 'mime',
              bytes: parsed.body?.length || 0,
            });
          }
          onBody?.(`<div class="fe-message-canvas">${sanitized.html}</div>`, {
            textPart: parsed.textPart,
          });
          onImageStatus?.({
            hasBlockedImages: sanitized.hasBlockedImages,
            trackingPixelCount: sanitized.trackingPixelCount,
            blockedRemoteImageCount: sanitized.blockedRemoteImageCount,
          });
          onAttachments?.(parsedAttachments);
          void cacheMessageContent(
            message,
            parsed.body || '',
            parsedAttachments,
            parsed.rawBody || '',
            parsed.textContent || '',
            result,
            account,
            sanitized,
            { leanAttachments: true, textPart: parsed.textPart || '' },
          ).catch((err) => console.warn('[mailService] Body cache write failed', err));
          tracer.stage('cache_write', { cached: true });
        } else {
          const inlinedBody = applyInlineAttachments(rawBody as string, attachments);
          abortIfNeeded(compositeSignal);
          const sanitizeStart = shouldMeasure ? now() : 0;
          const sanitized = sanitizeHtml(inlinedBody);
          if (shouldMeasure) {
            tracer.stage('sanitize_end', {
              duration: now() - sanitizeStart,
              source: 'mime_fallback',
              bytes: inlinedBody?.length || 0,
            });
          }
          onBody?.(`<div class="fe-message-canvas">${sanitized.html}</div>`, {
            textPart: apiTextPart(result),
          });
          onImageStatus?.({
            hasBlockedImages: sanitized.hasBlockedImages,
            trackingPixelCount: sanitized.trackingPixelCount,
            blockedRemoteImageCount: sanitized.blockedRemoteImageCount,
          });
          onAttachments?.(attachments);
          void cacheMessageContent(
            message,
            inlinedBody,
            attachments,
            rawBody as string,
            (serverText as string) || extractTextContent(inlinedBody || (rawBody as string)),
            result,
            account,
            sanitized,
            { leanAttachments: true, textPart: apiTextPart(result) },
          ).catch((err) => console.warn('[mailService] Body cache write failed', err));
          tracer.stage('cache_write', { cached: true });
        }
      }

      tracer.end({ status: 'network_rendered' });
      debugLog('[mailService] Message detail loading complete');
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'AbortError') {
        tracer.end({ status: 'aborted' });
        return;
      }
      onError?.(err as Error);
      try {
        const cached = (await db.messageBodies
          .where('[account+id]')
          .equals([account, messageId])
          .first()) as CachedBody | undefined;
        if (cached && hasReadableBody(cached) && !isPgpEncrypted(cached.body || '')) {
          const display = cachedBodyForDisplay(
            cached,
            sanitizeHtml,
            remoteImagesBlockedByDefault(),
          );
          const hydrated = applyInlineAttachments(display.html, cached.attachments || []);

          onBody?.(`<div class="fe-message-canvas">${hydrated}</div>`, {
            textPart: cached.textPart,
            raw: cached.raw,
          });
          onImageStatus?.({
            hasBlockedImages: display.hasBlockedImages,
            trackingPixelCount: display.trackingPixelCount,
            blockedRemoteImageCount: display.blockedRemoteImageCount,
          });
          onAttachments?.(sanitizeAttachments(cached.attachments || []));
          tracer.stage('cache_fallback');
          tracer.end({ status: 'cache_fallback' });
        }
      } catch {
        // ignore
      }
      tracer.end({ status: 'error' });
    } finally {
      onLoading?.(false);
    }
  },

  async loadMessageDetailNetwork({
    message,
    folder,
    onBody,
    onAttachments,
    onError,
    onMeta,
    onImageStatus,
    metaOnly = false,
    signal,
  }: {
    message: Message;
    folder: string;
    onBody?: (html: string, extras?: BodyExtras) => void;
    onAttachments?: (attachments: Attachment[]) => void;
    onError?: (error: Error) => void;
    onMeta?: (meta: unknown) => void;
    onImageStatus?: (status: ImageStatus) => void;
    metaOnly?: boolean;
    signal?: AbortSignal;
  }): Promise<void> {
    const account = accountOfMessage(message);
    const messageId = getMessageApiId(message as Loose);
    if (!messageId) return;
    try {
      abortIfNeeded(signal);
      const detailRes = await requireMailBackend(account).requestMessage(messageId, {
        folder: folder || '',
        raw: false,
        signal,
      });
      const result = ((detailRes as { Result?: unknown })?.Result || detailRes) as Record<
        string,
        unknown
      >;
      onMeta?.(result);

      if (metaOnly) {
        try {
          await db.messageBodies
            .where('[account+id]')
            .equals([account, messageId])
            .modify({ meta: isMemoryConstrained ? slimBodyMeta(result) : result });
        } catch {
          // ignore meta-only cache update errors
        }
        return;
      }

      const serverText =
        result?.Plain ||
        result?.text ||
        result?.body ||
        result?.preview ||
        (result?.nodemailer as Record<string, unknown>)?.text ||
        (result?.nodemailer as Record<string, unknown>)?.preview;
      const rawBody =
        result?.html ||
        result?.Html ||
        result?.textAsHtml ||
        (result?.nodemailer as Record<string, unknown>)?.html ||
        (result?.nodemailer as Record<string, unknown>)?.textAsHtml ||
        serverText ||
        message.snippet ||
        '';

      const detailAttachments = ((result?.nodemailer as Record<string, unknown>)?.attachments ||
        result?.attachments ||
        []) as unknown[];
      const mappedAttachments = (detailAttachments || []).map((att: unknown) => {
        const a = att as Record<string, unknown>;
        const contentId = a.cid || a.contentId;
        const disposition = (a.disposition || a.contentDisposition || '').toString().toLowerCase();
        const isInline = disposition === 'inline' || !!contentId;
        const hasUrl = !!a.url;

        let href: string | undefined;
        if (hasUrl) {
          href = a.url as string;
        } else if (isInline && a.content) {
          href = bufferToDataUrl(a);
        }

        return {
          name: (a.name || a.filename) as string,
          filename: a.filename as string,
          size: (a.size ||
            (a.content as ArrayBuffer)?.byteLength ||
            (a.content as Uint8Array)?.length ||
            0) as number,
          contentId: contentId as string,
          disposition,
          href,
          contentType: (a.contentType || a.mimeType || a.type) as string,
          needsDownload: !href && !hasUrl,
        };
      });
      const attachments = sanitizeAttachments(mappedAttachments);

      const sanitized = sanitizeHtml(rawBody as string);
      onBody?.(sanitized.html, { textPart: apiTextPart(result) });
      onImageStatus?.({
        hasBlockedImages: sanitized.hasBlockedImages,
        trackingPixelCount: sanitized.trackingPixelCount,
        blockedRemoteImageCount: sanitized.blockedRemoteImageCount,
      });
      onAttachments?.(attachments);
      await cacheMessageContent(
        message,
        rawBody as string,
        attachments,
        rawBody as string,
        '',
        result,
        account,
        undefined,
        { leanAttachments: true, textPart: apiTextPart(result) },
      );
    } catch (error: unknown) {
      if ((error as { name?: string })?.name === 'AbortError') {
        return;
      }
      warn('loadMessageDetailNetwork failed', error);
      onError?.(error as Error);
    }
  },

  async downloadAttachment(attachment: AttachmentRow, message: MessageRow): Promise<void> {
    if (!attachment) return;

    const filename = attachment.filename || attachment.name || 'attachment';
    const contentType = attachment.contentType || 'application/octet-stream';

    if (attachment.href) {
      triggerDownload(attachment.href, filename);
      return;
    }

    if (!message?.id) {
      return;
    }

    const folder = message.folder_path || message.folder;
    const messageId = getMessageApiId(message as Loose) as string;
    const account = accountOfMessage(message);

    // A message can carry two attachments with the same filename, so the blob
    // cache key also names the part: its part id or content id when it has
    // one, otherwise which of the same-named attachments it is.
    const knownPart = attachment.partId ?? attachment.contentId;
    const blobKeyFor = (rank: number) => ({
      filename,
      partId: (knownPart ?? rank) as string,
      account,
    });

    let cachedHit: AttachmentMatch | null = null;
    try {
      const cached = (await db.messageBodies
        .where('[account+id]')
        .equals([account, messageId])
        .first()) as CachedBody | undefined;
      if (cached?.attachments?.length) {
        cachedHit = findAttachmentMatch(cached.attachments, attachment, filename);
      }
    } catch {
      // Cache lookup failed, fall through to the blob cache and the API
    }

    // Check attachment blob cache first (for offline access). Without a part
    // id and no cached list to place the attachment in, the key is unknown.
    if (knownPart != null || cachedHit) {
      try {
        const cachedBlob = await getCachedAttachmentBlob(
          messageId,
          blobKeyFor(cachedHit?.rank ?? 0),
        );
        if (cachedBlob) {
          triggerDownload(cachedBlob, filename);
          return;
        }
      } catch {
        // Blob cache miss, continue
      }
    }

    // Use the content in the IndexedDB messageBodies cache
    try {
      if (cachedHit) {
        const cachedMatch = cachedHit.match;
        if (cachedMatch.url) {
          triggerDownload(cachedMatch.url as string, filename);
          return;
        } else if (cachedMatch.content) {
          const cachedContentType = (cachedMatch.contentType ||
            cachedMatch.mimeType ||
            contentType) as string;
          const bytes = contentToBytes(cachedMatch.content);
          const isLarge = (attachment.size || 0) > LARGE_ATTACHMENT_BYTES;
          // For large attachments we skip the data-URL stage entirely
          // (it would build a multi-hundred-MB base64 string and OOM
          // the renderer). Smaller files keep the cache write so they
          // stay available offline.
          if (bytes && (isLarge || !bytes.byteLength)) {
            triggerDownloadBytes(bytes, filename, cachedContentType);
            return;
          }
          const dataUrl = bufferToDataUrl({
            content: cachedMatch.content,
            contentType: cachedContentType,
          });
          if (!isLarge) {
            cacheAttachmentBlob(messageId, blobKeyFor(cachedHit.rank), dataUrl).catch(() => {});
          }
          triggerDownload(dataUrl, filename);
          return;
        }
      }
    } catch {
      // Reading the cached content failed, fall through to API call
    }

    // An attachment the mail engine left on the server when it fetched a
    // large message (see leanPartOf): fetch that one part.
    try {
      const backend = getMailBackend(account);
      const section = cachedHit?.match?.partId;
      const encoding = cachedHit?.match?.partEncoding;
      if (
        backend instanceof ImapBackend &&
        typeof section === 'string' &&
        typeof encoding === 'string'
      ) {
        const bytes = await backend.getPart(messageId, section, encoding);
        if (bytes.byteLength && bytes.byteLength <= LARGE_ATTACHMENT_BYTES) {
          const dataUrl = bufferToDataUrl({ content: bytes, contentType });
          cacheAttachmentBlob(messageId, blobKeyFor(cachedHit!.rank), dataUrl).catch(() => {});
        }
        triggerDownloadBytes(bytes, filename, contentType);
        return;
      }
    } catch {
      // The part could not be fetched on its own; the whole message is next.
    }

    const reportFetchFailure = () =>
      dispatchMailServiceToast(
        i18n.t('ui.messages.mailService.downloadFailed', { filename }),
        'error',
      );

    // Fall back to API call if not found in cache
    try {
      const detailRes = await requireMailBackend(account).requestMessage(messageId, {
        folder: folder || '',
        raw: false,
      });
      const result = ((detailRes as { Result?: unknown })?.Result || detailRes) as Record<
        string,
        unknown
      >;
      const serverAttachments = ((result?.nodemailer as Record<string, unknown>)?.attachments ||
        result?.attachments ||
        []) as unknown[];

      const serverHit = findAttachmentMatch(serverAttachments, attachment, filename);
      if (!serverHit) {
        reportFetchFailure();
        return;
      }
      const match = serverHit.match;

      if (match.url) {
        triggerDownload(match.url as string, filename);
      } else if (match.content) {
        const matchContentType = (match.contentType || match.mimeType || contentType) as string;
        const bytes = contentToBytes(match.content);
        const isLarge = (attachment.size || 0) > LARGE_ATTACHMENT_BYTES;
        if (bytes && (isLarge || !bytes.byteLength)) {
          triggerDownloadBytes(bytes, filename, matchContentType);
          return;
        }
        const dataUrl = bufferToDataUrl({
          content: match.content,
          contentType: matchContentType,
        });
        if (!isLarge) {
          cacheAttachmentBlob(messageId, blobKeyFor(serverHit.rank), dataUrl).catch(() => {});
        }
        triggerDownload(dataUrl, filename);
      } else {
        reportFetchFailure();
      }
    } catch (err) {
      debugWarn('Attachment download failed', err);
      reportFetchFailure();
    }
  },
};

interface AttachmentMatch {
  match: Record<string, unknown>;
  // Position among the attachments that share its filename.
  rank: number;
}

const attachmentContentLength = (a: Record<string, unknown>): number =>
  (a.content as ArrayBuffer)?.byteLength || (a.content as Uint8Array)?.length || 0;

const isSignaturePart = (type: unknown): boolean =>
  /^application\/pgp-signature/i.test(String(type || ''));

/**
 * Find the entry in a message's attachment list for the attachment the user
 * picked. Filenames can repeat within one message, so among same-named
 * entries the content id and then the size decide which one it is. The reader
 * does not list the signature part of a signed message, whose name is not
 * covered by the signature, so it is never the one picked.
 */
function findAttachmentMatch(
  list: unknown[],
  attachment: Attachment & { name?: string },
  filename: string,
): AttachmentMatch | null {
  const sameName = (list || []).filter((att) => {
    const a = (att || {}) as Record<string, unknown>;
    if (isSignaturePart(a.contentType || a.mimeType) && !isSignaturePart(attachment.contentType)) {
      return false;
    }
    return (a.filename || a.name) === filename || (a.name || a.filename) === attachment.name;
  }) as Record<string, unknown>[];
  if (!sameName.length) return null;

  let rank = -1;
  const contentId = attachment.contentId || attachment.cid;
  if (contentId) {
    rank = sameName.findIndex((a) => (a.contentId || a.cid) === contentId);
  }
  if (rank === -1 && attachment.size && sameName.length > 1) {
    rank = sameName.findIndex((a) => (a.size || attachmentContentLength(a)) === attachment.size);
  }
  if (rank === -1) rank = 0;
  return { match: sameName[rank], rank };
}

type SanitizeResult = ReturnType<typeof sanitizeHtml>;

async function cacheMessageContent(
  message: Message,
  renderedBody: string,
  attachments: Attachment[] = [],
  rawBodyForCache: string,
  textContent = '',
  meta: unknown = null,
  account?: string,
  // The sanitizeHtml result for renderedBody, when the caller already has it.
  // DOMPurify on a large email is a long main-thread task, and every path that
  // shows a body had just run it on the same HTML.
  presanitized?: SanitizeResult,
  // leanAttachments: a body downloaded in the clear, whose large attachments a
  // phone lists without their content (opened from the server).
  // pgpDecrypted: the body of a PGP message decrypted on this device, removed
  // with the saved keys (invalidatePgpCachedBodies). keysVersion: the keys it
  // was decrypted with (getPgpKeysVersion() then); if they changed since, the
  // plaintext is not cached, or removing them would leave it behind.
  // textPart: the sender's own plain-text part ('' for none). Left out, the
  // one already cached is kept (re-sanitizing a cached body does not know it).
  {
    leanAttachments = false,
    pgpDecrypted = false,
    keysVersion,
    textPart,
  }: {
    leanAttachments?: boolean;
    pgpDecrypted?: boolean;
    keysVersion?: number;
    textPart?: string;
  } = {},
): Promise<void> {
  const messageId = getMessageApiId(message as Loose);
  if (!messageId || !renderedBody) return;
  // Decrypted plaintext goes to disk only while App Lock encrypts it there;
  // otherwise tryDecrypt's session cache holds it (pgp-plaintext-policy.ts).
  if (pgpDecrypted && !pgpPlaintextMayPersist()) return;
  if (
    (pgpDecrypted || message.pgpEncrypted) &&
    keysVersion !== undefined &&
    keysVersion !== getPgpKeysVersion()
  ) {
    return;
  }
  const resolvedAccount = account || Local.get('email') || 'default';
  let safeAttachments = (attachments || []).map((att: AttachmentRow) => ({
    name: att.name,
    filename: att.filename,
    size: att.size,
    contentId: att.contentId,
    href: att.href,
    contentType: att.contentType,
    ...(att.partId
      ? { partId: att.partId, partEncoding: att.partEncoding, needsDownload: att.needsDownload }
      : {}),
  }));
  // A phone keeps a lean copy, as the sync worker does (see slimBodyMeta).
  // Large attachments are left out only of a body just downloaded in the clear
  // (leanAttachments): those of a decrypted PGP message exist on the server
  // only encrypted, and a copy cached before is kept as it is.
  if (isMemoryConstrained) {
    meta = slimBodyMeta(meta);
    if (leanAttachments) safeAttachments = slimCachedAttachments(safeAttachments);
  }

  const sanitized = presanitized || sanitizeHtml(renderedBody);

  // (on a phone not the rendered body a second time)
  const rawOriginal =
    isMemoryConstrained && (!rawBodyForCache || rawBodyForCache === renderedBody)
      ? undefined
      : rawBodyForCache || renderedBody;
  const normalizedText = textContent || extractTextContent(renderedBody);

  let keptTextPart = textPart;
  if (keptTextPart === undefined) {
    try {
      const previous = (await db.messageBodies.get([resolvedAccount, messageId])) as
        { textPart?: string } | undefined;
      // Still unknown when the cached copy predates textPart (left out, not
      // '', so the reader can work it out from the raw message).
      keptTextPart = typeof previous?.textPart === 'string' ? previous.textPart : undefined;
    } catch {
      keptTextPart = undefined;
    }
  }

  const record = {
    id: messageId,
    account: resolvedAccount,
    folder: message.folder,
    body: sanitized.html,
    raw: rawOriginal,
    textContent: normalizedText,
    textPart: keptTextPart,
    attachments: safeAttachments,
    meta,
    // The attachment list is worked out (see the sync worker's persistBody)
    attachmentsResolved: true,
    ...(pgpDecrypted ? { pgpDecrypted: true } : {}),
    updatedAt: Date.now(),
    sanitizedAt: Date.now(),
    trackingPixelCount: sanitized.trackingPixelCount || 0,
    blockedRemoteImageCount: sanitized.blockedRemoteImageCount || 0,
  };
  try {
    await db.messageBodies.put(record);
  } catch (err) {
    debugWarn('Cache message content failed', err);
  }
}

async function getStoredKeys(account: string): Promise<PgpKey[]> {
  try {
    const accountKey = `pgp_keys_${account}`;
    const raw = Local.get(accountKey);
    debugLog(
      '[PGP] Reading stored keys from localStorage...',
      raw ? 'Keys found' : 'No keys found',
    );
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const keys = Array.isArray(parsed) ? parsed : [];
    debugLog(`[PGP] Loaded ${keys.length} key(s) from storage for account ${account}`);
    return keys;
  } catch {
    return [];
  }
}

function loadStoredPassphrases(account: string): Record<string, string> {
  try {
    const accountKey = `pgp_passphrases_${account}`;
    const raw = Local.get(accountKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    debugLog('[PGP] Loaded stored passphrases for', Object.keys(parsed).length, 'key(s)');
    return parsed;
  } catch {
    return {};
  }
}

function persistStoredPassphrases(account: string, passphrases: Record<string, string>): void {
  const accountKey = `pgp_passphrases_${account}`;
  const filtered = Object.fromEntries(
    Object.entries(passphrases || {}).filter(
      ([name, value]) => Boolean(name) && typeof value === 'string' && value.trim().length > 0,
    ),
  );
  if (Object.keys(filtered).length > 0) {
    Local.set(accountKey, JSON.stringify(filtered));
  } else {
    Local.remove(accountKey);
  }
  // (the worker is given the keys of the account on screen, in place of the
  // ones it has: one just unlocked for another account would be dropped)
  if (isActiveAccount(account)) refreshSyncWorkerPgpKeys();
}

function savePassphrase(account: string, keyName: string, passphrase: string): boolean {
  try {
    passphraseCache.set(keyCacheId(account, keyName), passphrase);
    const stored = loadStoredPassphrases(account);
    stored[keyName] = passphrase;
    persistStoredPassphrases(account, stored);
    debugLog('[PGP] Saved passphrase for key:', keyName);
    return true;
  } catch {
    return false;
  }
}

function clearSavedPassphrase(account: string, keyName: string): void {
  passphraseCache.delete(keyCacheId(account, keyName));
  try {
    const stored = loadStoredPassphrases(account);
    if (stored[keyName]) {
      delete stored[keyName];
      persistStoredPassphrases(account, stored);
    }
  } catch {
    // Ignore storage cleanup failures; retry flow will still re-prompt from memory state.
  }
}

function getStoredPassphrase(account: string, keyName: string): string | null {
  const stored = loadStoredPassphrases(account);
  return stored[keyName] || null;
}

async function showMissingKeyNotification(account?: string): Promise<void> {
  const accountKey = account || Local.get('email') || 'default';
  if (missingKeyModalShownByAccount.has(accountKey) || hasDismissedPgpModal(accountKey)) return;
  missingKeyModalShownByAccount.add(accountKey);

  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const cleanup = createPgpModal({
    onConfirm: () => {
      if (timeoutId) clearTimeout(timeoutId);
      cleanup();
      setDismissedPgpModal(true, accountKey);
      setTimeout(() => navigateInApp('/mailbox/settings#privacy'), 0);
    },
    onClose: () => {
      if (timeoutId) clearTimeout(timeoutId);
      missingKeyModalShownByAccount.delete(accountKey);
      setDismissedPgpModal(true, accountKey);
    },
  });

  timeoutId = setTimeout(() => {
    missingKeyModalShownByAccount.delete(accountKey);
    cleanup?.();
  }, 60000);
}

/**
 * Add a key saved in another account to `to` as well, which the user asked
 * for: the copy, or null when it could not be made.
 */
export async function addPgpKeyFromAccount(
  offered: AccountPgpKey,
  to: string,
): Promise<PgpKey | null> {
  const key = copyPgpKey(offered, to);
  if (!key) return null;
  if (isActiveAccount(to)) refreshSyncWorkerPgpKeys();
  clearPgpKeyCache();
  await invalidatePgpCachedBodies(to);
  return key;
}

// "Use key" / "Not now", for the key of another account that opens a message.
// No answer within the time of the passphrase dialog leaves the message
// locked, and the question may come again.
function askToReuseKey(offered: AccountPgpKey, account: string): Promise<boolean> {
  return new Promise((resolve) => {
    const say = (key: string) =>
      i18n.t(`ui.utils.pgpKeyPrompt.${key}`, { owner: offered.account, account });
    const answer = (yes: boolean) => {
      clearTimeout(timeoutId);
      resolve(yes);
    };
    const close = createPgpModal({
      title: say('reuseTitle'),
      text: [say('reuseQuestion')],
      confirmLabel: say('useKey'),
      onConfirm: () => answer(true),
      onClose: () => {
        setDismissedPgpModal(true, `reuse_${account}`);
        answer(false);
      },
    });
    const timeoutId = setTimeout(() => {
      close();
      resolve(false);
    }, PASSPHRASE_MODAL_TIMEOUT);
  });
}

/**
 * For a message that none of the keys of `account` is for (`known`): offers a
 * key of another account on this device that opens it, and opens it once the
 * user said yes and the key is copied. `asked` is true when there is such a
 * key and the user does not want it here. Without asking, a sender could tell
 * that two addresses are the same person's: by mail to one encrypted for the
 * other, which would open.
 */
async function offerOtherAccountKey(
  armored: string,
  account: string,
  known: PgpKey[],
  options: DecryptOptions,
): Promise<{ result?: DecryptResult; asked?: boolean }> {
  const others = otherAccountsPgpKeys(account);
  if (!others.length) return {};
  const own = await getStoredKeys(account);
  const described = await describePgpKeys(
    [...own, ...others.map(({ key }) => key)].map((key) => key.value),
    armored,
  ).catch(() => null);
  const opens = (described?.keys || []).map((key) => Boolean(key?.opens));
  // (a hidden recipient may be this account's key, still locked)
  if (own.length && described?.hiddenRecipients) return {};
  const mine = own.find((_, i) => opens[i]);
  if (mine) {
    // Copied here a moment ago, for the message before this one
    const added = !known.some((key) => key.value === mine.value);
    return added ? { result: await decryptWithReusedKey(armored, mine, options) } : {};
  }
  const matching = others.filter((_, i) => opens[own.length + i]);
  if (!matching.length) return {};
  if (hasDismissedPgpModal(`reuse_${account}`)) return { asked: true };
  // One whose passphrase is saved opens the message with no further question
  const offered =
    matching.find((other) => readPgpPassphrases(other.account)[other.key.name]) || matching[0];
  if (!(await askToReuseKey(offered, account))) return { asked: true };
  const key = copyPgpKey(offered, account);
  return key ? { result: await decryptWithReusedKey(armored, key, options) } : { asked: true };
}

// One question at a time. Two copies of a message can load at once (the
// reader and its thread): the second finds the answer of the first.
let reuseQuestion: Promise<unknown> = Promise.resolve();
const openWithOtherAccountKey = (
  armored: string,
  account: string,
  known: PgpKey[],
  options: DecryptOptions,
) => {
  const next = reuseQuestion.then(() => offerOtherAccountKey(armored, account, known, options));
  reuseQuestion = next.catch(() => {});
  return next;
};

/**
 * Asks for a YubiKey / smartcard PIN in the passphrase dialog, for when
 * gpg-agent's own pinentry cannot run (a terminal-only pinentry). The PIN is
 * passed to gpg for this one decryption and never stored.
 */
function smartcardPinPrompt(allowPrompt: boolean): AskPin {
  return async ({ retries, error }) => {
    const modal = await getPassphraseModalIfAvailable(allowPrompt);
    if (!modal?.open) return null;
    try {
      const res = await withTimeout(
        modal.open('', {
          title: i18n.t('ui.messages.mailService.unlockYubiKeyTitle'),
          description: `${i18n.t('ui.messages.mailService.unlockYubiKeyDescription')}${pinRetriesText(retries)}`,
          label: i18n.t('ui.messages.mailService.pinLabel'),
          submitLabel: i18n.t('ui.messages.mailService.unlock'),
          allowRemember: false,
          error,
        }),
        PASSPHRASE_MODAL_TIMEOUT,
        'PIN modal',
      );
      return res?.passphrase || null;
    } catch {
      return null;
    }
  };
}

type DecryptOptions = { allowPrompt?: boolean; messageId?: string; account?: string };

// Cache to track which keys need passphrases (to avoid repeated checks)
const keyNeedsPassphraseCache = new Map<string, boolean>();

/**
 * Decrypt, reusing this session's result for the same ciphertext. Without
 * App Lock the plaintext is not cached on disk, so this is what spares a
 * second passphrase prompt when a message is opened again.
 */
async function tryDecrypt(
  armored: string,
  options: { allowPrompt?: boolean; messageId?: string; account?: string } = {},
): Promise<DecryptResult> {
  if (!armored || typeof armored !== 'string') return decryptUncached(armored, options);
  const keysVersion = getPgpKeysVersion();
  // (by account: the same message may be in two, and only one have its key)
  const cacheId = `${options.account || Local.get('email') || 'default'}\u0000${armored}`;
  const cached = await getSessionDecrypt<DecryptResult>(cacheId, keysVersion);
  if (cached) return cached;
  const result = await decryptUncached(armored, options);
  if (result.success) await setSessionDecrypt(cacheId, keysVersion, result);
  return result;
}

/**
 * `raw`, a whole message, as it reads decrypted on this device
 * (decryptedSource), or '' when it is not encrypted or no key here opens it.
 * For View original and a spam report, which carry the message itself.
 */
export async function decryptRawMessage(
  raw: string,
  options: { allowPrompt?: boolean; account?: string } = {},
): Promise<string> {
  if (!raw || typeof raw !== 'string' || !isPgpEncrypted(raw)) return '';
  const armored = extractPgpArmor(raw);
  let result = await tryDecrypt(armored, options);
  // (decrypted earlier this session by a path that kept no plaintext)
  if (result.success && !result.plaintext) result = await decryptUncached(armored, options);
  return result.success && result.plaintext ? decryptedSource(raw, result.plaintext) : '';
}

/**
 * The attachments of `raw`, a whole message encrypted with PGP, decrypted on
 * this device, with their content as base64. Throws when it cannot be opened.
 */
export async function decryptedAttachments(
  raw: string,
  options: { allowPrompt?: boolean; account?: string } = {},
): Promise<Array<Record<string, unknown>>> {
  const result = await tryDecrypt(extractPgpArmor(raw), options);
  if (!result.success) throw new Error(result.message || 'The message could not be decrypted');
  return ((result.attachments || []) as Array<Record<string, unknown>>).map((att) => ({
    ...att,
    content: String(att.href || '').split(';base64,')[1] || att.content,
  }));
}

/**
 * The text of an encrypted message as the reader shows it, or '' when no key
 * unlocked here opens it. Never asks for a passphrase or PIN.
 */
export async function decryptedBody(
  raw: string,
  { account }: { account?: string } = {},
): Promise<string> {
  if (!isPgpEncrypted(raw)) return '';
  const result = await tryDecrypt(extractPgpArmor(raw), { allowPrompt: false, account });
  return result.success ? sanitizeHtml(result.body || '').html : '';
}

async function decryptUncached(
  armored: string,
  options: { allowPrompt?: boolean; messageId?: string; account?: string } = {},
): Promise<DecryptResult> {
  const allowPrompt = options.allowPrompt !== false;
  if (!armored || typeof armored !== 'string') {
    debugLog('[PGP] No armored message to decrypt');
    return { success: false };
  }

  debugLog('[PGP] [WORKER] Detected PGP encrypted message, attempting to decrypt...');

  // The user's key may be on a hardware token (a YubiKey) that only the
  // system gpg can use (desktop app, opt-in per device in Settings).
  const account = options.account || Local.get('email') || 'default';
  const useSystemGpg = systemGpgEnabled(account);

  const keys = await getStoredKeys(account);
  if (!keys.length) {
    let viaGpg: DecryptResult | null = null;
    if (useSystemGpg) {
      viaGpg = await decryptWithSystemGpg(armored, {
        allowPrompt,
        askPin: smartcardPinPrompt(allowPrompt),
      });
      if (viaGpg.success) return viaGpg;
    }
    const offer = allowPrompt
      ? await openWithOtherAccountKey(armored, account, keys, options)
      : null;
    if (offer?.result) return offer.result;
    if (viaGpg) return { success: false, reason: viaGpg.reason, message: viaGpg.message };
    debugWarn('[PGP] No PGP keys configured in settings');
    if (allowPrompt && !offer?.asked) {
      await showMissingKeyNotification(options.account);
    }
    return { success: false };
  }

  // The worker usually holds unlocked keys already (from launch, or the
  // first message this session). Asking it first skips the per-key unlock
  // round trips, and the key derivation each of those ran, on every open.
  const first = await decryptInWorker(armored, options);
  if (first.success) return first;

  // Before asking for passphrases: the message may be to the key on the
  // token, which none of the app's keys would open anyway.
  if (useSystemGpg) {
    const viaGpg = await decryptWithSystemGpg(armored, {
      allowPrompt,
      askPin: smartcardPinPrompt(allowPrompt),
    });
    if (viaGpg.success) return viaGpg;
  }

  const offer = allowPrompt ? await openWithOtherAccountKey(armored, account, keys, options) : null;
  if (offer?.result) return offer.result;
  // (asking for the passphrases of the account's own keys would not open it)
  if (offer?.asked) return first;

  return unlockAndDecrypt(armored, keys, options);
}

/**
 * Open a message with a key just copied from another account. Everything else
 * hears of the new key only then: the reader loads its message again, and
 * would otherwise ask for the same passphrase a second time.
 */
async function decryptWithReusedKey(
  armored: string,
  key: PgpKey,
  options: DecryptOptions,
): Promise<DecryptResult> {
  const account = options.account || Local.get('email') || 'default';
  if (isActiveAccount(account)) refreshSyncWorkerPgpKeys();
  try {
    // Unlocked for the other account already: no passphrase needed
    await unlockPgpKey({ keyName: key.name, keyValue: key.value, account } as UnlockOptions).catch(
      () => {},
    );
    const opened = await decryptInWorker(armored, options);
    return opened.success ? opened : await unlockAndDecrypt(armored, [key], options);
  } finally {
    clearPgpKeyCache();
    void invalidatePgpCachedBodies(account);
  }
}

async function unlockAndDecrypt(
  armored: string,
  keys: PgpKey[],
  options: DecryptOptions,
): Promise<DecryptResult> {
  const allowPrompt = options.allowPrompt !== false;
  const account = options.account || Local.get('email') || 'default';
  let lastUnlockError: string | undefined;

  for (const key of keys) {
    const cacheId = keyCacheId(account, key.name);
    let passphrase = passphraseCache.get(cacheId);
    if (!passphrase) {
      passphrase = getStoredPassphrase(account, key.name) || undefined;
      if (passphrase) {
        passphraseCache.set(cacheId, passphrase);
      }
    }

    // Check if this key needs a passphrase (some PGP keys are unprotected)
    let needsPassphrase = keyNeedsPassphraseCache.get(cacheId);
    if (needsPassphrase === undefined) {
      try {
        const checkResult = (await unlockPgpKey({
          keyName: key.name,
          keyValue: key.value,
          account,
          checkOnly: true,
        } as UnlockOptions)) as UnlockResult;

        if (
          checkResult.success &&
          checkResult.alreadyUnlocked &&
          checkResult?.needsPassphrase === false
        ) {
          debugLog(`[PGP] Key "${key.name}" is unprotected, unlocked without passphrase`);
          keyNeedsPassphraseCache.delete(cacheId);
          await unlockPgpKey({
            keyName: key.name,
            keyValue: key.value,
            account,
            checkOnly: false,
          } as UnlockOptions);
          continue;
        }

        needsPassphrase = checkResult?.needsPassphrase !== false;
        if (needsPassphrase) {
          keyNeedsPassphraseCache.set(cacheId, true);
        } else {
          keyNeedsPassphraseCache.delete(cacheId);
        }

        if (!needsPassphrase && checkResult?.success === false) {
          clearSavedPassphrase(account, key.name);
          lastUnlockError =
            checkResult?.error ||
            i18n.t('ui.messages.mailService.keyNotUsable', { name: key.name });
          debugWarn(`[PGP] Key "${key.name}" is not a usable private key:`, lastUnlockError);
          continue;
        }
      } catch {
        needsPassphrase = true;
        keyNeedsPassphraseCache.set(cacheId, true);
      }
    }

    if (!needsPassphrase) {
      try {
        await unlockPgpKey({
          keyName: key.name,
          keyValue: key.value,
          account,
          checkOnly: false,
        } as UnlockOptions);
      } catch {
        // Ignore and allow the final decrypt attempt to surface the worker error.
      }
      continue;
    }

    while (needsPassphrase) {
      let rememberPassphrase = false;
      let promptedThisAttempt = false;

      if (!passphrase) {
        const modal = await getPassphraseModalIfAvailable(allowPrompt);
        if (!modal?.open) {
          break;
        }

        debugLog(`[PGP] [WORKER] Prompting user for passphrase for key "${key.name}"`);
        try {
          const res = await withTimeout(
            modal.open(key.name || 'PGP key'),
            PASSPHRASE_MODAL_TIMEOUT,
            'Passphrase modal',
          );
          passphrase = res?.passphrase?.trim();
          rememberPassphrase = res?.remember !== false;
          promptedThisAttempt = true;

          if (!passphrase) {
            break;
          }
        } catch (err: unknown) {
          const isTimeout = (err as Error)?.message?.includes('timed out');
          debugLog(
            `[PGP] [WORKER] ${isTimeout ? 'Passphrase modal timed out' : 'User cancelled'} for key "${key.name}"`,
          );
          break;
        }
      }

      let retryableFailure = false;
      let unlockError = '';

      try {
        const result = (await unlockPgpKey({
          keyName: key.name,
          passphrase,
          keyValue: key.value,
          account,
          remember: false,
        } as UnlockOptions)) as UnlockResult;

        if (result.success) {
          debugLog(`[PGP] [WORKER] Successfully unlocked key "${key.name}" in worker`);
          if (passphrase && rememberPassphrase) {
            savePassphrase(account, key.name, passphrase);
          }
          break;
        }

        unlockError =
          result?.error || i18n.t('ui.messages.mailService.keyWrongPassphrase', { name: key.name });
        retryableFailure = result?.retryable !== false && result?.needsPassphrase !== false;
        if (!retryableFailure) {
          keyNeedsPassphraseCache.delete(cacheId);
        }
        debugWarn(`[PGP] [WORKER] Unlock rejected for key "${key.name}":`, unlockError);
      } catch (err) {
        unlockError =
          err instanceof Error ? err.message : i18n.t('ui.messages.mailService.failedToUnlockKey');
        retryableFailure = false;
        debugWarn(`[PGP] [WORKER] Failed to unlock key "${key.name}" in worker:`, err);
      }

      clearSavedPassphrase(account, key.name);
      passphrase = undefined;
      lastUnlockError = unlockError || lastUnlockError;

      if (!retryableFailure) {
        break;
      }

      if (promptedThisAttempt) {
        break;
      }

      if (!allowPrompt) {
        break;
      }
    }
  }

  return decryptInWorker(armored, options, lastUnlockError);
}

async function decryptInWorker(
  armored: string,
  options: { messageId?: string; account?: string },
  lastUnlockError?: string,
): Promise<DecryptResult> {
  try {
    debugLog('[PGP] [WORKER] Requesting decryption from worker...');
    const result = (await requestPgpDecryption({
      raw: armored,
      messageId: options.messageId as string,
      account: options.account || Local.get('email') || 'default',
    })) as DecryptResult;

    if (result.success) {
      debugLog('[PGP] [WORKER] Successfully decrypted message in worker');

      return {
        success: true,
        body: result.body,
        textContent: result.textContent,
        textPart: typeof result.textPart === 'string' ? result.textPart : '',
        attachments: result.attachments,
        plaintext: typeof result.plaintext === 'string' ? result.plaintext : '',
        subject: typeof result.subject === 'string' ? result.subject : undefined,
        signed: Boolean(result.signed),
        signature: (result.signature as PgpSignatureCheck | undefined) ?? null,
      };
    } else {
      const failureMessage =
        lastUnlockError && /no unlocked keys available/i.test(result?.message || '')
          ? lastUnlockError
          : result.message;
      debugWarn('[PGP] [WORKER] Decryption failed:', result.reason, failureMessage);
      return {
        success: false,
        reason: result.reason,
        message: failureMessage,
        keyCount: result.keyCount,
      };
    }
  } catch {
    return { success: false, message: lastUnlockError };
  }
}
