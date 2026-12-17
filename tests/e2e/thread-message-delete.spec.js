import { expect, test } from '@playwright/test';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// Delete in the reader takes the whole conversation. One message of it (a
// forwarded copy of mail already received, say) can be deleted on its own,
// from that message's header, and the rest of the conversation stays open.

test.describe('Deleting one message of a conversation', () => {
  let server;

  test.beforeEach(async ({ page }) => {
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    server = await installMailServer(page, {
      messages: [
        buildMessage(1, { subject: 'Weekly digest' }),
        buildMessage(2, { subject: 'Fwd: Trip plans', thread_id: 'thread-trip', snippet: 'copy' }),
        buildMessage(3, { subject: 'Re: Trip plans', thread_id: 'thread-trip', snippet: 'reply' }),
        buildMessage(4, { subject: 'Trip plans', thread_id: 'thread-trip', snippet: 'first' }),
      ],
    });
    await openMailbox(page, 'Weekly digest');
  });

  const reader = (page) => page.locator('.fe-reader');
  const inThread = (page) => reader(page).locator('article[data-message-id]');
  const moves = (id) =>
    server
      .changesFor(id)
      .map((entry) => entry.body?.folder)
      .filter(Boolean);

  test('moves that message to Trash and keeps the others open', async ({ page }) => {
    await row(page, 'Trip plans').click();
    await expect(inThread(page)).toHaveCount(3);

    // every message of the conversation offers it once expanded
    const copy = reader(page).locator('article[data-message-id="msg-2"]');
    if ((await copy.getByRole('button', { expanded: true }).count()) === 0) {
      await copy.getByRole('button', { expanded: false }).click();
    }
    await copy.getByTestId('thread-message-delete').click();

    await expect(inThread(page)).toHaveCount(2);
    await expect(reader(page).locator('article[data-message-id="msg-2"]')).toHaveCount(0);
    await expect(reader(page).locator('article[data-message-id="msg-3"]')).toBeVisible();
    await expect(reader(page).locator('article[data-message-id="msg-4"]')).toBeVisible();
    // only that message went, and the conversation is still in the list
    await expect.poll(() => moves('msg-2')).toEqual(['Trash']);
    expect(moves('msg-3')).toEqual([]);
    expect(moves('msg-4')).toEqual([]);
    await page.getByRole('button', { name: 'Back to list' }).click();
    await expect(row(page, 'Trip plans')).toBeVisible();
    await expect(row(page, 'Weekly digest')).toBeVisible();
  });

  test('deleting the message on screen shows another of the conversation, not another conversation', async ({
    page,
  }) => {
    await row(page, 'Trip plans').click();
    await expect(inThread(page)).toHaveCount(3);
    const open = reader(page).locator('article[data-message-id]:has(.fe-reader-body)');
    await expect(open).toHaveCount(1);
    const openId = await open.getAttribute('data-message-id');

    await open.getByTestId('thread-message-delete').click();

    await expect(inThread(page)).toHaveCount(2);
    await expect(reader(page).locator(`article[data-message-id="${openId}"]`)).toHaveCount(0);
    await expect(reader(page).getByText('Trip plans').first()).toBeVisible();
    await expect(reader(page).getByText('Weekly digest')).toHaveCount(0);
    await expect.poll(() => moves(openId)).toEqual(['Trash']);
  });

  test('is not offered on a message that is a conversation of one', async ({ page }) => {
    await row(page, 'Weekly digest').click();
    await expect(reader(page).getByText('Weekly digest').first()).toBeVisible();
    await expect(page.getByTestId('thread-message-delete')).toHaveCount(0);
  });
});
