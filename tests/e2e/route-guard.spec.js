import { expect, test } from '@playwright/test';
import { navigateToMailbox, setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';

const PROTECTED = ['/mailbox', '/mailbox/settings', '/calendar', '/contacts', '/tasks'];

for (const path of PROTECTED) {
  test(`${path} without a session is the sign-in page`, async ({ page }) => {
    await page.goto(path);
    await expect(page).toHaveURL(/:\d+\/$/);
    await expect(page.locator('input[type="password"]').first()).toBeVisible({ timeout: 15_000 });
  });
}

test('Back into the app after the session is gone is the sign-in page', async ({ page }) => {
  await setupAuthenticatedMailbox(page);
  await navigateToMailbox(page);
  await page.evaluate(() => {
    history.pushState({ route: 'login' }, '', '/');
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goBack();
  await expect(page).toHaveURL(/:\d+\/$/);
});
