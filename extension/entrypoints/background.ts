/**
 * Passes mail commands from Forward Email pages to the mail engine in the
 * Forward Email desktop app, and its answers and news back.
 *
 * Each origin gets an engine of its own (a separate process), so a page on
 * one origin can never use an account another origin signed in to. Within
 * an origin every tab shares the engine. Each page numbers its own
 * commands, so they are numbered again here and the answer goes back to the
 * page that asked, under the number it used.
 */
import { defineBackground } from 'wxt/utils/define-background';
import { browser, type Runtime } from 'wxt/browser';
import {
  EXTENSION_INFO,
  EXTENSION_UPDATE,
  HOST_NAME,
  PORT_NAME,
  UPDATE_READY_EVENT,
  joiner,
  updatesFor,
  type ExtensionInfo,
  type Reply,
  type Request,
} from '../protocol';

/**
 * The origin of a page this build of the extension works on, or null. The
 * pages are the ones its own manifest names, so a released build without
 * localhost refuses it here too.
 */
export function ourOrigin(url: string | undefined, patterns: string[]): string | null {
  let page: URL;
  try {
    page = new URL(url ?? '');
  } catch {
    return null;
  }
  const ours = patterns.some((pattern) => {
    const [scheme, rest] = pattern.split('://');
    const host = rest.slice(0, rest.indexOf('/'));
    return page.protocol === `${scheme}:` && page.hostname === host;
  });
  return ours ? page.origin : null;
}

/** One origin's engine and the pages that share it. */
type Engine = {
  port: Runtime.Port | null;
  /** Whether the engine now connected has answered anything yet. */
  answered: boolean;
  pages: Set<Runtime.Port>;
  /** Commands waiting for an answer: who asked, and under which number. */
  asked: Map<number, { page: Runtime.Port; id: number }>;
};

