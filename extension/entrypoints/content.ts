/**
 * Runs in each Forward Email page, between the page and the extension.
 *
 * It says the extension is here before the page's own scripts start, and
 * passes the page's mail commands on. Only the page itself is listened to:
 * an email is shown in a frame of its own, which is another window and is
 * never answered.
 */
import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser, type Runtime } from 'wxt/browser';
import {
  FROM_EXTENSION,
  MARKER,
  PAGES,
  PORT_NAME,
  TO_EXTENSION,
  type Closed,
  type Reply,
} from '../protocol';

export default defineContentScript({
  matches: PAGES,
  runAt: 'document_start',
  main() {
    // Not in a frame: only the page the user opened talks to the engine.
    if (window.top !== window) return;
    document.documentElement.dataset[MARKER] = browser.runtime.getManifest().version;

    let port: Runtime.Port | null = null;
    const toPage = (message: Reply | Closed) =>
      window.postMessage({ channel: FROM_EXTENSION, message }, window.location.origin);

    const connect = (): Runtime.Port => {
      const opened = browser.runtime.connect({ name: PORT_NAME });
      opened.onMessage.addListener((message) => toPage(message as Reply | Closed));
      opened.onDisconnect.addListener(() => {
        if (port === opened) port = null;
        // The extension's background restarted: what the page was waiting
        // for will not come, and the engine has forgotten its accounts.
        toPage({ closed: true });
      });
      return opened;
    };

    const pass = (message: unknown) => {
      try {
        port ??= connect();
        port.postMessage(message);
      } catch {
        // The extension was removed or updated under this page. This script
        // can no longer reach it, so the page is told the engine is gone
        // for good and the mark that said otherwise is taken off.
        port = null;
        delete document.documentElement.dataset[MARKER];
        toPage({ closed: true, gone: true });
      }
    };

    // A page the browser loads ahead of time is not connected until the
    // user actually opens it: its commands wait until then.
    const early: unknown[] = [];
    const prerendering = () => (document as { prerendering?: boolean }).prerendering === true;
    document.addEventListener('prerenderingchange', () => {
      for (const message of early.splice(0)) pass(message);
    });

    window.addEventListener('message', (event) => {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const data = event.data as { channel?: unknown; message?: unknown } | null;
      if (!data || data.channel !== TO_EXTENSION || typeof data.message !== 'object') return;
      if (prerendering()) early.push(data.message);
      else pass(data.message);
    });
  },
});
