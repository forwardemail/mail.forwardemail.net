import type { Phone, Point, TouchOptions } from './phone.js';
import { setCurrentBrowser } from './browser.js';

// Playwright comes from the repo root, where the browser tests install it. It
// is not a dependency here: a run on phones needs neither it nor its browsers.
// These are the few of its calls used below.
interface Frame {
  evaluate<T>(expression: string): Promise<T>;
  getByText(text: string): { first(): Locator };
}
interface Locator {
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  scrollIntoViewIfNeeded(): Promise<void>;
  waitFor(options?: { state?: string; timeout?: number }): Promise<void>;
  click(): Promise<void>;
  pressSequentially(text: string): Promise<void>;
}
interface Page extends Frame {
  goto(url: string): Promise<unknown>;
  goBack(): Promise<unknown>;
  close(): Promise<void>;
  title(): Promise<string>;
  frames(): Frame[];
  locator(selector: string): { first(): Locator };
  viewportSize(): { width: number; height: number };
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  screenshot(options: { path: string }): Promise<unknown>;
}
interface Context {
  newPage(): Promise<Page>;
  newCDPSession(page: Page): Promise<Cdp>;
  route(url: RegExp, handler: (route: Route) => unknown): Promise<void>;
  routeWebSocket(url: RegExp, handler: () => void): Promise<void>;
}
interface Route {
  fulfill(answer: { status: number; contentType: string; body: string }): Promise<void>;
}
interface Cdp {
  send(method: string, params: unknown): Promise<unknown>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A call of a page function as text, the way WebDriver sends one. */
const callOf = (fn: unknown, args: unknown[]) =>
  `(${String(fn)})(${args.map((arg) => JSON.stringify(arg) ?? 'undefined').join(', ')})`;

/**
 * A phone-sized Chromium on the web build, driven through the same calls as a
 * phone. It is for checking the specs' own steps without a device, here and
 * on pull requests. It is not a phone: there is no Tauri, keyboard, system
 * back or background, and tests of those are skipped (see `onPhone`).
 */
export class WebPhone implements Phone {
  readonly browser: WebdriverIO.Browser;

  private page!: Page;
  private cdp!: Cdp;

  private constructor(
    private readonly context: Context,
    private readonly url: string,
    end: () => Promise<void>,
  ) {
    const first = (selector: string) => this.page.locator(selector).first();
    const driver = {
      sessionId: 'web',
      execute: (fn: unknown, ...args: unknown[]) => this.page.evaluate(callOf(fn, args)),
      executeAsync: (fn: unknown, ...args: unknown[]) => {
        const given = args.map((arg) => JSON.stringify(arg));
        return this.page.evaluate(
          `new Promise((done) => (${String(fn)})(${[...given, 'done'].join(', ')}))`,
        );
      },
      getTitle: () => this.page.title(),
      $: async (selector: string) => ({
        waitForExist: () => first(selector).waitFor({ timeout: 30_000 }),
        click: () => first(selector).click(),
        addValue: (text: string) => first(selector).pressSequentially(text),
      }),
      saveScreenshot: (path: string) => this.page.screenshot({ path }),
      deleteSession: end,
    };
    this.browser = driver as unknown as WebdriverIO.Browser;
  }

  static async start(): Promise<WebPhone> {
    // (by name at run time, so nothing here needs it to be installed)
    const { chromium, devices } = (await import('@playwright/test' as string)) as {
      chromium: {
        launch(): Promise<{
          newContext(options: unknown): Promise<Context>;
          close(): Promise<void>;
        }>;
      };
      devices: Record<string, object>;
    };
    const browser = await chromium.launch();
    // (Playwright's name for it, such as "iPad Pro 11" or "iPhone SE")
    const device = devices[process.env.E2E_WEB_DEVICE || 'Pixel 7'];
    if (!device) throw new Error(`Playwright has no device "${process.env.E2E_WEB_DEVICE}"`);
    const context = await browser.newContext({ ...device });
    // The demo answers itself. Whatever would still leave for a server is a
    // mistake, and gets nothing.
    await context.route(/^https:\/\/api\.(github\.com|forwardemail\.net)\//, (route) =>
      route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }),
    );
    await context.routeWebSocket(/\/v1\/ws/, () => {});
    const phone = new WebPhone(context, process.env.E2E_WEB_URL || 'http://127.0.0.1:4173', () =>
      browser.close(),
    );
    setCurrentBrowser(phone.browser);
    await phone.open();
    return phone;
  }

  private async open(): Promise<void> {
    this.page = await this.context.newPage();
    this.cdp = await this.context.newCDPSession(this.page);
    await this.page.goto(this.url);
  }

  async enterPage(): Promise<void> {
    // (asked over and over: Playwright's own wait runs a string in the page,
    // which the app's content security policy refuses)
    const end = Date.now() + 60_000;
    while (Date.now() < end) {
      const ready = await this.page
        .evaluate<boolean>('window.__appBootstrapped === true')
        .catch(() => false);
      if (ready) return;
      await sleep(200);
    }
    throw new Error('the web build did not start');
  }

  async finger(points: Point[], { duration = 250, holdFor = 60 }: TouchOptions = {}) {
    const send = (type: string, touchPoints: Point[]) =>
      this.cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
    const [from, ...rest] = points;
    await send('touchStart', [from]);
    await sleep(holdFor);
    // A phone reports a moving finger about every 16 ms.
    let last = from;
    for (const point of rest) {
      const steps = Math.max(1, Math.round(duration / rest.length / 16));
      for (let i = 1; i <= steps; i += 1) {
        await send('touchMove', [
          {
            x: last.x + ((point.x - last.x) * i) / steps,
            y: last.y + ((point.y - last.y) * i) / steps,
          },
        ]);
        await sleep(16);
      }
      last = point;
    }
    await send('touchEnd', []);
  }

  /** The frame of the page that shows the text: the page itself or an email's. */
  private async frameWith(text: string, timeout: number): Promise<Frame> {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      for (const frame of this.page.frames()) {
        const shown = await frame
          .evaluate<string>('document.body?.innerText || ""')
          .catch(() => '');
        if (shown.includes(text)) return frame;
      }
      await sleep(300);
    }
    throw new Error(`no frame of the page shows "${text}"`);
  }

  async reads(text: string, timeout: number): Promise<void> {
    await this.frameWith(text, timeout);
  }

  async tapText(text: string): Promise<void> {
    const frame = await this.frameWith(text, 30_000);
    const box = await frame.getByText(text).first().boundingBox();
    if (!box) throw new Error(`"${text}" is nowhere to be tapped`);
    await this.finger([{ x: box.x + box.width / 2, y: box.y + box.height / 2 }]);
  }

  async type(selector: string, text: string): Promise<void> {
    const field = this.page.locator(selector).first();
    await field.click();
    await field.pressSequentially(text);
  }

  async back(): Promise<void> {
    await this.page.goBack();
  }

  async turn(orientation: 'PORTRAIT' | 'LANDSCAPE'): Promise<void> {
    const { width, height } = this.page.viewportSize();
    const [short, long] = [Math.min(width, height), Math.max(width, height)];
    await this.page.setViewportSize(
      orientation === 'PORTRAIT' ? { width: short, height: long } : { width: long, height: short },
    );
  }

  leaveFor(): Promise<void> {
    throw new Error('A browser page has no background to go to');
  }

  async restart(): Promise<void> {
    // A new page, since an app that is started again has an empty
    // sessionStorage and keeps the rest.
    const before = this.page;
    await this.open();
    await before.close();
    await this.enterPage();
  }
}
