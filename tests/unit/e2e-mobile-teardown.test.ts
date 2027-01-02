import { afterEach, describe, expect, it, vi } from 'vitest';
import { atMost, markBrowserstackSession } from '../../e2e-mobile/support/remote';

// Ending a BrowserStack session at the end of a spec file. BrowserStack does
// not always answer, and the client then waits minutes for it.
describe('ending a device session', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('stops waiting for a BrowserStack that never answers', async () => {
    vi.stubEnv('E2E_REMOTE', 'browserstack');
    const asked: string[] = [];
    const silent = {
      execute(script: string) {
        asked.push(script);
        return new Promise(() => {});
      },
    };
    const started = Date.now();
    const finished = await atMost(150, () =>
      markBrowserstackSession(
        silent as unknown as Parameters<typeof markBrowserstackSession>[0],
        'passed',
      ),
    );
    expect(finished).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
    // It was asked, once, to mark the session.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('"status":"passed"');
  });

  it('waits for an answer that comes in time', async () => {
    let ended = false;
    const finished = await atMost(5_000, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      ended = true;
    });
    expect(finished).toBe(true);
    expect(ended).toBe(true);
  });

  it('a session that is already gone fails nothing', async () => {
    const finished = await atMost(5_000, () => Promise.reject(new Error('UND_ERR_CLOSED')));
    expect(finished).toBe(true);
  });

  it('leaves no timer behind once the work is done', async () => {
    vi.useFakeTimers();
    try {
      await atMost(60_000, () => Promise.resolve());
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
