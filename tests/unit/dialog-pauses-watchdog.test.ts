/**
 * print() stops the page's scripts until its dialog is closed. The desktop
 * watchdog has to be told first, or it reloads the page under it.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const calls: string[] = [];
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string) => {
    calls.push(command);
  },
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(), emit: vi.fn() }));

import { printMessage } from '../../src/utils/print-message';

const app = window as unknown as { __TAURI_INTERNALS__?: unknown };

beforeEach(() => {
  calls.length = 0;
  app.__TAURI_INTERNALS__ = {};
});
afterEach(() => {
  delete app.__TAURI_INTERNALS__;
  document.body.innerHTML = '';
});

it('before the print dialog, and not in a browser', async () => {
  // (no picture ever loads here, and the page waits a while for its own)
  vi.useFakeTimers();
  const print = async () => {
    const printed = printMessage({ subject: 'Hi', text: 'Hi', plainText: true }, { useTab: false });
    await vi.runAllTimersAsync();
    await printed;
  };
  const append = document.body.append.bind(document.body);
  const spy = vi.spyOn(document.body, 'append').mockImplementation((...nodes) => {
    append(...nodes);
    const frame = nodes[0] as HTMLIFrameElement;
    frame.contentWindow!.focus = () => {};
    frame.contentWindow!.print = () => calls.push('print');
  });
  await print();
  expect(calls).toEqual(['renderer_watchdog_pause', 'print']);

  calls.length = 0;
  delete app.__TAURI_INTERNALS__;
  await print();
  expect(calls).toEqual(['print']);
  spy.mockRestore();
  vi.useRealTimers();
});
