/**
 * Forward Email – Notification Bridge
 *
 * Cross-platform notification abstraction.  Selects the right notification
 * transport based on the runtime platform:
 *
 *   - Web       -> Notification API (+ SW showNotification for persistence)
 *   - Tauri     -> @tauri-apps/plugin-notification (desktop + mobile)
 *
 * Every call-site uses the same notify() function regardless of platform.
 *
 * Hardening:
 *   - All string inputs are sanitised (length-limited, control chars stripped).
 *   - Permission state is checked before every notification attempt.
 *   - Notification channel IDs are validated against an allowlist.
 */

import { isTauri, isTauriMobile } from './platform.js';
import { notificationDataToTarget, openNotificationTarget } from './notification-open.ts';
import { sameAccount } from './account-scope.ts';
import { Local } from './storage.js';
import { i18n } from './i18n';

// Android-specific detection. tauri-plugin-notification @ 2.3.x has known
// breakage on Android (tauri-apps/plugins-workspace#2341): cancelAll throws,
// pending/active return empty or wrong types, channels() reports
// permission-denied even when granted, scheduling fails in builds. We avoid
// every one of those APIs here. createChannel itself is wrapped in try/catch
// and logs explicitly on Android so a silent failure is at least debuggable.
const isAndroid =
  isTauriMobile && typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);

let _tauriNotification;

async function ensureTauriNotification() {
  if (_tauriNotification) return _tauriNotification;
  try {
    _tauriNotification = await import('@tauri-apps/plugin-notification');
  } catch {
    _tauriNotification = null;
  }
  return _tauriNotification;
}

// ── Input sanitisation ──────────────────────────────────────────────────────

const MAX_TITLE_LENGTH = 256;
const MAX_BODY_LENGTH = 4096;
const MAX_TAG_LENGTH = 128;

function sanitize(value, maxLen) {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.slice(0, maxLen).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

// Allowed Android notification channel IDs
const ALLOWED_CHANNEL_IDS = new Set(['new-mail', 'sync-status']);

// ── Notification click tracking ─────────────────────────────────────────────
//
// On macOS, the Tauri notification plugin routes dev-mode notifications through
// com.apple.Terminal (so that unbundled apps can send notifications at all).
// This means onAction callbacks never fire in dev.  In production builds the
// app's real bundle ID is used and clicks activate the correct app.
//
// Strategy:
//   1. Register an onAction handler (works in production + mobile).
//   2. Fallback: track the most recent notification and navigate when the
//      native window gains focus within a short time window.

let _lastNotificationData = null;
let _lastNotificationTime = 0;
const NOTIFICATION_CLICK_WINDOW_MS = 10_000;

// A remote push tap is being handled (push-notifications.js): the window
// gains focus because of that tap, and the focus fallback below opening the
// app's own last notification as well would navigate twice.
if (typeof window !== 'undefined') {
  window.addEventListener('fe:push-tap', () => {
    _lastNotificationData = null;
  });
}

// Desktop has no click callback (the plugin reports none there), so the
// focus fallback below is a guess: the window gaining
// focus soon after a notification is taken to mean it was clicked. Bringing
// the app forward by hand in that window looks exactly the same. Waking a Mac
// is the common case: the socket reconnects, catch-up mail notifies, and the
// first click on the app landed in whichever account got the last of it.
// So a guess never switches accounts. For another account it asks instead:
// notification-manager, which owns toasts, offers to open it.
function openGuessedNotification(data) {
  const target = notificationDataToTarget(data);
  if (!target) return;
  if (target.account && !sameAccount(target.account, Local.get('email'))) {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('fe:notification-other-account', { detail: target }));
    }
    return;
  }
  openNotificationTarget(target);
}

function trackNotification(data) {
  if (!data) return;
  _lastNotificationData = data;
  _lastNotificationTime = Date.now();
}

// ── Tap targets by notification id ──────────────────────────────────────────
//
// Upstream tauri-plugin-notification 2.3.3 sends an iOS tap (actionPerformed)
// with only the notification's id, title and body, no `extra`. Our fork in
// src-tauri/plugins/tauri-plugin-notification adds `extra` back. As a fallback
// for a build without it, the target of every local notification is also kept
// here under the id the app gave it, and the tap is resolved from that. Kept in
// localStorage so a page reload (the renderer being restarted while the app
// stays alive) does not lose it. Bounded, and it holds only the account,
// folder and ids, never a subject or sender.

