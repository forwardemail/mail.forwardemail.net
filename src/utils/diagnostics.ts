/**
 * Self-diagnostic runner.
 *
 * Why this exists: every Tauri-flavored bug in our risk register (macOS
 * sandbox blocks the updater, Android channel API breakage, Windows NSIS
 * mailto registration, etc.) only fails in signed/installed builds on real
 * devices. Users hit them, file vague bug reports ("notifications don't
 * work"), and we have no signal to triage from. This module exercises each
 * high-risk surface and produces a redacted, copy-pasteable report so a
 * support reply takes a minute instead of a week.
 *
 * Design rules:
 *  - Every check is independently runnable and returns the same shape.
 *  - No side effects in the auto-run set: no notifications sent, no DB
 *    initialized, no updater installed. Side-effecting checks live behind
 *    explicit user actions in the UI.
 *  - No secrets, emails, or full file paths in the report — only platform
 *    facts and check outcomes. Bug reports get pasted into Slack/email.
 */

import { isTauri, isTauriDesktop, isTauriMacOS, isTauriMobile, getPlatform } from './platform.js';
import { DB_NAME } from './db-constants';
import { readBootHistory, summarizeBootHistory } from './boot-history';

export type DiagnosticStatus = 'pass' | 'fail' | 'warn' | 'skip';

export interface DiagnosticResult {
  /** Stable identifier for the check — safe to reference in support docs. */
  id: string;
  /** Human-readable name shown in the UI. */
  label: string;
  status: DiagnosticStatus;
  /** Short message — one line, safe to display. */
  message: string;
  /** Round-trip in ms. Useful for telemetry on slow networks/disks. */
  durationMs: number;
  /** Optional structured detail for the JSON report. Must not contain PII. */
  detail?: Record<string, unknown>;
}

export interface DiagnosticsReport {
  generatedAt: string;
  platform: {
    runtime: ReturnType<typeof getPlatform>;
    userAgent: string;
    language: string;
    online: boolean;
  };
  results: DiagnosticResult[];
}

/** Wrap a check so failures become results, not thrown errors. */
const runCheck = async (
  id: string,
  label: string,
  fn: () => Promise<Omit<DiagnosticResult, 'id' | 'label' | 'durationMs'>>,
): Promise<DiagnosticResult> => {
  const started = performance.now();
  try {
    const inner = await fn();
    return { id, label, durationMs: Math.round(performance.now() - started), ...inner };
  } catch (err) {
    return {
      id,
      label,
      status: 'fail',
      message: err instanceof Error ? err.message : String(err),
      durationMs: Math.round(performance.now() - started),
    };
  }
};

// ── Individual checks ───────────────────────────────────────────────────────

/**
 * Tauri build info (version, OS, arch, build date). Tauri-only — exposes the
 * info Rust gathered at startup. On web returns skip.
 */
export const checkBuildInfo = (): Promise<DiagnosticResult> =>
  runCheck('build-info', 'Build info', async () => {
    if (!isTauri) {
      return { status: 'skip', message: 'Web build', detail: { runtime: 'web' } };
    }
    const { getBuildInfo } = await import('./tauri-bridge.js');
    const info = await getBuildInfo();
    if (!info) {
      return { status: 'fail', message: 'getBuildInfo returned null' };
    }
    return {
      status: 'pass',
      message: `${info.version} (${info.os}/${info.arch})`,
      detail: info as Record<string, unknown>,
    };
  });

/**
 * IndexedDB / Dexie reachable. Opens the existing DB only — does NOT call
 * initializeDatabase, because that would create the cache on a fresh user
 * and pollute the diagnostic. We just want to know if it OPENS.
 */
export const checkIndexedDB = (): Promise<DiagnosticResult> =>
  runCheck('indexed-db', 'IndexedDB / cache', async () => {
    if (typeof indexedDB === 'undefined') {
      return { status: 'fail', message: 'IndexedDB not available in this runtime' };
    }
    // Use the raw IndexedDB API so we don't trigger Dexie's open-and-migrate
    // path on a user who has never used the app.
    return await new Promise<Omit<DiagnosticResult, 'id' | 'label' | 'durationMs'>>((resolve) => {
      const req = indexedDB.open(DB_NAME);
      req.onerror = () => resolve({ status: 'fail', message: req.error?.message ?? 'open failed' });
      req.onsuccess = () => {
        const db = req.result;
        const stores = Array.from(db.objectStoreNames);
        const version = db.version;
        db.close();
        resolve({
          status: 'pass',
          message: `v${version}, ${stores.length} stores`,
          detail: { version, stores },
        });
      };
      // If the DB doesn't exist, onupgradeneeded fires; abort so we don't
      // create it inadvertently.
      req.onupgradeneeded = () => {
        req.transaction?.abort();
        resolve({
          status: 'warn',
          message: 'No cache yet (fresh install or never signed in)',
          detail: { existed: false },
        });
      };
    });
  });

