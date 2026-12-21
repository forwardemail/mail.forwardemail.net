/**
 * Whether this webview can run the email frame with an opaque origin.
 *
 * The email body renders in a sandboxed srcdoc iframe. Without
 * allow-same-origin its document has an opaque origin, so script that got past
 * the sanitizer and the frame CSP could not reach the app or its native
 * bridge. WebView2 and current WebKit run the frame's runtime that way.
 *
 * The frame inherits the app's policy, and from an opaque origin WebKit
 * matches 'self' against nothing when the app is on tauri://localhost (or on
 * a port of its own): the runtime was refused ("Refused to load
 * tauri://localhost/email-iframe.js"), never reported in, and the frame kept
 * a default height with dead links. That was WebKitGTK up to 2.50 and Safari
 * 17 to 26. So tauri.conf.json names the runtime by URL, which they accept.
 * An engine older than those may still not run it, which is what the probe
 * is for.
 *
 * So the engine is asked once per session. A hidden opaque-origin frame loads
 * the same runtime the email frame uses and must say it is ready. If it does,
 * email frames are opaque. If it does not within the time allowed, they keep
 * allow-same-origin as before, and the sanitizer and frame CSP remain the
 * boundary on that engine. The probe document is the app's own and holds no
 * email content, so nothing an email contains can sway the answer.
 *
 * Only a yes is stored for the session. A main thread busy at launch holds the
 * probe frame's runtime back as well, so running out of time can also mean
 * the engine was slow to answer: the probe keeps listening for a while and
 * takes a late yes, and a no lasts only until the app is next loaded.
 *
 * The time allowed starts when the probe frame has loaded, not when it is
 * added. Sign-in asks at launch, when the app is still busy starting, and a
 * clock started early ran out on slow machines (Windows CI) before the frame
 * had even loaded. That cost the whole session its opaque email frames.
 *
 * Windows is not asked. The app runs on the evergreen WebView2 runtime
 * (tauri.conf.json, downloadBootstrapper), a current Chromium that always
 * supports this, so a probe there could only be wrong. And it was: Chromium
 * can start a separate process for an opaque-origin frame, and on a cold
 * Windows start that sometimes took longer than the time allowed.
 */
import { buildIframeSrcdoc } from './iframe-srcdoc';
import { isTauri, nativePlatform } from './platform.js';
import { imapSettingsFor, signedInEmails } from '../backends/imap-account';
import { smtpSettingsFor } from '../backends/smtp-account';
import { davServerFor } from '../backends/dav-account';

const SESSION_KEY = 'fe_opaque_frame_support';
const PROBE_TIMEOUT_MS = 3000;
// How long a probe that ran out of time still waits for a late ready
const LATE_READY_MS = 30000;
// How long the probe frame may take to load before the answer is no
const LOAD_CEILING_MS = 15000;

let pending: Promise<boolean> | null = null;
let known: boolean | null = null;
// Callers told no that want to hear a late yes
let waiting: Array<() => void> = [];

function readSession(): boolean | null {
  try {
    // A stored "0" came from a probe that ran out of time; it is asked again
    return sessionStorage.getItem(SESSION_KEY) === '1' ? true : null;
  } catch {
    return null;
  }
}

function rememberSupported(): void {
  known = true;
  try {
    sessionStorage.setItem(SESSION_KEY, '1');
  } catch {
    // the probe just runs again next time
  }
  for (const tell of waiting.splice(0)) tell();
}

/**
 * Resolves once the engine has said yes. For a screen that was told no by a
 * probe that ran out of time: a late yes is taken (see above), and this is
 * how that screen hears of it without being opened again.
 */
export function opaqueFrameSupportConfirmed(): Promise<void> {
  return new Promise((resolve) => {
    if (known === true) resolve();
    else waiting.push(resolve);
  });
}

/** The answer if already known this session, else null. */
export function knownOpaqueFrameSupport(): boolean | null {
  // The terminal client is not asked either: it runs no script at all, in
  // the app or in a frame (src/cli/frames.ts), so nothing in an email can
  // reach the mail engine there, and the probe's runtime would never answer.
  const terminal =
    (globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean }).__FORWARDEMAIL_TERMINAL__ === true;
  if (known === null) known = nativePlatform === 'windows' || terminal ? true : readSession();
  return known;
}

function runProbe(timeoutMs: number, onLateReady: () => void): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined' || !document.body) {
      resolve(false);
      return;
    }
    const token = `probe-${Math.random().toString(36).slice(2)}`;
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText =
      'position:absolute;width:1px;height:1px;left:-9999px;top:-9999px;border:0;visibility:hidden';

    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let answered = false;
    const stop = () => {
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      frame.remove();
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow) return;
      const data = event.data as { type?: string; payload?: { token?: string } } | null;
      if (data?.type !== 'ready' || data.payload?.token !== token) return;
      answered = true;
      stop();
      if (timedOut) onLateReady();
      else resolve(true);
    };
    const runOutOfTime = () => {
      if (timedOut) return;
      timedOut = true;
      resolve(false);
      clearTimeout(timer);
      timer = setTimeout(stop, LATE_READY_MS);
    };

    window.addEventListener('message', onMessage);
    // The runtime usually reports in before the frame's load event. If not,
    // it gets timeoutMs from then.
    frame.addEventListener(
      'load',
      () => {
        if (answered || timedOut) return;
        clearTimeout(timer);
        timer = setTimeout(runOutOfTime, timeoutMs);
      },
      { once: true },
    );
    timer = setTimeout(runOutOfTime, LOAD_CEILING_MS);
    frame.srcdoc = buildIframeSrcdoc('<p></p>', false, false, token);
    document.body.appendChild(frame);
  });
}

/** Ask the engine once per session; later calls share the answer. */
export function probeOpaqueFrameSupport(timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  const cached = knownOpaqueFrameSupport();
  if (cached !== null) return Promise.resolve(cached);
  if (!pending) {
    pending = runProbe(timeoutMs, rememberSupported).then((supported) => {
      if (supported) {
        rememberSupported();
      } else {
        // Not stored, so the next load asks again
        known = false;
        console.warn(
          '[frame-isolation] the email frame runtime did not report in with an opaque origin; using allow-same-origin',
        );
      }
      return supported;
    });
  }
  return pending;
}

/**
 * Whether email frames on this device must be opaque whatever the probe
 * said. The probe can run out of time on an engine that does support opaque
 * frames (a busy start), and that page load then gave every email a frame
 * with the app's own origin. Where an account has handed the mail engine a
 * password or token (a custom mail, outgoing, calendar or contacts server),
 * script in such a frame could use it through the engine: read the mail,
 * send as the user, add a forwarding filter. So those devices never get that
 * frame. Custom servers are only offered where the probe said yes, so an
 * opaque frame works there; a slow start only delays the runtime's ready.
 * The same on a phone: with such an account its email frames are opaque,
 * and swipes across an email come from the frame's own script.
 */
export function emailFrameMustBeOpaque(): boolean {
  if (!isTauri) return false;
  // (none while the list is sealed by App Lock: no email is shown then)
  return signedInEmails().some((email) =>
    Boolean(
      imapSettingsFor(email) ||
      smtpSettingsFor(email) ||
      davServerFor(email, 'calendar') ||
      davServerFor(email, 'contacts'),
    ),
  );
}

/** Test seam. */
export function resetFrameIsolationProbeForTests(): void {
  pending = null;
  known = null;
  waiting = [];
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // nothing stored
  }
}
