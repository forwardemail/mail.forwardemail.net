/**
 * Offering a newer browser extension (src/utils/extension-update.ts), with a
 * stand-in for the extension's script in the page and for the release list.
 * The extension's own half is covered by scripts/test-extension.mjs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EXTENSION_INFO,
  EXTENSION_UPDATE,
  FROM_EXTENSION,
  MARKER,
  TO_EXTENSION,
  UPDATE_READY_EVENT,
  updatesFor,
  type Request,
} from '../../extension/protocol';
import { resetExtensionBridgeForTests } from '../../src/backends/engine-extension';
import {
  checkExtensionUpdate,
  offerExtensionUpdate,
  onExtensionUpdateReady,
} from '../../src/utils/extension-update';

const post = (message: unknown) =>
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { channel: FROM_EXTENSION, message },
      source: window,
      origin: window.location.origin,
    }),
  );

let asked: string[];
let original: typeof window.postMessage;

/** Stands in for the extension: answers its own commands with `answers[cmd]`, or not at all. */
function extension(version: string, answers: Record<string, unknown> = {}) {
  document.documentElement.dataset[MARKER] = version;
  window.postMessage = ((data: { channel?: string; message?: Request }) => {
    if (data?.channel !== TO_EXTENSION || !data.message || 'part' in data.message) return;
    const { id, cmd } = data.message;
    asked.push(cmd);
    if (cmd in answers) queueMicrotask(() => post({ id, ok: true, result: answers[cmd] }));
    // (an extension from before these commands passes them to the engine, which refuses)
    else queueMicrotask(() => post({ id, ok: false, error: { kind: 'input', message: 'no' } }));
  }) as typeof window.postMessage;
}

/** The release list as GitHub answers it. */
function latestRelease(version: string, assets: string[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        tag_name: `v${version}`,
        html_url: `https://example.test/releases/v${version}`,
        assets: assets.map((name) => ({
          name,
          browser_download_url: `https://github.com/forwardemail/mail.forwardemail.net/releases/download/v${version}/${name}`,
        })),
      }),
    })),
  );
}

const both = (v: string) => [
  `forward-email-extension-${v}-chrome.zip`,
  `forward-email-extension-${v}-firefox.zip`,
  `Forward.Email_${v}_universal.dmg`,
];

beforeEach(() => {
  asked = [];
  original = window.postMessage;
  localStorage.clear();
  resetExtensionBridgeForTests();
});

afterEach(() => {
  window.postMessage = original;
  delete document.documentElement.dataset[MARKER];
  vi.unstubAllGlobals();
});

describe('how an extension gets its updates', () => {
  it('goes by how it was installed', () => {
    expect(updatesFor('normal')).toBe('browser');
    expect(updatesFor('admin')).toBe('browser');
    expect(updatesFor('development')).toBe('manual');
    expect(updatesFor('sideload')).toBe('manual');
    expect(updatesFor(undefined)).toBe('manual');
  });
});

