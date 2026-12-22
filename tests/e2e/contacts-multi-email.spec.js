import { expect, test } from '@playwright/test';

import { setupAuthenticatedSession } from '../fixtures/calendar-helpers.js';
import { navigateToContacts } from '../fixtures/contacts-helpers.js';
import { mockApi } from './mockApi.js';

const contacts = [
  {
    id: 'nora-vale',
    full_name: 'Nora Vale',
    emails: [
      { value: 'nora@example.com', type: 'INTERNET' },
      { value: 'info@example.com', type: 'WORK' },
      { value: 'family@example.com', type: 'HOME' },
    ],
    content: [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'UID:nora-vale',
      'FN:Nora Vale',
      'EMAIL;TYPE=INTERNET:nora@example.com',
      'EMAIL;TYPE=WORK:info@example.com',
      'EMAIL;TYPE=HOME:family@example.com',
      'END:VCARD',
    ].join('\r\n'),
  },
];

test.describe('CardDAV contacts with multiple email addresses', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuthenticatedSession(page);
    await mockApi(page, { contacts });
  });

  test('shows every address in the contact detail and searches secondary addresses', async ({
    page,
  }) => {
    await navigateToContacts(page);

    const nora = page.getByTestId('contact-item').filter({ hasText: 'Nora Vale' });
    await expect(nora).toContainText('info@example.com');
    await nora.click();

    await expect(page.getByTestId('contact-email-list')).toContainText('nora@example.com');
    await expect(page.getByTestId('contact-email-list')).toContainText('info@example.com');
    await expect(page.getByTestId('contact-email-list')).toContainText('family@example.com');

    await page.getByPlaceholder('Search contacts').fill('family@example.com');
    await expect(page.getByTestId('contact-item')).toHaveCount(1);
    await expect(page.getByTestId('contact-item')).toContainText('Nora Vale');
  });

  test('suggests and selects a secondary CardDAV address while composing', async ({ page }) => {
    await page.goto('/mailbox');
    await page.getByRole('button', { name: 'Compose' }).first().click();

    const to = page.locator('input[placeholder="To"]');
    await expect(to).toBeVisible();
    await to.fill('info@example.com');

    const suggestion = page
      .locator('.contact-suggestions')
      .getByRole('option', { name: /Nora Vale.*info@example\.com/i });
    await expect(suggestion).toBeVisible();
    await suggestion.click();

    await expect(page.locator('.contact-suggestions')).toHaveCount(0);
    await expect(
      page.getByTestId('compose-modal').getByText('info@example.com', { exact: true }),
    ).toBeVisible();
  });

  test('shows suggestions typed before the address book finished loading', async ({ page }) => {
    // Hold the contacts response until the address has been typed.
    let release;
    const released = new Promise((resolve) => {
      release = resolve;
    });
    await page.route('**/v1/contacts**', async (route) => {
      if (route.request().method() === 'GET') await released;
      await route.fallback();
    });

    await page.goto('/mailbox');
    await page.getByRole('button', { name: 'Compose' }).first().click();
    const to = page.locator('input[placeholder="To"]');
    await expect(to).toBeVisible();
    await to.fill('info@example.com');
    await expect(page.locator('.contact-suggestions')).toHaveCount(0);

    release();

    await expect(
      page
        .locator('.contact-suggestions')
        .getByRole('option', { name: /Nora Vale.*info@example\.com/i }),
    ).toBeVisible();
  });
});
