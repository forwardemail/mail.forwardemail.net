/**
 * index.html paints a lock cover before any bundle runs when App Lock will be
 * due at boot. It exists because every route component mounts before the real
 * lock screen, so the shell showed for a moment on a locked cold start. The
 * page is parsed here the way a browser does it, scripts running where they
 * stand, with the storage facts they read seeded first.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';

const html = readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');

const LOCKED = {
  webmail_lock_prefs: JSON.stringify({ enabled: true, pinLength: 6 }),
  webmail_crypto_vault: JSON.stringify({ encryptedDek: 'x', nonce: 'y' }),
};

let dom: JSDOM | null = null;

const load = (local: Record<string, string> = {}, session: Record<string, string> = {}) => {
  const errors: unknown[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'https://mail.example.com/mailbox',
    virtualConsole,
    beforeParse(window) {
      for (const [key, value] of Object.entries(local)) window.localStorage.setItem(key, value);
      for (const [key, value] of Object.entries(session)) window.sessionStorage.setItem(key, value);
    },
  });
  const { document } = dom.window;
  return {
    errors,
    root: document.documentElement,
    overlay: document.getElementById('app-lock-overlay') as HTMLElement,
    cover: document.getElementById('app-lock-boot') as HTMLElement,
  };
};

afterEach(() => {
  dom?.window.close();
  dom = null;
});

describe('index.html lock cover', () => {
  it('ships hidden so an unlocked app never sees it', () => {
    const { cover, overlay } = load();
    expect(cover.style.display).toBe('none');
    expect(overlay.style.display).toBe('');
  });

  it('paints the cover on a locked cold start, before any bundle', () => {
    const { cover, overlay, root } = load(LOCKED);
    expect(overlay.style.display).toBe('block');
    expect(overlay.style.position).toBe('fixed');
    expect(overlay.style.zIndex).toBe('99999');
    // body#rl-app is visibility:hidden until boot; the cover must opt out.
    expect(overlay.style.visibility).toBe('visible');
    expect(cover.style.display).toBe('flex');
    expect(root.classList.contains('app-lock-boot')).toBe(true);
  });

  it('follows the stored theme', () => {
    // The dark canvas from fe-tokens.css (--fe-n-100), so the cover does not
    // flash a different shade than the app that replaces it.
    const { overlay } = load({ ...LOCKED, webmail_theme: 'dark' });
    expect(overlay.style.backgroundColor).toBe('rgb(24, 34, 56)');
  });

  it('stays hidden when the lock is off', () => {
    const { cover } = load({
      ...LOCKED,
      webmail_lock_prefs: JSON.stringify({ enabled: false }),
    });
    expect(cover.style.display).toBe('none');
  });

  it('stays hidden when the lock is on but no vault exists', () => {
    const { cover } = load({ webmail_lock_prefs: LOCKED.webmail_lock_prefs });
    expect(cover.style.display).toBe('none');
  });

  it('stays hidden on a same-tab reload that was already unlocked', () => {
    // bootstrap restores the key from the session stash on this path and
    // never shows the lock screen, so a cover here would flash for nothing.
    const { cover } = load(LOCKED, { webmail_lock_session_unlocked: '1' });
    expect(cover.style.display).toBe('none');
  });

  it('survives corrupt storage without throwing', () => {
    const { cover, errors } = load({ webmail_lock_prefs: '{not json' });
    expect(errors).toEqual([]);
    expect(cover.style.display).toBe('none');
  });
});
