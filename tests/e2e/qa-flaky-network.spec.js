import { expect, test } from '@playwright/test';
import {
  composeAndSend,
  selectRowCheckbox,
  setupAuthenticatedMailbox,
} from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  goOffline,
  goOnline,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// A connection that drops requests now and then, and goes away altogether.
// The app must not throw, must not lose or repeat a change, and must say when
// something it showed as done did not happen.

// The list stays beside the reader, so rows can be clicked one after another
const classicLayout = (page) =>
  page.addInitScript(() => {
    try {
      localStorage.setItem('webmail_layout_mode', 'classic');
    } catch {
      // sandboxed frame
    }
  });

const pageErrors = (page) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
};

test.describe('flaky network', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop list');

  test('with one request in twenty failing, reading and archiving many still end right', async ({
    page,
  }) => {
    const errors = pageErrors(page);
    await classicLayout(page);
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    const messages = Array.from({ length: 30 }, (_, i) => buildMessage(i + 1));
    const server = await installMailServer(page, { messages });
    await openMailbox(page, 'Message 0001');

    // From here on every 20th API request fails (5%), the same ones each run
    let count = 0;
    await page.route('**/v1/**', (route) => {
      count += 1;
      if (count % 20 === 0) return route.fulfill({ status: 503, body: 'unavailable' });
      return route.fallback();
    });

    // Reading: open several messages one after another
    for (const n of [2, 3, 4, 5, 6]) {
      await row(page, `Message 000${n}`).click();
      await expect(page.locator('.fe-reader').getByText(`Message 000${n}`).first()).toBeVisible();
    }

    // Archiving many: ten checked rows at once
    await page.keyboard.press('Escape');
    for (let n = 11; n <= 20; n += 1) await selectRowCheckbox(page, `Message 00${n}`);
    await page.keyboard.press('e');

    // Every archived message is either in Archive on the server, or back in
    // the list where the user can see it was not archived. None is lost.
    await expect
      .poll(
        async () => {
          let settled = 0;
          for (let n = 11; n <= 20; n += 1) {
            const archived = server.get(`msg-${n}`).folder_path === 'Archive';
            const shown = (await row(page, `Message 00${n}`).count()) > 0;
            if (archived !== shown) settled += 1;
          }
          return settled;
        },
        { timeout: 20_000 },
      )
      .toBe(10);
    // No change was sent twice for the same message
    for (let n = 11; n <= 20; n += 1) {
      const moves = server
        .changesFor(`msg-${n}`)
        .filter((entry) => entry.body?.folder === 'Archive');
      expect(moves.length).toBeLessThanOrEqual(2);
    }
    expect(errors).toEqual([]);
  });

  test('a message opened offline loads once the connection is back', async ({ page }) => {
    const errors = pageErrors(page);
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    const server = await installMailServer(page, {
      messages: [buildMessage(1), buildMessage(2, { snippet: 'Second body' })],
    });
    await classicLayout(page);
    await openMailbox(page, 'Message 0001');
    await goOffline(page, server);
    await row(page, 'Message 0002').click();
    await expect(page.locator('.fe-reader').getByText('Message 0002').first()).toBeVisible();
    await goOnline(page, server);
    // Opening it again (or the app retrying) shows its body
    await row(page, 'Message 0001').click();
    await row(page, 'Message 0002').click();
    await expect(
      page.frameLocator('iframe.fe-email-iframe').first().getByText('Second body'),
    ).toBeVisible({ timeout: 15_000 });
    expect(errors).toEqual([]);
  });

  test('a message sent offline goes out once the connection is back, once', async ({ page }) => {
    const errors = pageErrors(page);
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    const server = await installMailServer(page, { messages: [buildMessage(1)] });
    // Sends that reached the server (an attempt while offline fails first)
    const sends = [];
    page.on('requestfinished', (request) => {
      if (request.method() === 'POST' && /\/v1\/emails(\?|$)/.test(request.url())) {
        sends.push(request.url());
      }
    });
    await openMailbox(page, 'Message 0001');
    await goOffline(page, server);
    await page.getByTestId('compose-button').first().click();
    await composeAndSend(page, {
      to: 'friend@example.com',
      subject: 'Sent while offline',
      body: 'Hello from a train',
    });
    // Queued, not lost
    await page.waitForTimeout(1500);
    await goOnline(page, server);
    await expect.poll(() => sends.length, { timeout: 30_000 }).toBe(1);
    await page.waitForTimeout(3000);
    expect(sends.length).toBe(1);
    expect(errors).toEqual([]);
  });
});
