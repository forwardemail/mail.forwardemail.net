// The size of an element, taken when it is drawn and whenever it changes:
// `use:measured={(node) => (width = node.clientWidth)}`.
//
// It is taken in the frame after the one that changed it. Set from inside
// the observer's own callback (as bind:clientWidth does), a width changes
// the row while its size is still being reported, and the browser raises
// "ResizeObserver loop completed with undelivered notifications" as an error
// on the window, once for every step of a window being resized.
export const measured = (node: HTMLElement, take: (node: HTMLElement) => void) => {
  take(node);
  if (typeof ResizeObserver === 'undefined') return {};
  let frame = 0;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => take(node));
  });
  observer.observe(node);
  return {
    destroy() {
      observer.disconnect();
      cancelAnimationFrame(frame);
    },
  };
};

// How many of `count` buttons a row of `room` pixels shows. Each is `size`
// wide with `gap` between them. All of them when they fit; otherwise as many
// as fit beside the "more" button, which is one more of the same size.
export const fitCount = (room: number, count: number, size = 36, gap = 8): number => {
  const step = size + gap;
  if (count * step - gap <= room) return count;
  return Math.max(0, Math.min(count - 1, Math.floor((room - size) / step)));
};
