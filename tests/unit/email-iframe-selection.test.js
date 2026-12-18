/**
 * Selection relay in the email iframe runtime: text selected in an email is
 * posted to the reader, which offers "Add as task" beside it. The shipped
 * script is evaluated in JSDOM rather than reimplemented.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let runtimeSource;
const openWindows = [];

beforeAll(() => {
  runtimeSource = readFileSync(path.join(projectRoot, 'public/email-iframe.js'), 'utf8');
});

afterEach(() => {
  vi.useRealTimers();
  while (openWindows.length) openWindows.pop().close();
});

function boot(html) {
  const dom = new JSDOM(`<!DOCTYPE html><html data-fe-token="tok-1"><body>${html}</body></html>`, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const posted = [];
  Object.defineProperty(window, 'parent', {
    configurable: true,
    value: { postMessage: (msg) => posted.push(msg) },
  });
  // JSDOM does no layout: a range has no box of its own.
  window.Range.prototype.getBoundingClientRect = () => ({
    top: 40,
    left: 12,
    width: 120,
    height: 16,
  });
  window.eval(runtimeSource);
  openWindows.push(window);
  const selections = () => posted.filter((m) => m.type === 'selection');
  return { window, selections };
}

const select = (window, node) => {
  const range = window.document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
};

const mouseUp = async (window) => {
  window.document.body.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 5));
};

describe('email iframe selection relay', () => {
  it('posts the selected words, tidied, with their box and the document token', async () => {
    const { window, selections } = boot(
      '<p id="p">Please   send the\n signed contract by Friday.</p>',
    );
    select(window, window.document.getElementById('p'));
    await mouseUp(window);
    expect(selections()).toEqual([
      {
        type: 'selection',
        payload: {
          token: 'tok-1',
          text: 'Please send the signed contract by Friday.',
          rect: { top: 40, left: 12, width: 120, height: 16 },
        },
      },
    ]);
  });

  it('says once that the selection was cleared, and nothing for a click with none', async () => {
    const { window, selections } = boot('<p id="p">Book the venue for the offsite</p>');
    await mouseUp(window);
    expect(selections()).toEqual([]);
    select(window, window.document.getElementById('p'));
    await mouseUp(window);
    window.getSelection().removeAllRanges();
    await mouseUp(window);
    await mouseUp(window);
    expect(selections().map((m) => m.payload.text)).toEqual(['Book the venue for the offsite', '']);
    expect(selections()[1].payload.rect).toBeNull();
  });

  it('caps a long selection and ignores one of a letter or two', async () => {
    const long = 'word '.repeat(300);
    const { window, selections } = boot(`<p id="long">${long}</p><p id="short">ok</p>`);
    select(window, window.document.getElementById('short'));
    await mouseUp(window);
    expect(selections()).toEqual([]);
    select(window, window.document.getElementById('long'));
    await mouseUp(window);
    expect(selections()[0].payload.text).toHaveLength(500);
  });
});
