import { devices, expect, test } from '@playwright/test';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// The labels of a message (its IMAP keywords, which a filter can set) show as
// chips under its subject in the message list: on a phone too, where a
// message had to be opened to see them. Settings > Appearance turns them off.

const chips = (page, subject) => row(page, subject).locator('.fe-label-chip');

async function open(page) {
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  await installMailServer(page, {
    messages: [
      buildMessage(1, { subject: 'Invoice from the printer', labels: ['finance', 'todo'] }),
      buildMessage(2, { subject: 'No labels here' }),
      buildMessage(3, {
        subject: 'Labelled by every filter',
        labels: ['finance', 'todo', 'family', 'travel', 'school'],
      }),
    ],
  });
  await openMailbox(page, 'Invoice from the printer');
}

async function turnOff(page) {
  await page.goto('/mailbox/settings#appearance');
  const toggle = page.getByTestId('list-labels-toggle');
  await expect(toggle).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await page.goto('/mailbox#INBOX');
  await expect(row(page, 'Invoice from the printer')).toBeVisible({ timeout: 15_000 });
}

test.describe('on a phone', () => {
  // (a phone's screen and touch, in the browser of this project)
  const phone = { ...devices['Pixel 7'] };
  delete phone.defaultBrowserType;
  test.use(phone);

  test('a row shows its labels under the subject, and Settings turns them off', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'web-chromium', 'One phone is enough');
    await open(page);
    await expect(chips(page, 'Invoice from the printer')).toHaveText(['finance', 'todo']);
    await expect(chips(page, 'No labels here')).toHaveCount(0);
    // Three of many, and how many more
    const many = row(page, 'Labelled by every filter');
    await expect(many.locator('.fe-label-chip')).toHaveCount(3);
    await expect(many.getByTestId('row-labels')).toContainText('+2');

    // Under the subject, and inside the row and the screen
    const subject = await row(page, 'Invoice from the printer')
      .getByText('Invoice from the printer')
      .first()
      .boundingBox();
    const labels = await row(page, 'Invoice from the printer')
      .getByTestId('row-labels')
      .boundingBox();
    expect(labels.y).toBeGreaterThanOrEqual(subject.y + subject.height - 2);
    expect(labels.x + labels.width).toBeLessThanOrEqual(page.viewportSize().width);

    await turnOff(page);
    await expect(page.locator('.fe-label-chip')).toHaveCount(0);
  });
});

test('a wider window shows them too, until Settings turns them off', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The phone has its own test');
  await open(page);
  await expect(chips(page, 'Invoice from the printer')).toHaveText(['finance', 'todo']);
  await turnOff(page);
  await expect(page.locator('[data-conversation-row] .fe-label-chip')).toHaveCount(0);
});
