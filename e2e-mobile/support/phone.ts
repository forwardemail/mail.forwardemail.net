import { newBrowser } from './browser.js';
import {
  e2ePlatform,
  mobileCapabilities,
  switchToTauriWebview,
  waitForFrontendReady,
  waitForTauriWebviewContext,
} from './app.js';
import { appiumConnection, onRealDevice } from './remote.js';

/** A point on the page, in CSS pixels, as getBoundingClientRect gives it. */
export interface Point {
  x: number;
  y: number;
}

export interface TouchOptions {
  /** How long the finger takes along its way, in ms. */
  duration?: number;
  /** How long it rests on the first point before it moves or lifts, in ms. */
  holdFor?: number;
}

/**
 * What a person does with the phone itself, outside what the page can do.
 * AppiumPhone is a phone, emulator or simulator. WebPhone (web-phone.ts) is a
 * phone-sized browser on the web build, for checking the specs without one.
 */
export interface Phone {
  /** For questions to the page: execute, executeAsync, getTitle and $. */
  browser: WebdriverIO.Browser;
  /** Into the app's page: at the start, and after the app was started again. */
  enterPage(): Promise<void>;
  /** One finger, down on the first point and along the others. */
  finger(points: Point[], options?: TouchOptions): Promise<void>;
  /** Wait until the device itself reads the text on its screen. */
  reads(text: string, timeout: number): Promise<void>;
  /** Tap the text where the device draws it. */
  tapText(text: string): Promise<void>;
  /** Type into a field with the keyboard. */
  type(selector: string, text: string): Promise<void>;
  /** Android's back button, and the swipe from the left edge on an iPhone. */
  back(): Promise<void>;
  turn(orientation: 'PORTRAIT' | 'LANDSCAPE'): Promise<void>;
  /** Send the app to the background and return to it. */
  leaveFor(seconds: number): Promise<void>;
  /** End the app and start it again. */
  restart(): Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quoted = (text: string) => JSON.stringify(text);

export class AppiumPhone implements Phone {
  private webview = '';
  private readonly ios = e2ePlatform() === 'ios';

  private constructor(readonly browser: WebdriverIO.Browser) {}

  static async start(name: string): Promise<AppiumPhone> {
    const browser = await newBrowser({
      ...appiumConnection(),
      logLevel: 'warn',
      // The POST /session that creates the session also compiles WebDriverAgent
      // on the first iOS run (~4-5 min cold). The default 120s client timeout,
      // and even 300s, aborts mid-build, so give the HTTP request room to
      // outlast the whole WDA xcodebuild (must exceed appium:wdaLaunchTimeout).
      // BrowserStack builds nothing, and now and then never answers the first
      // request while a second one starts at once (run 52353126507). So it is
      // asked again after 5 minutes, within the limit of useApp's beforeAll.
      connectionRetryTimeout: onRealDevice() ? 300_000 : 600_000,
      capabilities: mobileCapabilities(name),
    });
    return new AppiumPhone(browser);
  }

  /** The web view's context by name, without going into it. */
  webviewName(): Promise<string> {
    return waitForTauriWebviewContext(this.browser);
  }

  async enterPage(): Promise<void> {
    // After a restart the page of the app that ended can still be listed for
    // a moment, and answers nothing. Then the list is read again.
    const end = Date.now() + 90_000;
    for (;;) {
      try {
        this.webview = await switchToTauriWebview(this.browser);
        await waitForFrontendReady(this.browser);
        return;
      } catch (err) {
        if (Date.now() > end) throw err;
        await this.browser.switchContext('NATIVE_APP').catch(() => {});
        await sleep(2_000);
      }
    }
  }

  /** Do something outside the page, and come back to it. */
  private async native<T>(work: () => Promise<T>): Promise<T> {
    await this.browser.switchContext('NATIVE_APP');
    try {
      return await work();
    } finally {
      await this.browser.switchContext(this.webview);
    }
  }

