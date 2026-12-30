import { expect, test } from '@playwright/test';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// The window is resized with a message open. The reader's row of actions is
// refitted to each width, and nothing is raised as an error for it.

test('resizing the window with a message open raises no error', async ({ page, isMobile }) => {
  test.skip(isMobile, 'A window is resized on a desktop');
  test.setTimeout(90_000);
  const errors = [];
  page.on('console', (message) => {
    // (a failed request is the mock server's, and says nothing of the page)
    if (message.type() === 'error' && !/Failed to load resource/.test(message.text()))
      errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.__raised = [];
    window.addEventListener('error', (event) => window.__raised.push(event.message));
  });
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  await installMailServer(page, {
    messages: Array.from({ length: 30 }, (_, i) => buildMessage(i + 1)),
  });
  await openMailbox(page, 'Message 0001');
  await row(page, 'Message 0002').click();
  const toolbar = page.getByTestId('reader-toolbar');
  await expect(toolbar).toBeVisible();
  const actions = () => toolbar.locator('button:visible').count();
  const wide = await actions();

  // Dragged narrower and wider again, a few pixels at a time
  for (const width of [1280, 1100, 900, 760, 900, 1000, 1150, 1280, 1500, 1280]) {
    for (let step = 0; step < 6; step += 1) {
      await page.setViewportSize({ width: width - step * 13, height: 720 - step * 7 });
      await page.waitForTimeout(50);
    }
  }
  await page.setViewportSize({ width: 1280, height: 720 });

  // The row was refitted: as many actions as before at this width
  await expect.poll(actions).toBe(wide);
  expect(await page.evaluate(() => window.__raised)).toEqual([]);
  expect(errors).toEqual([]);
  await expect(page.getByText('Something went wrong').first()).toBeHidden();
});
