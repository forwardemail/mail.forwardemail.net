import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

// Find in message, the half that runs inside the email frame
// (public/email-iframe.js): it marks the matches and says how many there are.

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let runtimeSource;
const openWindows = [];

beforeAll(() => {
  runtimeSource = readFileSync(path.join(projectRoot, 'public/email-iframe.js'), 'utf8');
});

afterEach(() => {
  while (openWindows.length) openWindows.pop().close();
});

function boot(html) {
  const dom = new JSDOM(
    `<!DOCTYPE html><html data-fe-token="t1"><body><div class="fe-email-content">${html}</div></body></html>`,
    { runScripts: 'outside-only', pretendToBeVisual: true },
  );
  const { window } = dom;
  const posted = [];
  const parent = { postMessage: (msg) => posted.push(msg) };
  Object.defineProperty(window, 'parent', { configurable: true, value: parent });
  window.eval(runtimeSource);
  openWindows.push(window);
  const find = (query, current = -1, source = parent) => {
    window.dispatchEvent(
      new window.MessageEvent('message', { data: { type: 'find', query, current }, source }),
    );
    return posted.filter((m) => m.type === 'find-result').pop()?.payload;
  };
  const marks = () => [...window.document.querySelectorAll('mark[data-fe-find]')];
  return { window, find, marks };
}

const INVOICE = `
  <p>Hi Sam, your <b>Invoice</b> 2291 is attached.</p>
  <p>Pay the invoice by Friday. Invoices over 30 days late carry a fee.</p>
  <style>.invoice { color: red }</style>
  <div style="display:none">invoice preview text</div>`;

describe('find in message, inside the email frame', () => {
  it('marks every match whatever its case and says how many there are', () => {
    const { find, marks } = boot(INVOICE);
    const answer = find('invoice');
    expect(answer).toMatchObject({ token: 't1', query: 'invoice', count: 3, current: -1 });
    expect(marks().map((m) => m.textContent)).toEqual(['Invoice', 'invoice', 'Invoice']);
  });

  it('does not count text the reader cannot see', () => {
    const { find, window } = boot(INVOICE);
    expect(find('preview').count).toBe(0);
    expect(find('color').count).toBe(0);
    expect(window.document.querySelector('.fe-email-content style').textContent).toBe(
      '.invoice { color: red }',
    );
  });

  it('shows which match is the current one, and moves it without marking again', () => {
    const { find, marks } = boot(INVOICE);
    find('invoice', 0);
    const first = marks();
    expect(first.map((m) => m.getAttribute('data-fe-find'))).toEqual(['current', '', '']);
    const answer = find('invoice', 2);
    expect(answer.current).toBe(2);
    expect(typeof answer.top).toBe('number');
    expect(marks().map((m) => m.getAttribute('data-fe-find'))).toEqual(['', '', 'current']);
    // The same elements: nothing was rebuilt for a move.
    expect(marks()[0]).toBe(first[0]);
  });

  it('finds a match more than once in the same run of text', () => {
    const { find } = boot('<p>ab ab ab, and ABAB</p>');
    expect(find('ab').count).toBe(5);
  });

  it('puts the email back as it was when the search is cleared', () => {
    const { find, marks, window } = boot(INVOICE);
    const before = window.document.querySelector('.fe-email-content').innerHTML;
    find('invoice', 1);
    expect(find('').count).toBe(0);
    expect(marks()).toEqual([]);
    expect(window.document.querySelector('.fe-email-content').innerHTML).toBe(before);
    // One text node again, not the pieces the marks left.
    expect(window.document.querySelectorAll('p')[1].childNodes.length).toBe(1);
  });

  it('replaces the marks when the text searched for changes', () => {
    const { find, marks } = boot(INVOICE);
    find('invoice');
    expect(find('Friday').count).toBe(1);
    expect(marks().map((m) => m.textContent)).toEqual(['Friday']);
  });

  it('takes text with markup characters as text', () => {
    const { find, marks } = boot('<p>Use &lt;b&gt; for bold, e.g. a.b or a*b</p>');
    expect(find('<b>').count).toBe(1);
    expect(find('a.b').count).toBe(1);
    expect(marks()[0].innerHTML).toBe('a.b');
  });

  it('ignores a request that does not come from the app', () => {
    const { find, marks } = boot(INVOICE);
    expect(find('invoice', -1, { postMessage() {} })).toBeUndefined();
    expect(marks()).toEqual([]);
  });
});
