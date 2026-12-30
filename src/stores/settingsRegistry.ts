import { i18n } from '../utils/i18n';
import { isMemoryConstrained } from '../utils/memory-profile';
import { isTauriMobile } from '../utils/platform.js';
import { DEFAULT_READER_ADVANCE, normalizeReaderAdvance } from '../utils/reader-advance';
import {
  DEFAULT_READER_HEADER_ACTIONS,
  normalizeReaderHeaderActions,
} from '../utils/reader-header-actions';
import { normalizeTemplates } from '../utils/templates';
import { Local } from '../utils/storage';
// The counts under the message list, as Thunderbird's status bar has them
// (Settings > Appearance > Message counts). "shown" is what a search or a
// filter leaves in the list, "selected" the ticked messages; both show only
// while there is something to count. "read" is off until chosen: it is the
// total less the unread.
export const LIST_COUNTS = ['unread', 'read', 'total', 'shown', 'selected'] as const;
export type ListCount = (typeof LIST_COUNTS)[number];
export const DEFAULT_LIST_COUNTS: ListCount[] = ['unread', 'total', 'shown', 'selected'];
export const normalizeListCounts = (value: unknown): ListCount[] => {
  let list = value;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      list = null;
    }
  }
  if (!Array.isArray(list)) return [...DEFAULT_LIST_COUNTS];
  return LIST_COUNTS.filter((id) => (list as unknown[]).includes(id));
};

export const SETTING_SCOPES = {
  ACCOUNT: 'account',
  DEVICE: 'device',
  HYBRID: 'hybrid',
} as const;

/**
 * The terminal client (src/cli) sets this before the app loads. A terminal
 * draws text, so messages are composed and shown as plain text there by
 * default (both switchable in Settings, see getMessageFormat).
 * Other platforms keep their defaults.
 */
const isTerminalClient =
  typeof globalThis !== 'undefined' &&
  (globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean }).__FORWARDEMAIL_TERMINAL__ === true;

/**
 * A phone or tablet: the Android and iOS apps, or a browser whose primary
 * pointer is a finger (the same test as isTouchPrimary in utils/platform).
 * A stray tap opens a link there and no hover shows where it goes, so links
 * ask first by default (confirm_open_links).
 */
const fingerIsPrimary = ((): boolean => {
  if (isTauriMobile) return true;
  try {
    return Boolean(globalThis.matchMedia?.('(hover: none) and (pointer: coarse)')?.matches);
  } catch {
    return false;
  }
})();

export const MESSAGE_FORMATS = ['html', 'text-first', 'text'] as const;
export type MessageFormat = (typeof MESSAGE_FORMATS)[number];

/**
 * How much of a new email a notification shows, from most to least:
 * sender, subject and preview; sender and subject; sender; nothing.
 */
export const NOTIFICATION_PREVIEWS = ['full', 'sender_subject', 'sender', 'none'] as const;
export type NotificationPreview = (typeof NOTIFICATION_PREVIEWS)[number];

const previewSetting = (id: string, label: string, fallback: NotificationPreview) => ({
  id,
  portable: true,
  label,
  scope: SETTING_SCOPES.DEVICE,
  localKey: id,
  valueType: 'string' as const,
  defaultValue: fallback,
  localParse: (raw: unknown) => (NOTIFICATION_PREVIEWS.includes(raw as never) ? raw : fallback),
  localSerialize: (value: unknown) =>
    NOTIFICATION_PREVIEWS.includes(value as never) ? String(value) : fallback,
});

export type SettingScope = (typeof SETTING_SCOPES)[keyof typeof SETTING_SCOPES];
export type ValueType = 'string' | 'boolean' | 'number' | 'json';

