/**
 * Forward Email – Notification Manager
 *
 * Bridges WebSocket events to platform-appropriate notifications:
 *   - Tauri desktop/mobile: via @tauri-apps/plugin-notification
 *   - Web browser: via the Web Notifications API
 *
 * Also manages:
 *   - Badge count (unread messages)
 *   - Notification click routing (navigate to message/folder)
 *   - Permission requests
 *   - Notification grouping and deduplication
 *
 * Hardening:
 *   - All string fields from WebSocket payloads are sanitised before display.
 *   - Badge counts are bounds-checked.
 *   - Deduplication map is size-limited to prevent memory exhaustion.
 *   - Notification data paths are validated against an allowlist of prefixes.
 */

import { WS_EVENTS } from './websocket-client';
import { isTauri, isTauriMacOS, isTauriMobile } from './platform.js';
import {
  canRevokePermission,
  getPermissionState,
  notify,
  requestPermission,
  revokePermission,
} from './notification-bridge.js';
import { setBadgeCount as tauriBadge } from './tauri-bridge.js';
import { isDemoMode } from './demo-mode.js';
import { updateFaviconBadge } from './favicon-badge.js';
import { requireMailBackend } from '../backends';
import { decodeMimeHeader } from './mime-utils.js';
import { i18n } from './i18n';
import { extractFromField, extractRecipientsField } from './sync-helpers.ts';
import { extractEmail } from './address.ts';
import { Accounts, Local } from './storage.js';
import { isActiveAccount, sameAccount } from './account-scope.ts';
import { createRealtimeEventCoalescer } from './realtime-event-coalescer.js';
import {
  normalizeFlagAction,
  normalizeIdentifier,
  normalizeStringList,
  normalizeUidList,
} from './realtime-payload.js';
import { openNotificationTarget } from './notification-open.ts';
import { isLockEnabled, isVaultLocked } from './crypto-store.js';
import { SETTINGS_REGISTRY } from '../stores/settingsRegistry.ts';
import { sharePushPreviewWithServiceWorker } from './web-push.js';
import { loadNotificationRules, newMailMayAlert } from './notification-rules.ts';

// ── What a new-mail alert may show ─────────────────────────────────────────
// Settings > Privacy & Security, one level for while App Lock has the app
// locked and one for the rest of the time (unlocked, or no App Lock).

function savedPreview(id) {
  const def = SETTINGS_REGISTRY[id];
  return def.localParse(Local.get(def.localKey) ?? def.defaultValue);
}

/** The level that applies right now: 'full', 'sender_subject', 'sender' or 'none'. */
export function notificationPreviewLevel() {
  return savedPreview(
    isVaultLocked() ? 'notification_preview_locked' : 'notification_preview_unlocked',
  );
}

/**
 * The level for an alert drawn while the app is not running at all (the
 * phone's own background look, backends/mail-background.ts): the one for a
 * locked app when App Lock is on, since the app locks while it is away.
 */
export function backgroundPreviewLevel() {
  return savedPreview(
    isLockEnabled() ? 'notification_preview_locked' : 'notification_preview_unlocked',
  );
}

/**
 * A folder, calendar or contact alert's text, left out when the level is
 * 'none' (its title already says what kind of change it is).
 */
function detailText(text) {
  return notificationPreviewLevel() === 'none' ? '' : text;
}

/**
 * The parts of a new-mail alert the level allows. `from` (the sender) and
 * `about` (the subject) are what a toast names after "New email".
 */
export function newMailWording(displayName, subject, snippet, level = notificationPreviewLevel()) {
  const showSender = level !== 'none';
  const showSubject = level === 'full' || level === 'sender_subject';
  return {
    showSender,
    title: showSender ? displayName : i18n.t('ui.messages.notifications.newEmail'),
    body: !showSubject ? '' : level === 'full' && snippet ? `${subject}\n${snippet}` : subject,
    from: showSender ? displayName : '',
    about: showSubject ? subject : '',
  };
}

/** "New email", with what the wording allows and, when given, the account. */
function newMailText({ from, about }, account = '') {
  const params = { name: from, subject: about, account };
  if (from && account) {
    return about
      ? i18n.t('ui.messages.notifications.newEmailForFromAbout', params)
      : i18n.t('ui.messages.notifications.newEmailForFrom', params);
  }
  if (from) {
    return about
      ? i18n.t('ui.messages.notifications.newEmailFromAbout', params)
      : i18n.t('ui.messages.notifications.newEmailFrom', params);
  }
  return about
    ? i18n.t('ui.messages.notifications.newEmailAbout', params)
    : i18n.t('ui.messages.notifications.newEmail');
}

/**
 * The browser's service worker draws Web Push alerts with no page to ask, so
 * it is told the levels, the lock state, the quiet hours and the muted
 * accounts whenever any of them changes.
 */
export function shareNotificationPreview() {
  // The phone's own background look is told the same (mail-background.ts).
  if (isTauriMobile) {
    void import('../backends/mail-background')
      .then((background) => background.syncBackgroundAccounts())
      .catch(() => {});
    // So are the UnifiedPush alerts Android draws while the app is away.
    void import('./unified-push.js')
      .then((push) => push.setUnifiedPushPreview(backgroundPreviewLevel()))
      .catch(() => {});
  }
  sharePushPreviewWithServiceWorker({
    unlocked: savedPreview('notification_preview_unlocked'),
    locked: savedPreview('notification_preview_locked'),
    lockEnabled: isLockEnabled(),
    lockedNow: isVaultLocked(),
    rules: loadNotificationRules(),
  });
}

let previewSharingInstalled = false;
function installPreviewSharing() {
  if (previewSharingInstalled || typeof window === 'undefined') return;
  previewSharingInstalled = true;
  shareNotificationPreview();
  window.addEventListener('fe:lock-state-changed', shareNotificationPreview);
}

// ── In-app toast reference ─────────────────────────────────────────────────
// Set from main.ts via setNotificationToasts() — same pattern as
// setDemoToasts() and setIndexToasts().
let _toasts = null;

/**
 * Provide the toast host so new-message events can show an in-app toast
 * in addition to the OS-level notification.
 */
export function setNotificationToasts(toasts) {
  _toasts = toasts;
  installUnmatchedTapNotice();
}

// A tapped push named an alias no signed-in account claims
// (push-notifications.js). The app stays on the current view, so tell the
// user why nothing opened.
let unmatchedTapNoticeInstalled = false;

function installUnmatchedTapNotice() {
  if (unmatchedTapNoticeInstalled || typeof window === 'undefined') return;
  unmatchedTapNoticeInstalled = true;
  // The window came forward soon after a notification for another account,
  // which may or may not have been a click on it (notification-bridge cannot
  // tell on desktop). Offer it rather than switching the account on screen.
  window.addEventListener('fe:notification-other-account', (event) => {
    const target = event?.detail;
    if (!target?.account) return;
    const account = sanitizePlain(target.account, MAX_TITLE_LEN);
    _toasts?.show?.(i18n.t('ui.messages.notifications.newEmailFor', { account }), 'info', 8000, {
      label: i18n.t('ui.messages.notifications.open'),
      callback() {
        openNotificationTarget(target);
      },
    });
  });
  window.addEventListener('fe:notification-unmatched', () => {
    _toasts?.show?.(i18n.t('ui.messages.notifications.unmatched'), 'info', 6000);
  });
}

// ── Input sanitisation ──────────────────────────────────────────────────────

const MAX_TITLE_LEN = 256;
const MAX_BODY_LEN = 1024;
const MAX_TAG_LEN = 128;
const MAX_PATH_LEN = 256;

function sanitize(value, maxLen) {
  if (typeof value !== 'string') return '';
  return (
    value
      .slice(0, maxLen)
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
  );
}

/**
 * Plain-text sanitisation for native (Tauri) notifications.
 * Strips control chars but does NOT HTML-encode — native notifications are plain text.
 */
function sanitizePlain(value, maxLen) {
  if (typeof value !== 'string') return '';
  return (
    value
      .slice(0, maxLen)
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
  );
}

/**
 * Extract just the display name from a "Name <email>" string.
 * Returns the name only, or the email if no name part exists.
 */
