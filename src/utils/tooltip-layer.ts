/**
 * One tooltip for the whole app, drawn above everything.
 *
 * A control names its tooltip with `data-tooltip` (and where it goes with
 * `data-tooltip-position`). The tooltip used to be drawn by the control
 * itself, inside whatever pane it sits in, so a pane that clips its content
 * or lies under its neighbour cut the tooltip off: "Hide sidebar" lost its
 * first letters under the sidebar. It is now a single element on the page,
 * placed beside the control, kept inside the window, and flipped to the other
 * side where there is no room.
 */

const GAP = 8;
const EDGE = 8;
const DELAY_MS = 300;

type Side = 'top' | 'bottom' | 'left' | 'right';

/** Where the tooltip's box goes: beside `target`, inside a `width` by `height` window. */
export function placeTooltip(
  target: { left: number; top: number; right: number; bottom: number },
  tip: { width: number; height: number },
  wanted: Side,
  win: { width: number; height: number },
): { left: number; top: number; side: Side } {
  const fits: Record<Side, boolean> = {
    top: target.top - GAP - tip.height >= EDGE,
    bottom: target.bottom + GAP + tip.height <= win.height - EDGE,
    left: target.left - GAP - tip.width >= EDGE,
    right: target.right + GAP + tip.width <= win.width - EDGE,
  };
  const opposite: Record<Side, Side> = {
    top: 'bottom',
    bottom: 'top',
    left: 'right',
    right: 'left',
  };
  const side = fits[wanted] || !fits[opposite[wanted]] ? wanted : opposite[wanted];
  const middleX = (target.left + target.right) / 2;
  const middleY = (target.top + target.bottom) / 2;
  let left: number;
  let top: number;
  if (side === 'top' || side === 'bottom') {
    left = middleX - tip.width / 2;
    top = side === 'top' ? target.top - GAP - tip.height : target.bottom + GAP;
  } else {
    top = middleY - tip.height / 2;
    left = side === 'left' ? target.left - GAP - tip.width : target.right + GAP;
  }
  const clamp = (value: number, max: number) => Math.max(EDGE, Math.min(value, max - EDGE));
  return {
    left: Math.round(clamp(left, win.width - tip.width)),
    top: Math.round(clamp(top, win.height - tip.height)),
    side,
  };
}

/**
 * Draws the tooltips from now on. Returns how to stop. Controls that open
 * their own tooltip on a tap (`data-tooltip-open`) keep doing so.
 */
export function installTooltipLayer(doc: Document = document): () => void {
  const win = doc.defaultView;
  if (!win || doc.querySelector('.fe-tooltip-layer')) return () => {};
  const tip = doc.createElement('div');
  tip.className = 'fe-tooltip-layer';
  // The control's own label is what a screen reader reads.
  tip.setAttribute('aria-hidden', 'true');
  tip.hidden = true;
  doc.body.append(tip);
  doc.documentElement.setAttribute('data-fe-tooltip-layer', '');

  const canHover = typeof win.matchMedia === 'function' ? win.matchMedia('(hover: hover)') : null;
  let current: Element | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watch: MutationObserver | null = null;

  const hide = () => {
    clearTimeout(timer);
    watch?.disconnect();
    watch = null;
    current = null;
    tip.hidden = true;
  };

  const place = () => {
    if (!current || !current.isConnected) return hide();
    const text = current.getAttribute('data-tooltip');
    if (!text || current.hasAttribute('data-tooltip-open')) return hide();
    tip.textContent = text;
    tip.hidden = false;
    const wanted = (current.getAttribute('data-tooltip-position') || 'top') as Side;
    const box = tip.getBoundingClientRect();
    const at = placeTooltip(
      current.getBoundingClientRect(),
      { width: box.width, height: box.height },
      ['top', 'bottom', 'left', 'right'].includes(wanted) ? wanted : 'top',
      { width: win.innerWidth, height: win.innerHeight },
    );
    tip.style.left = `${at.left}px`;
    tip.style.top = `${at.top}px`;
    tip.dataset.side = at.side;
  };

  const show = (target: Element, delay: number) => {
    if (current === target) return;
    hide();
    current = target;
    timer = setTimeout(() => {
      place();
      // A label that changes while it shows ("Star" to "Unstar") follows.
      if (current) {
        watch = new MutationObserver(place);
        watch.observe(current, { attributes: true, attributeFilter: ['data-tooltip'] });
      }
    }, delay);
  };

  const targetOf = (event: Event): Element | null => {
    const from = event.target as Element | null;
    return typeof from?.closest === 'function' ? from.closest('[data-tooltip]') : null;
  };

  const onOver = (event: Event) => {
    // A touch screen has no hover: the press fakes one, and the tooltip
    // would stay until the next tap.
    if (canHover && !canHover.matches) return;
    const target = targetOf(event);
    if (target) show(target, DELAY_MS);
    else if (current) hide();
  };
  const onOut = (event: MouseEvent) => {
    if (!current) return;
    const to = event.relatedTarget as Node | null;
    if (!to || !current.contains(to)) hide();
  };
  const onFocus = (event: Event) => {
    const target = targetOf(event);
    // From the keyboard only: a click also focuses, and should not pin it.
    if (target && (event.target as Element).matches?.(':focus-visible')) show(target, 0);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') hide();
  };

  doc.addEventListener('mouseover', onOver, true);
  doc.addEventListener('mouseout', onOut, true);
  doc.addEventListener('focusin', onFocus, true);
  doc.addEventListener('focusout', hide, true);
  doc.addEventListener('mousedown', hide, true);
  doc.addEventListener('keydown', onKey, true);
  win.addEventListener('scroll', hide, true);
  win.addEventListener('resize', hide);
  win.addEventListener('blur', hide);

  return () => {
    hide();
    doc.removeEventListener('mouseover', onOver, true);
    doc.removeEventListener('mouseout', onOut, true);
    doc.removeEventListener('focusin', onFocus, true);
    doc.removeEventListener('focusout', hide, true);
    doc.removeEventListener('mousedown', hide, true);
    doc.removeEventListener('keydown', onKey, true);
    win.removeEventListener('scroll', hide, true);
    win.removeEventListener('resize', hide);
    win.removeEventListener('blur', hide);
    tip.remove();
    doc.documentElement.removeAttribute('data-fe-tooltip-layer');
  };
}
