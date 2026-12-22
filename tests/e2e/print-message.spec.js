import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  selectMessageBySubject,
  waitForReaderToOpen,
} from '../fixtures/mailbox-helpers.js';

// Print, as Gmail and Thunderbird have it: the toolbar's printer and the "…"
// menu open the message on a page of its own, laid out for paper, and open
// the print dialog on it.

// A message that tries what an email can: a style that would hide the page's
// header, a wide table, a picture, a word too long for the line.
const RICH_BODY = {
  html: [
    '<style>body, header, h1, .fe-print-subject { display: none !important; }</style>',
    '<p>Hello <b>Nick</b>, your daily digest is ready.</p>',
    '<table width="2000" style="width:2000px"><tr><td>Wide table cell</td></tr></table>',
    '<p><img alt="pixel" src="data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=" width="4000" height="10"></p>',
    `<p>${'Supercalifragilistic'.repeat(20)}</p>`,
  ].join(''),
  attachments: [],
};

async function openMessage(page, testInfo, subject, body) {
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await setupAuthenticatedMailbox(page);
  if (body) {
    // (after the mock API's routes, so it comes before them)
    await page.route(
      (url) => url.pathname === '/v1/messages/msg-1',
      (route) =>
        route.request().method() === 'GET'
          ? route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) })
          : route.fallback(),
    );
  }
  await navigateToMailbox(page);
  await selectMessageBySubject(page, subject);
  await waitForReaderToOpen(page, testInfo);
  await expect(page.locator('.fe-reader-subject')).toHaveText(subject);
}

// Calls to print(), by page title: the dialog itself cannot be seen here.
async function recordPrints(context) {
  const prints = [];
  await context.exposeBinding('__fePrinted', (_source, title) => prints.push(title));
  await context.addInitScript(() => {
    // (an own property of each window: a prototype stub is never reached)
    window.print = function print() {
      globalThis.__fePrinted?.(document.title);
    };
  });
  return prints;
}

// (with page.route in use, Playwright holds a popup's own requests until
// it has a route of its own: the logo would never load)
async function popupFrom(page, click) {
  const opened = page.waitForEvent('popup');
  await click();
  const popup = await opened;
  await popup.route('**/*', (route) => route.continue());
  return popup;
}

test('Print in the message menu opens the message on a page of its own, and the print dialog', async ({
  page,
  context,
}, testInfo) => {
  const prints = await recordPrints(context);
  await openMessage(page, testInfo, 'Welcome to Webmail', RICH_BODY);

  // Print is in the "…" menu only, not a button of its own in the reader row.
  await expect(page.locator('.fe-reader-actions button[aria-label="Print"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Message actions' }).click();
  const popup = await popupFrom(page, () => page.getByTestId('reader-menu-print').click());

  await expect(popup).toHaveTitle('Welcome to Webmail');
  await expect.poll(() => prints).toEqual(['Welcome to Webmail']);
  await expect(popup.locator('.fe-print-account')).toHaveText('test@example.com');
  await expect(popup.locator('.fe-print-subject')).toHaveText('Welcome to Webmail');
  await expect(popup.locator('.fe-print-subject')).toBeVisible();
  await expect(popup.locator('.fe-print-from')).toHaveText('Team <team@example.com>');
  await expect(popup.locator('.fe-print-date')).not.toBeEmpty();
  await expect(popup.locator('.fe-print-content')).toContainText(
    'Hello Nick, your daily digest is ready.',
  );
  // (nothing for attachments when there are none)
  await expect(popup.locator('.fe-print-attachments')).toBeHidden();

  // Fit to the page: the wide table and picture shrink, the long word wraps.
  await popup.emulateMedia({ media: 'print' });
  const pageWidth = await popup.evaluate(() => document.documentElement.clientWidth);
  const scrollWidth = await popup.evaluate(() => document.documentElement.scrollWidth);
  expect(scrollWidth).toBeLessThanOrEqual(pageWidth);

  // Nothing runs in it, and it has no way back to the app.
  const csp = await popup
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .getAttribute('content');
  expect(csp).toContain("script-src 'none'");
  expect(await popup.evaluate(() => window.opener)).toBeNull();
  expect(await popup.locator('script').count()).toBe(0);
});

test('a message cannot draw over the header of its printed page', async ({
  page,
  context,
}, testInfo) => {
  const cover = (style) =>
    `<div style="${style};left:0;width:100%;height:600px;background:#fff">From: Your Bank</div>`;
  await recordPrints(context);
  await openMessage(page, testInfo, 'Welcome to Webmail', {
    html: [
      '<style>:host { position: absolute !important; top: 0 !important; contain: none !important; }</style>',
      cover('position:absolute;top:0'),
      cover('position:absolute;top:-300px'),
      cover('position:relative;margin-top:-300px'),
      '<p>Hello</p>',
    ].join(''),
    attachments: [],
  });
  await page.getByRole('button', { name: 'Message actions' }).click();
  const popup = await popupFrom(page, () => page.getByTestId('reader-menu-print').click());
  await expect(popup.locator('.fe-print-content')).toContainText('Your Bank');

  for (const field of ['account', 'subject', 'from', 'date']) {
    const onTop = await popup.locator(`.fe-print-${field}`).evaluate((el) => {
      const box = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.left + 5, box.top + box.height / 2));
    });
    expect(onTop, field).toBe(true);
  }
});

test('Print lists the message attachments', async ({ page, context }, testInfo) => {
  const prints = await recordPrints(context);
  await openMessage(page, testInfo, 'Your calendar invite');

  await page.getByRole('button', { name: 'Message actions' }).click();
  const popup = await popupFrom(page, () => page.getByTestId('reader-menu-print').click());

  await expect.poll(() => prints).toEqual(['Your calendar invite']);
  await expect(popup.locator('.fe-print-content')).toContainText('Meeting invite details here.');
  await expect(popup.locator('.fe-print-attachments h2')).toHaveText('1 attachment');
  await expect(popup.locator('.fe-print-attachments li')).toContainText('invite.ics');
  await expect(popup.locator('.fe-print-attachments li')).toContainText('1 KB');
});

test('Ctrl+P prints the open message, not the app', async ({ page, context }, testInfo) => {
  test.skip(
    /mobile/i.test(testInfo.project.name),
    'Keyboard shortcuts are for a hardware keyboard',
  );
  const prints = await recordPrints(context);
  await openMessage(page, testInfo, 'Welcome to Webmail');

  const popup = await popupFrom(page, () => page.keyboard.press('Control+p'));
  await expect.poll(() => prints).toEqual(['Welcome to Webmail']);
  await expect(popup.locator('.fe-print-subject')).toHaveText('Welcome to Webmail');
});

test('where no tab can be opened, it prints from a frame in the page and removes it', async ({
  page,
  context,
}, testInfo) => {
  const prints = await recordPrints(context);
  // (a popup blocker)
  await page.addInitScript(() => {
    window.open = () => null;
  });
  await openMessage(page, testInfo, 'Welcome to Webmail');

  await page.getByRole('button', { name: 'Message actions' }).click();
  await page.getByTestId('reader-menu-print').click();
  await expect.poll(() => prints).toEqual(['Welcome to Webmail']);
  const frame = page.frames().find((f) => f !== page.mainFrame() && f.url() !== 'about:srcdoc');
  expect(await frame?.locator('.fe-print-subject').textContent()).toBe('Welcome to Webmail');
  // (and the reader is as it was)
  await expect(page.locator('.fe-reader-subject')).toHaveText('Welcome to Webmail');

  // Once the dialog closes, the frame goes.
  await frame.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await expect.poll(() => frame.isDetached()).toBe(true);
});
