/**
 * What the Forward Email page and the browser extension say to each other.
 * Shared by both sides (src/backends/engine-extension.ts and the entry
 * points here), so neither can drift from the other.
 *
 * The page cannot reach a mail server; the extension passes its mail
 * commands to the mail engine in the Forward Email desktop app (native
 * messaging, src-tauri/src/mail/host.rs).
 */

/** The name browsers know the engine by (host.rs HOST_NAME). */
export const HOST_NAME = 'net.forwardemail.mail';

/** Set on <html> by the extension before the page's scripts run: its version. */
export const MARKER = 'feMailExtension';

/** `window.postMessage` envelopes. Anything else on the window is ignored. */
export const TO_EXTENSION = 'fe-mail:to-extension';
export const FROM_EXTENSION = 'fe-mail:from-extension';

/** The port a page's content script opens to the extension. */
export const PORT_NAME = 'fe-mail';

/**
 * Pages the extension works on: the webmail and, in a developer's build
 * only, a copy of it on this computer. A released extension leaves the
 * local ones out (wxt.config.ts): any program can serve a page on
 * localhost, and that page would get the user's mail engine.
 */
export const WEBMAIL = 'https://mail.forwardemail.net/*';
export const LOCAL_PAGES = ['http://localhost/*', 'http://127.0.0.1/*'];
export const PAGES = [WEBMAIL, ...LOCAL_PAGES];

/**
 * Commands the extension answers itself, without the mail engine.
 *
 * EXTENSION_INFO: its version, how it gets a newer one, and the version of an
 * update the browser has downloaded and not applied yet. EXTENSION_UPDATE:
 * apply that update now (the extension restarts, and the page with it);
 * with `{ reload: true }` it restarts in any case, which reads an extension
 * loaded from a folder from that folder again.
 */
export const EXTENSION_INFO = 'extension_info';
export const EXTENSION_UPDATE = 'extension_update';
/** News to every page: the browser has an update ready, `{ version }`. */
export const UPDATE_READY_EVENT = 'extension:update-ready';

export type ExtensionInfo = {
  version: string;
  /** "browser": installed from a store, which updates it. "manual": loaded from a download. */
  updates: 'browser' | 'manual';
  /** The version waiting to be applied, if the browser has one. */
  ready: string | null;
};

/** How an extension that reports `installType` gets its updates. */
export const updatesFor = (installType: string | undefined): ExtensionInfo['updates'] =>
  installType === 'normal' || installType === 'admin' ? 'browser' : 'manual';

/** A command, or one part of a long one. */
export type Request =
  | { id: number; cmd: string; args?: Record<string, unknown> }
  | { id: number; part: number; of: number; data: string };

/**
 * Posted to the page in place of an answer when the engine is gone and has
 * forgotten its accounts (the extension restarted, the app stopped). With
 * `gone`, the extension itself was removed or updated under the page, which
 * has to be loaded again.
 */
export type Closed = { closed: true; gone?: true };

/** What comes back: an answer, one part of a long one, or news. */
export type Reply =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { kind: string; message: string; [more: string]: unknown } }
  | { id: number; part: number; of: number; data: string }
  | { event: string; payload: unknown };

/**
 * The longest text sent in one message between the page and the extension.
 * Browsers refuse a message of 64 MB, and a message to send with its
 * attachments can be more than that once it is base64 inside JSON.
 */
export const PART_CHARS = 8 * 1024 * 1024;

/** A long request as the parts it is sent in; a short one as it is. */
export function inParts(
  id: number,
  cmd: string,
  args: Record<string, unknown>,
  limit = PART_CHARS,
): Request[] {
  const text = JSON.stringify({ cmd, args });
  if (text.length <= limit) return [{ id, cmd, args }];
  const of = Math.ceil(text.length / limit);
  return Array.from({ length: of }, (_, part) => ({
    id,
    part,
    of,
    data: text.slice(part * limit, (part + 1) * limit),
  }));
}

/** The most parts one message may come in: 128 MB at the smallest part size used. */
const MAX_PARTS = 4096;

/**
 * Joins parts back together. Give it every message with a `part`; it
 * answers with the whole text once every part is in, and null before.
 * Throws for part numbers that cannot be right, so nothing a page sends can
 * make the other side build an endless list.
 */
export function joiner(): (message: {
  id: number;
  part: number;
  of: number;
  data: string;
}) => string | null {
  const waiting = new Map<number, { parts: string[]; got: number }>();
  return ({ id, part, of, data }) => {
    const whole = Number.isInteger(part) && Number.isInteger(of);
    if (!whole || of < 1 || of > MAX_PARTS || part < 0 || part >= of || typeof data !== 'string') {
      waiting.delete(id);
      throw new Error('That is not a part of a message');
    }
    let entry = waiting.get(id);
    if (!entry) waiting.set(id, (entry = { parts: new Array(of), got: 0 }));
    if (entry.parts.length !== of) {
      waiting.delete(id);
      throw new Error('The parts of a message do not agree');
    }
    if (entry.parts[part] === undefined) entry.got += 1;
    entry.parts[part] = data;
    if (entry.got < of) return null;
    waiting.delete(id);
    return entry.parts.join('');
  };
}
