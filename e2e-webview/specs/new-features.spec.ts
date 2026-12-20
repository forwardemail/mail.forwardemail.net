/**
 * What this release added, in the real desktop WebView (WebKitGTK, WebView2,
 * WKWebView): one-click Select all, the rails on every page, the tooltip layer,
 * changing the interface language, and the AI assistant talking to a model on
 * this computer (a stand-in OpenAI-compatible server, as Ollama would be).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { newBrowser, closeBrowser } from '../support/browser.js';
import { resolveAppBinary } from '../support/platform.js';
import { openApp } from '../support/app.js';
import { clearStorage } from '../support/state.js';
import { activateDemo } from '../support/demo.js';

/** A local model server: lists one model and answers every chat with "pong". */
function startModelServer(): Promise<{ url: string; asked: string[]; close: () => void }> {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors).end();
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'local-test-model' }] }));
        return;
      }
      if (req.url?.endsWith('/chat/completions')) {
        const stream = (JSON.parse(body || '{}') as { stream?: boolean }).stream;
        if (stream) {
          res.writeHead(200, { ...cors, 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'pong' } }] })}\n\n`);
          res.end('data: [DONE]\n\n');
        } else {
          res.writeHead(200, { ...cors, 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }),
          );
        }
        return;
      }
      res.writeHead(404, cors).end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}/v1`, asked, close: () => server.close() });
    });
  });
}

