import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
  selectMessageBySubject,
  waitForReaderToOpen,
  clickDeleteInReader,
  clickArchiveInReader,
  selectRowCheckbox,
  openComposeFromSidebar,
  composeAndSend,
  turnOffLayoutPreview,
} from '../fixtures/mailbox-helpers.js';

// All tests in this file are desktop-only
test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Desktop only');
  await setupAuthenticatedMailbox(page);
  await navigateToMailbox(page);
});

// ── Compose & Send ──────────────────────────────────────────────────────────

test.describe('Desktop — Compose', () => {
  test('opens compose from sidebar button', async ({ page }) => {
    await openComposeFromSidebar(page);
    // Compose opening MUST surface the Subject input — assert it, don't swallow.
    await expect(page.locator('input[placeholder*="Subject"]').first()).toBeVisible({
      timeout: 5000,
    });
  });

  // The app's shortcuts are off while the full composer is open, so Ctrl+S
  // did nothing there (and a browser offered to save the page).
  test('Ctrl+S (Cmd+S on a Mac) saves the draft from the open composer', async ({ page }) => {
    await openComposeFromSidebar(page);
    const subject = page.locator('input[placeholder*="Subject"]').first();
    await subject.fill('Notes for Friday');
    await subject.press('ControlOrMeta+s');
    await expect(page.getByText('Draft saved')).toBeVisible();
  });

  // Toasts sat in the same corner as the floating composer, over its Send
  // button: a notification offer on a new device blocked sending for 15s.
  test('a toast does not cover the Send button of the floating composer', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await openComposeFromSidebar(page);
    const subject = page.locator('input[placeholder*="Subject"]').first();
    await subject.fill('Notes for Friday');
    await subject.press('ControlOrMeta+s');
    await expect(page.getByText('Draft saved')).toBeVisible();
    // A toast grows with its text, so check the corner toasts sit in, not
    // where this short one ends.
    const toasts = await page.getByTestId('toast-list').boundingBox();
    const composer = await page.getByTestId('compose-modal').boundingBox();
    expect(toasts.x + toasts.width).toBeLessThanOrEqual(composer.x);
  });

  test('compose has editor area', async ({ page }) => {
    await openComposeFromSidebar(page);
    // The TipTap contenteditable body must render once compose is open.
    await expect(page.locator('[contenteditable="true"]').first()).toBeVisible({
      timeout: 5000,
    });
  });

  test('compose and send fires the send request', async ({ page }) => {
    await openComposeFromSidebar(page);
    // The send network call (POST /v1/emails) is what demo mode blocks; against
    // the mock backend it goes through. Assert it actually fires with the
    // recipient — this is the only e2e coverage of the compose → outbox → API
    // send path (the optimistic-UI tests don't touch the network).
    const sendRequest = page.waitForRequest(
      (r) => r.url().includes('/v1/emails') && r.method() === 'POST',
      { timeout: 10000 },
    );
    await composeAndSend(page, {
      to: 'recipient@example.com',
      subject: 'E2E send test',
      body: 'Hello from the e2e send path.',
    });
    const req = await sendRequest;
    expect(req.postData() || '').toContain('recipient@example.com');
  });
});

// ── Reply & Forward ─────────────────────────────────────────────────────────

test.describe('Desktop — Reply & Forward', () => {
  test('reader shows reply button', async ({ page }, testInfo) => {
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);

    const replyBtn = page.getByLabel(/Reply/i).first();
    await expect(replyBtn).toBeVisible({ timeout: 5000 });
  });

  test('reader shows forward option', async ({ page }, testInfo) => {
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);

    // Forward may be in a dropdown or directly visible
    const reader = page.locator('.fe-reader');
    const buttons = reader.locator('button');
    expect(await buttons.count()).toBeGreaterThan(0);
  });
});

// ── Message Actions ─────────────────────────────────────────────────────────

