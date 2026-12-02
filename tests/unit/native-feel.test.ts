import { describe, it, expect, beforeEach } from 'vitest';
import {
  INACTIVE_ATTR,
  setWindowInactive,
  shouldKeepDefaultContextMenu,
} from '../../src/utils/native-feel';

const selectionOver = (node: Node | null) => ({
  isCollapsed: node === null,
  containsNode: (target: Node) => node !== null && (node === target || node.contains(target)),
});

describe('shouldKeepDefaultContextMenu', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <aside><button id="folder"><svg id="icon"></svg>Inbox</button></aside>
      <input id="search" />
      <div contenteditable="true"><p id="draft">Hello</p></div>
      <div contenteditable="false"><span id="locked">Locked</span></div>
      <article id="reader"><p id="para">Body text</p></article>
    `;
  });

  const el = (id: string) => document.getElementById(id);

  it('suppresses the browser menu on chrome with nothing selected', () => {
    expect(shouldKeepDefaultContextMenu(el('folder'), selectionOver(null))).toBe(false);
    expect(shouldKeepDefaultContextMenu(el('icon'), selectionOver(null))).toBe(false);
    expect(shouldKeepDefaultContextMenu(el('para'), selectionOver(null))).toBe(false);
  });

  it('keeps it in fields and editors so spelling and paste still work', () => {
    expect(shouldKeepDefaultContextMenu(el('search'), selectionOver(null))).toBe(true);
    expect(shouldKeepDefaultContextMenu(el('draft'), selectionOver(null))).toBe(true);
  });

  it('does not treat contenteditable="false" as an editor', () => {
    expect(shouldKeepDefaultContextMenu(el('locked'), selectionOver(null))).toBe(false);
  });

  it('keeps it when the click lands on selected text', () => {
    expect(shouldKeepDefaultContextMenu(el('para'), selectionOver(el('reader')))).toBe(true);
  });

  it('suppresses it when text is selected somewhere else', () => {
    expect(shouldKeepDefaultContextMenu(el('folder'), selectionOver(el('reader')))).toBe(false);
  });

  it('ignores targets that are not elements', () => {
    expect(shouldKeepDefaultContextMenu(null, selectionOver(null))).toBe(false);
    expect(shouldKeepDefaultContextMenu(document, selectionOver(null))).toBe(false);
  });
});

describe('setWindowInactive', () => {
  it('toggles the attribute the stylesheet keys on', () => {
    const root = document.createElement('html');
    setWindowInactive(true, root);
    expect(root.hasAttribute(INACTIVE_ATTR)).toBe(true);
    setWindowInactive(false, root);
    expect(root.hasAttribute(INACTIVE_ATTR)).toBe(false);
  });
});