const TAP_TARGETS_KEY = 'webmail_notification_tap_targets';
const MAX_TAP_TARGETS = 50;
let tapTargets = null;

function loadTapTargets() {
  if (tapTargets) return tapTargets;
  tapTargets = new Map();
  try {
    const raw = localStorage.getItem(TAP_TARGETS_KEY);
    const entries = raw ? JSON.parse(raw) : [];
    if (Array.isArray(entries)) {
      for (const entry of entries.slice(-MAX_TAP_TARGETS)) {
        if (Array.isArray(entry) && entry[1] && typeof entry[1] === 'object') {
          tapTargets.set(String(entry[0]), entry[1]);
        }
      }
    }
  } catch {
    // Unreadable or no storage: start empty.
  }
  return tapTargets;
}

function rememberTapTarget(id, extra) {
  const targets = loadTapTargets();
  const key = String(id);
  // Re-inserting moves a replaced notification to the newest end.
  targets.delete(key);
  targets.set(key, extra);
  while (targets.size > MAX_TAP_TARGETS) {
    targets.delete(targets.keys().next().value);
  }
  try {
    localStorage.setItem(TAP_TARGETS_KEY, JSON.stringify([...targets]));
  } catch {
    // Private mode or a full quota: taps still resolve until a reload.
  }
}

function tapTargetFor(id) {
  if (id === undefined || id === null || id === '') return null;
  return loadTapTargets().get(String(id)) || null;
}

/** Test helper: forget remembered tap targets. */
export function __resetTapTargetsForTests() {
  tapTargets = null;
  try {
    localStorage.removeItem(TAP_TARGETS_KEY);
  } catch {
    // ignore
  }
}

// Opening goes through notification-open.ts, which switches account first
// when the notification is for another signed-in account and waits for App
// Lock and boot. (Switching and then navigating 150ms later lost the
// navigation: the switch itself re-selects the new account's inbox.)
function navigateToNotification(data) {
  const target = notificationDataToTarget(data);
  if (target) openNotificationTarget(target);
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Request notification permission on the current platform.
 * Returns 'granted', 'denied', or 'default'.
 *
 * On the web, call this from a click or key handler: browsers ignore or
 * auto-deny a request that no user action started.
 */
export async function requestPermission() {
  if (isTauri) {
    return _requestTauriPermission();
  }

  // Web. An insecure page cannot get the permission, and a site the user
  // blocked gets no prompt: browsers only change that in their site settings.
  if (typeof Notification === 'undefined' || isInsecureContext()) return 'denied';
  if (Notification.permission === 'granted') return 'granted';
  if (Notification.permission === 'denied') return 'denied';
  try {
    // Safari before 15 only supports the callback form.
    const result = await new Promise((resolve, reject) => {
      const maybePromise = Notification.requestPermission(resolve);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(resolve, reject);
      }
    });
    return result === 'granted' || result === 'denied' ? result : 'default';
  } catch {
    return 'default';
  }
}

/**
 * The current notification permission, without prompting:
 * 'granted' | 'denied' | 'default' | 'unsupported'.
 */
export async function getPermissionState() {
  if (isTauri) {
    const mod = await ensureTauriNotification();
    if (!mod) return 'unsupported';
    try {
      const granted = await tauriPermission(mod);
      if (granted === false) return 'denied';
      return granted ? 'granted' : 'default';
    } catch {
      return 'default';
    }
  }
  if (typeof Notification === 'undefined' || isInsecureContext()) return 'unsupported';
  const state = Notification.permission;
  return state === 'granted' || state === 'denied' ? state : 'default';
}

// Browsers only grant notifications to secure pages (HTTPS or localhost).
// Only an explicit false counts: environments without the flag are trusted.
function isInsecureContext() {
  return typeof window !== 'undefined' && window.isSecureContext === false;
}

/**
 * Whether notifications can be turned off from the app. Browsers and the
 * operating systems keep that choice in their own settings; the terminal
 * client keeps its own permission (src/cli/notifications.ts) and gives it
 * back through Notification.revokePermission().
 */
