/**
 * How each signed-in account looks in the rail and beside its mail: the
 * colour of its avatar. It is given one when it is first seen, unlike those
 * of the accounts already there, and keeps it until the user picks another.
 * On this device only, and removed when the account signs out
 * (`account_color_{email}`, storage.js).
 */
import { derived, writable, type Readable } from 'svelte/store';
import { ALIKE, colorBeside, colorDistance, isColor, ownColor } from '../utils/account-colors';
import { normalizeEmail } from '../utils/address';
import { t } from '../utils/i18n';
import { Local } from '../utils/storage';

const keyOf = (email: string) => `account_color_${normalizeEmail(email)}`;

const colors = writable<Record<string, string>>({});

/** The colour of an account's avatar. */
export const accountColor: Readable<(email: string) => string> = derived(
  colors,
  ($colors) => (email: string) => $colors[normalizeEmail(email)] || ownColor(email),
);

/** Read the accounts' colours, and give one to each that has none yet. */
export function loadAccountColors(emails: string[]): void {
  const next: Record<string, string> = {};
  const unseen: string[] = [];
  for (const email of emails) {
    const saved = Local.get(keyOf(email));
    if (isColor(saved)) next[normalizeEmail(email)] = saved;
    else unseen.push(email);
  }
  for (const email of unseen) {
    const color = colorBeside(email, Object.values(next));
    next[normalizeEmail(email)] = color;
    Local.set(keyOf(email), color);
  }
  colors.set(next);
}

export function setAccountColor(email: string, color: string): void {
  if (!isColor(color)) return;
  Local.set(keyOf(email), color);
  colors.update((all) => ({ ...all, [normalizeEmail(email)]: color }));
}

/** The account whose avatar looks most like this one's, or '' when none does. */
export const lookalike: Readable<(email: string) => string> = derived(
  colors,
  ($colors) => (email: string) => {
    const mine = normalizeEmail(email);
    const color = $colors[mine];
    if (!color) return '';
    const [nearest] = Object.entries($colors)
      .filter(([other]) => other !== mine)
      .map(([other, theirs]) => ({ other, distance: colorDistance(color, theirs) }))
      .sort((a, b) => a.distance - b.distance);
    return nearest && nearest.distance < ALIKE ? nearest.other : '';
  },
);

/** One or two accounts by name, and any more by how many they are. */
export const accountsText: Readable<(emails: string[]) => string> = derived(
  t,
  ($t) => (emails: string[]) =>
    emails.length > 2
      ? $t('ui.mail.unified.manyAccounts', { count: emails.length })
      : emails.join(', '),
);

/** The accounts in the order the user drags them into; `before` is null for the end. */
export function placeBefore(emails: string[], email: string, before: string | null): string[] {
  if (email === before) return emails;
  const rest = emails.filter((item) => item !== email);
  const at = before === null ? rest.length : rest.indexOf(before);
  return at < 0 ? emails : [...rest.slice(0, at), email, ...rest.slice(at)];
}

/** One place up or down. */
export function moveBy(emails: string[], email: string, by: -1 | 1): string[] {
  const at = emails.indexOf(email);
  const to = at + by;
  if (at < 0 || to < 0 || to >= emails.length) return emails;
  const next = [...emails];
  [next[at], next[to]] = [next[to], next[at]];
  return next;
}
