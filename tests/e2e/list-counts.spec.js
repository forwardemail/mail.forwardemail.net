import { expect, test } from '@playwright/test';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// Under the message list: how many messages the folder holds and how many of
// them are unread, what a search leaves in the list, and what is ticked. Which
// of them show is chosen in Settings > Appearance.

const counts = (page) => page.getByTestId('list-counts');
const count = (page, id) => counts(page).locator(`[data-count="${id}"]`);

test.beforeEach(async ({ page, isMobile }) => {
  test.skip(isMobile, 'A phone has no room for it');
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  await installMailServer(page, {
    messages: Array.from({ length: 12 }, (_, i) =>
      buildMessage(i + 1, { unread: i < 5, subject: i < 3 ? `Invoice ${i + 1}` : undefined }),
    ),
  });
  await openMailbox(page, 'Invoice 1');
});

test('the folder is counted, and so are a search and a selection', async ({ page }) => {
  await expect(count(page, 'unread')).toHaveText('Unread: 5');
  await expect(count(page, 'total')).toHaveText('Total: 12');
  // Nothing narrows the list and nothing is ticked: those two say nothing
  await expect(counts(page).locator('[data-count]')).toHaveCount(2);

  const target = row(page, 'Invoice 2');
  await target.hover();
  await target.locator('[data-slot="checkbox"]').click();
  await expect(count(page, 'selected')).toHaveText('Selected: 1');
  await page.keyboard.press('Escape');
  await expect(count(page, 'selected')).toHaveCount(0);

  await page.getByPlaceholder('Search mail').first().fill('Invoice');
  await page.keyboard.press('Enter');
  await expect(count(page, 'shown')).toHaveText('Shown: 3');
  // The folder's own counts stay what they are
  await expect(count(page, 'total')).toHaveText('Total: 12');
});

test('the counts are chosen in Appearance', async ({ page }) => {
  await page.goto('/mailbox/settings#appearance');
  const option = (id) => page.getByTestId(`list-count-${id}`);
  await expect(option('total')).toBeVisible({ timeout: 15_000 });
  await expect(option('total')).toHaveAttribute('aria-checked', 'true');
  await expect(option('read')).toHaveAttribute('aria-checked', 'false');
  await option('total').click();
  await option('read').click();
  await expect(option('read')).toHaveAttribute('aria-checked', 'true');

  await page.goto('/mailbox#INBOX');
  await expect(count(page, 'unread')).toHaveText('Unread: 5');
  await expect(count(page, 'read')).toHaveText('Read: 7');
  await expect(count(page, 'total')).toHaveCount(0);

  // With none chosen there is no line at all
  await page.goto('/mailbox/settings#appearance');
  // (what was chosen is kept, and shown once the settings are read)
  await expect(option('read')).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
  await expect(option('total')).toHaveAttribute('aria-checked', 'false');
  for (const id of ['unread', 'read', 'shown', 'selected']) await option(id).click();
  await expect(option('unread')).toHaveAttribute('aria-checked', 'false');
  await page.goto('/mailbox#INBOX');
  await expect(row(page, 'Invoice 1')).toBeVisible();
  await expect(counts(page)).toHaveCount(0);
});
