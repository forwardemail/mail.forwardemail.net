/**
 * After sleep or a network change, the mail engine is asked to start its
 * connections afresh, once per event, and not at all while nothing happens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ phone: false }));
vi.mock('../../src/utils/platform.js', () => ({
  isTauriDesktop: true,
  get isTauriMobile() {
    return platform.phone;
  },
}));

import { setMailEngineForTests } from '../../src/backends/engine-bridge';
import {
  engineResumed,
  startEngineWakeWatch,
  stopEngineWakeWatchForTests,
} from '../../src/backends/engine-wake';

let reconnects: number;

beforeEach(() => {
  vi.useFakeTimers();
  reconnects = 0;
  setMailEngineForTests(async (cmd) => {
    if (cmd === 'mail_reconnect') reconnects += 1;
    return null;
  });
});
afterEach(() => {
  platform.phone = false;
  stopEngineWakeWatchForTests();
  setMailEngineForTests(null);
  vi.useRealTimers();
});

describe('waking the mail engine', () => {
  it('does nothing while the computer stays awake', async () => {
    startEngineWakeWatch();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reconnects).toBe(0);
  });

  it('starts afresh when a tick comes late because the computer slept', async () => {
    startEngineWakeWatch();
    await vi.advanceTimersByTimeAsync(15_000);
    // Asleep: the clock moves on, the timer does not fire.
    vi.setSystemTime(Date.now() + 20 * 60_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(reconnects).toBe(1);
  });

  it('starts afresh when the network comes back', async () => {
    startEngineWakeWatch();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reconnects).toBe(1);
  });

  it('counts waking and coming back online together as one', async () => {
    startEngineWakeWatch();
    await vi.advanceTimersByTimeAsync(15_000);
    vi.setSystemTime(Date.now() + 20 * 60_000);
    await vi.advanceTimersByTimeAsync(15_000);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reconnects).toBe(1);
  });

  it('listens once however often it is started', async () => {
    startEngineWakeWatch();
    startEngineWakeWatch();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reconnects).toBe(1);
  });
});

describe('a phone app coming back to the front', () => {
  const show = (state: 'hidden' | 'visible') => {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  afterEach(() => show('visible'));

  it('starts the engine afresh at once after time in the background', async () => {
    platform.phone = true;
    startEngineWakeWatch();
    show('hidden');
    // Suspended: the clock moves on and no timer fires.
    vi.setSystemTime(Date.now() + 3 * 60_000);
    show('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(reconnects).toBe(1);
    // The tick that follows sees the same gap and does not ask again.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reconnects).toBe(1);
  });

  it('leaves the connections alone after a glance away', async () => {
    platform.phone = true;
    startEngineWakeWatch();
    show('hidden');
    vi.setSystemTime(Date.now() + 3_000);
    show('visible');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reconnects).toBe(0);
  });

  it('is not how a computer tells: a window out of sight keeps its connections', async () => {
    startEngineWakeWatch();
    show('hidden');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    show('visible');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reconnects).toBe(0);
  });

  it('starts afresh when the app says it came back after a while away', async () => {
    startEngineWakeWatch();
    await vi.advanceTimersByTimeAsync(10_000);
    // A glance away: the connections are kept.
    expect(await engineResumed(3_000)).toBe(false);
    expect(reconnects).toBe(0);
    expect(await engineResumed(60_000)).toBe(true);
    expect(reconnects).toBe(1);
  });

  it('does nothing on resume for an app with no custom-server account', async () => {
    expect(await engineResumed(60_000)).toBe(false);
    expect(reconnects).toBe(0);
  });
});
