import { expect, test } from '@playwright/test';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';

// The phone reader's top bar. Its buttons were large enough that on a narrow
// phone the last one, the star, went to a row of its own under the others. And
// Print, seldom used on a phone, took a place in the header beside "…".

test.describe('Phone reader toolbar', () => {
  test.skip(({ isMobile }) => !isMobile, 'Phone');

  test.beforeEach(async ({ page }) => {
    // The narrowest phones in use, narrower than the device the project emulates
    await page.setViewportSize({ width: 320, height: 640 });
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    await installMailServer(page, {
      messages: [buildMessage(1, { subject: 'Quarterly numbers' })],
    });
    await openMailbox(page, 'Quarterly numbers');
    await row(page, 'Quarterly numbers').click();
    await expect(page.getByRole('button', { name: 'Back to list' })).toBeVisible();
    // (the reader slides in: measured before that ends, it is still off to the right)
    const reader = page.locator('.fe-reader');
    await reader.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  });

  test('keeps every action on one row, star included', async ({ page }) => {
    const bar = page.locator('.fe-reader-toolbar');
    const buttons = bar.locator('.fe-reader-action');
    expect(await buttons.count()).toBeGreaterThanOrEqual(7);
    await expect(bar.getByRole('button', { name: /^(Star|Unstar)/ })).toBeVisible();

    const boxes = await buttons.evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { top: Math.round(r.top), right: r.right, height: r.height };
      }),
    );
    expect(new Set(boxes.map((b) => b.top)).size).toBe(1);
    expect(Math.max(...boxes.map((b) => b.right))).toBeLessThanOrEqual(320);
    // Still a size a thumb can hit
    expect(Math.min(...boxes.map((b) => b.height))).toBeGreaterThanOrEqual(36);
  });

  test('has Print at the bottom of the "…" menu, not in the header', async ({ page }) => {
    await expect(page.getByTestId('reader-print')).toHaveCount(0);

    await page.getByRole('button', { name: 'Message actions' }).click();
    const menu = page.getByRole('menu');
    await expect(menu.getByTestId('reader-menu-print')).toBeVisible();
    const last = menu.locator(':scope > button').last();
    await expect(last).toHaveAttribute('data-testid', 'reader-menu-print');
  });
});
