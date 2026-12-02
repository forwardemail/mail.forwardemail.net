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
 *
 * Without a title bar the window can only be moved by something the page
 * marks as draggable. Page headers carry data-tauri-drag-region, but Login,
 * the lock screen and Diagnostics have no header, so a pointer-down in the
 * strip where the title bar used to be drags the window on every screen.
 *
 * In fullscreen macOS hides the traffic lights, so the overlay counts as off
 * until the window leaves fullscreen and nothing leaves a gap for them.
 */

import { get, writable } from 'svelte/store';
import { isTauriMacOS } from './platform.js';

export const TITLEBAR_ATTR = 'data-titlebar-overlay';
/** Height of the strip the traffic lights sit in. */
export const TITLEBAR_STRIP_PX = 28;
const WINDOW_TITLE = 'Forward Email';

export const titlebarOverlay = writable(false);

type AppWindow = Awaited<ReturnType<typeof loadWindow>>;

let wanted = false;
let applied: boolean | null = null;
// A window that refused the style once will refuse it again. Asking on every
// settings change only fills the log.
let refused = false;
let fullscreen = false;
let watching = false;
let pending: Promise<void> = Promise.resolve();

async function loadWindow() {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow();
}

const reflect = () => {
  const on = applied === true && !fullscreen;
  titlebarOverlay.set(on);
  if (typeof document !== 'undefined') {
    document.documentElement.toggleAttribute(TITLEBAR_ATTR, on);
  }
};

// Anything the user clicks, types in or drags for its own purpose. A marked
// drag region is left to Tauri, which also handles the double-click zoom.
const NOT_A_HANDLE = [
  'button',
  'a',
  'input',
  'textarea',
  'select',
  'summary',
  'label',
  '[role="button"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[contenteditable]',
  '[draggable="true"]',
  '[data-tauri-drag-region]',
].join(', ');

/**
 * True when a pointer-down at this height, on this element, should move the
 * window: inside the old title bar strip and not on a control.
 */
export function isWindowDragTarget(target: EventTarget | null, clientY: number): boolean {
  if (!(target instanceof Element)) return false;
  if (clientY < 0 || clientY > TITLEBAR_STRIP_PX) return false;
  return !target.closest(NOT_A_HANDLE);
}

function handlePointerDown(event: MouseEvent) {
  if (event.button !== 0 || !get(titlebarOverlay)) return;
  if (!isWindowDragTarget(event.target, event.clientY)) return;
  void loadWindow()
    .then((win) => win.startDragging())
    .catch(() => {
      // The window stays where it is.
    });
}

async function watchWindow(win: AppWindow) {
  if (watching) return;
  watching = true;
  document.addEventListener('mousedown', handlePointerDown);
  try {
    const sync = async () => {
      fullscreen = await win.isFullscreen();
      reflect();
    };
    await sync();
    // Entering and leaving fullscreen both resize the window.
    await win.onResized(() => void sync());
  } catch {
    // Without the fullscreen state the inset simply stays, as before.
  }
}

async function apply(on: boolean) {
  if (applied === on || refused) return;
  try {
    const win = await loadWindow();
    await win.setTitleBarStyle(on ? 'overlay' : 'visible');
    // The overlay style still draws the title text, which would sit on top of
    // the list header. It comes back with the standard title bar.
    await win.setTitle(on ? '' : WINDOW_TITLE);
    applied = on;
    if (on) await watchWindow(win);
    reflect();
  } catch (error) {
    console.warn('[titlebar] could not change the title bar style:', error);
    refused = true;
    applied = null;
    reflect();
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
