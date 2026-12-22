import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the platform module — default to non-Tauri so most tests exercise
// the early-return paths.  Individual tests override as needed.
let mockIsTauriDesktop = false;
vi.mock('../../src/utils/platform.js', () => ({
  get isTauriDesktop() {
    return mockIsTauriDesktop;
  },
}));

const updater = vi.hoisted(() => ({ check: vi.fn(async () => null) }));
vi.mock('@tauri-apps/plugin-updater', () => updater);

import {
  handleWsNewRelease,
  checkForUpdates,
  initAutoUpdater,
  stopAutoUpdater,
} from '../../src/utils/updater-bridge.js';

beforeEach(() => {
  mockIsTauriDesktop = false;
  stopAutoUpdater();
});

afterEach(() => {
  stopAutoUpdater();
  vi.restoreAllMocks();
});

// ── newRelease payloads ───────────────────────────────────────────────────

describe('handleWsNewRelease', () => {
  // The server announces a release; the update check has to run at once.
  // The scheduled first check waits 10 s, so any call here is the event's.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  beforeEach(async () => {
    updater.check.mockClear();
    mockIsTauriDesktop = true;
    await initAutoUpdater();
  });

  it.each([
    ['{ release: { tagName } }', { release: { tagName: 'v2.0.0' } }],
    ['{ release: { tag_name } }', { release: { tag_name: 'v2.0.0' } }],
    ['{ release: { version } }', { release: { version: '2.0.0' } }],
    ['{ tagName }', { tagName: 'v2.0.0' }],
    ['{ tag_name }', { tag_name: 'v2.0.0' }],
    ['{ version }', { version: '2.0.0' }],
    ['{ tag }', { tag: 'v2.0.0' }],
  ])('checks for an update on %s', async (_shape, payload) => {
    handleWsNewRelease(payload);
    await vi.waitFor(() => expect(updater.check).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an empty object', {}],
    ['an empty release', { release: {} }],
    ['unrelated fields', { foo: 'bar' }],
    ['a string', 'string'],
    ['a number', 42],
    ['a boolean', true],
  ])('ignores %s', async (_name, payload) => {
    handleWsNewRelease(payload);
    await settle();
    expect(updater.check).not.toHaveBeenCalled();
  });

  it('does nothing outside the desktop app', async () => {
    mockIsTauriDesktop = false;
    handleWsNewRelease({ release: { tagName: 'v2.0.0' } });
    await settle();
    expect(updater.check).not.toHaveBeenCalled();
  });
});

// ── checkForUpdates (non-Tauri) ───────────────────────────────────────────

describe('checkForUpdates', () => {
  it('returns null on non-Tauri platforms', async () => {
    mockIsTauriDesktop = false;
    const result = await checkForUpdates();
    expect(result).toBeNull();
  });
});

// ── initAutoUpdater / stopAutoUpdater lifecycle ───────────────────────────

describe('initAutoUpdater lifecycle', () => {
  it('is a no-op on non-Tauri platforms', async () => {
    mockIsTauriDesktop = false;
    // Should not throw or set up any timers
    await expect(initAutoUpdater()).resolves.toBeUndefined();
  });

  it('subscribes to wsClient.on("newRelease") when wsClient is provided', async () => {
    mockIsTauriDesktop = true;
    const unsub = vi.fn();
    const mockOn = vi.fn(() => unsub);
    const wsClient = { on: mockOn };

    await initAutoUpdater({ wsClient });

    expect(mockOn).toHaveBeenCalledWith('newRelease', expect.any(Function));
  });

  it('calls unsubscribe on stop when wsClient was provided', async () => {
    mockIsTauriDesktop = true;
    const unsub = vi.fn();
    const mockOn = vi.fn(() => unsub);
    const wsClient = { on: mockOn };

    await initAutoUpdater({ wsClient });
    stopAutoUpdater();

    expect(unsub).toHaveBeenCalled();
  });

  it('does not throw when wsClient is not provided', async () => {
    mockIsTauriDesktop = true;
    await expect(initAutoUpdater()).resolves.toBeUndefined();
  });

  it('stopAutoUpdater is idempotent', () => {
    expect(() => {
      stopAutoUpdater();
      stopAutoUpdater();
      stopAutoUpdater();
    }).not.toThrow();
  });
});
