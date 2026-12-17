import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { newBrowser, closeBrowser } from '../support/browser.js';
import { resolveAppBinary } from '../support/platform.js';
import { openApp } from '../support/app.js';
import { clearStorage } from '../support/state.js';
import { activateDemo } from '../support/demo.js';

// The email body renders in a sandboxed srcdoc frame. Whatever isolation the
// engine supports (frame-isolation-probe.ts: opaque on current engines,
// allow-same-origin on older WebKit), the frame runtime must reach the app:
// it reports ready and a height. And an opaque frame must really be opaque.
describe('email frame isolation', () => {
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
    await openApp(browser);
    await clearStorage(browser);
    await openApp(browser);
    await activateDemo(browser);
  });

  async function openFirstMessage(): Promise<void> {
    await browser.waitUntil(
      async () => (await browser.$$('[data-testid="message-row"]')).length > 0,
      { timeout: 15_000, timeoutMsg: 'no message rows rendered after demo activation' },
    );
    const rows = await browser.$$('[data-testid="message-row"]');
    await rows[0].click();
  }

  // What reached the page from email frames, and what the app warned about,
  // so a failure on a CI runner says whether the runtime never spoke, spoke
  // and was turned away, or had its frame rebuilt under it.
  async function recordFrameTraffic(): Promise<void> {
    await browser.execute(() => {
      const w = window as unknown as { __feFrameLog?: string[] };
      const log: string[] = (w.__feFrameLog = []);
      const start = performance.now();
      const at = () => `${Math.round(performance.now() - start)}ms`;
      window.addEventListener(
        'message',
        (event) => {
          const data = event.data as { type?: string; payload?: { token?: string } } | null;
          if (!data || typeof data !== 'object' || !data.type) return;
          const frames = Array.from(document.querySelectorAll('iframe.fe-email-iframe'));
          const from = frames.findIndex(
            (f) => (f as HTMLIFrameElement).contentWindow === event.source,
          );
          log.push(
            `${at()} ${data.type} token=${data.payload?.token ?? '-'} origin=${event.origin || '(empty)'} frame=${from}`,
          );
        },
        true,
      );
      const warn = console.warn.bind(console);
      console.warn = (...args: unknown[]) => {
        log.push(`${at()} warn ${args.map(String).join(' ').slice(0, 200)}`);
        warn(...args);
      };
    });
  }

  async function frameReport(): Promise<string> {
    return browser
      .execute(() => {
        const frames = Array.from(document.querySelectorAll('iframe.fe-email-iframe'));
        const shown = frames.map((f) => {
          const doc = f.getAttribute('srcdoc') || '';
          const token = doc.match(/data-fe-token="([^"]*)"/)?.[1] ?? '-';
          return `isolation=${f.getAttribute('data-frame-isolation')} ready=${f.getAttribute('data-frame-ready')} token=${token} height=${Math.round(f.getBoundingClientRect().height)}`;
        });
        const log = (window as unknown as { __feFrameLog?: string[] }).__feFrameLog || [];
        return `frames: ${shown.join(' | ') || 'none'}\nheard: ${log.join('\n  ') || 'nothing'}`;
      })
      .catch((error: Error) => `the page did not answer: ${error.message}`);
  }

  it('renders the email in a frame whose runtime reports in, isolated where the engine allows', async () => {
    await recordFrameTraffic();
    await openFirstMessage();

    try {
      await browser.waitUntil(
        async () =>
          browser.execute(() =>
            Array.from(document.querySelectorAll('iframe.fe-email-iframe')).some(
              (f) => f.getAttribute('data-frame-ready') === 'true',
            ),
          ),
        // WebView2 starts a separate process for an opaque frame, and the
        // first one on a cold Windows runner has taken longer than 15s
        { timeout: 40_000 },
      );
    } catch {
      throw new Error(
        `the email frame runtime never posted ready to the app\n${await frameReport()}`,
      );
    }

    const frame = await browser.execute(() => {
      const f = Array.from(document.querySelectorAll('iframe.fe-email-iframe')).find(
        (el) => el.getAttribute('data-frame-ready') === 'true',
      ) as HTMLIFrameElement;
      let documentReachable = false;
      try {
        documentReachable = f.contentDocument !== null;
      } catch {
        documentReachable = false;
      }
      return {
        sandbox: f.getAttribute('sandbox') || '',
        isolation: f.getAttribute('data-frame-isolation') || '',
        documentReachable,
        height: f.getBoundingClientRect().height,
      };
    });

    console.log(`[email-frame-isolation] this engine runs the email frame as: ${frame.isolation}`);
    const tokens = frame.sandbox.split(/\s+/);
    expect(tokens).toContain('allow-scripts');
    expect(frame.height).toBeGreaterThan(50);
    if (frame.isolation === 'opaque') {
      expect(tokens).not.toContain('allow-same-origin');
      expect(frame.documentReachable).toBe(false);
    } else {
      expect(frame.isolation).toBe('same-origin');
      expect(tokens).toContain('allow-same-origin');
    }
  });
});
