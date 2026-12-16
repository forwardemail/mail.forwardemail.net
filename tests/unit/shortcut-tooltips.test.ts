import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

// A fresh page: the manager reads the platform and the stored shortcuts when
// it is created, and the tooltip stores read the manager.
async function load({ mac = false } = {}) {
  vi.resetModules();
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue(mac ? 'MacIntel' : 'Win32');
  const shortcuts = await import('../../src/utils/keyboard-shortcuts.js');
  const tooltips = await import('../../src/stores/shortcutTooltips');
  const settings = await import('../../src/stores/settingsStore');
  return { manager: shortcuts.keyboardShortcuts, ...tooltips, ...settings };
}

describe('tooltips that name a keyboard shortcut', () => {
  let env: Awaited<ReturnType<typeof load>>;

  beforeEach(async () => {
    localStorage.clear();
    env = await load();
  });

  afterEach(() => {
    env.manager.destroy();
    vi.restoreAllMocks();
  });

  it('adds the key to the label, by default', () => {
    const tip = get(env.withShortcut);
    expect(tip('Archive', 'archive')).toBe('Archive (E)');
    expect(tip('Reply', 'reply')).toBe('Reply (R)');
    // Reply all is A, not R as the reader button used to say
    expect(tip('Reply all', 'reply-all')).toBe('Reply all (A)');
    expect(tip('Compose', 'new-message')).toBe('Compose (Ctrl+N)');
    expect(tip('Delete', 'delete')).toBe('Delete (Delete)');
    expect(tip('Not spam', 'mark-not-junk')).toBe('Not spam (Shift+J)');
  });

  it('leaves a label alone when its action has no key', () => {
    expect(get(env.withShortcut)('Move to', 'move-to')).toBe('Move to');
  });

  it('drops every key once the setting is off, and brings them back when on', async () => {
    await env.setSettingValue('tooltip_shortcuts', false);
    expect(get(env.withShortcut)('Archive', 'archive')).toBe('Archive');
    expect(get(env.withFixedShortcut)('Bold', 'ctrl+b')).toBe('Bold');

    await env.setSettingValue('tooltip_shortcuts', true);
    expect(get(env.withShortcut)('Archive', 'archive')).toBe('Archive (E)');
  });

  it('follows a rebound shortcut', () => {
    env.manager.updateShortcut('e', 'y');
    expect(get(env.withShortcut)('Archive', 'archive')).toBe('Archive (Y)');
  });

  it('writes keys the Mac way on a Mac, and skips F5 there', async () => {
    env.manager.destroy();
    env = await load({ mac: true });
    const tip = get(env.withShortcut);
    expect(tip('Compose', 'new-message')).toBe('Compose (⌘N)');
    // F5 needs Fn on most Mac keyboards, so the other refresh key is shown
    expect(tip('Refresh', 'refresh')).toBe('Refresh (⇧⌘U)');
    expect(tip('Delete', 'delete')).toBe('Delete (⌫)');
    expect(get(env.withFixedShortcut)('Bullet list', 'ctrl+shift+8')).toBe('Bullet list (⇧⌘8)');
  });

  it('shows F5 for Refresh elsewhere', () => {
    expect(get(env.withShortcut)('Refresh', 'refresh')).toBe('Refresh (F5)');
  });
});
