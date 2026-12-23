import { expect, test } from '@playwright/test';
import { isMobileProject, setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// The menu on a folder, the note that says how long Trash and Spam keep
// mail, and emptying one of them. Emptying cannot be undone, so what must not
// happen is checked as closely as what must.

const DAY = 86_400_000;
const FOLDERS = [
  { path: 'INBOX', name: 'INBOX', special_use: '\\Inbox' },
  { path: 'Trash', name: 'Trash', special_use: '\\Trash', retention: 14 * DAY },
  { path: 'Spam', name: 'Spam', special_use: '\\Junk', retention: 0 },
  { path: 'Receipts', name: 'Receipts', special_use: '' },
];

let server;

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isMobileProject(testInfo), 'The folder list is beside the messages on a computer');
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  server = await installMailServer(page, {
    folders: FOLDERS,
    messages: [
      buildMessage(1, { subject: 'Stays in the inbox' }),
      buildMessage(2, { subject: 'Old newsletter', folder: 'Trash' }),
      buildMessage(3, { subject: 'Old invoice', folder: 'Trash' }),
      buildMessage(4, { subject: 'You have won', folder: 'Spam' }),
      buildMessage(5, { subject: 'Train ticket', folder: 'Receipts', unread: true }),
    ],
  });
  await openMailbox(page, 'Stays in the inbox');
});

const folder = (page, path) => page.locator(`[data-folder-path="${path}"]:visible`).first();
const menu = (page) => page.getByTestId('folder-context-menu');
const inFolder = (path) =>
  [...server.messages.values()].filter((m) => m.folder_path === path).map((m) => m.subject);

test('says how long Trash keeps mail, and nothing where mail is kept', async ({ page }) => {
  const notice = page.getByTestId('retention-notice');
  await expect(notice).toHaveCount(0);
  await folder(page, 'Trash').click();
  await expect(row(page, 'Old newsletter')).toBeVisible();
  await expect(notice).toContainText('Messages here are deleted automatically after 14 days.');
  await folder(page, 'Spam').click();
  await expect(row(page, 'You have won')).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test('Empty asks first, then removes what is in that folder and nothing else', async ({ page }) => {
  await folder(page, 'Trash').click({ button: 'right' });
  await expect(menu(page)).toBeVisible();
  await page.getByTestId('folder-empty').click();
  const ask = page.getByRole('dialog');
  await expect(ask).toContainText('Trash');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toHaveCount(0);
  expect(server.requests({ method: 'DELETE' })).toEqual([]);

  await folder(page, 'Trash').click();
  await expect(row(page, 'Old newsletter')).toBeVisible();
  await page.getByTestId('retention-notice').getByRole('button').click();
  await ask.getByRole('button', { name: 'Empty folder' }).click();
  await expect(ask).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(() => inFolder('Trash')).toEqual([]);
  await expect(page.locator('[data-conversation-row]')).toHaveCount(0);
  expect(inFolder('INBOX')).toEqual(['Stays in the inbox']);
  expect(inFolder('Spam')).toEqual(['You have won']);
  expect(inFolder('Receipts')).toEqual(['Train ticket']);

  // Gone for good, and not back from the copy on this device
  await page.reload();
  await folder(page, 'Trash').click();
  await page.waitForTimeout(1500);
  await expect(page.locator('[data-conversation-row]')).toHaveCount(0);
});

test('only Trash and Spam can be emptied, and system folders not renamed or deleted', async ({
  page,
}) => {
  for (const [name, { canEmpty, system }] of Object.entries({
    INBOX: { canEmpty: false, system: true },
    Spam: { canEmpty: true, system: true },
    Receipts: { canEmpty: false, system: false },
  })) {
    await folder(page, name).click({ button: 'right' });
    await expect(menu(page), name).toBeVisible();
    await expect(page.getByTestId('folder-empty'), name).toHaveCount(canEmpty ? 1 : 0);
    for (const action of ['Rename', 'Delete']) {
      const item = menu(page).getByRole('menuitem', { name: action });
      if (system) await expect(item, `${action} ${name}`).toBeDisabled();
      else await expect(item, `${action} ${name}`).toBeEnabled();
    }
    await page.keyboard.press('Escape');
    await expect(menu(page), name).toHaveCount(0);
  }
});

test('Mark all as read reaches the server for that folder', async ({ page }) => {
  await folder(page, 'Receipts').click({ button: 'right' });
  await page.getByTestId('folder-mark-all-as-read').click();
  await expect.poll(() => server.unreadIn('Receipts')).toBe(0);
});
