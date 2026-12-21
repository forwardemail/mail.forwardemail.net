/**
 * Forward Email – Demo Mode Manager
 *
 * Provides a complete sandboxed demo experience. When demo mode is active:
 *   1. All API requests are intercepted and served from fake data
 *   2. Write operations (send, move, delete, etc.) show a toast notification
 *      linking to https://forwardemail.net for sign-up. App Store and Google
 *      Play builds may not link to sign-up, so their toast offers Sign In,
 *      which leaves the demo for the sign-in screen (see store-policy.js).
 *   3. The user can exit demo mode at any time
 *
 * Demo mode is activated via the "Try Demo" button on the Login page and
 * persisted in localStorage so it survives page reloads within the same session.
 */

import {
  DEMO_EMAIL,
  DEMO_STORAGE_KEY,
  generateFolders,
  generateMessages,
  generateContacts,
  generateCalendarEvents,
  generateTasks,
  generateAccountInfo,
  generateLabels,
} from './demo-data';
import { Local, Accounts } from './storage';
import { i18n } from './i18n';
import { shouldHidePurchaseLinks } from './store-policy.js';

// ── State ─────────────────────────────────────────────────────────────────

let _active = false;
let _toasts = null;

// Messages the user has marked read, and unread, during this demo session.
// Applied when generating demo data, so read state survives re-fetches and
// the folder badges count it.
const _readMessageIds = new Set();
const _unreadMessageIds = new Set();

const SIGN_UP_URL = 'https://forwardemail.net';

// What to do instead of a blocked action. App Store and Google Play builds may
// not point to sign-up outside the store, so they ask people to sign in.
function nextStep() {
  return shouldHidePurchaseLinks()
    ? i18n.t('ui.messages.demo.signInToChange')
    : i18n.t('ui.messages.demo.createAccountToChange');
}

// Actions that are read-only and should return fake data
const READ_ACTIONS = new Set([
  'Folders',
  'FolderGet',
  'MessageList',
  'Message',
  'Contacts',
  'Calendars',
  'Calendar',
  'CalendarEvents',
  'Labels',
  'Account',
  'SieveScripts',
  'SieveScript',
  'EmailStatus',
]);

// Write actions that are silently blocked (no toast) — background ops
// Note: MessageUpdate is handled explicitly above to track read state.
const SILENT_WRITE_ACTIONS = new Set();

// Actions that are write operations and should be blocked with toast
const WRITE_ACTIONS = new Set([
  'Emails',
  'EmailCancel',
  'FolderCreate',
  'FolderUpdate',
  'FolderDelete',
  'MessageCreate',
  'MessageDelete',
  'ContactsCreate',
  'ContactsUpdate',
  'ContactsDelete',
  'CalendarCreate',
  'CalendarUpdate',
  'CalendarDelete',
  'CalendarEventCreate',
  'CalendarEventUpdate',
  'CalendarEventDelete',
  'LabelsCreate',
  'LabelsUpdate',
  'AccountUpdate',
  'SieveScriptCreate',
  'SieveScriptUpdate',
  'SieveScriptDelete',
  'SieveScriptActivate',
]);

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Check if demo mode is currently active.
 */
