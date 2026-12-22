import { expect } from '@playwright/test';
import { mockFolders, mockMessages, mockMessageBodies } from './mockData.js';

/**
 * Set up authenticated session with mock API routes.
 * Intercepts API calls so tests run without a real backend.
 */
export async function setupAuthenticatedMailbox(page) {
  // page.route does not cover WebSockets, so without this the app signs in to
  // the real server with the fake credentials. The newest route wins: a spec
  // that answers the socket itself registers its own after this call.
  await page.routeWebSocket(/\/v1\/ws/, () => {});

  // Set auth tokens in localStorage before navigating
  // Uses the webmail_ prefix that the storage layer expects
  await page.addInitScript(() => {
    // Init scripts also run inside the sandboxed email iframe, where storage
    // access throws. That is expected there, not an app error.
    try {
      localStorage.setItem('webmail_authToken', 'mock-auth-token-12345');
      localStorage.setItem('webmail_email', 'test@example.com');
      localStorage.setItem('webmail_alias_auth', 'test@example.com:mock-password');
      // Tab-scoped keys (also checked via sessionStorage)
      sessionStorage.setItem('alias_auth', 'test@example.com:mock-password');
      sessionStorage.setItem('email', 'test@example.com');
      sessionStorage.setItem('authToken', 'mock-auth-token-12345');
    } catch {
      // sandboxed frame
    }
  });

  // The web updater polls GitHub for the latest release. A local build is
  // usually behind it, so the real answer triggers an app reload a second or so
  // after boot and closes whatever the test had open. A 404 reads as no update.
  await page.route('https://api.github.com/**', (route) =>
    route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }),
  );

  // Mock API endpoints — the app calls https://api.forwardemail.net/v1/...
  await page.route('**/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();

    // Asked before a password is sent: the test account is on Forward Email
    if (path === '/v1/mail-route') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ route: 'forwardemail' }),
      });
    }

    // Folders
    if (path.includes('/v1/folders') || path.includes('/Folders')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(mockFolders),
      });
    }

    // Messages list
    if (
      path.includes('/v1/messages') &&
      method === 'GET' &&
      !path.match(/\/v1\/messages\/[^/]+$/)
    ) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(mockMessages),
      });
    }

    // Single message body
    if (path.match(/\/v1\/messages\/([^/]+)$/) && method === 'GET') {
      const id = path.split('/').pop();
      const body = mockMessageBodies[id] || { html: '<p>Message body</p>', attachments: [] };
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    }

    // Message mutations (PUT - toggle read/star, DELETE)
    if (path.includes('/v1/messages') && (method === 'PUT' || method === 'DELETE')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true }),
      });
    }

    // Send message
    if (path.includes('/v1/messages') && method === 'POST') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'sent-msg-1', success: true }),
      });
    }

    // Settings
    if (path.includes('/v1/settings')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({}),
      });
    }

    // Search
    if (path.includes('/v1/search')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(mockMessages),
      });
    }

    // Default: pass through or return empty
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });

  // Also mock the Remote.request pattern (JMAP-style)
  await page.route('**/api/**', async (route) => {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ Result: {} }),
    });
  });
}

/**
 * Navigate to mailbox and wait for messages to load.
 */
/**
 * Wait until the app has finished starting on the current page
 * (window.__appBootstrapped, set at the end of bootstrap in main.ts).
 */
export async function waitForAppBoot(page, timeout = 15_000) {
  await page.waitForFunction(() => window.__appBootstrapped === true, null, { timeout });
}

/** Sign in without the setup dialog a first sign-in on a device brings. */
export const skipFirstRun = (page) =>
  page.evaluate(() => localStorage.setItem('webmail_first_run', 'done'));

export async function navigateToMailbox(page) {
  // First go to the root to let addInitScript set localStorage
  await page.goto('/');
  // The app is a dynamic import (src/boot.ts), so `load` can fire before it
  // has started. Navigating on right away cancels its chunk loads, and the
  // errors from that page would be counted against the next one.
  await waitForAppBoot(page);
  // Then navigate to mailbox — the app should see the auth tokens
  await page.goto('/mailbox#INBOX');
  // Wait for the message list to render — or at least the mailbox shell
  await page.waitForSelector(
    '[data-conversation-row], .fe-message-list-wrapper, .fe-mailbox-wrapper',
    { timeout: 15_000 },
  );
  await page.waitForTimeout(1000);
}

