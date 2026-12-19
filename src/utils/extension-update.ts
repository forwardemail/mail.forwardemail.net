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
import { i18n } from './i18n';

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

/**
 * The release's extension archive for this browser, or null (a release from
 * before the extension has none). Only an address on GitHub is taken.
 */
function extensionArchive(assets: Array<{ name?: string; url?: string }> = []): string | null {
  const browser = /firefox/i.test(globalThis.navigator?.userAgent || '') ? 'firefox' : 'chrome';
  const named = new RegExp(`^forward-email-extension-.+-${browser}\\.zip$`);
  const found = assets.find((asset) => named.test(asset?.name || ''));
  if (!found) return null;
  const url = String(found.url || '');
  return /^https:\/\/github\.com\/forwardemail\/mail\.forwardemail\.net\/releases\/download\//.test(
    url,
  )
    ? url
    : ENGINE_DOWNLOAD_URL;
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
  const archive = extensionArchive(release.assets);
  if (!archive) return null;
  // A download is the archive itself; a store's page is not ours to link.
  return {
    installed,
    latest,
    how: updates,
    url: updates === 'manual' ? archive : ENGINE_DOWNLOAD_URL,
  };
}

/**
 * Applies an update the browser has ready. With `reload`, restarts the
 * extension in any case: one loaded from a folder is read from the folder
 * again, so a newer download unzipped over it is put to use. The extension
 * restarts; the page reloads after.
 */
export async function applyExtensionUpdate({ reload = false } = {}): Promise<void> {
  await invokeExtension(EXTENSION_UPDATE, reload ? { reload: true } : {}).catch(() => {});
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
    toasts.show(i18n.t('ui.messages.main.extensionReady', { version: update.latest }), 'info', {
      duration: 0,
      action: {
        label: i18n.t('ui.messages.main.updateNow'),
        callback: () => {
          void applyExtensionUpdate().then(() => setTimeout(reload, 1500));
        },
      },
    });
    return update;
  }
  // Loaded from a download: a browser lets no extension replace its own
  // files, so the newer archive is downloaded, the user unzips it over the
  // extension's folder, and "Apply update" restarts the extension from it.
  toasts.show(
    i18n.t('ui.messages.extensionUpdate.newerAvailable', {
      latest: update.latest,
      installed: update.installed,
    }),
    'info',
    {
      duration: 0,
      action: {
        label: i18n.t('ui.messages.extensionUpdate.downloadUpdate'),
        callback: () => {
          open(update.url);
          toasts.show(i18n.t('ui.messages.extensionUpdate.unzipThenApply'), 'info', {
            duration: 0,
            action: {
              label: i18n.t('ui.messages.extensionUpdate.applyUpdate'),
              callback: () => {
                void applyExtensionUpdate({ reload: true }).then(() => setTimeout(reload, 1500));
              },
            },
          });
        },
      },
    },
  );
  return update;
}
