import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { closeBrowser } from './browser.js';
import { e2ePlatform } from './app.js';
import { AppiumPhone, type Phone, type Point } from './phone.js';
import {
  appiumRemote,
  atMost,
  markBrowserstackSession,
  onRealDevice,
  recordBrowserstackSession,
} from './remote.js';
import { WebPhone } from './web-phone.js';

export const platform = e2ePlatform();

/** False in the browser stand-in, which has no Tauri, keyboard or background. */
export const onPhone = appiumRemote() !== 'web';

/**
 * Whether the page inside the app can be looked at. The iOS simulator and
 * every real device have a GPU. The Android emulator on CI draws in software
 * and does not survive it (see support/app.ts), so there only the native
 * checks of the smoke spec run.
 */
export const fullWebview = platform === 'ios' || onRealDevice() || !onPhone;

export const DEMO_ACCOUNT = 'demo@forwardemail.net';

export interface Box extends Point {
  width: number;
  height: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The app on one phone, for one spec file, and what a person does with it.
 *
 * `click` presses an element from the page. `tap`, `swipeAcross` and `hold`
 * are fingers on the glass: they go through the operating system, so whatever
 * lies over the element gets them instead, and the web view's own scrolling
 * and gestures take part.
 */
export class App {
  phone!: Phone;
  /** The web view's context, when only its name could be looked at. */
  webviewContext = '';

  get browser(): WebdriverIO.Browser {
    return this.phone.browser;
  }

  async start(name: string): Promise<void> {
    if (!onPhone) {
      this.phone = await WebPhone.start();
      return this.enterPage();
    }
    let phone: AppiumPhone;
    try {
      phone = await AppiumPhone.start(name);
    } catch (err) {
      // (BrowserStack refused the capabilities, or no device came free)
      recordBrowserstackSession({
        name,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    this.phone = phone;
    recordBrowserstackSession({ name, sessionId: phone.browser.sessionId });
    if (fullWebview) await this.enterPage();
    else this.webviewContext = await phone.webviewName();
  }

  private async enterPage(): Promise<void> {
    await this.phone.enterPage();
    await this.watchForErrors();
  }

  /**
   * End the app and start it again, as a person or the system would. The demo
   * ends with the app, so this comes back to the sign-in screen.
   */
  async restart(): Promise<void> {
    await this.phone.restart();
    await this.watchForErrors();
  }

  /** Load the page again. The app starts anew and the demo stays open. */
  async reload(): Promise<void> {
    await this.browser.execute(() => {
      (window as unknown as { __leaving?: boolean }).__leaving = true;
      setTimeout(() => location.reload(), 0);
    });
    await sleep(1_000);
    await this.phone.enterPage();
    await this.waitFor(() => {
      const page = window as unknown as { __leaving?: boolean; __appBootstrapped?: boolean };
      return !page.__leaving && page.__appBootstrapped === true;
    }, 'the page loaded again');
    await this.watchForErrors();
  }

  // ── Looking at the page ──────────────────────────────────────────────

  /** Ask the page until it says yes. A phone's web view takes its time. */
  async waitFor<A extends unknown[]>(
    check: (...args: A) => boolean,
    what: string,
    timeout = 30_000,
    ...args: A
  ): Promise<void> {
    const end = Date.now() + timeout;
    let last = '';
    while (Date.now() < end) {
      try {
        if (await this.browser.execute(check as (...given: unknown[]) => boolean, ...args)) return;
        last = '';
      } catch (err) {
        last = err instanceof Error ? err.message : String(err);
      }
      await sleep(400);
    }
    throw new Error(`timed out waiting for ${what}${last ? ` (last answer: ${last})` : ''}`);
  }

  /** Wait until something on screen matches the selector. */
  sees(selector: string, timeout = 30_000): Promise<void> {
    return this.waitFor(
      (css) =>
        [...document.querySelectorAll<HTMLElement>(css)].some((el) => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== 'hidden';
        }),
      `${selector} on screen`,
      timeout,
      selector,
    );
  }

  /** Wait until nothing on screen matches the selector. */
  gone(selector: string, timeout = 30_000): Promise<void> {
    return this.waitFor(
      (css) =>
        ![...document.querySelectorAll<HTMLElement>(css)].some((el) => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && box.height > 0;
        }),
      `${selector} gone`,
      timeout,
      selector,
    );
  }

  /** Wait until the page shows the text somewhere. */
  reads(text: string, timeout = 30_000): Promise<void> {
    return this.waitFor(
      (wanted) => document.body.innerText.toLowerCase().includes(wanted.toLowerCase()),
      `"${text}" on the page`,
      timeout,
      text,
    );
  }

  text(selector: string): Promise<string> {
    return this.browser.execute(
      (css) => document.querySelector<HTMLElement>(css)?.innerText.trim() ?? '',
      selector,
    );
  }

  /**
   * Where the first visible match is, scrolled into view and at rest. A page
   * or a sheet slides in, and a finger aimed at where it was on the way hits
   * something else.
   */
  async box(selector: string, withText = ''): Promise<Box> {
    const what = `${selector}${withText ? ` with "${withText}"` : ''}`;
    await this.sees(selector);
    const end = Date.now() + 20_000;
    let before: Box | null = null;
    while (Date.now() < end) {
      const now: Box | null = await this.browser.execute(
        (css, wanted) => {
          const el = [...document.querySelectorAll<HTMLElement>(css)].find(
            (e) =>
              e.getBoundingClientRect().height > 0 &&
              !e.closest('[inert]') &&
              (!wanted || (e.textContent || '').includes(wanted)),
          );
          if (!el) return null;
          const at = el.getBoundingClientRect();
          const taller = at.height > innerHeight;
          // (a row behind the tabs is on the page, but a finger gets the tab)
          const over = document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2);
          const behindTabs = Boolean(
            over?.closest('.fe-mobile-tabbar') && !over.contains(el) && !el.contains(over),
          );
          if (!taller && (at.top < 0 || at.bottom > innerHeight || behindTabs)) {
            el.scrollIntoView({ block: 'center' });
          }
          const { x, y, width, height } = el.getBoundingClientRect();
          return { x, y, width, height };
        },
        selector,
        withText,
      );
      const still =
        now &&
        before &&
        (['x', 'y', 'width', 'height'] as const).every((k) => Math.abs(now[k] - before![k]) < 1);
      if (still) return now;
      before = now;
      await sleep(150);
    }
    throw new Error(before ? `${what} does not come to rest` : `${what} is not there`);
  }

