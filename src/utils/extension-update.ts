/**
 * Whether the Forward Email browser extension on this computer is out of
 * date, and how it gets the newer one.
 *
 * The extension keeps to itself (its one permission is talking to the app on
 * this computer), so the page does the looking: the latest release is the one
 * the desktop download reads (utils/desktop-download.js, cached for an hour),
 * and an extension is published with every release under the same version.
 *
 * An extension from a browser's store is updated by the browser; the page only
 * asks it to apply an update that is already downloaded. One loaded from a
 * download has to be downloaded again, so the user is shown where.
 */
import {
  EXTENSION_INFO,
  EXTENSION_UPDATE,
  UPDATE_READY_EVENT,
  type ExtensionInfo,
} from '../../extension/protocol';
import { ENGINE_DOWNLOAD_URL } from '../backends/engine-bridge';
import { extensionVersion, invokeExtension, onExtensionEvent } from '../backends/engine-extension';
import { getLatestDesktopRelease } from './desktop-download.js';
import { compareSemver } from './web-updater.js';

export type ExtensionUpdate = {
  installed: string;
  latest: string;
  /**
   * ready: the browser has it and it only needs applying.
   * browser: the browser's store will bring it.
   * manual: it has to be downloaded from `url`.
   */
  how: 'ready' | 'browser' | 'manual';
  url: string;
};

const INFO_TIMEOUT_MS = 3000;
const DISMISSED_KEY = 'webmail_extension_update_dismissed';

/** Asks the extension about itself. An extension from before it could answer is a download. */
async function extensionInfo(): Promise<Pick<ExtensionInfo, 'updates' | 'ready'>> {
  try {
    const answer = (await Promise.race([
      invokeExtension(EXTENSION_INFO),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), INFO_TIMEOUT_MS)),
    ])) as Partial<ExtensionInfo> | null;
    return {
      updates: answer?.updates === 'browser' ? 'browser' : 'manual',
      ready: typeof answer?.ready === 'string' && answer.ready ? answer.ready : null,
    };
  } catch {
    return { updates: 'manual', ready: null };
  }
}

/** The release has an extension for this browser (a release from before the extension has none). */
function releaseHasExtension(assets: Array<{ name?: string }> = []): boolean {
  const browser = /firefox/i.test(globalThis.navigator?.userAgent || '') ? 'firefox' : 'chrome';
  return assets.some((asset) =>
    new RegExp(`^forward-email-extension-.+-${browser}\\.zip$`).test(asset?.name || ''),
  );
}

/**
 * The update on offer, or null: no extension here, it is the latest, or the
 * release list could not be read (asked again next time).
 */
export async function checkExtensionUpdate({
  forceRefresh = false,
}: { forceRefresh?: boolean } = {}): Promise<ExtensionUpdate | null> {
  const installed = extensionVersion();
  if (!installed) return null;
  const { updates, ready } = await extensionInfo();
  if (ready && compareSemver(ready, installed) > 0) {
    return { installed, latest: ready, how: 'ready', url: ENGINE_DOWNLOAD_URL };
  }
  let release;
  try {
    release = await getLatestDesktopRelease({ forceRefresh });
  } catch {
    return null;
  }
  const latest = String(release?.version || '');
  if (!/^\d+\.\d+\.\d+/.test(latest) || compareSemver(latest, installed) <= 0) return null;
  if (!releaseHasExtension(release.assets)) return null;
  return { installed, latest, how: updates, url: ENGINE_DOWNLOAD_URL };
}

/** Applies an update the browser has ready. The extension restarts; the page reloads after. */
export async function applyExtensionUpdate(): Promise<void> {
  await invokeExtension(EXTENSION_UPDATE).catch(() => {});
}

/** Told when the browser has downloaded an update while this page is open. */
export function onExtensionUpdateReady(listener: (version: string) => void): () => void {
  return onExtensionEvent((event, payload) => {
    if (event !== UPDATE_READY_EVENT) return;
    const version = (payload as { version?: unknown } | null)?.version;
    if (typeof version === 'string' && version) listener(version);
  });
}

/** A version the user said "later" to is not offered again; the next one is. */
export function extensionUpdateDismissed(version: string): boolean {
  try {
    return localStorage.getItem(DISMISSED_KEY) === version;
  } catch {
    return false;
  }
}

export function dismissExtensionUpdate(version: string): void {
  try {
    localStorage.setItem(DISMISSED_KEY, version);
  } catch {
    // Not remembered: offered again next time.
  }
}

type Toasts = {
  show: (message: string, type?: string, options?: unknown) => unknown;
};

/**
 * Offers an update once per version, as a notice that stays until answered.
 * `open` opens the download page; `reload` reloads this page.
 */
export async function offerExtensionUpdate({
  toasts,
  open,
  reload = () => globalThis.location.reload(),
}: {
  toasts: Toasts;
  open: (url: string) => void;
  reload?: () => void;
}): Promise<ExtensionUpdate | null> {
  const update = await checkExtensionUpdate();
  if (!update || extensionUpdateDismissed(update.latest)) return null;
  // A store brings its own update: nothing for the user to do yet.
  if (update.how === 'browser') return update;
  dismissExtensionUpdate(update.latest);
  if (update.how === 'ready') {
    toasts.show(`Forward Email extension ${update.latest} is ready to install.`, 'info', {
      duration: 0,
      action: {
        label: 'Update now',
        callback: () => {
          void applyExtensionUpdate().then(() => setTimeout(reload, 1500));
        },
      },
    });
    return update;
  }
  toasts.show(
    `A newer Forward Email extension is available (${update.latest}, you have ${update.installed}).`,
    'info',
    { duration: 0, action: { label: 'Get the update', callback: () => open(update.url) } },
  );
  return update;
}
