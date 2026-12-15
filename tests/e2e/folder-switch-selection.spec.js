import { expect, test } from '@playwright/test';
import { isMobileProject, setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
} from '../fixtures/state-helpers.js';

// In the classic layout, opening a folder opens its first message in the
// reader. Its row has to show as the open one, and clicking it has to work:
// the row used to stay plain, and a click on it did nothing until another
// message had been opened in between.

async function classicLayout(page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('webmail_layout_mode', 'classic');
    } catch {
      // sandboxed frame
    }
  });
}

async function openFolder(page, path) {
  await page.locator(`[data-testid="folder-item"][data-folder-path="${path}"] > button`).click();
}

const reader = (page) => page.locator('.fe-reader');
const row = (page, subject) => page.getByTestId('message-row').filter({ hasText: subject }).first();

test.describe('opening another folder', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'Desktop classic layout');
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    await installMailServer(page, {
      messages: [
        buildMessage(1, { subject: 'Flight itinerary' }),
        buildMessage(2, { subject: 'Invoice for March', folder: 'Archive' }),
        buildMessage(3, { subject: 'Old newsletter', folder: 'Archive' }),
      ],
    });
    await classicLayout(page);
  });

  test('shows the message it opened as the open row', async ({ page }) => {
    await openMailbox(page, 'Flight itinerary');
    await openFolder(page, 'Archive');

    await expect(reader(page).getByText('Invoice for March').first()).toBeVisible();
    await expect(row(page, 'Invoice for March')).toHaveAttribute('aria-selected', 'true');
    await expect(row(page, 'Old newsletter')).toHaveAttribute('aria-selected', 'false');
  });

  test('lets the message it opened be clicked and acted on', async ({ page }) => {
    await openMailbox(page, 'Flight itinerary');
    await openFolder(page, 'Archive');
    await expect(reader(page).getByText('Invoice for March').first()).toBeVisible();

    await row(page, 'Invoice for March').click();
    await expect(row(page, 'Invoice for March')).toHaveAttribute('aria-selected', 'true');
    await expect(reader(page).getByText('Invoice for March').first()).toBeVisible();

    // A click on another message and back still works as before
    await row(page, 'Old newsletter').click();
    await expect(reader(page).getByText('Old newsletter').first()).toBeVisible();
    await expect(row(page, 'Invoice for March')).toHaveAttribute('aria-selected', 'false');
  });
});
