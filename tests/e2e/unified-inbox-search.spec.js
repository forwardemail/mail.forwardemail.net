import { expect, test } from '@playwright/test';
import { buildMessage, openMailbox } from '../fixtures/state-helpers.js';
import {
  account,
  accountOnScreen,
  basic,
  changes,
  check,
  openAllInboxes,
  panel,
  reader,
  rowKeys,
  signIn,
  unifiedRow,
} from '../fixtures/unified-helpers.js';

// Searching in All inboxes looks in every account the list has, each on its
// own server with its own credentials. It used to close the list and look
// only in the account on screen.

test.use({ serviceWorkers: 'block' });

const ALEX = account('alex@example.com');
const SUPPORT = account('support@example.org');
const SALES = account('sales@example.net');
const ALL = [ALEX, SUPPORT, SALES];
const nameOf = (owner) => owner.email.split('@')[0];

const from = (name, address) => ({ from: [{ name, address }] });
// The first inbox message of each is not about an invoice; the next two are.
const mailOf = (owner, index) => {
  const name = nameOf(owner);
  const at = (i) => i * ALL.length + index + 1;
  return [
    buildMessage(at(0), { id: `${name}-hello`, subject: `${name} hello` }),
    buildMessage(at(1), {
      id: `${name}-new`,
      subject: `${name} invoice new`,
      unread: true,
      ...from('Acme Billing', 'billing@acme.example'),
    }),
    // (one id, in all three accounts)
    buildMessage(at(2), {
      id: 'same-id',
      subject: `${name} invoice twin`,
      has_attachment: true,
      ...from('Bolt Tools', 'office@bolt.example'),
    }),
    buildMessage(at(3), {
      id: `${name}-filed`,
      subject: `${name} invoice filed`,
      folder: 'Archive',
    }),
  ];
};
const accountsWithMail = (options = {}) =>
  ALL.map((owner, index) => ({
    account: owner,
    messages: mailOf(owner, index),
    ...options[owner.email],
  }));
const keys = (id) => ALL.map((owner) => `${owner.email}|${id || `${nameOf(owner)}-new`}`);
const INVOICES = [...keys(), ...keys('same-id')];

const field = (page) => page.locator('.fe-search-field input');
const search = (page, text) => field(page).fill(text);
// The search has run: while it does, the list only filters the rows it has.
const settled = async (page) => {
  await page.waitForTimeout(400);
  await expect(page.locator('.fe-search-field .animate-spin')).toHaveCount(0, { timeout: 15_000 });
};
const searches = (server) =>
  server.log.filter((e) => e.method === 'GET' && e.path === '/v1/messages' && e.params.search);
const shows = (page, expected, options = { timeout: 15_000 }) =>
  expect.poll(() => rowKeys(page), options).toEqual(expected);
const openAll = (page) => openAllInboxes(page, 'alex hello', 9);

