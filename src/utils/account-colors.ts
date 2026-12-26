/**
 * The colours of the accounts' avatars: the set to pick from, which one an
 * account starts with, and how alike two of them look.
 */

/** White letters pass 4.5:1 on each (see the test). */
export const ACCOUNT_COLORS = [
  '#2563eb',
  '#0f766e',
  '#7c3aed',
  '#b45309',
  '#be185d',
  '#0369a1',
  '#15803d',
  '#b91c1c',
  '#475569',
  '#a21caf',
  '#713f12',
  '#1e3a8a',
];
// What an address gives by itself. The first six, as before there were more:
// an account keeps the colour it had.
const OWN = 6;

const HEX = /^#[0-9a-f]{6}$/i;
export const isColor = (value: unknown): value is string =>
  typeof value === 'string' && HEX.test(value);

const linear = (hex: string): [number, number, number] => {
  const of = (at: number) => {
    const c = parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return [of(1), of(3), of(5)];
};

const lab = (hex: string): [number, number, number] => {
  const [r, g, b] = linear(hex);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};

/** How far apart two colours look (in OKLab, 0 is the same). */
export function colorDistance(a: string, b: string): number {
  const [x, y] = [lab(a), lab(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

/** Nearer than this, two avatars are taken for one another (two purples, two blues). */
export const ALIKE = 0.135;

/** Black or white letters, whichever is easier to read on the colour. */
export function inkOn(color: string): string {
  const [r, g, b] = linear(color);
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (light + 0.05) >= (light + 0.05) / 0.05 ? '#ffffff' : '#000000';
}

/** The colour an address gives by itself, the same on every device. */
export function ownColor(email: string): string {
  let hash = 0;
  for (const char of (email || '').toLowerCase()) {
    hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  }
  return ACCOUNT_COLORS[hash % OWN];
}

/**
 * A colour for an account beside others: its own, unless one of theirs looks
 * like it; then the one of the set that is furthest from all of them.
 */
export function colorBeside(email: string, taken: string[]): string {
  const own = ownColor(email);
  const nearest = (color: string) => Math.min(...taken.map((other) => colorDistance(color, other)));
  if (!taken.length || nearest(own) >= ALIKE) return own;
  return ACCOUNT_COLORS.reduce((best, color) => (nearest(color) > nearest(best) ? color : best));
}