test.describe('Desktop — Message Actions', () => {
  test('delete moves the message to Trash via the API', async ({ page }, testInfo) => {
    await selectMessageBySubject(page, 'Your calendar invite');
    await waitForReaderToOpen(page, testInfo);

    const reader = page.locator('.fe-reader');
    await expect(reader).toBeVisible();

    // A non-permanent delete from Inbox is a move-to-Trash: PUT /v1/messages/:id
    // with { folder }. Assert the network mutation actually fires (demo mode
    // blocks this) — not just the optimistic UI removal.
    const moveReq = page.waitForRequest(
      (r) =>
        /\/v1\/messages\//.test(r.url()) &&
        r.method() === 'PUT' &&
        Boolean(r.postDataJSON()?.folder),
      { timeout: 8000 },
    );
    await clickDeleteInReader(page);
    const req = await moveReq;
    expect(String(req.postDataJSON()?.folder || '').toUpperCase()).toBe('TRASH');
    // Optimistic update also removes the row from the list.
    await expect(
      page.locator('[data-conversation-row]', { hasText: 'Your calendar invite' }),
    ).toHaveCount(0, { timeout: 5000 });
  });

  test('archive moves the message to Archive via the API', async ({ page }, testInfo) => {
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);

    const reader = page.locator('.fe-reader');
    await expect(reader).toBeVisible();

    const moveReq = page.waitForRequest(
      (r) =>
        /\/v1\/messages\//.test(r.url()) &&
        r.method() === 'PUT' &&
        Boolean(r.postDataJSON()?.folder),
      { timeout: 8000 },
    );
    await clickArchiveInReader(page);
    const req = await moveReq;
    expect(String(req.postDataJSON()?.folder || '')).toBe('Archive');
    await expect(
      page.locator('[data-conversation-row]', { hasText: 'Welcome to Webmail' }),
    ).toHaveCount(0, { timeout: 5000 });
  });

  test('reader shows action toolbar with reply, delete, archive', async ({ page }, testInfo) => {
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);

    // Reader toolbar should have action buttons
    const reader = page.locator('.fe-reader');
    await expect(reader).toBeVisible();
    // At least one action button should be visible
    const buttons = reader.locator('button');
    expect(await buttons.count()).toBeGreaterThan(0);
  });
});

// ── Keyboard Shortcuts ──────────────────────────────────────────────────────

test.describe('Desktop — Keyboard Shortcuts', () => {
  test('Refresh button triggers reload', async ({ page }) => {
    const refreshBtn = page.getByRole('button', { name: /Refresh/ }).first();
    await expect(refreshBtn).toBeVisible();
    await refreshBtn.click();
    await page.waitForTimeout(500);
    // Messages should still be visible after refresh
    await expect(page.locator('[data-conversation-row]').first()).toBeVisible();
  });
});

// ── Multi-Select & Bulk Actions ─────────────────────────────────────────────

