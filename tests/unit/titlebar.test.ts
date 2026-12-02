import { describe, it, expect, beforeEach } from 'vitest';
import { get } from 'svelte/store';
import {
  TITLEBAR_ATTR,
  TITLEBAR_STRIP_PX,
  isWindowDragTarget,
  setOverlayTitleBar,
  titlebarOverlay,
} from '../../src/utils/titlebar';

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

// With no title bar, a press in the strip where it used to be moves the
// window. That has to hold on screens with no header of their own (sign-in,
// the lock screen) without stealing presses meant for a control.
describe('isWindowDragTarget', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <main id="login"><h1 id="heading">Sign in</h1></main>
      <header id="header" data-tauri-drag-region><span id="title">Calendar</span></header>
      <button id="back"><svg id="icon"></svg></button>
      <input id="search" />
      <div role="tab" id="tab">Inbox</div>
      <div contenteditable="true"><p id="draft">Hello</p></div>
    `;
  });

  const el = (id: string) => document.getElementById(id);
  const inStrip = TITLEBAR_STRIP_PX - 1;

  it('drags from bare page content inside the strip', () => {
    expect(isWindowDragTarget(el('login'), inStrip)).toBe(true);
    expect(isWindowDragTarget(el('heading'), 0)).toBe(true);
  });

  it('leaves the page alone below the strip', () => {
    expect(isWindowDragTarget(el('login'), TITLEBAR_STRIP_PX + 1)).toBe(false);
  });

  it('never takes a press on a control, or on something inside one', () => {
    for (const id of ['back', 'icon', 'search', 'tab', 'draft']) {
      expect(isWindowDragTarget(el(id), inStrip), id).toBe(false);
    }
  });

  it('leaves marked drag regions to Tauri, which also zooms on double-click', () => {
    expect(isWindowDragTarget(el('header'), inStrip)).toBe(false);
    expect(isWindowDragTarget(el('title'), inStrip)).toBe(false);
  });

  it('ignores targets that are not elements', () => {
    expect(isWindowDragTarget(null, inStrip)).toBe(false);
    expect(isWindowDragTarget(document, inStrip)).toBe(false);
  });
});
