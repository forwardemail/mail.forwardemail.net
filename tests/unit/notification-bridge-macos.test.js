// The macOS desktop app: the permission is the person's choice in System
// Settings and the system can refuse a notification. The Settings button
// "Send a test notification" did nothing when that happened: the bridge read
// a permission answer cached at startup and never heard a refusal.
//
// The plugin commands are faked here the way src-tauri/plugins/
// tauri-plugin-notification/src/macos.rs answers them.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The system as the fake plugin sees it.
const mac = vi.hoisted(() => ({
  // true: allowed, false: off in System Settings, null: not asked yet
  permission: true,
  refusal: null,
  shown: [],
}));

const invoke = vi.hoisted(() =>
  vi.fn(async (command, args) => {
    if (command === 'plugin:notification|is_permission_granted') return mac.permission;
    if (command === 'plugin:notification|notify') {
      if (mac.permission !== true) {
        throw 'Notifications are not allowed for this app in System Settings';
      }
      if (mac.refusal) throw mac.refusal;
      mac.shown.push(args.options);
      return null;
    }
    throw new Error(`unexpected command ${command}`);
  }),
);

vi.mock('@tauri-apps/api/core', () => ({ invoke }));

// What the plugin's page script answers: whatever it read when the app
// started, and a send that reports nothing.
const pageScript = vi.hoisted(() => ({
  isPermissionGranted: vi.fn(async () => true),
  requestPermission: vi.fn(async () => 'denied'),
  sendNotification: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-notification', () => pageScript);

vi.mock('../../src/utils/platform.js', () => ({
  isTauri: true,
  isTauriMobile: false,
  isTauriMacOS: true,
}));
vi.mock('../../src/utils/storage.js', () => ({
  Local: { get: () => 'user@example.com', set: () => {}, remove: () => {} },
  Accounts: { getAll: () => [{ email: 'user@example.com' }] },
}));
vi.mock('../../src/utils/tauri-bridge.js', () => ({ setBadgeCount: vi.fn() }));
vi.mock('../../src/utils/favicon-badge.js', () => ({ updateFaviconBadge: vi.fn() }));
vi.mock('../../src/utils/remote.js', () => ({ Remote: { request: vi.fn() } }));
vi.mock('../../src/utils/sync-helpers.ts', () => ({ extractFromField: vi.fn(() => '') }));
vi.mock('../../src/stores/mailboxStore', () => ({
  mailboxStore: {
    state: { folders: { subscribe: (fn) => (fn([]), () => {}) } },
    actions: { getSentFolderPath: () => 'Sent', getDraftsFolderPath: () => 'Drafts' },
  },
}));
vi.mock('../../src/utils/demo-mode.js', () => ({ isDemoMode: vi.fn(() => false) }));
vi.mock('../../src/utils/push-notifications.js', () => ({ getPushProviderForAccount: () => null }));

import {
  getPermissionState,
  notify,
  requestPermission,
} from '../../src/utils/notification-bridge.js';
import { showTestNotification } from '../../src/utils/notification-manager.js';

describe('notifications in the macOS desktop app', () => {
  beforeEach(() => {
    window.__TAURI_OS_PLUGIN_INTERNALS__ = { platform: 'macos' };
    mac.permission = true;
    mac.refusal = null;
    mac.shown = [];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    delete window.__TAURI_OS_PLUGIN_INTERNALS__;
    vi.restoreAllMocks();
  });

  it('hands the notification to the plugin and waits for its answer', async () => {
    expect(await notify({ title: 'Carol Chen', body: 'Quarterly numbers' })).toBe(true);
    expect(mac.shown).toHaveLength(1);
    expect(mac.shown[0]).toMatchObject({ title: 'Carol Chen', body: 'Quarterly numbers' });
    expect(Number.isInteger(mac.shown[0].id)).toBe(true);
  });

  it('leaves the body as written (only Linux reads it as markup)', async () => {
    const body = '<a href="https://phish.example">Invoice</a> & more';
    expect(await notify({ title: 'Carol Chen', body })).toBe(true);
    expect(mac.shown[0].body).toBe(body);
  });

  it('says so when macOS refuses the notification', async () => {
    mac.refusal = 'Notifications are not allowed for this application';
    expect(await notify({ title: 'Carol Chen', body: 'Quarterly numbers' })).toBe(false);
    expect(mac.shown).toHaveLength(0);
  });

  it('the test button reports a refused notification', async () => {
    expect(await showTestNotification()).toBe(true);
    expect(mac.shown).toHaveLength(1);

    mac.refusal = 'Notifications are not allowed for this application';
    expect(await showTestNotification()).toBe(false);
    expect(mac.shown).toHaveLength(1);
  });

  it('reads the permission from the system every time', async () => {
    expect(await getPermissionState()).toBe('granted');

    // Turned off in System Settings while the app runs.
    mac.permission = false;
    expect(await getPermissionState()).toBe('denied');
    expect(await notify({ title: 'Carol Chen' })).toBe(false);
    expect(await showTestNotification()).toBe(false);
    expect(mac.shown).toHaveLength(0);

    // And back on, with no restart.
    mac.permission = true;
    expect(await getPermissionState()).toBe('granted');
    expect(await notify({ title: 'Carol Chen' })).toBe(true);
    expect(mac.shown).toHaveLength(1);
  });

  it('is not allowed until the person answers the prompt', async () => {
    mac.permission = null;
    expect(await getPermissionState()).toBe('default');
    expect(await notify({ title: 'Carol Chen' })).toBe(false);

    // The prompt, then the person's answer.
    pageScript.requestPermission.mockImplementationOnce(async () => {
      mac.permission = true;
      return 'granted';
    });
    expect(await requestPermission()).toBe('granted');
    expect(await notify({ title: 'Carol Chen' })).toBe(true);
  });

  it('already allowed: no prompt is asked for', async () => {
    pageScript.requestPermission.mockClear();
    expect(await requestPermission()).toBe('granted');
    expect(pageScript.requestPermission).not.toHaveBeenCalled();
  });
});

describe('notifications in the Windows and Linux desktop apps', () => {
  beforeEach(() => {
    window.__TAURI_OS_PLUGIN_INTERNALS__ = { platform: 'linux' };
    invoke.mockClear();
    pageScript.sendNotification.mockClear();
  });

  afterEach(() => {
    delete window.__TAURI_OS_PLUGIN_INTERNALS__;
  });

  it('still go through the plugin page script', async () => {
    expect(await getPermissionState()).toBe('granted');
    expect(await notify({ title: 'Carol Chen', body: 'Quarterly numbers' })).toBe(true);
    expect(pageScript.sendNotification).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
  });
});
