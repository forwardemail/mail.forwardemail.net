import { expect, test } from '@playwright/test';
import {
  isMobileProject,
  navigateToMailbox,
  setupAuthenticatedMailbox,
} from '../fixtures/mailbox-helpers.js';
import { buildMessage, installMailServer } from '../fixtures/state-helpers.js';

// Swipe a row to archive or delete it, pull the list to refresh, and swipe
// in an open message to the next one. These were set by the phone width
// alone, so a tablet, or a phone turned sideways, had none of them. And a
// sideways drag on a row was left to the browser, which Chrome took for a
// swipe back to the page before.

const touchDevice = (width, height) => ({
  viewport: { width, height },
  hasTouch: true,
  isMobile: true,
});

// A real touch, through Chromium's input pipeline, from one point to another.
async function drag(page, from, to, { steps = 12, rest = false } = {}) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, points) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
  await send('touchStart', [from]);
  for (let i = 1; i <= steps; i += 1) {
    await send('touchMove', [
      {
        x: from.x + ((to.x - from.x) * i) / steps,
        y: from.y + ((to.y - from.y) * i) / steps,
      },
    ]);
  }
  // A finger let go of in motion starts a fling, and a tap soon after only
  // stops that fling, with no click. One that rests first starts none.
  if (rest) {
    await page.waitForTimeout(100);
    await send('touchMove', [to]);
  }
  await send('touchEnd', []);
  await cdp.detach();
}

/** A sideways swipe across the middle of an element. */
async function swipeAcross(page, locator, direction, options) {
  const box = await locator.boundingBox();
  const y = box.y + box.height / 2;
  const start = box.x + box.width * (direction === 'right' ? 0.35 : 0.65);
  const end = start + (direction === 'right' ? 220 : -220);
  await drag(page, { x: start, y }, { x: end, y }, options);
}

const rowFor = (page, subject) =>
  page.locator('[data-conversation-row]').filter({ hasText: subject });

const mutation = (page, id) =>
  page.waitForRequest(
    (request) => request.method() !== 'GET' && request.url().includes(`/v1/messages/${id}`),
  );

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Sets its own touch devices');
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await setupAuthenticatedMailbox(page);
  await navigateToMailbox(page);
  await expect(page.locator('[data-conversation-row]').first()).toBeVisible();
});

for (const [name, width, height] of [
  ['tablet in portrait', 820, 1180],
  ['tablet in landscape', 1180, 820],
  ['phone turned sideways', 915, 412],
]) {
  test.describe(name, () => {
    test.use(touchDevice(width, height));

    test('swiping a row right archives it', async ({ page }) => {
      const row = rowFor(page, 'Welcome to Webmail');
      const archived = mutation(page, 'msg-1');
      await swipeAcross(page, row, 'right');

      expect((await archived).postDataJSON()).toMatchObject({ folder: 'Archive' });
      await expect(row).toHaveCount(0);
      expect(new URL(page.url()).pathname).toBe('/mailbox');
    });

    test('swiping a row left deletes it', async ({ page }) => {
      const row = rowFor(page, 'Your calendar invite');
      const deleted = mutation(page, 'msg-2');
      await swipeAcross(page, row, 'left');

      await deleted;
      await expect(row).toHaveCount(0);
    });

    test('holding a row opens no menu meant for a mouse', async ({ page }) => {
      const row = rowFor(page, 'Welcome to Webmail');
      const { x, y, width, height } = await row.boundingBox();
      const point = { x: x + width / 2, y: y + height / 2 };
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await page.waitForTimeout(1200);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await row.dispatchEvent('contextmenu', { pointerType: 'touch' });
      await page.waitForTimeout(300);
      await expect(page.getByRole('menu')).toHaveCount(0);

      // A mouse beside the tablet still has it.
      if (width > 640)
        await row.evaluate((el) =>
          el.dispatchEvent(
            new PointerEvent('contextmenu', { bubbles: true, pointerType: 'mouse' }),
          ),
        );
      if (width > 640) await expect(page.getByRole('menu')).toBeVisible();
    });

    test('pulling the list down refreshes it', async ({ page }) => {
      const list = await page.locator('.fe-message-list-wrapper').boundingBox();
      const x = list.x + list.width / 2;
      await drag(page, { x, y: list.y + 20 }, { x, y: list.y + 320 }, { steps: 20 });

      await expect(page.getByText('Inbox refreshed')).toBeVisible();
    });
  });
}

