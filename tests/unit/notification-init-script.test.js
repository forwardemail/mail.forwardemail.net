/**
 * Runs the script the notification plugin injects into every page. On Android
 * Tauri can refuse its first call (the web view's address is still
 * about:blank), and the unhandled rejection covered the app with the fatal
 * error screen.
 */
import { readFileSync } from 'node:fs';

const script = readFileSync(
  'src-tauri/plugins/tauri-plugin-notification/src/init-iife.js',
  'utf8',
).replace('__TEMPLATE_windows__', 'false');

async function run(invoke) {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  const page = { __TAURI_INTERNALS__: { invoke } };
  new Function('window', script)(page);
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.off('unhandledRejection', unhandled);
  return { page, unhandled };
}

describe('the notification plugin in the page', () => {
  it('leaves the permission to be asked for again when the first call is refused', async () => {
    const { page, unhandled } = await run(() => Promise.reject(new Error('not allowed')));
    expect(unhandled).not.toHaveBeenCalled();
    expect(page.Notification.permission).toBe('default');
  });

  it('takes over the permission the system reports', async () => {
    expect((await run(async () => true)).page.Notification.permission).toBe('granted');
    expect((await run(async () => false)).page.Notification.permission).toBe('denied');
    expect((await run(async () => null)).page.Notification.permission).toBe('default');
  });
});
