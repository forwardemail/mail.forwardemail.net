import { describe, expect, it } from 'vitest';
import { normalizeLayoutMode, serializeLayoutMode } from '../../src/stores/settingsRegistry';

describe('layout mode', () => {
  it('has the reader off, beside the list or under it', () => {
    expect(normalizeLayoutMode('full')).toBe('full');
    expect(normalizeLayoutMode('classic')).toBe('classic');
    expect(normalizeLayoutMode('horizontal')).toBe('horizontal');
    expect(normalizeLayoutMode('Horizontal')).toBe('horizontal');
  });

  it('reads the names an earlier version or the server used, and anything else as full', () => {
    expect(normalizeLayoutMode('personal')).toBe('classic');
    expect(normalizeLayoutMode('compact')).toBe('full');
    expect(normalizeLayoutMode('productivity')).toBe('full');
    expect(normalizeLayoutMode('')).toBe('full');
    expect(normalizeLayoutMode('sideways')).toBe('full');
  });

  it('is saved under a name it is read back from', () => {
    for (const mode of ['full', 'classic', 'horizontal']) {
      expect(normalizeLayoutMode(serializeLayoutMode(mode))).toBe(mode);
    }
  });
});
