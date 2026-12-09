import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
  selectMessageBySubject,
  waitForReaderToOpen,
} from '../fixtures/mailbox-helpers.js';

// Delete, Archive and Report spam move the reader on to the next message.
// A press of Delete ran twice (hotkeys-js calls the key both "delete" and
// "del"), and the second click of a double click acted on the message the
// first had moved on to: either way, two messages went.

// The messages each request moved, by id, in order.
function recordMoves(page) {
  const moves = [];
  const reports = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === 'POST' && pathname === '/v1/emails') reports.push(request);
    const match = pathname.match(/^\/v1\/messages\/([^/]+)$/);
    if (!match || request.method() !== 'PUT') return;
    const body = JSON.parse(request.postData() || '{}');
    if (body.folder) moves.push(`${match[1]} → ${body.folder}`);
  });
  return { moves, reports };
}

async function openFirstMessage(page, testInfo) {
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await setupAuthenticatedMailbox(page);
  const recorded = recordMoves(page);
  await navigateToMailbox(page);
  await selectMessageBySubject(page, 'Welcome to Webmail');
  await waitForReaderToOpen(page, testInfo);
  return recorded;
}

// (what was sent, once the app has had time to send a second)
const settled = (page) => page.waitForTimeout(1500);

test('a press of Delete moves the open message to the Trash, and only it', async ({
  page,
}, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Keyboard shortcuts are for a hardware keyboard');
  const { moves } = await openFirstMessage(page, testInfo);
  await page.getByTestId('reader-header-delete').focus();
  await page.getByTestId('reader-header-delete').blur();
  await page.keyboard.press('Delete');
  await expect.poll(() => moves.length).toBeGreaterThan(0);
  await settled(page);
  expect(moves).toEqual(['msg-1 → TRASH']);
});

test('a double click on Delete moves one message to the Trash', async ({ page }, testInfo) => {
  const { moves } = await openFirstMessage(page, testInfo);
  await page.getByTestId('reader-header-delete').dblclick();
  await expect.poll(() => moves.length).toBeGreaterThan(0);
  await settled(page);
  expect(moves).toEqual(['msg-1 → TRASH']);
});

test('a double click on Report spam reports and moves one message', async ({ page }, testInfo) => {
  // (Report spam among the header's buttons, as Settings can put it)
  await page.addInitScript(() => {
    try {
      localStorage.setItem('webmail_reader_header_actions', '["reportSpam","delete"]');
    } catch {
      // sandboxed frame
    }
  });
  const { moves, reports } = await openFirstMessage(page, testInfo);
  await page.getByTestId('reader-header-reportSpam').dblclick();
  await expect.poll(() => moves.length).toBeGreaterThan(0);
  await settled(page);
  expect(moves).toEqual(['msg-1 → Spam']);
  expect(reports).toHaveLength(1);
});

// The guard against a double click held every button while any earlier
// action was at work: Report spam on the next message did nothing until the
// move of the one before had come back from the server.
test('Report spam on the next message works while the one before is still moving', async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('webmail_reader_header_actions', '["reportSpam","delete"]');
    } catch {
      // sandboxed frame
    }
  });
  const { moves, reports } = await openFirstMessage(page, testInfo);
  // (a slow server: the first message's move takes a while to answer;
  //  routed after the mock API's routes, so it comes before them)
  await page.route(
    (url) => url.pathname === '/v1/messages/msg-1',
    async (route) => {
      if (route.request().method() === 'PUT') await new Promise((r) => setTimeout(r, 4000));
      await route.fallback();
    },
  );
  const subject = page.locator('.fe-reader .fe-reader-subject');
  const report = page.getByTestId('reader-header-reportSpam');

  await report.click();
  await expect(subject).not.toHaveText('Welcome to Webmail');
  const next = (await subject.textContent())?.trim();
  // (a deliberate click, not the second of a double click)
  await page.waitForTimeout(700);
  await report.click();
  await expect(subject).not.toHaveText(next || '');

  await expect.poll(() => reports.length).toBe(2);
  await expect.poll(() => moves.length, { timeout: 10_000 }).toBe(2);
  expect(new Set(moves).size).toBe(2);
  expect(moves.every((move) => move.endsWith('→ Spam'))).toBe(true);
});
