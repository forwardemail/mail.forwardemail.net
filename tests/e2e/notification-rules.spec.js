import { expect, test } from '@playwright/test';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  ACCOUNT,
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// Settings > General > New mail notifications: quiet hours, and which
// accounts may alert. Both hold back the system notification and the in-app
// toast. The mail itself still arrives.

// Only Chromium's new headless mode reports a granted permission as granted.
test.use({ channel: 'chromium' });

const SECOND = 'second@example.com';
const NOON = new Date(2026, 9, 5, 12, 0, 0);
const NIGHT = new Date(2026, 9, 5, 23, 30, 0);

const rulesIn = (page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem('webmail_notification_rules') || 'null'));
const shown = (page) => page.evaluate(() => window.__shownNotifications);
const focus = (page, focused) =>
  page.evaluate((value) => {
    window.__appFocused = value;
  }, focused);

/** Record system notifications, and let a test say whether the window has focus. */
async function watchNotifications(page) {
  await page.addInitScript(() => {
    window.__appFocused = true;
    Document.prototype.hasFocus = () => window.__appFocused;
    window.__shownNotifications = [];
    const proto = window.ServiceWorkerRegistration?.prototype;
    if (proto?.showNotification) {
      proto.showNotification = async (title) => void window.__shownNotifications.push(title);
    }
    if (window.Notification) {
      const Original = window.Notification;
      const Recorded = function (title) {
        window.__shownNotifications.push(title);
        return { close() {}, addEventListener() {} };
      };
      Object.defineProperty(Recorded, 'permission', { get: () => Original.permission });
      Recorded.requestPermission = (...args) => Original.requestPermission(...args);
      window.Notification = Recorded;
    }
  });
}

/** Mail that reaches the server, and the event the server sends about it. */
function deliver(server, socket, n, subject) {
  const message = buildMessage(n, {
    subject,
    unread: true,
    from: [{ address: 'alice@example.org', name: 'Alice Sender' }],
    // Newer than everything listed so far
    date: new Date(Date.UTC(2026, 9, 5, 0, n - 100)).toISOString(),
  });
  server.add(message);
  socket.sendTo(ACCOUNT, {
    event: 'newMessage',
    mailbox: 'INBOX',
    message: {
      id: message.id,
      uid: n,
      from: { text: 'Alice Sender <alice@example.org>' },
      subject,
      snippet: message.snippet,
    },
  });
}

let server;
let socket;

test.beforeEach(async ({ page, context, baseURL }) => {
  await context.grantPermissions(['notifications'], { origin: baseURL });
  await setupAuthenticatedMailbox(page);
  socket = await installMockSocket(page);
  server = await installMailServer(page, { messages: [buildMessage(1), buildMessage(2)] });
  await watchNotifications(page);
});

async function openNotificationSettings(page) {
  await page.goto('/mailbox/settings#general');
  const rules = page.getByTestId('notification-rules');
  await expect(rules).toBeVisible({ timeout: 15_000 });
  return rules;
}

async function openInbox(page) {
  const before = socket.connectedCount();
  await openMailbox(page, 'Message 0001');
  await expect.poll(() => socket.connectedCount()).toBeGreaterThan(before);
}

test('quiet hours past midnight hold back the alert, not the mail', async ({ page }) => {
  await page.clock.setFixedTime(NIGHT);
  await openNotificationSettings(page);
  // Off until asked for, so the times are not shown yet.
  await expect(page.getByTestId('quiet-hours-toggle')).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('quiet-hours-from')).toHaveCount(0);

  await page.getByTestId('quiet-hours-toggle').click();
  await expect(page.getByTestId('quiet-hours-from')).toHaveValue('22:00');
  await expect(page.getByTestId('quiet-hours-to')).toHaveValue('07:00');

  await openInbox(page);
  await focus(page, false);
  deliver(server, socket, 101, 'Sent at half past eleven');
  await expect(row(page, 'Sent at half past eleven')).toBeVisible({ timeout: 15_000 });
  expect(await shown(page)).toEqual([]);

  // With the app in front it would be a toast, and that is held back too.
  await focus(page, true);
  deliver(server, socket, 102, 'Sent a little later');
  await expect(row(page, 'Sent a little later')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('New email from Alice Sender')).toHaveCount(0);
  expect(await shown(page)).toEqual([]);

  // The same mail once the quiet hours are over
  await page.clock.setFixedTime(NOON);
  await focus(page, false);
  deliver(server, socket, 103, 'Sent at noon');
  await expect.poll(() => shown(page)).toEqual(['Alice Sender']);
});

test('the hours chosen are kept, and a cleared time falls back to the usual one', async ({
  page,
}) => {
  await openNotificationSettings(page);
  await page.getByTestId('quiet-hours-toggle').click();
  await page.getByTestId('quiet-hours-from').fill('09:15');
  await page.getByTestId('quiet-hours-to').fill('17:45');
  await page.getByTestId('quiet-hours-to').blur();
  await expect
    .poll(async () => (await rulesIn(page))?.quietHours)
    .toEqual({ enabled: true, from: '09:15', to: '17:45' });

  await page.reload();
  await expect(page.getByTestId('quiet-hours-from')).toHaveValue('09:15', { timeout: 15_000 });
  await expect(page.getByTestId('quiet-hours-to')).toHaveValue('17:45');

  await page.getByTestId('quiet-hours-from').fill('');
  await page.getByTestId('quiet-hours-from').blur();
  await expect.poll(async () => (await rulesIn(page)).quietHours.from).toBe('22:00');
});

test('with one account there is nothing to choose between', async ({ page }) => {
  await openNotificationSettings(page);
  await expect(page.getByTestId('notify-account')).toHaveCount(0);
});

test('an account that is unticked stays quiet until it is ticked again', async ({ page }) => {
  await page.addInitScript(
    ([first, second]) => {
      try {
        localStorage.setItem(
          'webmail_accounts',
          JSON.stringify(
            [first, second].map((email) => ({ email, aliasAuth: `${email}:mock-password` })),
          ),
        );
      } catch {
        // sandboxed email frame
      }
    },
    [ACCOUNT, SECOND],
  );
  const rules = await openNotificationSettings(page);
  const choices = rules.getByTestId('notify-account');
  await expect(choices).toHaveCount(2);
  const mine = rules.locator('label', { hasText: ACCOUNT }).getByTestId('notify-account');
  const other = rules.locator('label', { hasText: SECOND }).getByTestId('notify-account');
  await expect(mine).toHaveAttribute('aria-checked', 'true');
  await mine.click();
  await expect(mine).toHaveAttribute('aria-checked', 'false');
  await expect(other).toHaveAttribute('aria-checked', 'true');
  expect((await rulesIn(page)).mutedAccounts).toEqual([ACCOUNT]);

  await openInbox(page);
  await focus(page, false);
  deliver(server, socket, 111, 'While this account is quiet');
  await expect(row(page, 'While this account is quiet')).toBeVisible({ timeout: 15_000 });
  expect(await shown(page)).toEqual([]);

  await openNotificationSettings(page);
  await expect(mine).toHaveAttribute('aria-checked', 'false');
  await mine.click();
  await openInbox(page);
  await focus(page, false);
  deliver(server, socket, 112, 'Once it may alert again');
  await expect.poll(() => shown(page)).toEqual(['Alice Sender']);
});
