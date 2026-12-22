/**
 * The browser extension's background script (extension/entrypoints/background.ts)
 * with a stand-in for the browser. The extension and the engine together are
 * covered by scripts/test-extension.mjs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the browser's API, as far as the script uses it
type Stub = any;
const { browser } = vi.hoisted(() => ({ browser: {} as { [api: string]: Stub } }));
vi.mock('wxt/browser', () => ({ browser }));
vi.mock('wxt/utils/define-background', () => ({ defineBackground: (main: () => void) => main }));

import background from '../../extension/entrypoints/background';
import { PORT_NAME } from '../../extension/protocol';

/** An event of the browser's: what listens to it, and fire(). */
function event() {
  const listeners: ((...args: never[]) => unknown)[] = [];
  return {
    addListener: (listener: (...args: never[]) => unknown) => void listeners.push(listener),
    fire: (...args: unknown[]) => listeners.forEach((listener) => listener(...(args as never[]))),
  };
}

const ORIGIN = 'https://mail.example.com';

function openPage() {
  const page = {
    name: PORT_NAME,
    sender: { id: 'ext', frameId: 0, url: `${ORIGIN}/mailbox` },
    onMessage: event(),
    onDisconnect: event(),
    postMessage: vi.fn(),
    disconnect: vi.fn(),
  };
  browser.runtime.onConnect.fire(page);
  return page;
}

const allow = () =>
  browser.runtime.onMessage.fire(
    { allowLocal: true },
    { id: 'ext', url: 'ext://approve.html?host=127.0.0.1', tab: { windowId: 7 } },
  );

let host: { postMessage: ReturnType<typeof vi.fn> };

beforeEach(() => {
  host = {
    postMessage: vi.fn(),
    onMessage: event(),
    onDisconnect: event(),
    disconnect: vi.fn(),
  } as never;
  browser.runtime = {
    id: 'ext',
    getManifest: () => ({ version: '1.0.0', content_scripts: [{ matches: [`${ORIGIN}/*`] }] }),
    getURL: (path: string) => `ext:/${path}`,
    connectNative: vi.fn(() => host),
    onConnect: event(),
    onMessage: event(),
  };
  browser.windows = {
    create: vi.fn(async () => ({ id: 7 })),
    remove: vi.fn(async () => {}),
    onRemoved: event(),
  };
  (background as unknown as () => void)();
});

describe('allowing a server on the local network', () => {
  async function ask() {
    const page = openPage();
    page.onMessage.fire({
      id: 1,
      cmd: 'mail_allow_local',
      args: { host: '127.0.0.1', port: 993 },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(browser.windows.create).toHaveBeenCalledTimes(1);
    return page;
  }

  it('tells the engine once the user says yes', async () => {
    await ask();
    allow();
    expect(host.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ cmd: 'approve_local', args: { host: '127.0.0.1', port: 993 } }),
    );
  });

  it('starts no engine when the last page closed before the answer', async () => {
    const page = await ask();
    page.onDisconnect.fire();
    allow();
    expect(browser.runtime.connectNative).not.toHaveBeenCalled();
  });
});
