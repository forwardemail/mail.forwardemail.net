import { describe, expect, it } from 'vitest';
import { formatStorage, isRealQuota } from '../../src/utils/format-storage';

describe('formatStorage', () => {
  it('shows binary units', () => {
    expect(formatStorage(0)).toBe('0 GB');
    expect(formatStorage(5 * 2 ** 20)).toBe('5 MB');
    expect(formatStorage(7 * 2 ** 30)).toBe('7 GB');
    expect(formatStorage(15 * 2 ** 30)).toBe('15 GB');
    expect(formatStorage(2 * 2 ** 40)).toBe('2 TB');
  });

  it('turns down a quota no mailbox has', () => {
    // Google Workspace on pooled storage: 7 * 2^50 KiB over IMAP QUOTA.
    expect(isRealQuota(7 * 2 ** 60)).toBe(false);
    expect(isRealQuota(0)).toBe(false);
    expect(isRealQuota(Number.NaN)).toBe(false);
    expect(isRealQuota(15 * 2 ** 30)).toBe(true);
  });
});
