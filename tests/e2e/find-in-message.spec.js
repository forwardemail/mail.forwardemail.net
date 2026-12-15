import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
  selectMessageBySubject,
  waitForReaderToOpen,
} from '../fixtures/mailbox-helpers.js';

// The Find bar (Ctrl+F with a message open).

const SUBJECT = 'Welcome to Webmail';
const findInput = (page) => page.getByTestId('find-input');

async function openFindBar(page, testInfo) {
  await setupAuthenticatedMailbox(page);
  await navigateToMailbox(page);
  await selectMessageBySubject(page, SUBJECT);
  await waitForReaderToOpen(page, testInfo);
  await expect(page.locator('iframe[title="Email content"]').first()).toBeVisible();
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await page.keyboard.press('Control+f');
  await expect(findInput(page)).toBeFocused();
}

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Ctrl+F is for a hardware keyboard');
  await page.routeWebSocket(/\/v1\/ws/, () => {});
});

test('a slow typist keeps every letter typed', async ({ page }, testInfo) => {
  await openFindBar(page, testInfo);
  // Slower than the bar's pause before it searches, so each letter lands
  // after the search for the one before it.
  await findInput(page).pressSequentially('webmail', { delay: 250 });
  await expect(findInput(page)).toHaveValue('webmail');
  await expect(page.getByTestId('find-count')).not.toHaveText('');

  // Ctrl+F again still selects the query, to type over it.
  await page.keyboard.press('Control+f');
  await page.keyboard.type('x');
  await expect(findInput(page)).toHaveValue('x');
});
