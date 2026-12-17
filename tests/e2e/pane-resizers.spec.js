import { expect, test } from '@playwright/test';
import { isMobileProject, setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
} from '../fixtures/state-helpers.js';

// The handles that resize the sidebar and the list beside the reader: always
// drawn, wide enough to take hold of, and never the cause of a sideways
// scroll, in the desktop look and in the classic one.

const useSettings = (page, { preview, layout }) =>
  page.addInitScript(
    ([previewOn, mode]) => {
      try {
        localStorage.setItem('webmail_layout_preview', previewOn);
        localStorage.setItem('webmail_layout_mode', mode);
        localStorage.setItem('webmail_layout_mode_test@example.com', mode);
      } catch {
        // sandboxed frame
      }
    },
    [String(preview), layout],
  );

// The grip a handle draws (its ::after): where it is and whether it shows.
const grip = (handle) =>
  handle.evaluate((el) => {
    const style = getComputedStyle(el, '::after');
    return {
      opacity: Number(style.opacity),
      width: parseFloat(style.width),
      height: parseFloat(style.height),
      shown:
        style.content !== 'none' &&
        style.display !== 'none' &&
        // (painted, not a see-through pointer target)
        style.backgroundImage !== 'none',
    };
  });

const drag = async (page, handle, by) => {
  const box = await handle.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + by, y, { steps: 5 });
  await page.mouse.up();
};

for (const preview of [true, false]) {
  test.describe(`Pane resize handles, ${preview ? 'desktop look' : 'classic look'}`, () => {
    test.beforeEach(async ({ page }, testInfo) => {
      test.skip(isMobileProject(testInfo), 'Desktop layout');
      await page.setViewportSize({ width: 1400, height: 800 });
      await setupAuthenticatedMailbox(page);
      await installMockSocket(page);
      await installMailServer(page, {
        messages: Array.from({ length: 12 }, (_, i) => buildMessage(i + 1)),
      });
      await useSettings(page, { preview, layout: 'classic' });
      await openMailbox(page, 'Message 0001');
    });

    test('the sidebar handle always shows, is easy to take hold of, and resizes', async ({
      page,
    }) => {
      const sidebar = page.getByTestId('mailbox-sidebar');
      const handle = page.locator('.fe-sidebar-resizer');
      await expect(handle).toBeVisible();

      // drawn without the pointer anywhere near it
      await page.mouse.move(700, 400);
      const drawn = await grip(handle);
      expect(drawn.shown).toBe(true);
      expect(drawn.opacity).toBeGreaterThan(0.9);
      expect(drawn.width).toBeGreaterThanOrEqual(8);

      // at least 12px to take hold of, centred on the sidebar's right edge
      // with its grip in the middle of it (it sat to one side of the line)
      const box = await handle.boundingBox();
      const side = await sidebar.boundingBox();
      expect(box.width).toBeGreaterThanOrEqual(12);
      expect(Math.abs(box.x + box.width / 2 - (side.x + side.width))).toBeLessThanOrEqual(1);
      expect(box.height).toBeGreaterThan(side.height - 2);
      const gripOffset = await handle.evaluate((el) => {
        const style = getComputedStyle(el, '::after');
        const middle =
          new DOMMatrix(style.transform).e + parseFloat(style.left) + parseFloat(style.width) / 2;
        return Math.abs(middle - el.getBoundingClientRect().width / 2);
      });
      expect(gripOffset).toBeLessThanOrEqual(1);
      // it says it can be dragged, in the desktop app too (where buttons keep the arrow)
      expect(await handle.evaluate((el) => getComputedStyle(el).cursor)).toBe('col-resize');
      await page.evaluate(() => document.documentElement.setAttribute('data-fe-shell', 'desktop'));
      expect(await handle.evaluate((el) => getComputedStyle(el).cursor)).toBe('col-resize');
      expect(
        await page.locator('.fe-vertical-resizer').evaluate((el) => getComputedStyle(el).cursor),
      ).toBe('col-resize');
      await page.evaluate(() => document.documentElement.removeAttribute('data-fe-shell'));

      await drag(page, handle, 80);
      const wider = (await sidebar.boundingBox()).width;
      expect(Math.abs(wider - (side.width + 80))).toBeLessThanOrEqual(2);

      // and from the keyboard
      await handle.focus();
      await page.keyboard.press('ArrowLeft');
      expect(Math.abs((await sidebar.boundingBox()).width - (wider - 20))).toBeLessThanOrEqual(2);
    });

    test('the sidebar never scrolls sideways, at any width it can be given', async ({ page }) => {
      const sidebar = page.getByTestId('mailbox-sidebar');
      const handle = page.locator('.fe-sidebar-resizer');
      const sideways = () =>
        sidebar.evaluate((el) => {
          el.scrollLeft = 50;
          const moved = el.scrollLeft;
          el.scrollLeft = 0;
          return moved;
        });
      expect(await sideways()).toBe(0);
      await drag(page, handle, -200);
      expect(await sideways()).toBe(0);
      await drag(page, handle, 400);
      expect(await sideways()).toBe(0);
    });

    test('the handle between the list and the reader always shows and resizes', async ({
      page,
    }) => {
      const list = page.locator('.fe-messages');
      const handle = page.locator('.fe-vertical-resizer');
      await expect(handle).toBeVisible();

      await page.mouse.move(40, 400);
      const drawn = await grip(handle);
      expect(drawn.shown).toBe(true);
      expect(drawn.opacity).toBeGreaterThan(0.9);
      expect(drawn.width).toBeGreaterThanOrEqual(8);
      expect(drawn.height).toBeGreaterThanOrEqual(20);

      // taken hold of 4px to the side of its middle, as a hand does
      const start = (await list.boundingBox()).width;
      const box = await handle.boundingBox();
      const x = box.x + box.width / 2 + 4;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 120, y, { steps: 5 });
      await page.mouse.up();
      expect((await list.boundingBox()).width).toBeGreaterThan(start + 80);
    });
  });
}

test.describe('Narrow window under the macOS overlay title bar', () => {
  test('the top bar and the list header start at the left edge, under the traffic lights', async ({
    page,
  }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'Desktop layout');
    await page.setViewportSize({ width: 760, height: 700 });
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    await installMailServer(page, {
      messages: Array.from({ length: 3 }, (_, i) => buildMessage(i + 1)),
    });
    await useSettings(page, { preview: true, layout: 'full' });
    await openMailbox(page, 'Message 0001');
    // (what utils/titlebar.ts sets once macOS has given the window the style)
    await page.evaluate(() =>
      document.documentElement.toggleAttribute('data-titlebar-overlay', true),
    );

    const menu = await page.getByLabel('Toggle sidebar').boundingBox();
    const toolbar = await page.locator('.fe-list-toolbar').boundingBox();
    const first = await page
      .locator('.fe-list-toolbar')
      .locator('button:visible')
      .first()
      .boundingBox();
    const row = await page.locator('[data-testid="message-row"]:visible').first().boundingBox();

    // the menu button is clear of the traffic lights' strip, not beside them
    expect(menu.y).toBeGreaterThanOrEqual(28);
    expect(menu.x).toBeLessThanOrEqual(24);
    // the list header is not pushed right for lights that are not on its row
    expect(toolbar.x).toBe(0);
    expect(first.x).toBeLessThanOrEqual(24);
    expect(Math.abs(first.x - menu.x)).toBeLessThanOrEqual(12);
    expect(row.x).toBeLessThanOrEqual(24);
  });
});
