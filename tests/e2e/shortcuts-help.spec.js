import { expect, test } from '@playwright/test';
import {
  isMobileProject,
  navigateToMailbox,
  setupAuthenticatedMailbox,
} from '../fixtures/mailbox-helpers.js';

// The "?" key opens the list of keyboard shortcuts. It worked only in the
// mailbox, only where "?" is Shift+/, and not for someone whose saved
// shortcuts were from a version that stored the key as "?".

const help = (page) => page.getByRole('dialog').filter({ hasText: 'Show keyboard shortcuts' });

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Keyboard shortcuts are for a hardware keyboard');
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await setupAuthenticatedMailbox(page);
});

for (const path of ['/mailbox', '/calendar', '/tasks', '/contacts', '/mailbox/settings']) {
  test(`? lists the shortcuts on ${path}`, async ({ page }) => {
    await navigateToMailbox(page);
    await page.goto(path);
    await expect(async () => {
      await page.keyboard.press('Shift+/');
      await expect(help(page)).toBeVisible({ timeout: 500 });
    }).toPass();
    await page.keyboard.press('Escape');
    await expect(help(page)).toBeHidden();
  });
}

test('? still works with shortcuts saved by an older version', async ({ page }) => {
  await page.addInitScript(() => {
    if (window.top !== window) return;
    localStorage.setItem(
      'keyboard_shortcuts',
      JSON.stringify({
        '?': { action: 'help', label: 'Show keyboard shortcuts' },
        'ctrl+y': { action: 'archive', label: 'Archive message' },
      }),
    );
  });
  await navigateToMailbox(page);
  await page.keyboard.press('Shift+/');
  await expect(help(page)).toBeVisible();
});

test('? stays a question mark in a text field', async ({ page }) => {
  await navigateToMailbox(page);
  const search = page.getByPlaceholder(/search/i).first();
  await search.click();
  await page.keyboard.type('lunch?');
  await expect(search).toHaveValue('lunch?');
  await expect(help(page)).toHaveCount(0);
});
