import { expect, test } from '@playwright/test';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// The app on a slow, flaky connection: answers take seconds and some fail.
// Whatever arrives late must not replace what the user moved on to, and the
// app must not throw while it waits.

const FOLDERS = [
  { path: 'INBOX', name: 'INBOX', special_use: '\\Inbox' },
  { path: 'Archive', name: 'Archive', special_use: '\\Archive' },
  { path: 'Projects', name: 'Projects' },
  { path: 'Trash', name: 'Trash', special_use: '\\Trash' },
];

const messages = [
  buildMessage(1, { subject: 'Inbox first' }),
  buildMessage(2, { subject: 'Inbox second' }),
  buildMessage(3, { subject: 'Archived report', folder: 'Archive' }),
  buildMessage(4, { subject: 'Project plan', folder: 'Projects' }),
  buildMessage(5, { subject: 'Project budget', folder: 'Projects' }),
];

const openFolder = (page, path) =>
  page.locator(`[data-testid="folder-item"][data-folder-path="${path}"] > button`).click();

function trackErrors(page) {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

test.describe('slow network', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop sidebar');

  test('a slow folder answered late does not replace the folder opened after it', async ({
    page,
  }) => {
    const errors = trackErrors(page);
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    let slowArchive = false;
    await installMailServer(page, {
      messages,
      folders: FOLDERS,
      listDelay: (params) => (slowArchive && params.folder === 'Archive' ? 2500 : 0),
    });
    await openMailbox(page, 'Inbox first');

    slowArchive = true;
    await openFolder(page, 'Archive');
    await openFolder(page, 'Projects');
    await expect(row(page, 'Project plan')).toBeVisible();
    // Archive's answer lands after this
    await page.waitForTimeout(3000);
    await expect(row(page, 'Project plan')).toBeVisible();
    await expect(row(page, 'Archived report')).toHaveCount(0);
    await expect(page).toHaveURL(/#Projects/);
    expect(errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
  });

  test('a message opened while another is still loading shows its own body', async ({ page }) => {
    const errors = trackErrors(page);
    // The list stays beside the reader, so both can be clicked
    await page.addInitScript(() => {
      try {
        localStorage.setItem('webmail_layout_mode', 'classic');
      } catch {
        // sandboxed frame
      }
    });
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    await installMailServer(page, { messages, folders: FOLDERS });
    // The first message's body takes 2.5 s, the second's comes at once
    await page.route(/\/v1\/messages\/msg-1(\?.*)?$/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      return route.fallback();
    });
    await openMailbox(page, 'Inbox first');
    await row(page, 'Inbox first').click();
    await row(page, 'Inbox second').click();
    const frame = page.frameLocator('iframe.fe-email-iframe').first();
    const title = page.getByTestId('reader-header');
    await expect(frame.getByText('Body of message 2')).toBeVisible({ timeout: 10_000 });
    await expect(title).toContainText('Inbox second');
    // The first message's answer lands after this
    await page.waitForTimeout(3000);
    await expect(frame.getByText('Body of message 2')).toBeVisible();
    await expect(frame.getByText('Body of message 1')).toHaveCount(0);
    await expect(title).toContainText('Inbox second');
    expect(errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
  });

  test('starring answers at once while the server takes two seconds', async ({ page }) => {
    const errors = trackErrors(page);
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    const server = await installMailServer(page, { messages, folders: FOLDERS });
    await openMailbox(page, 'Inbox first');
    await row(page, 'Inbox second').click();
    const star = page.getByTestId('reader-header-star');
    await expect(star).toBeVisible();
    // From here on everything is slow
    await page.route('**/v1/**', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return route.fallback();
    });
    await star.click();
    await expect(star).toHaveAttribute('aria-label', /unstar/i, { timeout: 800 });
    await expect.poll(() => server.get('msg-2').flags.includes('\\Flagged')).toBe(true);
    expect(errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
  });
});
