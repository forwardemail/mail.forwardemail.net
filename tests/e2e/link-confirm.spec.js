/**
 * "Confirm before opening links" (Settings > Privacy & Security).
 *
 * On by default where the primary pointer is a finger, off on a desktop. With
 * it on, a link in a message shows a dialog with its whole address before
 * anything opens; with it off, the link opens at once as it always has.
 * Opened links are observed through a window.open stub: on the web that is
 * what openExternalUrl calls.
 */
import { test, expect } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  selectMessageBySubject,
  isMobileProject,
} from '../fixtures/mailbox-helpers.js';

const MISMATCH = 'https://docs.example.com/review/dashboard?x=1#top';
const USERINFO = 'https://paypal.com@evil.example/';
const LONG = `http://images.example.net/pic?d=${'a'.repeat(3000)}`;

const LINK_BODY = {
  html:
    `<p>Hello <a href="${MISMATCH}">https://paypal.com/login</a> world</p>` +
    `<p><a href="${USERINFO}">Sign in</a></p>` +
    `<p><a href="${LONG}"><img alt="logo" width="40" height="40" src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=="></a></p>` +
    '<p><a href="mailto:alice@example.com?subject=Hi%20there">Write to Alice</a></p>',
  attachments: [],
};

async function setup(page, { setting, format } = {}) {
  await page.addInitScript(
    ({ setting, format }) => {
      // Also runs in the sandboxed email frame, where storage throws.
      try {
        if (setting !== undefined) localStorage.setItem('webmail_confirm_open_links', setting);
        if (format) localStorage.setItem('webmail_message_format', format);
      } catch {
        return;
      }
      window.__opened = [];
      window.open = (url) => {
        window.__opened.push(String(url));
        return null;
      };
    },
    { setting, format },
  );
  await setupAuthenticatedMailbox(page);
  await page.route(/\/v1\/messages\/msg-1(\?.*)?$/, (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(LINK_BODY),
        })
      : route.fallback(),
  );
  // Nothing may go to a link's site: the app only ever hands the address on.
  const contacted = [];
  page.on('request', (request) => {
    if (/example\.(com|net)|evil\.example/.test(new URL(request.url()).hostname)) {
      contacted.push(request.url());
    }
  });
  await navigateToMailbox(page);
  await selectMessageBySubject(page, 'Welcome to Webmail');
  const frame = page.frameLocator('iframe.fe-email-iframe').first();
  await frame.locator('a').first().waitFor({ timeout: 10_000 });
  return { frame, contacted };
}

const opened = (page) => page.evaluate(() => window.__opened);
const dialog = (page) => page.getByTestId('link-confirm');
const shownUrl = (page) => page.getByTestId('link-confirm-url').evaluate((el) => el.textContent);

test.describe('on a phone (default on)', () => {
  test.beforeEach(({ page }, testInfo) => {
    void page;
    test.skip(!isMobileProject(testInfo), 'Phone default');
  });

  test('a tapped link shows its address; Cancel opens nothing, Open opens it', async ({ page }) => {
    const { frame, contacted } = await setup(page);
    await frame.locator('a').first().tap();

    await expect(dialog(page)).toBeVisible();
    expect(await shownUrl(page)).toBe(MISMATCH);
    await expect(page.getByTestId('link-confirm-host')).toHaveText('docs.example.com');
    await expect(page.getByTestId('link-confirm-mismatch')).toContainText('paypal.com');
    await expect(page.getByTestId('link-confirm-cancel')).toBeFocused();
    // The dialog and its three buttons fit the phone's screen.
    for (const id of ['link-confirm-cancel', 'link-confirm-copy', 'link-confirm-open']) {
      await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
    }

    await page.getByTestId('link-confirm-cancel').tap();
    await expect(dialog(page)).toBeHidden();
    expect(await opened(page)).toEqual([]);

    await frame.locator('a').first().tap();
    await page.getByTestId('link-confirm-open').tap();
    await expect(dialog(page)).toBeHidden();
    await expect.poll(() => opened(page)).toEqual([MISMATCH]);
    expect(contacted).toEqual([]);
  });

  test('an image link asks too, and a huge address scrolls inside the dialog', async ({ page }) => {
    const { frame } = await setup(page);
    await frame.locator('a img').tap();
    await expect(dialog(page)).toBeVisible();
    expect(await shownUrl(page)).toBe(LONG);
    await expect(page.getByTestId('link-confirm-insecure')).toBeVisible();
    const box = await page.getByTestId('link-confirm-url').evaluate((el) => ({
      scrolls: el.scrollHeight > el.clientHeight,
      wide: el.scrollWidth > el.clientWidth,
    }));
    expect(box).toEqual({ scrolls: true, wide: false });
    await expect(page.getByTestId('link-confirm-open')).toBeInViewport({ ratio: 1 });
    expect(await opened(page)).toEqual([]);
  });

  test('with the setting off, a link opens at once', async ({ page }) => {
    const { frame } = await setup(page, { setting: 'false' });
    await frame.locator('a').first().tap();
    await expect.poll(() => opened(page)).toEqual([MISMATCH]);
    await expect(dialog(page)).toHaveCount(0);
  });

  test('a mailto link still opens compose, with no dialog', async ({ page }) => {
    const { frame } = await setup(page);
    await frame.locator('a[href^="mailto:"]').tap();
    await expect(page.getByPlaceholder('Subject').first()).toHaveValue('Hi there');
    await expect(dialog(page)).toHaveCount(0);
    expect(await opened(page)).toEqual([]);
  });
});

