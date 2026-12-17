import { expect, test } from '@playwright/test';

// The demo's unread badges follow what is read and marked unread, in the
// sidebar, the list header and the account rail alike. They are the demo's
// own folder list, which has to be asked again after each change.

test.describe('Demo unread badges', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop layout');

  const rows = (page) => page.locator('[data-testid="message-row"]:visible');
  const inbox = (page) =>
    page
      .getByTestId('mailbox-sidebar')
      .locator('li, [role="treeitem"]')
      .filter({
        hasText: /^\s*Inbox/,
      });
  // every place that shows the inbox's unread count agrees on it
  const expectUnread = async (page, count) => {
    const words = count ? new RegExp(`(?<!\\d)${count} unread\\b`) : /^(?!.*\d+ unread)/s;
    await expect(inbox(page).first()).toHaveText(words);
    await expect(page.locator('.fe-list-toolbar').first()).toHaveText(words);
    const rail = page.locator('.fe-account-badge');
    if (count) await expect(rail.first()).toHaveText(String(count));
    else await expect(rail).toHaveCount(0);
  };

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1300, height: 800 });
    await page.goto('/');
    await page.getByRole('button', { name: 'Try Demo' }).click();
    await expect(rows(page).first()).toBeVisible({ timeout: 15_000 });
  });

  const back = (page) => page.getByRole('button', { name: 'Back to list' }).click();

  test('reading a message lowers every badge, and marking it unread raises them again', async ({
    page,
  }) => {
    await expectUnread(page, 3);

    // opening it marks it read
    await rows(page).first().click();
    await expectUnread(page, 2);
    await back(page);
    await expect(rows(page).first()).toBeVisible();
    await expectUnread(page, 2);

    // marked unread again, from the open message
    await rows(page).first().click();
    await page.getByRole('button', { name: 'Mark unread' }).click();
    await expectUnread(page, 3);
  });

  test('reading every unread message clears the badges', async ({ page }) => {
    for (const [row, left] of [
      [0, 2],
      [1, 1],
      [2, 0],
    ]) {
      await rows(page).nth(row).click();
      await expectUnread(page, left);
      await back(page);
      await expect(rows(page).first()).toBeVisible();
    }
    // and the demo's own answer agrees when the folders are read again
    await page.getByTestId('mailbox-sidebar').getByRole('button', { name: /^Sent/ }).click();
    await page
      .getByTestId('mailbox-sidebar')
      .getByRole('button', { name: /^Inbox/ })
      .click();
    await expect(rows(page).first()).toBeVisible();
    await expectUnread(page, 0);
  });
});
