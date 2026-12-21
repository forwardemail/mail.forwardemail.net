/**
 * All inboxes in the desktop app: two accounts on the local test server
 * (setup/test-servers.ts), signed in under two addresses. Opening a message
 * of the account that is not on screen shows it in place: the account on
 * screen stays the same and All inboxes stays the list.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, inject } from 'vitest';
import { newBrowser, closeBrowser } from '../support/browser.js';
import { offersCustomServers, resolveAppBinary } from '../support/platform.js';
import { openApp, relaunchApp } from '../support/app.js';
import { clearStorage, currentPath } from '../support/state.js';
import { nativeClick } from '../support/interact.js';
import { signInForm } from '../support/sign-in.js';

const servers = inject('testServers');
// Two addresses on domains that do not exist, so their servers are entered
// by hand; both sign in to the same mailbox on the test server.
const FIRST = `${servers.user}@first.e2e.test`;
const SECOND = `${servers.user}@second.e2e.test`;
const HOST = '127.0.0.1';

async function resetServers(): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${servers.mailControlPort}/v1/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) throw new Error(`reset: ${res.status}`);
}

async function fill(browser: WebdriverIO.Browser, selector: string, value: string) {
  await browser.$(selector).waitForExist({ timeout: 15_000 });
  await browser.execute(
    (sel: string, next: string) => {
      const el = document.querySelector(sel) as HTMLInputElement;
      const proto = Object.getPrototypeOf(el) as object;
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    },
    selector,
    value,
  );
}

async function click(browser: WebdriverIO.Browser, selector: string) {
  const el = await browser.$(selector);
  await el.waitForExist({ timeout: 15_000 });
  await nativeClick(browser, el);
}

const submit = (browser: WebdriverIO.Browser) =>
  browser.execute(() => document.querySelector('form')?.requestSubmit());

/** Sign in `address` with the incoming server entered by hand. */
async function signIn(browser: WebdriverIO.Browser, address: string) {
  expect(await signInForm(browser)).toBe('two-step');
  await fill(browser, 'input[autocomplete="username"]', address);
  await submit(browser);
  const byHand = '[data-testid="custom-imap-toggle"]';
  await browser.waitUntil(
    async () =>
      (await browser.$('#imap-host').isExisting()) || (await browser.$(byHand).isExisting()),
    { timeout: 30_000, timeoutMsg: 'neither the server fields nor the way to them showed' },
  );
  if (!(await browser.$('#imap-host').isExisting())) await click(browser, byHand);
  await browser.waitUntil(
    async () =>
      /No settings were found/.test(
        await browser.execute(
          () => document.querySelector('[data-testid="imap-lookup-note"]')?.textContent ?? '',
        ),
      ),
    { timeout: 60_000 },
  );
  await fill(browser, 'input[autocomplete="current-password"]', servers.password);
  await fill(browser, '#imap-host', HOST);
  await fill(browser, '#imap-port', String(servers.imapPort));
  await fill(browser, '#imap-username', servers.user);
  await submit(browser);
  await browser.waitUntil(async () => (await currentPath(browser)).startsWith('/mailbox'), {
    timeout: 30_000,
    timeoutMsg: `signing in ${address} did not open the mailbox`,
  });
}

const activeAccount = (browser: WebdriverIO.Browser) =>
  browser.execute(() => localStorage.getItem('webmail_email'));

describe('All inboxes', () => {
  let browser: WebdriverIO.Browser;

  beforeAll(async () => {
    browser = await newBrowser({
      hostname: '127.0.0.1',
      port: 4444,
      logLevel: 'warn',
      capabilities: {
        'tauri:options': { application: resolveAppBinary() },
      } as WebdriverIO.Capabilities,
    });
  }, 60_000);

  afterAll(closeBrowser);

  beforeEach(async () => {
    await resetServers();
    await openApp(browser);
    await clearStorage(browser);
    await relaunchApp(browser);
    await openApp(browser);
  });

  it('opens a message of the other account in place, without switching accounts', async () => {
    if (!offersCustomServers()) {
      console.log('[unified-inbox] this runner signs in to Forward Email only — skipping');
      return;
    }
    await signIn(browser, FIRST);
    await click(browser, '[data-testid="account-rail-add"]');
    await signIn(browser, SECOND);
    expect((await activeAccount(browser))?.toLowerCase()).toBe(SECOND);

    await click(browser, '[data-testid="account-rail-unified"]');
    const firstRow = `[data-testid="message-list-pane"][data-unified] [data-testid="message-row"][data-account="${FIRST}"]`;
    await browser.waitUntil(async () => (await browser.$$(firstRow).length) > 0, {
      timeout: 60_000,
      timeoutMsg: `no row of ${FIRST} in All inboxes`,
    });
    const subject = await browser.execute(
      (sel: string) => document.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
      firstRow,
    );
    await click(browser, firstRow);
    await browser.$('[data-testid="reader-pane"]').waitForExist({ timeout: 30_000 });

    // Still the second account underneath, still All inboxes, and its row is
    // the one open.
    expect((await activeAccount(browser))?.toLowerCase()).toBe(SECOND);
    expect(
      await browser.execute(
        () =>
          document
            .querySelector('[data-testid="account-rail-unified"]')
            ?.getAttribute('aria-pressed') ?? '',
      ),
    ).toBe('true');
    expect(await browser.$('[data-testid="message-list-pane"][data-unified]').isExisting()).toBe(
      true,
    );
    expect(
      await browser.execute(
        (sel: string) => document.querySelector(sel)?.getAttribute('aria-selected') ?? '',
        firstRow,
      ),
    ).toBe('true');
    expect(subject.length).toBeGreaterThan(0);
  });
});
