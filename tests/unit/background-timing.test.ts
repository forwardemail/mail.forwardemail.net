import { describe, expect, it } from 'vitest';

import { createBackgroundTiming } from '../../src/utils/background-timing';

// A clock and a timer the test moves by hand, so a held-back timer can be
// played out exactly: the page asks for a tick every second, the webview
// decides when it really comes.
function harness() {
  let now = 1_000_000;
  let state = 'visible';
  let tick: (() => void) | null = null;
  const lines: string[] = [];
  const timing = createBackgroundTiming({
    now: () => now,
    log: (line) => lines.push(line),
    state: () => state,
    focused: () => state === 'visible',
    setInterval: (fn) => {
      tick = fn;
      return 1;
    },
    clearInterval: () => {
      tick = null;
    },
  });
  const fireAfter = (ms: number) => {
    now += ms;
    tick?.();
  };
  return {
    timing,
    lines,
    fireAfter,
    hide: () => {
      state = 'hidden';
      timing.visibilityChanged();
    },
    field: (line: string, name: string) => line.match(new RegExp(`${name}=(\\S+)`))?.[1],
  };
}

describe('background timing', () => {
  it('a window that keeps time logs no lateness for its minute', () => {
    const h = harness();
    for (let i = 0; i < 60; i++) h.fireAfter(1000);
    expect(h.lines).toHaveLength(1);
    const [line] = h.lines;
    expect(h.field(line, 'reason')).toBe('minute');
    expect(h.field(line, 'state')).toBe('visible');
    expect(h.field(line, 'ticks')).toBe('60');
    expect(h.field(line, 'lateMaxMs')).toBe('0');
  });

  it('a hidden window whose timer comes every 10 seconds shows 9 seconds late', () => {
    const h = harness();
    h.fireAfter(1000);
    h.hide();
    // The visible second is logged on its own when the window hides
    expect(h.field(h.lines[0], 'reason')).toBe('now-hidden');
    expect(h.field(h.lines[0], 'state')).toBe('visible');
    for (let i = 0; i < 6; i++) h.fireAfter(10_000);
    const line = h.lines[1];
    expect(h.field(line, 'state')).toBe('hidden');
    expect(h.field(line, 'focused')).toBe('no');
    expect(h.field(line, 'ticks')).toBe('6');
    expect(h.field(line, 'lateMedianMs')).toBe('9000');
    expect(h.field(line, 'spanSec')).toBe('60');
  });

  it('a timer held back for minutes shows in the span length', () => {
    const h = harness();
    h.hide();
    h.fireAfter(300_000);
    const line = h.lines[1];
    expect(h.field(line, 'ticks')).toBe('1');
    expect(h.field(line, 'spanSec')).toBe('300');
    expect(h.field(line, 'lateMaxMs')).toBe('299000');
  });

  it('sync tasks are counted in the span they finish in', () => {
    const h = harness();
    h.timing.recordSyncTask({ type: 'newMail', waitMs: 40, runMs: 900 });
    h.timing.recordSyncTask({ type: 'newMail', waitMs: 12_000, runMs: 300 });
    h.timing.recordSyncTask({ type: 'headers', waitMs: 0, runMs: 50 });
    h.timing.stop();
    const line = h.lines[0];
    expect(h.field(line, 'reason')).toBe('stop');
    expect(h.field(line, 'syncTasks')).toBe('3');
    expect(h.field(line, 'syncWaitMaxMs')).toBe('12000');
    expect(h.field(line, 'syncRunMaxMs')).toBe('900');
    expect(h.field(line, 'syncTypes')).toBe('newMail:2,headers:1');
  });
});