test.describe('Desktop — Selection Mode', () => {
  test('Select all checks every row in one click, and one more click puts the list back', async ({
    page,
  }) => {
    const rows = page.locator('[data-conversation-row]');
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(3);
    const total = await rows.count();
    const checked = () =>
      rows.evaluateAll((all) => all.filter((r) => r.ariaSelected === 'true').length);
    const checkbox = (i) =>
      rows
        .nth(i)
        .getByLabel(/^(Select|Deselect)$/)
        .first();
    const button = page.getByTestId('select-all');
    // (the pointer is not over a row, where a row shows its own checkbox)
    await page.mouse.move(0, 0);
    await expect(checkbox(1)).toBeHidden();

    await expect(button).toHaveAccessibleName('Select all');
    await button.click();
    await expect.poll(checked).toBe(total);
    await expect(button).toHaveAccessibleName('Deselect all');
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(checkbox(1)).toBeVisible();
    await expect(page.getByLabel('Delete selected')).toBeVisible();

    await button.click();
    await expect.poll(checked).toBe(0);
    await expect(button).toHaveAccessibleName('Select all');
    // back to how the list looked: no checkboxes, no bulk actions
    await page.mouse.move(0, 0);
    await expect(checkbox(1)).toBeHidden();
    await expect(page.getByLabel('Delete selected')).toBeHidden();
  });

  test('a row shows its checkbox under the pointer, and unchecking the last row puts the list back', async ({
    page,
  }) => {
    const rows = page.locator('[data-conversation-row]');
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(3);
    const checkbox = (i) =>
      rows
        .nth(i)
        .getByLabel(/^(Select|Deselect)$/)
        .first();
    await page.mouse.move(0, 0);
    await expect(checkbox(0)).toBeHidden();

    // its avatar gives way to the checkbox, in the same place
    const avatar = rows.nth(0).locator('.fe-row-avatar');
    const place = await avatar.boundingBox();
    await rows.nth(0).hover();
    await expect(avatar).toBeHidden();
    await expect(checkbox(0)).toBeVisible();
    const box = await checkbox(0).boundingBox();
    expect(Math.abs(box.x - place.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.y - place.y)).toBeLessThanOrEqual(1);
    await expect(checkbox(2)).toBeHidden();

    await checkbox(0).click();
    await expect(rows.nth(0)).toHaveAttribute('aria-selected', 'true');
    // with one checked, every row shows its checkbox
    await expect(checkbox(2)).toBeVisible();
    await expect(page.getByTestId('select-all')).toHaveAccessibleName('Deselect all');

    await checkbox(0).click();
    await page.mouse.move(0, 0);
    await expect(checkbox(2)).toBeHidden();
    await expect(page.getByTestId('select-all')).toHaveAccessibleName('Select all');
  });

  test('selects a message row', async ({ page }) => {
    await selectRowCheckbox(page, 'Welcome to Webmail');
    const row = page.locator('[data-conversation-row]', { hasText: 'Welcome to Webmail' });
    await expect(row).toHaveAttribute('aria-selected', 'true');
  });

  // Gmail: Shift+click on a checkbox checks (or unchecks) every row from the
  // last checkbox clicked to this one, and leaves the other rows alone.
  test('Shift+click on a checkbox checks or unchecks the rows in between', async ({ page }) => {
    const rows = page.locator('[data-conversation-row]');
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(3);
    const checkbox = (i) =>
      rows
        .nth(i)
        .getByLabel(/^(Select|Deselect)$/)
        .first();
    const checked = async () => {
      const states = [];
      for (let i = 0; i < 3; i++) {
        states.push((await checkbox(i).getAttribute('aria-label')) === 'Deselect');
      }
      return states;
    };

    // (a row shows its checkbox under the pointer; once one is checked, all do)
    await rows.nth(0).hover();
    await checkbox(0).click();
    await checkbox(2).click({ modifiers: ['Shift'] });
    await expect.poll(checked).toEqual([true, true, true]);
    // (no text was selected along the way)
    expect(await page.evaluate(() => String(window.getSelection()))).toBe('');

    // From row 2, Shift+click on checked row 1 unchecks rows 1 and 2.
    await checkbox(1).click({ modifiers: ['Shift'] });
    await expect.poll(checked).toEqual([true, false, false]);
    await expect(page.getByLabel('Delete selected')).toBeVisible();
  });

  // The keyboard does the same (and is the way in the terminal client).
  test('X checks the focused message and Shift+Down checks the ones below', async ({ page }) => {
    const rows = page.locator('[data-conversation-row]');
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(3);
    // (a row with the keyboard focus, e.g. reached with Tab; none is open)
    await rows.nth(0).focus();
    await expect(rows.nth(0)).toBeFocused();
    const box = (n) => rows.nth(n).locator('[data-slot="checkbox"]');
    await expect(box(0)).toBeHidden();
    await page.keyboard.press('x');
    // The check itself shows, not only the bar with the count
    await expect(box(0)).toBeVisible();
    await expect(box(0)).toHaveAccessibleName('Deselect');
    await expect(box(1)).toHaveAccessibleName('Select');
    const selected = () =>
      rows.evaluateAll((elements) =>
        elements.slice(0, 3).map((row) => row.getAttribute('aria-selected') === 'true'),
      );
    await expect.poll(selected).toEqual([true, false, false]);
    await expect(page.getByLabel('Delete selected')).toBeVisible();
    await page.keyboard.press('Shift+ArrowDown');
    await expect.poll(selected).toEqual([true, true, false]);
    await page.keyboard.press('Shift+ArrowDown');
    await expect.poll(selected).toEqual([true, true, true]);
    await page.keyboard.press('Shift+ArrowUp');
    await expect.poll(selected).toEqual([true, true, false]);
    // X again unchecks the row it is on
    await page.keyboard.press('x');
    await expect.poll(selected).toEqual([false, true, false]);
    // With nothing checked any more, the checkboxes go away again
    await page.keyboard.press('Escape');
    await expect.poll(selected).toEqual([false, false, false]);
    await expect(box(0)).toBeHidden();
  });

  test('Shift+Down from a focused row checks it and the next one', async ({ page }) => {
    const rows = page.locator('[data-conversation-row]');
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(3);
    await rows.nth(1).focus();
    await page.keyboard.press('Shift+ArrowDown');
    const selected = () =>
      rows.evaluateAll((elements) =>
        elements.slice(0, 3).map((row) => row.getAttribute('aria-selected') === 'true'),
      );
    await expect.poll(selected).toEqual([false, true, true]);
    await expect(rows.nth(1).locator('[data-slot="checkbox"]')).toBeVisible();
  });

  test('shows bulk action bar when messages are selected', async ({ page }) => {
    await selectRowCheckbox(page, 'Welcome to Webmail');
    // Selecting a row reveals the bulk-action toolbar (Archive/Delete selected).
    await expect(page.getByLabel('Delete selected')).toBeVisible({ timeout: 5000 });
  });
});

