/**
 * New mail on another provider while the phone app is in the background.
 *
 * iOS and Android suspend the app within seconds of it leaving the screen
 * and close its connections, so the engine's inbox watcher only lives while
 * the app is open. For the rest of the time the phone itself is asked to
 * look (src-tauri/src/mail/background.rs):
 *
 *   'periodic'  Android and iOS. The system runs a look now and then: about
 *               every fifteen minutes on Android, when it chooses on iOS.
 *   'watch'     Android only. A foreground service keeps the engine parked
 *               on each inbox, so mail is announced at once, at the price of
 *               a permanent notification and more battery.
 *
 * A look the system starts has no page to ask, so the accounts it signs in
 * to, passwords included, are handed to the phone's own protected storage
 * (the Android Keystore, the iOS Keychain) when a mode is turned on, and
 * again whenever they change. 'off' removes them from there, and so does
 * signing out of the last such account.
 *
 * An account signed in through its provider's page is left out: it has no
 * password to hand over, and the phone apps have no such sign-in.
 *
 * How often the timer runs, and what a low battery changes, are the user's
 * to set (BackgroundOptions). By default a phone that is under 20 percent
 * and not charging, or in Battery Saver or Low Power Mode, closes the open
 * connection and looks a quarter as often. The engine applies the rule
 * (`plan` in background.rs), the same on Android and iOS.
 */

import { invokeEngine, onMailEngineReset } from './engine-bridge';
import { accountsReadable, imapSettingsFor, listImapAccounts } from './imap-account';
import { loadNotificationRules } from '../utils/notification-rules';
import { isTauriMobile } from '../utils/platform.js';
import { Local } from '../utils/storage';

export type BackgroundMode = 'off' | 'periodic' | 'watch';

export interface BackgroundStatus {
  mode: BackgroundMode;
  /** The modes this phone has, besides 'off'. Empty when it has none. */
  modes: BackgroundMode[];
  /** False when the system does not let the app show notifications. */
  notifications: boolean;
  /** Android: false when the system may cut the connection while it sleeps. */
  unrestricted?: boolean;
  /** iOS: whether Background App Refresh is on for the app. */
  refresh?: 'available' | 'denied' | 'restricted';
  /** When an inbox was last read in the background, in milliseconds, or 0. */
  lastCheck: number;
  /** New messages the last look found. */
  lastFound?: number;
  /** Accounts the last look could not read (no network, a refused password). */
  lastFailed?: number;
  /** Battery percent, when the phone says. */
  batteryLevel?: number;
  charging?: boolean;
  /** Android's Battery Saver or iOS's Low Power Mode is on. */
  batterySaver?: boolean;
  /** With a mode on: the battery counts as low by the user's settings. */
  low?: boolean;
  /** Nothing is looked at for now, to save the battery. */
  paused?: boolean;
  /** Minutes between looks on the timer right now. */
  minutes?: number;
  /** Android: the connection is meant to be open right now. */
  connected?: boolean;
}

/** What the user can set about the looks. */
export interface BackgroundOptions {
  /** Minutes between looks on the timer. */
  interval: number;
  /** Whether a low battery changes anything. */
  battery: boolean;
  /** The battery is low below this many percent. */
  threshold: number;
  /** While it is low: look a quarter as often, or not at all. */
  low: 'slower' | 'pause';
}

export const BACKGROUND_INTERVALS = [15, 30, 60, 120, 240];
export const BACKGROUND_THRESHOLDS = [10, 20, 30, 50];
export const DEFAULT_BACKGROUND_OPTIONS: BackgroundOptions = {
  interval: 15,
  battery: true,
  threshold: 20,
  low: 'slower',
};

const OPTIONS_KEY = 'mail_background_options';

const cleanOptions = (value: unknown): BackgroundOptions => {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<BackgroundOptions>;
  const fallback = DEFAULT_BACKGROUND_OPTIONS;
  return {
    interval: BACKGROUND_INTERVALS.includes(Number(raw.interval))
      ? Number(raw.interval)
      : fallback.interval,
    battery: typeof raw.battery === 'boolean' ? raw.battery : fallback.battery,
    threshold: BACKGROUND_THRESHOLDS.includes(Number(raw.threshold))
      ? Number(raw.threshold)
      : fallback.threshold,
    low: raw.low === 'pause' || raw.low === 'slower' ? raw.low : fallback.low,
  };
};

/** The options as saved on this device, or the defaults. */
export function loadBackgroundOptions(): BackgroundOptions {
  try {
    const stored = Local.get(OPTIONS_KEY);
    return cleanOptions(stored ? JSON.parse(stored) : null);
  } catch {
    return cleanOptions(null);
  }
}

/**
 * Save the options, and hand them to the phone when a mode is on. Throws
 * when the phone refuses; the options are saved all the same, and go with
 * the next hand-over.
 */
export async function setBackgroundOptions(next: BackgroundOptions): Promise<BackgroundOptions> {
  const options = cleanOptions(next);
  Local.set(OPTIONS_KEY, JSON.stringify(options));
  if (mode !== 'off') await setBackgroundMode(mode);
  return options;
}

const isMode = (value: unknown): value is BackgroundMode =>
  value === 'off' || value === 'periodic' || value === 'watch';

/** The mode the phone last reported or was given. */
let mode: BackgroundMode = 'off';
let asked = false;

