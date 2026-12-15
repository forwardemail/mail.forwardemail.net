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
import { appiumConnection, markBrowserstackSession, onRealDevice } from '../support/remote.js';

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
