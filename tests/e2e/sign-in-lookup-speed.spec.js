/**
 * Adding an account at another provider in the desktop app: how long the
 * form waits before the server fields are filled, and that a slow lookup can
 * be cancelled. The real app runs in Chromium with the mail engine handed
 * in as the terminal client does it, answering from a script with set
 * delays; the API's /v1/mail-route answer is held back the same way.
 */
import { expect, test } from '@playwright/test';
import { isMobileProject } from '../fixtures/mailbox-helpers.js';

// A slow day: the engine's mail exchanger lookup and the API each take a
// while, and the settings lookup takes as long as each test says.
const ENGINE_ROUTE_MS = 600;
const API_MS = 500;

test.beforeEach(({ page }, testInfo) => {
  void page;
  test.skip(isMobileProject(testInfo), 'The custom server form is for a computer');
});

async function desktopApp(page, { settingsMs = 0, hangSettings = false } = {}) {
  await page.addInitScript(
    ({ routeMs, settingsMs, hangSettings }) => {
      window.__engineCalls = [];
      // The email frame check already said yes this session: the form offers
      // other providers.
      sessionStorage.setItem('fe_opaque_frame_support', '1');
      // Timed in the page, from the click on Continue.
      document.addEventListener(
        'click',
        (event) => {
          if (event.target.closest?.('button[type="submit"]'))
            window.__clickedAt = performance.now();
        },
        true,
      );
      const later = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));
      // The engine as the terminal client hands it to the app (a web build
      // has no Tauri bridge to stub).
      window.__forwardemailEngine = {
        present: true,
        installCommand: '',
        invoke: async (cmd, args) => {
          if (cmd === 'mail_enabled') return true;
          if (cmd === 'oauth_providers') return [];
          if (cmd === 'mail_route' || cmd === 'mail_autoconfig') {
            window.__engineCalls.push({ cmd, at: performance.now(), email: args?.email });
          }
          if (cmd === 'mail_route') return later(routeMs, 'other');
          if (cmd === 'mail_autoconfig') {
            if (hangSettings) return new Promise(() => {});
            const email = args.email;
            return later(settingsMs, {
              source: 'domain',
              imap: { host: 'mail.smallshop.example', port: 993, security: 'tls', username: email },
              smtp: { host: 'mail.smallshop.example', port: 465, security: 'tls', username: email },
            });
          }
          return null;
        },
        listen: () => () => {},
        onClosed() {},
        install: async () => {},
        sealStorage: async () => false,
      };
    },
    { routeMs: ENGINE_ROUTE_MS, settingsMs, hangSettings },
  );
  const asked = [];
  await page.route('https://api.forwardemail.net/v1/mail-route**', async (route) => {
    asked.push(new URL(route.request().url()).search);
    await new Promise((resolve) => setTimeout(resolve, API_MS));
    await route
      .fulfill({ status: 200, contentType: 'application/json', body: '{"route":"other"}' })
      .catch(() => {});
  });
  await page.goto('/');
  return asked;
}

/** Type the address, press Continue, and time it until the server is filled in. */
async function continueAndTime(page, address) {
  await page.locator('#login-email').fill(address);
  await expect(page.locator('form button[type="submit"]')).toHaveText('Continue');
  await page.locator('form button[type="submit"]').click();
  const filledAt = await page.waitForFunction(
    () => document.querySelector('#imap-host')?.value && performance.now(),
    null,
    { polling: 'raf' },
  );
  return (await filledAt.jsonValue()) - (await page.evaluate(() => window.__clickedAt));
}

test('a Gmail address is filled in at once, with nothing asked', async ({ page }) => {
  const asked = await desktopApp(page);
  const took = await continueAndTime(page, 'ada@gmail.com');
  await expect(page.locator('#imap-host')).toHaveValue('imap.gmail.com');
  await expect(page.getByTestId('imap-lookup-note')).toContainText('provider that hosts mail');
  expect(await page.evaluate(() => window.__engineCalls)).toEqual([]);
  expect(asked).toEqual([]);
  // Nothing to wait for but drawing the form (loose: the machine may be busy).
  expect(took).toBeLessThan(ENGINE_ROUTE_MS + API_MS);
});

test('the engine and the API are asked at the same time', async ({ page }) => {
  const asked = await desktopApp(page);
  await continueAndTime(page, 'kim@smallshop.example');
  await expect(page.locator('#imap-host')).toHaveValue('mail.smallshop.example');
  expect(asked).toEqual(['?domain=smallshop.example']);
  // The route is decided when the settings lookup starts. One after another
  // that was ENGINE_ROUTE_MS + API_MS (1.1 s) at least.
  const { calls, clickedAt } = await page.evaluate(() => ({
    calls: window.__engineCalls,
    clickedAt: window.__clickedAt,
  }));
  expect(calls.map((call) => call.cmd)).toEqual(['mail_route', 'mail_autoconfig']);
  const routeTook = calls[1].at - clickedAt;
  expect(routeTook).toBeGreaterThanOrEqual(ENGINE_ROUTE_MS);
  expect(routeTook).toBeLessThan(ENGINE_ROUTE_MS + API_MS - 100);
});

test('a slow lookup shows its progress and can be cancelled', async ({ page }) => {
  await desktopApp(page, { hangSettings: true });
  await page.locator('#login-email').fill('kim@smallshop.example');
  await page.locator('form button[type="submit"]').click();
  await expect(page.getByTestId('imap-lookup-note')).toHaveText(
    'Looking up your server settings...',
  );
  await expect(page.locator('form button[type="submit"]')).toHaveText('Finding your server...');
  await page.getByTestId('lookup-cancel').click();
  await expect(page.getByTestId('lookup-cancel')).toHaveCount(0);
  await expect(page.locator('#imap-host')).toHaveValue('');
  await expect(page.locator('#imap-host')).toBeFocused();
  await expect(page.locator('form button[type="submit"]')).toHaveText('Sign In');
  await expect(page.locator('form button[type="submit"]')).toBeEnabled();
});
