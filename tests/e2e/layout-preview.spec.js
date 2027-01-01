import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
} from '../fixtures/mailbox-helpers.js';

// Settings > Appearance > Layout preview: the desktop look that drops the top
// bar and moves its contents into the panes. On by default on the web and the
// desktop apps.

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

test.describe('Layout preview — default', () => {
  test('a new user gets the desktop look without opting in', async ({ page }) => {
    await navigateToMailbox(page);

    await expect(page.locator('html')).toHaveAttribute('data-layout-preview', '');
    const row = page.locator('[data-testid="message-row"]:visible').first();
    await expect(row.locator('.fe-row-avatar')).toHaveText(/^\s*\S{1,2}\s*$/);
  });
});

test.describe('Layout preview — off', () => {
  test('turning it off restores the classic top bar', async ({ page }) => {
    await page.addInitScript(() => {
      try {
        localStorage.setItem('webmail_layout_preview', 'false');
      } catch {
        // sandboxed email frame
      }
    });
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

  test('the app rail at the right reaches the other sections', async ({ page }) => {
    const rail = page.getByTestId('app-rail');
    const switcher = rail.getByRole('navigation', { name: 'Sections' });
    await expect(switcher.getByLabel('Mail')).toHaveAttribute('aria-current', 'page');

    // At the right edge of the window, past the reader
    const box = await rail.boundingBox();
    const viewport = page.viewportSize();
    expect(Math.round(box.x + box.width)).toBe(viewport.width);

    await switcher.getByLabel('Calendar').click();
    await expect(page).toHaveURL(/\/calendar/);
  });

  test('every other page keeps the two rails where the mailbox has them', async ({ page }) => {
    const rail = page.getByTestId('app-rail');
    const sections = rail.getByRole('navigation', { name: 'Sections' });
    const accounts = page.getByTestId('account-rail');
    const viewport = page.viewportSize();
    const atTheEdges = async () => {
      const right = await rail.boundingBox();
      expect(Math.round(right.x + right.width)).toBe(viewport.width);
      expect(Math.round(right.height)).toBe(viewport.height);
      const left = await accounts.boundingBox();
      expect(Math.round(left.x)).toBe(0);
      expect(Math.round(left.height)).toBe(viewport.height);
      return { left, right };
    };
    const inMail = await atTheEdges();

    // No trip back through the mailbox: Calendar, Contacts, Settings, Profile.
    for (const [label, url, heading] of [
      ['Calendar', /\/calendar/, 'Calendar'],
      ['Contacts', /\/contacts/, 'Contacts'],
      ['Settings', /\/settings/, 'Settings'],
    ]) {
      await sections.getByLabel(label, { exact: true }).click();
      await expect(page).toHaveURL(url);
      await expect(sections.getByLabel(label, { exact: true })).toHaveAttribute(
        'aria-current',
        'page',
      );
      // one pair of rails, in the same place and of the same size
      await expect(rail).toHaveCount(1);
      await expect(accounts).toHaveCount(1);
      expect(await atTheEdges()).toEqual(inMail);
      // and the page sits between them, not under them
      const header = page.locator('[data-fe-page-header]:visible');
      await expect(header.getByRole('heading', { name: heading })).toBeVisible();
      const box = await header.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(inMail.left.x + inMail.left.width);
      expect(box.x + box.width).toBeLessThanOrEqual(inMail.right.x + 1);
      // the sections are always in reach, so the header has no back arrow
      await expect(header.getByRole('button', { name: 'Back' })).toBeHidden();

      // The account menu opens over the page. On Calendar the "Today" bar
      // lay over it.
      await accounts.getByTestId('account-rail-avatar').first().click({ button: 'right' });
      const menu = page.getByTestId('account-rail-menu');
      await expect(menu).toBeVisible();
      const covered = await menu.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const points = [
          [r.left + 4, r.top + 4],
          [r.right - 4, r.top + 4],
          [r.left + 4, r.bottom - 4],
          [r.right - 4, r.bottom - 4],
          [r.left + r.width / 2, r.top + r.height / 2],
        ];
        return points.filter(([x, y]) => !el.contains(document.elementFromPoint(x, y))).length;
      });
      expect(covered).toBe(0);
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
    }

    // A click on the current account, from any of those pages, goes to its inbox.
    await expect(accounts.getByTestId('account-rail-avatar').first()).toHaveAttribute(
      'aria-label',
      /Open inbox/,
    );
    await accounts.getByTestId('account-rail-avatar').first().click();
    await expect(page).toHaveURL(/\/mailbox(#|$)/);
    await expect(page.getByTestId('message-list-pane')).toBeVisible();
    await expect(rail).toHaveCount(1);
    // (in the mailbox the same click opens the account's menu)
    await accounts.getByTestId('account-rail-avatar').first().click();
    await expect(page.getByTestId('account-rail-menu')).toBeVisible();
  });

  test('a notice stands beside the app rail, not over its buttons', async ({ page }) => {
    // (the assistant is off: the rail holds the corner all the same)
    await page.locator('[data-testid="message-row"]:visible').first().click();
    await page.keyboard.press('e');
    const notice = page.getByTestId('toast').last();
    await expect(notice).toBeVisible();
    const rail = await page.getByTestId('app-rail').boundingBox();
    // (a notice can be replaced by the next one between two looks at it)
    await expect(async () => {
      const box = await notice.boundingBox();
      expect(box).not.toBeNull();
      expect(box.x + box.width).toBeLessThanOrEqual(rail.x);
    }).toPass({ timeout: 5000 });
  });

  test('the theme switch sits at the foot of the app rail', async ({ page }) => {
    const theme = page.getByTestId('app-rail-theme');
    await expect(theme).toBeInViewport({ ratio: 1 });

    const wasDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
    await theme.click();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
      .toBe(!wasDark);
  });

  test('the sidebar has no foot: accounts and sections moved to the rails', async ({ page }) => {
    const sidebar = page.getByTestId('mailbox-sidebar');
    await expect(sidebar.getByTestId('sidebar-storage')).toBeHidden();
    await expect(sidebar.getByRole('button', { name: 'More' })).toBeHidden();
    await expect(sidebar.getByRole('navigation', { name: 'Sections' })).toHaveCount(0);
    await expect(sidebar.locator('[data-fe-account]')).toBeHidden();
    await expect(sidebar.getByTestId('sidebar-account')).toContainText('test@example.com');

    // New folder is the + on the folder list's heading.
    const newFolder = sidebar.getByTestId('sidebar-new-folder');
    await expect(newFolder).toBeVisible();
    const firstFolder = sidebar.getByTestId('folder-item').first();
    expect((await newFolder.boundingBox()).y).toBeLessThan((await firstFolder.boundingBox()).y);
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

  test('the reader band shows the actions that fit on one line and leaves the rest to the menu', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    // Three-pane only: that is where the band sits beside the list's actions.
    // In the default layout the reader replaces the list and keeps its bar.
    await page.evaluate(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    const open = async () => {
      await page.reload();
      await expect(page.locator('[data-testid="message-row"]:visible').first()).toBeVisible({
        timeout: 15_000,
      });
      await page.locator('[data-testid="message-row"]:visible').first().click();
      await expect(
        page.getByTestId('reader-pane').getByTestId('reader-header-reply'),
      ).toBeVisible();
    };
    const reader = page.getByTestId('reader-pane');
    const actions = reader.locator('[data-testid^="reader-header-"]');
    // how far apart the middles of the row's items are: a second line is 30px or more
    const spread = () =>
      reader.locator('.fe-reader-actions > *').evaluateAll((els) => {
        const middles = els
          .map((el) => el.getBoundingClientRect())
          .filter((r) => r.width > 0)
          .map((r) => (r.top + r.bottom) / 2);
        return Math.max(...middles) - Math.min(...middles);
      });

    // A wide window has room for every action, those of the menu too (it used
    // to stop at three, then at the six chosen by default, in Sent at two).
    await page.setViewportSize({ width: 1900, height: 900 });
    await open();
    await expect.poll(() => actions.count()).toBeGreaterThanOrEqual(13);
    const wide = await actions.count();
    await expect(reader.getByTestId('reader-header-move')).toBeVisible();
    await expect(reader.getByTestId('reader-header-forward')).toBeVisible();
    await expect(reader.getByTestId('reader-header-reportSpam')).toBeVisible();
    expect(await spread()).toBeLessThan(10);

    // A narrow one shows fewer, still on one line.
    await page.setViewportSize({ width: 1000, height: 900 });
    await open();
    await expect.poll(() => actions.count()).toBeLessThan(wide);
    expect(await actions.count()).toBeGreaterThanOrEqual(1);
    await expect(reader.getByTestId('reader-header-reply')).toBeVisible();
    expect(await spread()).toBeLessThan(10);

    // Nothing is lost: the menu has what left the band.
    // (the menu is drawn over the page, outside the reader, so nothing clips it)
    const more = reader.getByRole('button', { name: 'Message actions' });
    const menu = page.locator('[role="menu"][data-action-menu]');
    await more.click();
    await expect(menu.getByText(/Move to/)).toBeVisible();
    await expect(menu.getByText('Report spam')).toBeVisible();
    await expect(menu.getByText('Delete', { exact: true })).toBeVisible();

    // It closes and opens again as often as asked.
    for (let i = 0; i < 2; i++) {
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await more.click();
      await expect(menu).toBeVisible();
    }
    // A press outside closes it too.
    await page.mouse.click(5, 5);
    await expect(menu).toHaveCount(0);
    await expect(more).toBeVisible();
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

test.describe('Layout preview — account rail', () => {
  test.beforeEach(async ({ page }) => {
    await enablePreview(page);
    await page.addInitScript(() => {
      try {
        localStorage.setItem(
          'webmail_accounts',
          JSON.stringify([
            { email: 'test@example.com', aliasAuth: 'test@example.com:mock-password' },
            { email: 'team@acme.test', aliasAuth: 'team@acme.test:mock-password' },
            { email: 'personal@example.org', aliasAuth: 'personal@example.org:mock-password' },
          ]),
        );
        localStorage.setItem('webmail_profile_name_team@acme.test', 'Acme Support');
      } catch {
        // sandboxed email frame
      }
    });
    await navigateToMailbox(page);
  });

  test('Ctrl+Alt with a number, Down and Up switch accounts, and the avatars say so', async ({
    page,
  }) => {
    const avatars = page.getByTestId('account-rail').getByTestId('account-rail-avatar');
    const current = (i) => expect(avatars.nth(i)).toHaveAttribute('aria-current', 'true');
    await expect(avatars.nth(0)).toHaveAttribute(
      'data-tooltip',
      /^test@example\.com .*\((Ctrl\+Alt\+1|⌥⌘1)\)$/,
    );
    // (keys go to the page, not to a field that would keep them)
    await page.evaluate(() => document.activeElement?.blur?.());

    await page.keyboard.press('Control+Alt+2');
    await current(1);
    await page.keyboard.press('Control+Alt+ArrowDown');
    await current(2);
    // past the last account, round to the first
    await page.keyboard.press('Control+Alt+ArrowDown');
    await current(0);
    await page.keyboard.press('Control+Alt+ArrowUp');
    await current(2);
  });

  test('a click on another account from Settings switches and stays on Settings', async ({
    page,
  }) => {
    await page.getByRole('navigation', { name: 'Sections' }).getByLabel('Settings').click();
    await expect(page).toHaveURL(/\/settings/);
    const avatars = page.getByTestId('account-rail').getByTestId('account-rail-avatar');
    await expect(avatars).toHaveCount(3);
    await expect(avatars.nth(0)).toHaveAttribute('aria-current', 'true');

    await avatars.nth(1).click();

    await expect(avatars.nth(1)).toHaveAttribute('aria-current', 'true');
    await expect(page).toHaveURL(/\/mailbox\/settings/);
    const header = page.locator('[data-fe-page-header]:visible');
    await expect(header).toContainText('team@acme.test');
    // and from there to that account's mail
    await page.getByRole('navigation', { name: 'Sections' }).getByLabel('Mail').click();
    await expect(page.getByTestId('sidebar-account')).toContainText('team@acme.test', {
      timeout: 15_000,
    });
  });

  test('the account keys work from Settings too', async ({ page }) => {
    await page.getByRole('navigation', { name: 'Sections' }).getByLabel('Settings').click();
    await expect(page).toHaveURL(/\/settings/);
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('Control+Alt+3');
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            sessionStorage.getItem('webmail_active_account') ||
            localStorage.getItem('webmail_active_account'),
        ),
      )
      .toBe('personal@example.org');
  });

  test('lists every account, marks the current one, and ends with +', async ({ page }) => {
    const rail = page.getByTestId('account-rail');
    const avatars = rail.getByTestId('account-rail-avatar');
    await expect(avatars).toHaveCount(3);
    await expect(avatars.nth(0)).toHaveAttribute('data-account', 'test@example.com');
    await expect(avatars.nth(0)).toHaveAttribute('aria-current', 'true');
    await expect(avatars.nth(1)).not.toHaveAttribute('aria-current', 'true');
    // An account's profile name gives its initials; without one they come
    // from the address before the @, never from its domain
    await expect(avatars.nth(1)).toHaveText('AS');
    await expect(avatars.nth(2)).toHaveText('PE');

    // At the window's left edge, with + under the last account
    expect(Math.round((await rail.boundingBox()).x)).toBe(0);
    const add = rail.getByTestId('account-rail-add');
    expect((await add.boundingBox()).y).toBeGreaterThan((await avatars.nth(2).boundingBox()).y);

    await add.click();
    await expect(page).toHaveURL(/add_account=true/);
  });

  test('the current account opens its menu, with Profile and Sign out', async ({ page }) => {
    await page.getByTestId('account-rail-avatar').first().click();
    const menu = page.getByTestId('account-rail-menu');
    await expect(menu).toBeVisible();
    await expect(menu).toContainText('test@example.com');
    await expect(menu.getByTestId('account-rail-sign-out')).toBeVisible();

    // Escape closes it without doing anything
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);

    await page.getByTestId('account-rail-avatar').first().click();
    await menu.getByRole('menuitem', { name: 'Profile' }).click();
    await expect(page).toHaveURL(/\/mailbox\/profile/);
  });

  test('another account offers to switch, move and colour, but no sign out: that acts on the current one', async ({
    page,
  }) => {
    await page.getByTestId('account-rail-avatar').nth(1).click({ button: 'right' });
    const menu = page.getByTestId('account-rail-menu');
    await expect(menu).toContainText('team@acme.test');
    await expect(menu.getByRole('menuitem').first()).toHaveText('Switch to this account');
    await expect(menu.getByTestId('account-colors')).toBeVisible();
    await expect(menu.getByTestId('account-rail-sign-out')).toHaveCount(0);
  });

  test('closing the sidebar closes the account rail with it; the app rail stays', async ({
    page,
  }) => {
    await page.getByTestId('list-sidebar-toggle').click();
    await expect(page.getByTestId('account-rail')).toHaveCount(0);
    await expect(page.getByTestId('app-rail')).toBeVisible();

    await page.getByTestId('list-sidebar-toggle').click();
    await expect(page.getByTestId('account-rail')).toBeVisible();
  });
});
