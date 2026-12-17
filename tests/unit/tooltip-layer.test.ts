/**
 * The app's one tooltip (src/utils/tooltip-layer.ts): shown for the control
 * under the pointer or with the keyboard focus, beside it and inside the
 * window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTooltipLayer, placeTooltip } from '../../src/utils/tooltip-layer';

const win = { width: 1000, height: 700 };
const tip = { width: 100, height: 24 };

describe('where the tooltip goes', () => {
  it('sits on the side asked for, centred on the control', () => {
    const target = { left: 480, top: 300, right: 520, bottom: 340 };
    expect(placeTooltip(target, tip, 'top', win)).toEqual({ left: 450, top: 268, side: 'top' });
    expect(placeTooltip(target, tip, 'bottom', win)).toEqual({
      left: 450,
      top: 348,
      side: 'bottom',
    });
    expect(placeTooltip(target, tip, 'right', win)).toEqual({ left: 528, top: 308, side: 'right' });
    expect(placeTooltip(target, tip, 'left', win)).toEqual({ left: 372, top: 308, side: 'left' });
  });

  it('stays inside the window beside a control at its edge', () => {
    // the list's sidebar button, hard against the left of its pane
    const atLeft = { left: 4, top: 100, right: 44, bottom: 140 };
    expect(placeTooltip(atLeft, tip, 'bottom', win).left).toBe(8);
    const atRight = { left: 960, top: 100, right: 996, bottom: 140 };
    expect(placeTooltip(atRight, tip, 'bottom', win).left).toBe(892);
  });

  it('goes to the other side where the side asked for has no room', () => {
    const atTop = { left: 480, top: 6, right: 520, bottom: 40 };
    expect(placeTooltip(atTop, tip, 'top', win)).toMatchObject({ side: 'bottom', top: 48 });
    const atEdge = { left: 950, top: 300, right: 990, bottom: 340 };
    expect(placeTooltip(atEdge, tip, 'right', win)).toMatchObject({ side: 'left', left: 842 });
  });
});

describe('showing it', () => {
  let stop: () => void;
  let button: HTMLButtonElement;
  const layer = () => document.querySelector<HTMLElement>('.fe-tooltip-layer')!;
  const over = (el: Element) => el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));

  beforeEach(() => {
    vi.useFakeTimers();
    // (a pointer that can hover: on a touch screen no tooltip opens on a press)
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    button = document.createElement('button');
    button.setAttribute('data-tooltip', 'Hide sidebar');
    button.setAttribute('data-tooltip-position', 'bottom');
    document.body.append(button);
    stop = installTooltipLayer();
  });
  afterEach(() => {
    stop();
    button.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows the label of the control under the pointer after a moment, and hides when it leaves', () => {
    expect(layer().hidden).toBe(true);
    over(button);
    expect(layer().hidden).toBe(true);
    vi.advanceTimersByTime(300);
    expect(layer().hidden).toBe(false);
    expect(layer().textContent).toBe('Hide sidebar');
    expect(layer().getAttribute('aria-hidden')).toBe('true');

    button.dispatchEvent(
      new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
    );
    expect(layer().hidden).toBe(true);
  });

  it('follows a label that changes while it shows', async () => {
    over(button);
    vi.advanceTimersByTime(300);
    button.setAttribute('data-tooltip', 'Show sidebar');
    await vi.runAllTicks();
    await Promise.resolve();
    expect(layer().textContent).toBe('Show sidebar');
  });

  it('hides on a press, on Escape and when the page scrolls', () => {
    for (const hideWith of [
      () => button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })),
      () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      () => window.dispatchEvent(new Event('scroll')),
    ]) {
      over(button);
      vi.advanceTimersByTime(300);
      expect(layer().hidden).toBe(false);
      hideWith();
      expect(layer().hidden).toBe(true);
    }
  });

  it('leaves a control that opens its own tooltip to itself, and draws nothing without a label', () => {
    button.setAttribute('data-tooltip-open', '');
    over(button);
    vi.advanceTimersByTime(300);
    expect(layer().hidden).toBe(true);

    const plain = document.createElement('button');
    document.body.append(plain);
    over(plain);
    vi.advanceTimersByTime(300);
    expect(layer().hidden).toBe(true);
    plain.remove();
  });

  it('opens nothing for a press on a touch screen, which has no hover', () => {
    stop();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    stop = installTooltipLayer();
    over(button);
    vi.advanceTimersByTime(300);
    expect(layer().hidden).toBe(true);
  });

  it('is one element however often it is installed, and is gone when stopped', () => {
    installTooltipLayer();
    expect(document.querySelectorAll('.fe-tooltip-layer')).toHaveLength(1);
    stop();
    expect(document.querySelectorAll('.fe-tooltip-layer')).toHaveLength(0);
    expect(document.documentElement.hasAttribute('data-fe-tooltip-layer')).toBe(false);
  });
});
