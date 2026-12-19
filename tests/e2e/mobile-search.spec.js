import { expect, test } from '@playwright/test';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';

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
