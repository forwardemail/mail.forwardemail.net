import { expect, test } from '@playwright/test';
import {
  isMobileProject,
  navigateToMailbox,
  setupAuthenticatedMailbox,
} from '../fixtures/mailbox-helpers.js';

// Settings > Keyboard shortcuts > "Show keyboard shortcuts in tooltips". The
// key comes from the shortcut manager, so it reads Ctrl+N or ⌘N by platform.

const archive = (page) => page.getByTestId('reader-header-archive');
const refresh = (page) => page.locator('[data-tooltip^="Refresh"]:visible').first();

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Tooltips are a pointer feature');
  await setupAuthenticatedMailbox(page);
});

test('toolbar tooltips name their keyboard shortcut by default', async ({ page }) => {
  await navigateToMailbox(page);
  await expect(refresh(page)).toHaveAttribute('data-tooltip', /^Refresh \((F5|⇧⌘U)\)$/);
  await page.locator('[data-testid="message-row"]:visible').first().click();
  await expect(archive(page)).toHaveAttribute('data-tooltip', 'Archive (E)');
});

test('turned off in Settings, tooltips are the plain label', async ({ page }) => {
  await navigateToMailbox(page);
  await page.goto('/mailbox/settings#shortcuts');
  const toggle = page.getByTestId('tooltip-shortcuts-toggle');
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();

  await page.goto('/mailbox#INBOX');
  await expect(refresh(page)).toHaveAttribute('data-tooltip', 'Refresh');
  await page.locator('[data-testid="message-row"]:visible').first().click();
  await expect(archive(page)).toHaveAttribute('data-tooltip', 'Archive');
});
