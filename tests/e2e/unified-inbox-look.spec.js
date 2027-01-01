import { expect, test } from '@playwright/test';
import { buildMessage, row } from '../fixtures/state-helpers.js';
import { account, panel, signIn } from '../fixtures/unified-helpers.js';

// All inboxes is the mailbox's own list. A row there is the size of a row
// in a single mailbox and its parts start at the same place, in every list
// style, light and dark, on a desktop and on a phone. Measured in pixels
// with the same window, first in All inboxes and then in the account's inbox.

const ALEX = account('alex@example.com');
const SUPPORT = account('support@example.org');
// The same message is the first row of both lists.
const ALEX_MAIL = [1, 3, 5].map((n) =>
  buildMessage(n, { id: `alex-${n}`, subject: `Alex ${n}`, unread: n === 1 }),
);
const SUPPORT_MAIL = [2, 4, 6].map((n) =>
  buildMessage(n, { id: `support-${n}`, subject: `Support ${n}`, unread: n === 2 }),
);

const LIST = '[data-testid="message-list-pane"]';
// The boxes of the first row ("Alex 1") and its parts, and of the list's
// toolbar and (table) header cells, relative to the list pane.
const measure = (page) =>
  page.evaluate((listSelector) => {
    const pane = document.querySelector(listSelector);
    const origin = pane.getBoundingClientRect();
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        x: Math.round((r.x - origin.x) * 2) / 2,
        y: Math.round((r.y - origin.y) * 2) / 2,
        width: Math.round(r.width * 2) / 2,
        height: Math.round(r.height * 2) / 2,
      };
    };
    const first = pane.querySelector('[data-testid="message-row"]');
    // The innermost element whose text is `text` (a search mark may wrap it).
    const textEl = (text) =>
      [...first.querySelectorAll('*')].filter((el) => el.textContent.trim() === text).pop() || null;
    const style = (el) => {
      if (!el) return { font: 'missing', color: 'missing' };
      const s = getComputedStyle(el);
      return {
        font: `${s.fontWeight} ${s.fontSize}/${s.lineHeight} ${s.fontFamily}`,
        color: s.color,
      };
    };
    const all = [...pane.querySelectorAll('[data-testid="message-row"]')];
    const cells = Object.fromEntries(
      [...first.querySelectorAll('[data-cell]')].map((el) => [el.dataset.cell, box(el)]),
    );
    const headers = Object.fromEntries(
      [...pane.querySelectorAll('[data-testid="message-table-header"] [data-column]')].map((el) => [
        el.dataset.column,
        box(el),
      ]),
    );
    return {
      row: box(first),
      rowHeights: [
        ...new Set(all.map((r) => Math.round(r.getBoundingClientRect().height * 2) / 2)),
      ],
      rowPitch:
        all.length > 1
          ? Math.round((all[1].getBoundingClientRect().y - all[0].getBoundingClientRect().y) * 2) /
            2
          : 0,
      checkbox: box(first.querySelector('[data-slot="checkbox"]')),
      avatar: box(first.querySelector('.fe-row-avatar')),
      sender: {
        x: box(textEl('Sender 1'))?.x,
        y: box(textEl('Sender 1'))?.y,
        ...style(textEl('Sender 1')),
      },
      subject: {
        x: box(textEl('Alex 1'))?.x,
        y: box(textEl('Alex 1'))?.y,
        ...style(textEl('Alex 1')),
      },
      dateRight: (() => {
        // (with its year from 2027 on)
        const el = textEl('Oct 1') || textEl('Oct 1, 2026');
        return el ? box(el).x + box(el).width : null;
      })(),
      toolbar: box(pane.querySelector('.fe-list-toolbar')),
      toolbarButtons: [...pane.querySelectorAll('.fe-list-toolbar .fe-list-actions > *')].map(
        (el) => box(el),
      ),
      background: getComputedStyle(first).backgroundColor,
      cells,
      headers,
      tableHeader: box(pane.querySelector('[data-testid="message-table-header"]')),
    };
  }, LIST);

async function open(page, { style, theme }) {
  await page.addInitScript(
    ([listStyle, themeName]) => {
      if (listStyle === 'table') localStorage.setItem('fe:list-view', 'table');
      localStorage.setItem('fe:card-view', String(listStyle === 'cards'));
      localStorage.setItem('webmail_theme', themeName);
    },
    [style, theme],
  );
  await page.emulateMedia({ colorScheme: theme });
  await signIn(page, [
    { account: ALEX, messages: ALEX_MAIL },
    { account: SUPPORT, messages: SUPPORT_MAIL },
  ]);
  await page.goto('/');
  await page.goto('/mailbox#INBOX');
  await expect(row(page, 'Alex 1')).toBeVisible({ timeout: 15_000 });
}

