/**
 * A drop-down menu drawn where it fits in the window (Svelte action).
 *
 * The menus beside the reader's buttons were placed with `absolute right-0`
 * inside the pane: a button on the left of the pane opened its menu leftwards,
 * the pane cut off the part over the message list, and the pane's stacking
 * order put other overlays (the account menu) on top of it. Here the menu is
 * moved to the end of the page and fixed to the window, under its button (the
 * button beside it in the markup), lined up with the button's left edge when
 * it fits and its right edge otherwise, and above the button when there is no
 * room below. It follows the button as the window is resized or a pane
 * scrolls, and closes on Escape or a press anywhere outside it and its button.
 */
const EDGE = 8;
const GAP = 4;

export interface FloatingMenuOptions {
  /** Called on Escape or a press outside the menu and its button. */
  close?: () => void;
}

export function floatingMenu(node: HTMLElement, options: FloatingMenuOptions = {}) {
  let close = options.close;
  // The button beside the menu, or beside the element that wraps it. A menu
  // that is one of several nodes of an {#if} block must be wrapped: Svelte
  // removes a block's nodes by walking from its first to its last, and a last
  // node moved elsewhere would have it remove what follows the block too.
  let button: HTMLElement | null = null;
  for (let home = node.parentElement; home && !button; home = home.parentElement) {
    button = home.querySelector<HTMLElement>(':scope > button');
  }

  const place = () => {
    // The button went away (the message changed under it): so does its menu.
    if (!button || !button.isConnected) {
      close?.();
      return;
    }
    const a = button.getBoundingClientRect();
    const width = node.offsetWidth;
    const height = node.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = a.left;
    if (left + width > vw - EDGE) left = Math.max(EDGE, a.right - width);
    let top = a.bottom + GAP;
    if (top + height > vh - EDGE) {
      const above = a.top - GAP - height;
      top = above >= EDGE ? above : Math.max(EDGE, vh - EDGE - height);
    }
    Object.assign(node.style, {
      position: 'fixed',
      left: `${Math.round(left)}px`,
      top: `${Math.round(top)}px`,
      right: 'auto',
      bottom: 'auto',
      marginTop: '0',
      zIndex: '10005',
      visibility: '',
    });
    // Taller than the window: it scrolls (rare; a phone uses its own list).
    if (height > vh - 2 * EDGE) {
      node.style.maxHeight = `${vh - 2 * EDGE}px`;
      node.style.overflowY = 'auto';
    }
  };

  const onPointerDown = (event: PointerEvent) => {
    const target = event.target as Node | null;
    if (!target || node.contains(target) || button?.contains(target)) return;
    close?.();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    close?.();
    button?.focus();
  };

  node.style.visibility = 'hidden';
  // Out of every pane's stacking order: above whatever the page draws.
  document.body.append(node);
  place();
  const frame = requestAnimationFrame(place);
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, true);
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown);
  return {
    update(next: FloatingMenuOptions = {}) {
      close = next.close;
    },
    destroy() {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
      node.remove();
    },
  };
}
