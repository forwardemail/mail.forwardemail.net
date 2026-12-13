import { expect, test } from '@playwright/test';
import { isMobileProject, setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
} from '../fixtures/state-helpers.js';

// Archiving, deleting or moving a message can be undone for a few seconds,
// from the toast that confirms it or with Ctrl+Z. Only that toast carries the
// Undo button: one for something else entirely (marking a folder read) used
// to carry it too, and undid the archive.

async function classicLayout(page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('webmail_layout_mode', 'classic');
    } catch {
      // sandboxed frame
    }
  });
}

const row = (page, subject) => page.getByTestId('message-row').filter({ hasText: subject }).first();
// The newest: the one before it fades out for a moment
const toast = (page) => page.getByTestId('toast').last();

test.describe('undoing an archive', () => {
  let server;

  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'Desktop reader and keyboard');
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    server = await installMailServer(page, {
      messages: [
        buildMessage(1, { subject: 'Dentist appointment' }),
        buildMessage(2, { subject: 'Book club notes', unread: true }),
      ],
    });
    await classicLayout(page);
    await openMailbox(page, 'Dentist appointment');
    await row(page, 'Dentist appointment').click();
    await page.getByTestId('reader-header-archive').click();
    await expect.poll(() => server.get('msg-1').folder_path).toBe('Archive');
  });

  test('the toast that confirms it moves the message back', async ({ page }) => {
    await toast(page).getByRole('button', { name: 'Undo' }).click();

    await expect.poll(() => server.get('msg-1').folder_path).toBe('INBOX');
    await expect(row(page, 'Dentist appointment')).toBeVisible();
  });

  test('Ctrl+Z moves the message back', async ({ page }) => {
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('ControlOrMeta+z');

    await expect.poll(() => server.get('msg-1').folder_path).toBe('INBOX');
    await expect(row(page, 'Dentist appointment')).toBeVisible();
  });

  test('a toast about something else has no Undo button', async ({ page }) => {
    await page
      .locator('[data-testid="folder-item"][data-folder-path="INBOX"]')
      .click({ button: 'right' });
    await page.getByTestId('folder-mark-all-as-read').click();

    await expect(toast(page).getByTestId('toast-message')).toContainText('as read');
    await expect(toast(page).getByRole('button', { name: 'Undo' })).toHaveCount(0);
    expect(server.get('msg-1').folder_path).toBe('Archive');
  });
});
