import { expect, test } from '@playwright/test';
import { isMobileProject, setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  ACCOUNT,
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// A tall designed email: the reader frame grows to the whole email, so it
// never scrolls inside itself with blank space under it, also when the
// frame's runtime did not start the first time.
test.use({ serviceWorkers: 'block' });

const block = (i) =>
  `<table class="x-Width" border="0" cellpadding="0" cellspacing="0" width="600" style="min-width:600px"><tr><td style="padding:12px 40px;font-size:16px">Paragraph ${i} of a designed notification with enough words to wrap.</td></tr></table>`;
const html = `<html><head><style>@media only screen and (max-width: 600px) { table.x-Width { min-width: 100% !important; width: 100% !important; } }</style></head><body style="margin:0;min-width:100%;width:100%"><table width="100%" bgcolor="#f6f9fc"><tr><td>${Array.from({ length: 30 }, (_, i) => block(i + 1)).join('')}<p id="end">The last line</p></td></tr></table></body></html>`;

async function open(page) {
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  await installMailServer(page, {
    messages: [buildMessage(1, { subject: 'Designed notice' })],
    detailBody: (msg) => ({
      raw: [
        'From: Notices <notices@example.org>',
        `To: ${ACCOUNT}`,
        'Subject: Designed notice',
        `Message-ID: <${msg.id}@example.org>`,
        'MIME-Version: 1.0',
        'Content-Type: text/html; charset=utf-8',
        '',
        html,
        '',
      ].join('\r\n'),
    }),
  });
  await openMailbox(page, 'Designed notice');
  await row(page, 'Designed notice').click();
}

const frame = (page) => page.locator('.fe-reader iframe.fe-email-iframe').first();

test.describe('Email frame height', () => {
  // eslint-disable-next-line no-empty-pattern
  test.beforeEach(async ({}, testInfo) => {
    test.skip(isMobileProject(testInfo), 'Desktop reader layout');
  });

  test('the frame is as tall as the email', async ({ page }) => {
    await open(page);
    await expect(frame(page)).toHaveAttribute('data-frame-ready', 'true');
    await expect
      .poll(async () => (await frame(page).boundingBox())?.height ?? 0)
      .toBeGreaterThan(1200);
  });

  test('a frame whose runtime never started is built again, still isolated', async ({ page }) => {
    test.setTimeout(60_000);
    // The first request for the runtime fails: that frame stays silent.
    let failed = 0;
    await page.route('**/email-iframe.js', (route) =>
      failed++ === 0 ? route.abort() : route.fallback(),
    );
    await open(page);
    await expect(frame(page)).toHaveAttribute('data-frame-rebuilds', '1', { timeout: 20_000 });
    await expect(frame(page)).toHaveAttribute('data-frame-ready', 'true');
    // (never given the app's origin to be measured from outside)
    await expect(frame(page)).toHaveAttribute('data-frame-isolation', 'opaque');
    await expect
      .poll(async () => (await frame(page).boundingBox())?.height ?? 0)
      .toBeGreaterThan(1200);
  });
});
