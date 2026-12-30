import { expect, test } from '@playwright/test';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// A folder of thousands of messages: what a long scroll through it costs, and
// that the way back up is still there.

const list = (page) => page.locator('[data-testid="message-list-pane"] .overflow-y-auto').first();
const drawnRows = (page) => list(page).locator('.fe-msg-row');
const scrollTo = (page, top) =>
  list(page).evaluate((el, value) => {
    el.scrollTop = value === 'end' ? el.scrollHeight : value;
  }, top);
// The pages of the folder list asked for so far
const pagesAsked = (server) =>
  server.log
    .filter(
      (e) =>
        e.path === '/v1/messages' &&
        e.method === 'GET' &&
        e.params.folder === 'INBOX' &&
        !e.params.is_unread &&
        !e.params.include_body,
    )
    .map((e) => Number(e.params.page || 1));

async function openLongFolder(page, options = {}) {
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  const messages = Array.from({ length: 3000 }, (_, i) => buildMessage(i + 1));
  const server = await installMailServer(page, { messages, ...options });
  await openMailbox(page, 'Message 0001');
  return server;
}

// How many rows the list holds, drawn or not: its height in rows
const rowsHeld = (page) =>
  list(page).evaluate((el) => {
    const [first, second] = el.querySelectorAll('.fe-msg-row');
    if (!first || !second) return 0;
    const each = second.getBoundingClientRect().top - first.getBoundingClientRect().top;
    return each > 0 ? el.scrollHeight / each : 0;
  });

// Scroll to the end of what is loaded until that many rows are
async function loadRows(page, count) {
  await expect(async () => {
    await scrollTo(page, 'end');
    expect(await rowsHeld(page)).toBeGreaterThan(count);
  }).toPass({ timeout: 150_000, intervals: [150] });
}

test.describe('a folder of thousands of messages', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop sizes');

  test('draws the rows around the ones on screen, however far it is scrolled', async ({ page }) => {
    test.setTimeout(240_000);
    await openLongFolder(page);
    await loadRows(page, 700);

    // (a few screens of rows, not the 700 the list holds)
    expect(await drawnRows(page).count()).toBeLessThan(260);
    // The rows on screen are the ones of that place in the folder, and the
    // scroll bar still stands for every row
    await scrollTo(page, 400 * 84);
    await expect(row(page, 'Message 0405')).toBeVisible();
    expect(await drawnRows(page).count()).toBeLessThan(260);
    expect(await rowsHeld(page)).toBeGreaterThan(700);
  });

  test('the newest messages are still there after a long scroll down', async ({ page }) => {
    test.setTimeout(240_000);
    await openLongFolder(page);
    await loadRows(page, 1300);

    await scrollTo(page, 0);
    await expect(row(page, 'Message 0001')).toBeVisible();
    await expect(row(page, 'Message 0002')).toBeVisible();
  });

  test('asks for the next page before the end is reached', async ({ page }) => {
    const server = await openLongFolder(page);
    expect(Math.max(...pagesAsked(server))).toBe(1);

    // 1,500 pixels of rows are still below the screen
    await list(page).evaluate((el) => {
      el.scrollTop = el.scrollHeight - el.clientHeight - 1500;
    });
    await expect.poll(() => Math.max(...pagesAsked(server))).toBe(2);
    await expect.poll(() => list(page).evaluate((el) => el.scrollHeight)).toBeGreaterThan(8000);
    // (one request for a page that scrolling adds, not a preview of it too)
    expect(pagesAsked(server).filter((n) => n === 2)).toHaveLength(1);
  });

  test('a selection made with the keyboard goes on past the rows that were drawn', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await openLongFolder(page);
    await loadRows(page, 400);
    await scrollTo(page, 0);
    await expect(row(page, 'Message 0001')).toBeVisible();
    await list(page).hover();
    for (let i = 0; i < 250; i += 1) await page.keyboard.press('Shift+ArrowDown');
    // (the row the selection reached is on screen, and every row above it is
    //  selected, the ones no longer drawn too)
    await expect(row(page, 'Message 0250')).toBeInViewport();
    await expect(page.getByTestId('bulk-actions')).toContainText('250');
    await expect(row(page, 'Message 0001')).toHaveCount(0);
  });

  test('a page that failed is asked for again, and the list has no gap', async ({ page }) => {
    test.setTimeout(120_000);
    await openLongFolder(page);
    let down = true;
    let failed = 0;
    await page.route('**/v1/messages?**', (route) => {
      const url = new URL(route.request().url());
      const failing = down && url.searchParams.get('page') === '2';
      if (failing) failed += 1;
      return failing ? route.fulfill({ status: 500, body: '{}' }) : route.fallback();
    });

    // The second page fails, however often it is tried
    await scrollTo(page, 'end');
    await expect
      .poll(
        async () => {
          const before = failed;
          await page.waitForTimeout(4000);
          return before > 0 && failed === before;
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    expect(await rowsHeld(page)).toBeLessThan(60);

    // The server is back: a wheel at the end of the list asks again, for the
    // page that failed and not for the one after it
    down = false;
    await list(page).hover();
    await expect(async () => {
      await page.mouse.wheel(0, 400);
      expect(await rowsHeld(page)).toBeGreaterThan(90);
    }).toPass({ timeout: 30_000, intervals: [500] });
    await scrollTo(page, 49 * 84);
    await expect(row(page, 'Message 0050')).toBeVisible();
    await expect(row(page, 'Message 0051')).toBeVisible();
    await expect(row(page, 'Message 0052')).toBeVisible();
  });
});