/**
 * API connectivity to api.forwardemail.net. The macOS App Sandbox bug
 * (#13878) silently kills outbound network in production unless the
 * com.apple.security.network.client entitlement is granted. This check is
 * the canary for that — if it fails on a notarized macOS build, the
 * entitlement didn't ship.
 *
 * Accepts ANY HTTP response (including 401/404) as "reachable" — we only
 * care that the network path works, not that we're authenticated.
 */
export const checkApiConnectivity = (
  url = 'https://api.forwardemail.net/v1/lookup',
): Promise<DiagnosticResult> =>
  runCheck('api-connectivity', 'API connectivity', async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(url, {
        method: 'GET',
        signal: controller.signal,
        // Don't send credentials — we want to test the network path, not auth.
        credentials: 'omit',
        cache: 'no-store',
      });
      return {
        status: 'pass',
        message: `HTTP ${response.status}`,
        detail: { httpStatus: response.status },
      };
    } finally {
      clearTimeout(timeout);
    }
  });

/**
 * CSP enforcement positive test. Tries to fetch a URL the CSP should block;
 * if the request succeeds, the CSP isn't being enforced — which is itself a
 * bug. Caveat: some browsers report the CSP block as a generic network
 * error rather than a specific signal, so we treat any rejection as pass.
 */
export const checkCSPEnforcement = (): Promise<DiagnosticResult> =>
  runCheck('csp-enforcement', 'CSP enforcement', async () => {
    // Pick a URL that isn't in connect-src and isn't anyone we'd hit by accident.
    // Plain http, since connect-src allows https: for the AI Assistant's
    // user-chosen provider (docs/ai-assistant.md).
    const blocked = 'http://example.invalid/csp-probe';
    try {
      await fetch(blocked, { method: 'HEAD', cache: 'no-store' });
      return {
        status: 'fail',
        message: 'Probe to an unallowlisted host succeeded: CSP not enforced',
      };
    } catch {
      return { status: 'pass', message: 'Cross-origin probe blocked as expected' };
    }
  });

/**
 * Updater manifest reachable. On Tauri desktop only. Goes through the
 * updater plugin's check(), which issues the HTTP GET from the Rust backend,
 * because that IS the updater's network path: it exercises the macOS sandbox
 * canary and the #2579 GitHub redirect for real, and it checks only, never
 * installs. This probe used to fetch the manifest URL from the webview
 * instead, which tested nothing the updater does and could not even reach
 * the network: github.com is not in connect-src, so the CSP (deliberately
 * frozen) blocked the request and the probe reported its own violation.
 */
