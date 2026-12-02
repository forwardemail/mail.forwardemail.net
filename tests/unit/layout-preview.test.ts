import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getSettingDefinition, parseLocalValue } from '../../src/stores/settingsRegistry';
import { getEffectiveSettingValue, setSettingValue } from '../../src/stores/settingsStore';

describe('layout_preview setting', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('is off until someone turns it on', () => {
    const def = getSettingDefinition('layout_preview');
    expect(def?.scope).toBe('device');
    expect(parseLocalValue(def, null)).toBe(false);
    expect(getEffectiveSettingValue('layout_preview')).toBe(false);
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
    .replace(/@media[^{]+\{/g, '');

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