export function canRevokePermission() {
  return (
    !isTauri &&
    typeof Notification !== 'undefined' &&
    typeof Notification.revokePermission === 'function'
  );
}

/** Turns notifications off where canRevokePermission() says it can. */
export async function revokePermission() {
  if (!canRevokePermission()) return false;
  await Notification.revokePermission();
  return true;
}

/**
 * Show a notification.
 *
 * @param {Object} options
 * @param {string} options.title
 * @param {string} [options.body]
 * @param {string} [options.icon]
 * @param {string} [options.tag]     - de-duplication tag
 * @param {Object} [options.data]    - arbitrary data attached to the notification
 * @param {string} [options.channelId] - Android notification channel
 * @returns {Promise<boolean>} whether a system notification was handed to the OS
 */
export async function notify({ title, body, icon, tag, data, channelId, number }) {
  // Sanitise all string inputs
  const safeTitle = sanitize(title, MAX_TITLE_LENGTH);
  const safeBody = sanitize(body, MAX_BODY_LENGTH);
  const safeTag = sanitize(tag, MAX_TAG_LENGTH);

  if (!safeTitle) return false; // Title is required

  if (isTauri) {
    const safeChannel = channelId && ALLOWED_CHANNEL_IDS.has(channelId) ? channelId : undefined;
    const safeNumber = typeof number === 'number' && number > 0 ? Math.round(number) : undefined;
    return _notifyTauri({
      title: safeTitle,
      body: safeBody,
      channelId: safeChannel,
      data,
      number: safeNumber,
      tag: safeTag,
    });
  }

  return _notifyWeb({ title: safeTitle, body: safeBody, icon, tag: safeTag, data });
}

/**
 * Initialize notification channels for the email app (Android only).
 * Call once during app bootstrap on Tauri.
 *
 * Other platforms have no channels: iOS answers createChannel with "not
 * implemented" and desktop has no such command. On iOS each call was also a
 * native plugin round trip racing the click handler's at startup, the pattern
 * behind the 0.14.28 watchdog kills (see src-tauri/vendor/tauri).
 */
export async function initNotificationChannels() {
  if (!isTauri || !isAndroid) return;
  const mod = await ensureTauriNotification();
  if (!mod || !mod.createChannel) return;
  try {
    await mod.createChannel({
      id: 'new-mail',
      name: i18n.t('ui.messages.notificationChannels.newMailName'),
      description: i18n.t('ui.messages.notificationChannels.newMailDescription'),
      importance: 4,
      visibility: 0,
      vibration: true,
      // No `sound`: it names a res/raw file, and one that does not exist makes
      // the channel silent. Without it Android plays its notification sound.
    });
    await mod.createChannel({
      id: 'sync-status',
      name: i18n.t('ui.messages.notificationChannels.syncStatusName'),
      description: i18n.t('ui.messages.notificationChannels.syncStatusDescription'),
      importance: 2,
      visibility: 0,
      vibration: false,
    });
  } catch (err) {
    if (isAndroid) {
      // On Android the plugin's channel surface is the most fragile piece —
      // failing here usually means notifications won't display at all on
      // Android 8+. Log loudly so it shows up in support reports.
      console.warn(
        '[notification-bridge] Android channel creation failed (likely plugins-workspace#2341):',
        err,
      );
    }
    // Otherwise: channels already exist or the plugin is unavailable; proceed.
  }
}

/**
 * Register click handling for Tauri notifications.
 * Call once during app bootstrap.
 */
