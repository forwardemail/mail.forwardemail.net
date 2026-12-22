/**
 * Compose windows of the desktop app. The Tauri globals are stubbed to record
 * the windows the app opens; a web build carries no Tauri events, so what a
 * window is handed is covered in tests/unit/mailbox-actions.test.ts.
 */
import { expect, test } from '@playwright/test';
import {
  isMobileProject,
  navigateToMailbox,
  setupAuthenticatedMailbox,
} from '../fixtures/mailbox-helpers.js';

const PIN = '135790';

test('a mailto: link waits for App Lock before its compose window opens', async ({
  page,
}, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Desktop app only');
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    window.__openedWindows = 0;
    window.__TAURI_OS_PLUGIN_INTERNALS__ = { platform: 'linux' };
    window.__TAURI_INTERNALS__ = {
      invoke: async (command) => {
        if (command === 'plugin:webview|create_webview_window') window.__openedWindows += 1;
        return null;
      },
      transformCallback: () => 0,
      unregisterCallback() {},
      convertFileSrc: (path) => path,
      postMessage() {},
      metadata: {
        currentWindow: { label: 'main' },
        currentWebview: { label: 'main', windowLabel: 'main' },
        windows: [{ label: 'main' }],
        webviews: [{ label: 'main', windowLabel: 'main' }],
      },
      plugins: {},
    };
  });
  const openedWindows = () => page.evaluate(() => window.__openedWindows);
  await setupAuthenticatedMailbox(page);
  await navigateToMailbox(page);

  await page.goto('/mailbox/settings#privacy');
  await page.getByRole('button', { name: 'Enable App Lock' }).click();
  await page.getByPlaceholder(/Enter \d-digit PIN/).fill(PIN);
  await page.getByPlaceholder('Confirm PIN').fill(PIN);
  await page.getByRole('button', { name: 'Set PIN & Enable' }).click();
  await expect(page.getByText('App lock enabled successfully')).toBeVisible({ timeout: 30_000 });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('fe:lock-app')));
  await expect(page.getByText('Enter your PIN to unlock')).toBeVisible();

  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('app:deep-link', { detail: { url: 'mailto:someone@example.com' } }),
    ),
  );
  await page.waitForTimeout(1000);
  expect(await openedWindows()).toBe(0);

  const pad = page.getByRole('group', { name: 'PIN keypad' });
  for (const digit of PIN) await pad.getByRole('button', { name: digit, exact: true }).click();
  await expect.poll(openedWindows, { timeout: 30_000 }).toBe(1);
});
