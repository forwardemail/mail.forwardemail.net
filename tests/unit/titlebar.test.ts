import { describe, it, expect } from 'vitest';
import { get } from 'svelte/store';
import { TITLEBAR_ATTR, setOverlayTitleBar, titlebarOverlay } from '../../src/utils/titlebar';

describe('setOverlayTitleBar', () => {
  // The test environment is not the macOS desktop app. Anywhere else the
  // window keeps its standard frame, so nothing may claim an overlay title
  // bar: the layout would leave a gap for traffic lights that are not there.
  it('changes nothing outside the macOS desktop app', async () => {
    await setOverlayTitleBar(true);
    expect(get(titlebarOverlay)).toBe(false);
    expect(document.documentElement.hasAttribute(TITLEBAR_ATTR)).toBe(false);
  });
});
