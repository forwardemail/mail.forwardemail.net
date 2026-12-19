import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getSettingDefinition, parseLocalValue } from '../../src/stores/settingsRegistry';
import { getEffectiveSettingValue, setSettingValue } from '../../src/stores/settingsStore';

describe('layout_preview setting', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('is on until someone turns it off (web and desktop)', () => {
    const def = getSettingDefinition('layout_preview');
    expect(def?.scope).toBe('device');
    expect(parseLocalValue(def, null)).toBe(true);
    expect(getEffectiveSettingValue('layout_preview')).toBe(true);
  });

  it('keeps an explicit off, so people who turned it off are not switched back', () => {
    localStorage.setItem('webmail_layout_preview', 'false');
    expect(getEffectiveSettingValue('layout_preview')).toBe(false);
  });

  it('stays off in the phone apps, which hide the switch and have their own layout', async () => {
    vi.resetModules();
    vi.doMock('../../src/utils/platform.js', async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      isTauriMobile: true,
    }));
    try {
      const registry = await import('../../src/stores/settingsRegistry');
      expect(registry.parseLocalValue(registry.getSettingDefinition('layout_preview'), null)).toBe(
        false,
      );
    } finally {
      vi.doUnmock('../../src/utils/platform.js');
      vi.resetModules();
    }
  });

  it('stays off in the terminal client, whose screens are laid out with the classic layout', async () => {
    vi.resetModules();
    const flag = globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean };
    flag.__FORWARDEMAIL_TERMINAL__ = true;
    try {
      const { SETTINGS_REGISTRY: registry } = await import('../../src/stores/settingsRegistry');
      expect(registry.layout_preview.defaultValue).toBe(false);
      expect(registry.layout_preview.localParse(null)).toBe(false);
      // still theirs to turn on
      expect(registry.layout_preview.localParse('true')).toBe(true);
    } finally {
      delete flag.__FORWARDEMAIL_TERMINAL__;
      vi.resetModules();
    }
  });

  it('stays on this device: a paired phone must not inherit a desktop experiment', () => {
    expect(getSettingDefinition('layout_preview')?.portable).not.toBe(true);
  });

  it('round-trips through local storage', async () => {
    await setSettingValue('layout_preview', true);
    expect(getEffectiveSettingValue('layout_preview')).toBe(true);
    await setSettingValue('layout_preview', false);
    expect(getEffectiveSettingValue('layout_preview')).toBe(false);
  });
});

describe('layout-preview.css', () => {
  // Strip comments, then every rule's selector list must be gated on the
  // attribute. One ungated selector would restyle the classic layout for
  // everyone, which is the one thing this file promises not to do.
  const css = readFileSync(resolve(__dirname, '../../src/styles/layout-preview.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@(?:media|container)[^{]+\{/g, '');

  it('gates every selector on html[data-layout-preview]', () => {
    const selectors = [...css.matchAll(/([^{}]+)\{/g)]
      .flatMap((m) => splitSelectorList(m[1]))
      .map((s) => s.trim())
      .filter(Boolean);
    expect(selectors.length).toBeGreaterThan(40);
    const ungated = selectors.filter((s) => !s.startsWith('html[data-layout-preview]'));
    expect(ungated).toEqual([]);
  });
});

// Split on top-level commas only, so :is(a, b) stays one selector.
function splitSelectorList(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of list) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out;
}
