import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
} from '../fixtures/mailbox-helpers.js';

// Settings > Appearance > Layout preview: the desktop look that drops the top
// bar and moves its contents into the panes. Off by default.

const enablePreview = (page) =>
  page.addInitScript(() => {
    try {
      localStorage.setItem('webmail_layout_preview', 'true');
    } catch {
      // sandboxed email frame
    }
  });

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Desktop only');
  await setupAuthenticatedMailbox(page);
});

test.describe('Layout preview — off', () => {
  test('the classic top bar is what a user gets by default', async ({ page }) => {
    await navigateToMailbox(page);

    await expect(page.locator('html')).not.toHaveAttribute('data-layout-preview', /.*/);
    await expect(page.getByTestId('list-band')).toHaveCount(0);
    await expect(page.locator('.fe-row-avatar')).toHaveCount(0);
    await expect(page.getByPlaceholder('Search mail')).toBeVisible();
    await expect(page.getByLabel('Toggle sidebar')).toHaveCount(1);
  });
});

test.describe('Layout preview — on', () => {
  test.beforeEach(async ({ page }) => {
    await enablePreview(page);
    await navigateToMailbox(page);
  });

  test('search lives in the list header, and there is only one search field', async ({ page }) => {
    await expect(page.locator('html')).toHaveAttribute('data-layout-preview', '');

    // The list fills the window by default, and the search sits in its title row
    const header = page.getByTestId('list-title-search');
    await expect(header).toBeVisible();
    await expect(page.getByTestId('list-band')).toHaveCount(0);

    // One search field in the document, not a hidden copy left in the top bar:
    // both would bind the same input ref and Ctrl+K could focus the wrong one.
    const search = page.getByPlaceholder('Search mail');
    await expect(search).toHaveCount(1);
    await expect(header.getByPlaceholder('Search mail')).toBeVisible();

    await page.keyboard.press('ControlOrMeta+k');
    await expect(search).toBeFocused();
  });

  test('the list title names the folder the way the sidebar does', async ({ page }) => {
    // The classic header prints the IMAP path ("INBOX"). The preview shows
    // the same name the user sees on the selected folder.
    const selected = page.locator('[data-testid="folder-item"][aria-selected="true"] .truncate');
    const name = (await selected.first().innerText()).trim();
    expect(name.length).toBeGreaterThan(0);
    await expect(page.getByTestId('list-title')).toContainText(name);
  });

  test('the list header toggle collapses and restores the sidebar', async ({ page }) => {
    const sidebar = page.getByTestId('mailbox-sidebar');
    const toggle = page.getByTestId('list-sidebar-toggle');
    await expect(sidebar).toBeInViewport();

    await toggle.click();
    await expect(sidebar).not.toBeInViewport();
    // Compose went away with the sidebar, so the list header has to offer it.
    await expect(page.getByTestId('list-title-search').getByLabel('Compose')).toBeVisible();

    await toggle.click();
    await expect(sidebar).toBeInViewport();
    await expect(page.getByTestId('list-title-search').getByLabel('Compose')).toHaveCount(0);
  });

  test('with the list filling the window, search sits between the title and the list actions', async ({
    page,
  }) => {
    const toolbar = page.locator('.fe-list-toolbar');
    const title = await toolbar.getByTestId('list-title').boundingBox();
    const search = await toolbar.getByTestId('list-title-search').boundingBox();
    const actions = await toolbar.locator('.fe-list-actions').boundingBox();
    const row = await toolbar.boundingBox();
    expect(title && search && actions && row).toBeTruthy();
    // One row: title, then search, then actions
    expect(title.x + title.width).toBeLessThanOrEqual(search.x + 1);
    expect(search.x + search.width).toBeLessThanOrEqual(actions.x + 1);
    expect(Math.abs(search.y + search.height / 2 - (title.y + title.height / 2))).toBeLessThan(4);
    // ...in the middle of the row, not across it
    const middle = search.x + search.width / 2;
    expect(Math.abs(middle - (row.x + row.width / 2))).toBeLessThan(24);
    expect(search.width).toBeLessThan(row.width * 0.75);
  });

  test('the sidebar switcher reaches the other sections', async ({ page }) => {
    const switcher = page.getByRole('navigation', { name: 'Sections' });
    await expect(switcher.getByLabel('Mail')).toHaveAttribute('aria-current', 'page');

    await switcher.getByLabel('Calendar').click();
    await expect(page).toHaveURL(/\/calendar/);
  });

  test('other pages carry the same switcher, so sections are one click apart', async ({ page }) => {
    await page.getByRole('navigation', { name: 'Sections' }).getByLabel('Calendar').click();
    await expect(page).toHaveURL(/\/calendar/);

    // No trip back through the mailbox: straight from Calendar to Contacts.
    const header = page.locator('.fe-app-switcher-header:visible');
    await expect(header.getByLabel('Calendar')).toHaveAttribute('aria-current', 'page');
    await header.getByLabel('Contacts').click();
    await expect(page).toHaveURL(/\/contacts/);
    await expect(
      page.locator('.fe-app-switcher-header:visible').getByLabel('Contacts'),
    ).toHaveAttribute('aria-current', 'page');

    await page.locator('.fe-app-switcher-header:visible').getByLabel('Mail').click();
    await expect(page.getByTestId('message-list-pane')).toBeVisible();
  });

  test('the theme switch moves into the account menu, which opens upward from the foot', async ({
    page,
  }) => {
    const account = page.locator('[data-fe-account]');
    await account.getByRole('button').first().click();

    const themeItem = page.getByTestId('account-menu-theme');
    await expect(themeItem).toBeVisible();
    // The account sits at the bottom of the sidebar. A menu opening downward
    // from there would be cut off by the window edge.
    await expect(themeItem).toBeInViewport({ ratio: 1 });

    const wasDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
    await themeItem.click();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
      .toBe(!wasDark);
  });

  test('the sidebar foot holds only the switcher and the account', async ({ page }) => {
    const sidebar = page.getByTestId('mailbox-sidebar');
    await expect(sidebar.getByTestId('sidebar-storage')).toBeHidden();
    await expect(sidebar.getByRole('button', { name: 'More' })).toBeHidden();
    await expect(
      page.getByRole('navigation', { name: 'Sections' }).getByLabel('Profile'),
    ).toHaveCount(0);

    // What left the foot is still reachable: New folder is the + on the
    // folder list's heading, Profile is in the account menu.
    const newFolder = sidebar.getByTestId('sidebar-new-folder');
    await expect(newFolder).toBeVisible();
    const firstFolder = sidebar.getByTestId('folder-item').first();
    expect((await newFolder.boundingBox()).y).toBeLessThan((await firstFolder.boundingBox()).y);

    await page.locator('[data-fe-account]').getByRole('button').first().click();
    await page.getByTestId('account-menu-profile').click();
    await expect(page).toHaveURL(/\/mailbox\/profile/);
  });

  test('the sidebar lists labels under the folders and can create one', async ({ page }) => {
    const sidebar = page.getByTestId('mailbox-sidebar');
    const labels = sidebar.getByTestId('sidebar-labels');
    const lastFolder = sidebar.getByTestId('folder-item').last();
    await expect(labels).toBeAttached();
    // Polled: folders arrive after the shell, and the heading moves down as
    // they do.
    await expect
      .poll(async () => {
        const label = await sidebar.getByTestId('sidebar-new-label').boundingBox();
        const folder = await lastFolder.boundingBox();
        return label && folder ? label.y - folder.y : -1;
      })
      .toBeGreaterThan(0);

    // The mock account has no labels yet, so the + is the way in.
    await expect(labels.locator('button')).toHaveCount(0);
    await sidebar.getByTestId('sidebar-new-label').click();
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  test('beside the reader, search keeps a band of its own above the list', async ({ page }) => {
    // The list is narrower there, too narrow for a search in its title row.
    await page.evaluate(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    await page.reload();
    const band = page.getByTestId('list-band');
    await expect(band.getByPlaceholder('Search mail')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('list-title-search')).toHaveCount(0);
    await expect(page.getByPlaceholder('Search mail')).toHaveCount(1);
  });

  test('the reader band keeps three actions and leaves the rest to the menu', async ({ page }) => {
    // Three-pane only: that is where the band sits beside the list's actions.
    // In the default layout the reader replaces the list and keeps its bar.
    await page.evaluate(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    await page.reload();
    await expect(page.locator('[data-testid="message-row"]:visible').first()).toBeVisible({
      timeout: 15_000,
    });
    await page.locator('[data-testid="message-row"]:visible').first().click();
    const reader = page.getByTestId('reader-pane');
    await expect(reader.getByTestId('reader-header-reply')).toBeVisible();

    // Reply, Archive, Delete by default. Mark read, Move and Star were level
    // with the list's own actions and crowded the row.
    await expect(reader.getByTestId('reader-header-move')).toHaveCount(0);
    await expect(reader.locator('[data-testid^="reader-header-"]')).toHaveCount(3);

    // Nothing is lost: the menu still has what left the band.
    await reader.locator('[data-action-menu] button').first().click();
    await expect(reader.locator('[data-action-menu]').getByText(/Move to/)).toBeVisible();
  });

  test('a label made in the sidebar can be filtered by, renamed and offered for deletion there', async ({
    page,
  }) => {
    const sidebar = page.getByTestId('mailbox-sidebar');
    const labels = sidebar.getByTestId('sidebar-labels');

    await sidebar.getByTestId('sidebar-new-label').click();
    await page.getByRole('dialog').getByRole('textbox').first().fill('Receipts');
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    const row = labels.locator('li').filter({ hasText: 'Receipts' });
    await expect(row).toHaveCount(1);

    // A click filters the open folder, a second click clears it.
    const filter = row.locator('.fe-sidebar-label');
    await filter.click();
    await expect(filter).toHaveAttribute('aria-pressed', 'true');
    await filter.click();
    await expect(filter).toHaveAttribute('aria-pressed', 'false');

    // Rename from the row's own edit button, without a trip to Settings.
    await row.hover();
    await row.getByLabel('Edit label Receipts').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Edit label')).toBeVisible();
    await dialog.getByRole('textbox').first().fill('Invoices');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(labels.locator('li').filter({ hasText: 'Invoices' })).toHaveCount(1);
    await expect(labels.locator('li').filter({ hasText: 'Receipts' })).toHaveCount(0);

    // Delete is offered from the same dialog and asks before it acts. The
    // mock account has no server-side label registry, so the mailbox keeps
    // its cached list and the row would stay: the removal itself is not
    // something this mock can show.
    const renamed = labels.locator('li').filter({ hasText: 'Invoices' });
    await renamed.hover();
    await renamed.getByLabel('Edit label Invoices').click();
    await page.getByTestId('label-modal-delete').click();
    await expect(page.getByText('Delete the label "Invoices"?')).toBeVisible();
    await expect(page.getByTestId('confirm-dialog-confirm')).toBeVisible();
  });

  test('send and its options button read as one rounded control', async ({ page }) => {
    await page.getByTestId('compose-button').first().click();
    const options = page.getByLabel('Send options');
    await expect(options).toBeVisible();
    const corners = (locator) =>
      locator.evaluate((el) => {
        const s = getComputedStyle(el);
        return {
          left: parseFloat(s.borderTopLeftRadius),
          right: parseFloat(s.borderTopRightRadius),
        };
      });

    // Rounded at the two outer ends, square where the buttons meet. The
    // options button used to be square all round beside a rounded Send.
    const send = await corners(page.locator('.fe-send-split > button').first());
    const opts = await corners(options);
    expect(send.left).toBeGreaterThan(0);
    expect(send.right).toBe(0);
    expect(opts.left).toBe(0);
    expect(opts.right).toBe(send.left);
  });

  test('message rows carry the sender initials', async ({ page }) => {
    const row = page.locator('[data-testid="message-row"]:visible').first();
    await expect(row).toBeVisible();
    await expect(row.locator('.fe-row-avatar')).toHaveText(/^\s*\S{1,2}\s*$/);
  });

  test('a window narrower than the drawer breakpoint keeps the top bar', async ({ page }) => {
    // Below 821px the sidebar is an overlay drawer and the top bar holds the
    // only button that opens it.
    await page.setViewportSize({ width: 800, height: 700 });

    await expect(page.getByTestId('list-band')).toHaveCount(0);
    await expect(page.getByTestId('list-sidebar-toggle')).toHaveCount(0);
    await expect(page.getByLabel('Toggle sidebar')).toBeVisible();
    await expect(page.getByPlaceholder('Search mail')).toHaveCount(1);
  });
});
