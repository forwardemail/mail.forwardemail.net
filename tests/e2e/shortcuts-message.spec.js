import { expect, test } from '@playwright/test';
import {
  isMobileProject,
  navigateToMailbox,
  setupAuthenticatedMailbox,
} from '../fixtures/mailbox-helpers.js';

// The core message keys are Thunderbird's. Two of them are the browser's own
// (Ctrl+R reloads, Ctrl+L goes to the address bar), so the app has to win.

const compose = (page) => page.getByTestId('compose-modal');

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Keyboard shortcuts are for a hardware keyboard');
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await setupAuthenticatedMailbox(page);
  await navigateToMailbox(page);
  await page.locator('[data-testid="message-row"]:visible').first().click();
  await expect(page.getByTestId('reader-header-archive')).toBeVisible();
  await page.evaluate(() => (window.__notReloaded = true));
});

for (const [key, subject] of [
  ['r', /^Re:/],
  ['ControlOrMeta+r', /^Re:/],
  ['ControlOrMeta+Shift+r', /^Re:/],
  ['ControlOrMeta+Shift+l', /^Re:/],
  ['ControlOrMeta+l', /^Fwd?:/],
]) {
  test(`${key} opens a message with the subject ${subject}`, async ({ page }) => {
    await page.keyboard.press(key);
    await expect(compose(page)).toBeVisible();
    await expect(compose(page).getByPlaceholder('Subject')).toHaveValue(subject);
    expect(await page.evaluate(() => window.__notReloaded)).toBe(true);
  });
}

test('A archives the message and opens no reply', async ({ page }) => {
  await page.keyboard.press('a');
  await expect(page.getByTestId('toast').last()).toContainText('Archived');
  await expect(compose(page)).toHaveCount(0);
});