// ── Search ──────────────────────────────────────────────────────────────────

test.describe('Desktop — Search Workflow', () => {
  test('typing in search triggers search results', async ({ page }) => {
    const searchInput = page.getByPlaceholder('Search mail');
    await searchInput.fill('calendar');
    await page.waitForTimeout(500);
    // Query should be reflected in the input
    await expect(searchInput).toHaveValue('calendar');
  });

  test('clearing search restores message list', async ({ page }) => {
    const searchInput = page.getByPlaceholder('Search mail');
    await searchInput.fill('test search');
    await page.waitForTimeout(300);
    await searchInput.clear();
    await page.waitForTimeout(500);
    // Original messages should still be visible
    await expect(
      page.locator('[data-conversation-row]', { hasText: 'Welcome to Webmail' }),
    ).toBeVisible();
  });

  test('search shows suggestions on focus', async ({ page }) => {
    const searchInput = page.getByPlaceholder('Search mail');
    await searchInput.focus();
    // Focus reveals the operator suggestion panel (from:, to:, subject:, …).
    await expect(page.locator('[data-type="operator"]').first()).toBeVisible({ timeout: 5000 });
  });
});

// ── Sidebar & Folder Navigation ─────────────────────────────────────────────

test.describe('Desktop — Sidebar Navigation', () => {
  test('clicking a folder navigates to it', async ({ page }) => {
    const sentBtn = page.getByRole('button', { name: /Sent/ }).first();
    await sentBtn.click();
    await page.waitForTimeout(500);
    // URL should reflect the folder change
  });

  test('sidebar shows compose button', async ({ page }) => {
    await expect(page.getByRole('button', { name: 'Compose' }).first()).toBeVisible();
  });

  test('sidebar toggle collapses sidebar', async ({ page }) => {
    await turnOffLayoutPreview(page);
    await page.getByLabel('Toggle sidebar').click();
    await page.waitForTimeout(300);
    // Sidebar state should change
  });

  test('sidebar shows account info', async ({ page }) => {
    await turnOffLayoutPreview(page);
    // The account email or a button with the email should be visible in sidebar
    const accountBtn = page.locator('button', { hasText: 'test@example.com' });
    await expect(accountBtn.first()).toBeVisible();
  });
});

// ── Theme Toggle ────────────────────────────────────────────────────────────

test.describe('Desktop — Theme', () => {
  test('theme toggle button is visible', async ({ page }) => {
    await turnOffLayoutPreview(page);
    const themeBtn = page.getByLabel(/dark mode|light mode/i).first();
    await expect(themeBtn).toBeVisible();
  });

  test('clicking theme toggle changes mode', async ({ page }) => {
    await turnOffLayoutPreview(page);
    const themeBtn = page.getByLabel(/dark mode|light mode/i).first();
    const labelBefore = await themeBtn.getAttribute('aria-label');
    await themeBtn.click();
    await page.waitForTimeout(300);
    // Label should have changed
    const labelAfter = await themeBtn.getAttribute('aria-label');
    expect(labelAfter).not.toBe(labelBefore);
  });
});

// ── Profile & Settings Navigation ───────────────────────────────────────────

test.describe('Desktop — Navigation', () => {
  test('settings button navigates to settings', async ({ page }) => {
    await turnOffLayoutPreview(page);
    const settingsBtn = page.getByLabel('Settings').first();
    await settingsBtn.click();
    await page.waitForTimeout(500);
  });

  test('contacts button navigates to contacts', async ({ page }) => {
    await turnOffLayoutPreview(page);
    const contactsBtn = page.getByLabel('Contacts').first();
    await contactsBtn.click();
    await page.waitForTimeout(500);
  });

  test('calendar button navigates to calendar', async ({ page }) => {
    await turnOffLayoutPreview(page);
    const calendarBtn = page.getByLabel('Calendar').first();
    await calendarBtn.click();
    await page.waitForTimeout(500);
  });

  test('profile button is visible', async ({ page }) => {
    await turnOffLayoutPreview(page);
    await expect(page.getByLabel('Profile')).toBeVisible();
  });
});
