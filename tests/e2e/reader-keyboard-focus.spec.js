import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
  selectMessageBySubject,
  waitForReaderToOpen,
} from '../fixtures/mailbox-helpers.js';

// A click in the email gives its sandboxed frame the focus. Key presses then
// go to the frame's document, where no shortcut listens, so r, a, f and ?
// did nothing until something in the app was focused again (returning to the
// window with a click on the message is how most people got there). The
// frame's runtime now relays them to the app.

const SUBJECT = 'Welcome to Webmail';

const emailFrame = (page) => page.locator('iframe[title="Email content"]').first();
const email = (page) => page.frameLocator('iframe[title="Email content"]').first();
const compose = (page) => page.getByTestId('compose-modal');
const shortcutsDialog = (page) => page.getByRole('dialog', { name: /keyboard shortcuts/i });

async function openMessage(page, testInfo, html) {
  await setupAuthenticatedMailbox(page);
  if (html) {
    await page.route(/\/v1\/messages\/[^/?]+(\?.*)?$/, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ html, attachments: [] }),
          })
        : route.fallback(),
    );
  }

  await navigateToMailbox(page);
  await selectMessageBySubject(page, SUBJECT);
  await waitForReaderToOpen(page, testInfo);
  await expect(emailFrame(page)).toBeVisible();
}

// Focus in the email, as a click on its text leaves it.
async function focusEmail(page, selector = 'body') {
  await email(page).locator(selector).first().click();
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('IFRAME');
}

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Keyboard shortcuts are for a hardware keyboard');
  // page.route does not cover WebSockets; without this the app connects to
  // the real server with the mock credentials.
  await page.routeWebSocket(/\/v1\/ws/, () => {});
});

test('the shortcuts work while the email has the focus', async ({ page }, testInfo) => {
  await openMessage(page, testInfo);
  await focusEmail(page);

  await page.keyboard.press('Shift+/');
  await expect(shortcutsDialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shortcutsDialog(page)).toBeHidden();

  // (and again, one key after another, as each release is relayed too)
  await focusEmail(page);
  await page.keyboard.press('s');
  await page.keyboard.press('r');
  await expect(compose(page)).toBeVisible();
});

test('the keys that read the email stay with it, and typing in one of its fields is not a shortcut', async ({
  page,
}, testInfo) => {
  await openMessage(
    page,
    testInfo,
    '<p id="text">Hello there.</p><form><input id="field" type="text" name="q"></form><p><a id="link" href="https://example.org/">A link</a></p>',
  );
  const reader = page.locator('.fe-reader');
  await expect(reader).toContainText(SUBJECT);

  // The arrows and the paging keys scroll the email: with the list's own
  // shortcut for them, the reader would move to another message.
  await focusEmail(page, '#text');
  for (const key of ['ArrowDown', 'ArrowUp', 'PageDown', 'Space', 'End', 'Home']) {
    await page.keyboard.press(key);
  }

  await expect(reader).toContainText(SUBJECT);
  await expect(compose(page)).toBeHidden();

  // Tab moves to the email's link, where the app's own Tab would leave it.
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('IFRAME');

  // Letters typed in a field of the email are text, not r, a and f.
  const field = email(page).locator('#field');
  if ((await field.count()) > 0) {
    await field.click();
    await page.keyboard.type('raf?');
    await expect(field).toHaveValue('raf?');
    await expect(compose(page)).toBeHidden();
    await expect(shortcutsDialog(page)).toBeHidden();
  }
});
