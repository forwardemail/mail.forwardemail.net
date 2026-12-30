import { get, writable } from 'svelte/store';
import { Local } from './storage';

/**
 * Text size of the message being read. Scales the whole email (text and
 * pictures together, as a browser's zoom does) and is remembered on this
 * device. The app's own text is not changed.
 */

export const ZOOM_STEPS = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;
const KEY = 'reader_zoom';

const nearestStep = (value: unknown): number => {
  const wanted = Number(value);
  if (!Number.isFinite(wanted) || wanted <= 0) return 1;
  return ZOOM_STEPS.reduce((best, step) =>
    Math.abs(step - wanted) < Math.abs(best - wanted) ? step : best,
  );
};

export const readerZoom = writable<number>(nearestStep(Local.get(KEY) ?? 1));

const set = (value: number): number => {
  const next = nearestStep(value);
  readerZoom.set(next);
  Local.set(KEY, String(next));
  return next;
};

/** One step larger (1) or smaller (-1); stays put at either end. */
export function stepReaderZoom(direction: 1 | -1): number {
  const at = ZOOM_STEPS.indexOf(nearestStep(get(readerZoom)) as (typeof ZOOM_STEPS)[number]);
  const next = Math.min(Math.max(at + direction, 0), ZOOM_STEPS.length - 1);
  return set(ZOOM_STEPS[next]);
}

/** The size chosen in Settings > Appearance: the nearest step to it. */
export const setReaderZoom = (zoom: number): number => set(zoom);

export const resetReaderZoom = (): number => set(1);

export const zoomLabel = (zoom: number): string => `${Math.round(zoom * 100)}%`;