test.describe('All inboxes looks like any mailbox', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop; the phone is measured below');

  for (const theme of ['light', 'dark']) {
    for (const style of ['lines', 'cards', 'table']) {
      test(`${style}, ${theme}: rows and columns are where they are in a single mailbox`, async ({
        page,
      }) => {
        test.setTimeout(60_000);
        await open(page, { style, theme });
        expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(
          theme === 'dark',
        );
        await page.getByTestId('account-rail-unified').click();
        await expect(panel(page).getByTestId('message-row')).toHaveCount(6, { timeout: 15_000 });
        if (style === 'table') {
          await expect(
            panel(page).locator('[data-testid="message-table-header"] [data-column="account"]'),
          ).toBeVisible();
        }
        const unified = await measure(page);

        // The same window, the account's own inbox.
        await page.getByTestId('unified-close').click();
        await expect(panel(page)).toHaveCount(0);
        await expect(page.locator(`${LIST} [data-testid="message-row"]`)).toHaveCount(3);
        const single = await measure(page);

        // One row height, the same as in a mailbox, and rows as far apart.
        expect(unified.rowHeights).toHaveLength(1);
        expect(unified.rowHeights).toEqual(single.rowHeights);
        expect(unified.row).toEqual(single.row);
        expect(unified.checkbox).toEqual(single.checkbox);
        expect(unified.avatar).toEqual(single.avatar);
        // The toolbar and its buttons do not move or change size.
        expect(unified.toolbar).toEqual(single.toolbar);
        expect(unified.toolbarButtons.slice(0, 4)).toEqual(single.toolbarButtons.slice(0, 4));
        // Same font, weight, size and colour for the sender and the subject,
        // starting at the same place.
        expect(unified.sender).toEqual(single.sender);
        expect(unified.subject).toEqual(single.subject);
        expect(unified.dateRight).toEqual(single.dateRight);
        expect(unified.background).toEqual(single.background);
        if (style === 'table') {
          // One set of columns for both: every column and header cell is
          // the same width at the same place.
          expect(Object.keys(unified.cells)).toContain('account');
          expect(unified.cells).toEqual(single.cells);
          expect(unified.headers).toEqual(single.headers);
          expect(unified.tableHeader).toEqual(single.tableHeader);
          for (const id of Object.keys(unified.headers)) {
            expect(unified.cells[id].x).toBe(unified.headers[id].x);
            expect(unified.cells[id].width).toBe(unified.headers[id].width);
          }
        } else {
          expect(unified.rowPitch).toBe(single.rowPitch);
        }
      });
    }
  }

  test('a column resized or a sort chosen in one list is the same in the other', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await open(page, { style: 'table', theme: 'light' });
    await page.getByTestId('account-rail-unified').click();
    await expect(panel(page).getByTestId('message-row')).toHaveCount(6, { timeout: 15_000 });
    const header = page.getByTestId('message-table-header');
    const widthOf = async (id) =>
      (await header.locator(`[data-column="${id}"]`).boundingBox()).width;

    // Widen the sender column from the keyboard, in All inboxes.
    const before = await widthOf('sender');
    const handle = header.locator('[data-column="sender"] .fe-col-resize');
    await handle.focus();
    for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowRight');
    await expect.poll(() => widthOf('sender')).toBeGreaterThan(before);
    const widened = await widthOf('sender');
    // Sorted by subject, descending.
    await header.locator('[data-column="subject"] [data-sort-button]').click();
    await header.locator('[data-column="subject"] [data-sort-button]').click();
    await expect(header.locator('[data-column="subject"]')).toHaveAttribute(
      'aria-sort',
      'descending',
    );

    // The account's own inbox: the same width, the same sort and its arrow.
    await page.getByTestId('unified-close').click();
    await expect(panel(page)).toHaveCount(0);
    expect(await widthOf('sender')).toBe(widened);
    await expect(header.locator('[data-column="subject"]')).toHaveAttribute(
      'aria-sort',
      'descending',
    );
    await expect
      .poll(async () =>
        (await page.locator(`${LIST} [data-cell="subject"]`).allTextContents()).map((t) =>
          t.trim(),
        ),
      )
      .toEqual(['Alex 5', 'Alex 3', 'Alex 1']);
    // And changed there, it is changed in All inboxes.
    await header.locator('[data-column="date"] [data-sort-button]').click();
    await page.getByTestId('account-rail-unified').click();
    await expect(panel(page).getByTestId('message-row')).toHaveCount(6, { timeout: 15_000 });
    await expect(header.locator('[data-column="date"]')).toHaveAttribute('aria-sort', /ending/);
    expect(await widthOf('sender')).toBe(widened);
  });
});

test.describe('All inboxes looks like any mailbox on a phone', () => {
  test.skip(({ isMobile }) => !isMobile, 'Phone layout');

  for (const theme of ['light', 'dark']) {
    test(`${theme}: rows are the size and shape of a mailbox's rows`, async ({ page }) => {
      test.setTimeout(60_000);
      await open(page, { style: 'cards', theme });
      await page.getByLabel('Toggle sidebar').click();
      await page
        .getByTestId('mailbox-sidebar')
        .locator('[data-fe-account] > button')
        .first()
        .click();
      await page.getByTestId('account-menu-unified').click();
      await expect(panel(page).getByTestId('message-row')).toHaveCount(6, { timeout: 15_000 });
      const unified = await measure(page);
      await page.getByTestId('unified-close').tap();
      await expect(panel(page)).toHaveCount(0);
      await expect(page.locator(`${LIST} [data-testid="message-row"]`)).toHaveCount(3);
      const single = await measure(page);

      expect(unified.rowHeights).toEqual(single.rowHeights);
      expect(unified.row).toEqual(single.row);
      expect(unified.rowPitch).toBe(single.rowPitch);
      expect(unified.sender).toEqual(single.sender);
      expect(unified.subject).toEqual(single.subject);
      expect(unified.dateRight).toEqual(single.dateRight);
      expect(unified.toolbar).toEqual(single.toolbar);
      expect(unified.background).toEqual(single.background);
    });
  }
});
