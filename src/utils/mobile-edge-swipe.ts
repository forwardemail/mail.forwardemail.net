import { DRAWER_MAX_WIDTH, getLayoutWidth } from './viewport-guard';

export const EDGE_SWIPE_START_PX = 24;
export const EDGE_SWIPE_TRIGGER_PX = 72;
export const EDGE_SWIPE_INTENT_PX = 12;
export const EDGE_SWIPE_HORIZONTAL_RATIO = 1.5;

export type EdgeSwipeSample = {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
};

export type EdgeSwipeEvaluation = {
  deltaX: number;
  deltaY: number;
  isEdgeStart: boolean;
  hasHorizontalIntent: boolean;
  shouldNavigate: boolean;
};

export function evaluateEdgeSwipe(sample: EdgeSwipeSample): EdgeSwipeEvaluation {
  const deltaX = sample.currentX - sample.startX;
  const deltaY = sample.currentY - sample.startY;
  const absoluteY = Math.abs(deltaY);
  const isEdgeStart = sample.startX >= 0 && sample.startX <= EDGE_SWIPE_START_PX;
  const hasHorizontalIntent =
    isEdgeStart &&
    deltaX >= EDGE_SWIPE_INTENT_PX &&
    deltaX > absoluteY * EDGE_SWIPE_HORIZONTAL_RATIO;
  const shouldNavigate = hasHorizontalIntent && deltaX >= EDGE_SWIPE_TRIGGER_PX;

  return {
    deltaX,
    deltaY,
    isEdgeStart,
    hasHorizontalIntent,
    shouldNavigate,
  };
}

export function isEdgeSwipeStart(startX: number): boolean {
  return startX >= 0 && startX <= EDGE_SWIPE_START_PX;
}

type BindEdgeSwipeBackOptions = {
  isEnabled?: () => boolean;
  /** Also in a window wider than the drawer, where the page has a way back of its own. */
  isWideEnabled?: () => boolean;
  onBack: () => void;
};

type GestureState = {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  possible: boolean;
  tracking: boolean;
};

const initialState = (): GestureState => ({
  startX: 0,
  startY: 0,
  currentX: 0,
  currentY: 0,
  possible: false,
  tracking: false,
});

// Only what is on screen: the folder drawer's backdrop is in the page whenever
// the folder list is open, and on a tablet CSS hides it.
function hasBlockingOverlay(): boolean {
  return [
    ...document.querySelectorAll(
      '[role="dialog"][data-state="open"], .fe-modal-backdrop, .fe-bottom-sheet-backdrop, [data-edge-swipe-block="true"]',
    ),
  ].some((overlay) => getComputedStyle(overlay).display !== 'none');
}

export function bindEdgeSwipeBack({
  isEnabled = () => true,
  isWideEnabled = () => false,
  onBack,
}: BindEdgeSwipeBackOptions): () => void {
  let state = initialState();
  let moveBound = false;

  // The non-passive touchmove listener (it must be, to stop the page moving
  // during a back swipe) is on the document only while a touch that began
  // at the edge is down. Bound for good, it made every scroll of every pane
  // wait for the main thread, since WebKit cannot scroll ahead of a listener
  // that may cancel the touch.
  const unbindMove = () => {
    if (!moveBound) return;
    moveBound = false;
    document.removeEventListener('touchmove', handleTouchMove, true);
  };
  const reset = () => {
    state = initialState();
    unbindMove();
  };

  const handleTouchStart = (event: TouchEvent) => {
    reset();
    if (
      event.touches.length !== 1 ||
      !isEnabled() ||
      hasBlockingOverlay() ||
      // Wherever the reader covers the list, the same width as the drawer
      (getLayoutWidth() > DRAWER_MAX_WIDTH && !isWideEnabled())
    ) {
      return;
    }

    const touch = event.touches[0];
    if (!isEdgeSwipeStart(touch.clientX)) return;

    state = {
      startX: touch.clientX,
      startY: touch.clientY,
      currentX: touch.clientX,
      currentY: touch.clientY,
      possible: true,
      tracking: false,
    };
    if (!moveBound) {
      moveBound = true;
      document.addEventListener('touchmove', handleTouchMove, { passive: false, capture: true });
    }
  };

  function handleTouchMove(event: TouchEvent) {
    if (!state.possible || event.touches.length !== 1) return;

    const touch = event.touches[0];
    state.currentX = touch.clientX;
    state.currentY = touch.clientY;
    const evaluation = evaluateEdgeSwipe(state);

    if (evaluation.deltaX < 0 || Math.abs(evaluation.deltaY) > Math.max(24, evaluation.deltaX)) {
      reset();
      return;
    }

    if (evaluation.hasHorizontalIntent) {
      state.tracking = true;
      event.preventDefault();
    }
  }

  const handleTouchEnd = () => {
    if (!state.possible) return;
    const shouldNavigate = state.tracking && evaluateEdgeSwipe(state).shouldNavigate;
    reset();
    if (shouldNavigate) onBack();
  };

  document.addEventListener('touchstart', handleTouchStart, { passive: true, capture: true });
  document.addEventListener('touchend', handleTouchEnd, { passive: true, capture: true });
  document.addEventListener('touchcancel', reset, { passive: true, capture: true });

  return () => {
    document.removeEventListener('touchstart', handleTouchStart, true);
    unbindMove();
    document.removeEventListener('touchend', handleTouchEnd, true);
    document.removeEventListener('touchcancel', reset, true);
  };
}
