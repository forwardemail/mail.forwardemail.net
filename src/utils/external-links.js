import { getEffectiveSettingValue } from '../stores/settingsStore';
import { isTauri, isTauriDesktop } from './platform.js';

export const EXTERNAL_BROWSER_OVERRIDE_SETTING = 'external_browser_override';

export const normalizeExternalBrowserOverride = (value) =>
  value === null || value === undefined ? '' : String(value).trim();

export const isWindowsUserAgent = (
  userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent,
) =>
  String(userAgent || '')
    .toLowerCase()
    .includes('windows');

export const supportsExternalBrowserOverride = ({
  tauriDesktop = isTauriDesktop,
  userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent,
} = {}) => Boolean(tauriDesktop && isWindowsUserAgent(userAgent));

export const getExternalBrowserOverride = ({
  account,
  storedValue,
  tauriDesktop = isTauriDesktop,
  userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent,
} = {}) => {
  if (!supportsExternalBrowserOverride({ tauriDesktop, userAgent })) {
    return '';
  }

  const nextValue =
    storedValue === undefined
      ? getEffectiveSettingValue(EXTERNAL_BROWSER_OVERRIDE_SETTING, { account })
      : storedValue;

  return normalizeExternalBrowserOverride(nextValue);
};

// Schemes an email link or UI action may hand to the system. Anything else —
// javascript:, data:, file:, blob:, vbscript:, or an arbitrary app scheme — is
// refused here as well as by the sanitizer. On the web a `javascript:` URL
// passed to window.open runs in a new window that shares this origin, and
// with it the stored credentials.
const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

export function isAllowedExternalUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

// The browser override runs through a Rust command that accepts only an
// http(s) URL and a known browser executable. The opener plugin's own
// `openUrl(url, app)` took any program from the webview, which on Windows
// meant any script in it could run mshta, powershell or cmd with the URL as
// the command line.
const invokeOpenUrlInBrowser = async (url, browser) => {
  const { invoke } = await import('./tauri-bridge.js');
  return invoke('open_url_in_browser', { url, browser });
};

const isHttpUrl = (url) => {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
};

export async function openExternalUrl(
  url,
  {
    account,
    browserOverride,
    tauri = isTauri,
    tauriDesktop = isTauriDesktop,
    userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent,
    openUrl,
    openUrlInBrowser = invokeOpenUrlInBrowser,
    windowOpen = globalThis.window?.open?.bind(globalThis.window),
    log = console.warn,
  } = {},
) {
  if (!isAllowedExternalUrl(url)) {
    log?.('[external-links] refused to open a URL with a disallowed scheme');
    return { mode: 'blocked' };
  }

  if (!tauri) {
    windowOpen?.(url, '_blank', 'noopener,noreferrer');
    return { mode: 'window-open' };
  }

  const openerModule = openUrl ? null : await import('@tauri-apps/plugin-opener');
  const openUrlImpl = openUrl || openerModule.openUrl;
  const override =
    browserOverride === undefined
      ? getExternalBrowserOverride({ account, tauriDesktop, userAgent })
      : normalizeExternalBrowserOverride(browserOverride);

  if (override && isHttpUrl(url) && supportsExternalBrowserOverride({ tauriDesktop, userAgent })) {
    try {
      await openUrlInBrowser(new URL(url).href, override);
      return { mode: 'tauri-override', app: override };
    } catch (error) {
      log?.('[external-links] preferred browser failed, falling back to system default:', error);
    }
  }

  await openUrlImpl(url);
  return { mode: 'tauri-default' };
}

export const bindExternalLinkInterceptor = ({
  root = globalThis.document || null,
  currentLocation = globalThis.window?.location || null,
  navigate,
  openExternal = openExternalUrl,
  log = console.warn,
} = {}) => {
  if (!root?.addEventListener) {
    return () => {
      // No-op cleanup when there is no DOM root to attach to.
    };
  }

  const handler = (event) => {
    const link = event.target?.closest?.('a, area');
    if (!link || event.defaultPrevented) {
      return;
    }

    let url;
    try {
      url = new URL(link.href, currentLocation?.href || globalThis.window?.location?.href);
    } catch {
      return;
    }

    const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
    if (!isHttp) {
      return;
    }

    const nextPath = `${url.pathname}${url.search}${url.hash}`;
    const currentPath = currentLocation
      ? `${currentLocation.pathname}${currentLocation.search}${currentLocation.hash}`
      : '';

    if (currentLocation && url.origin === currentLocation.origin) {
      // The browser saves a same-origin download. It ignores the attribute on
      // any other origin and would open the page in place of the app.
      if (link.hasAttribute('download')) return;
      event.preventDefault();
      event.stopPropagation();
      if (nextPath !== currentPath) {
        navigate?.(nextPath);
      }

      return;
    }

    event.preventDefault();
    // A click in text being written places the cursor
    if (link.isContentEditable) return;
    event.stopPropagation();
    Promise.resolve(openExternal(url.toString())).catch((error) => {
      log?.('[external-links] Failed to open URL:', error);
    });
  };

  root.addEventListener('click', handler, true);
  return () => root.removeEventListener('click', handler, true);
};
