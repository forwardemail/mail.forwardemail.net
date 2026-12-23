import { afterEach, describe, expect, it } from 'vitest';
import { fullWebview, onPhone, platform, useApp } from '../support/session.js';

// What a phone does to an app: it is turned, sent to the background, ended
// and started again. Each has broken the layout or lost the screen before.

const ROW = '[data-conversation-row]';

describe.runIf(fullWebview)(`${platform} device`, () => {
  const app = useApp('device');

  const layout = () =>
    app.browser.execute(() => ({
      wide: innerWidth > innerHeight,
      sideways: document.documentElement.scrollWidth - innerWidth,
      tabs: (document.querySelector('.fe-mobile-tabbar')?.getBoundingClientRect().height ?? 0) > 0,
      width: innerWidth,
    }));

  afterEach(async () => {
    await app.phone.turn('PORTRAIT').catch(() => {});
  });

  it('turned on its side and back, it fits and keeps the message open', async () => {
    await app.inbox();
    const upright = await layout();
    await app.openMessage('Meeting tomorrow at 2pm');
    await app.phone.turn('LANDSCAPE');
    await app.waitFor(() => innerWidth > innerHeight, 'the page on its side');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect((await layout()).sideways).toBeLessThanOrEqual(1);
    await app.reads('Meeting tomorrow at 2pm');

    await app.phone.turn('PORTRAIT');
    await app.waitFor(() => innerHeight > innerWidth, 'the page upright');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await app.reads('Meeting tomorrow at 2pm');
    // The phone's layout again, at the width it had
    await app.inbox();
    expect(await layout()).toEqual(upright);
  });

  it.runIf(onPhone)('back from the background, it is where it was left', async () => {
    await app.inbox();
    await app.openMessage('Lunch next week?');
    await app.browser.execute(() => {
      (window as unknown as { __mark?: boolean }).__mark = true;
    });
    await app.phone.leaveFor(8);
    await app.reads('Lunch next week?');
    // The same page, not a new one that happens to look alike
    expect(
      await app.browser.execute(() => (window as unknown as { __mark?: boolean }).__mark === true),
    ).toBe(true);
    expect((await layout()).sideways).toBeLessThanOrEqual(1);
  });

  it('keeps what was set in Settings when it loads again', async () => {
    await app.go('/mailbox/settings#general');
    await app.click('[data-testid="quiet-hours-toggle"]');
    await app.sees('[data-testid="quiet-hours-from"]');
    await app.fill('[data-testid="quiet-hours-from"]', '21:30');
    await app.reload();
    await app.go('/mailbox/settings#general');
    await app.sees('[data-testid="quiet-hours-from"]');
    expect(
      await app.browser.execute(
        () => document.querySelector<HTMLInputElement>('[data-testid="quiet-hours-from"]')?.value,
      ),
    ).toBe('21:30');
  });

  it('leaves no uncaught error behind', async () => {
    await app.inbox();
    await app.openMessage('Lunch next week?');
    await app.inbox();
    expect(await app.problems()).toEqual([]);
  });

  // Last, since the demo ends with the app. A start with the caches of an
  // earlier one is where the screen has stayed blank before.
  it('ended and started again, it draws the sign-in screen in the language chosen', async () => {
    await app.browser.execute(() => localStorage.setItem('webmail_language', 'de'));
    await app.restart();
    await app.sees('[data-testid="try-demo-btn"]', 60_000);
    expect(await app.browser.execute(() => document.documentElement.lang)).toBe('de');
    expect((await layout()).sideways).toBeLessThanOrEqual(1);
    await app.browser.execute(() => localStorage.setItem('webmail_language', 'en'));
    await app.reload();
    await app.openDemo();
    await app.sees(ROW);
    expect(await app.problems()).toEqual([]);
  });
});