/** What the phone is doing now, or null where there is nothing to ask. */
export async function backgroundStatus(): Promise<BackgroundStatus | null> {
  if (!isTauriMobile) return null;
  try {
    const raw = await invokeEngine<Partial<BackgroundStatus>>('mail_background_status', {});
    mode = isMode(raw?.mode) ? raw.mode : 'off';
    asked = true;
    return {
      mode,
      modes: (Array.isArray(raw?.modes) ? raw.modes : []).filter(
        (m): m is BackgroundMode => m === 'periodic' || m === 'watch',
      ),
      notifications: raw?.notifications !== false,
      ...(typeof raw?.unrestricted === 'boolean' ? { unrestricted: raw.unrestricted } : {}),
      ...(raw?.refresh === 'denied' || raw?.refresh === 'restricted' || raw?.refresh === 'available'
        ? { refresh: raw.refresh }
        : {}),
      lastCheck: Number(raw?.lastCheck) || 0,
      ...(Number(raw?.lastFound) > 0 ? { lastFound: Number(raw?.lastFound) } : {}),
      ...(Number(raw?.lastFailed) > 0 ? { lastFailed: Number(raw?.lastFailed) } : {}),
      ...(Number(raw?.batteryLevel) > 0 ? { batteryLevel: Number(raw?.batteryLevel) } : {}),
      ...(typeof raw?.charging === 'boolean' ? { charging: raw.charging } : {}),
      ...(typeof raw?.batterySaver === 'boolean' ? { batterySaver: raw.batterySaver } : {}),
      ...(typeof raw?.low === 'boolean' ? { low: raw.low } : {}),
      ...(typeof raw?.paused === 'boolean' ? { paused: raw.paused } : {}),
      ...(Number(raw?.minutes) > 0 ? { minutes: Number(raw?.minutes) } : {}),
      ...(typeof raw?.connected === 'boolean' ? { connected: raw.connected } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The accounts a background look signs in to, as the engine reads them
 * (Config in background.rs). An account whose new-mail alerts are muted is
 * left out, so its password is not kept for looks that would say nothing.
 */
export async function backgroundConfig(): Promise<string> {
  const rules = loadNotificationRules();
  const muted = new Set(rules.mutedAccounts);
  const accounts = [];
  for (const email of listImapAccounts()) {
    if (muted.has(email.trim().toLowerCase())) continue;
    const imap = imapSettingsFor(email);
    if (!imap || imap.auth === 'xoauth2') continue;
    accounts.push({ email, imap });
  }
  // What a notification drawn with nobody looking may show: the level for a
  // locked app when App Lock is on, since that is how the phone will be.
  const { backgroundPreviewLevel } = await import('../utils/notification-manager.js');
  return JSON.stringify({
    options: loadBackgroundOptions(),
    preview: backgroundPreviewLevel(),
    ...(rules.quietHours.enabled
      ? { quiet: { from: rules.quietHours.from, to: rules.quietHours.to } }
      : {}),
    accounts,
  });
}

/** Turn a mode on, change it, or turn it off. Throws when the phone refuses. */
export async function setBackgroundMode(next: BackgroundMode): Promise<void> {
  await invokeEngine<void>('mail_background_set', {
    mode: next,
    config: next === 'off' ? '' : await backgroundConfig(),
  });
  mode = next;
  asked = true;
}

let timer: ReturnType<typeof setTimeout> | null = null;
const SETTLE_MS = 1500;

async function handOver(): Promise<void> {
  if (!asked) await backgroundStatus();
  if (mode === 'off') return;
  // A locked app reads its accounts as none. Handing that over would remove
  // them from the phone; what it has stays until the app is unlocked.
  if (!accountsReadable()) return;
  try {
    // Nobody on another provider is signed in any more: nothing is left on
    // the phone, and nothing runs.
    if (!listImapAccounts().length) {
      await setBackgroundMode('off');
      return;
    }
    const config = await backgroundConfig();
    // (locked while the accounts were being read)
    if (!accountsReadable()) return;
    await invokeEngine<void>('mail_background_set', { mode, config });
  } catch (err) {
    console.warn('[mail-background] could not hand the accounts over', err);
  }
}

/**
 * Hand the accounts to the phone again, shortly: one was added, signed out
 * or given a new password, or what a notification may show changed. Does
 * nothing while no mode is on, and nothing outside the phone apps.
 */
export function syncBackgroundAccounts(): void {
  if (!isTauriMobile) return;
  // Which mode is on decides who draws a notification (backgroundAnnounces),
  // so the phone is asked at once, the first time.
  if (!asked) void backgroundStatus();
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void handOver();
  }, SETTLE_MS);
}

/**
 * The same, now, and done when this resolves. For signing out, which may
 * reload the page before a timer would run: the account's password must not
 * stay on the phone.
 */
export async function flushBackgroundAccounts(): Promise<void> {
  if (!isTauriMobile) return;
  if (timer) clearTimeout(timer);
  timer = null;
  await handOver();
}

/**
 * True when the phone itself announces new mail right now: a mode is on and
 * the app is off the screen. The page then draws no notification of its own
 * for the same message.
 */
export function backgroundAnnounces(): boolean {
  return (
    isTauriMobile &&
    mode !== 'off' &&
    typeof document !== 'undefined' &&
    document.visibilityState === 'hidden'
  );
}

function forget(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  mode = 'off';
  asked = false;
}
// A test that swaps the engine starts from a phone that was never asked.
onMailEngineReset(forget);
