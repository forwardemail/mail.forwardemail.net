import { test, expect } from '@playwright/test';
import { mockApi } from './mockApi.js';
import { setupAuthenticatedSession } from '../fixtures/calendar-helpers.js';
import { navigateToContacts, selectContact } from '../fixtures/contacts-helpers.js';

// The actions of a header are buttons while it has room for them, and what
// does not fit is in its "more" menu, as in the toolbar of a message.
const shownAsButtons = (page) =>
  page
    .locator('[data-fe-action-row] > button[data-action]')
    .evaluateAll((buttons) => buttons.map((b) => b.dataset.action));

test.describe('actions that fit are buttons, the rest are in the menu', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuthenticatedSession(page);
    await mockApi(page);
  });

  test('Calendar header: all buttons on a wide window, no menu', async ({ page, isMobile }) => {
    test.skip(isMobile, 'a wide window');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/calendar');
    await expect(page.locator('[data-action="import-calendar"]')).toBeVisible();
    expect(await shownAsButtons(page)).toEqual(['new-event', 'create-calendar', 'import-calendar']);
    await expect(page.getByRole('button', { name: 'Calendar menu' })).toHaveCount(0);

    // Each does what its menu item did
    await page.locator('[data-action="create-calendar"]').click();
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  test('Calendar header: what does not fit a narrow window is in the menu', async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'a window that is resized');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/calendar');
    await expect(page.locator('[data-action="import-calendar"]')).toBeVisible();

    await page.setViewportSize({ width: 300, height: 800 });
    const menu = page.getByRole('button', { name: 'Calendar menu' });
    await expect(menu).toBeVisible();
    const buttons = await shownAsButtons(page);
    expect(buttons.length).toBeLessThan(3);
    // Nothing is cut off at the edge of the window
    const edge = await page
      .locator('[data-fe-page-header] [data-fe-action-row]')
      .evaluate((row) =>
        Math.max(
          ...[...row.querySelectorAll('button')].map((b) => b.getBoundingClientRect().right),
        ),
      );
    expect(edge).toBeLessThanOrEqual(300);

    // The rest are in the menu, and none is in both places
    await menu.click();
    const items = await page
      .getByRole('menuitem')
      .evaluateAll((all) => all.map((item) => item.dataset.action));
    // (a window this narrow also has "Calendars", which the sidebar holds on a wide one)
    expect([...buttons, ...items]).toEqual([
      'new-event',
      'calendars',
      'create-calendar',
      'import-calendar',
    ]);
    await page.getByRole('menuitem', { name: 'Import Calendar' }).waitFor();
    await page.keyboard.press('Escape');

    // And they come back as buttons when the window is wide again
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(menu).toHaveCount(0);
    expect(await shownAsButtons(page)).toHaveLength(3);
  });

  test('a contact: its actions are buttons, and Delete still asks first', async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'a wide window');
    await page.setViewportSize({ width: 1440, height: 900 });
    await navigateToContacts(page);
    await selectContact(page, 'Alice Johnson');
    await expect(page.locator('[data-action="delete"]')).toBeVisible();
    expect(await shownAsButtons(page)).toEqual([
      'email',
      'add-event',
      'view-emails',
      'export-vcard',
      'delete',
    ]);
    await expect(page.getByRole('button', { name: 'More actions' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByRole('dialog').getByText(/Alice Johnson/)).toBeVisible();
  });
});
