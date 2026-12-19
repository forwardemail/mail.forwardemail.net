import { expect, test } from '@playwright/test';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
} from '../fixtures/state-helpers.js';

// The message list's table view: columns the user picks, orders and resizes,
// and a click on a column's header sorts by it, as in Thunderbird.

const MESSAGES = [
  buildMessage(1, {
    subject: 'Banana',
    from: [{ address: 'zoe@example.org', name: 'Zoe' }],
    size: 900,
  }),
  buildMessage(2, {
    subject: 'apple',
    from: [{ address: 'mia@example.org', name: 'Mia' }],
    size: 5_000_000,
    flags: ['\\Seen', '\\Flagged'],
  }),
  buildMessage(3, {
    subject: 'Cherry',
    from: [{ address: 'adam@example.org', name: 'Adam' }],
    size: 40_000,
    has_attachment: true,
  }),
];

const subjects = (page) =>
  page.locator('[data-conversation-row] [data-cell="subject"]').allInnerTexts();
const header = (page) => page.getByTestId('message-table-header');
const columnHeader = (page, id) => header(page).locator(`[data-column="${id}"]`);
const headerOrder = (page) =>
  header(page)
    .locator('[role="columnheader"]')
    .evaluateAll((cells) => cells.map((cell) => cell.getAttribute('data-column')));

async function openTable(page) {
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  await installMailServer(page, { messages: MESSAGES });
  await openMailbox(page, 'Banana');
  await chooseView(page, '[data-list-style="table"]');
  await expect(header(page)).toBeVisible();
}

async function chooseView(page, item) {
  await page.getByTestId('view-menu-toggle').click();
  await page.getByTestId('view-menu').locator(item).click();
  await expect(page.getByTestId('view-menu')).toHaveCount(0);
}

