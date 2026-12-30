import { expect, test } from '@playwright/test';
import { buildMessage, openMailbox, row } from '../fixtures/state-helpers.js';
import { account, reader, signIn } from '../fixtures/unified-helpers.js';

// A message, a folder or an account opened in a browser tab of its own, from
// the menu of a right-click or with the middle button. The tab it came from
// stays as it was.

const ALEX = 'alex@example.com';
const SUPPORT = 'support@example.org';
const mail = (name) =>
  [1, 2, 3].map((n) => buildMessage(n, { id: `${name}-${n}`, subject: `${name} ${n}` }));
const avatar = (page, email) => page.locator(`.fe-account-avatar[data-account="${email}"]`);
const folder = (page, path) =>
  page.locator(`[data-testid="folder-item"][data-folder-path="${path}"]`);
const onScreen = (page) => page.evaluate(() => sessionStorage.getItem('webmail_email'));

// What `act` opens, once the app in it has taken its target from the address
const newTab = async (context, act) => {
  const opened = context.waitForEvent('page');
  await act();
  const tab = await opened;
  await expect.poll(() => new URL(tab.url()).search, { timeout: 15_000 }).toBe('');
  return tab;
};

test.beforeEach(async ({ context, page, isMobile }) => {
  test.skip(isMobile, 'Menus of a right-click are for a mouse');
  // The servers and the accounts are set up for the whole context and not for
  // this page alone: a new tab is another page of it.
  const everyTab = {
    route: (...args) => context.route(...args),
    routeWebSocket: (...args) => context.routeWebSocket(...args),
    addInitScript: (...args) => context.addInitScript(...args),
    context: () => context,
  };
  await signIn(everyTab, [
    { account: account(ALEX), messages: mail('alex') },
    { account: account(SUPPORT), messages: mail('support') },
  ]);
  await openMailbox(page, 'alex 1');
});

test('a message opens in a new tab from its menu', async ({ context, page }) => {
  await row(page, 'alex 2').click({ button: 'right' });
  const tab = await newTab(context, () => page.getByTestId('context-open-in-new-tab').click());

  await expect(reader(tab).getByText('alex 2').first()).toBeVisible({ timeout: 15_000 });
  expect(new URL(tab.url()).hash).toBe('#INBOX/alex-2');
  // Here the menu is closed and nothing was opened.
  await expect(page.locator('[data-context-menu]')).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe('#INBOX');
});

test('the middle button opens a message in a new tab', async ({ context, page }) => {
  const tab = await newTab(context, () => row(page, 'alex 3').click({ button: 'middle' }));
  await expect(reader(tab).getByText('alex 3').first()).toBeVisible({ timeout: 15_000 });
  expect(new URL(page.url()).hash).toBe('#INBOX');
});

test('another account opens in a new tab, and this tab keeps its own', async ({
  context,
  page,
}) => {
  await avatar(page, SUPPORT).click({ button: 'right' });
  const tab = await newTab(context, () => page.getByTestId('account-rail-new-tab').click());

  await expect(row(tab, 'support 1')).toBeVisible({ timeout: 15_000 });
  await expect(avatar(tab, SUPPORT)).toHaveAttribute('aria-current', 'true');
  expect(await onScreen(tab)).toBe(SUPPORT);

  await expect(row(page, 'alex 1')).toBeVisible();
  await expect(avatar(page, ALEX)).toHaveAttribute('aria-current', 'true');
  expect(await onScreen(page)).toBe(ALEX);

  // A message of that account, from that tab, opens as that account.
  await row(tab, 'support 2').click({ button: 'right' });
  const third = await newTab(context, () => tab.getByTestId('context-open-in-new-tab').click());
  await expect(reader(third).getByText('support 2').first()).toBeVisible({ timeout: 15_000 });
  expect(await onScreen(third)).toBe(SUPPORT);
});

test('the middle button opens an account in a new tab', async ({ context, page }) => {
  const tab = await newTab(context, () => avatar(page, SUPPORT).click({ button: 'middle' }));
  await expect(row(tab, 'support 1')).toBeVisible({ timeout: 15_000 });
  await expect(row(page, 'alex 1')).toBeVisible();
});

test('a folder opens in a new tab from its menu', async ({ context, page }) => {
  await folder(page, 'Archive').click({ button: 'right' });
  const tab = await newTab(context, () => page.getByTestId('folder-open-in-new-tab').click());

  await expect.poll(() => new URL(tab.url()).hash, { timeout: 15_000 }).toBe('#Archive');
  await expect(folder(tab, 'Archive')).toHaveAttribute('aria-selected', 'true');
  expect(new URL(page.url()).hash).toBe('#INBOX');
});