export default defineBackground(() => {
  const ourPages = (browser.runtime.getManifest().content_scripts ?? []).flatMap(
    (script) => script.matches ?? [],
  );
  const engines = new Map<string, Engine>();
  let next = 1;

  const tell = (page: Runtime.Port, message: Reply | { closed: true }) => {
    try {
      page.postMessage(message);
    } catch {
      // The page is gone.
    }
  };

  const fail = (page: Runtime.Port, id: number, kind: string, message: string) =>
    tell(page, { id, ok: false, error: { kind, message } });

  const connect = (engine: Engine): Runtime.Port => {
    const port = browser.runtime.connectNative(HOST_NAME);
    engine.answered = false;
    port.onMessage.addListener((raw) => {
      const message = raw as Reply;
      engine.answered = true;
      if ('event' in message) {
        for (const page of engine.pages) tell(page, message);
        return;
      }
      const waiting = engine.asked.get(message.id);
      if (!waiting) return;
      // The last part, or a whole answer, ends the wait.
      if (!('part' in message) || message.part === message.of - 1) engine.asked.delete(message.id);
      tell(waiting.page, { ...message, id: waiting.id });
    });
    port.onDisconnect.addListener(() => {
      // Not installed, or it stopped. Everything waiting is answered, so no
      // page waits for ever, and the next command starts it again.
      const why = browser.runtime.lastError?.message || 'The Forward Email app is not answering';
      if (engine.port !== port) return;
      engine.port = null;
      for (const [, { page, id }] of engine.asked) fail(page, id, 'nohost', why);
      engine.asked.clear();
      // An engine that had been answering took its accounts with it: the
      // pages drop what they knew of it and sign in again when they next ask.
      if (engine.answered) for (const page of engine.pages) tell(page, { closed: true });
    });
    return port;
  };

  /**
   * Updates. The browser downloads a newer version by itself when the
   * extension came from a store, and applies it when the extension next
   * restarts. With no page connected that is done at once. With one, the
   * engine holds the accounts signed in to it, so the pages are told instead
   * and the update waits for a page to ask for it or for the last to close.
   */
  let updateReady: string | null = null;
  const restart = () => browser.runtime.reload();
  browser.runtime.onUpdateAvailable?.addListener((details) => {
    updateReady = details?.version || browser.runtime.getManifest().version;
    if (!engines.size) return restart();
    for (const engine of engines.values()) {
      for (const page of engine.pages) {
        tell(page, { event: UPDATE_READY_EVENT, payload: { version: updateReady } });
      }
    }
  });

  const answerInfo = async (page: Runtime.Port, id: number) => {
    // (management.getSelf needs no permission; absent, the answer is "manual")
    const self = await browser.management?.getSelf?.().catch(() => null);
    const result: ExtensionInfo = {
      version: browser.runtime.getManifest().version,
      updates: updatesFor(self?.installType),
      ready: updateReady,
    };
    tell(page, { id, ok: true, result });
  };

  /**
   * Applies the update that is ready, or asks the browser to look for one.
   * With `reload`, restarts whatever the case: an extension loaded from a
   * folder is read from that folder again, which is how a newer download
   * unzipped over it is put to use.
   */
  const applyUpdate = async (page: Runtime.Port, id: number, args: unknown) => {
    if (updateReady || (args as { reload?: unknown } | null)?.reload === true) {
      tell(page, { id, ok: true, result: 'restarting' });
      // (after the answer has gone out)
      setTimeout(restart, 50);
      return;
    }
    // Chrome only. It answers "update_available" and then the listener above runs.
    const check = (
      browser.runtime as { requestUpdateCheck?: () => Promise<{ status?: string } | string> }
    ).requestUpdateCheck;
    const found = check ? await check.call(browser.runtime).catch(() => null) : null;
    const status = typeof found === 'string' ? found : found?.status;
    tell(page, { id, ok: true, result: status || 'no_update' });
  };

  /** Servers the user said no to, by origin and server, and until when not to ask again. */
  const declined = new Map<string, number>();
  /** Questions on screen: what to do with the answer, by the window asking. */
  const questions = new Map<number, (allow: boolean) => void>();

  /**
   * A page asks to reach a server on this computer or the local network.
   * The engine refuses those unless the user allows the server, and it has
   * no window to ask in, so the question is put here, in a window of the
   * extension's own that no page can script. Only a yes there sends the
   * engine "approve_local".
   */
  const askAboutLocal = async (
    engine: Engine,
    origin: string,
    page: Runtime.Port,
    id: number,
    args: unknown,
  ) => {
    const { host, port } = (args ?? {}) as { host?: unknown; port?: unknown };
    const answerNo = () => tell(page, { id, ok: true, result: false });
    if (typeof host !== 'string' || !/^[a-z0-9.:-]{1,253}$/i.test(host)) return answerNo();
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      return answerNo();
    }
    const key = `${origin} ${host.toLowerCase()} ${port}`;
    if ((declined.get(key) ?? 0) > Date.now()) return answerNo();
    const query = new URLSearchParams({ host, port: String(port), origin });
    let asking: number | undefined;
    try {
      const opened = await browser.windows.create({
        url: browser.runtime.getURL(`/approve.html?${query}`),
        type: 'popup',
        width: 460,
        height: 340,
      });
      asking = opened.id;
    } catch {
      return answerNo();
    }
    if (asking === undefined) return answerNo();
    questions.set(asking, (allow) => {
      if (!allow) {
        // Not asked again for a while, so a page cannot keep the window coming back.
        declined.set(key, Date.now() + 2 * 60 * 1000);
        return answerNo();
      }
      // With its last page gone the engine was let go: one started now would
      // never be stopped.
      if (!engine.pages.size) return;
      run(engine, page, id, 'approve_local', { host, port }, true);
    });
  };

  const run = (
    engine: Engine,
    page: Runtime.Port,
    id: number,
    cmd: unknown,
    args: unknown,
    fromHere = false,
  ) => {
    if (typeof cmd !== 'string') return fail(page, id, 'input', 'That is not a mail command');
    // What only the extension itself may say to the engine.
    if (cmd === 'approve_local' && !fromHere) {
      return fail(page, id, 'forbidden', 'That is not a mail command');
    }
    const number = next++;
    engine.asked.set(number, { page, id });
    try {
      engine.port ??= connect(engine);
      engine.port.postMessage({
        id: number,
        cmd,
        args: args && typeof args === 'object' ? args : {},
      });
    } catch (err) {
      engine.asked.delete(number);
      engine.port = null;
      fail(page, id, 'nohost', String((err as Error)?.message || err));
    }
  };

  browser.runtime.onConnect.addListener((page) => {
    // Only this extension's own script, in the top window of one of our pages.
    const origin = ourOrigin(page.sender?.url, ourPages);
    if (
      page.name !== PORT_NAME ||
      page.sender?.id !== browser.runtime.id ||
      page.sender?.frameId !== 0 ||
      !origin
    ) {
      page.disconnect();
      return;
    }
    let engine = engines.get(origin);
    if (!engine)
      engines.set(
        origin,
        (engine = { port: null, answered: false, pages: new Set(), asked: new Map() }),
      );
    const mine = engine;
    mine.pages.add(page);
    // Long requests arriving in parts.
    const join = joiner();
    page.onMessage.addListener((raw) => {
      const message = raw as Request;
      if (!message || typeof message.id !== 'number') return;
      if (!('part' in message)) {
        if (message.cmd === 'mail_allow_local') {
          return void askAboutLocal(mine, origin, page, message.id, message.args);
        }
        if (message.cmd === EXTENSION_INFO) return void answerInfo(page, message.id);
        if (message.cmd === EXTENSION_UPDATE) {
          return void applyUpdate(page, message.id, message.args);
        }
        return run(mine, page, message.id, message.cmd, message.args);
      }
      let whole: string | null;
      try {
        whole = join(message);
        if (whole === null) return;
        const { cmd, args } = JSON.parse(whole) as { cmd?: unknown; args?: unknown };
        run(mine, page, message.id, cmd, args);
      } catch {
        fail(page, message.id, 'input', 'The request could not be read');
      }
    });
    page.onDisconnect.addListener(() => {
      mine.pages.delete(page);
      for (const [number, waiting] of mine.asked) {
        if (waiting.page === page) mine.asked.delete(number);
      }
      // With an origin's last page closed its engine is let go, and with it
      // every password it held in memory.
      if (!mine.pages.size) {
        const port = mine.port;
        mine.port = null;
        engines.delete(origin);
        port?.disconnect();
        // The last page is gone: an update that was waiting goes in now.
        if (updateReady && !engines.size) restart();
      }
    });
  });

  // The answer to a question about a local server, from the window that
  // asked it. Closing the window is a no.
  const answerQuestion = (windowId: number | undefined, allow: boolean) => {
    if (windowId === undefined) return;
    const answer = questions.get(windowId);
    if (!answer) return;
    questions.delete(windowId);
    answer(allow);
  };
  browser.windows.onRemoved.addListener((windowId) => answerQuestion(windowId, false));
  browser.runtime.onMessage.addListener((message, sender) => {
    const said = message as { allowLocal?: unknown } | null;
    if (sender.id !== browser.runtime.id || typeof said?.allowLocal !== 'boolean') return undefined;
    // Only from the extension's own question page, never a content script.
    if (!sender.url?.startsWith(browser.runtime.getURL('/approve.html'))) return undefined;
    const windowId = sender.tab?.windowId;
    answerQuestion(windowId, said.allowLocal);
    if (windowId !== undefined) void browser.windows.remove(windowId).catch(() => {});
    return undefined;
  });

  // The popup asks whether the app is there. A short-lived engine of its
  // own answers: it holds no account.
  browser.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== browser.runtime.id || message !== 'status') return undefined;
    return new Promise<boolean>((resolve) => {
      let probe: Runtime.Port;
      const done = (answer: boolean) => {
        clearTimeout(timer);
        resolve(answer);
        try {
          probe.disconnect();
        } catch {
          // already gone
        }
      };
      // An app that starts and never answers is not one that works.
      const timer = setTimeout(() => done(false), 5000);
      try {
        probe = browser.runtime.connectNative(HOST_NAME);
      } catch {
        clearTimeout(timer);
        resolve(false);
        return;
      }
      probe.onMessage.addListener((reply) => done((reply as { ok?: boolean })?.ok === true));
      probe.onDisconnect.addListener(() => {
        void browser.runtime.lastError;
        done(false);
      });
      probe.postMessage({ id: 0, cmd: 'mail_enabled', args: {} });
    });
  });
});
