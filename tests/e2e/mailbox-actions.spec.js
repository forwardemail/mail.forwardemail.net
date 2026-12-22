import { expect, test } from '@playwright/test';
import { navigateToMailbox, setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  ACCOUNT,
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// Things done from the mailbox itself: a failed message in the Outbox,
// deleting inside Trash, rows used from the keyboard, and what an expanded
// message of a conversation shows.

const reader = (page) => page.locator('.fe-reader');
const article = (page, id) => reader(page).locator(`article[data-message-id="${id}"]`);
const dialog = (page) => page.getByTestId('confirm-dialog');
const openFolder = (page, path) =>
  page
    .locator(`[data-testid="folder-item"][data-folder-path="${path}"]`)
    .getByRole('button')
    .first()
    .click();
const check = async (page, subject) => {
  await row(page, subject).hover();
  await row(page, subject).locator('[data-slot="checkbox"]').click();
};
const expandOlder = async (page, id) => {
  const toggle = article(page, id).locator('button[aria-expanded]').first();
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
};

const start = async (page, options) => {
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  return installMailServer(page, options);
};

test.beforeEach(({ isMobile }) => {
  test.skip(isMobile, 'Desktop layout');
});

const mime = (msg, type, body, headers = []) =>
  [
    'From: Ada <ada@example.org>',
    `To: ${ACCOUNT}`,
    `Subject: ${msg.subject}`,
    `Message-ID: <${msg.id}@example.org>`,
    'MIME-Version: 1.0',
    `Content-Type: ${type}`,
    ...headers,
    '',
    body,
    '',
  ].join('\r\n');

test('a failed message in the Outbox opens and can be sent again', async ({ page }) => {
  await start(page, { messages: [buildMessage(1, { subject: 'Hello' })] });
  const sends = [];
  await page.route('**/v1/emails**', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    sends.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"id":"sent-1"}' });
  });
  await openMailbox(page, 'Hello');
  await page.evaluate(async (account) => {
    const { name } = (await indexedDB.databases()).find((d) => d.name?.startsWith('webmail-cache'));
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction('outbox', 'readwrite');
    tx.objectStore('outbox').put({
      account,
      id: 'failed-1',
      status: 'failed',
      lastError: 'Mailbox unavailable',
      retryCount: 5,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      emailData: {
        from: account,
        to: ['bob@example.org'],
        subject: 'Quarterly figures',
        html: '<p>Attached.</p>',
      },
    });
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, ACCOUNT);

  await page.getByTestId('mailbox-sidebar').getByRole('button', { name: 'Outbox' }).click();
  await page.getByTestId('outbox-item').filter({ hasText: 'Quarterly figures' }).click();
  await page.getByTestId('outbox-retry').click();

  await expect.poll(() => sends.length).toBe(1);
  expect(sends[0].subject).toBe('Quarterly figures');
  await expect(page.getByTestId('outbox-retry')).toHaveCount(0);
});

test('deleting inside Trash says it is for good, and Escape keeps the selection', async ({
  page,
}) => {
  const server = await start(page, {
    messages: [
      buildMessage(1, { subject: 'Hello' }),
      buildMessage(2, { subject: 'Old news', folder: 'Trash' }),
    ],
  });
  await openMailbox(page, 'Hello');
  const bulkDelete = page
    .getByTestId('bulk-actions')
    .getByRole('button', { name: 'Delete selected' });

  // Outside Trash it is a move, and Escape closes only the question.
  await check(page, 'Hello');
  await bulkDelete.click();
  await expect(dialog(page)).toContainText('to trash');
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(row(page, 'Hello')).toHaveAttribute('aria-selected', 'true');
  expect(server.changesFor('msg-1')).toEqual([]);
  await page.keyboard.press('Escape');

  await openFolder(page, 'Trash');
  await expect(row(page, 'Old news')).toBeVisible();
  await check(page, 'Old news');
  await bulkDelete.click();
  await expect(dialog(page)).toContainText('deleted permanently');
  await expect(dialog(page)).not.toContainText('This will move');
  await page.getByTestId('confirm-dialog-cancel').click();

  // The row's own menu asks as well.
  await row(page, 'Old news').click({ button: 'right' });
  await page.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(dialog(page)).toContainText('deleted permanently');
  expect(server.changesFor('msg-2')).toEqual([]);
  await page.getByTestId('confirm-dialog-confirm').click();
  await expect.poll(() => server.changesFor('msg-2').map((e) => e.method)).toEqual(['DELETE']);
});