export function isDemoMode() {
  if (_active) return true;
  try {
    return localStorage.getItem(DEMO_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Activate demo mode. Sets up fake credentials in storage so the
 * rest of the app thinks a real user is logged in.
 */
export function activateDemoMode() {
  try {
    localStorage.setItem(DEMO_STORAGE_KEY, '1');
  } catch {
    // localStorage unavailable
  }

  _active = true;
}

/**
 * Deactivate demo mode and clean up all demo state.
 */
export function deactivateDemoMode() {
  _active = false;
  _readMessageIds.clear();
  _unreadMessageIds.clear();
  try {
    localStorage.removeItem(DEMO_STORAGE_KEY);
  } catch {
    // ignore
  }
}

/**
 * Set the toast host reference so we can show notifications.
 * Called from main.ts after the toast host is created.
 */
export function setDemoToasts(toasts) {
  _toasts = toasts;
}

/**
 * Return true when a failed mutation was intentionally blocked by demo mode.
 * Callers use this to avoid showing a second, generic failure message after
 * the central demo notice has already explained what happened.
 */
export function isDemoBlockedError(error) {
  return Boolean(error && (error.isDemo === true || error.code === 'DEMO_ACTION_BLOCKED'));
}

/**
 * Show the "not available in demo" toast with a sign-up action button.
 * If the user clicks the action, we log them out and open the sign-up page.
 * App Store and Google Play builds offer Sign In instead and open no page.
 */
export function showDemoBlockedToast(actionLabel) {
  if (!_toasts) {
    console.warn('[demo] Toast host not available');
    return;
  }

  const hideSignUp = shouldHidePurchaseLinks();
  const label = i18n.t('ui.messages.demo.notAvailable', {
    action: actionLabel || i18n.t('ui.messages.demo.thisAction'),
    next: nextStep(),
  });

  _toasts.show(label, 'warning', {
    duration: 12000,
    action: {
      label: hideSignUp
        ? i18n.t('ui.messages.demo.signIn')
        : i18n.t('ui.messages.demo.createAccount'),
      callback: () => {
        exitDemoAndRedirect();
      },
    },
  });
}

/**
 * Silently clean up all demo account state.
 * Use this when transitioning from demo to a real account (login or bootstrap).
 * Unlike exitDemoAndRedirect(), this does NOT open the sign-up page or reload.
 *
 * @param {object} [options]
 * @param {boolean} [options.preserveCredentials=false] - When true, only remove
 *   the demo Accounts entry and deactivate demo mode without touching
 *   Local/Session credential keys.  Use this during bootstrap when a real
 *   account's credentials are already stored in those shared keys.
 * @returns {Promise<void>}
 */
export async function cleanupDemoAccount({ preserveCredentials = false } = {}) {
  deactivateDemoMode();

  // Remove demo account entry and its IndexedDB cache
  try {
    await Accounts.remove(DEMO_EMAIL, true);
  } catch {
    // Best effort — Accounts.remove may reject if entry is already gone
  }

  // Only clear shared credential keys when the caller knows they still
  // hold demo values (e.g. during login before the real account is set up).
  // During bootstrap the real account's credentials are already stored in
  // these keys, so wiping them would break the active session.
  if (!preserveCredentials) {
    try {
      Local.remove('email');
      Local.remove('alias_auth');
      Local.remove('api_token');
    } catch {
      // ignore
    }

    try {
      sessionStorage.removeItem('webmail_email');
      sessionStorage.removeItem('webmail_alias_auth');
      sessionStorage.removeItem('webmail_api_key');
      sessionStorage.removeItem('webmail_authToken');
      sessionStorage.removeItem('webmail_active_account');
      sessionStorage.removeItem('webmail_session_accounts');
    } catch {
      // ignore
    }
  }
}

/**
 * Exit demo mode, clear credentials, and return to the sign-in screen.
 * Opens the sign-up page as well, except in App Store and Google Play builds.
 *
 * @param {object} [options]
 * @param {boolean} [options.openSignUp] - defaults to true outside the stores
 */
export function exitDemoAndRedirect({ openSignUp = !shouldHidePurchaseLinks() } = {}) {
  deactivateDemoMode();

  // Clear the demo credentials. Local.remove also drops the tab's copy in
  // sessionStorage; the rest of sessionStorage is left alone, since other
  // accounts signed in only for this session live there too.
  try {
    Accounts.remove(DEMO_EMAIL);
    for (const key of ['email', 'alias_auth', 'api_key', 'api_token', 'authToken']) {
      Local.remove(key);
    }
  } catch {
    // Best effort cleanup
  }

  // Open sign-up page
  if (openSignUp) window.open(SIGN_UP_URL, '_blank', 'noopener,noreferrer');

  // Hard navigation to login with replace to clear the current history entry
  window.location.replace('/');
}

/**
 * The error a blocked demo action ends with. Callers take their failure path
 * and show nothing more: the toast was the feedback.
 */
export function demoBlockedError() {
  const err = new Error(i18n.t('ui.utils.demoMode.notAvailable'));
  err.name = 'DemoBlockedError';
  err.code = 'DEMO_ACTION_BLOCKED';
  err.isDemo = true;
  return err;
}

/**
 * The demo mailbox, for the demo mail backend (src/backends/demo.ts). The
 * request interceptor below answers mail requests from the same functions.
 */
export const demoMail = {
  folders() {
    return recomputeFolderCounts(generateFolders());
  },

  folder(id) {
    const folders = recomputeFolderCounts(generateFolders());
    return folders.find((f) => f.id === id || f.path === id) || folders[0];
  },

  /** A folder page, or the matches when the query is a search. */
  messages(query = {}) {
    if (isSearchRequest(query)) return searchDemoMessages(query);
    return folderPage(query);
  },

  message(id, folder) {
    const page = folderPage({ folder });
    return page.find((m) => m.id === id) || page[0] || null;
  },

  /** Remembered for this session, so a list fetched again shows it. */
  setRead(id, read = true) {
    if (!id) return;
    (read ? _readMessageIds : _unreadMessageIds).add(id);
    (read ? _unreadMessageIds : _readMessageIds).delete(id);
  },

  /** Show the "not in the demo" toast and throw the blocked error. */
  block(label) {
    showDemoBlockedToast(label);
    throw demoBlockedError();
  },
};

function folderPage(params) {
  const folder = params?.folder || params?.mailbox || params?.path || 'INBOX';
  const page = Number(params?.page) || 1;
  return applyReadState(generateMessages(folder, page));
}

/**
 * Intercept a Remote.request() call in demo mode.
 * Returns { handled: true, result: ... } if we handled it,
 * or { handled: false } if the real API should be called.
 */
export function interceptDemoRequest(action, params = {}, options = {}) {
  if (!isDemoMode()) return { handled: false };

  // Extract message ID from pathOverride if present (e.g. /v1/messages/demo-1?folder=INBOX)
  if (action === 'Message' && options?.pathOverride) {
    const match = options.pathOverride.match(/\/v1\/messages\/([^?]+)/);
    if (match) params = { ...params, id: decodeURIComponent(match[1]) };
    const folderMatch = options.pathOverride.match(/folder=([^&]+)/);
    if (folderMatch) params = { ...params, folder: decodeURIComponent(folderMatch[1]) };
  }

  // Handle read actions with fake data
  if (READ_ACTIONS.has(action)) {
    return { handled: true, result: getDemoData(action, params) };
  }

  // MessageUpdate is overloaded: a flag change (read/star toggle) carries
  // `flags`, while a move/delete-to-trash carries only `folder`. Flag
  // changes are allowed silently in demo (so badge + bold state stay
  // consistent across re-fetches); folder moves are destructive writes
  // and, per the demo contract ("move, delete show a toast"), must be
  // blocked with the sign-up toast rather than silently pretend-applied.
  if (action === 'MessageUpdate') {
    const flags = params?.flags || params?.addFlags || [];
    const isFlagUpdate = Array.isArray(flags) && flags.length > 0;
    if (isFlagUpdate) {
      if (flags.includes('\\Seen')) demoMail.setRead(params?.id);
      return { handled: true, result: { ok: true, demo: true } };
    }
    if (params?.folder) {
      // Folder change with no flags ⇒ a move. Callers that expose a more
      // specific user action (for example delete-to-trash or archive) can
      // provide a demo-only label in request options; Remote does not forward
      // this option to the network transport outside demo mode.
      showDemoBlockedToast(options?.demoAction || i18n.t('actions.move'));
      return { handled: true, result: { ok: false, demo: true, blocked: true } };
    }
    return { handled: true, result: { ok: true, demo: true } };
  }

  // Silently block other background write actions (no toast, no error)
  if (SILENT_WRITE_ACTIONS.has(action)) {
    return { handled: true, result: { ok: true, demo: true } };
  }

  // Block write actions with toast. Callers using a shared endpoint can
  // provide a more specific, demo-only action label; Remote never forwards
  // this option to the network transport outside demo mode.
  if (WRITE_ACTIONS.has(action)) {
    const friendlyName = options?.demoAction || getFriendlyActionName(action);
    showDemoBlockedToast(friendlyName);
    // Return handled with a special demo marker so Remote.request can
    // return without making a real API call.  The toast is the feedback.
    return { handled: true, result: { ok: false, demo: true, blocked: true } };
  }

  // Anything else is answered empty here too. Let through, it reached the
  // real API with the demo's made-up credentials: a request for nothing, and
  // a few 401s in a row sign the demo out.
  return { handled: true, result: null };
}

// ── Data Generators ───────────────────────────────────────────────────────

function getDemoData(action, params) {
  switch (action) {
    case 'Folders':
      return demoMail.folders();

    case 'FolderGet':
      return demoMail.folder(params?.id || params?.path);

    // A search lands on MessageList too (searchStore.serverSearch hits
    // /v1/messages with search/from/to/subject params). Demo messages live
    // only in this module: they are never indexed or persisted, so this is
    // the one place a demo search can be answered.
    case 'MessageList':
      // Returned as a plain array, which is one of the shapes mailboxStore
      // reads: res?.Result?.List || res?.Result || res || []
      return demoMail.messages(params);

    case 'Message':
      return params?.id ? demoMail.message(params.id, params?.folder) : demoMail.messages(params);

    case 'Contacts':
      return generateContacts();

    case 'Calendars':
    case 'Calendar':
      return [
        { id: 'demo-calendar', name: 'Calendar', color: '#3b82f6', description: 'Main calendar' },
        { id: 'demo-tasks', name: 'Tasks', color: '#3b82f6', description: 'Task list' },
        { id: 'demo-reminders', name: 'Reminders', color: '#3b82f6', description: 'Reminders' },
      ];

    case 'CalendarEvents':
      return [...generateCalendarEvents(), ...generateTasks()];

    case 'Labels':
      return generateLabels();

    case 'Account':
      return generateAccountInfo();

    // No filters in the demo account
    case 'SieveScripts':
      return [];

    default:
      return null;
  }
}

/**
 * Apply tracked read state to generated messages.
 * Adds \Seen flag to any message the user has read during this session.
 */
// The text-bearing params serverSearch sends (see buildServerSearchParams).
const SEARCH_TEXT_PARAMS = ['search', 'from', 'to', 'subject'];

function isSearchRequest(params) {
  return SEARCH_TEXT_PARAMS.some((key) => typeof params?.[key] === 'string' && params[key].trim());
}

function addressText(value) {
  if (!value) return '';
  if (Array.isArray(value)) return value.map(addressText).join(' ');
  if (typeof value === 'object') return [value.name, value.address].filter(Boolean).join(' ');
  return String(value);
}

function allDemoMessages(folderPath) {
  const out = [];
  for (let page = 1; page < 50; page += 1) {
    const batch = generateMessages(folderPath, page);
    if (!batch.length) break;
    out.push(...batch);
  }
  return applyReadState(out).map((msg) => ({ ...msg, folder: folderPath }));
}

/**
 * Filter the generated messages the way /v1/messages would: every word of a
 * text param must appear in its field (free-text `search` looks at subject,
 * sender, recipients and body), then the flag/date/folder params narrow it.
 */
function searchDemoMessages(params = {}) {
  const lower = (value) => String(value || '').toLowerCase();
  const words = (value) => lower(value).split(/\s+/).filter(Boolean);
  const containsAll = (haystack, needles) => needles.every((word) => haystack.includes(word));
  const search = words(params.search);
  const from = words(params.from);
  const to = words(params.to);
  const subject = words(params.subject);
  const since = params.since ? new Date(params.since).getTime() : null;
  const before = params.before ? new Date(params.before).getTime() : null;
  const folderPaths = params.folder ? [params.folder] : generateFolders().map((f) => f.path);

  const hits = [];
  for (const path of folderPaths) {
    for (const msg of allDemoMessages(path)) {
      const fromText = lower(addressText(msg.from));
      const toText = lower(addressText(msg.to));
      const subjectText = lower(msg.subject);
      const bodyText = lower(`${msg.intro || ''} ${msg.text || ''}`);
      const everything = `${subjectText} ${fromText} ${toText} ${bodyText}`;
      if (search.length && !containsAll(everything, search)) continue;
      if (from.length && !containsAll(fromText, from)) continue;
      if (to.length && !containsAll(toText, to)) continue;
      if (subject.length && !containsAll(subjectText, subject)) continue;
      const flags = msg.flags || [];
      if (params.is_unread === true && flags.includes('\\Seen')) continue;
      if (params.is_flagged === true && !flags.includes('\\Flagged')) continue;
      if (params.has_attachments === true && !(msg.attachments || []).length) continue;
      const dateMs = new Date(msg.date).getTime();
      if (since !== null && dateMs < since) continue;
      if (before !== null && dateMs > before) continue;
      hits.push(msg);
    }
  }
  hits.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  const limit = Number(params.limit) || 200;
  return hits.slice(0, limit);
}

function applyReadState(messages) {
  return messages.map((msg) => {
    const seen = Boolean(msg.flags?.includes('\\Seen'));
    if (_readMessageIds.has(msg.id) && !seen) {
      return { ...msg, flags: [...(msg.flags || []), '\\Seen'] };
    }
    if (_unreadMessageIds.has(msg.id) && seen) {
      return { ...msg, flags: msg.flags.filter((flag) => flag !== '\\Seen') };
    }
    return msg;
  });
}

/**
 * Recompute folder unseen counts by applying read state to all messages
 * in each folder and counting those without \Seen.
 */
function recomputeFolderCounts(folders) {
  if (_readMessageIds.size === 0 && _unreadMessageIds.size === 0) return folders;
  return folders.map((folder) => {
    const unseen = allDemoMessages(folder.path).filter((m) => !m.flags?.includes('\\Seen')).length;
    return { ...folder, unseen };
  });
}

// The actions a blocked request names, by API action; their words are under
// ui.messages.demo.actions.
const FRIENDLY_ACTIONS = new Set([
  'Emails',
  'EmailCancel',
  'FolderCreate',
  'FolderUpdate',
  'FolderDelete',
  'MessageCreate',
  'MessageUpdate',
  'MessageDelete',
  'ContactsCreate',
  'ContactsUpdate',
  'ContactsDelete',
  'CalendarCreate',
  'CalendarUpdate',
  'CalendarDelete',
  'CalendarEventCreate',
  'CalendarEventUpdate',
  'CalendarEventDelete',
  'LabelsCreate',
  'LabelsUpdate',
  'AccountUpdate',
]);

function getFriendlyActionName(action) {
  return FRIENDLY_ACTIONS.has(action)
    ? i18n.t(`ui.messages.demo.actions.${action}`)
    : i18n.t('ui.messages.demo.thisAction');
}
