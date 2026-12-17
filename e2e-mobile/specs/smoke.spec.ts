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

    // ── What a person sees, before and after the demo sign-in ──────────────
    // Each step polls the page: a real phone's web view takes its time.
    const waitFor = async (check: () => boolean, what: string, timeout = 30_000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        if (await browser.execute(check).catch(() => false)) return;
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error(`timed out waiting for ${what}`);
    };
    const choose = (value: string) =>
      browser.execute((code: string) => {
        const select = document.querySelector<HTMLSelectElement>('[data-testid="login-language"]');
        if (!select) return false;
        select.value = code;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }, value);
    const go = (path: string) =>
      browser.execute((to: string) => {
        history.pushState({}, '', to);
        dispatchEvent(new PopStateEvent('popstate'));
      }, path);

    it('changes the language on the sign-in screen, right to left for Arabic', async () => {
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="login-language"]')),
        'the language picker',
      );
      expect(await choose('de')).toBe(true);
      await waitFor(() => document.documentElement.lang === 'de', 'lang="de"');
      await choose('ar');
      await waitFor(() => document.documentElement.dir === 'rtl', 'dir="rtl"');
      // Back to the phone's own language, for the steps after this one.
      await choose('auto');
      await waitFor(() => document.documentElement.dir !== 'rtl', 'left to right again');
    });

    it('offers to scan a pairing code on the sign-in screen', async () => {
      await waitFor(() => {
        const button = document.querySelector<HTMLElement>('[data-testid="scan-pairing-btn"]');
        return Boolean(button && button.offsetParent);
      }, 'the scan button');
    });

    it('opens the demo mailbox, and Select all checks every row in one tap', async () => {
      await browser.execute(() =>
        document.querySelector<HTMLElement>('[data-testid="try-demo-btn"]')?.click(),
      );
      await waitFor(
        () => document.querySelectorAll('[data-conversation-row]').length > 0,
        'message rows',
        60_000,
      );
      const counts = (await browser.execute(() => {
        const button = document.querySelector<HTMLElement>('[data-testid="select-all"]');
        if (!button || !button.offsetParent) return null;
        button.click();
        return true;
      })) as boolean | null;
      // (a phone selects with the avatar instead; the button is for wider screens)
      if (counts) {
        await waitFor(() => {
          const rows = [...document.querySelectorAll('[data-conversation-row]')].filter(
            (r) => (r as HTMLElement).offsetParent,
          );
          return rows.length > 0 && rows.every((r) => r.getAttribute('aria-selected') === 'true');
        }, 'every row checked');
        await browser.execute(() =>
          document.querySelector<HTMLElement>('[data-testid="select-all"]')?.click(),
        );
        await waitFor(
          () => !document.querySelector('[data-conversation-row][aria-selected="true"]'),
          'no row checked',
        );
      }
      expect(
        await browser.execute(() => document.querySelectorAll('.fe-tooltip-layer').length),
      ).toBe(1);
    });

    it('has the AI Assistant in Settings, off until the user turns it on', async () => {
      await go('/mailbox/settings#ai');
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="ai-enabled"]')),
        'the AI settings',
      );
      const on = await browser.execute(() => {
        const toggle = document.querySelector('[data-testid="ai-enabled"]') as HTMLInputElement;
        return toggle.getAttribute('aria-checked') === 'true' || toggle.checked === true;
      });
      expect(on).toBe(false);
      await go('/mailbox');
      await waitFor(
        () => document.querySelectorAll('[data-conversation-row]').length > 0,
        'the inbox again',
      );
    });

    // Another app's "email us" link (ACTION_SENDTO / VIEW mailto:) comes to
    // this app, which opens a new message to that address. iOS hands mailto:
    // links only to the mail app the user chose, which a test cannot set.
    if (platform === 'android') {
      it('opens a mailto: link from another app as a new message', async () => {
        const webview = await browser.getContext();
        await browser.switchContext('NATIVE_APP');
        try {
          await browser.execute('mobile: deepLink', {
            url: 'mailto:support@example.com?subject=Hello%20from%20a%20link',
            package: 'net.forwardemail.mail',
          });
        } finally {
          await browser.switchContext(typeof webview === 'string' ? webview : webview.id);
        }
        await waitFor(() => {
          const compose = document.querySelector('[data-testid="compose-modal"]');
          return Boolean(compose && compose.textContent?.includes('support@example.com'));
        }, 'a new message to the address');
        const subject = await browser.execute(
          () =>
            (
              document.querySelector(
                '[data-testid="compose-modal"] input[placeholder*="Subject"]',
              ) as HTMLInputElement | null
            )?.value,
        );
        expect(subject).toBe('Hello from a link');
      });
    }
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