export async function initTauriNotificationClickHandler() {
  if (!isTauri) return;
  const mod = await ensureTauriNotification();

  // Strategy 1: plugin onAction callback (production builds + mobile)
  if (mod) {
    try {
      if (mod.registerActionTypes) {
        await mod.registerActionTypes([
          {
            id: 'default-mail',
            actions: [
              {
                id: 'open',
                title: i18n.t('ui.messages.notifications.open'),
                foreground: true,
              },
            ],
          },
        ]);
      }
    } catch {
      /* ignore */
    }

    try {
      if (mod.onAction) {
        await mod.onAction((event) => {
          // Swiping a notification away is not a request to open it.
          if (event?.actionId === 'dismiss') return;
          // Android sends the notification as it was scheduled, extra
          // included, and so does iOS with our plugin fork. Upstream iOS
          // sends only the id (see rememberTapTarget).
          const extra =
            event?.notification?.extra ||
            event?.extra ||
            event?.data ||
            tapTargetFor(event?.notification?.id ?? event?.id);
          navigateToNotification(extra);
          _lastNotificationData = null; // prevent focus fallback double-fire
        });
      }
    } catch (err) {
      // Desktop has no tap listener and relies on the focus fallback below.
      // On mobile a failure here means taps do nothing (the capability once
      // lacked notification:allow-register-listener), so say so.
      if (isTauriMobile) {
        console.warn('[notification-bridge] notification tap listener failed:', err);
      }
    }
  }

  // Strategy 2: focus-based fallback
  // When macOS activates the app after a notification click, the Tauri
  // window gains focus.  If it happens within the click window, navigate.
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const win = getCurrentWindow();
    await win.onFocusChanged(({ payload: focused }) => {
      if (!focused || !_lastNotificationData) return;
      if (Date.now() - _lastNotificationTime > NOTIFICATION_CLICK_WINDOW_MS) {
        _lastNotificationData = null;
        return;
      }
      const data = _lastNotificationData;
      _lastNotificationData = null;
      openGuessedNotification(data);
    });
  } catch {
    /* ignore */
  }
}

// ── Tauri implementation ────────────────────────────────────────────────────

async function _requestTauriPermission() {
  const mod = await ensureTauriNotification();
  if (!mod) return 'denied';
  try {
    if ((await tauriPermission(mod)) === true) return 'granted';
    const result = await mod.requestPermission();
    return result === 'granted' ? 'granted' : 'denied';
  } catch {
    return 'denied';
  }
}

// The Tauri notification plugin assigns a random i32 id when none is given,
// so two displays for the same message always stack as two entries in the
// shade. Deriving the id from the dedup tag makes a repeat display for the
// same message REPLACE the earlier one instead (same behavior the web branch
// gets from the Notification `tag` option).
function stableNotificationId(tag) {
  let hash = 0;
  for (let i = 0; i < tag.length; i++) {
    hash = (Math.imul(hash, 31) + tag.charCodeAt(i)) | 0;
  }
  return hash;
}

// Any non-zero 31-bit integer: the plugin's ids are Int32 on every platform.
function randomNotificationId() {
  return 1 + Math.floor(Math.random() * 0x7ffffffe);
}

/**
 * Escape text for a freedesktop notification body.
 *
 * Linux notification servers that advertise "body-markup" (GNOME, KDE, dunst,
 * mako, …) parse the body as markup, so a subject such as
 * `<a href="https://phish.example">…</a>` became a clickable link and a stray
 * "&" broke the text. The summary is plain text in the spec (the servers
 * escape it themselves), so only the body is escaped.
 */
export function escapeNotificationMarkup(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// (read at call time from the global the OS plugin injects, like
// platform.js does)
function isLinuxDesktop() {
  return (
    typeof window !== 'undefined' && window.__TAURI_OS_PLUGIN_INTERNALS__?.platform === 'linux'
  );
}

function isMacDesktop() {
  return (
    typeof window !== 'undefined' && window.__TAURI_OS_PLUGIN_INTERNALS__?.platform === 'macos'
  );
}

// The macOS app asks the plugin itself. The plugin's page script
// (window.Notification, which isPermissionGranted and sendNotification use)
// keeps the first permission answer until the app restarts and drops a
// refused notification. On macOS the permission is the person's choice in
// System Settings, and the system can refuse a notification.
async function invokeNotificationPlugin(command, args) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(`plugin:notification|${command}`, args);
}

// true: allowed. false: turned off in the system's settings (only macOS says
// so). null: not asked yet.
async function tauriPermission(mod) {
  if (isMacDesktop()) return invokeNotificationPlugin('is_permission_granted');
  return (await mod.isPermissionGranted()) ? true : null;
}

