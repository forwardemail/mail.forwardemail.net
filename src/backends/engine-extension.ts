/**
 * The mail engine in a browser, through the Forward Email extension.
 *
 * A web page cannot open a connection to a mail server. With the extension
 * installed, the page's mail commands go to the engine in the Forward Email
 * desktop app on the same computer (extension/, src-tauri/src/mail/host.rs),
 * so an account on any provider works in webmail and its mail never passes
 * through a server of ours. The commands and answers are the desktop app's.
 */

import { i18n } from '../utils/i18n';
import {
  FROM_EXTENSION,
  MARKER,
  TO_EXTENSION,
  inParts,
  joiner,
  type Closed,
  type Reply,
} from '../../extension/protocol';

type Waiting = { resolve: (value: unknown) => void; reject: (error: unknown) => void };

const waiting = new Map<number, Waiting>();
const listeners = new Set<(event: string, payload: unknown) => void>();
const closedHooks = new Set<() => void>();
const join = joiner();
let next = 1;
let listening = false;

/**
 * The extension's version when it is installed and on for this page, read
 * from the mark it leaves on the document before any of our scripts run.
 */
export function extensionVersion(): string | null {
  if (typeof document === 'undefined') return null;
  return document.documentElement?.dataset?.[MARKER] || null;
}

export const extensionPresent = (): boolean => Boolean(extensionVersion());

/** Bytes come as `{ $bytes: base64 }` (host.rs); the app wants them as bytes. */
function revive(value: unknown): unknown {
  const bytes = (value as { $bytes?: unknown } | null)?.$bytes;
  if (typeof bytes !== 'string') return value;
  const binary = atob(bytes);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out.buffer;
}

function settle(reply: Reply): void {
  if ('event' in reply) {
    for (const listener of listeners) listener(reply.event, reply.payload);
    return;
  }
  if ('part' in reply) {
    const whole = join(reply);
    if (whole !== null) settle(JSON.parse(whole) as Reply);
    return;
  }
  const asked = waiting.get(reply.id);
  if (!asked) return;
  waiting.delete(reply.id);
  if (reply.ok) asked.resolve(revive(reply.result));
  else asked.reject(reply.error);
}

function listen(): void {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('message', (event) => {
    // Only what the extension's script posts into this very window. An
    // email's frame is another window and another origin.
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data as { channel?: unknown; message?: unknown } | null;
    if (!data || data.channel !== FROM_EXTENSION || !data.message) return;
    const message = data.message as Reply | Closed;
    if ('closed' in message) {
      // The engine is gone, with its accounts: nothing still waited for will
      // come. Kind "extension", not the engine's own "closed" (a dropped
      // mail connection, which callers try again on the spot).
      const error = {
        kind: 'extension',
        message: message.gone
          ? i18n.t('ui.utils.backends.extensionGone')
          : i18n.t('ui.utils.backends.extensionRestarted'),
      };
      for (const asked of waiting.values()) asked.reject(error);
      waiting.clear();
      for (const hook of closedHooks) hook();
      return;
    }
    try {
      settle(message);
    } catch {
      // An answer that cannot be read is dropped; its command times out
      // where the caller set a time limit.
    }
  });
}

/** Run a mail command through the extension. Rejects with `{ kind, message }`. */
export function invokeExtension(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
  listen();
  const id = next++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    try {
      for (const message of inParts(id, cmd, args)) {
        window.postMessage({ channel: TO_EXTENSION, message }, window.location.origin);
      }
    } catch (err) {
      waiting.delete(id);
      reject({ kind: 'engine', message: String((err as Error)?.message || err) });
    }
  });
}

/** Hear the engine's news ("mail:changed"). Returns how to stop listening. */
export function onExtensionEvent(listener: (event: string, payload: unknown) => void): () => void {
  listen();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Called when the extension restarted and the engine forgot its accounts. */
export function onExtensionClosed(hook: () => void): void {
  closedHooks.add(hook);
}

/** Test seam. */
export function resetExtensionBridgeForTests(): void {
  waiting.clear();
  listeners.clear();
  next = 1;
}