/**
 * Run the test with Settings > Appearance > Layout preview turned
 * off. The preview is the default on desktop and web, so tests that check the
 * top bar, its buttons or the quick actions of the pre-preview reader pin it.
 * Call it before the page loads; if a page is already open it is reloaded so
 * the setting takes effect.
 */
export async function turnOffLayoutPreview(page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('webmail_layout_preview', 'false');
    } catch {
      // sandboxed email frame
    }
  });
  if (page.url() !== 'about:blank') {
    await page.reload();
    await waitForAppBoot(page);
  }
}

/**
 * The two desktop layouts. The desktop look is the default; the classic
 * layout is what Settings > Appearance > Layout preview turned off gives.
 * Account flows run in both, since each has its own account controls: the
 * account rail at the window's edge, or the menu at the sidebar's foot.
 */
export const LAYOUTS = ['desktop look', 'classic layout'];

export async function useLayout(page, layout) {
  if (layout === 'classic layout') await turnOffLayoutPreview(page);
}

const inDesktopLook = (page) =>
  page.evaluate(() => document.documentElement.hasAttribute('data-layout-preview'));

const accountRailAvatar = (page, email) =>
  page.getByTestId('account-rail').locator(`[data-account="${email}"]`);

// The classic layout's account menu opens from the sidebar's foot.
const classicAccountButton = (page) => page.locator('[data-fe-account] > button').first();

/** Switch to a signed-in account through the layout's own account controls. */
export async function switchAccount(page, email) {
  if (await inDesktopLook(page)) {
    await accountRailAvatar(page, email).click();
  } else {
    await classicAccountButton(page).click();
    await page.locator('.fe-account-menu').getByRole('button', { name: email }).click();
  }
  await expectCurrentAccount(page, email);
}

/** The account the layout's account controls show as the current one. */
export async function expectCurrentAccount(page, email, options = {}) {
  if (await inDesktopLook(page)) {
    await expect(accountRailAvatar(page, email)).toHaveAttribute('aria-current', 'true', options);
  } else {
    await expect(classicAccountButton(page)).toContainText(email, options);
  }
}

/**
 * Whether the layout's account controls offer `email`: an avatar on the rail,
 * or a line (or Sign out button) in the classic account menu.
 */
export async function expectAccountListed(page, email, listed = true) {
  if (await inDesktopLook(page)) {
    await expect(accountRailAvatar(page, email)).toHaveCount(listed ? 1 : 0);
    return;
  }
  await classicAccountButton(page).click();
  const menu = page.locator('.fe-account-menu');
  await expect(menu).toBeVisible();
  const entry = menu.getByRole('button', { name: email });
  if (listed) await expect(entry.first()).toBeVisible();
  else await expect(entry).toHaveCount(0);
  // (the open menu lays a backdrop over the page, its own button included)
  await menu.locator('xpath=preceding-sibling::*[@role="presentation"][1]').click();
  await expect(menu).toBeHidden();
}

/** Start adding another account from the layout's account controls. */
export async function startAddingAccount(page) {
  if (await inDesktopLook(page)) {
    await page.getByTestId('account-rail-add').click();
  } else {
    await classicAccountButton(page).click();
    await page.getByRole('button', { name: 'Add account' }).click();
  }
}

/** Sign out of the current account, which is `email`. */
export async function signOutCurrentAccount(page, email) {
  if (await inDesktopLook(page)) {
    await accountRailAvatar(page, email).click();
    await page.getByTestId('account-rail-sign-out').click();
  } else {
    await classicAccountButton(page).click();
    await page.getByRole('button', { name: `Sign out ${email}` }).click();
  }
}

/**
 * Check if we're in mobile viewport.
 */
export function isMobileProject(testInfo) {
  return testInfo.project.name.startsWith('mobile');
}

/**
 * Select a message by subject text.
 */
export async function selectMessageBySubject(page, subject) {
  const row = page.locator(`[data-conversation-row]`, { hasText: subject }).first();
  await expect(row).toBeVisible();
  await row.click();
  return row;
}

/**
 * Wait for the reader/message body to appear.
 */
