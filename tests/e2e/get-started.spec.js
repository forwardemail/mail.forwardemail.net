import { expect, test } from '@playwright/test';
import { mockApi } from './mockApi.js';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import { buildMessage, installMailServer, installMockSocket } from '../fixtures/state-helpers.js';

// The "Get started" list in an empty inbox: what is left to set up on this
// device, where each step leads, and that it stays away once it is dismissed.

// (Settings has one too, and stays in the page behind the mailbox)
const card = (page) => page.locator('[data-testid="get-started-card"]:visible');
const steps = (page) => card(page).getByRole('button', { name: 'Open settings' });

/** A first sign-in on this device with an empty inbox, its setup skipped. */
async function signIn(page) {
  await mockApi(page);
  await installMockSocket(page);
  await installMailServer(page, { messages: [] });
  await page.goto('/');
  await page.getByPlaceholder('you@example.com').fill('test@example.com');
  await page.getByPlaceholder('Password').fill('mock-Pa55word');
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page.getByTestId('first-run')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('first-run-skip').click();
  await expect(card(page)).toBeVisible({ timeout: 15_000 });
}

test('lists what is left to do and ticks it off as it is done', async ({ page }) => {
  await signIn(page);
  await expect(card(page)).toContainText('Enable notifications');
  await expect(card(page)).toContainText('Personalize appearance');
  await expect(card(page)).toContainText('Add your signature');
  await expect(card(page)).toContainText('Save your first template');
  await expect(steps(page)).toHaveCount(4);

  // Each one leads to its own section.
  for (const [index, section] of [
    'notifications',
    'appearance',
    'signature',
    'templates',
  ].entries()) {
    await steps(page).nth(index).click();
    await expect(page).toHaveURL(new RegExp(`/mailbox/settings#${section}`));
    await page.goBack();
    await expect(card(page)).toBeVisible({ timeout: 15_000 });
  }

  // A template saved in the meantime is a step less.
  await page.evaluate(() =>
    localStorage.setItem(
      'webmail_mail_templates',
      JSON.stringify([
        { id: 't', name: 'Thanks', shortcut: 'ty', subject: '', html: '<p>Hi</p>', account: '' },
      ]),
    ),
  );
  await page.reload();
  await expect(card(page)).toBeVisible({ timeout: 15_000 });
  await expect(steps(page)).toHaveCount(3);
});

test('starts the tour, and closing the tour leaves the list where it was', async ({ page }) => {
  await signIn(page);
  await card(page).getByRole('button', { name: 'Take the tour' }).click();
  const tour = page.getByTestId('tour');
  await expect(tour).toBeVisible();
  await page.getByTestId('tour-skip').click();
  await expect(tour).toHaveCount(0);
  await expect(card(page)).toBeVisible();
});

test('dismissed, it stays away after a reload', async ({ page }) => {
  await signIn(page);
  await card(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(card(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('Inbox Zero')).toBeVisible({ timeout: 15_000 });
  await expect(card(page)).toHaveCount(0);
});

test('does not show over mail', async ({ page }) => {
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  await installMailServer(page, { messages: [buildMessage(1)] });
  await page.goto('/');
  await page.goto('/mailbox#INBOX');
  await expect(page.locator('[data-conversation-row]').first()).toBeVisible({ timeout: 15_000 });
  await expect(card(page)).toHaveCount(0);
});
