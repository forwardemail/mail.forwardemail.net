import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

// The email frame passes key presses on to the app, so its shortcuts work
// after a click in the email (public/email-iframe.js). A field in the email
// keeps the presses that are its own: Ctrl+Z there undoes the typing, and
// used to undo the last archive or delete instead.

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let runtimeSource;
const openWindows = [];

beforeAll(() => {
  runtimeSource = readFileSync(path.join(projectRoot, 'public/email-iframe.js'), 'utf8');
});

afterEach(() => {
  while (openWindows.length) openWindows.pop().close();
});

function boot() {
  const dom = new JSDOM(
    `<!DOCTYPE html><html data-fe-token="t1"><body><div class="fe-email-content">
      <p>Tell us how we did</p>
      <form><input name="comment"><textarea name="more"></textarea></form>
    </div></body></html>`,
    { runScripts: 'outside-only', pretendToBeVisual: true },
  );
  const { window } = dom;
  const posted = [];
  const parent = { postMessage: (msg) => posted.push(msg) };
  Object.defineProperty(window, 'parent', { configurable: true, value: parent });
  window.eval(runtimeSource);
  openWindows.push(window);
  window.dispatchEvent(
    new window.MessageEvent('message', {
      data: { type: 'shortcuts', keys: ['ctrl+z', 'ctrl+p', 'e'], notInFields: ['ctrl+z'] },
      source: parent,
    }),
  );
  const press = (target, init) => {
    const event = new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };
  const relayed = () => posted.filter((m) => m.type === 'key').map((m) => m.payload);
  return { window, press, relayed };
}

describe('key presses in an email', () => {
  it('leaves Ctrl+Z to a field of the email', () => {
    const { window, press, relayed } = boot();
    const input = window.document.querySelector('input');
    const textarea = window.document.querySelector('textarea');

    const inInput = press(input, { key: 'z', ctrlKey: true });
    const inTextarea = press(textarea, { key: 'z', metaKey: true });

    expect(relayed()).toEqual([]);
    expect(inInput.defaultPrevented).toBe(false);
    expect(inTextarea.defaultPrevented).toBe(false);
  });

  it('passes Ctrl+Z on to the app from the rest of the email', () => {
    const { window, press, relayed } = boot();
    const event = press(window.document.querySelector('p'), { key: 'z', ctrlKey: true });

    expect(relayed()).toEqual([expect.objectContaining({ key: 'z', ctrlKey: true })]);
    expect(event.defaultPrevented).toBe(true);
  });

  it('still passes on the app’s other shortcuts from a field', () => {
    // Ctrl+P prints the message wherever the caret is
    const { window, press, relayed } = boot();
    press(window.document.querySelector('input'), { key: 'p', ctrlKey: true });
    expect(relayed()).toEqual([expect.objectContaining({ key: 'p', ctrlKey: true })]);
  });

  it('keeps plain typing in a field to the field', () => {
    const { window, press, relayed } = boot();
    press(window.document.querySelector('input'), { key: 'e' });
    expect(relayed()).toEqual([]);
  });
});
