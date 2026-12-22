import {
  cleanupPushNotifications,
  initPushNotifications,
} from '../../src/utils/push-notifications.js';

const { callbacks, listenerCleanup, registerPushTokenMock, unregisterPushTokenMock } = vi.hoisted(
  () => ({
    callbacks: {},
    listenerCleanup: { unregister: vi.fn(() => Promise.resolve()) },
    registerPushTokenMock: vi.fn(() =>
      Promise.resolve({ id: 'registration-id', aliasId: 'alias-1' }),
    ),
    unregisterPushTokenMock: vi.fn(() => Promise.resolve()),
  }),
);

vi.mock('../../src/utils/platform.js', () => ({
  isTauri: true,
  isTauriMobile: true,
}));

vi.mock('../../src/utils/background-service.js', () => ({
  listPushTokens: vi.fn().mockResolvedValue([]),
  registerPushToken: registerPushTokenMock,
  registerPushTokenForAccount: vi.fn(() =>
    Promise.resolve({ id: 'multi-reg-1', aliasId: 'alias-multi-1' }),
  ),
  unregisterPushToken: unregisterPushTokenMock,
}));

vi.mock('../../src/utils/notification-bridge.js', () => ({
  getPermissionState: vi.fn(() => Promise.resolve('granted')),
  requestPermission: vi.fn(() => Promise.resolve('granted')),
}));

vi.mock('../../src/utils/storage', () => {
  const values = new Map();
  return {
    Local: {
      get: vi.fn((key) => values.get(key) ?? null),
      set: vi.fn((key, value) => values.set(key, value)),
      remove: vi.fn((key) => values.delete(key)),
    },
    Accounts: {
      getAll: vi.fn(() => []),
    },
  };
});

vi.mock('../../src/utils/unified-push.js', () => ({
  drainUnifiedPushMessages: vi.fn(() => Promise.resolve([])),
  getUnifiedPushState: vi.fn(() => Promise.resolve(null)),
  getUnifiedPushVapidPublicKey: vi.fn(() => ''),
  isUnifiedPushSupported: vi.fn(() => false),
  listenForUnifiedPush: vi.fn(() => Promise.resolve()),
  pickUnifiedPushDistributor: vi.fn(() => Promise.resolve()),
  registerUnifiedPush: vi.fn(() => Promise.resolve()),
  removeUnifiedPushListeners: vi.fn(() => Promise.resolve()),
  serializeUnifiedPushSubscription: vi.fn(() => ''),
  unregisterUnifiedPush: vi.fn(() => Promise.resolve()),
}));

vi.mock('@tauri-apps/api/core', () => ({
  addPluginListener: vi.fn(async (plugin, event, callback) => {
    callbacks[`${plugin}|${event}`] = callback;
    return listenerCleanup;
  }),
  invoke: vi.fn(async () => null),
}));

vi.mock('tauri-plugin-remote-push-api', () => ({
  getToken: vi.fn(() => Promise.resolve('fcm-device-token-1234567890')),
  requestPermission: vi.fn(() => Promise.resolve({ granted: true })),
}));

describe('native push tap normalization', () => {
  beforeEach(async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Android');
    await cleanupPushNotifications();
    vi.clearAllMocks();
    for (const key of Object.keys(callbacks)) {
      delete callbacks[key];
    }
  });

  afterEach(async () => {
    await cleanupPushNotifications();
    vi.restoreAllMocks();
  });

  it('never marks a message Firebase handed to the app as drawn by the system', async () => {
    await expect(initPushNotifications()).resolves.toBe(true);
    expect(callbacks['remote-push|notification-received']).toBeTypeOf('function');
    // Taps are not taken from the FCM plugin: they arrive on the launch
    // intent and are read by initPushTapHandling (push-tap-handling.test.js).
    expect(callbacks.tapped).toBeUndefined();

    const delivered = [];
    const listener = (event) => delivered.push(event.detail);
    globalThis.addEventListener('fe:push-notification', listener);

    const data = {
      event: 'newMessage',
      notificationId: '123e4567-e89b-12d3-a456-426614174200',
      mailbox: 'INBOX',
    };
    // Alert push in the foreground: Firebase leaves it to the app to show.
    callbacks['remote-push|notification-received']({
      data,
      notification: { title: 'John', body: 'Hi' },
    });
    // Data-only push: nothing was drawn, the client stays free to draw.
    callbacks['remote-push|notification-received']({ data });

    globalThis.removeEventListener('fe:push-notification', listener);
    expect(delivered).toEqual([{ ...data }, { ...data }]);
  });
});
