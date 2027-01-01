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
      // When each email frame was added and when it finished loading. A frame
      // whose script request never comes back never fires load.
      const seen = new WeakSet<Element>();
      new MutationObserver(() => {
        document.querySelectorAll('iframe.fe-email-iframe').forEach((f, index) => {
          if (seen.has(f)) return;
          seen.add(f);
          log.push(`${at()} frame ${index} added`);
          f.addEventListener('load', () => log.push(`${at()} frame ${index} loaded`));
        });
      }).observe(document.body, { subtree: true, childList: true });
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
          return `isolation=${f.getAttribute('data-frame-isolation')} ready=${f.getAttribute('data-frame-ready')} rebuilds=${f.getAttribute('data-frame-rebuilds')} token=${token} height=${Math.round(f.getBoundingClientRect().height)}`;
        });
        const log = (window as unknown as { __feFrameLog?: string[] }).__feFrameLog || [];
        // The engine and its version: a runner whose WebView2 was updated shows here
        return `engine: ${navigator.userAgent}\nframes: ${shown.join(' | ') || 'none'}\nheard: ${log.join('\n  ') || 'nothing'}`;
      })
      .catch((error: Error) => `the page did not answer: ${error.message}`);
  }

  // What the stalled frame itself says, asked from inside it: did its script
  // arrive (and with what status), can it fetch the script now, what does the
  // content policy refuse there, and does a message it posts reach the app?
  async function insideFrame(): Promise<string> {
    try {
      await browser.execute(() => {
        const w = window as unknown as { __feProbe?: string };
        w.__feProbe = 'not heard';
        window.addEventListener('message', (event) => {
          if (event.data === 'fe-frame-probe') w.__feProbe = `heard, origin=${event.origin}`;
        });
      });
      await browser.switchFrame(await browser.$('iframe.fe-email-iframe'));
      const inside = await browser.executeAsync((done: (result: string) => void) => {
        const out: string[] = [];
        const say = (line: string) => out.push(line);
        say(`origin=${self.origin} readyState=${document.readyState} href=${location.href}`);
        const script = document.querySelector('script[src]') as HTMLScriptElement | null;
        const url = script?.src || '';
        say(`script tag: ${url || 'none'}`);
        const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
        say(
          `resources: ${
            entries
              .map(
                (e) =>
                  `${e.name} status=${(e as unknown as { responseStatus?: number }).responseStatus ?? '?'} size=${e.transferSize} ${Math.round(e.duration)}ms`,
              )
              .join(' ; ') || 'none'
          }`,
        );
        document.addEventListener('securitypolicyviolation', (event) =>
          say(`policy refused ${event.blockedURI} by ${event.effectiveDirective}`),
        );
        try {
          parent.postMessage('fe-frame-probe', '*');
          say('posted a message to the app');
        } catch (error) {
          say(`postMessage threw: ${(error as Error).message}`);
        }
        const again = document.createElement('script');
        again.src = `${url}${url.includes('?') ? '&' : '?'}probe=1`;
        again.addEventListener('load', () => say('script added now: loaded'));
        again.addEventListener('error', () => say('script added now: failed to load'));
        document.head.appendChild(again);
        fetch(url, { mode: 'no-cors' })
          .then((r) => say(`fetch now: type=${r.type} status=${r.status}`))
          .catch((e: Error) => say(`fetch now failed: ${e.message}`))
          .finally(() => setTimeout(() => done(out.join('\n  ')), 2500));
      });
      await browser.switchFrame(null);
      const heard = await browser.execute(
        () => (window as unknown as { __feProbe?: string }).__feProbe || 'no probe',
      );
      return `${inside}\n  the app: ${heard}`;
    } catch (error) {
      await browser.switchFrame(null).catch(() => {});
      return `could not look inside the frame: ${(error as Error).message}`;
    }
  }

  // After a frame failed to report in: can the app still fetch the frame
  // script, and does a new opaque frame in the same page start? Tells a stuck
  // request handler from a page that cannot start such frames at all.
  async function afterFailureChecks(): Promise<string> {
    return browser
      .executeAsync((done: (result: string) => void) => {
        const out: string[] = [];
        const start = performance.now();
        const at = () => `${Math.round(performance.now() - start)}ms`;
        fetch('/email-iframe.js')
          .then((r) => out.push(`${at()} fetch /email-iframe.js: ${r.status}`))
          .catch((e: Error) => out.push(`${at()} fetch /email-iframe.js failed: ${e.message}`));
        const token = 'check';
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts');
        const original = document.querySelector('iframe.fe-email-iframe')?.getAttribute('srcdoc');
        frame.srcdoc = (original || '').replace(
          /data-fe-token="[^"]*"/,
          `data-fe-token="${token}"`,
        );
        frame.addEventListener('load', () => out.push(`${at()} new frame loaded`));
        const finish = (what: string) => {
          out.push(`${at()} new frame: ${what}`);
          window.removeEventListener('message', onMessage);
          frame.remove();
          done(out.join('\n  '));
        };
        const onMessage = (event: MessageEvent) => {
          if (event.source !== frame.contentWindow) return;
          if ((event.data as { type?: string })?.type === 'ready') finish('reported ready');
        };
        window.addEventListener('message', onMessage);
        document.body.appendChild(frame);
        setTimeout(() => finish('no ready in 15s'), 15_000);
      })
      .catch((error: Error) => `the checks did not finish: ${error.message}`);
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
      const report = await frameReport();
      throw new Error(
        `the email frame runtime never posted ready to the app\n${report}\ninside the frame:\n  ${await insideFrame()}\nthen:\n  ${await afterFailureChecks()}`,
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
        engine: navigator.userAgent,
        rebuilds: Number(f.getAttribute('data-frame-rebuilds') || 0),
      };
    });

    console.log(
      `[email-frame-isolation] this engine runs the email frame as: ${frame.isolation} (${frame.engine})`,
    );
    // The app builds a stalled frame again (EmailIframe, Windows). The test
    // passes then, as the user does see the email, but slowly: say so.
    if (frame.rebuilds > 0) {
      console.log(
        `::warning title=Email frame rebuilt::the first email frame did not report in and was built again\n${await frameReport()}`,
      );
    }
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
