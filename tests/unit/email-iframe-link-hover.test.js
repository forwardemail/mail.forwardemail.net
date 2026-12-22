/**
 * Link hover relay in the email iframe runtime.
 *
 * The runtime posts `link-hover` when the pointer or keyboard focus reaches an
 * anchor and `link-hover-end` when it leaves, so the parent can show the full
 * destination in its status bar. As with the shrink-to-fit test, the shipped
 * script is evaluated in JSDOM rather than reimplemented.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { i18n } from '../../src/utils/i18n';
import { processQuotedContent } from '../../src/utils/quote-collapse.js';
import de from '../../src/locales/de.json';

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
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const posted = [];
  // The runtime addresses `parent`; give it one that records messages.
  Object.defineProperty(window, 'parent', {
    configurable: true,
    value: { postMessage: (msg) => posted.push(msg) },
  });
  window.eval(runtimeSource);
  openWindows.push(window);
  const hovers = () => posted.filter((m) => m.type === 'link-hover' || m.type === 'link-hover-end');
  return { window, posted, hovers };
}

const mouse = (window, type, target, relatedTarget = null) => {
  target.dispatchEvent(
    new window.MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget }),
  );
};

describe('email iframe link hover relay', () => {
  it('posts the href and visible text when the pointer enters an anchor, and an end on leave', () => {
    const { window, hovers } = boot(
      '<p>See <a id="l" href="https://evil.example/x">  https://paypal.com/login  </a> now</p>',
    );
    const link = window.document.getElementById('l');
    mouse(window, 'mouseover', link);
    expect(hovers()).toEqual([
      {
        type: 'link-hover',
        payload: { url: 'https://evil.example/x', text: 'https://paypal.com/login' },
      },
    ]);
    mouse(window, 'mouseout', link, window.document.body);
    expect(hovers().at(-1)).toEqual({ type: 'link-hover-end', payload: {} });
  });

  it('does not re-post while moving between children of the same anchor', () => {
    const { window, hovers } = boot(
      '<a id="l" href="https://example.org/"><b id="b">bold</b> <i id="i">it</i></a>',
    );
    const b = window.document.getElementById('b');
    const i = window.document.getElementById('i');
    mouse(window, 'mouseover', b);
    mouse(window, 'mouseout', b, i);
    mouse(window, 'mouseover', i);
    expect(hovers()).toHaveLength(1);
    expect(hovers()[0].type).toBe('link-hover');
  });

  it('ends the preview when the pointer moves onto non-link content', () => {
    const { window, hovers } = boot(
      '<a id="l" href="https://example.org/">x</a><p id="p">text</p>',
    );
    mouse(window, 'mouseover', window.document.getElementById('l'));
    mouse(window, 'mouseover', window.document.getElementById('p'));
    expect(hovers().map((m) => m.type)).toEqual(['link-hover', 'link-hover-end']);
  });

  it('relays keyboard focus the same way', () => {
    const { window, hovers } = boot('<a id="l" href="https://example.org/">x</a>');
    const link = window.document.getElementById('l');
    link.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
    link.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
    expect(hovers().map((m) => m.type)).toEqual(['link-hover', 'link-hover-end']);
  });

  it('ignores anchors without an href and caps the relayed text', () => {
    const { window, hovers } = boot(
      `<a id="n" name="anchor">no href</a><a id="l" href="https://example.org/">${'x'.repeat(500)}</a>`,
    );
    mouse(window, 'mouseover', window.document.getElementById('n'));
    expect(hovers()).toHaveLength(0);
    mouse(window, 'mouseover', window.document.getElementById('l'));
    expect(hovers()[0].payload.text).toHaveLength(200);
  });

  it('sends the link text with a click, cut to 200 characters, for links and image links', () => {
    const { window, posted } = boot(
      `<a id="t" href="https://evil.example/x">  https://paypal.com/login\n </a>` +
        `<a id="long" href="https://example.com/">${'x'.repeat(500)}</a>` +
        `<a id="img" href="https://example.com/i"><img id="pic" alt="logo"></a>`,
    );
    const clicks = () => posted.filter((m) => m.type === 'link').map((m) => m.payload);
    mouse(window, 'click', window.document.getElementById('t'));
    mouse(window, 'click', window.document.getElementById('long'));
    mouse(window, 'click', window.document.getElementById('pic'));
    expect(clicks()).toEqual([
      { url: 'https://evil.example/x', isMailto: false, text: 'https://paypal.com/login' },
      { url: 'https://example.com/', isMailto: false, text: 'x'.repeat(200) },
      { url: 'https://example.com/i', isMailto: false, text: '' },
    ]);
  });

  it('reports and intercepts the links of an image map', () => {
    const { window, posted, hovers } = boot(
      '<img usemap="#m"><map name="m"><area id="l" href="https://shop.example/x"></map>',
    );
    const area = window.document.getElementById('l');
    mouse(window, 'mouseover', area);
    expect(hovers()).toEqual([
      { type: 'link-hover', payload: { url: 'https://shop.example/x', text: '' } },
    ]);

    const click = new window.MouseEvent('click', { bubbles: true, cancelable: true });
    area.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(posted.filter((m) => m.type === 'link')).toEqual([
      { type: 'link', payload: { url: 'https://shop.example/x', isMailto: false, text: '' } },
    ]);
  });
});

describe('email iframe quote toggle', () => {
  afterEach(() => i18n.setLocale('en'));

  const labels = (html) => {
    const { window } = boot(html);
    const toggle = window.document.querySelector('.fe-quote-toggle');
    const label = toggle.querySelector('.fe-quote-label');
    const seen = [label.textContent];
    for (let i = 0; i < 2; i++) {
      mouse(window, 'click', toggle);
      seen.push(label.textContent);
    }
    return seen;
  };
  const quoted = '<p>Hi</p><blockquote type="cite">Before</blockquote>';

  it('keeps the interface language when clicked', async () => {
    await i18n.setLocale('de');
    const show = de.ui.utils.quoteCollapse.show;
    const hide = de.ui.utils.quoteCollapse.hide;
    expect(show).not.toBe('Show quoted text');
    expect(labels(processQuotedContent(quoted))).toEqual([show, hide, show]);
  });

  it('falls back to English for a body cached without the labels', () => {
    const html = processQuotedContent(quoted).replace(/ data-(?:show|hide)="[^"]*"/g, '');
    expect(labels(html)).toEqual(['Show quoted text', 'Hide quoted text', 'Show quoted text']);
  });
});
