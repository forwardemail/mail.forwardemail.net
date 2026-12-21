import { expect, test } from '@playwright/test';

const row = (page, title) =>
  page.getByTestId('tasks-compact').getByTestId('task-row').filter({ hasText: title });

/** "Add to tasks" is in the reader's message actions menu. */
async function openAddToTask(page) {
  await page.getByRole('button', { name: 'Message actions' }).first().click();
  await page.getByTestId('action-menu-add-task').click();
}

// The app's service worker would fetch for the page, past the routes above.
test.use({ serviceWorkers: 'block' });

// The demo has a few tasks of its own, and refuses changes. The phone smoke
// test on real devices (e2e-mobile) walks the same steps.
test.describe('demo tasks on a phone', () => {
  test.beforeEach(async ({ page, isMobile }) => {
    if (!isMobile) await page.setViewportSize({ width: 600, height: 900 });
    // The demo answers in the app; nothing may reach a real server.
    await page.route('https://api.github.com/**', (route) =>
      route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }),
    );
    await page.route('**/v1/**', (route) => route.abort());
    await page.goto('/');
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Try Demo' }).click();
    await expect(page.locator('[data-testid="message-row"]:visible').first()).toBeVisible({
      timeout: 15000,
    });
  });

  test('shows them by day, opens one in a sheet, and puts a tick back', async ({ page }) => {
    await page.goto('/calendar#tasks');
    const compact = page.getByTestId('tasks-compact');
    await expect(compact).toBeVisible({ timeout: 15000 });
    await expect(compact.getByTestId('tasks-group-overdue')).toContainText('Renew the domain');
    await expect(compact.getByTestId('tasks-group-today')).toContainText(
      'Reply to Alice about the roadmap',
    );
    await expect(compact).not.toContainText('Team Meeting');

    await row(page, 'Reply to Alice about the roadmap').getByTestId('task-title').click();
    const sheet = page.getByRole('dialog', { name: 'Task details' });
    await expect(sheet.getByTestId('task-detail-title')).toHaveValue(
      'Reply to Alice about the roadmap',
    );
    await sheet.getByTestId('task-detail-close').click();
    await expect(sheet).toHaveCount(0);

    // The demo refuses the change, so the tick is taken back and it says why.
    const task = row(page, 'Book flights for the offsite');
    await compact.getByTestId('tasks-view-upcoming').click();
    await task.getByTestId('task-check').click();
    await expect(
      page.getByText(/isn.t available in the demo|cannot be changed in the demo/i).first(),
    ).toBeVisible();
    await expect(task.locator('[data-checked]')).toHaveAttribute('data-checked', 'false');
  });

  test('Add to tasks opens as a sheet from the message actions', async ({ page }) => {
    await page.locator('[data-testid="message-row"]:visible').first().click();
    await openAddToTask(page);
    const sheet = page.getByTestId('add-task-popover');
    await expect(sheet).toHaveAttribute('data-layout', 'sheet');
    await expect(sheet.getByTestId('add-task-title')).not.toHaveValue('');
  });

  test('Add to tasks stays open while the message is marked read behind it', async ({ page }) => {
    // Marked read a moment after it is opened, as Settings > Reading allows.
    await page.evaluate(() => localStorage.setItem('webmail_mark_read_delay', '1500'));
    const unread = page.locator('[data-testid="message-row"][data-unread="true"]:visible').first();
    const id = await unread.getAttribute('data-message-id');
    await unread.click();
    await openAddToTask(page);
    const sheet = page.getByTestId('add-task-popover');
    await expect(sheet).toBeVisible();
    const title = await sheet.getByTestId('add-task-title').inputValue();

    await expect(page.locator(`[data-message-id="${id}"]`).first()).toHaveAttribute(
      'data-unread',
      'false',
    );
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('add-task-title')).toHaveValue(title);
  });
});