export type SettingDefinition = {
  id: string;
  label: string;
  scope: SettingScope;
  localKey?: string | ((account: string) => string);
  remotePath?: string[];
  valueType?: ValueType;
  defaultValue?: unknown;
  accountScoped?: boolean;
  localFallbackOnDefault?: boolean;
  sensitive?: boolean;
  /**
   * A device setting that holds something of the accounts signed in (their
   * addresses, text they wrote), so it is cleared when the last one signs
   * out. The other device settings are kept (see Local.keepOnSignOut).
   */
  accountData?: boolean;
  /**
   * Whether this setting travels to another device over QR pairing.
   * Opt-in on purpose: a new DEVICE-scope setting stays put until someone
   * decides it makes sense on a different form factor. Layout, density and
   * the sync/prefetch tuning block are the standing counter-examples: a
   * phone has no use for a desktop's three-pane layout or its body-sync
   * budget.
   */
  portable?: boolean;
  storage?: string;
  overrideKey?: string;
  defaultOverride?: boolean;
  localParse?: (raw: unknown) => unknown;
  localSerialize?: (value: unknown) => string | undefined;
  normalizeRemote?: (value: unknown) => unknown;
  serializeRemote?: (value: unknown) => unknown;
};

const toLower = (value: unknown): string => (value == null ? '' : String(value).toLowerCase());

/** Sizes of the app's text, as a multiple of the usual one. */
export const TEXT_SIZES = [0.9, 1, 1.1, 1.25, 1.4, 1.6] as const;
export const normalizeTextSize = (value: unknown): number => {
  const wanted = Number(value);
  if (!Number.isFinite(wanted) || wanted <= 0) return 1;
  return TEXT_SIZES.reduce((best, size) =>
    Math.abs(size - wanted) < Math.abs(best - wanted) ? size : best,
  );
};

export const normalizeLayoutMode = (value: unknown): string => {
  const mode = toLower(value);
  if (!mode) {
    return 'full';
  }

  if (mode === 'personal') {
    return 'classic';
  }

  if (mode === 'compact' || mode === 'productivity') {
    return 'full';
  }

  // classic: the reader beside the list; horizontal: the reader under it.
  if (mode === 'classic' || mode === 'full' || mode === 'horizontal') {
    return mode;
  }

  return 'full';
};

export const serializeLayoutMode = (value: unknown): string => {
  const mode = toLower(value);
  if (!mode || mode === 'classic') {
    return 'personal';
  }

  if (mode === 'full') {
    return 'compact';
  }

  return mode;
};

const parseBoolean = (raw: unknown, fallback = false): boolean => {
  if (raw === null || raw === undefined) {
    return fallback;
  }

  if (typeof raw === 'boolean') {
    return raw;
  }

  const normalized = String(raw).toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }

  if (normalized === 'false' || normalized === '0') {
    return false;
  }

  return fallback;
};

