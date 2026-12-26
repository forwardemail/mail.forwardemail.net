import { describe, expect, it } from 'vitest';
import { placeCard, tourStops } from '../../src/utils/tour';

describe('the stops', () => {
  const ids = (phone: boolean, missing: string[] = []) =>
    tourStops(phone, (stop) => !missing.includes(stop.id)).map((stop) => stop.id);

  it('explains acting on the open message, or on the list when none is open', () => {
    expect(ids(false)).toEqual(['compose', 'folders', 'search', 'act', 'apps', 'accounts', 'ai']);
    expect(ids(false, ['act'])).toContain('open');
  });

  it('leaves out what is not on the screen', () => {
    expect(ids(false, ['act', 'open', 'accounts'])).toEqual([
      'compose',
      'folders',
      'search',
      'apps',
      'ai',
    ]);
    expect(ids(true, ['openTouch'])).toEqual(['tabs', 'menu', 'ai']);
  });

  it('ends with the assistant, whose button is not there until it is turned on', () => {
    expect(ids(false, ['ai']).at(-1)).toBe('ai');
    expect(ids(true, ['ai']).at(-1)).toBe('ai');
  });
});

describe('the card', () => {
  const card = { width: 320, height: 160 };
  const view = { width: 1280, height: 800 };
  const covers = (
    a: { left: number; top: number; width: number; height: number },
    b: { left: number; top: number },
  ) =>
    b.left < a.left + a.width &&
    b.left + card.width > a.left &&
    b.top < a.top + a.height &&
    b.top + card.height > a.top;

  it.each([
    ['a button at the top left', { left: 60, top: 10, width: 200, height: 40 }],
    ['the rail at the right edge', { left: 1230, top: 0, width: 50, height: 800 }],
    ['a wide bar at the top', { left: 0, top: 0, width: 1280, height: 50 }],
    ['a wide bar at the bottom', { left: 0, top: 750, width: 1280, height: 50 }],
    ['something in the bottom corner', { left: 1000, top: 700, width: 270, height: 90 }],
  ])('does not cover %s and stays on the screen', (_name, target) => {
    const place = placeCard(target, card, view);
    expect(covers(target, place)).toBe(false);
    expect(place.left).toBeGreaterThanOrEqual(0);
    expect(place.top).toBeGreaterThanOrEqual(0);
    expect(place.left + card.width).toBeLessThanOrEqual(view.width);
    expect(place.top + card.height).toBeLessThanOrEqual(view.height);
  });

  it('stays on the screen when the target fills it', () => {
    const place = placeCard({ left: 0, top: 0, ...view }, card, view);
    expect(place.top + card.height).toBeLessThanOrEqual(view.height);
  });
});
