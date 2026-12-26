import { expect, test } from '@playwright/test';
import { buildMessage, openMailbox } from '../fixtures/state-helpers.js';
import { account, signIn } from '../fixtures/unified-helpers.js';

// The accounts at the left: each has a colour of its own, which the user can
// change, and they are dragged into any order.

const THREE = ['alex@example.com', 'support@example.org', 'sales@example.net'];
const mail = (name) => [buildMessage(1, { id: `${name}-1`, subject: `${name} 1` })];
const avatar = (page, email) => page.locator(`.fe-account-avatar[data-account="${email}"]`);
const order = (page) =>
  page.locator('.fe-account-avatar').evaluateAll((els) => els.map((el) => el.dataset.account));
const colorOf = (page, email) =>
  avatar(page, email).evaluate((el) => getComputedStyle(el).backgroundColor);

test.beforeEach(async ({ page, isMobile }) => {
  test.skip(isMobile, 'The rail is in the desktop look');
  await signIn(
    page,
    THREE.map((email) => ({ account: account(email), messages: mail(email.split('@')[0]) })),
  );
  await openMailbox(page, 'alex 1');
});

test('a dragged account stays where it was put, here and after a reload', async ({ page }) => {
  expect(await order(page)).toEqual(THREE);
  const target = await avatar(page, THREE[0]).boundingBox();
  await avatar(page, THREE[2]).dragTo(avatar(page, THREE[0]), {
    targetPosition: { x: target.width / 2, y: 4 },
  });
  await expect.poll(() => order(page)).toEqual([THREE[2], THREE[0], THREE[1]]);
  // The list of mail did not change with it.
  await expect(avatar(page, THREE[0])).toHaveAttribute('aria-current', 'true');

  // From the keyboard and from the menu too.
  await avatar(page, THREE[1]).focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => order(page)).toEqual([THREE[2], THREE[1], THREE[0]]);
  await expect(avatar(page, THREE[1])).toBeFocused();
  await avatar(page, THREE[2]).click({ button: 'right' });
  await expect(page.getByTestId('account-rail-up')).toHaveCount(0);
  await page.getByTestId('account-rail-down').click();
  await expect.poll(() => order(page)).toEqual([THREE[1], THREE[2], THREE[0]]);

  // (signIn seeds the list again on a reload: what the app kept is what counts)
  const kept = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('webmail_accounts')).map((item) => item.email),
  );
  expect(kept).toEqual([THREE[1], THREE[2], THREE[0]]);
});

test('a colour is picked from the menu, and one like another account is pointed out', async ({
  page,
}) => {
  await avatar(page, THREE[1]).click({ button: 'right' });
  const menu = page.getByTestId('account-rail-menu');
  await menu.locator('[data-color="#15803d"]').click();
  expect(await colorOf(page, THREE[1])).toBe('rgb(21, 128, 61)');
  await page.keyboard.press('Escape');

  await avatar(page, THREE[2]).click({ button: 'right' });
  await menu.getByTestId('account-color-custom').fill('#1a8a45');
  await expect(menu.getByTestId('account-color-similar')).toContainText(THREE[1]);
  await menu.locator('[data-color="#7c3aed"]').click();
  await expect(menu.getByTestId('account-color-similar')).toHaveCount(0);

  await page.reload();
  await expect(avatar(page, THREE[1])).toBeVisible({ timeout: 15_000 });
  expect(await colorOf(page, THREE[1])).toBe('rgb(21, 128, 61)');
  expect(await colorOf(page, THREE[2])).toBe('rgb(124, 58, 237)');
});

test('colour and place are in Settings too', async ({ page }) => {
  await page.goto('/mailbox/settings#general');
  const card = page.getByTestId('unified-settings');
  await card.getByTestId('unified-settings-color').nth(1).click();
  await card.locator('[data-color="#b91c1c"]').click();
  await expect.poll(() => colorOf(page, THREE[1])).toBe('rgb(185, 28, 28)');
  await expect(card.getByTestId('unified-settings-up').first()).toBeDisabled();
  await card.getByTestId('unified-settings-down').first().click();
  await expect.poll(() => order(page)).toEqual([THREE[1], THREE[0], THREE[2]]);
});

test.describe('with thirty accounts', () => {
  const MANY = Array.from(
    { length: 30 },
    (_, i) => `user${String(i + 1).padStart(2, '0')}@example.com`,
  );

  test('every one can be reached, and none is in the way', async ({ browser }) => {
    test.setTimeout(90_000);
    // (a browser of its own, without the three)
    const context = await browser.newContext({ viewport: { width: 1300, height: 700 } });
    const page = await context.newPage();
    await signIn(
      page,
      MANY.map((email) => ({ account: account(email), messages: mail(email.split('@')[0]) })),
    );
    await openMailbox(page, 'user01 1');
    const inWindow = async (locator) => {
      const box = await locator.boundingBox();
      return box.y >= 0 && box.y + box.height <= 700;
    };
    expect(await inWindow(page.getByTestId('account-rail-unified'))).toBe(true);
    expect(await inWindow(page.getByTestId('account-rail-add'))).toBe(true);
    const last = avatar(page, MANY[29]);
    expect(await inWindow(last)).toBe(false);
    await last.scrollIntoViewIfNeeded();
    expect(await inWindow(last)).toBe(true);
    // Its menu stays in the window too.
    await last.click({ button: 'right' });
    await expect.poll(() => inWindow(page.getByTestId('account-rail-menu'))).toBe(true);
    await page.keyboard.press('Escape');

    await page.getByTestId('account-rail-unified').click();
    await expect(page.getByTestId('sidebar-account-list')).toHaveText('30 accounts');
    const sections = page.getByTestId('unified-sidebar-account');
    await expect(sections).toHaveCount(30);
    // Closed, but for the current one: their names alone.
    expect(
      await sections.evaluateAll((els) => els.filter((el) => el.offsetHeight > 60).length),
    ).toBeLessThanOrEqual(1);
    await context.close();
  });
});