describe('new in this release, in the desktop app', () => {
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
    await browser.waitUntil(
      async () => (await browser.$$('[data-testid="message-row"]')).length > 0,
      { timeout: 20_000, timeoutMsg: 'no message rows in the demo' },
    );
  });

  const run = <T>(script: string): Promise<T> =>
    browser.execute(new Function(script) as () => T) as Promise<T>;
  const go = (path: string) =>
    run(
      `history.pushState({}, '', ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent('popstate'));`,
    );

  it('Select all checks every row in one click, and one more clears them', async () => {
    const counts = () =>
      run<[number, number]>(`
        const rows = [...document.querySelectorAll('[data-conversation-row]')].filter((r) => r.offsetParent);
        return [rows.length, rows.filter((r) => r.getAttribute('aria-selected') === 'true').length];`);
    await run(`document.querySelector('[data-testid="select-all"]').click()`);
    await browser.waitUntil(
      async () => {
        const [all, checked] = await counts();
        return all > 0 && all === checked;
      },
      { timeout: 5_000, timeoutMsg: 'not every row was checked by one click' },
    );
    await run(`document.querySelector('[data-testid="select-all"]').click()`);
    await browser.waitUntil(async () => (await counts())[1] === 0, {
      timeout: 5_000,
      timeoutMsg: 'the rows stayed checked',
    });
  });

  it('shows the table with its columns, and the reading pane under the list, from the View menu', async () => {
    const click = (selector: string) =>
      run(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await click('[data-testid="view-menu-toggle"]');
    await browser.waitUntil(
      async () => run<boolean>(`return !!document.querySelector('[data-testid="view-menu"]')`),
      { timeout: 5_000, timeoutMsg: 'the View menu did not open' },
    );
    // every choice with its icon
    expect(
      await run<number>(
        `return document.querySelectorAll('[data-testid="view-menu"] [role="menuitemradio"] svg').length`,
      ),
    ).toBeGreaterThanOrEqual(6);
    await click('[data-list-style="table"]');
    await browser.waitUntil(
      async () =>
        run<boolean>(`
          const header = document.querySelector('[data-testid="message-table-header"]');
          const columns = header ? [...header.querySelectorAll('[role="columnheader"]')] : [];
          const cell = document.querySelector('[data-conversation-row] [data-cell="subject"]');
          return columns.length >= 4 && columns.every((c) => c.getBoundingClientRect().width > 0) &&
            !!cell && cell.textContent.trim().length > 0;`),
      { timeout: 10_000, timeoutMsg: 'the table and its columns are not on screen' },
    );

    await click('[data-testid="view-menu-toggle"]');
    await click('[data-reader-pane="below"]');
    await run(
      `[...document.querySelectorAll('[data-conversation-row]')].find((r) => r.offsetParent).click()`,
    );
    // Under the list means it starts where the list ends and lines up with
    // its left edge. No fixed height: the macOS arm64 runner's window is
    // about 180px tall, which leaves the reader exactly 100px.
    await browser.waitUntil(
      async () =>
        run<boolean>(`
          const list = document.querySelector('[data-testid="message-list-pane"]').getBoundingClientRect();
          const reader = document.querySelector('[data-testid="reader-pane"]').getBoundingClientRect();
          const handle = document.querySelector('[data-testid="pane-resizer"]');
          return reader.height > 0 && reader.top >= list.bottom - 2 &&
            Math.abs(reader.left - list.left) < 2 &&
            handle && handle.getAttribute('aria-orientation') === 'horizontal';`),
      { timeout: 10_000, timeoutMsg: 'the reading pane is not under the list' },
    );

    // The same choice in Settings > Appearance > Layout.
    await go('/mailbox/settings#appearance');
    await browser.waitUntil(
      async () =>
        run<boolean>(
          `return !!document.querySelector('[data-layout-option="horizontal"] input')?.checked`,
        ),
      { timeout: 10_000, timeoutMsg: 'Settings does not show the horizontal layout as chosen' },
    );
  });

  it('draws one tooltip layer above the panes', async () => {
    expect(await run<number>(`return document.querySelectorAll('.fe-tooltip-layer').length`)).toBe(
      1,
    );
  });

  it('keeps the account and section rails on Settings, and the current account goes back to its inbox', async () => {
    await go('/mailbox/settings');
    await browser.waitUntil(
      async () =>
        run<boolean>(
          `return Boolean(document.querySelector('[data-testid="page-rails"] [data-testid="app-rail"]'))`,
        ),
      { timeout: 10_000, timeoutMsg: 'no rails on Settings' },
    );
    expect(
      await run<number>(`return document.querySelectorAll('[data-testid="app-rail"]').length`),
    ).toBe(1);
    await run(
      `document.querySelector('[data-testid="page-rails"] [data-testid="account-rail-avatar"][aria-current="true"]').click()`,
    );
    await browser.waitUntil(
      async () => (await run<string>(`return location.pathname`)) === '/mailbox',
      {
        timeout: 10_000,
        timeoutMsg: 'the current account did not go back to its inbox',
      },
    );
  });

  it('changes the interface language without a reload, and back', async () => {
    await go('/mailbox/settings#appearance');
    await browser.waitUntil(
      async () =>
        run<boolean>(`return Boolean(document.querySelector('[data-testid="settings-language"]'))`),
      { timeout: 10_000, timeoutMsg: 'no language picker in Settings > Appearance' },
    );
    const pick = (code: string) =>
      run(`
        const select = document.querySelector('[data-testid="settings-language"]');
        select.value = ${JSON.stringify(code)};
        select.dispatchEvent(new Event('change', { bubbles: true }));`);
    await pick('de');
    await browser.waitUntil(
      async () => (await run<string>(`return document.documentElement.lang`)) === 'de',
      {
        timeout: 10_000,
        timeoutMsg: 'lang did not become de',
      },
    );
    await pick('ar');
    await browser.waitUntil(
      async () => (await run<string>(`return document.documentElement.dir`)) === 'rtl',
      {
        timeout: 10_000,
        timeoutMsg: 'Arabic did not turn the page right to left',
      },
    );
    await pick('en');
    await browser.waitUntil(
      async () => (await run<string>(`return document.documentElement.lang`)) === 'en',
      {
        timeout: 10_000,
        timeoutMsg: 'lang did not come back to en',
      },
    );
  });

  it('connects the AI assistant to a model on this computer', async () => {
    const model = await startModelServer();
    try {
      await go('/mailbox/settings#ai');
      await browser.waitUntil(
        async () =>
          run<boolean>(`return Boolean(document.querySelector('[data-testid="ai-settings"]'))`),
        { timeout: 10_000, timeoutMsg: 'no AI Assistant section in Settings' },
      );
      await run(`document.querySelector('[data-testid="ai-enabled"]').click()`);
      await run(`
        const input = document.querySelector('[data-testid="ai-base-url"]');
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(input, ${JSON.stringify(model.url)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));`);
      // Typed before the models are listed: the list then takes the field's
      // place with this model chosen.
      await run(`
        const input = document.querySelector('[data-testid="ai-model"]');
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(input, 'local-test-model');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));`);
      await run(`document.querySelector('[data-testid="ai-fetch-models"]').click()`);
      await browser.waitUntil(async () => model.asked.some((a) => a.endsWith('/v1/models')), {
        timeout: 15_000,
        timeoutMsg: `the app did not ask the model server for its models (${model.asked.join(', ')})`,
      });
      await browser.waitUntil(
        async () =>
          run<boolean>(
            `return document.querySelector('[data-testid="ai-model-list"]')?.textContent.trim() === 'local-test-model'`,
          ),
        { timeout: 10_000, timeoutMsg: 'the listed models did not show the chosen model' },
      );
      await run(`document.querySelector('[data-testid="ai-test"]').click()`);
      await browser.waitUntil(
        async () =>
          run<boolean>(
            `return document.querySelector('[data-testid="ai-status"]')?.dataset.ok === 'true'`,
          ),
        {
          timeout: 20_000,
          timeoutMsg: 'Test connection did not succeed',
        },
      );
      expect(model.asked.some((a) => a.includes('/chat/completions'))).toBe(true);
    } finally {
      model.close();
    }
  });
});