  // The web view does not start at the corner of the screen (status bar, safe
  // area) and Android counts in real pixels, so its frame is looked up.
  async finger(points: Point[], { duration = 250, holdFor = 60 }: TouchOptions = {}) {
    const pageWidth = await this.browser.execute(() => innerWidth);
    await this.native(async () => {
      const view = await this.browser.$(
        this.ios ? '-ios class chain:**/XCUIElementTypeWebView' : 'android.webkit.WebView',
      );
      await view.waitForExist({
        timeout: 15_000,
        timeoutMsg: 'the device finds no web view: is a system prompt over the app?',
      });
      const frame = await this.browser.getElementRect(await view.elementId);
      const scale = frame.width / pageWidth;
      const at = ({ x, y }: Point) => ({
        x: Math.round(frame.x + x * scale),
        y: Math.round(frame.y + y * scale),
      });
      const [from, ...rest] = points;
      let move = this.browser
        .action('pointer', { parameters: { pointerType: 'touch' } })
        .move(at(from))
        .down()
        .pause(holdFor);
      for (const point of rest) {
        move = move.move({ ...at(point), duration: Math.round(duration / rest.length) });
      }
      await move.up().perform();
    });
  }

  // What a screen reader is given, which includes the frame an email is drawn
  // in. The page cannot look into that frame.
  private find(text: string) {
    return this.browser.$(
      this.ios
        ? `-ios predicate string:label CONTAINS ${quoted(text)} OR value CONTAINS ${quoted(text)}`
        : `android=new UiSelector().textContains(${quoted(text)})`,
    );
  }

  async reads(text: string, timeout: number): Promise<void> {
    await this.native(async () => {
      await (
        await this.find(text)
      ).waitForExist({
        timeout,
        timeoutMsg: `the device does not read "${text}" on the screen`,
      });
    });
  }

  async tapText(text: string): Promise<void> {
    await this.native(async () => {
      const found = await this.find(text);
      await found.waitForExist({ timeout: 30_000 });
      const box = await this.browser.getElementRect(await found.elementId);
      await this.browser
        .action('pointer', { parameters: { pointerType: 'touch' } })
        .move({ x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) })
        .down()
        .pause(60)
        .up()
        .perform();
    });
  }

  async type(selector: string, text: string): Promise<void> {
    const field = await this.browser.$(selector);
    await field.waitForExist({ timeout: 30_000 });
    // On an iPhone, Appium types into the page with a script. That fills an
    // input but not the editor, and never brings up the keyboard.
    if (this.ios && (await field.getAttribute('contenteditable')) === 'true') {
      return this.typeWithKeyboard(selector, text);
    }
    await field.click();
    await field.addValue(text);
  }

  private async typeWithKeyboard(selector: string, text: string): Promise<void> {
    const at = await this.browser.execute((css) => {
      const box = document.querySelector(css)!.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + Math.min(24, box.height / 2) };
    }, selector);
    await this.finger([at]);
    await this.native(async () => {
      await this.browser.waitUntil(() => this.browser.isKeyboardShown(), {
        timeout: 15_000,
        timeoutMsg: `no keyboard came up for ${selector}`,
      });
      const keys = this.browser.action('key');
      for (const letter of text) keys.down(letter).up(letter);
      await keys.perform();
    });
  }

  async back(): Promise<void> {
    if (!this.ios) return this.native(() => this.browser.back());
    const { width, height } = await this.browser.execute(() => ({
      width: innerWidth,
      height: innerHeight,
    }));
    const y = height / 2;
    return this.finger(
      [0.005, 0.2, 0.4, 0.6, 0.8].map((part) => ({ x: width * part, y })),
      { duration: 300, holdFor: 30 },
    );
  }

  turn(orientation: 'PORTRAIT' | 'LANDSCAPE'): Promise<void> {
    return this.native(async () => {
      await this.browser.setOrientation(orientation);
    });
  }

  leaveFor(seconds: number): Promise<void> {
    return this.native(async () => {
      await this.browser.execute('mobile: backgroundApp', { seconds });
    });
  }

  async restart(): Promise<void> {
    await this.browser.switchContext('NATIVE_APP');
    // (BrowserStack signs the iPhone app again, so its id is asked for)
    const app = this.ios
      ? {
          bundleId: ((await this.browser.execute('mobile: activeAppInfo')) as { bundleId: string })
            .bundleId,
        }
      : { appId: await this.browser.getCurrentPackage() };
    // Off the screen first, as a person ends an app. A web view writes what
    // was saved in localStorage to disk a few seconds late, or on its way to
    // the background; ended before that, the last changes are lost.
    await this.browser.execute('mobile: backgroundApp', { seconds: -1 });
    await sleep(6_000);
    await this.browser.execute('mobile: terminateApp', app);
    await sleep(1_000);
    await this.browser.execute('mobile: activateApp', app);
    await sleep(2_000);
    await this.enterPage();
  }
}
