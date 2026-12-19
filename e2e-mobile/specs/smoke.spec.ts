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

    // A finger opens links by accident, so a phone asks first unless told not to.
    it('asks before opening links by default on a phone', async () => {
      await go('/mailbox/settings#privacy');
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="confirm-open-links"]')),
        'the link setting',
      );
      const state = await browser.execute(() => {
        const box = document.querySelector('[data-testid="confirm-open-links"]') as HTMLElement;
        return {
          on: box.getAttribute('aria-checked') === 'true' || box.dataset.state === 'checked',
          finger: matchMedia('(hover: none) and (pointer: coarse)').matches,
        };
      });
      expect(state.on).toBe(state.finger);
      await go('/mailbox');
      await waitFor(
        () => document.querySelectorAll('[data-conversation-row]').length > 0,
        'the inbox again',
      );
    });

    // The search screen closes on a search; the list then says what was asked
    // for, and a tap on it opens the search again with the words in it.
    it('keeps the search words above the results, to change or clear', async () => {
      const opened = await browser.execute(() => {
        const tab = document.querySelector<HTMLElement>('[data-testid="mobile-tab-search"]');
        if (!tab || !tab.offsetParent) return false;
        tab.click();
        return true;
      });
      // (a tablet has the search field in its header instead)
      if (!opened) return;
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="mobile-search-input"]')),
        'the search screen',
      );
      await browser.execute(() => {
        const input = document.querySelector<HTMLInputElement>(
          '[data-testid="mobile-search-input"]',
        )!;
        input.value = 'welcome';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      await waitFor(
        () =>
          document
            .querySelector('[data-testid="mobile-search-bar-query"]')
            ?.textContent?.includes('welcome') === true,
        'the words above the list',
      );
      await browser.execute(() =>
        document.querySelector<HTMLElement>('[data-testid="mobile-search-bar-query"]')?.click(),
      );
      await waitFor(
        () =>
          document.querySelector<HTMLInputElement>('[data-testid="mobile-search-input"]')?.value ===
          'welcome',
        'the search screen with the words in it',
      );
      await browser.execute(() => {
        const input = document.querySelector<HTMLInputElement>(
          '[data-testid="mobile-search-input"]',
        )!;
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="mobile-search-bar-clear"]')),
        'the bar again',
      );
      await browser.execute(() =>
        document.querySelector<HTMLElement>('[data-testid="mobile-search-bar-clear"]')?.click(),
      );
      await waitFor(
        () =>
          !document.querySelector('[data-testid="mobile-search-bar"]') &&
          document.querySelectorAll('[data-conversation-row]').length > 0,
        'the inbox without the bar',
      );
    });

    // Tasks on a phone live in Calendar's tasks tab, in one column. The demo
    // has a few and refuses changes, so a tick is taken back and it says why.
    // tests/e2e/tasks-demo.spec.js walks the same steps in a browser.
    it('shows the demo tasks by day in Calendar, opens one in a sheet, and puts a tick back', async () => {
      await go('/calendar#tasks');
      await waitFor(
        () =>
          Boolean(
            document
              .querySelector('[data-testid="tasks-compact"] [data-testid="tasks-group-overdue"]')
              ?.textContent?.includes('Renew the domain'),
          ),
        'the overdue demo task in the tasks tab',
        60_000,
      );
      expect(
        await browser.execute(
          () => document.querySelector('[data-testid="tasks-compact"]')?.textContent ?? '',
        ),
      ).not.toContain('Team Meeting');

      // A task opens in a sheet from the bottom of the screen.
      await browser.execute(() => {
        const row = [
          ...document.querySelectorAll('[data-testid="tasks-compact"] [data-testid="task-row"]'),
        ].find((r) => r.textContent?.includes('Reply to Alice about the roadmap'));
        row?.querySelector<HTMLElement>('[data-testid="task-title"]')?.click();
      });
      await waitFor(() => {
        const title = document.querySelector<HTMLTextAreaElement>(
          '[role="dialog"][aria-label="Task details"] [data-testid="task-detail-title"]',
        );
        return title?.value === 'Reply to Alice about the roadmap';
      }, 'the task sheet');
      await browser.execute(() =>
        document.querySelector<HTMLElement>('[data-testid="task-detail-close"]')?.click(),
      );
      await waitFor(
        () => !document.querySelector('[role="dialog"][aria-label="Task details"]'),
        'the sheet closed',
      );

      // Ticked: the demo refuses it, the tick goes back and a message says so.
      await browser.execute(() =>
        document
          .querySelector<HTMLElement>(
            '[data-testid="tasks-compact"] [data-testid="tasks-view-upcoming"]',
          )
          ?.click(),
      );
      const tickFlights = () =>
        browser.execute(() => {
          const row = [
            ...document.querySelectorAll('[data-testid="tasks-compact"] [data-testid="task-row"]'),
          ].find((r) => r.textContent?.includes('Book flights for the offsite'));
          const check = row?.querySelector<HTMLElement>('[data-testid="task-check"]');
          check?.click();
          return Boolean(check);
        });
      await waitFor(
        () =>
          [
            ...document.querySelectorAll('[data-testid="tasks-compact"] [data-testid="task-row"]'),
          ].some((r) => r.textContent?.includes('Book flights for the offsite')),
        'the upcoming demo task',
      );
      expect(await tickFlights()).toBe(true);
      await waitFor(
        () =>
          /isn.t available in the demo|cannot be changed in the demo/i.test(
            document.body.innerText,
          ),
        'the demo says the change was not made',
      );
      await waitFor(() => {
        const row = [
          ...document.querySelectorAll('[data-testid="tasks-compact"] [data-testid="task-row"]'),
        ].find((r) => r.textContent?.includes('Book flights for the offsite'));
        return row?.querySelector('[data-checked]')?.getAttribute('data-checked') === 'false';
      }, 'the tick taken back');
    });

    it('opens Add to tasks as a sheet from the message actions', async () => {
      await go('/mailbox');
      await waitFor(
        () => document.querySelectorAll('[data-conversation-row]').length > 0,
        'the inbox',
      );
      await browser.execute(() => {
        const row = [...document.querySelectorAll<HTMLElement>('[data-testid="message-row"]')].find(
          (r) => r.offsetParent,
        );
        row?.click();
      });
      await waitFor(
        () =>
          [...document.querySelectorAll<HTMLElement>('button[aria-label="Message actions"]')].some(
            (b) => b.offsetParent,
          ),
        'the reader and its message actions',
      );
      await browser.execute(() =>
        [...document.querySelectorAll<HTMLElement>('button[aria-label="Message actions"]')]
          .find((b) => b.offsetParent)
          ?.click(),
      );
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="action-menu-add-task"]')),
        'Add to tasks in the menu',
      );
      await browser.execute(() =>
        document.querySelector<HTMLElement>('[data-testid="action-menu-add-task"]')?.click(),
      );
      await waitFor(() => {
        const sheet = document.querySelector('[data-testid="add-task-popover"]');
        const title = sheet?.querySelector<HTMLInputElement | HTMLTextAreaElement>(
          '[data-testid="add-task-title"]',
        );
        return sheet?.getAttribute('data-layout') === 'sheet' && Boolean(title?.value);
      }, 'the Add to tasks sheet with the subject as its title');
      // Leave the inbox as the next test expects it.
      await browser.execute(() =>
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      );
      await go('/mailbox');
    });

    // Search on a phone is its own screen, opened from the Search tab. It
    // used to show only suggestions while the messages it found went to the
    // list it covers, so a search typed there showed a blank page, and its
    // results also waited for the local index to finish loading. The demo
    // mailbox is searched by the demo backend through the same store, worker
    // start-up and screen as a real account. tests/e2e/mobile-search.spec.js
    // walks the same steps in a browser.
    describe('search', () => {
      // Taps the element once it is there. The tab bar comes back a moment
      // after the reader or the search screen closes, and the list behind
      // them is already in the page, so no other check shows it is ready.
      const tap = async (testid: string, timeout = 15_000) => {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
          const tapped = (await browser.execute((id: string) => {
            const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
            el?.click();
            return Boolean(el);
          }, testid)) as boolean;
          if (tapped) return true;
          await new Promise((r) => setTimeout(r, 300));
        }
        return false;
      };
      const resultTexts = () =>
        browser.execute(() =>
          [...document.querySelectorAll('[data-testid="mobile-search-result"]')].map(
            (r) => r.textContent?.replace(/\s+/g, ' ').trim() ?? '',
          ),
        ) as Promise<string[]>;

      // Typed through WebDriver, as keys into the field: chromedriver on
      // Android, Safari's automation atoms on iOS. If the keys never reach the
      // field the text is put in from the page instead, so a driver that
      // cannot type here does not hide whether search works; the log says so.
      const typeInto = async (text: string) => {
        const input = await browser.$('[data-testid="mobile-search-input"]');
        await input.waitForExist({ timeout: 30_000 });
        await input.click();
        await input.addValue(text);
        const value = await browser.execute(
          () =>
            (document.querySelector('[data-testid="mobile-search-input"]') as HTMLInputElement)
              ?.value ?? '',
        );
        if (value === text) return;
        console.warn(`WebDriver typing left "${value}" in the search field; setting it directly`);
        await browser.execute((t: string) => {
          const field = document.querySelector(
            '[data-testid="mobile-search-input"]',
          ) as HTMLInputElement;
          field.value = t;
          field.dispatchEvent(new Event('input', { bubbles: true }));
        }, text);
      };

      it('finds a message as it is typed and opens the one tapped', async () => {
        await go('/mailbox');
        // The test before leaves a message open, and the tab bar is hidden
        // while the reader is. Its rows are still in the page behind it, so
        // wait for the list itself to be on screen, closing the reader first.
        await waitFor(
          () => {
            const back = document.querySelector<HTMLElement>('[data-testid="reader-back"]');
            if (back?.offsetParent) back.click();
            return (
              document.querySelectorAll('[data-conversation-row]').length > 1 &&
              Boolean(document.querySelector('[data-testid="mobile-tab-search"]'))
            );
          },
          'the inbox with the tab bar',
          60_000,
        );
        expect(await tap('mobile-tab-search')).toBe(true);
        await typeInto('invoice');

        // The results show on the search screen itself, while it is open.
        await waitFor(
          () =>
            [...document.querySelectorAll('[data-testid="mobile-search-result"]')].some((r) =>
              r.textContent?.includes('Invoice #2024-0892'),
            ),
          'the invoice among the results on the search screen',
          30_000,
        );
        expect((await resultTexts()).every((r) => /invoice/i.test(r))).toBe(true);

        await browser.execute(() =>
          [...document.querySelectorAll<HTMLElement>('[data-testid="mobile-search-result"]')]
            .find((r) => r.textContent?.includes('Invoice #2024-0892'))
            ?.click(),
        );
        await waitFor(
          () =>
            // The phone reader is position: fixed, which gives it no
            // offsetParent, so its back button (inside it) shows it is up.
            !document.querySelector('[data-testid="mobile-search-input"]') &&
            Boolean(
              document.querySelector<HTMLElement>('[data-testid="reader-back"]')?.offsetParent,
            ) &&
            Boolean(
              document
                .querySelector('[data-testid="reader-pane"]')
                ?.textContent?.includes('Invoice #2024-0892'),
            ),
          'the message open in the reader',
        );

        // Back from the message, the list is still the search, and the
        // Search tab says so.
        expect(await tap('reader-back')).toBe(true);
        await waitFor(() => {
          const rows = [
            ...document.querySelectorAll<HTMLElement>('[data-conversation-row]'),
          ].filter((r) => r.offsetParent);
          return rows.length > 0 && rows.every((r) => /invoice/i.test(r.textContent || ''));
        }, 'the search results in the list');
        await waitFor(
          () =>
            document
              .querySelector('[data-testid="mobile-tab-search"]')
              ?.getAttribute('aria-current') === 'page',
          'the Search tab marked as the current one',
        );

        // The Search tab opens the screen again with the text and the results.
        expect(await tap('mobile-tab-search')).toBe(true);
        await waitFor(
          () =>
            (document.querySelector('[data-testid="mobile-search-input"]') as HTMLInputElement)
              ?.value === 'invoice' &&
            document.querySelectorAll('[data-testid="mobile-search-result"]').length > 0,
          'the search screen with its text and results',
        );
      });

      it('says when nothing matches, and the Inbox tab ends the search', async () => {
        // Usually still open from the test before, with its text in. If that
        // test stopped with a message open, close it: the tab bar is hidden
        // while the reader is.
        await waitFor(() => {
          if (document.querySelector('[data-testid="mobile-search-input"]')) return true;
          const back = document.querySelector<HTMLElement>('[data-testid="reader-back"]');
          if (back?.offsetParent) back.click();
          return Boolean(document.querySelector('[data-testid="mobile-tab-search"]'));
        }, 'the search screen or the tab bar');
        const open = await browser.execute(() =>
          Boolean(document.querySelector('[data-testid="mobile-search-input"]')),
        );
        if (!open) expect(await tap('mobile-tab-search')).toBe(true);
        await tap('mobile-search-clear', 1_000);
        await waitFor(
          () =>
            (document.querySelector('[data-testid="mobile-search-input"]') as HTMLInputElement)
              ?.value === '',
          'an empty search field',
        );
        await typeInto('zzzqqq');
        await waitFor(
          () => Boolean(document.querySelector('[data-testid="mobile-search-empty"]')),
          'the no-results message',
          30_000,
        );
        expect(await resultTexts()).toEqual([]);

        expect(await tap('mobile-search-close')).toBe(true);
        await waitFor(
          () => !document.querySelector('[data-testid="mobile-search-input"]'),
          'the search screen closed',
        );
        expect(await tap('mobile-tab-inbox')).toBe(true);
        await waitFor(() => {
          const rows = [
            ...document.querySelectorAll<HTMLElement>('[data-conversation-row]'),
          ].filter((r) => r.offsetParent);
          return rows.length > 1 && !document.querySelector('[data-testid="mobile-search-empty"]');
        }, 'the whole inbox back');
        await waitFor(
          () =>
            document
              .querySelector('[data-testid="mobile-tab-inbox"]')
              ?.getAttribute('aria-current') === 'page',
          'the Inbox tab marked as the current one',
        );
      });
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