test.describe('on a desktop (default off)', () => {
  test.beforeEach(({ page }, testInfo) => {
    void page;
    test.skip(isMobileProject(testInfo), 'Desktop default');
  });

  test('links open at once until it is turned on in Settings; the choice survives a reload', async ({
    page,
  }) => {
    // Loads the mailbox, Settings, Settings again and the mailbox again.
    test.slow();
    const { frame } = await setup(page);
    await frame.locator('a').first().click();
    await expect.poll(() => opened(page)).toEqual([MISMATCH]);
    await expect(dialog(page)).toHaveCount(0);

    await page.goto('/mailbox/settings#privacy');
    const box = page.getByTestId('confirm-open-links');
    await expect(box).not.toBeChecked();
    await box.click();
    await expect(box).toBeChecked();

    await page.reload();
    await expect(page.getByTestId('confirm-open-links')).toBeChecked();

    await page.goto('/mailbox#INBOX');
    await selectMessageBySubject(page, 'Welcome to Webmail');
    const again = page.frameLocator('iframe.fe-email-iframe').first();
    await again.locator('a').first().click();
    await expect(dialog(page)).toBeVisible();
    expect(await shownUrl(page)).toBe(MISMATCH);
    expect(await opened(page)).toEqual([]);

    // Escape closes it and opens nothing.
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    expect(await opened(page)).toEqual([]);
  });

  test('user:pass@ stays in view with the real host marked; a second click replaces the address', async ({
    page,
  }) => {
    const { frame } = await setup(page, { setting: 'true' });
    await frame.locator('a', { hasText: 'Sign in' }).click();
    await expect(dialog(page)).toBeVisible();
    expect(await shownUrl(page)).toBe(USERINFO);
    await expect(page.getByTestId('link-confirm-host')).toHaveText('evil.example');
    await expect(page.getByTestId('link-confirm-userinfo')).toBeVisible();
    await expect(page.getByTestId('link-confirm-mismatch')).toHaveCount(0);

    // The dialog covers the email, so the second click is made in the frame.
    await frame
      .locator('a')
      .first()
      .evaluate((el) => el.click());
    await expect(page.getByTestId('link-confirm-host')).toHaveText('docs.example.com');
    await expect(dialog(page)).toHaveCount(1);
    expect(await shownUrl(page)).toBe(MISMATCH);

    // Copy takes the address shown, and nothing opens.
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByTestId('link-confirm-copy').click();
    await expect(page.getByTestId('link-confirm-copy')).toHaveText('Link copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(MISMATCH);

    // A click on the backdrop closes it.
    await page.mouse.click(5, 5);
    await expect(dialog(page)).toBeHidden();
    expect(await opened(page)).toEqual([]);
  });

  test('the dialog closes when another message is opened', async ({ page }) => {
    const { frame } = await setup(page, { setting: 'true' });
    await frame.locator('a').first().click();
    await expect(dialog(page)).toBeVisible();
    await page
      .locator('[data-conversation-row]', { hasNotText: 'Welcome to Webmail' })
      .first()
      .evaluate((el) => el.click());
    await expect(dialog(page)).toBeHidden();
    expect(await opened(page)).toEqual([]);
  });

  test('a link in a message shown as plain text asks too', async ({ page }) => {
    const { frame } = await setup(page, { setting: 'true', format: 'text' });
    await frame.locator('pre.fe-email-plaintext a').first().click();
    await expect(dialog(page)).toBeVisible();
    expect(await shownUrl(page)).toMatch(/^https?:\/\//);
    await page.getByTestId('link-confirm-open').click();
    await expect.poll(() => opened(page)).toHaveLength(1);
  });

  test('a mailto link still opens compose, with no dialog', async ({ page }) => {
    const { frame } = await setup(page, { setting: 'true' });
    await frame.locator('a[href^="mailto:"]').click();
    await expect(page.getByPlaceholder('Subject').first()).toHaveValue('Hi there');
    await expect(dialog(page)).toHaveCount(0);
  });
});
