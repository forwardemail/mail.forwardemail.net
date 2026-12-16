/**
 * Tooltip text that names a button's keyboard shortcut: "Archive (E)", or
 * "Archive" when Settings > Keyboard shortcuts > "Show keyboard shortcuts in
 * tooltips" is off or the action has no key.
 *
 * The key comes from the shortcut manager, so a rebound shortcut shows its new
 * key and a Mac shows ⌘ where other systems show Ctrl. Use it as
 * `data-tooltip={$withShortcut('Archive', 'archive')}`.
 */

import { derived, readable } from 'svelte/store';
import { keyboardShortcuts } from '../utils/keyboard-shortcuts';
import { getEffectiveSettingValue, localSettingsVersion } from './settingsStore';

// Bumped whenever a shortcut is rebound, reset or added.
const shortcutsVersion = readable(0, (set) => {
  let version = 0;
  return keyboardShortcuts.onChange(() => set(++version));
});

export type ShortcutTooltip = (label: string, action: string) => string;

/**
 * Label plus key. `action` is an action name from the shortcut manager
 * ('archive', 'reply', ...).
 */
export const withShortcut = derived(
  [localSettingsVersion, shortcutsVersion],
  (): ShortcutTooltip => {
    const show = Boolean(getEffectiveSettingValue('tooltip_shortcuts'));
    return (label, action) => {
      if (!show) return label;
      const key = keyboardShortcuts.keyFor(action);
      return key ? `${label} (${key})` : label;
    };
  },
);

/**
 * Label plus a fixed key combination, for keys the app does not let people
 * rebind (the composer's formatting keys come from the editor). `combo` is
 * written the way the shortcut manager writes them: 'ctrl+b', 'ctrl+shift+8'.
 */
export const withFixedShortcut = derived([localSettingsVersion], () => {
  const show = Boolean(getEffectiveSettingValue('tooltip_shortcuts'));
  return (label: string, combo: string) =>
    show ? `${label} (${keyboardShortcuts.formatKeyCompact(combo)})` : label;
});
