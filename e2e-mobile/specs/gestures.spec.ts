import { describe, expect, it } from 'vitest';
import { fullWebview, platform, useApp } from '../support/session.js';

// Fingers on the inbox. Every touch here goes through the phone's own input,
// so the web view decides between a tap, a scroll and a swipe as it does for
// a person. The demo refuses to move or delete mail and says so, which shows
// both that the swipe was understood and that the row comes back.

const ROW = '[data-conversation-row]';
const REFUSED = 'available in the demo';

describe.runIf(fullWebview)(`${platform} gestures`, () => {
  const app = useApp('gestures');

  // (it stays for 12 seconds; its X takes it away, and is the only button of
  // it that has a label: the other one ends the demo)
  const toastGone = () =>
    app.waitFor(
      (text) => {
        if (!document.body.innerText.includes(text)) return true;
        document.querySelector<HTMLElement>('.fe-toasts button[aria-label]')?.click();
        return false;
      },
      'the message about the demo to go away',
      30_000,
      REFUSED,
    );
  const rowAt = (subject: string) =>
    app.browser.execute(
      (css, wanted) => {
        const row = [...document.querySelectorAll<HTMLElement>(css)].find((r) =>
          r.textContent?.includes(wanted),
        );
        return row ? row.getBoundingClientRect().x : null;
      },
      ROW,
      subject,
    );
  const readerOpen = () =>
    app.browser.execute(
      () =>
        (document.querySelector<HTMLElement>('[data-testid="reader-back"]')?.getBoundingClientRect()
          .height ?? 0) > 0,
    );

  it('a tap opens a message, and back returns to the list', async () => {
    await app.inbox();
    await app.tap(ROW, 'Lunch next week?');
    await app.sees('[data-testid="reader-back"]');
    await app.phone.back();
    await app.gone('[data-testid="reader-back"]');
    // Back to the inbox of the same app, not out of it
    await app.sees(ROW);
  });

  for (const [direction, action] of [
    ['right', 'archive'],
    ['left', 'delete'],
  ] as const) {
    it(`swiping a row ${direction} asks to ${action} it, and a refusal brings the row back`, async () => {
      await app.inbox();
      await toastGone();
      const start = await rowAt('Weekend hiking trip');
      await app.swipeAcross(ROW, direction, 'Weekend hiking trip');
      await app.reads(REFUSED);
      await app.waitFor(
        (css, wanted, x) => {
          const row = [...document.querySelectorAll<HTMLElement>(css)].find((r) =>
            r.textContent?.includes(wanted),
          );
          return Boolean(row && Math.abs(row.getBoundingClientRect().x - x) < 1);
        },
        'the row back in its place',
        20_000,
        ROW,
        'Weekend hiking trip',
        start as number,
      );
      expect(await readerOpen()).toBe(false);
    });
  }

  it('a short drag does nothing, and does not count as a tap', async () => {
    await app.inbox();
    await toastGone();
    const box = await app.box(ROW, 'Weekend hiking trip');
    const y = box.y + box.height / 2;
    const x = box.x + box.width / 2;
    await app.phone.finger(
      [0, 12, 24, 36].map((moved) => ({ x: x + moved, y })),
      { duration: 500 },
    );
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await rowAt('Weekend hiking trip')).toBeCloseTo(box.x, 0);
    expect(await readerOpen()).toBe(false);
    expect(await app.browser.execute(() => document.body.innerText)).not.toContain(REFUSED);
  });

  it('a finger moving up scrolls the list and opens nothing', async ({ skip }) => {
    await app.inbox();
    const longer = await app.browser.execute((css) => {
      for (let up = document.querySelector(css)?.parentElement; up; up = up.parentElement) {
        if (up.scrollHeight > up.clientHeight + 100 && getComputedStyle(up).overflowY !== 'visible')
          return true;
      }
      return false;
    }, ROW);
    skip(!longer, 'all of the demo inbox fits on this tablet');
    const { width, height } = await app.size();
    const first = await app.box(ROW, 'Welcome to Forward Email!');
    await app.phone.finger(
      [0.75, 0.6, 0.45, 0.3].map((part) => ({ x: width / 2, y: height * part })),
      { duration: 400 },
    );
    await app.waitFor(
      (css, wanted, y) => {
        const row = [...document.querySelectorAll<HTMLElement>(css)].find((r) =>
          r.textContent?.includes(wanted),
        );
        // (a list drawn in steps may have taken the row out by now)
        return !row || row.getBoundingClientRect().y < y - 80;
      },
      'the list scrolled',
      10_000,
      ROW,
      'Welcome to Forward Email!',
      first.y,
    );
    expect(await readerOpen()).toBe(false);
  });

  it('pulling the list down refreshes it', async () => {
    await app.go('/mailbox/settings#general');
    await app.inbox();
    // At the top, or a pull only scrolls
    const first = await app.box(ROW, 'Welcome to Forward Email!');
    const { width, height } = await app.size();
    const top = first.y + 20;
    await app.phone.finger(
      [0, 0.12, 0.24, 0.36, 0.48].map((part) => ({ x: width / 2, y: top + height * part })),
      { duration: 700 },
    );
    await app.reads('Inbox refreshed');
    await app.sees(ROW);
  });

  it('holding a row opens no menu meant for a mouse', async () => {
    await app.inbox();
    await app.hold(ROW, 'Weekend hiking trip');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(
      await app.browser.execute(
        () => document.querySelectorAll('[role="menu"]:not([hidden])').length,
      ),
    ).toBe(0);
  });

  it('leaves no uncaught error behind', async () => {
    await app.inbox();
    await app.swipeAcross(ROW, 'right', 'Weekend hiking trip');
    await app.reads(REFUSED);
    expect(await app.problems()).toEqual([]);
  });
});
