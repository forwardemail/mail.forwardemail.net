import { expect, test } from '@playwright/test';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  account,
  accountOnScreen,
  basic,
  panel,
  reader,
  rowKeys,
  signIn,
} from '../fixtures/unified-helpers.js';

// The app's service worker fetches API requests itself once it controls the
// page, and WebKit's routes do not see those, so a search could reach the real
// API and come back 401. Without it every request goes through the mocks.
test.use({ serviceWorkers: 'block' });

// Search on a phone is its own screen, opened from the Search tab. It used to
// show only suggestions: the messages found went to the list it covers, so a
// search typed there showed a blank page until the keyboard's Search key
// closed the screen. The same steps run on real Android and iOS devices in
// e2e-mobile/specs/smoke.spec.ts (BrowserStack).

const messages = [
  buildMessage(1, { subject: 'Lunch on Friday' }),
  buildMessage(2, {
    subject: 'Quarterly invoice from Acme',
    snippet: 'Your invoice for the quarter is attached',
    from: [{ name: 'Acme Billing', address: 'billing@acme.example' }],
    unread: true,
  }),
  buildMessage(3, { subject: 'Weekend plans' }),
  // Found by the same words, but in another folder than the one searched
  buildMessage(4, { subject: 'Old invoice, filed away', folder: 'Archive' }),
];

const tabBar = (page) => page.locator('.fe-mobile-tabbar');
const searchInput = (page) => page.getByTestId('mobile-search-input');
const results = (page) => page.getByTestId('mobile-search-result');

async function openSearch(page) {
  await tabBar(page).getByLabel('Search').click();
  await expect(searchInput(page)).toBeVisible();
}

test.describe('Phone search', () => {
  test.skip(({ isMobile }) => !isMobile, 'The search screen is the phone layout');

  test.beforeEach(async ({ page }) => {
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
  });

  test('lists what it finds as the text is typed, and opens the one tapped', async ({ page }) => {
    const server = await installMailServer(page, { messages });
    await openMailbox(page, 'Lunch on Friday');
    await openSearch(page);

    // Typed a key at a time, as a phone keyboard does
    await searchInput(page).pressSequentially('invoice', { delay: 40 });

    await expect(results(page)).toHaveCount(1);
    await expect(results(page).first()).toContainText('Quarterly invoice from Acme');
    await expect(results(page).first()).toContainText('Acme Billing');
    // The server was asked, for the folder being searched
    const searched = server
      .requests({ method: 'GET', path: '/v1/messages' })
      .filter((entry) => entry.params.search === 'invoice');
    expect(searched.length).toBeGreaterThan(0);
    expect(searched.at(-1).params.folder).toBe('INBOX');

    await results(page).first().click();
    const reader = page.locator('.fe-reader');
    await expect(reader.getByText('Quarterly invoice from Acme').first()).toBeVisible();
    await expect(searchInput(page)).toBeHidden();

    // Back from the message: the list behind it is still the search
    await page.getByRole('button', { name: 'Back to list' }).click();
    await expect(row(page, 'Quarterly invoice from Acme')).toBeVisible();
    await expect(row(page, 'Lunch on Friday')).toBeHidden();
    await expect(tabBar(page).getByLabel('Search')).toHaveAttribute('aria-current', 'page');

    // And the Search tab opens it again with the text and what it found
    await openSearch(page);
    await expect(searchInput(page)).toHaveValue('invoice');
    await expect(results(page)).toHaveCount(1);
  });

  test('says nothing was found, and clearing the text puts the inbox back', async ({ page }) => {
    await installMailServer(page, { messages });
    await openMailbox(page, 'Lunch on Friday');
    await openSearch(page);

    await searchInput(page).pressSequentially('zzzqqq', { delay: 40 });
    await expect(page.getByTestId('mobile-search-empty')).toBeVisible();
    await expect(results(page)).toHaveCount(0);

    await page.getByRole('button', { name: 'Clear search' }).click();
    await expect(page.getByTestId('mobile-search-empty')).toBeHidden();
    await expect(searchInput(page)).toHaveValue('');
    await page.getByRole('button', { name: 'Close search' }).click();
    await expect(row(page, 'Lunch on Friday')).toBeVisible();
    await expect(row(page, 'Weekend plans')).toBeVisible();
  });

  test("the keyboard's Search key shows the results in the list", async ({ page }) => {
    await installMailServer(page, { messages });
    await openMailbox(page, 'Lunch on Friday');
    await openSearch(page);

    await searchInput(page).pressSequentially('acme', { delay: 40 });
    await expect(results(page)).toHaveCount(1);
    await searchInput(page).press('Enter');

    await expect(searchInput(page)).toBeHidden();
    await expect(row(page, 'Quarterly invoice from Acme')).toBeVisible();
    await expect(row(page, 'Weekend plans')).toBeHidden();

    // The Inbox tab ends the search
    await tabBar(page).getByLabel('Inbox').click();
    await expect(row(page, 'Weekend plans')).toBeVisible();
  });
});

// More in unified-inbox-search.spec.js (desktop).
test.describe('Phone search in All inboxes', () => {
  test.skip(({ isMobile }) => !isMobile, 'The search screen is the phone layout');
  test.setTimeout(90_000);

  test('lists what every account has, says whose each is, and opens the one tapped', async ({
    page,
  }) => {
    const owners = ['alex@example.com', 'support@example.org', 'sales@example.net'].map(account);
    const [ALEX, , SALES] = owners;
    // (the invoice has one id, in all three accounts)
    const { servers } = await signIn(
      page,
      owners.map((owner, index) => ({
        account: owner,
        messages: [
          buildMessage(index + 1, { id: `hello-${index}`, subject: `${owner.email} hello` }),
          buildMessage(index + 4, { id: 'same-id', subject: 'Invoice for March' }),
        ],
      })),
    );
    await openMailbox(page, 'alex@example.com hello');
    await page.getByLabel('Toggle sidebar').click();
    await page.getByTestId('mailbox-sidebar').locator('[data-fe-account] > button').first().click();
    await page.getByTestId('account-menu-unified').click();
    const rows = panel(page).getByTestId('message-row');
    await expect(rows).toHaveCount(6, { timeout: 15_000 });

    for (const conversations of [true, false]) {
      if (!conversations) {
        await page.getByRole('button', { name: 'Filters', exact: true }).click();
        await page.getByTestId('toggle-conversations').click();
        await page.getByRole('button', { name: 'Filters', exact: true }).click();
        await expect(rows).toHaveCount(6);
      }
      await openSearch(page);
      await searchInput(page).pressSequentially('invoice', { delay: 40 });
      await expect(results(page)).toHaveCount(3);
      await results(page).filter({ hasText: SALES.email }).tap();
      await expect(reader(page).getByText('Invoice for March').first()).toBeVisible({
        timeout: 20_000,
      });
      await expect
        .poll(() =>
          servers[SALES.email].log.some(
            (e) => e.path === '/v1/messages/same-id' && e.auth === basic(SALES),
          ),
        )
        .toBe(true);

      await page.getByRole('button', { name: 'Back to list' }).click();
      await expect
        .poll(() => rowKeys(page))
        .toEqual(owners.map((owner) => `${owner.email}|same-id`));
      await expect(page.getByTestId('mobile-search-bar')).toContainText('invoice');
      await page.getByTestId('mobile-search-bar-clear').tap();
      await expect(rows).toHaveCount(6);
      expect(await accountOnScreen(page)).toBe(ALEX.email);
    }
  });
});
