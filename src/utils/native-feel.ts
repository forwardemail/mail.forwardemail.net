/**
 * Desktop shell behaviour.
 *
 * A webview gives every element the behaviour of a web page: any label can be
 * selected, every control shows the hand cursor, right-clicking empty chrome
 * opens the browser menu, and nothing changes when the window loses focus.
 * This module marks the document as a desktop shell so native-feel.css can
 * switch those off, and handles the two parts CSS cannot do alone.
 *
 * Only the Tauri desktop app opts in. A browser tab keeps web conventions,
 * and the mobile apps have their own touch rules.
 */

import { isTauriDesktop } from './platform.js';

export const SHELL_ATTR = 'data-fe-shell';
export const INACTIVE_ATTR = 'data-window-inactive';

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/**
 * True when the browser's own context menu should be left alone: the target
 * is editable (spelling, paste) or the user right-clicked a text selection
 * they want to copy or look up.
 */
export function shouldKeepDefaultContextMenu(
  target: EventTarget | null,
  selection: Pick<Selection, 'isCollapsed' | 'containsNode'> | null,
): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(EDITABLE)) return true;
  if (!selection || selection.isCollapsed) return false;
  return selection.containsNode(target, true);
}

function handleContextMenu(event: MouseEvent) {
  // A component that opens its own menu has already claimed the event.
  if (event.defaultPrevented) return;
  if (shouldKeepDefaultContextMenu(event.target, document.getSelection())) return;
  event.preventDefault();
}

export function setWindowInactive(inactive: boolean, root: HTMLElement = document.documentElement) {
  root.toggleAttribute(INACTIVE_ATTR, inactive);
}

/**
 * Follows the native window's focus rather than the DOM blur event. The DOM
 * event also fires when focus moves into the email frame, which would dim the
 * chrome while the user is still reading in the same window.
 */
async function trackWindowFocus() {
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const win = getCurrentWindow();
    setWindowInactive(!(await win.isFocused()));
    await win.onFocusChanged(({ payload: focused }) => setWindowInactive(!focused));
  } catch {
    // Without the window API the chrome simply never dims.
    setWindowInactive(false);
  }
}

let installed = false;

export function installNativeFeel({ force = false }: { force?: boolean } = {}) {
  if (installed || typeof document === 'undefined') return;
  if (!isTauriDesktop && !force) return;
  installed = true;

  document.documentElement.setAttribute(SHELL_ATTR, 'desktop');
  // A development build keeps the browser menu everywhere: it is the way to
  // Inspect Element.
  if (!import.meta.env.DEV) document.addEventListener('contextmenu', handleContextMenu);
  if (isTauriDesktop) void trackWindowFocus();
}