export const checkUpdaterManifest = (): Promise<DiagnosticResult> =>
  runCheck('updater-manifest', 'Updater manifest', async () => {
    if (!isTauriDesktop) {
      return { status: 'skip', message: 'Updater is desktop-only' };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('updater check timed out after 15s')), 15_000);
    });

    try {
      // Namespace access, not a named destructure: the web build replaces
      // Tauri modules with stubs, and a missing named export there turns into
      // a Rollup warning (see stubTauriModulesPlugin in vite.config.js). The
      // isTauriDesktop guard above means this import only runs on desktop.
      const mod = await import('@tauri-apps/plugin-updater');
      // Update | null; null means the manifest was fetched and parsed and the
      // app is current - reachability proven either way. Network and redirect
      // failures (the actual canaries) reject.
      const update = await Promise.race([mod.check(), timeout]);
      if (update?.version) {
        return {
          status: 'pass',
          message: `Manifest reachable; latest: v${update.version}`,
          detail: { latestVersion: update.version, updateAvailable: update.available === true },
        };
      }
      return { status: 'pass', message: 'Manifest reachable; app is up to date' };
    } catch (error) {
      return {
        status: 'fail',
        message: `Updater check failed: ${(error as Error)?.message || String(error)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  });

/**
 * Mailto handler registration. Tauri desktop only. Reports current
 * registration state without trying to register — registration has a Windows
 * Settings popup as a side effect.
 */
export const checkMailtoRegistration = (): Promise<DiagnosticResult> =>
  runCheck('mailto-registration', 'mailto: handler', async () => {
    if (!isTauriDesktop) {
      return { status: 'skip', message: 'mailto registration is desktop-only' };
    }
    const { getRegistrationStatus } = await import('./mailto-handler.js');
    const status = await getRegistrationStatus();
    if (status === 'default') {
      return { status: 'pass', message: 'Default mailto handler', detail: { state: status } };
    }
    if (status === 'registered' || status === 'not_default') {
      return {
        status: 'warn',
        message: `Registered but not default (${status})`,
        detail: { state: status },
      };
    }
    if (status === 'declined') {
      return { status: 'warn', message: 'User declined registration', detail: { state: status } };
    }
    return { status: 'warn', message: `Status: ${status}`, detail: { state: status } };
  });

/**
 * Notification permission state. Reports the current state without
 * requesting — requesting has a system permission popup as a side effect.
 * Detects the Android plugin breakage (#2341) by reading the granted state
 * via the Tauri plugin: on Android 8+ a successful permission read with
 * channel-create having quietly failed earlier is the failure mode that
 * silently breaks notifications.
 */
export const checkNotificationPermission = (): Promise<DiagnosticResult> =>
  runCheck('notification-permission', 'Notifications', async () => {
    if (isTauri) {
      try {
        const mod = await import('@tauri-apps/plugin-notification');
        const granted = await mod.isPermissionGranted();
        const detail: Record<string, unknown> = { granted };
        if (isTauriMobile && /android/i.test(navigator.userAgent)) {
          detail.androidNote =
            'tauri-apps/plugins-workspace#2341: channel API may have failed silently on this device';
        }
        return {
          status: granted ? 'pass' : 'warn',
          message: granted ? 'Permission granted' : 'Permission not granted',
          detail,
        };
      } catch (err) {
        return {
          status: 'fail',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }
    if (typeof Notification === 'undefined') {
      return { status: 'skip', message: 'Notification API unavailable in this runtime' };
    }
    return {
      status: Notification.permission === 'granted' ? 'pass' : 'warn',
      message: `Permission: ${Notification.permission}`,
      detail: { permission: Notification.permission },
    };
  });

/**
 * Service worker registration state. Web only — Tauri's custom scheme
 * intentionally disables service workers (per platform.js).
 */
export const checkServiceWorker = (): Promise<DiagnosticResult> =>
  runCheck('service-worker', 'Service worker', async () => {
    if (isTauri) {
      return {
        status: 'skip',
        message: 'Disabled in Tauri webview (custom scheme)',
      };
    }
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return { status: 'fail', message: 'Service Worker API unavailable' };
    }
    const regs = await navigator.serviceWorker.getRegistrations();
    if (regs.length === 0) {
      return { status: 'warn', message: 'No service worker registered' };
    }
    const active = regs.filter((r) => r.active).length;
    return {
      status: active > 0 ? 'pass' : 'warn',
      message: `${regs.length} registration(s), ${active} active`,
      detail: { registrations: regs.length, active },
    };
  });

/**
 * Secure context. getUserMedia, WebAuthn and the crypto APIs the vault uses
 * are all gated on it. Inside Tauri this depends on how the app was launched
 * (tauri.localhost and adb-reversed localhost are secure, a LAN dev address
 * is not), which is the first thing to rule out when pairing cannot scan.
 */
export const checkSecureContext = (): Promise<DiagnosticResult> =>
  runCheck('secure-context', 'Secure context', async () => {
    const origin = typeof location === 'undefined' ? 'n/a' : location.origin;
    const secure = (globalThis as { isSecureContext?: boolean }).isSecureContext;
    if (typeof secure !== 'boolean') {
      return { status: 'skip', message: 'Not reported by this runtime', detail: { origin } };
    }
    return {
      status: secure ? 'pass' : 'fail',
      message: secure
        ? `Secure (${origin})`
        : `Not secure (${origin}); camera and passkeys blocked`,
      detail: { origin, secure },
    };
  });

/**
 * Camera present, without opening it. Device enumeration needs no permission
 * and has no prompt; labels are blank until permission is granted, so only
 * the count is reported. Mobile only: that is the pairing scanner's side.
 */
export const checkCamera = (): Promise<DiagnosticResult> =>
  runCheck('camera', 'Camera', async () => {
    if (!isTauriMobile) return { status: 'skip', message: 'Only checked on phones' };
    const devices = navigator.mediaDevices?.enumerateDevices;
    if (typeof devices !== 'function') {
      return { status: 'fail', message: 'mediaDevices API unavailable in this webview' };
    }
    const list = await navigator.mediaDevices.enumerateDevices();
    const cameras = list.filter((d) => d.kind === 'videoinput').length;
    return {
      status: cameras > 0 ? 'pass' : 'fail',
      message: cameras > 0 ? `${cameras} camera(s) detected` : 'No camera detected',
      detail: { cameras },
    };
  });

/**
 * Which QR decoder the pairing scanner would use here: the native
 * BarcodeDetector where the engine has one, the bundled jsQR otherwise.
 * Nothing is decoded; this only resolves the decoder. Mobile only.
 */
export const checkQrDecoder = (): Promise<DiagnosticResult> =>
  runCheck('qr-decoder', 'QR decoder', async () => {
    if (!isTauriMobile) return { status: 'skip', message: 'Only checked on phones' };
    const scanner = await import('./device-sync/scanner');
    const native = scanner.isNativeDecoderAvailable();
    const decoder = await scanner.createQrDecoder();
    if (!decoder) {
      return {
        status: 'fail',
        message: 'No usable decoder (no BarcodeDetector and jsQR could not start)',
        detail: { native },
      };
    }
    try {
      decoder.close();
    } catch {
      // nothing to release
    }
    return {
      status: 'pass',
      message: `${decoder.kind}${native ? '' : ' (bundled fallback)'}`,
      detail: { kind: decoder.kind, native },
    };
  });

/**
 * Push registration as this device sees it, from local state only. No
 * network: the Settings push card already does the server comparison. The
 * provider tells support which delivery path to look at. Mobile and macOS.
 */
export const checkPushRegistration = (): Promise<DiagnosticResult> =>
  runCheck('push-registration', 'Push registration', async () => {
    if (!isTauriMobile && !isTauriMacOS) {
      return { status: 'skip', message: 'Only checked in the mobile and macOS apps' };
    }
    const push = await import('./push-notifications.js');
    const hasToken = Boolean(push.getStoredPushToken());
    const provider = push.getActivePushProvider();
    const platform = push.getPushPlatform() || 'unknown';
    if (!hasToken) {
      return {
        status: 'warn',
        message: 'No device token stored',
        detail: { hasToken, provider, platform },
      };
    }
    if (!provider) {
      return {
        status: 'warn',
        message: 'Token stored but the active account has no registration',
        detail: { hasToken, provider, platform },
      };
    }
    return {
      status: 'pass',
      message: `Registered via ${provider}`,
      detail: { hasToken, provider, platform },
    };
  });

/**
 * App Lock state. Reports configuration, not secrets: whether the lock is
 * on, whether a vault exists, whether it is open right now, and which
 * unlock methods are set up. The "enabled but no vault" combination is the
 * one that has produced blank rows and sign-out lookalikes before.
 */
export const checkAppLock = (): Promise<DiagnosticResult> =>
  runCheck('app-lock', 'App Lock', async () => {
    const store = await import('./crypto-store.js');
    const enabled = store.isLockEnabled();
    const configured = store.isVaultConfigured();
    const unlocked = store.isUnlocked();
    const prefs = store.getLockPrefs() as { pinLength?: number; hasPasskey?: boolean };
    const detail = {
      enabled,
      configured,
      unlocked,
      pinLength: prefs?.pinLength ?? null,
      hasPasskey: Boolean(prefs?.hasPasskey),
    };
    if (!enabled) return { status: 'skip', message: 'Off', detail };
    if (!configured) {
      return { status: 'fail', message: 'Enabled but no vault exists', detail };
    }
    const methods = [`PIN (${detail.pinLength ?? '?'} digits)`];
    if (detail.hasPasskey) methods.push('passkey');
    return {
      status: 'pass',
      message: `On, ${unlocked ? 'unlocked' : 'locked'}; ${methods.join(' + ')}`,
      detail,
    };
  });

/**
 * Credential sealing on desktop (device-seal.ts): whether the key from the OS
 * credential store loaded, and whether any saved values cannot be opened. The
 * second case is the one support needs to spot: the user looks signed out and
 * their PGP keys look gone, but the data is intact and comes back once the
 * keyring answers (unlock it, then restart).
 */
export const checkCredentialSealing = (): Promise<DiagnosticResult> =>
  runCheck('credential-sealing', 'Credential sealing', async () => {
    const { getDeviceSealStatus } = await import('./device-seal');
    const status = getDeviceSealStatus();
    const store = await import('./crypto-store.js');
    const appLock = store.isLockEnabled();
    const detail = { ...status, appLock };
    if (status.state === 'unsupported') {
      return { status: 'skip', message: 'Not used on this platform', detail };
    }
    const unreadable = status.sealedValues - status.readableValues;
    if (unreadable > 0) {
      return {
        status: 'fail',
        message: `${unreadable} saved value${unreadable === 1 ? '' : 's'} cannot be opened: the OS credential store did not provide the key${status.reason ? ` (${status.reason})` : ''}. Unlock the system keyring, then restart the app.`,
        detail,
      };
    }
    if (status.state === 'on') {
      return {
        status: 'pass',
        message: appLock
          ? 'On; App Lock encrypts credentials while it is enabled'
          : `On (OS credential store)${status.adoptedLate ? ', key arrived after startup' : ''}`,
        detail,
      };
    }
    return {
      status: appLock ? 'skip' : 'warn',
      message: appLock
        ? 'OS credential store unavailable; App Lock encrypts credentials'
        : `OS credential store unavailable${status.reason ? ` (${status.reason})` : ''}; credentials are stored unsealed`,
      detail,
    };
  });

/**
 * Desktop renderer watchdog. Rust pings the page and reloads the window when
 * the WebKit content process stops answering. A reload count above zero on a
 * support report is the tell for the renderer dying mid-session, which
 * otherwise leaves no crash file. Reads state only; never triggers anything.
 */
export const checkRendererWatchdog = (): Promise<DiagnosticResult> =>
  runCheck('renderer-watchdog', 'Renderer watchdog', async () => {
    if (!isTauriDesktop) {
      return { status: 'skip', message: 'Renderer watchdog is desktop-only' };
    }
    const { invoke } = await import('./tauri-bridge.js');
    const status = (await invoke('renderer_watchdog_status')) as
      | {
          reloads: number;
          lastReloadUnixMs: number | null;
          missed: number;
          armed: boolean;
          safeModeEntries?: number;
        }
      | undefined;
    if (!status) {
      return { status: 'fail', message: 'Watchdog status unavailable' };
    }
    const detail = {
      reloads: status.reloads,
      lastReloadAt: status.lastReloadUnixMs
        ? new Date(status.lastReloadUnixMs).toISOString()
        : null,
      armed: status.armed,
      safeModeEntries: status.safeModeEntries ?? 0,
    };
    if (status.reloads > 0) {
      const entries = status.safeModeEntries ?? 0;
      const safeMode = entries
        ? `, troubleshooting page opened ${entries} time${entries === 1 ? '' : 's'}`
        : '';
      return {
        status: 'warn',
        message: `Renderer reloaded ${status.reloads} time${status.reloads === 1 ? '' : 's'} this session${safeMode}`,
        detail,
      };
    }
    if (!status.armed) {
      return { status: 'warn', message: 'Page has not answered the watchdog yet', detail };
    }
    return { status: 'pass', message: 'Renderer answering; no reloads this session', detail };
  });

const MB = 1024 * 1024;
const formatBytes = (bytes: number) =>
  bytes >= 1024 * MB ? `${(bytes / (1024 * MB)).toFixed(1)} GB` : `${Math.round(bytes / MB)} MB`;

/**
 * How much the browser storage for the app holds and may hold. A cache in
 * the gigabytes is the usual reason a phone runs out of memory at launch.
 */
export const checkStorageUsage = (): Promise<DiagnosticResult> =>
  runCheck('storage-usage', 'Storage use', async () => {
    let localStorageKeys = 0;
    let localStorageChars = 0;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i) || '';
        localStorageKeys++;
        localStorageChars += key.length + (localStorage.getItem(key) || '').length;
      }
    } catch {
      /* blocked; reported as zero */
    }
    const local = { localStorageKeys, localStorageKB: Math.round((localStorageChars * 2) / 1024) };
    const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
    if (!storage?.estimate) {
      return { status: 'skip', message: 'Storage estimate not available', detail: local };
    }
    const estimate = (await storage.estimate()) as {
      usage?: number;
      quota?: number;
      usageDetails?: Record<string, number>;
    };
    const persisted = storage.persisted ? await storage.persisted().catch(() => null) : null;
    const usage = estimate.usage ?? 0;
    const quota = estimate.quota ?? 0;
    const detail = {
      usageBytes: usage,
      quotaBytes: quota,
      usageDetails: estimate.usageDetails,
      persisted,
      ...local,
    };
    const message = `${formatBytes(usage)} used${quota ? ` of ${formatBytes(quota)}` : ''}${
      persisted === false ? ', not persistent' : ''
    }`;
    const heavy = usage > 2 * 1024 * MB || (quota > 0 && usage / quota > 0.8);
    return { status: heavy ? 'warn' : 'pass', message, detail };
  });

/**
 * Row counts for each table of the local mail cache. Counts only: reading
 * the rows themselves can be what runs a phone out of memory.
 */
export const checkCacheContents = (): Promise<DiagnosticResult> =>
  runCheck('cache-contents', 'Cache contents', async () => {
    if (typeof indexedDB === 'undefined') {
      return { status: 'skip', message: 'IndexedDB not available in this runtime' };
    }
    const counts = await new Promise<Record<string, number> | null>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME);
      req.onerror = () => reject(req.error ?? new Error('open failed'));
      req.onupgradeneeded = () => {
        req.transaction?.abort();
        resolve(null);
      };
      req.onsuccess = () => {
        const db = req.result;
        const names = Array.from(db.objectStoreNames);
        const out: Record<string, number> = {};
        if (!names.length) {
          db.close();
          resolve(out);
          return;
        }
        const tx = db.transaction(names, 'readonly');
        for (const name of names) {
          const countReq = tx.objectStore(name).count();
          countReq.onsuccess = () => (out[name] = countReq.result);
        }
        tx.oncomplete = () => {
          db.close();
          resolve(out);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('count failed'));
        };
      };
    });
    if (!counts) return { status: 'skip', message: 'No cache yet' };
    let accounts = 0;
    try {
      const { Accounts } = await import('./storage.js');
      accounts = Accounts.getPersistent().length;
    } catch {
      /* count unknown */
    }
    const n = (key: string) => (counts[key] ?? 0).toLocaleString('en-US');
    return {
      status: 'pass',
      message: `${n('messages')} messages, ${n('messageBodies')} bodies, ${n('searchIndex')} search index records, ${accounts} account${accounts === 1 ? '' : 's'}`,
      detail: { tables: counts, accounts },
    };
  });

/**
 * Memory the device has and the page is using, as far as the engine says.
 * WebKit reports no heap size, so on Apple devices this is the device RAM
 * and model from the app, which tells a 3 GB phone from a 6 GB one.
 */
export const checkMemory = (): Promise<DiagnosticResult> =>
  runCheck('memory', 'Memory', async () => {
    const perf = (globalThis.performance ?? {}) as Performance & {
      memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number };
    };
    const detail: Record<string, unknown> = {};
    const parts: string[] = [];
    if (perf.memory) {
      detail.jsHeapUsedBytes = perf.memory.usedJSHeapSize;
      detail.jsHeapLimitBytes = perf.memory.jsHeapSizeLimit;
      parts.push(
        `page heap ${formatBytes(perf.memory.usedJSHeapSize)} of ${formatBytes(perf.memory.jsHeapSizeLimit)}`,
      );
    }
    const deviceMemoryGB = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (deviceMemoryGB) detail.deviceMemoryGB = deviceMemoryGB;
    if (isTauri) {
      const { getBuildInfo } = await import('./tauri-bridge.js');
      const info = (await getBuildInfo().catch(() => null)) as Record<string, string> | null;
      const ram = Number(info?.memoryBytes || 0);
      if (ram) {
        detail.deviceMemoryBytes = ram;
        parts.unshift(`device ${formatBytes(ram)}`);
      }
      if (info?.deviceModel) {
        detail.deviceModel = info.deviceModel;
        parts.unshift(info.deviceModel);
      }
      if (info?.osVersion) detail.osVersion = info.osVersion;
    } else if (deviceMemoryGB) {
      parts.unshift(`device about ${deviceMemoryGB} GB`);
    }
    if (!parts.length) {
      return { status: 'skip', message: 'Not reported by this engine', detail };
    }
    const nearLimit = perf.memory && perf.memory.usedJSHeapSize / perf.memory.jsHeapSizeLimit > 0.8;
    return { status: nearLimit ? 'warn' : 'pass', message: parts.join(', '), detail };
  });

/**
 * Page loads in the last hour, and how many came right after the page died
 * while on screen. Several of those in a row is the "screen keeps flashing"
 * report: the system kills the page and the app reloads it.
 */
export const checkPageReloads = (): Promise<DiagnosticResult> =>
  runCheck('page-reloads', 'Page reloads', async () => {
    const history = readBootHistory();
    if (!history.length) return { status: 'skip', message: 'No load history yet' };
    const now = Date.now();
    const hour = summarizeBootHistory(history, now);
    const day = summarizeBootHistory(history, now, 24 * 60 * 60_000);
    const detail = {
      lastHour: hour,
      lastDay: day,
      recent: history.slice(-10).map((e) => ({
        at: new Date(e.at).toISOString(),
        previousEndedOnScreen: e.previousEndedOnScreen,
        rendererRecovered: e.rendererRecovered === true,
      })),
    };
    const recovered = hour.recovered
      ? `, ${hour.recovered} reloaded by the app after the system ended the page`
      : '';
    const message = `${hour.loads} load${hour.loads === 1 ? '' : 's'} in the last hour, ${hour.endedOnScreen} after the page died on screen (${day.endedOnScreen} today)${recovered}`;
    const status = hour.endedOnScreen >= 2 || hour.recovered >= 2 ? 'warn' : 'pass';
    return { status, message, detail };
  });

// ── Composer ────────────────────────────────────────────────────────────────

export const collectPlatform = (): DiagnosticsReport['platform'] => ({
  runtime: getPlatform(),
  userAgent: typeof navigator === 'undefined' ? 'n/a' : navigator.userAgent,
  language: typeof navigator === 'undefined' ? 'n/a' : navigator.language,
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
});

/** Run every check and assemble a report. Each check has its own try/catch. */
export const runDiagnostics = async (): Promise<DiagnosticsReport> => {
  const results = await Promise.all([
    checkBuildInfo(),
    checkIndexedDB(),
    checkApiConnectivity(),
    checkCSPEnforcement(),
    checkUpdaterManifest(),
    checkMailtoRegistration(),
    checkNotificationPermission(),
    checkServiceWorker(),
    checkSecureContext(),
    checkCamera(),
    checkQrDecoder(),
    checkPushRegistration(),
    checkAppLock(),
    checkCredentialSealing(),
    checkRendererWatchdog(),
    checkStorageUsage(),
    checkCacheContents(),
    checkMemory(),
    checkPageReloads(),
  ]);
  return { generatedAt: new Date().toISOString(), platform: collectPlatform(), results };
};

// ── Reporting ───────────────────────────────────────────────────────────────

/**
 * Format a report as paste-able plain text. The JSON form is also
 * available via `JSON.stringify(report, null, 2)` — text is friendlier in
 * Slack/email but loses the structured detail fields.
 */
export const formatReportText = (report: DiagnosticsReport): string => {
  const lines: string[] = [
    'Forward Email Diagnostics',
    `Generated: ${report.generatedAt}`,
    `Runtime:   ${report.platform.runtime}`,
    `Online:    ${report.platform.online}`,
    `Language:  ${report.platform.language}`,
    `User-Agent: ${report.platform.userAgent}`,
    '',
  ];
  for (const r of report.results) {
    const tag = `[${r.status.toUpperCase().padEnd(4)}]`;
    lines.push(`${tag} ${r.label} (${r.durationMs}ms): ${r.message}`);
  }
  return lines.join('\n');
};

/** Summary counts for display. */
export const summarizeReport = (
  report: DiagnosticsReport,
): { pass: number; fail: number; warn: number; skip: number } => {
  const out = { pass: 0, fail: 0, warn: 0, skip: 0 };
  for (const r of report.results) out[r.status]++;
  return out;
};
