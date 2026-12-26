import { expect, test } from '@playwright/test';
import { navigateToMailbox, setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import { mockApi } from './mockApi.js';
import { buildMessage, installMailServer, installMockSocket } from '../fixtures/state-helpers.js';

const dialog = (page) => page.getByTestId('first-run');
const tour = (page) => page.getByTestId('tour');
const remembered = (page) => page.evaluate(() => localStorage.getItem('webmail_first_run'));

async function signIn(page, messages = 5) {
  await mockApi(page);
  await installMockSocket(page);
  await installMailServer(page, {
    messages: Array.from({ length: messages }, (_, i) => buildMessage(i + 1)),
  });
  await page.goto('/');
  await page.getByPlaceholder('you@example.com').fill('test@example.com');
  await page.getByPlaceholder('Password').fill('mock-Pa55word');
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
}

test('a first sign-in is walked through the choices, then the screen', async ({
  page,
  browserName,
}) => {
  await signIn(page);
  await expect(dialog(page)).toContainText('Step 1 of 5');
  await dialog(page).locator('input[value="dark"]').check();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await page.getByTestId('first-run-continue').click();
  await expect(dialog(page)).toContainText('Hear about new mail');
  await page.getByTestId('first-run-continue').click();
  await expect(page.getByTestId('first-run-images')).toHaveAttribute('aria-checked', 'true');

  // Closed halfway: it is there again, and the choice made is kept.
  await page.reload();
  await expect(dialog(page)).toContainText('Step 1 of 5');
  await expect(dialog(page).locator('input[value="dark"]')).toBeChecked();
  // Playwright's WebKit cannot load the app's workers after a reload, so its
  // list may stay empty; the tour then leaves the stop on a message out.
  const row = page.locator('[data-conversation-row]').first();
  const listed = await row.waitFor({ timeout: 10_000 }).then(
    () => true,
    () => false,
  );
  if (browserName === 'chromium') expect(listed).toBe(true);
  for (let i = 0; i < 4; i += 1) await page.getByTestId('first-run-continue').click();
  await page.getByTestId('first-run-tour').click();

  await expect(tour(page)).toBeVisible();
  const stops = [];
  for (let i = 0; i < 9 && (await tour(page).count()); i += 1) {
    stops.push(await tour(page).getAttribute('data-stop'));
    // The card is on the screen, whatever it points at.
    const box = await tour(page).boundingBox();
    const view = page.viewportSize();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(view.width);
    expect(box.y + box.height).toBeLessThanOrEqual(view.height);
    await page.getByTestId('tour-next').click();
    await page.waitForTimeout(100);
  }
  const phone = page.viewportSize().width <= 820;
  expect(stops).toEqual(
    phone
      ? ['tabs', 'menu', ...(listed ? ['openTouch'] : []), 'ai']
      : ['compose', 'folders', 'search', 'open', 'apps', 'accounts', 'ai'],
  );
  expect(await remembered(page)).toBe('done');
  await page.reload();
  await page.waitForTimeout(1500);
  await expect(dialog(page)).toHaveCount(0);
});

test('skipped, it does not come back; asking for a lock leads to the PIN', async ({ page }) => {
  await signIn(page);
  await page.getByTestId('first-run-skip').click();
  await expect(dialog(page)).toHaveCount(0);
  expect(await remembered(page)).toBe('done');

  await page.evaluate(() => localStorage.setItem('webmail_first_run', 'pending'));
  await page.reload();
  await page.getByTestId('first-run-continue').click();
  await page.getByTestId('first-run-continue').click();
  await page.getByTestId('first-run-lock').click();
  await page.getByTestId('first-run-continue').click();
  await page.getByTestId('first-run-continue').click();
  await page.getByTestId('first-run-inbox').click();
  await expect(page).toHaveURL(/settings#security/);
});

test('asks whether to turn on the assistant and add a PGP key', async ({ page }) => {
  await signIn(page);
  for (let i = 0; i < 3; i += 1) await page.getByTestId('first-run-continue').click();
  await expect(page.getByTestId('first-run-ai')).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('first-run-pgp')).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('first-run-ai').click();
  await page.getByTestId('first-run-pgp').click();
  await page.getByTestId('first-run-continue').click();
  await page.getByTestId('first-run-inbox').click();

  // Asked for, the assistant is on. PGP is set up first, its provider after.
  await expect(page.getByTestId('ai-chat-button')).toBeVisible();
  await expect(page).toHaveURL(/settings#security/);
  await expect(page.getByRole('button', { name: 'Create key' })).toBeVisible();
  const next = page.getByTestId('toast').filter({ hasText: 'set up the AI Assistant' });
  await next.getByRole('button', { name: 'Set it up' }).click();
  await expect(page).toHaveURL(/settings#ai/);
  await expect(page.getByTestId('ai-settings')).toBeVisible();
  await expect(page.getByTestId('ai-enabled')).toHaveAttribute('aria-checked', 'true');
});

test('not asked for, the assistant stays off and its button hidden', async ({ page }) => {
  await signIn(page);
  for (let i = 0; i < 4; i += 1) await page.getByTestId('first-run-continue').click();
  await page.getByTestId('first-run-inbox').click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator('[data-conversation-row]').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('ai-chat-button')).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).join())).not.toContain('ai_config');
});

test('the tour ends by asking whether to turn on the assistant', async ({ page }) => {
  await signIn(page);
  await page.getByTestId('first-run-skip').click();
  await page.goto('/mailbox/settings#help');
  await page.getByTestId('replay-tour').click();
  await expect(tour(page)).toBeVisible();
  while ((await tour(page).getAttribute('data-stop')) !== 'ai')
    await page.getByTestId('tour-next').click();
  await expect(tour(page)).toContainText('off until you turn it on');
  await expect(page.getByTestId('tour-next')).toHaveText('Done');
  await page.getByTestId('tour-turn-on-ai').click();
  await expect(tour(page)).toHaveCount(0);
  await expect(page).toHaveURL(/settings#ai/);
  await expect(page.getByTestId('ai-enabled')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('ai-chat-button')).toBeVisible();
});

test('someone already signed in never sees it, and can replay the tour from Help', async ({
  page,
}) => {
  await setupAuthenticatedMailbox(page);
  await navigateToMailbox(page);
  await expect(dialog(page)).toHaveCount(0);
  expect(await remembered(page)).toBe('existing');

  await page.goto('/mailbox/settings#help');
  await page.getByTestId('replay-tour').click();
  await expect(tour(page)).toBeVisible();
  await expect(page).toHaveURL(/\/mailbox(#|$)/);
  // The app's own keys rest while it is open: E would archive.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('e');
  await expect(tour(page)).toContainText('2 of');
  await page.keyboard.press('Escape');
  await expect(tour(page)).toHaveCount(0);
});
