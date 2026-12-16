import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { newBrowser, closeBrowser } from '../support/browser.js';
import {
  switchToTauriWebview,
  waitForFrontendReady,
  isTauriWebview,
  waitForTauriWebviewContext,
  appActivityInForeground,
  mobileCapabilities,
  e2ePlatform,
} from '../support/app.js';
import {
  appiumConnection,
  markBrowserstackSession,
  onRealDevice,
  recordBrowserstackSession,
} from '../support/remote.js';

const platform = e2ePlatform();

// The full in-WebView assertions need a real GPU. The iOS simulator has one, and
// so does every BrowserStack real device. Only the software-GL Android CI
// emulator stays native-only (WebView GPU-rasterization storm, see the notes
// in support/app.ts).
const fullWebview = platform === 'ios' || onRealDevice();

describe(`${platform} app smoke${onRealDevice() ? ' (real device)' : ''}`, () => {
  let browser: WebdriverIO.Browser;
  let webviewContext = '';
  // Starts true and is cleared only when setup finishes, so a beforeAll that
  // fails after the session exists (no test runs, no afterEach) still marks
  // the BrowserStack session failed.
  let failed = true;

  beforeAll(async () => {
    try {
      browser = await newBrowser({
        ...appiumConnection(),
        logLevel: 'warn',
        // The POST /session that creates the session also compiles WebDriverAgent
        // on the first iOS run (~4-5 min cold). The default 120s client timeout —
        // and even 300s — aborts mid-build, so give the HTTP request room to
        // outlast the whole WDA xcodebuild (must exceed appium:wdaLaunchTimeout).
        // On BrowserStack it also covers waiting in the device queue.
        connectionRetryTimeout: 600_000,
        capabilities: mobileCapabilities(),
      });
    } catch (err) {
      // (BrowserStack refused the capabilities, or no device came free)
      recordBrowserstackSession({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    recordBrowserstackSession({ sessionId: browser.sessionId });
    if (fullWebview) {
      await switchToTauriWebview(browser);
      await waitForFrontendReady(browser);
    } else {
      // Android emulator: NATIVE-ONLY. Switching into the WebView context
      // (setContext via chromedriver) reliably takes the software-GL CI emulator
      // offline, so we verify the app and WebView launched from the native side
      // and never attach chromedriver.
      webviewContext = await waitForTauriWebviewContext(browser);
    }
    failed = false;
  }, 660_000);

  afterEach((ctx) => {
    if (ctx.task.result?.state === 'fail') failed = true;
  });

  afterAll(async () => {
    await markBrowserstackSession(browser, failed ? 'failed' : 'passed');
    await closeBrowser();
  });

  if (fullWebview) {
    it('runs inside the native WebView (Tauri-bridged)', async () => {
      expect(await isTauriWebview(browser)).toBe(true);
    });

    it('loads the frontend with a non-empty title', async () => {
      expect(await browser.getTitle()).toBeTruthy();
    });

    // The mail engine for accounts on other providers is in the phone apps
    // too (src-tauri/src/mail). It answers the app's main window, and its
    // own checks run before anything is connected to.
    //
    // A refusal comes back as `failure`, never `error`: WebDriver reads a
    // result with an `error` key as its own command failing, so webdriverio
    // retried the call and then failed with "[object Object]".
    it('has the mail engine, which answers and refuses what it should', async () => {
      const ask = (cmd: string, args: Record<string, unknown>) =>
        browser.executeAsync(
          (command: string, given: Record<string, unknown>, done: (answer: unknown) => void) => {
            const tauri = (
              window as unknown as {
                __TAURI_INTERNALS__: {
                  invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
                };
              }
            ).__TAURI_INTERNALS__;
            tauri.invoke(command, given).then(
              (result) => done({ ok: true, result }),
              (failure) => done({ ok: false, failure }),
            );
          },
          cmd,
          args,
        ) as Promise<{ ok: boolean; result?: unknown; failure?: { kind?: string } }>;

      expect(await ask('mail_enabled', {})).toEqual({ ok: true, result: true });
      // Not an address: refused before any lookup.
      const route = await ask('mail_route', { email: 'nobody' });
      expect(route.ok).toBe(false);
      expect(route.failure?.kind).toBe('input');
      // A handle the engine never issued.
      const rows = await ask('imap_rows', {
        handle: 'mail-0-0',
        folder: 'INBOX',
        page: 1,
        limit: 5,
      });
      expect(rows.failure?.kind).toBe('handle');
      // A server on the device itself is refused unless the user allowed it,
      // whatever the page sends.
      const local = await ask('mail_test', {
        imap: {
          host: '127.0.0.1',
          port: 9,
          security: 'tls',
          username: 'u',
          password: 'p',
          allowLocal: true,
        },
      });
      expect(local.failure?.kind).toBe('local');

      // Looking for new mail in the background: a timer on both, and an open
      // connection on Android only. It is off until the user turns it on,
      // and accounts are checked before anything is stored.
      const status = await ask('mail_background_status', {});
      expect(status.ok).toBe(true);
      const told = status.result as { mode: string; modes: string[] };
      expect(told.mode).toBe('off');
      expect(told.modes).toEqual(platform === 'ios' ? ['periodic'] : ['periodic', 'watch']);
      const unknown = await ask('mail_background_set', {
        mode: platform === 'ios' ? 'watch' : 'always',
        config: '{"accounts":[]}',
      });
      expect(unknown.failure?.kind).toBe('input');
      const nobody = await ask('mail_background_set', {
        mode: 'periodic',
        config: '{"accounts":[{"email":"","imap":{}}]}',
      });
      expect(nobody.failure?.kind).toBe('input');
    });
  } else {
    it('launches the app and spins up the Tauri WebView (native-only)', () => {
      // A WebView context carrying the app bundle id proves the app process
      // launched AND its WebView came up — established without switching in
      // (which crashes the emulator). This is the weaker, emulator-safe
      // guarantee chosen for 1.0; the full in-WebView assertions run on iOS
      // and on BrowserStack real devices.
      expect(webviewContext).toContain('net.forwardemail.mail');
    });

    it('keeps the Tauri app activity in the foreground (native-only)', async () => {
      // Read the foreground app from the window manager (dumpsys, pure adb) — we
      // never search the native hierarchy for the WebView node, because that
      // traversal recurses into the WebView's web-content a11y subtree and
      // crashes UiAutomator2 on the software-GL emulator (see app.ts). Together
      // with the bundle-id WebView context above, this proves the app launched,
      // brought up a WebView, AND is the foreground activity.
      expect(await appActivityInForeground(browser)).toBe(true);
    });
  }
});