describe('looking for a newer extension', () => {
  it('asks nothing when the extension is not installed', async () => {
    latestRelease('2.0.0', both('2.0.0'));
    expect(await checkExtensionUpdate()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('finds the newer release for an extension loaded from a download', async () => {
    extension('1.2.7', { [EXTENSION_INFO]: { version: '1.2.7', updates: 'manual', ready: null } });
    latestRelease('1.3.0', both('1.3.0'));
    expect(await checkExtensionUpdate()).toEqual({
      installed: '1.2.7',
      latest: '1.3.0',
      how: 'manual',
      // the archive for this browser, straight from the release
      url: 'https://github.com/forwardemail/mail.forwardemail.net/releases/download/v1.3.0/forward-email-extension-1.3.0-chrome.zip',
    });
  });

  it('says the browser brings it for an extension from a store', async () => {
    extension('1.2.7', { [EXTENSION_INFO]: { version: '1.2.7', updates: 'browser', ready: null } });
    latestRelease('1.3.0', both('1.3.0'));
    expect((await checkExtensionUpdate())?.how).toBe('browser');
  });

  it('offers an update the browser already has, without asking the release list', async () => {
    extension('1.2.7', {
      [EXTENSION_INFO]: { version: '1.2.7', updates: 'browser', ready: '1.3.0' },
    });
    latestRelease('1.2.7', both('1.2.7'));
    expect(await checkExtensionUpdate()).toMatchObject({ how: 'ready', latest: '1.3.0' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('treats an extension from before it could answer as a download', async () => {
    extension('1.2.7');
    latestRelease('1.3.0', both('1.3.0'));
    expect((await checkExtensionUpdate())?.how).toBe('manual');
  });

  it('offers nothing when the extension is the latest, or newer', async () => {
    extension('1.3.0', { [EXTENSION_INFO]: { version: '1.3.0', updates: 'manual', ready: null } });
    latestRelease('1.3.0', both('1.3.0'));
    expect(await checkExtensionUpdate()).toBeNull();
    localStorage.clear();
    latestRelease('1.2.9', both('1.2.9'));
    expect(await checkExtensionUpdate({ forceRefresh: true })).toBeNull();
  });

  it('offers nothing for a release that has no extension, or when the list cannot be read', async () => {
    extension('1.2.7', { [EXTENSION_INFO]: { version: '1.2.7', updates: 'manual', ready: null } });
    latestRelease('1.3.0', ['Forward.Email_1.3.0_universal.dmg']);
    expect(await checkExtensionUpdate()).toBeNull();
    localStorage.clear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    expect(await checkExtensionUpdate({ forceRefresh: true })).toBeNull();
  });
});

describe('offering the update', () => {
  const toasts = () => ({ show: vi.fn() });

  it('downloads the newer archive for a downloaded extension, then restarts it from its folder', async () => {
    vi.useFakeTimers();
    extension('1.2.7', {
      [EXTENSION_INFO]: { version: '1.2.7', updates: 'manual', ready: null },
      [EXTENSION_UPDATE]: 'restarting',
    });
    latestRelease('1.3.0', both('1.3.0'));
    const host = toasts();
    const open = vi.fn();
    const reload = vi.fn();

    await offerExtensionUpdate({ toasts: host, open, reload });

    expect(host.show).toHaveBeenCalledTimes(1);
    const [message, , options] = host.show.mock.calls[0];
    expect(message).toContain('1.3.0');
    expect(message).toContain('1.2.7');
    expect(options.duration).toBe(0);
    expect(options.action.label).toBe('Download update');
    options.action.callback();
    expect(open).toHaveBeenCalledWith(
      'https://github.com/forwardemail/mail.forwardemail.net/releases/download/v1.3.0/forward-email-extension-1.3.0-chrome.zip',
    );

    // then, with the files replaced, the extension is restarted from them
    expect(host.show).toHaveBeenCalledTimes(2);
    const [next, , then] = host.show.mock.calls[1];
    expect(next).toMatch(/Unzip/);
    expect(then.action.label).toBe('Apply update');
    then.action.callback();
    await vi.advanceTimersByTimeAsync(2000);
    expect(asked).toContain(EXTENSION_UPDATE);
    expect(reload).toHaveBeenCalledTimes(1);
    vi.useRealTimers();

    // not offered again on the next page load
    await offerExtensionUpdate({ toasts: host, open, reload });
    expect(host.show).toHaveBeenCalledTimes(2);
  });

  it('takes no download address that is not the release on GitHub', async () => {
    extension('1.2.7', { [EXTENSION_INFO]: { version: '1.2.7', updates: 'manual', ready: null } });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          tag_name: 'v1.3.0',
          assets: [
            {
              name: 'forward-email-extension-1.3.0-chrome.zip',
              browser_download_url: 'https://downloads.example.test/extension.zip',
            },
          ],
        }),
      })),
    );
    expect((await checkExtensionUpdate())?.url).toBe(
      'https://forwardemail.net/download#fe-download-extension-group',
    );
  });

  it('leaves an extension from a store to the browser', async () => {
    extension('1.2.7', { [EXTENSION_INFO]: { version: '1.2.7', updates: 'browser', ready: null } });
    latestRelease('1.3.0', both('1.3.0'));
    const host = toasts();
    await offerExtensionUpdate({ toasts: host, open: vi.fn() });
    expect(host.show).not.toHaveBeenCalled();
  });

  it('applies an update the browser has ready when the user says so, then reloads', async () => {
    vi.useFakeTimers();
    extension('1.2.7', {
      [EXTENSION_INFO]: { version: '1.2.7', updates: 'browser', ready: '1.3.0' },
      [EXTENSION_UPDATE]: 'restarting',
    });
    const host = toasts();
    const reload = vi.fn();
    await offerExtensionUpdate({ toasts: host, open: vi.fn(), reload });
    const [message, , options] = host.show.mock.calls[0];
    expect(message).toContain('1.3.0');
    expect(options.action.label).toBe('Update now');

    options.action.callback();
    await vi.advanceTimersByTimeAsync(2000);
    expect(asked).toContain(EXTENSION_UPDATE);
    expect(reload).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('hears of an update the browser downloads while the page is open', () => {
    extension('1.2.7');
    const heard: string[] = [];
    const stop = onExtensionUpdateReady((version) => heard.push(version));
    post({ event: UPDATE_READY_EVENT, payload: { version: '1.3.0' } });
    post({ event: 'mail:changed', payload: { version: '9.9.9' } });
    expect(heard).toEqual(['1.3.0']);
    stop();
  });
});