export async function waitForReaderToOpen(page, testInfo) {
  if (isMobileProject(testInfo)) {
    // Mobile: reader takes over the screen
    await page.waitForSelector('.mobile-reader .fe-reader, .fe-reader', { timeout: 5_000 });
  } else {
    // Desktop: reader panel appears alongside the list
    await page.waitForSelector('.fe-reader', { timeout: 5_000 });
  }
}

/**
 * Open compose modal.
 */
export async function openCompose(page, testInfo) {
  if (isMobileProject(testInfo)) {
    // Mobile: use the tab bar compose button
    const composeBtn = page.locator('.fe-mobile-tab', { hasText: 'Compose' });
    if (await composeBtn.isVisible()) {
      await composeBtn.click();
    } else {
      // Fallback: FAB
      await page.getByLabel('Compose').click();
    }
  } else {
    // Desktop: Cmd+N or button
    await page.keyboard.press('Meta+n');
  }
  // Wait for compose modal
  await page.waitForSelector('[class*="inset-0"][class*="flex-col"]', { timeout: 5_000 });
}

/**
 * Fill and send a compose message.
 */
export async function composeAndSend(page, { to, subject, body }) {
  // Fill the To field. Match the compose recipient input by its exact 'To'
  // placeholder — a broad input[type=email] selector also matches the hidden
  // login form's email field (placeholder "you@example.com"), which sits
  // earlier in the DOM and is not visible.
  const toInput = page.getByPlaceholder('To', { exact: true });
  await toInput.fill(to);
  await toInput.press('Enter'); // commit the recipient chip

  // Fill subject
  const subjectInput = page.getByPlaceholder('Subject').first();
  await subjectInput.fill(subject);

  // Fill body (TipTap editor)
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.fill(body);

  // Click the primary Send button (exact, so it doesn't match "Send & Archive"
  // or "Schedule Send").
  await page.getByRole('button', { name: 'Send', exact: true }).first().click();
}

/**
 * Go back from reader to list (mobile).
 */
export async function goBackToList(page) {
  const backBtn = page.getByLabel('Back to list');
  if (await backBtn.isVisible()) {
    await backBtn.click();
  }
}

/**
 * Click the reply button in the reader toolbar.
 */
export async function clickReplyButton(page) {
  // The reply button may be in the reader backbar or toolbar
  const replyBtn = page.getByLabel(/Reply(?! All)/i).first();
  await replyBtn.click();
  // Wait for compose to open
  await page.waitForTimeout(500);
}

/**
 * Click the forward button in the reader toolbar.
 */
export async function clickForwardButton(page) {
  const fwdBtn = page.getByLabel(/Forward/i).first();
  await fwdBtn.click();
  await page.waitForTimeout(500);
}

/**
 * Toggle star on a message row by subject.
 */
export async function toggleStarBySubject(page, subject) {
  const row = page.locator('[data-conversation-row]', { hasText: subject }).first();
  await expect(row).toBeVisible();
  return row;
}

/**
 * Click the delete button in the reader toolbar.
 */
export async function clickDeleteInReader(page) {
  // (the bulk-action bar's Delete selected is in the page, hidden, too)
  const deleteBtn = page
    .getByLabel(/Delete/i)
    .filter({ visible: true })
    .first();
  await deleteBtn.click();
  await page.waitForTimeout(300);
}

/**
 * Click the archive button in the reader toolbar.
 */
export async function clickArchiveInReader(page) {
  const archiveBtn = page
    .getByLabel(/Archive/i)
    .filter({ visible: true })
    .first();
  await archiveBtn.click();
  await page.waitForTimeout(300);
}

/**
 * Check one message row. On a desktop the row's avatar gives way to its
 * checkbox under the pointer; the checkbox is always there in the classic
 * view and on a phone.
 */
export async function selectRowCheckbox(page, subject) {
  const row = page.locator('[data-conversation-row]', { hasText: subject }).first();
  await row.hover();
  const checkbox = row.getByLabel(/^(Select|Deselect)$/).first();
  await checkbox.click();
  await page.waitForTimeout(200);
}

/**
 * Open compose via the sidebar Compose button.
 */
export async function openComposeFromSidebar(page) {
  await page.getByRole('button', { name: 'Compose' }).first().click();
  await page.waitForTimeout(500);
}
