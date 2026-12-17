import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  selectRowCheckbox,
  selectMessageBySubject,
} from '../fixtures/mailbox-helpers.js';

// The bulk-action bar had Archive, Delete and Move, but no Report spam: a
// selection of spam was moved to Spam without being reported, one at a time.

function recordRequests(page) {
  const moves = [];
  const reports = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === 'POST' && pathname === '/v1/emails') {
      reports.push(JSON.parse(request.postData() || '{}'));
    }
    const match = pathname.match(/^\/v1\/messages\/([^/]+)$/);
    if (!match || request.method() !== 'PUT') return;
    const body = JSON.parse(request.postData() || '{}');
    if (body.folder) moves.push(`${match[1]} → ${body.folder}`);
  });
  return { moves, reports };
}

async function selectRows(page, subjects) {
  for (const subject of subjects) await selectRowCheckbox(page, subject);
  await expect(page.getByTestId('bulk-actions')).toBeVisible();
}

test('Report spam in the bulk-action bar reports each selected message and moves them to Spam', async ({
  page,
}) => {
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await setupAuthenticatedMailbox(page);
  const { moves, reports } = recordRequests(page);
  await navigateToMailbox(page);
  await selectRows(page, ['Welcome to Webmail', 'Your calendar invite']);

  await page.getByTestId('bulk-actions').getByRole('button', { name: 'Report spam' }).click();
  await expect(page.getByText(/Reported 2 messages to .+ and moved to Spam/)).toBeVisible();

  await expect.poll(() => reports.length).toBe(2);
  await expect.poll(() => moves.length).toBe(2);
  expect(moves.sort()).toEqual(['msg-1 → Spam', 'msg-2 → Spam']);
  await expect(page.getByTestId('bulk-actions')).toBeHidden();
});

// J is the Report spam key: it reports, as the button does, and does not just
// move the message to Spam unreported.
test('J reports the checked messages, as the Report spam button does', async ({ page }) => {
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await setupAuthenticatedMailbox(page);
  const { moves, reports } = recordRequests(page);
  await navigateToMailbox(page);
  await selectRows(page, ['Welcome to Webmail', 'Your calendar invite']);

  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('j');
  await expect(page.getByText(/Reported 2 messages to .+ and moved to Spam/)).toBeVisible();
  await expect.poll(() => reports.length).toBe(2);
  expect(moves.sort()).toEqual(['msg-1 → Spam', 'msg-2 → Spam']);
});

test('J reports the open message and moves it to Spam', async ({ page }) => {
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await setupAuthenticatedMailbox(page);
  const { moves, reports } = recordRequests(page);
  await navigateToMailbox(page);
  await selectMessageBySubject(page, 'Welcome to Webmail');

  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('j');
  await expect(page.getByText(/Reported to .+ and moved to Spam/)).toBeVisible();
  await expect.poll(() => reports.length).toBe(1);
  expect(moves).toEqual(['msg-1 → Spam']);
  // The report is an email sent for the user. Its "Message sent" must not
  // take the place of this notice and its Undo.
  await page.waitForTimeout(1500);
  await expect(page.getByText(/Reported to .+ and moved to Spam/)).toBeVisible();
  await expect(page.getByText(/Message sent/)).toHaveCount(0);
});