  size(): Promise<{ width: number; height: number }> {
    return this.browser.execute(() => ({ width: innerWidth, height: innerHeight }));
  }

  /**
   * Whether this is the phone's layout, with the tabs along the bottom. A
   * tablet has search and compose in the header, and no tabs. The width is the
   * app's own (BREAKPOINT_MOBILE in Mailbox.svelte).
   */
  hasTabs(): Promise<boolean> {
    return this.browser.execute(() => innerWidth <= 640);
  }

  // ── Using it from the page ───────────────────────────────────────────

  /** Go to a page of the app the way its own links do (navigate in main.ts). */
  go(path: string): Promise<void> {
    return this.browser.execute((to) => {
      const oldURL = location.href;
      const hash = location.hash;
      history.pushState({}, '', to);
      dispatchEvent(new PopStateEvent('popstate'));
      // pushState itself tells nobody about a new hash
      if (location.hash !== hash) {
        dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: location.href }));
      }
    }, path);
  }

  /**
   * Press the first visible match, waiting for it to be there and to take a
   * press. The list under a message is inert until the message is out of the
   * way, which a click from a script would not care about.
   */
  async click(selector: string, withText = '', timeout = 30_000): Promise<void> {
    await this.waitFor(
      (css, wanted) => {
        const el = [...document.querySelectorAll<HTMLElement>(css)].find(
          (e) =>
            e.getBoundingClientRect().height > 0 &&
            !(e as HTMLButtonElement).disabled &&
            !e.closest('[inert]') &&
            (!wanted || (e.textContent || '').includes(wanted)),
        );
        el?.click();
        return Boolean(el);
      },
      `${selector}${withText ? ` with "${withText}"` : ''} to press`,
      timeout,
      selector,
      withText,
    );
  }

  /** Put text in a field the way an input event would. */
  fill(selector: string, value: string): Promise<void> {
    return this.waitFor(
      (css, text) => {
        const field = document.querySelector<HTMLInputElement>(css);
        if (!field) return false;
        field.value = text;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      },
      `${selector} to fill in`,
      30_000,
      selector,
      value,
    );
  }

  /** Sign in to the demo mailbox, which needs no account and no network. */
  async openDemo(): Promise<void> {
    await this.click('[data-testid="try-demo-btn"]', '', 60_000);
    await this.waitFor(
      () => document.querySelectorAll('[data-conversation-row]').length > 0,
      'the demo inbox',
      60_000,
    );
    // The page answers questions with this over it, but nobody can use it.
    const fatal = await this.text('#fe-fatal-error');
    if (fatal) throw new Error(`the app is covered by its fatal error screen: ${fatal}`);
  }

  /** To the inbox with nothing over it, whatever the test before left. */
  async inbox(): Promise<void> {
    await this.go('/mailbox#INBOX');
    await this.gone('[data-testid="reader-back"], [role="dialog"][data-state="open"]');
    await this.waitFor(
      () =>
        [...document.querySelectorAll<HTMLElement>('[data-conversation-row]')].filter(
          (row) => row.getBoundingClientRect().height > 0,
        ).length > 1,
      'the list of the inbox',
      60_000,
    );
    // (at rest: the list slides in as the message slides out)
    await this.box('[data-conversation-row]');
  }

  /** Open a message of the demo inbox by its subject. */
  async openMessage(subject: string): Promise<void> {
    await this.click('[data-conversation-row]', subject);
    await this.waitFor(
      (wanted) =>
        Boolean(
          document.querySelector('[data-testid="reader-pane"]')?.textContent?.includes(wanted),
        ),
      `"${subject}" in the reader`,
      30_000,
      subject,
    );
  }

  // ── Fingers ──────────────────────────────────────────────────────────

  async tap(selector: string, withText = ''): Promise<void> {
    const box = await this.box(selector, withText);
    await this.phone.finger([{ x: box.x + box.width / 2, y: box.y + box.height / 2 }]);
  }

  async hold(selector: string, withText = '', ms = 900): Promise<void> {
    const box = await this.box(selector, withText);
    await this.phone.finger([{ x: box.x + box.width / 2, y: box.y + box.height / 2 }], {
      holdFor: ms,
    });
  }

  /** Drag sideways across an element, clear of the screen edges. */
  async swipeAcross(selector: string, direction: 'left' | 'right', withText = ''): Promise<void> {
    const box = await this.box(selector, withText);
    const y = box.y + box.height / 2;
    const [from, to] = direction === 'right' ? [0.3, 0.85] : [0.7, 0.15];
    const path = [0, 0.25, 0.5, 0.75, 1].map((part) => ({
      x: box.x + box.width * (from + (to - from) * part),
      y,
    }));
    await this.phone.finger(path, { duration: 400 });
  }

  // ── Problems nobody asked about ──────────────────────────────────────

  private watchForErrors(): Promise<void> {
    return this.browser.execute(() => {
      const page = window as unknown as { __feProblems?: string[] };
      if (page.__feProblems) return;
      const problems: string[] = (page.__feProblems = []);
      addEventListener('error', (event) => {
        // (an image that did not load has no message)
        if (event.message) problems.push(event.message);
      });
      addEventListener('unhandledrejection', (event) => {
        const reason = event.reason as { name?: string; message?: string } | string;
        problems.push(
          typeof reason === 'string' ? reason : `${reason?.name || ''}: ${reason?.message || ''}`,
        );
      });
    });
  }

  /** Uncaught errors in the page since it was opened, or since last asked. */
  problems(): Promise<string[]> {
    return this.browser.execute(() => {
      const page = window as unknown as { __feProblems?: string[] };
      return (page.__feProblems || []).splice(0);
    });
  }
}

/**
 * Set up the app for the tests of a spec file: one session, begun in the demo
 * mailbox unless told otherwise, marked passed or failed on BrowserStack.
 */
export function useApp(name: string, { demo = true } = {}): App {
  const app = new App();
  // Starts true and is cleared only when setup finishes, so a beforeAll that
  // fails after the session exists (no test runs, no afterEach) still marks
  // the BrowserStack session failed.
  let failed = true;

  beforeAll(async () => {
    await app.start(name);
    if (fullWebview && demo) await app.openDemo();
    failed = false;
    // Room for two 5 minute tries at a session (phone.ts) and opening the demo
  }, 900_000);

  beforeEach(async () => {
    // Errors belong to the test they happen in.
    if (fullWebview) await app.problems().catch(() => []);
  });

  afterEach((ctx) => {
    if (ctx.task.result?.state === 'fail') failed = true;
  });

  afterAll(async () => {
    // Within the hook's minute, so a slow goodbye fails no file (atMost).
    await atMost(45_000, async () => {
      await markBrowserstackSession(app.phone?.browser, failed ? 'failed' : 'passed');
      await closeBrowser();
    });
  });

  return app;
}
