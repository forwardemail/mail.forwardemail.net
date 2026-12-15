// Measures how much the webview slows the page down while the window is
// hidden, minimized, closed to the tray or on another Space, to decide on the
// desktop window's backgroundThrottling setting.
//
// Off unless localStorage has debug_background_timing set to 1. It writes one
// summary line a minute, and one on every visibility change, to the app's own
// log file. Nothing is sent anywhere.

export const BACKGROUND_TIMING_FLAG = 'debug_background_timing';

const TICK_MS = 1000;
const SUMMARY_MS = 60_000;

export interface SyncTaskTiming {
  type: string;
  waitMs: number;
  runMs: number;
}

export interface TimingSpan {
  state: string;
  focused: boolean;
  startedAt: number;
  lateness: number[];
  tasks: SyncTaskTiming[];
}

const median = (values: number[]): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

const max = (values: number[]): number => values.reduce((m, v) => (v > m ? v : m), 0);

export function summarizeSpan(span: TimingSpan, now: number, reason: string): string {
  const counts = new Map<string, number>();
  for (const t of span.tasks) counts.set(t.type, (counts.get(t.type) || 0) + 1);
  const types = [...counts].map(([type, n]) => `${type}:${n}`).join(',');
  const waits = span.tasks.map((t) => t.waitMs);
  const runs = span.tasks.map((t) => t.runMs);
  return [
    'background-timing',
    `reason=${reason}`,
    `state=${span.state}`,
    `focused=${span.focused ? 'yes' : 'no'}`,
    // A long span with few ticks means the timer that ends it was held back too
    `spanSec=${Math.round((now - span.startedAt) / 1000)}`,
    `ticks=${span.lateness.length}`,
    `lateMedianMs=${median(span.lateness)}`,
    `lateMaxMs=${max(span.lateness)}`,
    `syncTasks=${span.tasks.length}`,
    `syncWaitMaxMs=${max(waits)}`,
    `syncRunMaxMs=${max(runs)}`,
    `syncTypes=${types || '-'}`,
  ].join(' ');
}

export interface TimingDeps {
  now: () => number;
  log: (line: string) => void;
  state: () => string;
  focused: () => boolean;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
}

export interface BackgroundTiming {
  recordSyncTask: (timing: SyncTaskTiming) => void;
  visibilityChanged: () => void;
  stop: () => void;
}

export function createBackgroundTiming(deps: TimingDeps): BackgroundTiming {
  const openSpan = (): TimingSpan => ({
    state: deps.state(),
    focused: deps.focused(),
    startedAt: deps.now(),
    lateness: [],
    tasks: [],
  });
  let span = openSpan();
  let lastTick = span.startedAt;

  const flush = (reason: string) => {
    const now = deps.now();
    deps.log(summarizeSpan(span, now, reason));
    span = openSpan();
  };

  const handle = deps.setInterval(() => {
    const now = deps.now();
    span.lateness.push(Math.max(0, now - lastTick - TICK_MS));
    lastTick = now;
    if (now - span.startedAt >= SUMMARY_MS) flush('minute');
  }, TICK_MS);

  return {
    recordSyncTask(timing) {
      span.tasks.push(timing);
    },
    visibilityChanged() {
      // The span so far belongs to the state the window was in
      flush(`now-${deps.state()}`);
      lastTick = deps.now();
    },
    stop() {
      deps.clearInterval(handle);
      flush('stop');
    },
  };
}

let active: BackgroundTiming | null = null;

export function recordSyncTask(timing: SyncTaskTiming): void {
  active?.recordSyncTask(timing);
}

export function startBackgroundTiming(log: (line: string) => void): void {
  if (active || typeof document === 'undefined') return;
  try {
    if (localStorage.getItem(BACKGROUND_TIMING_FLAG) !== '1') return;
  } catch {
    return;
  }
  active = createBackgroundTiming({
    now: () => Date.now(),
    log,
    state: () => document.visibilityState,
    focused: () => document.hasFocus(),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  });
  document.addEventListener('visibilitychange', () => active?.visibilityChanged());
  log('background-timing started');
}
