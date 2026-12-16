/**
 * Asks the user whether the mail engine may connect to one server on this
 * computer or the local network (background.ts, askAboutLocal). The page is
 * the extension's own: nothing a web page writes can press its buttons.
 */
import { browser } from 'wxt/browser';

const asked = new URLSearchParams(window.location.search);
const host = asked.get('host') || '';
const port = asked.get('port') || '';
// Shown as text, never as markup.
document.getElementById('server')!.textContent = host.includes(':')
  ? `[${host}]:${port}`
  : `${host}:${port}`;
document.getElementById('asked')!.textContent = `Asked for by ${asked.get('origin') || 'a page'}.`;

const answer = (allowLocal: boolean) => void browser.runtime.sendMessage({ allowLocal });
document.getElementById('allow')!.addEventListener('click', () => answer(true));
document.getElementById('deny')!.addEventListener('click', () => answer(false));