test.describe('Search in All inboxes', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop; the phone is in mobile-search.spec.js');
  test.setTimeout(90_000);

  test('finds mail of every account, asked for as itself, and clearing it shows the list again', async ({
    page,
  }) => {
    const { servers } = await signIn(page, accountsWithMail());
    await openAll(page);
    await search(page, 'invoice');
    await settled(page);
    await shows(page, INVOICES);
    await expect(unifiedRow(page, 'support invoice new').getByTestId('row-account')).toContainText(
      'SU',
    );
    for (const owner of ALL) {
      const asked = searches(servers[owner.email]);
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.every((e) => e.auth === basic(owner) && e.params.folder === 'INBOX')).toBe(true);
    }
    expect(await accountOnScreen(page)).toBe(ALEX.email);

    await search(page, '');
    await expect(panel(page).getByTestId('message-row')).toHaveCount(9);
    expect(await accountOnScreen(page)).toBe(ALEX.email);
  });

  test('a result is opened and archived in its own account, also when ids are shared', async ({
    page,
  }) => {
    const { servers } = await signIn(page, accountsWithMail());
    await openAll(page);
    await search(page, 'invoice');
    await settled(page);
    await shows(page, INVOICES);

    await unifiedRow(page, 'sales invoice twin').click();
    await expect(reader(page).getByText('sales invoice twin').first()).toBeVisible({
      timeout: 20_000,
    });
    expect(
      servers[SALES.email].log.some(
        (e) => e.path === '/v1/messages/same-id' && e.auth === basic(SALES),
      ),
    ).toBe(true);
    expect(await accountOnScreen(page)).toBe(ALEX.email);
    if (!(await panel(page).isVisible())) {
      await reader(page).getByRole('button', { name: /^Back/ }).first().click();
    }

    await check(page, 'support invoice twin');
    await panel(page).getByTestId('bulk-actions').getByRole('button', { name: 'Archive' }).click();
    await expect.poll(() => servers[SUPPORT.email].get('same-id').folder_path).toBe('Archive');
    await shows(
      page,
      INVOICES.filter((key) => key !== `${SUPPORT.email}|same-id`),
    );
    for (const owner of [ALEX, SALES]) {
      expect(servers[owner.email].get('same-id').folder_path).toBe('INBOX');
      expect(changes(servers[owner.email]).filter(([method]) => method === 'DELETE')).toEqual([]);
    }
  });

  test('operators, the filter menu and in: work in every account', async ({ page }) => {
    await signIn(page, accountsWithMail());
    await openAll(page);
    await search(page, 'from:acme');
    await settled(page);
    await shows(page, keys());
    await search(page, 'has:attachment');
    await settled(page);
    await shows(page, keys('same-id'));
    await search(page, 'invoice is:unread');
    await settled(page);
    await shows(page, keys());
    await search(page, 'is:unread');
    await settled(page);
    await shows(page, keys());
    // The same from the filter menu, with nothing typed
    await search(page, '');
    await expect(panel(page).getByTestId('message-row')).toHaveCount(9);
    const filters = panel(page).getByRole('button', { name: 'Filters', exact: true });
    await filters.click();
    await page.getByRole('button', { name: 'Unread only' }).click();
    await settled(page);
    await shows(page, keys());
    await page.getByRole('button', { name: 'Unread only' }).click();
    await expect(panel(page).getByTestId('message-row')).toHaveCount(9);
    await filters.click();
    await search(page, 'invoice in:archive');
    await settled(page);
    await shows(
      page,
      ALL.map((owner) => `${owner.email}|${nameOf(owner)}-filed`),
    );
    await search(page, 'invoice in:all');
    await settled(page);
    await expect(panel(page).getByTestId('message-row')).toHaveCount(9);
  });

  test('an account that fails is named and one that is slow is not waited for', async ({
    page,
  }) => {
    let slow = 0;
    const { servers } = await signIn(
      page,
      accountsWithMail({
        [SALES.email]: { listDelay: (params) => (params.search ? slow : 0) },
      }),
    );
    let down = true;
    await page.route('**/v1/messages?**', (route) => {
      const request = route.request();
      const failing =
        down &&
        request.url().includes('search=') &&
        request.headers().authorization === basic(SUPPORT);
      return failing ? route.fulfill({ status: 500, body: '{}' }) : route.fallback();
    });
    await openAll(page);
    slow = 30_000;
    await search(page, 'invoice');
    // Alex answered; Support's rows are the ones already on this device, once
    // its request has been tried again and given up (about 5 seconds). Sales
    // would take 30 seconds, and is not waited for: its rows on this device
    // show after 10.
    const quick = INVOICES.filter((key) => !key.startsWith(SALES.email));
    await shows(page, quick, { timeout: 9000 });
    await expect(page.getByTestId('unified-search-failed')).toContainText(SUPPORT.email);
    await shows(page, INVOICES);

    down = false;
    slow = 0;
    const before = searches(servers[SUPPORT.email]).length;
    await page.getByTestId('unified-search-retry').click();
    await expect(page.getByTestId('unified-search-failed')).toHaveCount(0);
    expect(searches(servers[SUPPORT.email]).length).toBeGreaterThan(before);
    await shows(page, INVOICES);
  });

  test('an answer to words since changed is not shown', async ({ page }) => {
    await signIn(
      page,
      accountsWithMail({
        [SALES.email]: { listDelay: (params) => (params.search === 'invoice' ? 2500 : 0) },
      }),
    );
    await openAll(page);
    await search(page, 'invoice');
    await expect(unifiedRow(page, 'alex invoice new')).toBeVisible();
    await page.waitForTimeout(500);
    await search(page, 'hello');
    const hello = ALL.map((owner) => `${owner.email}|${nameOf(owner)}-hello`);
    await shows(page, hello);
    await page.waitForTimeout(3000);
    expect(await rowKeys(page)).toEqual(hello);
  });

  test('an account left out is not searched, and closing the list keeps the search to one account', async ({
    page,
  }) => {
    await page.addInitScript(
      (email) => localStorage.setItem('webmail_unified_inbox_excluded', JSON.stringify([email])),
      SALES.email,
    );
    const { servers } = await signIn(page, accountsWithMail());
    await openAllInboxes(page, 'alex hello', 6);
    await search(page, 'invoice');
    await settled(page);
    await shows(
      page,
      INVOICES.filter((key) => !key.startsWith(SALES.email)),
    );
    expect(searches(servers[SALES.email])).toEqual([]);

    await page.getByTestId('unified-close').click();
    await expect(panel(page)).toHaveCount(0);
    const rows = page.getByTestId('message-list-pane').getByTestId('message-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: 'support' })).toHaveCount(0);
    await expect(field(page)).toHaveValue('invoice');
  });

  test('All inboxes picked again ends the search, and locking the app leaves nothing of it', async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const PIN = '135790';
    await signIn(page, accountsWithMail());
    await page.goto('/');
    await page.goto('/mailbox/settings#privacy');
    await page.getByRole('button', { name: 'Enable App Lock' }).click();
    await page.getByPlaceholder(/Enter \d-digit PIN/).fill(PIN);
    await page.getByPlaceholder('Confirm PIN').fill(PIN);
    await page.getByRole('button', { name: 'Set PIN & Enable' }).click();
    await expect(page.getByText('App lock enabled successfully')).toBeVisible({ timeout: 30_000 });
    await openAll(page);
    await search(page, 'invoice');
    await settled(page);
    await shows(page, INVOICES);
    await page.getByTestId('account-rail-unified').click();
    await expect(panel(page).getByTestId('message-row')).toHaveCount(9);
    await expect(field(page)).toHaveValue('');

    await search(page, 'invoice');
    await settled(page);
    await shows(page, INVOICES);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('fe:lock-app')));
    await expect(page.getByText('Enter your PIN to unlock')).toBeVisible();
    await expect(page.getByText('support invoice new')).toHaveCount(0);
    const pad = page.getByRole('group', { name: 'PIN keypad' });
    for (const digit of PIN) await pad.getByRole('button', { name: digit, exact: true }).click();
    await expect(page.getByText('Enter your PIN to unlock')).toHaveCount(0, { timeout: 30_000 });
    await expect(field(page)).toHaveValue('');
    await expect(page.getByTestId('message-row').filter({ hasText: 'alex hello' })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByTestId('account-rail-unified').click();
    await expect(panel(page).getByTestId('message-row')).toHaveCount(9, { timeout: 15_000 });
    await search(page, 'invoice');
    await settled(page);
    await shows(page, INVOICES);
  });

  test('offline, the mail saved here of an account not on screen is found', async ({ page }) => {
    // More mail than the list has loaded: only the account's cache has it.
    const old = buildMessage(900, { id: 'support-old', subject: 'support zebra report' });
    const filler = Array.from({ length: 70 }, (_, i) =>
      buildMessage(100 + i, { id: `support-f${i}`, subject: `support filler ${i}` }),
    );
    const { servers } = await signIn(
      page,
      ALL.map((owner, index) => ({
        account: owner,
        messages: [...mailOf(owner, index), ...(owner === SUPPORT ? [...filler, old] : [])],
      })),
    );
    await openMailbox(page, 'alex hello');
    const rail = (owner) =>
      page.getByTestId('account-rail').locator(`[data-account="${owner.email}"]`);
    await rail(SUPPORT).click();
    await expect(page.getByTestId('message-row').filter({ hasText: 'support hello' })).toBeVisible({
      timeout: 15_000,
    });
    // (its sync saves the whole inbox)
    await expect
      .poll(
        () =>
          servers[SUPPORT.email].log.filter(
            (e) => e.path === '/v1/messages' && Number(e.params.page) > 1,
          ).length,
        { timeout: 20_000 },
      )
      .toBeGreaterThan(0);
    await page.waitForTimeout(2000);
    await rail(ALEX).click();
    await expect(page.getByTestId('message-row').filter({ hasText: 'alex hello' })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByTestId('account-rail-unified').click();
    await expect(unifiedRow(page, 'support hello')).toBeVisible();
    for (const server of Object.values(servers)) server.offline = true;
    await page.route('**/v1/**', (route) => route.abort('internetdisconnected'));
    await search(page, 'zebra');
    await settled(page);
    await shows(page, [`${SUPPORT.email}|support-old`]);
  });
});
