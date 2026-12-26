/**
 * The accounts' colours: always readable, unlike one another, and kept; and
 * the order the accounts are put in.
 */
import { get } from 'svelte/store';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  accountColor,
  loadAccountColors,
  lookalike,
  moveBy,
  placeBefore,
  setAccountColor,
} from '../../src/stores/accountLook';
import {
  ACCOUNT_COLORS,
  ALIKE,
  colorDistance,
  inkOn,
  ownColor,
} from '../../src/utils/account-colors';
import { Accounts } from '../../src/utils/storage';

const luminance = (hex: string) =>
  [1, 3, 5]
    .map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
const color = (email: string) => get(accountColor)(email);

// Two addresses that by themselves get the same colour.
const twins = (() => {
  const seen = new Map<string, string>();
  for (let i = 0; ; i += 1) {
    const email = `user${i}@example.com`;
    const twin = seen.get(ownColor(email));
    if (twin) return [twin, email];
    seen.set(ownColor(email), email);
  }
})();

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  loadAccountColors([]);
});

describe('colours', () => {
  it('letters are readable on all of them, and on any other the user picks', () => {
    for (const option of ACCOUNT_COLORS) {
      expect(inkOn(option)).toBe('#ffffff');
      expect(contrast(option, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    }
    for (const option of ['#ffff00', '#ffffff', '#808080', '#000000', '#ff8800'])
      expect(contrast(option, inkOn(option)), option).toBeGreaterThanOrEqual(4.5);
  });

  it('a second account never starts with a colour like the first one', () => {
    expect(ownColor(twins[0])).toBe(ownColor(twins[1]));
    loadAccountColors(twins);
    expect(color(twins[0])).toBe(ownColor(twins[0]));
    expect(colorDistance(color(twins[0]), color(twins[1]))).toBeGreaterThanOrEqual(ALIKE);
  });

  it('five accounts all look different, whoever they are', () => {
    for (let run = 0; run < 200; run += 1) {
      localStorage.clear();
      const emails = Array.from({ length: 5 }, (_, i) => `r${run}u${i}@example.com`);
      loadAccountColors(emails);
      const colors = emails.map(color);
      colors.forEach((a, i) =>
        colors
          .slice(0, i)
          .forEach((b) => expect(colorDistance(a, b)).toBeGreaterThanOrEqual(ALIKE)),
      );
    }
  });

  it('an account keeps its colour as others come and go', () => {
    loadAccountColors(twins);
    const second = color(twins[1]);
    loadAccountColors([twins[1]]);
    expect(color(twins[1])).toBe(second);
    loadAccountColors(['new@example.com', twins[1].toUpperCase()]);
    expect(color(twins[1])).toBe(second);
  });

  it('one the user picks is kept, and one too like another is pointed out', () => {
    loadAccountColors(['a@example.com', 'b@example.com']);
    expect(get(lookalike)('a@example.com')).toBe('');
    setAccountColor('a@example.com', '#7c3aed');
    setAccountColor('b@example.com', '#8040f0');
    expect(get(lookalike)('a@example.com')).toBe('b@example.com');
    loadAccountColors(['a@example.com', 'b@example.com']);
    expect(color('b@example.com')).toBe('#8040f0');
    setAccountColor('b@example.com', 'red; background: url(x)');
    expect(color('b@example.com')).toBe('#8040f0');
  });
});

describe('order', () => {
  const [a, b, c] = ['a@example.com', 'b@example.com', 'c@example.com'];

  it('an account goes before the one it is dropped on, or to the end', () => {
    expect(placeBefore([a, b, c], c, a)).toEqual([c, a, b]);
    expect(placeBefore([a, b, c], a, null)).toEqual([b, c, a]);
    expect(placeBefore([a, b, c], b, b)).toEqual([a, b, c]);
    expect(moveBy([a, b, c], b, -1)).toEqual([b, a, c]);
    expect(moveBy([a, b, c], a, -1)).toEqual([a, b, c]);
  });

  it('is kept with the accounts, and loses none of them', () => {
    for (const email of [a, b, c]) Accounts.add(email, { aliasAuth: `${email}:x` });
    expect(Accounts.reorder([c, a])).toBe(true);
    expect(Accounts.getAll().map((item: { email: string }) => item.email)).toEqual([c, a, b]);
    expect(Accounts.getAll()[0].aliasAuth).toBe(`${c}:x`);
  });
});