test('Enter on a checkbox checks its row, and on a folder arrow expands the folder', async ({
  page,
}) => {
  await start(page, {
    messages: [buildMessage(1, { subject: 'Hello', unread: true })],
    folders: [
      { path: 'INBOX', name: 'INBOX', special_use: '\\Inbox' },
      { path: 'Trash', name: 'Trash', special_use: '\\Trash' },
      { path: 'Work', name: 'Work' },
      { path: 'Work/Plans', name: 'Plans' },
    ],
  });
  await openMailbox(page, 'Hello');

  await row(page, 'Hello').hover();
  await row(page, 'Hello').locator('[data-slot="checkbox"]').press('Enter');
  await expect(page.getByTestId('bulk-actions')).toBeVisible();
  await expect(row(page, 'Hello')).toHaveAttribute('data-unread', 'true');

  const work = page.locator('[data-testid="folder-item"][data-folder-path="Work"]');
  const before = await work.getAttribute('aria-expanded');
  await work.locator('button button').press('Enter');
  await expect(work).toHaveAttribute('aria-expanded', before === 'true' ? 'false' : 'true');
  await expect(row(page, 'Hello')).toBeVisible();
});

test('an older message that fails to load stops loading, and is asked for again', async ({
  page,
}) => {
  await start(page, {
    messages: [
      buildMessage(1, { subject: 'Re: Plans', thread_id: 't', snippet: 'newest' }),
      buildMessage(2, { subject: 'Plans', thread_id: 't', snippet: 'the first words' }),
    ],
  });
  let failing = true;
  let asked = 0;
  // (by the app and by its workers)
  await page.context().route(/\/v1\/messages\/msg-2(\?.*)?$/, (route) => {
    asked += 1;
    return failing ? route.fulfill({ status: 404, body: '{}' }) : route.fallback();
  });
  await page.route(/\/v1\/messages\/msg-2(\?.*)?$/, (route) => {
    asked += 1;
    return failing ? route.fulfill({ status: 404, body: '{}' }) : route.fallback();
  });
  await openMailbox(page, 'Plans');
  await row(page, 'Plans').click();
  await expandOlder(page, 'msg-2');

  const older = article(page, 'msg-2');
  await expect(older.getByText('the first words')).toBeVisible({ timeout: 15_000 });
  await expect(older.locator('.animate-pulse')).toHaveCount(0);

  failing = false;
  const before = asked;
  const toggle = older.locator('button[aria-expanded]').first();
  await toggle.click();
  await toggle.click();
  await expect(older.locator('iframe')).toBeVisible({ timeout: 15_000 });
  expect(asked).toBeGreaterThan(before);
});

test('a conversation shows the invitation card, and offers the blocked images of older messages', async ({
  page,
}) => {
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Example//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:event-1@example.org',
    'DTSTAMP:20261001T100000Z',
    'DTSTART:20301001T100000Z',
    'DTEND:20301001T110000Z',
    'SUMMARY:Planning',
    'ORGANIZER:mailto:ada@example.org',
    `ATTENDEE;RSVP=TRUE:mailto:${ACCOUNT}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  await page.route('https://images.example.com/**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"/>',
    }),
  );
  await start(page, {
    messages: [
      buildMessage(1, { subject: 'Invitation: Planning', thread_id: 't', has_attachment: true }),
      buildMessage(2, { subject: 'Planning', thread_id: 't' }),
    ],
    detailBody: (msg) =>
      msg.id === 'msg-1'
        ? {
            raw: mime(
              msg,
              'multipart/mixed; boundary="b"',
              [
                '--b',
                'Content-Type: text/html; charset=utf-8',
                '',
                '<p>Please join.</p>',
                '--b',
                'Content-Type: text/calendar; charset=utf-8; method=REQUEST; name="invite.ics"',
                'Content-Disposition: attachment; filename="invite.ics"',
                'Content-Transfer-Encoding: base64',
                '',
                Buffer.from(ics)
                  .toString('base64')
                  .match(/.{1,76}/g)
                  .join('\r\n'),
                '--b--',
              ].join('\r\n'),
            ),
          }
        : {
            raw: mime(
              msg,
              'text/html; charset=utf-8',
              '<p>See the plan</p><img src="https://images.example.com/plan.svg" width="300" height="200">',
            ),
          },
  });
  await openMailbox(page, 'Planning');
  await row(page, 'Planning').click();
  await expect(
    article(page, 'msg-1').getByRole('button', { name: 'Yes', exact: true }),
  ).toBeVisible({
    timeout: 15_000,
  });

  await expandOlder(page, 'msg-2');
  const older = article(page, 'msg-2');
  const image = older.frameLocator('iframe').locator('img');
  await expect(image).toBeAttached({ timeout: 15_000 });
  await expect(image).not.toHaveAttribute('src', /images\.example\.com/);
  await older.getByRole('button', { name: 'Load images' }).click();
  await expect(image).toHaveAttribute('src', 'https://images.example.com/plan.svg');
  await expect(older.getByRole('button', { name: 'Load images' })).toHaveCount(0);
});

test('a German mailbox names the drop target in German', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('webmail_language', 'de'));
  await start(page, { messages: [buildMessage(1, { subject: 'Hello' })] });
  await navigateToMailbox(page);
  await expect(
    page.locator('[data-testid="folder-item"][data-folder-path="Archive"]'),
  ).toHaveAttribute('data-drop-label', 'Zum Verschieben hier ablegen');
});
