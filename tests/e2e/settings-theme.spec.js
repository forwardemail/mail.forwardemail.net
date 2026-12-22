import { expect, test } from '@playwright/test';
import {
  isMobileProject,
  navigateToMailbox,
  setupAuthenticatedMailbox,
} from '../fixtures/mailbox-helpers.js';

// A theme chosen in Settings stays on screen while the other sections are
// opened and after going back to the mail.

test('the chosen theme holds across Settings sections and back in the mail', async ({
  page,
}, testInfo) => {
  test.skip(isMobileProject(testInfo), 'The section list is the desktop sidebar');
  await page.emulateMedia({ colorScheme: 'dark' });
  await setupAuthenticatedMailbox(page);
  await navigateToMailbox(page);
  await page.goto('/mailbox/settings#appearance');
  await page.locator('input[name="theme"][value="light"]').check();
  const dark = () => page.evaluate(() => document.documentElement.classList.contains('dark'));
  await expect.poll(dark).toBe(false);
  for (const section of ['General', 'Privacy & Security', 'Search', 'Advanced', 'Appearance']) {
    await page.locator('nav button', { hasText: section }).first().click();
    expect(await dark()).toBe(false);
  }
  await expect(page.locator('input[name="theme"][value="light"]')).toBeChecked();
  await page.goto('/mailbox#INBOX');
  await expect.poll(dark).toBe(false);
});

test('the system theme is followed when it changes while the app is open', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await setupAuthenticatedMailbox(page);
  await navigateToMailbox(page);
  const dark = () => page.evaluate(() => document.documentElement.classList.contains('dark'));
  await expect.poll(dark).toBe(false);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(dark).toBe(true);
});