const parseNumber = (raw: unknown, fallback = 0): number => {
  if (raw === null || raw === undefined) {
    return fallback;
  }

  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const parseJson = <T>(raw: unknown, fallback: T): T => {
  if (raw === null || raw === undefined) {
    return fallback;
  }

  try {
    const parsed = JSON.parse(String(raw));
    return parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
};

const serializeBoolean = (value: unknown): string => (value ? 'true' : 'false');

const serializeJson = (value: unknown): string => {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return JSON.stringify(null);
  }
};

export const SETTINGS_REGISTRY: Record<string, SettingDefinition> = {
  locale: {
    id: 'locale',
    portable: true,
    label: 'Locale',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'formatting_locale',
    valueType: 'string',
    defaultValue: 'auto',
  },
  // The language of the interface: a code from AVAILABLE_LOCALES (utils/i18n),
  // or 'auto' to follow the browser. Read by i18n before any account exists,
  // so the sign-in page is in the chosen language too.
  language: {
    id: 'language',
    portable: true,
    label: 'Language',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'language',
    valueType: 'string',
    defaultValue: 'auto',
  },
  theme: {
    id: 'theme',
    portable: true,
    label: 'Theme',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'theme',
    valueType: 'string',
    defaultValue: 'system',
  },
  // The size of the text of the app itself (lists, buttons, the editor), on
  // this device: a phone and a large screen want different ones.
  text_size: {
    id: 'text_size',
    label: 'Text Size',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'text_size',
    valueType: 'number',
    defaultValue: 1,
    localParse: (raw) => normalizeTextSize(raw),
    localSerialize: (value) => String(normalizeTextSize(value)),
  },
  // Whether the settings of this device are also kept in the account, for
  // the other devices signed in to it (see getSyncedPreferences).
  settings_sync: {
    id: 'settings_sync',
    label: 'Sync Settings',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'settings_sync',
    valueType: 'boolean',
    defaultValue: true,
    localParse: (raw) => parseBoolean(raw, true),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  layout_mode: {
    id: 'layout_mode',
    label: 'Layout',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'layout_mode',
    valueType: 'string',
    defaultValue: 'full',
  },
  /**
   * Row density, specification §2.6. Deliberately separate from layout_mode
   * rather than folded into it: layout_mode chooses where the reader sits,
   * density chooses how tall a list row is. They are orthogonal, and a user who
   * wants a side-by-side reader has no reason to also want taller rows.
   *
   * Defaults to compact because the message list is this app's dominant surface
   * and marketing spacing does not transfer to a mail client. Mobile ignores
   * this and is always comfortable, enforced in CSS.
   */
  list_density: {
    id: 'list_density',
    label: 'Density',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'list_density',
    valueType: 'string',
    defaultValue: 'compact',
  },
  // Whether the list groups a message with its replies. Off shows every
  // message on a row of its own.
  conversation_view: {
    id: 'conversation_view',
    portable: true,
    label: 'Conversation View',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'conversation_view',
    valueType: 'boolean',
    defaultValue: true,
    localParse: (raw) => parseBoolean(raw, true),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  compose_plain_default: {
    id: 'compose_plain_default',
    portable: true,
    label: 'Plain Text Default',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'compose_plain_default',
    valueType: 'boolean',
    defaultValue: isTerminalClient,
    localParse: (raw) => parseBoolean(raw, isTerminalClient),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  attachment_reminder: {
    id: 'attachment_reminder',
    portable: true,
    label: 'Attachment Reminder',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'attachment_reminder',
    valueType: 'boolean',
    defaultValue: true,
    localParse: (raw) => parseBoolean(raw, true),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  // Not portable: a paired phone is a new device and should get its own
  // chance at the checklist.
  get_started_dismissed: {
    id: 'get_started_dismissed',
    label: 'Get Started Dismissed',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'get_started_dismissed',
    valueType: 'boolean',
    defaultValue: false,
    localParse: (raw) => parseBoolean(raw, false),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  // The setup and tour after the first sign-in on this device (stores/firstRun.ts).
  first_run: {
    id: 'first_run',
    label: 'First Run',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'first_run',
    valueType: 'string',
    defaultValue: '',
  },
  // Settings > Templates (utils/templates.ts). Pairing merges the two devices'
  // templates instead of replacing one list with the other (device-sync/bundle.ts).
  mail_templates: {
    id: 'mail_templates',
    accountData: true,
    portable: true,
    label: 'Templates',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'mail_templates',
    valueType: 'json',
    defaultValue: [],
    localParse: (raw) => normalizeTemplates(raw),
    localSerialize: (value) => JSON.stringify(normalizeTemplates(value)),
  },
  // Settings > Keyboard shortcuts: name the key in a button's tooltip,
  // "Archive (A)". On by default, so every button that has a key says which.
  // The labels of a message as coloured chips in the message list, under its
  // subject. They are the message's IMAP keywords, so a filter that sets one
  // shows there too.
  list_labels: {
    id: 'list_labels',
    portable: true,
    label: 'Show Labels in the Message List',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'list_labels',
    valueType: 'boolean',
    defaultValue: true,
    localParse: (raw) => parseBoolean(raw, true),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  tooltip_shortcuts: {
    id: 'tooltip_shortcuts',
    portable: true,
    label: 'Show Keyboard Shortcuts in Tooltips',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'tooltip_shortcuts',
    valueType: 'boolean',
    defaultValue: true,
    localParse: (raw) => parseBoolean(raw, true),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  // The desktop look: flush panes, rounded controls, sender avatars, account
  // and app rails, no top bar. On by default on the web and the desktop apps.
  // The phone apps have their own layout and hide the switch, so they keep it
  // off. So does the terminal client: the look is a visual one (its rails
  // are icons with no words, which a character grid shows as bare glyphs),
  // and the terminal's screens were laid out with the classic layout. Never
  // synced to another device, and turning it off restores the classic layout
  // exactly.
  layout_preview: {
    id: 'layout_preview',
    label: 'Layout Preview',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'layout_preview',
    valueType: 'boolean',
    defaultValue: !isTauriMobile && !isTerminalClient,
    localParse: (raw) => parseBoolean(raw, !isTauriMobile && !isTerminalClient),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  // All inboxes: the signed-in accounts left out of the combined list. It
  // names the ones left out, so an account added later is in the list without
  // anyone choosing it. Which accounts a device has differs by device, so it
  // stays on this one.
  unified_inbox_excluded: {
    id: 'unified_inbox_excluded',
    accountData: true,
    label: 'All Inboxes Excluded Accounts',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'unified_inbox_excluded',
    valueType: 'json',
    defaultValue: [],
    localParse: (raw) => parseJson(raw, []),
    localSerialize: (value) => serializeJson(Array.isArray(value) ? value : []),
  },
  default_reply_all: {
    id: 'default_reply_all',
    portable: true,
    label: 'Default Reply All',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'default_reply_all',
    valueType: 'boolean',
    defaultValue: false,
    localParse: (raw) => parseBoolean(raw, false),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  send_and_archive_default: {
    id: 'send_and_archive_default',
    portable: true,
    label: 'Send & Archive Default',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'send_and_archive_default',
    valueType: 'boolean',
    defaultValue: false,
    localParse: (raw) => parseBoolean(raw, false),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  // Undo-send window in milliseconds. 0 = off (send immediately). When set,
  // Send stores the message with this deadline and the main window's
  // pending-send queue submits it when the deadline passes, even if the
  // compose window has closed or a webview timer was suspended.
  undo_send_delay: {
    id: 'undo_send_delay',
    portable: true,
    label: 'Undo Send Delay',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'undo_send_delay',
    valueType: 'number',
    defaultValue: 0,
    localParse: (raw) => parseNumber(raw, 0),
    localSerialize: (value) => String(Number(value) || 0),
  },
  // How long (ms) an opened message stays open before it is marked read.
  // 0 = at once, -1 = never (only Mark read marks it).
  mark_read_delay: {
    id: 'mark_read_delay',
    portable: true,
    label: 'Mark as Read',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'mark_read_delay',
    valueType: 'number',
    defaultValue: 0,
    localParse: (raw) => parseNumber(raw, 0),
    localSerialize: (value) => String(Number(value) || 0),
  },
  // What the reader shows after the open message is archived, deleted or
  // moved (see utils/reader-advance.ts).
  reader_advance: {
    id: 'reader_advance',
    portable: true,
    label: 'After Archive, Delete or Move',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'reader_advance',
    valueType: 'string',
    defaultValue: DEFAULT_READER_ADVANCE,
    localParse: (raw) => normalizeReaderAdvance(raw),
    localSerialize: (value) => normalizeReaderAdvance(value),
  },
  // Buttons the message reader shows in its header (see
  // utils/reader-header-actions.ts). The default is the Full Screen bar as it was.
  reader_header_actions: {
    id: 'reader_header_actions',
    portable: true,
    label: 'Quick Actions',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'reader_header_actions',
    valueType: 'json',
    defaultValue: DEFAULT_READER_HEADER_ACTIONS,
    localParse: (raw) => normalizeReaderHeaderActions(raw),
    localSerialize: (value) => JSON.stringify(normalizeReaderHeaderActions(value)),
  },
  list_counts: {
    id: 'list_counts',
    portable: true,
    label: 'Message Counts',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'list_counts',
    valueType: 'json',
    defaultValue: DEFAULT_LIST_COUNTS,
    localParse: (raw) => normalizeListCounts(raw),
    localSerialize: (value) => JSON.stringify(normalizeListCounts(value)),
  },
  archive_folder: {
    id: 'archive_folder',
    label: 'Archive Folder',
    scope: SETTING_SCOPES.ACCOUNT,
    remotePath: ['mail', 'archive_folder'],
    localKey: (account) => `archive_folder_${account}`,
    valueType: 'string',
    defaultValue: '',
    accountScoped: true,
    localFallbackOnDefault: true,
  },
  sent_folder: {
    id: 'sent_folder',
    label: 'Sent Folder',
    scope: SETTING_SCOPES.ACCOUNT,
    remotePath: ['mail', 'sent_folder'],
    localKey: (account) => `sent_folder_${account}`,
    valueType: 'string',
    defaultValue: '',
    accountScoped: true,
    localFallbackOnDefault: true,
  },
  drafts_folder: {
    id: 'drafts_folder',
    label: 'Drafts Folder',
    scope: SETTING_SCOPES.ACCOUNT,
    remotePath: ['mail', 'drafts_folder'],
    localKey: (account) => `drafts_folder_${account}`,
    valueType: 'string',
    defaultValue: '',
    accountScoped: true,
    localFallbackOnDefault: true,
  },
  trash_folder: {
    id: 'trash_folder',
    label: 'Trash Folder',
    scope: SETTING_SCOPES.ACCOUNT,
    remotePath: ['mail', 'trash_folder'],
    localKey: (account) => `trash_folder_${account}`,
    valueType: 'string',
    defaultValue: '',
    accountScoped: true,
    localFallbackOnDefault: true,
  },
  junk_folder: {
    id: 'junk_folder',
    label: 'Spam Folder',
    scope: SETTING_SCOPES.ACCOUNT,
    remotePath: ['mail', 'junk_folder'],
    localKey: (account) => `junk_folder_${account}`,
    valueType: 'string',
    defaultValue: '',
    accountScoped: true,
    localFallbackOnDefault: true,
  },
  font: {
    id: 'font',
    portable: true,
    label: 'Font',
    scope: SETTING_SCOPES.DEVICE,
    localKey: (account) => `font_${account}`,
    valueType: 'string',
    defaultValue: 'system',
    accountScoped: true,
  },
  external_browser_override: {
    id: 'external_browser_override',
    label: 'External Browser Override',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'external_browser_override',
    valueType: 'string',
    defaultValue: '',
    localParse: (raw) => (raw == null ? '' : String(raw).trim()),
    localSerialize: (value) => String(value ?? '').trim(),
  },
  spam_report_address: {
    id: 'spam_report_address',
    portable: true,
    label: 'Spam Report Address',
    scope: SETTING_SCOPES.DEVICE,
    localKey: (account) => `spam_report_address_${account}`,
    valueType: 'string',
    defaultValue: '',
    accountScoped: true,
    localParse: (raw) => (raw == null ? '' : String(raw).trim()),
    localSerialize: (value) => String(value ?? '').trim(),
  },
  spam_report_delete: {
    id: 'spam_report_delete',
    portable: true,
    label: 'Delete Reported Spam',
    scope: SETTING_SCOPES.DEVICE,
    localKey: (account) => `spam_report_delete_${account}`,
    valueType: 'boolean',
    defaultValue: false,
    accountScoped: true,
    localParse: (raw) => parseBoolean(raw, false),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  block_remote_images: {
    id: 'block_remote_images',
    portable: true,
    label: 'Block Remote Images',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'block_remote_images',
    valueType: 'boolean',
    defaultValue: true,
    localParse: (raw) => parseBoolean(raw, true),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  notify_app_updates: {
    id: 'notify_app_updates',
    label: 'App Update Notifications',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'notify_app_updates',
    valueType: 'boolean',
    defaultValue: true,
    localParse: (raw) => parseBoolean(raw, true),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  strip_link_tracking: {
    id: 'strip_link_tracking',
    portable: true,
    label: 'Remove Link Tracking',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'strip_link_tracking',
    valueType: 'boolean',
    defaultValue: false,
    localParse: (raw) => parseBoolean(raw, false),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  // Ask before a link in a message opens, showing its whole address. On by
  // default on phones and tablets, where a stray tap opens a link and no
  // hover shows where it goes; off on a desktop. Not portable: each device
  // keeps the default for its kind until the user chooses there.
  confirm_open_links: {
    id: 'confirm_open_links',
    label: 'Confirm Before Opening Links',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'confirm_open_links',
    valueType: 'boolean',
    defaultValue: fingerIsPrimary,
    localParse: (raw) => parseBoolean(raw, fingerIsPrimary),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  block_tracking_pixels: {
    id: 'block_tracking_pixels',
    portable: true,
    label: 'Block Tracking Pixels',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'block_tracking_pixels',
    valueType: 'boolean',
    defaultValue: true,
    localParse: (raw) => parseBoolean(raw, true),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  // What a new-mail notification shows while the app is unlocked (or has no
  // App Lock), and while App Lock has it locked.
  notification_preview_unlocked: previewSetting(
    'notification_preview_unlocked',
    'Notification content when unlocked',
    'sender_subject',
  ),
  notification_preview_locked: previewSetting(
    'notification_preview_locked',
    'Notification content when locked',
    'none',
  ),
  /**
   * How a message is shown: as the sender formatted it (html), the sender's
   * own plain-text version when there is one (text-first), or always as
   * plain text (text). Read through getMessageFormat, which falls back to the
   * older view_plain_text switch (on by default in the terminal).
   */
  message_format: {
    id: 'message_format',
    portable: true,
    label: 'Message format',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'message_format',
    valueType: 'string',
    defaultValue: 'html',
    localParse: (raw) => (MESSAGE_FORMATS.includes(raw as never) ? raw : 'html'),
    localSerialize: (value) => (MESSAGE_FORMATS.includes(value as never) ? String(value) : 'html'),
  },
  // The earlier on/off switch, read only to carry a saved choice over to
  // message_format (see getMessageFormat).
  view_plain_text: {
    id: 'view_plain_text',
    portable: true,
    label: 'View Emails As Plain Text',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'view_plain_text',
    valueType: 'boolean',
    defaultValue: isTerminalClient,
    localParse: (raw) => parseBoolean(raw, isTerminalClient),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  prefetch_enabled: {
    id: 'prefetch_enabled',
    label: 'Background Sync',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'prefetch_enabled',
    valueType: 'boolean',
    defaultValue: true,
    localParse: () => true,
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  cache_prefetch_enabled: {
    id: 'cache_prefetch_enabled',
    label: 'Body Prefetch',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'cache_prefetch_enabled',
    valueType: 'boolean',
    defaultValue: true,
    localParse: () => true,
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  prefetch_folders: {
    id: 'prefetch_folders',
    label: 'Extra Prefetch Folders',
    scope: SETTING_SCOPES.DEVICE,
    localKey: (account) => `prefetch_folders_${account}`,
    valueType: 'json',
    defaultValue: [],
    accountScoped: true,
    localParse: (raw) => parseJson(raw, []),
    localSerialize: (value) => serializeJson(Array.isArray(value) ? value : []),
  },
  sync_scope: {
    id: 'sync_scope',
    label: 'Sync Scope',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'sync_scope',
    valueType: 'string',
    defaultValue: 'all',
  },
  sync_page_size: {
    id: 'sync_page_size',
    label: 'Sync Page Size',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'sync_page_size',
    valueType: 'number',
    defaultValue: 50,
  },
  sync_max_headers: {
    id: 'sync_max_headers',
    label: 'Sync Max Headers',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'sync_max_headers',
    valueType: 'number',
    defaultValue: 500,
  },
  sync_body_limit: {
    id: 'sync_body_limit',
    label: 'Sync Body Limit',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'sync_body_limit',
    valueType: 'number',
    defaultValue: 100,
  },
  search_body_indexing: {
    id: 'search_body_indexing',
    label: 'Body Indexing',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'search_body_indexing',
    valueType: 'boolean',
    // Off by default on phones and tablets, as resolveSearchBodyIndexing()
    // does: body text is most of the search index, and its memory took the
    // iOS web content process over its limit (the app went blank and
    // reloaded). The mailbox load copies this value into the search store.
    defaultValue: !isMemoryConstrained,
    localParse: (raw) => parseBoolean(raw, !isMemoryConstrained),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  labels: {
    id: 'labels',
    label: 'Labels',
    scope: SETTING_SCOPES.ACCOUNT,
  },
  saved_searches: {
    id: 'saved_searches',
    portable: true,
    label: 'Saved Searches',
    scope: SETTING_SCOPES.DEVICE,
    storage: 'indexeddb',
  },
  pgp_keys: {
    id: 'pgp_keys',
    portable: true,
    label: 'PGP Keys',
    scope: SETTING_SCOPES.DEVICE,
    localKey: (account) => `pgp_keys_${account}`,
    valueType: 'json',
    defaultValue: [],
    accountScoped: true,
    sensitive: true,
    localParse: (raw) => parseJson(raw, []),
    localSerialize: (value) => serializeJson(Array.isArray(value) ? value : []),
  },
  pgp_passphrases: {
    id: 'pgp_passphrases',
    portable: true,
    label: 'PGP Passphrases',
    scope: SETTING_SCOPES.DEVICE,
    localKey: (account) => `pgp_passphrases_${account}`,
    valueType: 'json',
    defaultValue: {},
    accountScoped: true,
    sensitive: true,
    localParse: (raw) => parseJson(raw, {}),
    localSerialize: (value) => serializeJson(value || {}),
  },
  default_calendar_id: {
    id: 'default_calendar_id',
    portable: true,
    label: 'Default Calendar for Invites',
    scope: SETTING_SCOPES.DEVICE,
    localKey: (account) => `default_calendar_id_${account}`,
    valueType: 'string',
    defaultValue: '',
    accountScoped: true,
  },
  hide_completed_todos: {
    id: 'hide_completed_todos',
    portable: true,
    label: 'Hide Completed Todos',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'hide_completed_todos',
    valueType: 'boolean',
    defaultValue: false,
    localParse: (raw) => parseBoolean(raw, false),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
  start_week_on_sunday: {
    id: 'start_week_on_sunday',
    portable: true,
    label: 'Start Week on Sunday',
    scope: SETTING_SCOPES.DEVICE,
    localKey: 'start_week_on_sunday',
    valueType: 'boolean',
    defaultValue: true,
    localParse: (raw) => parseBoolean(raw, true),
    localSerialize: (value) => serializeBoolean(Boolean(value)),
  },
};

export const getSettingDefinition = (id: string): SettingDefinition | undefined =>
  SETTINGS_REGISTRY[id] || null;

/**
 * A setting's name in the interface language (ui.utils.settingLabels), as a
 * list of changed settings shows it. A component passes `$t` so the name
 * follows a change of language.
 */
export function settingLabel(
  id: string,
  translate: (key: string, params?: Record<string, unknown>) => string = (key, params) =>
    i18n.t(key, params),
): string {
  const definition = getSettingDefinition(id);
  if (!definition) return id;
  const key = `ui.utils.settingLabels.${id.replace(/[_-](\w)/g, (_, c: string) => c.toUpperCase())}`;
  const text = translate(key);
  return text === key ? definition.label : text;
}

// The settings of this device stay when the last account signs out, apart
// from those that hold something of an account. One kept under a key of its
// own account (a function) goes with that account.
Local.keepOnSignOut?.(
  Object.values(SETTINGS_REGISTRY)
    .filter((def) => def.scope === SETTING_SCOPES.DEVICE && !def.accountData)
    .map((def) => def.localKey)
    .filter((key): key is string => typeof key === 'string'),
);

/**
 * Ids of every setting that may be carried to another device.
 * See SettingDefinition.portable for why this is an allowlist.
 */
export const getPortableSettingIds = (): string[] =>
  Object.values(SETTINGS_REGISTRY)
    .filter((def) => def.portable)
    .map((def) => def.id);

/**
 * Portable device-local values that predate the settings registry.
 *
 * `profile_image_{email}` is deliberately absent: it is stored as a data URL
 * and routinely runs to tens of kilobytes, which would turn a two-frame
 * pairing code into a sixty-frame one for an avatar.
 */
export const PORTABLE_EXTRA_KEYS: { id: string; localKey: (account: string) => string }[] = [
  { id: 'signature', localKey: (account) => `signature_${account}` },
  { id: 'signature_html', localKey: (account) => `signature_html_${account}` },
  { id: 'signature_enabled', localKey: (account) => `signature_enabled_${account}` },
  // settingsStore lowercases the account for profile keys; match it exactly or
  // the value lands under a key nothing reads.
  { id: 'profile_name', localKey: (account) => `profile_name_${account.toLowerCase()}` },
];

/**
 * The longest value the account keeps for one setting (the server's limit).
 * A longer one, such as a signature with a picture in it, stays on its device.
 */
export const MAX_SYNCED_PREFERENCE_LENGTH = 32_768;

export type SyncedPreference = {
  id: string;
  localKey: string;
  /** What this version of the app would store for a value: null for none. */
  clean: (raw: unknown) => string | null;
};

/**
 * The settings kept in the account for every device signed in to it
 * (Settings > Sync): those that may be carried to another device, with the
 * signature and the display name.
 *
 * Never the PGP keys or their passphrases, which stay on the devices they
 * were put on. Templates and saved searches stay too: they are text of the
 * user, and move with a pairing code or a file.
 */
export const getSyncedPreferences = (account: string): SyncedPreference[] => {
  const out: SyncedPreference[] = [];
  for (const def of Object.values(SETTINGS_REGISTRY)) {
    if (!def.portable || def.sensitive || def.accountData) continue;
    const localKey = resolveLocalKey(def, account);
    if (!localKey) continue;
    out.push({
      id: def.id,
      localKey,
      clean: (raw) =>
        raw === null || raw === undefined
          ? null
          : (serializeLocalValue(def, parseLocalValue(def, raw)) ?? null),
    });
  }
  for (const extra of PORTABLE_EXTRA_KEYS) {
    out.push({
      id: extra.id,
      localKey: extra.localKey(account),
      clean: (raw) => (typeof raw === 'string' && raw !== '' ? raw : null),
    });
  }
  return out;
};

export const resolveLocalKey = (
  def: SettingDefinition | undefined,
  account?: string,
): string | null | undefined => {
  if (!def?.localKey) {
    return null;
  }

  if (typeof def.localKey === 'function') {
    return def.localKey(account || 'default');
  }

  return def.localKey;
};

export const resolveOverrideKey = (
  def: SettingDefinition | undefined,
  account?: string,
): string | null | undefined => {
  if (def?.scope !== SETTING_SCOPES.HYBRID) {
    return null;
  }

  const suffix = def.accountScoped ? `_${account || 'default'}` : '';
  return def.overrideKey || `setting_override_${def.id}${suffix}`;
};

export const parseLocalValue = (def: SettingDefinition | undefined, raw: unknown): unknown => {
  if (!def) {
    return raw;
  }

  if (def.localParse) {
    return def.localParse(raw);
  }

  const fallback = def.defaultValue;
  if (def.valueType === 'boolean') {
    return parseBoolean(raw, fallback as boolean);
  }

  if (def.valueType === 'number') {
    return parseNumber(raw, fallback as number);
  }

  if (def.valueType === 'json') {
    return parseJson(raw, fallback);
  }

  if (raw === null || raw === undefined) {
    return fallback;
  }

  return raw;
};

export const serializeLocalValue = (
  def: SettingDefinition | undefined,
  value: unknown,
): string | null | undefined => {
  if (!def) {
    return value == null ? null : String(value);
  }

  if (def.localSerialize) {
    return def.localSerialize(value);
  }

  if (def.valueType === 'boolean') {
    return serializeBoolean(Boolean(value));
  }

  if (def.valueType === 'number') {
    return value == null ? null : String(value);
  }

  if (def.valueType === 'json') {
    return serializeJson(value);
  }

  if (value === null || value === undefined) {
    return null;
  }

  return String(value);
};

export const normalizeRemoteValue = (
  def: SettingDefinition | undefined,
  value: unknown,
): unknown => {
  if (!def) {
    return value;
  }

  if (def.normalizeRemote) {
    return def.normalizeRemote(value);
  }

  return value ?? def.defaultValue;
};

export const serializeRemoteValue = (
  def: SettingDefinition | undefined,
  value: unknown,
): unknown => {
  if (!def) {
    return value;
  }

  if (def.serializeRemote) {
    return def.serializeRemote(value);
  }

  return value;
};
