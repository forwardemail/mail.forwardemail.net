/**
 * After sleep or a network change, the mail engine is asked to start its
 * connections afresh, once per event, and not at all while nothing happens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/utils/platform.js', () => ({ isTauriDesktop: true }));

import { setMailEngineForTests } from '../../src/backends/engine-bridge';
import { startEngineWakeWatch, stopEngineWakeWatchForTests } from '../../src/backends/engine-wake';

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
