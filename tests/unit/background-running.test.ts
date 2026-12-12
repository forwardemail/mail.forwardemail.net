import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  desktop: true,
  stored: new Map<string, string>(),
  startAtLogin: false,
  refuse: null as string | null,
  calls: [] as Array<{ cmd: string; args?: Record<string, unknown> }>,
}));

vi.mock('../../src/utils/platform.js', () => ({
  get isTauriDesktop() {
    return h.desktop;
  },
}));
vi.mock('../../src/utils/storage', () => ({
  Local: {
    get: (key: string) => h.stored.get(key) ?? null,
    set: (key: string, value: string) => h.stored.set(key, value),
  },
}));
// Stands in for the app shell: it keeps the start-at-login state the way
// the operating system does, and can be made to refuse a command.
vi.mock('../../src/utils/tauri-bridge.js', () => ({
  invoke: async (cmd: string, args?: Record<string, unknown>) => {
    h.calls.push({ cmd, args });
    if (h.refuse === cmd) throw new Error('refused');
    if (cmd === 'get_start_at_login') return h.startAtLogin;
    if (cmd === 'set_start_at_login') {
      h.startAtLogin = args?.enabled === true;
      return h.startAtLogin;
    }
    return null;
  },
}));

import {
  applyCloseToTray,
  closeToTrayEnabled,
  getStartAtLogin,
  setCloseToTray,
  setStartAtLogin,
} from '../../src/utils/background-running';

beforeEach(() => {
  h.desktop = true;
  h.stored.clear();
  h.startAtLogin = false;
  h.refuse = null;
  h.calls = [];
});

describe('keeping the app running in the background', () => {
  it('quits on close until the user says otherwise', async () => {
    expect(closeToTrayEnabled()).toBe(false);
    await applyCloseToTray();
    expect(h.calls).toEqual([{ cmd: 'set_close_to_tray', args: { enabled: false } }]);
  });

  it('remembers the choice and tells the shell again at the next launch', async () => {
    await setCloseToTray(true);
    expect(closeToTrayEnabled()).toBe(true);
    h.calls = [];
    // (a new launch: the shell starts with the window closing the app)
    await applyCloseToTray();
    expect(h.calls).toEqual([{ cmd: 'set_close_to_tray', args: { enabled: true } }]);
    await setCloseToTray(false);
    expect(closeToTrayEnabled()).toBe(false);
  });

  it('does not remember a choice the shell refused', async () => {
    h.refuse = 'set_close_to_tray';
    await expect(setCloseToTray(true)).rejects.toThrow('refused');
    expect(closeToTrayEnabled()).toBe(false);
  });

  it('reads and changes starting at sign-in through the system', async () => {
    expect(await getStartAtLogin()).toBe(false);
    expect(await setStartAtLogin(true)).toBe(true);
    expect(await getStartAtLogin()).toBe(true);
    expect(await setStartAtLogin(false)).toBe(false);
  });

  it('has no answer about sign-in when the system cannot be asked', async () => {
    h.refuse = 'get_start_at_login';
    expect(await getStartAtLogin()).toBeNull();
  });

  it('does nothing outside the desktop app', async () => {
    h.desktop = false;
    await applyCloseToTray();
    await setCloseToTray(true);
    expect(await getStartAtLogin()).toBeNull();
    expect(h.calls).toEqual([]);
    expect(closeToTrayEnabled()).toBe(false);
  });
});