function extractDisplayName(fromStr) {
  if (typeof fromStr !== 'string') return '';
  const trimmed = decodeMimeHeader(fromStr).trim();
  const angleBracket = trimmed.indexOf('<');
  if (angleBracket > 0) {
    const name = trimmed
      .slice(0, angleBracket)
      .trim()
      .replace(/^["']|["']$/g, '');
    if (name) return name;
  }
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parse From and Subject from a raw EML string's headers.
 * Only reads the header block (before the first blank line).
 */
function parseEmlHeaders(eml) {
  if (typeof eml !== 'string') return {};
  const headerEnd = eml.indexOf('\r\n\r\n');
  const headerBlock = headerEnd > 0 ? eml.slice(0, headerEnd) : eml.slice(0, 4096);
  // Unfold continuation lines (lines starting with whitespace)
  const unfolded = headerBlock.replace(/\r\n[ \t]+/g, ' ');
  const result = {};
  for (const line of unfolded.split('\r\n')) {
    const match = line.match(/^(From|Subject):\s*(.+)/i);
    if (match) {
      const key = match[1].toLowerCase();
      if (!result[key]) result[key] = decodeMimeHeader(match[2]).trim();
    }
  }
  return result;
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function decodeICalText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').trim();
}

function extractIcalSummary(ical) {
  if (typeof ical !== 'string' || !ical.trim()) return '';
  const match = ical.match(/^SUMMARY(?:;[^:\r\n]+)*:(.+)$/im);
  return match ? decodeICalText(match[1]) : '';
}

function extractCalendarItemId(data) {
  if (!data || typeof data !== 'object') return '';
  return firstNonEmpty(
    data.id,
    data.uid,
    data.event_id,
    data.eventId,
    data.event?.id,
    data.event?.uid,
    data.event?.event_id,
    data.calendarEvent?.id,
    data.calendarEvent?.uid,
    data.resource?.id,
    data.resource?.uid,
  );
}

function extractCalendarComponentType(data) {
  if (!data || typeof data !== 'object') return '';
  return firstNonEmpty(
    data.componentType,
    data.component_type,
    data.event?.componentType,
    data.event?.component_type,
    data.calendarEvent?.componentType,
    data.calendarEvent?.component_type,
    data.resource?.componentType,
    data.resource?.component_type,
  ).toUpperCase();
}

function extractCalendarSummary(data) {
  if (!data || typeof data !== 'object') return '';
  return firstNonEmpty(
    data.summary,
    data.title,
    data.name,
    data.event?.summary,
    data.event?.title,
    data.event?.name,
    data.calendarEvent?.summary,
    data.calendarEvent?.title,
    data.calendarEvent?.name,
    data.resource?.summary,
    data.resource?.title,
    extractIcalSummary(data.ical),
    extractIcalSummary(data.event?.ical),
    extractIcalSummary(data.calendarEvent?.ical),
    extractIcalSummary(data.resource?.ical),
  );
}

function buildCalendarNotificationData(data, isTask = false) {
  const id = extractCalendarItemId(data);
  const hash = id ? `${isTask ? '#task=' : '#event='}${encodeURIComponent(String(id))}` : '';
  const payload = { path: '#calendar' };
  const url = buildDeepLink(`/calendar${hash}`);
  if (url) payload.url = url;
  if (id) payload.itemId = String(id);
  const account = data?._account || Local.get('email') || '';
  if (account) payload.account = account;
  return payload;
}

function extractContactId(data) {
  if (!data || typeof data !== 'object') return '';
  return firstNonEmpty(
    data.id,
    data.uid,
    data.contact_id,
    data.contactId,
    data.contact?.id,
    data.contact?.uid,
    data.contact?.contact_id,
  );
}

function extractContactName(data) {
  if (!data || typeof data !== 'object') return '';
  return firstNonEmpty(
    data.name,
    data.full_name,
    data.contact?.fn,
    data.contact?.name,
    data.contact?.full_name,
    data.contact?.email,
    data.email,
  );
}

function buildContactNotificationData(data) {
  const id = extractContactId(data);
  const hash = id ? `#contact=${encodeURIComponent(String(id))}` : '';
  const payload = { path: '#contacts' };
  const url = buildDeepLink(`/contacts${hash}`);
  if (url) payload.url = url;
  if (id) payload.itemId = String(id);
  const account = data?._account || Local.get('email') || '';
  if (account) payload.account = account;
  return payload;
}

const ALLOWED_APP_PATH_PREFIXES = ['/calendar', '/contacts', '/mailbox/settings'];

function sanitizeAppPath(path) {
  if (typeof path !== 'string') return '';
  const cleaned = sanitizePlain(path, MAX_PATH_LEN);
  if (ALLOWED_APP_PATH_PREFIXES.some((prefix) => cleaned.startsWith(prefix))) {
    return cleaned;
  }
  return '';
}

function buildDeepLink(path) {
  const cleaned = sanitizeAppPath(path);
  if (!cleaned) return '';
  return `forwardemail://${cleaned.replace(/^\//, '')}`;
}

function sanitizeUrl(url) {
  if (typeof url !== 'string') return '';
  try {
    const parsed = new URL(url);
    // Only allow https URLs
    if (parsed.protocol !== 'https:') return '';
    // Only allow known domains
    if (
      parsed.hostname !== 'github.com' &&
      parsed.hostname !== 'forwardemail.net' &&
      !parsed.hostname.endsWith('.forwardemail.net')
    ) {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

// ── Notification dedup (persisted across app restarts) ──────────────────────
//
// Each tag identifies one specific event: a message UID, a mailbox path, a
// calendar item, a release version. Any given tag should fire at most once.
// The map is persisted to localStorage and reloaded on startup so that an
// Android app reopen (which reconnects the WebSocket and replays the same
// NEW_MESSAGE / push events) doesn't re-notify things the user already saw.
// A long TTL means "notified once, don't notify again" rather than a short
// same-session window; the old behavior lost all tracking on app close.

const recentNotifications = new Map();
const DEDUP_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
const MAX_DEDUP_ENTRIES = 500;
const DEDUP_STORAGE_KEY = 'fe_notified_tags';

function loadRecentNotifications() {
  try {
    const raw = localStorage.getItem(DEDUP_STORAGE_KEY);
    if (!raw) return;
    const entries = JSON.parse(raw);
    if (!entries || typeof entries !== 'object') return;
    const now = Date.now();
    for (const [tag, ts] of Object.entries(entries)) {
      if (typeof ts === 'number' && now - ts < DEDUP_TTL_MS) {
        recentNotifications.set(tag, ts);
      }
    }
  } catch {
    // ignore malformed / unavailable storage
  }
}

function persistRecentNotifications() {
  try {
    localStorage.setItem(
      DEDUP_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(recentNotifications)),
    );
  } catch {
    // ignore quota / unavailable storage
  }
}

loadRecentNotifications();

function isDuplicate(tag) {
  if (!tag) return false;
  const now = Date.now();
  const last = recentNotifications.get(tag);
  if (last !== undefined && now - last < DEDUP_TTL_MS) return true;

  recentNotifications.set(tag, now);

  // Prune expired entries, then bound the size (Map preserves insertion order,
  // so deleting the first key drops the oldest).
  if (recentNotifications.size > MAX_DEDUP_ENTRIES) {
    for (const [key, ts] of recentNotifications) {
      if (now - ts > DEDUP_TTL_MS) recentNotifications.delete(key);
    }
    while (recentNotifications.size > MAX_DEDUP_ENTRIES) {
      const oldest = recentNotifications.keys().next().value;
      if (oldest === undefined) break;
      recentNotifications.delete(oldest);
    }
  }

  persistRecentNotifications();
  return false;
}

// The tag of a change to something that can change again. The server's
// timestamp is part of it: a replay of the same change is still shown once,
// and the next change is not mistaken for it. The server also sends the user's
// own changes back, so these are only announced while the user is not in the
// app, which shows the change itself.
function changeTag(prefix, id, data) {
  const change = [prefix, data.timestamp, id || Date.now()].filter(Boolean).join('-');
  return sanitize(change, MAX_TAG_LEN);
}

// ── Permission ──────────────────────────────────────────────────────────────

let permissionGranted = false;

/**
 * Ask for notification permission. On the web this must run from a click or
 * key handler (Settings, or the offer toast below); browsers ignore or
 * auto-deny a request no user action started.
 */
export async function requestNotificationPermission() {
  if (isDemoMode()) {
    permissionGranted = false;
    return false;
  }

  const result = await requestPermission();
  permissionGranted = result === 'granted';
  // In a browser, allowing notifications is also what Web Push waits for;
  // subscribe now rather than on the next start. If push cannot register,
  // this permission still lets the open app show new mail. Either way the
  // push card in Settings reads its status again.
  if (!isTauri) {
    import('./push-notifications.js')
      .then(async ({ syncPushNotifications, refreshPushStatus }) => {
        if (permissionGranted) await syncPushNotifications({ retry: true }).catch(() => {});
        refreshPushStatus();
      })
      .catch(() => {});
  }
  return permissionGranted;
}

/**
 * Whether Settings can turn notifications off itself. Only where the app
 * keeps the permission (the terminal client); browsers and the operating
 * systems keep it in their own settings.
 */
export function canTurnOffNotifications() {
  return canRevokePermission();
}

export async function turnOffNotifications() {
  const turnedOff = await revokePermission();
  if (turnedOff) permissionGranted = false;
  return turnedOff;
}

/** 'granted' | 'denied' | 'default' | 'unsupported', without prompting. */
export async function getNotificationPermissionState() {
  if (isDemoMode()) return 'unsupported';
  try {
    return await getPermissionState();
  } catch {
    return 'unsupported';
  }
}

const PERMISSION_OFFERED_KEY = 'notification_permission_offered';

/**
 * Called once the realtime connection is up. The native apps ask for
 * permission directly, as before. On the web a prompt nobody clicked for is
 * blocked, so the app offers it in a toast instead: its button is the user
 * action the browser needs. The offer is made once per device; Settings keeps
 * a permanent button.
 */
export async function initNotificationPermission() {
  if (isDemoMode()) return false;
  if (isTauri) return requestNotificationPermission();

  const state = await getNotificationPermissionState();
  if (state === 'granted') {
    permissionGranted = true;
    return true;
  }
  if (state !== 'default' || Local.get(PERMISSION_OFFERED_KEY) || !_toasts?.show) return false;

  // The app often starts in a background tab or window. An offer made there
  // expires unseen and uses up the only one, so wait until the user is here.
  if (!userIsInApp()) {
    whenUserReturns(() => {
      initNotificationPermission().catch(() => {});
    });
    return false;
  }

  Local.set(PERMISSION_OFFERED_KEY, '1');
  _toasts.show(i18n.t('ui.messages.notifications.permissionOffer'), 'info', 15000, {
    label: i18n.t('ui.messages.notifications.turnOn'),
    callback() {
      requestNotificationPermission()
        .then((granted) => {
          _toasts?.show?.(
            granted
              ? i18n.t('ui.messages.notifications.permissionOn')
              : i18n.t('ui.messages.notifications.permissionOff'),
            granted ? 'success' : 'info',
          );
        })
        .catch(() => {});
    },
  });
  return false;
}

// ── Show Notification ───────────────────────────────────────────────────────

/**
 * Show a system notification. Resolves true when one was handed to the OS
 * (or was a duplicate of one already shown), false when it could not be:
 * no permission, no notification support, or the OS call failed.
 */
async function showNotification({ title, body, tag, icon, data, channelId }) {
  try {
    if (isDemoMode()) return false;
    if (!isTauri) {
      // Re-read every time: the user can revoke or grant it at any moment,
      // and asking without a click would be ignored anyway.
      permissionGranted = (await getNotificationPermissionState()) === 'granted';
      if (!permissionGranted) return false;
    } else if (!permissionGranted) {
      const granted = await requestNotificationPermission();
      if (!granted) return false;
    }

    if (isDuplicate(tag)) return true;

    return (await notify({ title, body, tag, icon, data, channelId })) !== false;
  } catch (err) {
    // Swallow errors to prevent unhandled rejections from crashing iOS
    // WKWebView.  Callers (handleMailboxCreated, handleNewRelease, etc.)
    // invoke this without await, so any rejection would be unhandled.
    console.warn('[notification-manager] showNotification failed:', err);
    return false;
  }
}

// ── Mail that arrived while nobody could be told ────────────────────────────
//
// When the app is in the background and no system notification can be shown
// (permission not granted, notifications unsupported, the OS call failed),
// the message is remembered and summarised in a toast as soon as the user
// comes back, so new mail is never announced to an empty room.

const MAX_MISSED = 50;
let missedMessages = [];
let missedListenersInstalled = false;

function userIsInApp() {
  const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
  // A phone app on screen is in use even when its web view is not the native
  // first responder (document.hasFocus() can be false then), so focus only
  // counts on the web and the desktop apps, where windows sit side by side.
  return visible && (isTauriMobile || appHasFocus());
}

function flushMissedMessages() {
  if (!missedMessages.length || !userIsInApp() || !_toasts?.show) return;
  const missed = missedMessages;
  missedMessages = [];
  const latest = missed[missed.length - 1];
  // Worded for the lock state the user returns to, not the one it arrived in.
  const { from, about } = newMailWording(latest.displayName, latest.subject, '');
  const count = missed.length;
  const message =
    count === 1
      ? newMailText({ from, about })
      : from
        ? about
          ? i18n.t('ui.messages.notifications.missedLatestFromAbout', {
              count,
              name: from,
              subject: about,
            })
          : i18n.t('ui.messages.notifications.missedLatestFrom', { count, name: from })
        : i18n.t('ui.messages.notifications.missed', { count });
  _toasts.show(message, 'info', 10000, {
    label: i18n.t('ui.messages.notifications.view'),
    callback() {
      openNotificationTarget(latest.target);
    },
  });
}

function installMissedListeners() {
  if (missedListenersInstalled || typeof window === 'undefined') return;
  missedListenersInstalled = true;
  const flushSoon = () => setTimeout(flushMissedMessages, 0);
  window.addEventListener('focus', flushSoon);
  document.addEventListener('visibilitychange', flushSoon);
}

/** Run `callback` once, the next time the user is in the app. */
function whenUserReturns(callback) {
  if (typeof window === 'undefined') return;
  const check = () => {
    setTimeout(() => {
      if (!userIsInApp()) return;
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
      callback();
    }, 0);
  };
  window.addEventListener('focus', check);
  document.addEventListener('visibilitychange', check);
}

function rememberMissedMessage(entry) {
  // The same message can arrive twice (a replayed socket event, or push and
  // socket copies the coalescer did not pair); count it once.
  if (entry.tag && missedMessages.some((missed) => missed.tag === entry.tag)) return;
  missedMessages.push(entry);
  if (missedMessages.length > MAX_MISSED) missedMessages = missedMessages.slice(-MAX_MISSED);
  installMissedListeners();
}

// ── Badge Count ─────────────────────────────────────────────────────────────

const MAX_BADGE = 99_999;
let currentBadge = 0;

export async function setBadgeCount(count) {
  // Bounds-check
  const n = typeof count === 'number' ? count : 0;
  currentBadge = Math.max(0, Math.min(Math.round(n), MAX_BADGE));

  if (isTauri) {
    tauriBadge(currentBadge);
    return;
  }

  // Web badge API (Chrome 81+)
  if ('setAppBadge' in navigator) {
    try {
      if (currentBadge > 0) {
        await navigator.setAppBadge(currentBadge);
      } else {
        await navigator.clearAppBadge();
      }
    } catch {
      // ignore
    }
  }

  // Favicon badge (all browsers)
  updateFaviconBadge(currentBadge);
}

export function getBadgeCount() {
  return currentBadge;
}

/**
 * Atomically increment or decrement the badge count.
 * Avoids read-then-write races when multiple events fire concurrently.
 */
export async function incrementBadge(delta) {
  const newCount = Math.max(0, Math.min(currentBadge + delta, MAX_BADGE));
  await setBadgeCount(newCount);
}

/**
 * Initialise the badge count from the mailbox store's INBOX unread count.
 * Call once after the mailbox store has loaded folders.
 * This ensures the badge reflects reality on app start, not just WS deltas.
 */
export async function initBadgeFromStore() {
  try {
    const { get } = await import('svelte/store');
    const { mailboxStore } = await import('../stores/mailboxStore');
    const folders = get(mailboxStore.state.folders) || [];
    const inbox = folders.find((f) => f.path?.toUpperCase?.() === 'INBOX');
    if (inbox && typeof inbox.count === 'number' && inbox.count >= 0) {
      await setBadgeCount(inbox.count);
    }
  } catch {
    // Store may not be ready yet — badge will sync from WS events
  }
}

// ── Event -> Notification Mapping ───────────────────────────────────────────

// Last-resort name-based fallback for folders that should never trigger
// new-message notifications. Primary detection uses the IMAP specialUse flag
// and the mailbox store's resolved Sent/Drafts paths (see handleNewMessage).
const SILENT_FOLDERS = new Set([
  'DRAFTS',
  'DRAFT',
  'SENT',
  'SENT MAIL',
  'SENT MESSAGES',
  'SENT ITEMS',
  'ARCHIVE',
  'ARCHIVES',
  'ALL MAIL',
  'JUNK',
  'JUNK EMAIL',
  'SPAM',
  'TRASH',
  'BIN',
  'DELETED ITEMS',
  'DELETED MESSAGES',
]);

const SILENT_SPECIAL_USE = new Set([
  '\\Sent',
  '\\Drafts',
  '\\Archive',
  '\\Junk',
  '\\Trash',
  '\\All',
]);

// IMAP servers can deliver messages already marked \Seen when another client
// APPENDed/COPYed them (e.g. Thunderbird migrating mail). A genuine new
// delivery is never pre-read, so this catches cross-folder copies of already
// read mail across all folders — including Inbox.
const hasSeenFlag = (msg) => {
  const flags = msg?.flags;
  if (!Array.isArray(flags)) return false;
  return flags.some((f) => typeof f === 'string' && f.toLowerCase() === '\\seen');
};

/**
 * Resolve the mailbox identifier from a newMessage WS payload to the matching
 * folder record.  The server may send a MongoDB ObjectId or a path string
 * (e.g. "INBOX", "Drafts").  Returns `{ path, specialUse }` — specialUse is
 * the IMAP attribute ('\\Sent', '\\Drafts', etc.) when the folder is labelled,
 * null otherwise.
 */
async function resolveMailbox(identifier) {
  if (!identifier) return { path: 'INBOX', specialUse: null };
  try {
    const { get } = await import('svelte/store');
    const { mailboxStore } = await import('../stores/mailboxStore');
    const folders = get(mailboxStore.state.folders) || [];
    const match =
      folders.find((f) => String(f.id) === identifier) ||
      folders.find((f) => String(f._id) === identifier) ||
      folders.find((f) => f.path?.toUpperCase?.() === identifier.toUpperCase());
    if (match) return { path: match.path || identifier, specialUse: match.specialUse || null };
  } catch {
    // Store may not be ready — fall through to raw value
  }
  return { path: identifier, specialUse: null };
}

/**
 * Find a specific message in a MessageList response by id/uid or Message-ID.
 * Returns null when the message isn't queryable yet (indexer lag).
 *
 * `subject` is a fallback identity, used only when the event carried no id at
 * all. Deliveries that land in temporary storage are announced without one (the
 * message has no id until it is synced into the alias database), so an
 * id-only match can never resolve those, which is what left them showing
 * "Unknown sender" permanently. Matching on subject is narrower than it looks
 * here: the caller only reaches this path when the sender is missing, the list
 * is a handful of the newest messages in one folder, and the alternative is
 * displaying nothing. Deliberately NOT falling back to list[0]: during indexer
 * lag the newest queryable message is usually the *previous* one, so that would
 * attribute the notification to the wrong sender.
 */
function findMessageInList(res, { id, messageId, subject }) {
  const list = res?.Result?.List || res?.Result || res || [];
  if (!Array.isArray(list)) return null;

  const identityMatch = list.find((m) => {
    if (id != null && String(m?.id ?? m?.uid ?? m?.Uid) === String(id)) return true;
    if (messageId && (m?.message_id || m?.MessageId) === messageId) return true;
    return false;
  });
  if (identityMatch) return identityMatch;

  // Only when there was no identifier to match on in the first place, never as
  // a consolation prize for an identifier that simply didn't match yet.
  if (id == null && !messageId && typeof subject === 'string' && subject.trim()) {
    const wanted = subject.trim();
    return list.find((m) => String(m?.subject ?? m?.Subject ?? '').trim() === wanted) || null;
  }

  return null;
}

const SENDER_RECONCILE_DELAYS_MS = [5000, 15000, 30000];

/**
 * When a delivery arrives with no usable sender in the WS payload, the
 * optimistic row renders as "Unknown" and stays that way: the backend indexer
 * lags delivery by 10-30s, so the immediate refresh comes back without this
 * message and nothing later corrects the row until the user leaves and
 * reopens the folder. Poll a few times until the indexer catches up, then
 * patch the row in place. Stops early if the row is gone or already shows a
 * real sender (a full reload replaced it with server data).
 */
function scheduleSenderReconcile({ id, mailbox, messageId, account }) {
  (async () => {
    for (const delay of SENDER_RECONCILE_DELAYS_MS) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if ((Local.get('email') || 'default') !== account) return;
      try {
        const { get } = await import('svelte/store');
        const { mailboxStore } = await import('../stores/mailboxStore');
        const current = get(mailboxStore.state.messages) || [];
        const row = current.find((m) => String(m.id) === String(id));
        if (!row) return;
        if (row.from && row.from !== 'Unknown') return;

        // Deliberately NOT lightweight: resolving the sender is the entire
        // point of this request, and lightweight responses may omit From
        // (see api-capabilities). Ten messages is a cheap enough full fetch.
        // The account checked above: the awaits since then leave time for a switch.
        if (!isActiveAccount(account)) return;
        const res = await requireMailBackend(account).requestMessageList({
          folder: mailbox,
          page: 1,
          limit: 10,
        });
        const match = findMessageInList(res, { id, messageId });
        if (!match) continue;
        const from = extractFromField(match);
        if (!from) continue;

        // Re-read the list: the fetch awaited above may have raced a reload.
        const latest = get(mailboxStore.state.messages) || [];
        const idx = latest.findIndex((m) => String(m.id) === String(id));
        if (idx === -1) return;
        if (latest[idx].from && latest[idx].from !== 'Unknown') return;
        const updated = [...latest];
        updated[idx] = {
          ...updated[idx],
          from,
          snippet: updated[idx].snippet || match.snippet || match.preview || '',
        };
        mailboxStore.state.messages.set(updated);
        return;
      } catch {
        // Transient failure, try again on the next delay.
      }
    }
  })().catch(() => {});
}

/**
 * Insert a freshly delivered message into the in-memory mailboxStore when the
 * user is currently viewing the destination folder. The shape mirrors what
 * `normalizeMessage` in sync-helpers.ts produces so the row renders correctly
 * before the next loadMessages() reconciles with the server.
 *
 * No-op when the affected folder isn't the active one — refreshFolder() in
 * websocket-updater handles cache invalidation for the non-active case.
 */
async function prependNewMessageToStore({ msg, mailbox, from, subject, uid, account }) {
  if (!uid && !msg?.id) return;
  // The multi-account WS manager routes every signed-in account's events
  // through this handler, but the on-screen message list belongs to the
  // active account only. The folder-name check below is not enough on its
  // own: INBOX matches INBOX for every account, so without this gate a
  // delivery for another account gets inserted into (and stamped as) the
  // active account's list. Events with no account tag are treated as active,
  // matching isActiveAccount() in websocket-updater. routeNotificationEvent
  // applies the same gate one level up; this stays as a local invariant so the
  // function is safe to call from anywhere, not only from that one caller.
  if (!isActiveAccount(account, { treatUnknownAsActive: true })) return;
  try {
    const { get } = await import('svelte/store');
    const { mailboxStore } = await import('../stores/mailboxStore');
    const currentFolder = get(mailboxStore.state.selectedFolder);
    if (!currentFolder || !mailbox) return;
    if (currentFolder.toUpperCase() !== String(mailbox).toUpperCase()) return;

    const id = String(msg?.id ?? msg?.Uid ?? msg?.uid ?? uid);
    const messages = get(mailboxStore.state.messages) || [];
    if (messages.some((m) => String(m.id) === id)) return;

    const flags = Array.isArray(msg?.flags) ? msg.flags : [];
    const dateRaw =
      msg?.created_at ||
      msg?.Date ||
      msg?.date ||
      msg?.internal_date ||
      msg?.header_date ||
      msg?.received_at ||
      null;
    const parsedDate = dateRaw ? new Date(dateRaw) : null;
    const dateMs =
      parsedDate && Number.isFinite(parsedDate.getTime()) ? parsedDate.getTime() : Date.now();

    const to = extractRecipientsField(msg, 'to');
    const cc = extractRecipientsField(msg, 'cc');
    const bcc = extractRecipientsField(msg, 'bcc');
    const replyTo = extractRecipientsField(msg, 'replyTo');

    const envelope = {
      id,
      uid: msg?.uid ?? msg?.Uid ?? null,
      // The account tag lives on the top-level WS event, not on data.message,
      // so it is threaded in as a parameter. Reading msg._account here always
      // came back undefined and mis-stamped rows with the active account.
      account: account || Local.get('email') || 'default',
      folder: currentFolder,
      date: dateMs,
      dateMs,
      from: from || 'Unknown',
      to,
      cc,
      bcc,
      replyTo,
      reply_to: replyTo,
      nodemailer: msg?.nodemailer || null,
      subject: subject || '(No subject)',
      normalizedSubject: subject || '',
      snippet: msg?.snippet || msg?.preview || '',
      flags,
      is_unread: !flags.some((f) => typeof f === 'string' && f.toLowerCase() === '\\seen'),
      is_starred: flags.some((f) => typeof f === 'string' && f.toLowerCase() === '\\flagged'),
      has_attachment: Boolean(msg?.has_attachment || msg?.hasAttachments),
      message_id: msg?.message_id || msg?.MessageId || msg?.['Message-ID'] || null,
      updatedAt: Date.now(),
      __optimistic: true,
    };
    mailboxStore.state.messages.set([envelope, ...messages]);
  } catch {
    // Store not ready or shape change — silently fall back to refreshFolder()
  }
}

async function handleNewMessage(
  data,
  { suppressVisual = false, source = '', otherAccount = false } = {},
) {
  if (!data || typeof data !== 'object') return;

  // Belt-and-suspenders: wrap the entire handler so that no unhandled
  // rejection can escape.  On iOS WKWebView an unhandled rejection during
  // cold start terminates the webview process (instant crash on app open).
  try {
    await _handleNewMessageInner(data, { suppressVisual, source, otherAccount });
  } catch (err) {
    console.warn('[notification-manager] handleNewMessage error:', err);
  }
}

/**
 * Announce a message that arrived for an account with no WebSocket (a custom
 * IMAP server, see backends/imap-watch.ts). `data` is shaped like the
 * WebSocket's new-message event, so the same rules decide whether and how it
 * is shown.
 */
export function announceNewMail(data, { otherAccount = false } = {}) {
  return handleNewMessage(data, { source: 'imap', otherAccount });
}

// `otherAccount` marks a delivery for a signed-in account that is not the one
// on screen. It still gets a notice, but nothing that reads or changes the
// active account's state: the badge, the visible list and the folder lookups
// all belong to the account on screen.
async function _handleNewMessageInner(
  data,
  { suppressVisual = false, source = '', otherAccount = false } = {},
) {
  // Reconstruct a message-like object from flat push data fields when
  // data.message is missing (push-only scenario, e.g. WS disconnected).
  // The server includes sender/subject/snippet in the push data payload.
  // The key is "sender" because "from" is a reserved word in FCM data
  // payloads; older backends may still send "from" so accept both.
  if (!data.message && (data.sender || data.from || data.subject)) {
    data.message = {
      from: data.sender || data.from || '',
      subject: data.subject || '',
      snippet: data.snippet || '',
      id: data.message_id || '',
      uid: data.message_id || '',
      folder_path: data.mailbox || 'INBOX',
      object: 'message',
    };
  }

  const msg = data.message || data;
  const uid = msg.uid || msg.id;
  // The mailbox identifier lives at the top level of the WS payload
  // (data.mailbox), NOT inside data.message.
  const rawMailbox = data.mailbox || msg.mailbox || 'INBOX';
  // The folder list in the store is the active account's, so another
  // account's mailbox is taken as the path the server sent.
  const { path: mailbox, specialUse } = otherAccount
    ? { path: String(rawMailbox), specialUse: null }
    : await resolveMailbox(rawMailbox);

  // Suppress notifications for messages that aren't a fresh user-facing
  // delivery. Five signals from strongest to weakest, because server payloads
  // and folder metadata are inconsistent across providers / cold-start timing:
  //   1. Pre-\Seen flag on the arriving message — a real new delivery is
  //      never already read, so this signals an IMAP COPY/APPEND from
  //      another client (e.g. Thunderbird migrating old mail).
  //   2. IMAP specialUse flag on the folder (server-authoritative): Sent,
  //      Drafts, Archive, Junk, Trash, All.
  //   3. Path equality against the account's configured Sent/Drafts folder.
  //   4. Uppercase path match against the SILENT_FOLDERS name list.
  //   5. From-address equal to the active account email (catches Cc-to-self
  //      and any case where folder classification failed).
  if (hasSeenFlag(msg)) return;
  if (specialUse && SILENT_SPECIAL_USE.has(specialUse)) return;

  if (!otherAccount) {
    try {
      const { mailboxStore } = await import('../stores/mailboxStore');
      const sentPath = mailboxStore.actions?.getSentFolderPath?.();
      const draftsPath = mailboxStore.actions?.getDraftsFolderPath?.();
      if (mailbox && (mailbox === sentPath || mailbox === draftsPath)) return;
    } catch {
      // Store not ready — fall through to name-based filter
    }
  }

  const upperPath = (mailbox || '').toUpperCase();
  if (SILENT_FOLDERS.has(upperPath)) return;

  const fromAddr = (extractEmail(msg.from) || msg.from?.address || '').toLowerCase();
  // Use the _account tag from the event (set by websocket-manager) so we
  // correctly suppress self-sent notifications for ANY signed-in account,
  // not just the currently active one.
  const eventAccount = (data?._account || '').toLowerCase();
  const accountEmail = eventAccount || (Local.get('email') || '').toLowerCase();
  if (sameAccount(fromAddr, accountEmail)) return;

  // The badge counts the active account's unread mail.
  if (!otherAccount) incrementBadge(1);

  let from =
    msg.from?.text ||
    msg.from?.name ||
    msg.from?.address ||
    (typeof msg.from === 'string' ? msg.from : null) ||
    // Covers payload shapes the chain above misses: mailparser {value:[...]},
    // address arrays, capitalized From, sender, plus header and envelope
    // fallbacks. Real deliveries were landing here as "Unknown".
    extractFromField(msg) ||
    null;
  let subject = msg.subject || msg.Subject;

  // Legacy fallback: older servers may still include raw EML in WS payload
  if (!from && typeof msg.eml === 'string') {
    const headers = parseEmlHeaders(msg.eml);
    from = headers.from || null;
    subject = subject || headers.subject;
  }

  // Fallback: fetch from API if we still don't have sender info. Only trust
  // a result that is verifiably THIS message. The WS broadcast usually beats
  // the backend indexer, so the newest queryable message is often the
  // previous one and blindly reading list[0] would show the wrong sender.
  // Skipped for other accounts' events: Remote.request runs under the active
  // session auth, so it would search the wrong account's mailbox and the
  // subject-match fallback could attribute someone else's sender.
  const isActiveAccountEvent =
    !otherAccount && isActiveAccount(eventAccount, { treatUnknownAsActive: true });
  if (!from && isActiveAccountEvent) {
    try {
      // Deliberately NOT lightweight: this fetch exists only to recover the
      // sender, which lightweight responses may omit (see api-capabilities).
      const res = await requireMailBackend(Local.get('email') || 'default').requestMessageList({
        folder: mailbox,
        page: 1,
        limit: 5,
      });
      const match = findMessageInList(res, {
        id: msg?.id ?? msg?.Uid ?? msg?.uid ?? uid,
        messageId: msg?.message_id || msg?.MessageId || msg?.['Message-ID'] || null,
        subject,
      });
      if (match) {
        from = extractFromField(match) || null;
        subject = subject || match.subject || match.Subject;
      }
    } catch {
      // API fetch failed — show notification with whatever we have
    }
  }

  const displayName = sanitizePlain(
    extractDisplayName(from) || i18n.t('ui.messages.notifications.unknownSender'),
    MAX_TITLE_LEN,
  );
  const safeSubject = sanitizePlain(subject || i18n.t('messages.noSubject'), MAX_BODY_LEN);
  // Plain-text preview for the OS notification body. Matches the server-side
  // push format: sender as title, subject plus snippet as body.
  const safeSnippet = sanitizePlain(
    typeof msg.snippet === 'string' ? msg.snippet : '',
    MAX_BODY_LEN,
  );
  // The dedup map is persisted for three days and survives account switches, so
  // the tag has to name the account too. A UID is per-mailbox, not global:
  // without the prefix, account A's message 5 permanently suppresses account
  // B's message 5. Date.now() is the last resort only: a time-based tag is
  // unique per display, which disables dedup entirely for that message.
  const tagIdentity = uid || msg.message_id || msg.header_message_id || msg.MessageId || Date.now();
  const safeTag = sanitize(`new-message-${accountEmail}-${tagIdentity}`, MAX_TAG_LEN);

  // What opening this notification shows: the message by the id the list and
  // the API use (the same id prependNewMessageToStore gives the row), in the
  // folder it arrived in, for the account it belongs to. `uid` is the IMAP
  // UID when the event carries one, which no list row is keyed by, so a link
  // built from it found nothing and left the user on the inbox.
  const openAccount = data?._account || Local.get('email') || '';
  const openTarget = {
    account: openAccount,
    folder: mailbox || 'INBOX',
    messageId: firstNonEmpty(msg?.id, msg?.Uid, msg?.uid, uid),
  };

  // Optimistically inject the envelope into the message list if the user is
  // currently viewing the affected folder. Without this, the WS broadcast
  // arrives before the backend indexer makes the message queryable, so the
  // subsequent refreshFolder()→loadMessages() returns the old list and the
  // user only sees the new mail after folder-switch (10-30s later).
  if (!otherAccount) {
    prependNewMessageToStore({ msg, mailbox, from, subject, uid, account: data?._account }).catch(
      () => {
        // Failure here only affects the in-place refresh — refreshFolder() runs
        // separately in websocket-updater and will eventually catch up.
      },
    );
  }

  // Sender still unknown: the row above renders as "Unknown" until some
  // later reload happens to replace it. Patch it as soon as the backend
  // indexer can answer for this message.
  if (!from && !otherAccount) {
    scheduleSenderReconcile({
      id: String(msg?.id ?? msg?.Uid ?? msg?.uid ?? uid),
      mailbox,
      messageId: msg?.message_id || msg?.MessageId || msg?.['Message-ID'] || null,
      account: data?._account || Local.get('email') || 'default',
    });
  }

  // Foreground: show in-app toast only (seamless, non-intrusive).
  // Background: show OS notification only (user sees it in notification shade).
  // suppressVisual=true: OS already displayed via push — do nothing visual.
  //
  // "Foreground" means the page is visible AND its window has focus. A
  // desktop window left open behind another app, or a browser tab that is
  // visible while the user works elsewhere, is visible but unfocused: a toast
  // there is seen by nobody, so it gets the system notification instead.
  const appVisible = userIsInApp();

  // The server marks an event suppressAlert when an earlier push already
  // alerted the user for this message (the tmp storage sync-back path). The
  // data side effects above must still run so caches stay in sync, but the
  // visual must not repeat. WebSocket payloads carry a boolean, FCM data
  // payloads carry the string 'true'.
  // Held back as well for an account the user muted and during quiet hours
  // (Settings, Notifications). The mail is already in the list and counted.
  const alertSuppressed =
    suppressVisual ||
    data.suppressAlert === true ||
    data.suppressAlert === 'true' ||
    !newMailMayAlert(openAccount);

  if (alertSuppressed) {
    // OS already showed this notification via push (FCM/APNs) — skip all visuals.
  } else if (appVisible) {
    // Foreground: in-app toast only — no OS notification interruption.
    // (and no toast either where banners are turned off in Settings)
    if (loadNotificationRules().banners === false) return;
    // Mail for another signed-in account says which account it is for, since
    // the list on screen will not show it.
    const wording = newMailWording(displayName, safeSubject, '');
    const toastText = newMailText(
      wording,
      otherAccount && wording.showSender ? sanitizePlain(openAccount, MAX_TITLE_LEN) : '',
    );
    _toasts?.show?.(toastText, 'info', 5000, {
      label: i18n.t('ui.messages.notifications.view'),
      callback() {
        // The router switches to the target's account first when it is not
        // the one on screen (another account's mail, or the user changed
        // accounts during the toast's five-second lifetime).
        openNotificationTarget(openTarget);
      },
    });
  } else {
    // Background WebSocket event for an account whose new-mail alerts the
    // system draws from a push. Drawing here as well shows the same mail
    // twice. The check is for the event's own account: one whose registration
    // failed or is waiting to be redone gets the client-drawn alert. Tradeoff:
    // a push delivery outage also silences background WS alerts for that
    // account.
    if (source === 'websocket') {
      try {
        const push = await import('./push-notifications.js');
        const provider = push.getPushProviderForAccount(openAccount);
        // Firebase draws the tray notification itself before the app hears
        // about the push, and onMessageReceived never fires for an OS-drawn
        // message, so the coalescer cannot pair the two.
        if (provider === 'fcm') return;
        // The server sends new mail to iOS as an APNs alert, which iOS draws
        // while the app is in the background. macOS is left to the coalescer:
        // it draws the alert only while the app is not focused, and the push
        // reports whether it did (displayedBySystem), so a socket copy whose
        // push never arrives is still drawn here.
        if (provider === 'apns' && isTauriMobile && !isTauriMacOS) return;
        // A browser registered for Web Push gets the same alert from its
        // service worker (public/sw-sync.js), which also covers closed tabs.
        // Unless it cannot receive pushes (its push service is unreachable,
        // or it has no subscription): then this connection is the only way
        // the alert arrives.
        if (provider === 'web-push' && (await push.canReceiveWebPush())) return;
      } catch {
        // Push module unavailable (web build without push) - draw as usual.
      }
    }

    // An account on another provider, in a phone app set to look for new
    // mail in the background: the phone draws the alert itself while the
    // app is off the screen (backends/mail-background.ts). Drawing here as
    // well, in the moments the page still runs, shows the same mail twice.
    if (source === 'imap' && isTauriMobile) {
      try {
        const background = await import('../backends/mail-background');
        if (background.backgroundAnnounces()) return;
      } catch {
        // Draw as usual.
      }
    }

    // Background: show OS notification (no toast — user won't see it).
    // Sender as title, subject plus preview as body, cut down to what the
    // notification privacy setting allows.
    const wording = newMailWording(displayName, safeSubject, safeSnippet);
    const shown = await showNotification({
      title: wording.title,
      body: wording.body,
      tag: safeTag,
      channelId: 'new-mail',
      data: openTarget,
    });
    // No system notification possible: tell the user when they come back.
    if (!shown) {
      rememberMissedMessage({
        tag: safeTag,
        displayName,
        subject: safeSubject,
        target: openTarget,
      });
      flushMissedMessages();
    }
  }
}

// The badge counts unread mail in INBOX, so only an INBOX change moves it.
// `mailbox` is the mailbox id on current servers; resolve it to a path.
async function isInboxMailbox(mailbox) {
  try {
    const { get } = await import('svelte/store');
    const { mailboxStore } = await import('../stores/mailboxStore');
    const folders = get(mailboxStore.state.folders) || [];
    const folder = folders.find((f) => String(f?.id) === mailbox || f?.path === mailbox);
    return folder?.path?.toUpperCase?.() === 'INBOX';
  } catch {
    return false;
  }
}

// An immediate estimate only: the data refresh that follows the same event
// recounts unread mail and sets the badge to the real value.
function handleFlagsUpdated(data) {
  if (!data || typeof data !== 'object') return;
  const action = normalizeFlagAction(data.action);
  if (action !== 'add' && action !== 'remove') return;
  if (!normalizeStringList(data.flags).includes('\\Seen')) return;

  const count = normalizeUidList(data.uids).length || 1;
  const delta = action === 'add' ? -count : count;
  const path = normalizeIdentifier(data.path);
  const mailbox = normalizeIdentifier(data.mailbox);
  const target = path || mailbox;
  if (!target || target.toUpperCase() === 'INBOX') {
    incrementBadge(delta);
    return;
  }

  if (path) return;
  isInboxMailbox(mailbox)
    .then((isInbox) => (isInbox ? incrementBadge(delta) : undefined))
    .catch(() => {});
}

function handleMailboxCreated(data, { suppressVisual = false } = {}) {
  if (!data || typeof data !== 'object') return;
  const path = sanitize(
    data.path || data.mailbox?.path || i18n.t('ui.messages.notifications.unknown'),
    MAX_BODY_LEN,
  );
  if (suppressVisual) return;
  showNotification({
    title: i18n.t('ui.messages.notifications.folderCreatedTitle'),
    body: detailText(i18n.t('ui.messages.notifications.folderCreatedBody', { path })),
    tag: sanitize(`mailbox-created-${path}`, MAX_TAG_LEN),
    data: { path: '#folders', account: data?._account || Local.get('email') || '' },
  });
}

function handleMailboxDeleted(data, { suppressVisual = false } = {}) {
  if (!data || typeof data !== 'object') return;
  const path = sanitize(data.path || i18n.t('ui.messages.notifications.unknown'), MAX_BODY_LEN);
  if (suppressVisual) return;
  showNotification({
    title: i18n.t('ui.messages.notifications.folderDeletedTitle'),
    body: detailText(i18n.t('ui.messages.notifications.folderDeletedBody', { path })),
    tag: sanitize(`mailbox-deleted-${path}`, MAX_TAG_LEN),
    data: { path: '#folders', account: data?._account || Local.get('email') || '' },
  });
}

function handleMailboxRenamed(data, { suppressVisual = false } = {}) {
  if (!data || typeof data !== 'object') return;
  const oldPath = sanitize(data.oldPath || '', MAX_BODY_LEN);
  const newPath = sanitize(data.newPath || '', MAX_BODY_LEN);
  if (suppressVisual || userIsInApp()) return;
  showNotification({
    title: i18n.t('ui.messages.notifications.folderRenamedTitle'),
    body: detailText(`"${oldPath}" -> "${newPath}"`),
    tag: changeTag('mailbox-renamed', newPath, data),
    data: { path: '#folders', account: data?._account || Local.get('email') || '' },
  });
}

function handleCalendarEventCreated(data, { suppressVisual = false } = {}) {
  if (!data || typeof data !== 'object') return;
  const isTask = extractCalendarComponentType(data) === 'VTODO';
  const summary = sanitize(
    extractCalendarSummary(data) ||
      (isTask
        ? i18n.t('ui.messages.notifications.newTask')
        : i18n.t('ui.messages.notifications.newEvent')),
    MAX_BODY_LEN,
  );
  const itemId = extractCalendarItemId(data);
  if (suppressVisual) return;
  showNotification({
    title: isTask
      ? i18n.t('ui.messages.notifications.taskCreatedTitle')
      : i18n.t('ui.messages.notifications.eventCreatedTitle'),
    body: detailText(summary),
    tag: sanitize(`cal-event-${itemId || Date.now()}`, MAX_TAG_LEN),
    data: buildCalendarNotificationData(data, isTask),
  });
}

function handleCalendarEventUpdated(data, { suppressVisual = false } = {}) {
  if (!data || typeof data !== 'object') return;
  const isTask = extractCalendarComponentType(data) === 'VTODO';
  const summary = sanitize(
    extractCalendarSummary(data) ||
      (isTask
        ? i18n.t('ui.messages.notifications.taskUpdated')
        : i18n.t('ui.messages.notifications.eventUpdated')),
    MAX_BODY_LEN,
  );
  const itemId = extractCalendarItemId(data);
  if (suppressVisual || userIsInApp()) return;
  showNotification({
    title: isTask
      ? i18n.t('ui.messages.notifications.taskUpdatedTitle')
      : i18n.t('ui.messages.notifications.eventUpdatedTitle'),
    body: detailText(summary),
    tag: changeTag('cal-event-update', itemId, data),
    data: buildCalendarNotificationData(data, isTask),
  });
}

function handleContactCreated(data, { suppressVisual = false } = {}) {
  if (!data || typeof data !== 'object') return;
  const name = sanitize(
    extractContactName(data) || i18n.t('ui.messages.notifications.newContact'),
    MAX_BODY_LEN,
  );
  const contactId = extractContactId(data);
  if (suppressVisual) return;
  showNotification({
    title: i18n.t('ui.messages.notifications.contactAddedTitle'),
    body: detailText(name),
    tag: sanitize(`contact-${contactId || Date.now()}`, MAX_TAG_LEN),
    data: buildContactNotificationData(data),
  });
}

function handleContactUpdated(data, { suppressVisual = false } = {}) {
  if (!data || typeof data !== 'object') return;
  const name = sanitize(
    extractContactName(data) || i18n.t('ui.messages.notifications.contactUpdated'),
    MAX_BODY_LEN,
  );
  const contactId = extractContactId(data);
  if (suppressVisual || userIsInApp()) return;
  showNotification({
    title: i18n.t('ui.messages.notifications.contactUpdatedTitle'),
    body: detailText(name),
    tag: changeTag('contact-update', contactId, data),
    data: buildContactNotificationData(data),
  });
}

function handleNewRelease(data, { suppressVisual = false } = {}) {
  if (!data || typeof data !== 'object') return;

  // Users can turn off app update notifications without giving up new mail
  // notifications. The 'notify_app_updates' setting is device scoped and
  // stored by the settings registry as the string 'false' when disabled.
  // Read it through Local directly so this module stays free of the
  // settings-store dependency (it runs on the cold start path).
  try {
    if (Local.get('notify_app_updates') === 'false') return;
  } catch {
    // Fall through and show the notification.
  }

  // Unwrap the nested release object if present (server sends
  // { release: { tagName, name, body, htmlUrl, ... } } after
  // protocol fields are stripped by websocket-client.js)
  const r = data.release && typeof data.release === 'object' ? data.release : data;

  const version = sanitize(r.tagName || r.tag_name || r.version || 'new', 64);
  const name = sanitize(
    r.name || i18n.t('ui.messages.notifications.versionName', { version }),
    MAX_BODY_LEN,
  );
  const url = sanitizeUrl(r.htmlUrl || r.html_url || '');
  if (suppressVisual) return;
  showNotification({
    title: i18n.t('ui.messages.notifications.updateAvailableTitle'),
    body: i18n.t('ui.messages.notifications.updateAvailableBody', { name }),
    tag: sanitize(`release-${version}`, MAX_TAG_LEN),
    data: url ? { url } : {},
  });
}

// ── Transport routing ───────────────────────────────────────────────────────

const ROUTED_NOTIFICATION_EVENTS = new Set([
  WS_EVENTS.NEW_MESSAGE,
  WS_EVENTS.FLAGS_UPDATED,
  WS_EVENTS.MESSAGES_EXPUNGED,
  WS_EVENTS.MAILBOX_CREATED,
  WS_EVENTS.MAILBOX_DELETED,
  WS_EVENTS.MAILBOX_RENAMED,
  WS_EVENTS.CALENDAR_EVENT_CREATED,
  WS_EVENTS.CALENDAR_EVENT_UPDATED,
  WS_EVENTS.CONTACT_CREATED,
  WS_EVENTS.CONTACT_UPDATED,
  WS_EVENTS.NEW_RELEASE,
]);

// Events that are about the application rather than a mailbox. A release
// announcement is the same for every signed-in account, so it is not subject to
// the active-account gate below.
const ACCOUNT_AGNOSTIC_EVENTS = new Set([WS_EVENTS.NEW_RELEASE]);

// Whether `account` is one of the accounts signed in on this device. An event
// for an account that has been signed out here (a push registration the server
// has not pruned yet, say) is not news for anyone using this device.
function isSignedInOnDevice(account) {
  if (!account) return false;
  try {
    const accounts = Accounts.getAll() || [];
    return accounts.some((entry) => sameAccount(entry?.email, account));
  } catch {
    return false;
  }
}

function routeNotificationEvent(eventName, data, options) {
  // Wrap the entire routing in a try/catch to prevent unhandled exceptions
  // from crashing iOS WKWebView.  Async handlers (handleNewMessage) return
  // promises whose rejections MUST be caught — on iOS an unhandled rejection
  // terminates the webview process immediately on cold start.
  try {
    // The multi-account WebSocket manager and the per-account push registrations
    // both deliver events for EVERY signed-in account. Notifications, toasts and
    // the badge describe the mailbox the user is looking at, so anything that
    // names another account stops here.
    //
    // An event with no account tag is treated as active. That covers a
    // single-account install and a device whose push registrations predate alias
    // capture; a push that names an alias we know is not ours never reaches this
    // point (see dispatchPushPayload).
    //
    // New mail is the one exception. A delivery for another account signed in
    // on this device still gets its notice, which names that account and
    // switches to it when opened. It leaves the badge and the list on screen
    // alone (see _handleNewMessageInner).
    if (
      !ACCOUNT_AGNOSTIC_EVENTS.has(eventName) &&
      !isActiveAccount(data?._account, { treatUnknownAsActive: true })
    ) {
      if (eventName === WS_EVENTS.NEW_MESSAGE && isSignedInOnDevice(data?._account)) {
        handleNewMessage(data, { ...options, otherAccount: true }).catch((err) => {
          console.warn('[notification-manager] handleNewMessage failed:', err);
        });
        return true;
      }
      // Returning true marks the event consumed: it was routed and deliberately
      // produced nothing. Returning false would let a caller treat it as
      // unhandled and look for another home for it.
      return true;
    }

    switch (eventName) {
      case WS_EVENTS.NEW_MESSAGE:
        handleNewMessage(data, options).catch((err) => {
          console.warn('[notification-manager] handleNewMessage failed:', err);
        });
        return true;
      case WS_EVENTS.FLAGS_UPDATED:
        handleFlagsUpdated(data);
        return true;
      case WS_EVENTS.MESSAGES_EXPUNGED:
        // Expunged messages may have been read or unread; the payload cannot
        // tell. The data refresh for the same event recounts and sets the badge.
        return true;
      case WS_EVENTS.MAILBOX_CREATED:
        handleMailboxCreated(data, options);
        return true;
      case WS_EVENTS.MAILBOX_DELETED:
        handleMailboxDeleted(data, options);
        return true;
      case WS_EVENTS.MAILBOX_RENAMED:
        handleMailboxRenamed(data, options);
        return true;
      case WS_EVENTS.CALENDAR_EVENT_CREATED:
        handleCalendarEventCreated(data, options);
        return true;
      case WS_EVENTS.CALENDAR_EVENT_UPDATED:
        handleCalendarEventUpdated(data, options);
        return true;
      case WS_EVENTS.CONTACT_CREATED:
        handleContactCreated(data, options);
        return true;
      case WS_EVENTS.CONTACT_UPDATED:
        handleContactUpdated(data, options);
        return true;
      case WS_EVENTS.NEW_RELEASE:
        handleNewRelease(data, options);
        return true;
      default:
        return false;
    }
  } catch (err) {
    console.warn('[notification-manager] routeNotificationEvent error:', err);
    return false;
  }
}

// ── Wire Up ─────────────────────────────────────────────────────────────────

// macOS can draw an APNs alert while the app is running, and the WebSocket
// copy of the same event usually arrives first. The coalescer holds that
// socket copy briefly so the push can say whether the system already showed
// it; otherwise both the app and the system would notify. Loaded lazily, like
// every other push-notifications.js use here, and only on macOS.
let systemPushAlertExpected = null;

function loadSystemPushAlertCheck() {
  if (!isTauriMacOS || systemPushAlertExpected) return;
  import('./push-notifications.js')
    .then(({ isSystemPushAlertExpected }) => {
      systemPushAlertExpected = isSystemPushAlertExpected;
    })
    .catch(() => {
      // Without the check nothing is held; socket events are shown as before.
    });
}

// In the desktop apps the native window's focus is authoritative: the web
// view's document.hasFocus() can lag behind it (WebView2 and WebKitGTK right
// after activating the window from the taskbar, for example). null until
// Tauri has answered, and on the web.
let nativeWindowFocused = null;
let nativeFocusTracking = false;

function trackNativeWindowFocus() {
  if (nativeFocusTracking || !isTauri || isTauriMobile) return;
  nativeFocusTracking = true;
  import('@tauri-apps/api/window')
    .then(async ({ getCurrentWindow }) => {
      const win = getCurrentWindow();
      await win.onFocusChanged(({ payload: focused }) => {
        nativeWindowFocused = focused === true;
        if (nativeWindowFocused) setTimeout(flushMissedMessages, 0);
      });
      nativeWindowFocused = (await win.isFocused()) === true;
    })
    .catch(() => {
      // Fall back to document.hasFocus().
      nativeWindowFocused = null;
    });
}

function appHasFocus() {
  if (nativeWindowFocused !== null) return nativeWindowFocused;
  return typeof document !== 'undefined' && typeof document.hasFocus === 'function'
    ? document.hasFocus()
    : true;
}

/**
 * Hold a socket event for its push copy only while the app is not focused:
 * macOS draws the alert itself then. When the user is in the app the native
 * side suppresses the system alert and the page shows its own notice, so
 * there is nothing to wait for.
 */
function shouldHoldSocketEvent(eventName, data) {
  if (!systemPushAlertExpected || appHasFocus()) return false;
  return systemPushAlertExpected(eventName, data) === true;
}

/**
 * Connect a WebSocket client's events to the notification system.
 *
 * @param {Object} wsClient - A client from createWebSocketClient()
 * @returns {Function} Cleanup function to remove all listeners
 */
export function connectNotifications(wsClient) {
  if (!wsClient || typeof wsClient.on !== 'function') {
    console.warn('[notification-manager] Invalid wsClient');
    return () => {};
  }

  const unsubs = [];
  installPreviewSharing();
  loadSystemPushAlertCheck();
  trackNativeWindowFocus();
  const coalescer = createRealtimeEventCoalescer({
    onEvent: routeNotificationEvent,
    shouldHoldSocketEvent,
  });

  for (const eventName of ROUTED_NOTIFICATION_EVENTS) {
    unsubs.push(wsClient.on(eventName, (payload) => coalescer.handleWebSocket(eventName, payload)));
  }

  // APNs, FCM, and UnifiedPush all enter through one DOM event.  The coalescer
  // lets a matching socket event win in the foreground and otherwise consumes
  // push after a bounded delay, while suppressing visuals already shown by the
  // operating system.
  const pushHandler = (event) => {
    const payload = event?.detail;
    if (!ROUTED_NOTIFICATION_EVENTS.has(payload?.event)) return;
    coalescer.handlePush(payload);
  };
  window.addEventListener('fe:push-notification', pushHandler);
  unsubs.push(() => window.removeEventListener('fe:push-notification', pushHandler));

  return () => {
    coalescer.destroy();
    for (const unsub of unsubs) {
      if (typeof unsub === 'function') unsub();
    }
  };
}

/**
 * Connect the multi-account WebSocket manager's events to the notification
 * system.  Events from ALL accounts are routed through a single coalescer
 * so notifications fire for any signed-in account — not just the active one.
 *
 * The manager tags every event with `_account` (the email that owns the
 * connection), which downstream handlers use for self-suppression and
 * account attribution.
 *
 * @param {Object} wsManager - A WebSocket manager instance (getWebSocketManager())
 * @returns {Function} Cleanup function to remove all listeners
 */
export function connectMultiAccountNotifications(wsManager) {
  if (!wsManager || typeof wsManager.on !== 'function') {
    console.warn('[notification-manager] Invalid wsManager');
    return () => {};
  }

  const unsubs = [];
  installPreviewSharing();
  loadSystemPushAlertCheck();
  trackNativeWindowFocus();
  const coalescer = createRealtimeEventCoalescer({
    onEvent: routeNotificationEvent,
    shouldHoldSocketEvent,
  });

  for (const eventName of ROUTED_NOTIFICATION_EVENTS) {
    unsubs.push(
      wsManager.on(eventName, (payload) => coalescer.handleWebSocket(eventName, payload)),
    );
  }

  // APNs, FCM, and UnifiedPush all enter through one DOM event.
  const pushHandler = (event) => {
    const payload = event?.detail;
    if (!ROUTED_NOTIFICATION_EVENTS.has(payload?.event)) return;
    coalescer.handlePush(payload);
  };
  window.addEventListener('fe:push-notification', pushHandler);
  unsubs.push(() => window.removeEventListener('fe:push-notification', pushHandler));

  return () => {
    coalescer.destroy();
    for (const unsub of unsubs) {
      if (typeof unsub === 'function') unsub();
    }
  };
}

/**
 * Show a sample system notification, for the Settings "Test" button.
 * Resolves false when none could be shown (no permission, unsupported, or
 * the OS refused it).
 */
export async function showTestNotification() {
  if ((await getNotificationPermissionState()) !== 'granted') return false;
  try {
    const shown = await notify({
      title: 'Forward Email',
      body: i18n.t('ui.utils.notifications.testBody'),
      tag: `notification-test-${Date.now()}`,
    });
    return shown !== false;
  } catch {
    return false;
  }
}