async function _notifyTauri({ title, body, channelId, data, number, tag }) {
  const mod = await ensureTauriNotification();
  if (!mod) return false;
  try {
    if ((await tauriPermission(mod)) !== true) return false;
    const payload = {
      title,
      body: isLinuxDesktop() ? escapeNotificationMarkup(body || '') : body || '',
      actionTypeId: 'default-mail',
    };
    // Every notification gets an id the app chose, so a tap that reports only
    // the id (iOS) can be traced back to its target.
    payload.id =
      typeof tag === 'string' && tag ? stableNotificationId(tag) : randomNotificationId();
    if (channelId) payload.channelId = channelId;
    // Android uses the number field for app icon badge count
    if (typeof number === 'number' && number > 0) payload.number = number;
    if (data && typeof data === 'object') {
      const extra = {};
      for (const key of ['account', 'folder', 'messageId', 'appPath', 'path', 'url']) {
        if (data[key]) extra[key] = String(data[key]);
      }
      if (Object.keys(extra).length) {
        payload.extra = extra;
        rememberTapTarget(payload.id, extra);
      }
    }
    if (isMacDesktop()) {
      // Rejects when macOS did not take it, so the caller hears about it.
      await invokeNotificationPlugin('notify', { options: payload });
    } else {
      mod.sendNotification(payload);
    }
    if (data) trackNotification(data);
    return true;
  } catch (err) {
    console.warn('[notification-bridge] Tauri notification failed:', err);
    return false;
  }
}

// ── Web implementation ──────────────────────────────────────────────────────

const WEB_NOTIFICATION_ICON = '/icons/icon-192.png';
const SERVICE_WORKER_READY_TIMEOUT_MS = 3000;

/**
 * The service worker registration that can show a notification, or null when
 * there is none (no service worker support, a private window that disables
 * it, a development build). getRegistration() answers at once, unlike
 * `ready`, which never settles without a worker.
 *
 * Only a registration with an active worker can show one: on a first visit
 * the worker is still installing, and showNotification() rejects with "No
 * active registration". `ready` settles once a worker is active, so it is
 * waited for, for a moment, before falling back to new Notification().
 */
function canShowNotification(registration) {
  return Boolean(registration?.active) && typeof registration.showNotification === 'function';
}

async function getNotificationRegistration() {
  const serviceWorker = typeof navigator !== 'undefined' ? navigator.serviceWorker : null;
  if (!serviceWorker) return null;

  let registration = null;
  if (typeof serviceWorker.getRegistration === 'function') {
    try {
      registration = await serviceWorker.getRegistration();
    } catch {
      // Fall through to the checks below.
    }
  }

  if (canShowNotification(registration)) return registration;
  if (!registration && !serviceWorker.controller) return null;

  let timer;
  const ready = await Promise.race([
    Promise.resolve(serviceWorker.ready).catch(() => null),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), SERVICE_WORKER_READY_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
  return canShowNotification(ready) ? ready : null;
}

async function _notifyWeb({ title, body, icon, tag, data }) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    return false;
  }

  // The service worker's notificationclick handler (public/sw-sync.js) reads
  // the target from data.target, so it needs no copy of the parsing here.
  const target = notificationDataToTarget(data);
  const payload = { ...(data && typeof data === 'object' ? data : {}), target };
  const options = { body, icon: icon || WEB_NOTIFICATION_ICON, tag, data: payload };

  // Prefer SW-based notification for persistence (survives tab close). It is
  // also the only kind Chrome on Android allows: there new Notification()
  // throws. A page the worker does not control yet (the first visit, or a
  // hard reload) still has the registration, so look it up instead of
  // requiring a controller.
  try {
    const registration = await getNotificationRegistration();
    if (registration) {
      await registration.showNotification(title, options);
      return true;
    }
  } catch (err) {
    console.warn('[notification-bridge] Service worker notification failed:', err);
  }

  // Fallback to basic Notification API, which has no service worker to
  // handle the click: do it here.
  try {
    const notification = new Notification(title, options);
    notification.onclick = () => {
      try {
        window.focus();
      } catch {
        // ignore
      }
      notification.close();
      if (target) openNotificationTarget(target);
    };
    return true;
  } catch (err) {
    console.warn('[notification-bridge] Notification failed:', err);
    return false;
  }
}
