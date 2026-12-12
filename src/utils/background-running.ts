import { Local } from './storage';
import { isTauriDesktop } from './platform.js';
import { invoke } from './tauri-bridge.js';

/**
 * Keeping the desktop app running without its window: closing the window
 * to the tray, and starting with the computer. Both are for mail that
 * should keep arriving, and scheduled messages that should still go out,
 * while the window is out of the way.
 */

const CLOSE_TO_TRAY_KEY = 'close_to_tray';

export const backgroundRunningSupported = (): boolean => Boolean(isTauriDesktop);

export const closeToTrayEnabled = (): boolean => Local.get(CLOSE_TO_TRAY_KEY) === 'true';

/** Tell the app shell what closing the window should do. It forgets between launches. */
export async function applyCloseToTray(): Promise<void> {
  if (!backgroundRunningSupported()) return;
  await invoke('set_close_to_tray', { enabled: closeToTrayEnabled() });
}

export async function setCloseToTray(enabled: boolean): Promise<void> {
  if (!backgroundRunningSupported()) return;
  // The shell first: a choice it refused must not be remembered as made.
  await invoke('set_close_to_tray', { enabled });
  Local.set(CLOSE_TO_TRAY_KEY, enabled ? 'true' : 'false');
}

/** Whether the system is set to start the app at sign-in. Null when it cannot say. */
export async function getStartAtLogin(): Promise<boolean | null> {
  if (!backgroundRunningSupported()) return null;
  try {
    const answer = await invoke('get_start_at_login');
    return typeof answer === 'boolean' ? answer : null;
  } catch {
    return null;
  }
}

/** Turn starting at sign-in on or off. Resolves with what the system now has. */
export async function setStartAtLogin(enabled: boolean): Promise<boolean> {
  const answer = await invoke('set_start_at_login', { enabled });
  if (typeof answer !== 'boolean') throw new Error('The system did not confirm the change');
  return answer;
}
