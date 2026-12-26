/**
 * The stops of the tour and where its card goes. Kept free of stores so the
 * rules can be tested on their own.
 */
export interface TourStop {
  /** Names its text: firstRun.stops.<id>. */
  id: string;
  /** The first of these that is on screen is pointed at. */
  targets: string[];
  /** Shown without a spotlight when none of them is there. */
  always?: boolean;
}

// Last: it is optional, and off until the user turns it on. Its button is on
// screen only then; before that it is in Settings.
const AI_STOP: TourStop = {
  id: 'ai',
  targets: ['.fe-ai-launcher', '.fe-app-switcher [data-section="settings"]'],
  always: true,
};

const DESKTOP_STOPS: TourStop[] = [
  { id: 'compose', targets: ['[data-testid="compose-button"]'] },
  { id: 'folders', targets: ['[data-testid="folder-list"]'] },
  { id: 'search', targets: ['.fe-search-field'] },
  { id: 'act', targets: ['.fe-reader-actions'] },
  { id: 'open', targets: ['[data-conversation-row]'] },
  { id: 'apps', targets: ['.fe-app-switcher', '[data-testid="app-rail"]'] },
  { id: 'accounts', targets: ['[data-testid="account-rail"]'] },
  AI_STOP,
];

const PHONE_STOPS: TourStop[] = [
  { id: 'tabs', targets: ['.fe-mobile-tabbar'] },
  { id: 'menu', targets: ['[data-tour="menu"]'] },
  { id: 'openTouch', targets: ['[data-conversation-row]'] },
  AI_STOP,
];

/** On screen: drawn, with a size, and not scrolled or slid out of the window. */
export const isOnScreen = (element: Element): boolean => {
  const box = element.getBoundingClientRect();
  return (
    box.width > 0 &&
    box.height > 0 &&
    box.right > 0 &&
    box.bottom > 0 &&
    box.left < window.innerWidth &&
    box.top < window.innerHeight
  );
};

export const findTarget = (stop: TourStop): Element | null => {
  for (const selector of stop.targets) {
    const found = [...document.querySelectorAll(selector)].find(isOnScreen);
    if (found) return found;
  }
  return null;
};

/**
 * The stops that can be shown now. What a message can do is shown on an open
 * message, or else on the list.
 */
export function tourStops(phone: boolean, shown: (stop: TourStop) => boolean): TourStop[] {
  const stops = (phone ? PHONE_STOPS : DESKTOP_STOPS).filter((stop) => stop.always || shown(stop));
  return stops.some((stop) => stop.id === 'act')
    ? stops.filter((stop) => stop.id !== 'open')
    : stops;
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

const GAP = 12;

/** Beside the target where there is room: right, left, below, above, or over it. */
export function placeCard(
  target: Box,
  card: { width: number; height: number },
  view: { width: number; height: number },
): { left: number; top: number } {
  const clamp = (value: number, size: number, room: number) =>
    Math.max(GAP, Math.min(value, room - size - GAP));
  const top = clamp(target.top, card.height, view.height);
  const left = clamp(target.left, card.width, view.width);
  const right = target.left + target.width + GAP;
  const below = target.top + target.height + GAP;
  if (right + card.width + GAP <= view.width) return { left: right, top };
  if (target.left - GAP - card.width >= GAP) return { left: target.left - GAP - card.width, top };
  if (below + card.height + GAP <= view.height) return { left, top: below };
  if (target.top - GAP - card.height >= GAP) return { left, top: target.top - GAP - card.height };
  return {
    left: clamp((view.width - card.width) / 2, card.width, view.width),
    top: view.height - card.height - GAP * 2,
  };
}
