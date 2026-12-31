import { describe, expect, it } from 'vitest';
import { fitCount } from '../../src/utils/measured';

describe('fitCount', () => {
  it('shows every button when the row has room for them all', () => {
    // 3 buttons of 36 with 8 between them: 124
    expect(fitCount(124, 3)).toBe(3);
    expect(fitCount(2000, 5)).toBe(5);
  });

  it('keeps room for the "more" button when one does not fit', () => {
    // One pixel short of three: two buttons and "more" are as wide as three
    expect(fitCount(123, 3)).toBe(1);
    expect(fitCount(124, 4)).toBe(2);
    expect(fitCount(168, 5)).toBe(3);
  });

  it('shows "more" alone in a row with no room, and before it is measured', () => {
    expect(fitCount(0, 3)).toBe(0);
    expect(fitCount(40, 3)).toBe(0);
  });

  it('has nothing to show for no actions', () => {
    expect(fitCount(500, 0)).toBe(0);
  });
});