for (const [name, width, height] of [
  ['tablet in portrait', 820, 1180],
  ['tablet in landscape', 1180, 820],
]) {
  test.describe(`${name}, reading`, () => {
    test.use(touchDevice(width, height));

    /** Opens a message and swipes across the reader, level with its subject. */
    async function openAndSwipe(page, subject, direction) {
      await rowFor(page, subject).tap();
      const reader = page.getByTestId('reader-pane');
      const heading = reader.getByText(subject, { exact: true }).first();
      await expect(heading).toBeVisible();
      // (the reader slides in where it covers the whole screen)
      await reader.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
      const pane = await reader.boundingBox();
      const y = (await heading.boundingBox()).y + 8;
      const [from, to] = direction === 'left' ? [0.8, 0.2] : [0.2, 0.8];
      await drag(page, { x: pane.x + pane.width * from, y }, { x: pane.x + pane.width * to, y });
      return reader;
    }

    test('swiping left in a message opens the next one', async ({ page }) => {
      const reader = await openAndSwipe(page, 'Welcome to Webmail', 'left');

      await expect(page).toHaveURL(/#INBOX\/msg-2$/);
      await expect(reader.getByText('Your calendar invite', { exact: true }).first()).toBeVisible();
    });

    test('swiping right in a message opens the one before', async ({ page }) => {
      const reader = await openAndSwipe(page, 'Your calendar invite', 'right');

      await expect(page).toHaveURL(/\/mailbox#INBOX\/msg-1$/);
      await expect(reader.getByText('Welcome to Webmail', { exact: true }).first()).toBeVisible();
    });
  });
}

test.describe('Phone inbox', () => {
  test.use(touchDevice(390, 844));

  test('swiping a previously opened row away stays in the inbox', async ({ page }) => {
    const row = rowFor(page, 'Your calendar invite');
    const inbox = page.url();
    await row.tap();
    await expect(page).toHaveURL(/#INBOX\/msg-2/);
    await page.goBack();
    await expect(page).toHaveURL(inbox);
    await expect(page.locator('.fe-reader.mobile-reader-active')).toHaveCount(0);

    const deleted = mutation(page, 'msg-2');
    await swipeAcross(page, row, 'left', { rest: true });
    await deleted;
    await expect(row).toHaveCount(0);
    await expect(page).toHaveURL(inbox);
    await expect(page.locator('.fe-reader.mobile-reader-active')).toHaveCount(0);

    // On CI's Linux runners this tap has sometimes opened nothing. What the
    // browser made of the touch goes in the failure, to tell a tap that never
    // became a click from a click the app did not act on.
    await page.evaluate(() => {
      window.__touches = [];
      for (const type of ['touchstart', 'touchend', 'touchcancel', 'mousedown', 'click']) {
        window.addEventListener(
          type,
          (event) => {
            const row = event.target.closest?.('[data-conversation-row]');
            window.__touches.push(`${type} on ${row ? 'a row' : event.target.tagName}`);
          },
          { capture: true, passive: true },
        );
      }
    });
    await rowFor(page, 'Welcome to Webmail').tap();
    await expect
      .poll(async () => ({
        opened: /#INBOX\/msg-1/.test(page.url()),
        touches: await page.evaluate(() => window.__touches),
      }))
      .toMatchObject({ opened: true });
    await page.goBack();
    await expect(page).toHaveURL(inbox);
  });
});

test.describe('A short drag on a row', () => {
  test.use(touchDevice(390, 844));

  test('opens nothing, though an iPhone sends a click for it, and the next tap opens the message', async ({
    page,
  }) => {
    const row = rowFor(page, 'Welcome to Webmail');
    const inbox = page.url();
    const box = await row.boundingBox();
    const y = box.y + box.height / 2;
    const x = box.x + box.width / 2;
    // Chromium sends no click after a drag, so the iPhone's is sent here,
    // right behind the end of the touch as it is there.
    await row.evaluate((el) => {
      el.addEventListener('touchend', () => setTimeout(() => el.click(), 0), { once: true });
    });
    await drag(page, { x, y }, { x: x + 36, y }, 4);
    await page.waitForTimeout(500);
    await expect(page).toHaveURL(inbox);
    await expect(page.locator('.fe-reader.mobile-reader-active')).toHaveCount(0);

    await row.tap();
    await expect(page).toHaveURL(/#INBOX\/msg-1/);
  });
});

test.describe('swiping where the action differs', () => {
  test.use(touchDevice(820, 1180));

  test('a row in Archive or Sent is not archived again, and Trash asks before it erases', async ({
    page,
  }) => {
    const server = await installMailServer(page, {
      messages: [
        buildMessage(1, { subject: 'Filed', folder: 'Archive' }),
        buildMessage(2, { subject: 'Mailed', folder: 'Sent Mail' }),
        buildMessage(3, { subject: 'Thrown away', folder: 'Trash' }),
      ],
    });
    const open = async (folder, subject) => {
      await page.goto('/');
      await page.goto(`/mailbox#${encodeURIComponent(folder)}`);
      await expect(rowFor(page, subject)).toBeVisible();
    };

    for (const [folder, subject, id] of [
      ['Archive', 'Filed', 'msg-1'],
      ['Sent Mail', 'Mailed', 'msg-2'],
    ]) {
      await open(folder, subject);
      await swipeAcross(page, rowFor(page, subject), 'right');
      await page.waitForTimeout(600);
      await expect(page.getByText('Archived', { exact: true })).toHaveCount(0);
      expect(server.changesFor(id)).toEqual([]);
    }

    await open('Trash', 'Thrown away');
    await swipeAcross(page, rowFor(page, 'Thrown away'), 'left');
    await expect(page.getByTestId('confirm-dialog')).toContainText('deleted permanently');
    expect(server.changesFor('msg-3')).toEqual([]);
    await page.getByTestId('confirm-dialog-confirm').click();
    await expect.poll(() => server.changesFor('msg-3').map((e) => e.method)).toEqual(['DELETE']);
  });
});

// The app itself runs on real devices (e2e-mobile/). What the keyboard leaves
// free is set here as viewport-guard.ts sets it.
const keyboardLeaves = (page, height) =>
  page.evaluate(
    (free) => document.documentElement.style.setProperty('--fe-vv-height', `${free}px`),
    height,
  );

test.describe('a large tablet with the keyboard up', () => {
  test.use(touchDevice(1024, 1366));

  test('Send stays above the keyboard', async ({ page }) => {
    await page.getByTestId('compose-button').tap();
    const compose = page.getByTestId('compose-modal');
    await expect(compose).toHaveAttribute('data-fe-compose', 'full');
    await expect(compose.locator('[contenteditable="true"]').first()).toBeVisible();
    const send = compose.getByRole('button', { name: 'Send', exact: true }).last();
    await expect(send).toBeVisible();
    const bottom = async () => {
      const box = await send.boundingBox();
      return box.y + box.height;
    };
    expect(await bottom()).toBeGreaterThan(1200);
    await keyboardLeaves(page, 880);
    await expect.poll(bottom).toBeLessThanOrEqual(880);
  });

  test('back closes an open message', async ({ page }) => {
    await rowFor(page, 'Welcome to Webmail').tap();
    await expect(page.getByTestId('reader-back')).toBeVisible();
    await page.evaluate(() => history.back());
    await expect(page.getByTestId('reader-back')).toBeHidden();
    await expect(rowFor(page, 'Welcome to Webmail')).toBeVisible();
  });
});

test.describe('a phone with the keyboard up', () => {
  test.use(touchDevice(390, 844));

  test('the list of templates stays above the keyboard', async ({ page }) => {
    await page.evaluate(() =>
      localStorage.setItem(
        'webmail_mail_templates',
        JSON.stringify([
          { id: 't', name: 'Thanks', shortcut: 'ty', subject: '', html: '<p>Hi</p>', account: '' },
        ]),
      ),
    );
    await page.reload();
    await page.getByTestId('mobile-tab-compose').tap();
    const compose = page.getByTestId('compose-modal');
    await compose.getByRole('button', { name: 'More options' }).tap();
    await page.getByTestId('compose-templates-mobile').tap();
    const menu = page.getByTestId('template-menu');
    await expect(menu).toBeVisible();
    const foot = async () => {
      const box = await menu.boundingBox();
      return { top: box.y, bottom: Math.round(box.y + box.height) };
    };
    await expect.poll(async () => (await foot()).bottom).toBe(844);
    await keyboardLeaves(page, 460);
    await expect.poll(async () => (await foot()).bottom).toBe(460);
    expect((await foot()).top).toBeGreaterThanOrEqual(0);
    await page.getByTestId('template-option').tap();
    await expect(menu).toHaveCount(0);
    await expect(compose).toContainText('Hi');
  });
});
