/**
 * macOS overlay title bar for the layout preview.
 *
 * With the preview on, the window drops its title bar strip: the traffic
 * lights sit over the top of the sidebar and the pane headers become the
 * area the window is dragged by. Everything here is macOS only. Windows and
 * Linux keep their standard frame, as does the classic layout.
 *
 * The style is switched at runtime so it can follow the setting. The store is
 * only true once the window has accepted the change, and the markup and CSS
 * that make room for the traffic lights key on it, so a refused call (an
 * older build without the permission, say) leaves the normal title bar and a
 * layout that fits it.
 */

import { writable } from 'svelte/store';
import { isTauriMacOS } from './platform.js';

export const TITLEBAR_ATTR = 'data-titlebar-overlay';
const WINDOW_TITLE = 'Forward Email';

export const titlebarOverlay = writable(false);

let wanted = false;
let applied: boolean | null = null;
let pending: Promise<void> = Promise.resolve();

const reflect = (on: boolean) => {
  titlebarOverlay.set(on);
  if (typeof document !== 'undefined') {
    document.documentElement.toggleAttribute(TITLEBAR_ATTR, on);
  }
};

async function apply(on: boolean) {
  if (applied === on) return;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const win = getCurrentWindow();
    await win.setTitleBarStyle(on ? 'overlay' : 'visible');
    // The overlay style still draws the title text, which would sit on top of
    // the list header. It comes back with the standard title bar.
    await win.setTitle(on ? '' : WINDOW_TITLE);
    applied = on;
    reflect(on);
  } catch (error) {
    console.warn('[titlebar] could not change the title bar style:', error);
    applied = null;
    reflect(false);
  }
}

/**
 * Ask for the overlay title bar, or for the standard one back. Calls are
 * serialised so a quick off-then-on lands in the order it was asked for.
 */
export function setOverlayTitleBar(on: boolean): Promise<void> {
  if (!isTauriMacOS) return Promise.resolve();
  wanted = on;
  pending = pending.then(() => apply(wanted));
  return pending;
}
