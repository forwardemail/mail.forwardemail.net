/**
 * Page loads in the terminal document (src/cli/history.ts), against a real
 * TermDOM window: what a browser would load as a new page starts the app
 * over, other sites open in the system browser, and moves within the page
 * stay TermDOM's own.
 */
import { TermDOM } from '@b9g/termdom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installHistory } from '../../src/cli/history';
import { installLinks, safeFileName } from '../../src/cli/links';
import { openInBrowser } from '../../src/cli/open-url';

vi.mock('../../src/cli/open-url', () => ({ openInBrowser: vi.fn(() => true) }));

const quietTransport = () => ({
  cols: 80,
  rows: 24,
  colorDepth: 'rgb',
  interactive: false,
  sharesScreen: false,
  readable: new ReadableStream({}),
  writable: new WritableStream({}),
  resizes: new ReadableStream({}),
  ready: Promise.resolve(),
  closed: new Promise(() => {}),
  close() {},
});

function start(url = 'https://mail.forwardemail.net/mailbox') {
  const term = new TermDOM({
    html: '<!doctype html><html><body><a href="#top">top</a></body></html>',
    url,
    transport: quietTransport(),
  });
  const win = term.window;
  const reload = vi.fn();
  installHistory(win, { reload });
  return { win, reload };
}

describe('page loads', () => {
  beforeEach(() => vi.mocked(openInBrowser).mockClear());

  it('starts the app over for a new path on the same site', () => {
    const { win, reload } = start();
    win.location.href = '/login';
    win.location.assign('https://mail.forwardemail.net/mailbox?account=2');
    win.location.replace('/calendar');
    expect(reload.mock.calls).toEqual([
      ['https://mail.forwardemail.net/login'],
      ['https://mail.forwardemail.net/mailbox?account=2'],
      ['https://mail.forwardemail.net/calendar'],
    ]);
    expect(win.location.href).toBe('https://mail.forwardemail.net/mailbox');
  });

  it('starts the app over at the same URL on reload()', () => {
    const { win, reload } = start('https://mail.forwardemail.net/mailbox#inbox');
    win.location.reload();
    expect(reload.mock.calls).toEqual([['https://mail.forwardemail.net/mailbox#inbox']]);
  });

  it('opens another site in the system browser and stays on the page', () => {
    const { win, reload } = start();
    win.location.href = 'https://forwardemail.net/en/faq';
    expect(openInBrowser).toHaveBeenCalledWith('https://forwardemail.net/en/faq');
    expect(reload).not.toHaveBeenCalled();
    expect(win.location.href).toBe('https://mail.forwardemail.net/mailbox');
  });

  it('opens a clicked link to another site once, with or without a target', async () => {
    const { win, reload } = start();
    installLinks(win);
    for (const target of ['', ' target="_blank"']) {
      vi.mocked(openInBrowser).mockClear();
      win.document.body.innerHTML = `<a href="https://forwardemail.net/en/faq"${target}>FAQ</a>`;
      win.document.querySelector('a').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(vi.mocked(openInBrowser).mock.calls).toEqual([['https://forwardemail.net/en/faq']]);
    }
    expect(reload).not.toHaveBeenCalled();
    expect(win.location.href).toBe('https://mail.forwardemail.net/mailbox');
  });

  it('leaves pushState, replaceState, fragments and history moves to TermDOM', async () => {
    const { win, reload } = start();
    win.history.pushState({ view: 'settings' }, '', '/settings');
    win.history.replaceState({ view: 'settings', tab: 2 }, '', '/settings?tab=2');
    win.location.hash = 'labels';
    expect(win.location.href).toBe('https://mail.forwardemail.net/settings?tab=2#labels');

    const popped = new Promise((resolve) =>
      win.addEventListener('popstate', resolve, { once: true }),
    );
    win.history.back();
    await popped;
    expect(win.location.href).toBe('https://mail.forwardemail.net/settings?tab=2');
    expect(win.history.state).toEqual({ view: 'settings', tab: 2 });

    win.history.back();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(win.location.href).toBe('https://mail.forwardemail.net/mailbox');
    expect(reload).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();
  });
});

describe('the name a file is saved under', () => {
  it('fits what file systems allow and keeps its extension', () => {
    for (const stem of ['請求書'.repeat(35), 'a'.repeat(210), '😀'.repeat(100)]) {
      const name = safeFileName(`${stem}.pdf`);
      expect(Buffer.byteLength(name)).toBeLessThanOrEqual(245);
      expect(name).toMatch(/.\.pdf$/);
      expect(stem.startsWith(name.slice(0, -4))).toBe(true);
      expect(name.isWellFormed()).toBe(true);
    }
    expect(safeFileName('../請求書.tar.gz')).toBe('請求書.tar.gz');
    expect(safeFileName('..')).toBe('download');
  });
});
