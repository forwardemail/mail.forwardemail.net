import { describe, it, expect } from 'vitest';
import { parseReferences } from '../../src/utils/threading';

describe('parseReferences', () => {
  it('should parse space-separated message IDs', () => {
    const result = parseReferences('<a@b.com> <c@d.com>');
    expect(result).toEqual(['<a@b.com>', '<c@d.com>']);
  });

  it('should return empty array for null', () => {
    expect(parseReferences(null)).toEqual([]);
  });

  it('should return empty array for undefined', () => {
    expect(parseReferences(undefined)).toEqual([]);
  });

  it('should return empty array for empty string', () => {
    expect(parseReferences('')).toEqual([]);
  });

  it('should pass through arrays', () => {
    const arr = ['<a@b.com>', '<c@d.com>'];
    expect(parseReferences(arr)).toBe(arr);
  });

  it('should handle single reference', () => {
    expect(parseReferences('<single@example.com>')).toEqual(['<single@example.com>']);
  });
});

it('reads a References header of nothing but openings at once', () => {
  const started = performance.now();
  expect(parseReferences('<'.repeat(100_000))).toEqual([]);
  expect(performance.now() - started).toBeLessThan(500);
});
