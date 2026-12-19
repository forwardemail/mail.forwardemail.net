import { i18n } from './i18n';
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

/**
 * On unless the user turned it off: the desktop app has always hidden its
 * window on close, and people rely on mail still arriving after that.
 */
export const closeToTrayEnabled = (): boolean => Local.get(CLOSE_TO_TRAY_KEY) !== 'false';

export function setCloseToTray(enabled: boolean): void {
  if (!backgroundRunningSupported()) return;
  Local.set(CLOSE_TO_TRAY_KEY, enabled ? 'true' : 'false');
}

/**
 * What closing the main window does. Quitting goes the way Quit in the
 * menu does, so a message still inside its undo time is sent first.
 */
export const closeAction = (): 'hide' | 'quit' => (closeToTrayEnabled() ? 'hide' : 'quit');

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
  if (typeof answer !== 'boolean') throw new Error(i18n.t('ui.utils.system.notConfirmed'));
  return answer;
}
