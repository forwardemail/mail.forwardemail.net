/**
 * Calling the Rust mail engine (src-tauri/src/mail), and what it answers
 * when something goes wrong. The modules that use the engine (IMAP, SMTP,
 * OAuth) all go through here.
 */

import { isTauriDesktop } from '../utils/platform.js';

/**
 * kind: auth, tls, timeout, network, dns, refused, closed, local, rate, server,
 * input, missing, nofolder, exists, quota, stale, handle, forbidden, disabled,
 * readonly (the folder, or that flag in it, cannot be changed), nolabels (the
 * folder keeps no keywords),
 * and from a send: rejected, recipient, busy,
 * unsupported, unconfirmed
 */
export class MailEngineError extends Error {
  readonly kind: string;
  /** Set for the kinds the rest of the app already tells apart by HTTP status. */
  readonly status?: number;
  /** Which recipient the server refused, counted from 0. */
  readonly recipient?: number;
  /** The message was handed over and the answer never came. Not safe to resend. */
  readonly isClientTimeout?: boolean;
  /** For kind "cert": the SHA-256 fingerprint of the certificate that was not trusted. */
  fingerprint?: string;
  /** For kind "local": the server on this computer or the local network. */
  host?: string;
  /** For kind "local": the port on that server. Allowing it allows only this port. */
  port?: number;
  /** For kind "moved": the server discovery was sent on to, which asked for the password. */
  url?: string;
  constructor(kind: string, message: string, recipient?: number) {
    super(message || 'The mail server request failed');
    this.name = 'MailEngineError';
    this.kind = kind;
    if (typeof recipient === 'number') this.recipient = recipient;
    if (kind === 'auth') this.status = 401;
    // "stale": the folder was reset on the server and the id's UID now names
    // another message, so the message the id meant is gone from there.
    if (kind === 'missing' || kind === 'stale') this.status = 404;
    // The server will say the same thing again, so nothing retries these.
    const final = ['rejected', 'recipient', 'input', 'unsupported', 'readonly', 'nolabels'];
    if (final.includes(kind)) this.status = 422;
    if (kind === 'rate' || kind === 'busy') this.status = 429;
    if (kind === 'unconfirmed') this.isClientTimeout = true;
  }
}

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

let invokeOverride: Invoke | null = null;

/** Test seam: stand in for the Rust engine. */
export function setMailEngineForTests(invoke: Invoke | null): void {
  invokeOverride = invoke;
  resetHooks.forEach((reset) => reset());
}

const resetHooks: Array<() => void> = [];
/** Lets the other engine modules drop their handles when a test swaps the engine. */
export function onMailEngineReset(reset: () => void): void {
  resetHooks.push(reset);
}

export const mailEngineAvailable = (): boolean =>
  Boolean(invokeOverride) || Boolean(isTauriDesktop);

let enabled: Promise<boolean> | null = null;
onMailEngineReset(() => {
  enabled = null;
});

/**
 * Whether this app has the mail engine and this window may use it. Every
 * desktop build does, in its main window. A build from before custom
 * servers were released refuses every engine command, and where the answer
 * is no, nothing that leads to one is offered.
 */
export function mailEngineEnabled(): Promise<boolean> {
  if (!mailEngineAvailable()) return Promise.resolve(false);
  enabled ??= invokeEngine<unknown>('mail_enabled', {}).then(
    (answer) => answer === true,
    () => false,
  );
  return enabled;
}

export async function invokeEngine<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  try {
    if (invokeOverride) return (await invokeOverride(cmd, args)) as T;
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<T>(cmd, args);
  } catch (err) {
    if (err instanceof MailEngineError) throw err;
    const e = err as {
      kind?: unknown;
      message?: unknown;
      recipient?: unknown;
      fingerprint?: unknown;
      host?: unknown;
      port?: unknown;
      url?: unknown;
    } | null;
    if (e && typeof e === 'object' && typeof e.kind === 'string') {
      const out = new MailEngineError(
        e.kind,
        String(e.message ?? ''),
        typeof e.recipient === 'number' ? e.recipient : undefined,
      );
      if (typeof e.fingerprint === 'string') out.fingerprint = e.fingerprint;
      if (typeof e.host === 'string') out.host = e.host;
      if (typeof e.port === 'number') out.port = e.port;
      if (typeof e.url === 'string') out.url = e.url;
      throw out;
    }
    throw new MailEngineError(
      'engine',
      typeof err === 'string' ? err : String((err as { message?: unknown })?.message ?? err),
    );
  }
}

/**
 * invokeEngine for a check the user started: sign-in, Test, or the setup
 * that follows sign-in. A server on this computer or the local network is
 * refused until the user allows it, which the engine asks about in a native
 * dialog; the check then runs again. A calendar server can redirect to
 * another local host, so a few rounds are allowed.
 */
export async function invokeAskingForLocal<T>(
  cmd: string,
  args: Record<string, unknown>,
): Promise<T> {
  for (let round = 0; ; round += 1) {
    try {
      return await invokeEngine<T>(cmd, args);
    } catch (err) {
      if (
        !(err instanceof MailEngineError) ||
        err.kind !== 'local' ||
        !err.host ||
        !err.port ||
        round >= 3
      ) {
        throw err;
      }
      const allowed = await invokeEngine<boolean>('mail_allow_local', {
        host: err.host,
        port: err.port,
      }).catch(() => false);
      if (allowed !== true) throw err;
    }
  }
}
