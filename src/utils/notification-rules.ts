import { Local } from './storage';

/**
 * When new mail may interrupt: not for accounts the user muted, and not
 * during quiet hours. Kept on this device. Mail still arrives and the unread
 * counts still move; only the notification and the in-app toast are held
 * back.
 *
 * These rules cover the alerts this app draws. The service worker applies
 * them to Web Push too, but must still show each alert, so there it comes
 * without sound. An alert the operating system draws from APNs or FCM is
 * outside the app's reach until the server holds it back.
 */

export interface QuietHours {
  enabled: boolean;
  /** Start and end as "HH:MM", 24-hour, in the device's time zone. */
  from: string;
  to: string;
}

export interface NotificationRules {
  /** Accounts whose new mail does not alert, lower case. */
  mutedAccounts: string[];
  quietHours: QuietHours;
}

const KEY = 'notification_rules';
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_RULES: NotificationRules = {
  mutedAccounts: [],
  quietHours: { enabled: false, from: '22:00', to: '07:00' },
};

const clean = (value: unknown): NotificationRules => {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<NotificationRules>;
  const quiet = (raw.quietHours || {}) as Partial<QuietHours>;
  return {
    mutedAccounts: Array.isArray(raw.mutedAccounts)
      ? [
          ...new Set(
            raw.mutedAccounts
              .filter((a): a is string => typeof a === 'string' && a.includes('@'))
              .map((a) => a.trim().toLowerCase()),
          ),
        ]
      : [],
    quietHours: {
      enabled: quiet.enabled === true,
      from: typeof quiet.from === 'string' && TIME.test(quiet.from) ? quiet.from : '22:00',
      to: typeof quiet.to === 'string' && TIME.test(quiet.to) ? quiet.to : '07:00',
    },
  };
};

export function loadNotificationRules(): NotificationRules {
  try {
    const stored = Local.get(KEY);
    return clean(stored ? JSON.parse(stored) : null);
  } catch {
    return clean(null);
  }
}

export function saveNotificationRules(rules: NotificationRules): NotificationRules {
  const next = clean(rules);
  Local.set(KEY, JSON.stringify(next));
  return next;
}

const minutes = (time: string): number => {
  const [, h, m] = TIME.exec(time) || [];
  return Number(h) * 60 + Number(m);
};

/**
 * Whether `at` falls in the quiet hours. A range that ends before it starts
 * runs past midnight (22:00 to 07:00). The start is quiet, the end is not.
 * The same time for both means no quiet time at all.
 */
export function inQuietHours(quiet: QuietHours, at: Date = new Date()): boolean {
  if (!quiet.enabled) return false;
  const from = minutes(quiet.from);
  const to = minutes(quiet.to);
  if (from === to) return false;
  const now = at.getHours() * 60 + at.getMinutes();
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/** Whether new mail for `account` may alert right now. */
export function newMailMayAlert(
  account: string,
  at: Date = new Date(),
  rules: NotificationRules = loadNotificationRules(),
): boolean {
  const who = String(account || '')
    .trim()
    .toLowerCase();
  if (who && rules.mutedAccounts.includes(who)) return false;
  return !inQuietHours(rules.quietHours, at);
}