test.describe('table view', () => {
  test.skip(({ isMobile }) => isMobile, 'The table view is for wide screens');

  test('shows the default columns, lined up with the header', async ({ page }) => {
    await openTable(page);
    expect(await headerOrder(page)).toEqual([
      'star',
      'attachment',
      'subject',
      'unread',
      'sender',
      'date',
    ]);
    const first = page.locator('[data-conversation-row]').first();
    for (const id of ['subject', 'sender', 'date']) {
      const head = await columnHeader(page, id).boundingBox();
      const cell = await first.locator(`[data-cell="${id}"]`).boundingBox();
      expect(Math.abs(head.x - cell.x)).toBeLessThan(2);
      expect(Math.abs(head.width - cell.width)).toBeLessThan(2);
    }
    await expect(first.locator('[data-cell="sender"]')).toHaveText('Zoe');
  });

  test('a click on a header sorts by it, a second click reverses it', async ({ page }) => {
    await openTable(page);
    expect(await subjects(page)).toEqual(['Banana', 'apple', 'Cherry']);

    await columnHeader(page, 'subject').locator('[data-sort-button]').click();
    await expect.poll(() => subjects(page)).toEqual(['apple', 'Banana', 'Cherry']);
    await expect(columnHeader(page, 'subject')).toHaveAttribute('aria-sort', 'ascending');
    await expect(columnHeader(page, 'subject').locator('[data-sort-indicator]')).toHaveAttribute(
      'data-sort-indicator',
      'ascending',
    );
    await expect(columnHeader(page, 'date')).toHaveAttribute('aria-sort', 'none');

    await columnHeader(page, 'subject').locator('[data-sort-button]').click();
    await expect.poll(() => subjects(page)).toEqual(['Cherry', 'Banana', 'apple']);
    await expect(columnHeader(page, 'subject')).toHaveAttribute('aria-sort', 'descending');

    await columnHeader(page, 'sender').locator('[data-sort-button]').click();
    await expect.poll(() => subjects(page)).toEqual(['Cherry', 'apple', 'Banana']);

    // Flags sort the flagged ones first.
    await columnHeader(page, 'star').locator('[data-sort-button]').click();
    await expect.poll(async () => (await subjects(page))[0]).toBe('apple');
    await columnHeader(page, 'attachment').locator('[data-sort-button]').click();
    await expect.poll(async () => (await subjects(page))[0]).toBe('Cherry');

    // Dates start newest first, then oldest first; the URL keeps the order.
    await columnHeader(page, 'date').locator('[data-sort-button]').click();
    await expect.poll(() => subjects(page)).toEqual(['Banana', 'apple', 'Cherry']);
    await expect(columnHeader(page, 'date')).toHaveAttribute('aria-sort', 'descending');
    await columnHeader(page, 'date').locator('[data-sort-button]').click();
    await expect.poll(() => subjects(page)).toEqual(['Cherry', 'apple', 'Banana']);
    await expect(columnHeader(page, 'date')).toHaveAttribute('aria-sort', 'ascending');
    await expect.poll(() => page.url()).toContain('sort=oldest');
  });

  test('columns are added, sorted by and removed from the picker', async ({ page }) => {
    await openTable(page);
    await page.getByTestId('column-picker').click();
    const menu = page.getByTestId('column-picker-menu');
    await expect(menu).toBeVisible();
    await menu.locator('[data-picker-column="size"] [role="menuitemcheckbox"]').click();
    await expect(columnHeader(page, 'size')).toBeVisible();
    await expect(
      page.locator('[data-conversation-row]', { hasText: 'apple' }).locator('[data-cell="size"]'),
    ).toHaveText('4.8 MB');

    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await columnHeader(page, 'size').locator('[data-sort-button]').click();
    await expect.poll(() => subjects(page)).toEqual(['apple', 'Cherry', 'Banana']);
    await columnHeader(page, 'size').locator('[data-sort-button]').click();
    await expect.poll(() => subjects(page)).toEqual(['Banana', 'Cherry', 'apple']);

    // The subject column cannot be removed; others can.
    await page.getByTestId('column-picker').click();
    await expect(
      menu.locator('[data-picker-column="subject"] [role="menuitemcheckbox"]'),
    ).toBeDisabled();
    await menu.locator('[data-picker-column="date"] [role="menuitemcheckbox"]').click();
    await expect(columnHeader(page, 'date')).toHaveCount(0);
    await expect(page.locator('[data-cell="date"]')).toHaveCount(0);

    // Kept on reload.
    await page.reload();
    await expect(header(page)).toBeVisible();
    await expect(columnHeader(page, 'size')).toBeVisible();
    await expect(columnHeader(page, 'date')).toHaveCount(0);

    await page.getByTestId('column-picker').click();
    await page.getByTestId('column-picker-reset').click();
    await expect(columnHeader(page, 'date')).toBeVisible();
    await expect(columnHeader(page, 'size')).toHaveCount(0);
  });

  test('columns move by drag, by the picker and from the keyboard', async ({ page }) => {
    await openTable(page);
    await columnHeader(page, 'date').dragTo(columnHeader(page, 'star'), {
      targetPosition: { x: 2, y: 5 },
    });
    await expect
      .poll(() => headerOrder(page))
      .toEqual(['date', 'star', 'attachment', 'subject', 'unread', 'sender']);
    // The rows follow the header.
    const first = page.locator('[data-conversation-row]').first();
    const head = await columnHeader(page, 'date').boundingBox();
    const cell = await first.locator('[data-cell="date"]').boundingBox();
    expect(Math.abs(head.x - cell.x)).toBeLessThan(2);

    await page.getByTestId('column-picker').click();
    await page
      .getByTestId('column-picker-menu')
      .locator('[data-picker-column="date"]')
      .getByRole('button', { name: /Move right/ })
      .click();
    await expect
      .poll(() => headerOrder(page))
      .toEqual(['star', 'date', 'attachment', 'subject', 'unread', 'sender']);
    await page.keyboard.press('Escape');

    await columnHeader(page, 'sender').locator('[data-sort-button]').focus();
    await page.keyboard.press('Alt+Shift+ArrowLeft');
    await expect
      .poll(() => headerOrder(page))
      .toEqual(['star', 'date', 'attachment', 'subject', 'sender', 'unread']);
    await expect(columnHeader(page, 'sender').locator('[data-sort-button]')).toBeFocused();
  });

  test('columns resize from their edge and from the keyboard', async ({ page }) => {
    await openTable(page);
    const sender = columnHeader(page, 'sender');
    const before = (await sender.boundingBox()).width;
    const handle = sender.getByTestId('column-resize');
    const box = await handle.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await sender.boundingBox()).width).toBeGreaterThan(before + 40);
    const cell = page.locator('[data-conversation-row]').first().locator('[data-cell="sender"]');
    expect(
      Math.abs((await cell.boundingBox()).width - (await sender.boundingBox()).width),
    ).toBeLessThan(2);

    const wide = (await sender.boundingBox()).width;
    await handle.focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await sender.boundingBox()).width).toBeLessThan(wide - 20);

    await handle.dblclick();
    await expect
      .poll(async () => Math.round((await sender.boundingBox()).width))
      .toBe(Math.round(before));
  });

  test('the row still stars, checks and opens messages', async ({ page }) => {
    await openTable(page);
    const banana = page.locator('[data-conversation-row]', { hasText: 'Banana' });
    const star = banana.locator('[data-cell="star"] button');
    await expect(star).toHaveAttribute('aria-pressed', 'false');
    await star.click();
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    // Starring is not opening.
    await expect(page.locator('[data-conversation-row]')).toHaveCount(3);

    await banana.locator('[data-slot="checkbox"]').click();
    await expect(banana).toHaveAttribute('aria-selected', 'true');
    await banana.locator('[data-slot="checkbox"]').click();
    await expect(banana).toHaveAttribute('aria-selected', 'false');

    // Back to the list view, and to the table.
    await chooseView(page, '[data-list-style="cards"]');
    await expect(header(page)).toHaveCount(0);
    await expect(page.locator('[data-cell]')).toHaveCount(0);
    await chooseView(page, '[data-list-style="table"]');
    await expect(header(page)).toBeVisible();

    await banana.locator('[data-cell="subject"]').click();
    await expect(page.getByText('Zoe <zoe@example.org>')).toBeVisible();
  });

  test('right-click on a column header sorts, hides and picks columns', async ({ page }) => {
    await openTable(page);
    const menu = page.getByTestId('column-menu');
    await columnHeader(page, 'subject').click({ button: 'right' });
    await expect(menu).toBeVisible();
    await menu.getByText('Sort descending').click();
    await expect(menu).toHaveCount(0);
    await expect.poll(() => subjects(page)).toEqual(['Cherry', 'Banana', 'apple']);
    await columnHeader(page, 'subject').click({ button: 'right' });
    await menu.getByText('Sort ascending').click();
    await expect.poll(() => subjects(page)).toEqual(['apple', 'Banana', 'Cherry']);

    await columnHeader(page, 'sender').click({ button: 'right' });
    await expect(menu.getByTestId('column-menu-hide')).toHaveText('Hide From');
    await menu.getByTestId('column-menu-hide').click();
    await expect(columnHeader(page, 'sender')).toHaveCount(0);
    // The subject cannot be hidden; Escape closes the menu.
    await columnHeader(page, 'subject').click({ button: 'right' });
    await expect(menu.getByTestId('column-menu-hide')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await columnHeader(page, 'date').click({ button: 'right' });
    await menu.getByTestId('column-menu-choose').click();
    await expect(page.getByTestId('column-picker-menu')).toBeVisible();
  });

  test('a column shows any header the user names', async ({ page }) => {
    await openTable(page);
    // (after the mail server's own routes, so this one answers)
    await page.route(/\/v1\/messages\?.*header_fields=/, async (route) => {
      const url = new URL(route.request().url());
      expect(url.searchParams.get('header_fields')).toBe('x-mailer');
      const rows = MESSAGES.map((m, i) => ({
        id: m.id,
        header_fields: { 'x-mailer': `Mailer ${i + 1}` },
      }));
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(rows) });
    });
    await page.getByTestId('column-picker').click();
    const add = page.getByTestId('column-add-header');
    await add.getByRole('textbox').fill('X-Mailer');
    await add.getByRole('button', { name: 'Add' }).click();
    await expect(columnHeader(page, 'h:x-mailer')).toHaveText('X-Mailer');
    await expect(
      page
        .locator('[data-conversation-row]', { hasText: 'apple' })
        .locator('[data-cell="h:x-mailer"]'),
    ).toHaveText('Mailer 2');
    // Not a header name: nothing to add.
    await add.getByRole('textbox').fill('two words');
    await expect(add.getByRole('button', { name: 'Add' })).toBeDisabled();
  });

  test('more columns than fit scroll sideways, the header with the rows', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 800 });
    await page.addInitScript(() =>
      localStorage.setItem(
        'fe:table-columns',
        JSON.stringify([
          'star',
          'subject',
          'sender',
          'recipient',
          'cc',
          'replyTo',
          'date',
          'size',
          'labels',
          'folder',
          'account',
        ]),
      ),
    );
    await openTable(page);
    const wrapper = page.locator('.fe-message-list-wrapper');
    const sizes = await wrapper.evaluate((el) => [el.scrollWidth, el.clientWidth]);
    expect(sizes[0]).toBeGreaterThan(sizes[1]);
    await wrapper.evaluate((el) => (el.scrollLeft = el.scrollWidth));
    const head = await columnHeader(page, 'account').boundingBox();
    const cell = await page
      .locator('[data-conversation-row]')
      .first()
      .locator('[data-cell="account"]')
      .boundingBox();
    expect(Math.abs(head.x - cell.x)).toBeLessThan(2);
    // Each column kept its width instead of being squeezed.
    expect(Math.round((await columnHeader(page, 'sender').boundingBox()).width)).toBe(200);
  });

  test('the reading pane goes below the list, with a handle to resize it', async ({ page }) => {
    await openTable(page);
    await chooseView(page, '[data-reader-pane="below"]');
    const list = page.getByTestId('message-list-pane');
    const reader = page.getByTestId('reader-pane');
    await page.locator('[data-conversation-row]', { hasText: 'Banana' }).click();
    const [l, r] = [await list.boundingBox(), await reader.boundingBox()];
    expect(r.y).toBeGreaterThan(l.y + l.height - 2);
    expect(Math.abs(r.x - l.x)).toBeLessThan(2);
    const handle = page.getByTestId('pane-resizer');
    await expect(handle).toHaveAttribute('aria-orientation', 'horizontal');
    const box = await handle.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 120, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await list.boundingBox()).height).toBeGreaterThan(l.height + 80);
    // Kept on reload; back to the right.
    const grown = (await list.boundingBox()).height;
    await page.reload();
    await expect
      .poll(async () => Math.round((await list.boundingBox()).height))
      .toBe(Math.round(grown));
    await chooseView(page, '[data-reader-pane="right"]');
    await expect(handle).toHaveAttribute('aria-orientation', 'vertical');
  });

  test('the layout in Settings and the View menu are one choice, with a horizontal split', async ({
    page,
  }) => {
    await openTable(page);
    await page.goto('/mailbox/settings#appearance');
    const option = (mode) => page.locator(`[data-layout-option="${mode}"] input`);
    await expect(option('full')).toBeChecked();
    await option('horizontal').check();
    await page.goto('/mailbox');
    await page.locator('[data-conversation-row]', { hasText: 'Banana' }).click();
    const [l, r] = [
      await page.getByTestId('message-list-pane').boundingBox(),
      await page.getByTestId('reader-pane').boundingBox(),
    ];
    expect(r.y).toBeGreaterThan(l.y + l.height - 2);
    await expect(page.getByTestId('pane-resizer')).toHaveAttribute(
      'aria-orientation',
      'horizontal',
    );
    // chosen in the menu, shown in Settings
    await chooseView(page, '[data-reader-pane="right"]');
    await page.goto('/mailbox/settings#appearance');
    await expect(option('classic')).toBeChecked();
  });

  test('a column sorts the whole folder, not only the newest page', async ({ page }) => {
    test.setTimeout(90_000);
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    // 70 messages; the one first from A to Z is on the second page.
    await installMailServer(page, {
      messages: Array.from({ length: 70 }, (_, i) =>
        buildMessage(i + 1, {
          subject: i === 59 ? 'Aardvark (page 2)' : `Zebra ${String(i + 1).padStart(2, '0')}`,
        }),
      ),
    });
    await openMailbox(page, 'Zebra 01');
    await chooseView(page, '[data-list-style="table"]');
    // Scrolled through once, the folder is on this device.
    for (
      let i = 0;
      i < 20 && !(await page.locator('[data-conversation-row]', { hasText: 'Aardvark' }).count());
      i++
    ) {
      await page.locator('[data-conversation-row]').last().scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
    }
    await page.locator('.fe-message-list-wrapper').evaluate((el) => (el.scrollTop = 0));
    await columnHeader(page, 'subject').locator('[data-sort-button]').click();
    await expect
      .poll(async () => (await subjects(page))[0], { timeout: 15_000 })
      .toBe('Aardvark (page 2)');
    await columnHeader(page, 'subject').locator('[data-sort-button]').click();
    await expect.poll(async () => (await subjects(page))[0], { timeout: 15_000 }).toBe('Zebra 70');
  });

  test('the sort order is kept for the next visit', async ({ page }) => {
    await openTable(page);
    await columnHeader(page, 'sender').locator('[data-sort-button]').click();
    await expect.poll(() => subjects(page)).toEqual(['Cherry', 'apple', 'Banana']);
    await page.goto('/mailbox#INBOX');
    await expect(columnHeader(page, 'sender')).toHaveAttribute('aria-sort', 'ascending');
    await expect.poll(() => subjects(page)).toEqual(['Cherry', 'apple', 'Banana']);
    // Back to newest first, and that is kept too.
    await columnHeader(page, 'date').locator('[data-sort-button]').click();
    await expect.poll(() => subjects(page)).toEqual(['Banana', 'apple', 'Cherry']);
    await page.goto('/mailbox#INBOX');
    await expect(columnHeader(page, 'date')).toHaveAttribute('aria-sort', 'descending');
  });

  test('the sort menu sorts by more fields and shows the direction', async ({ page }) => {
    await openTable(page);
    await page.getByRole('button', { name: 'Sort' }).first().click();
    const dropdown = page.locator('[data-sort-dropdown]');
    await dropdown.locator('[data-sort-field="size"]').click();
    await expect.poll(() => subjects(page)).toEqual(['apple', 'Cherry', 'Banana']);
    await expect(columnHeader(page, 'subject')).toHaveAttribute('aria-sort', 'none');
    await page.getByRole('button', { name: 'Sort' }).first().click();
    await expect(
      dropdown.locator('[data-sort-field="size"] [data-sort-indicator]'),
    ).toHaveAttribute('data-sort-indicator', 'descending');
  });
});
