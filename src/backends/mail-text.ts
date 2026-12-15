/**
 * The words the custom-server code shows, by key, from the locale files
 * (`mail.*` in src/locales).
 *
 * Errors and counts used to be put together with string concatenation, which
 * cannot be translated: word order and plurals differ between languages. Each
 * message is now one string with named {placeholders}, and a message that
 * depends on a number has a form per plural category (`one`, `other`, and
 * whatever else the language needs), picked with Intl.PluralRules.
 *
 * Until the locale has loaded (and in unit tests, which never load one) the
 * English file answers, so no screen shows a key path.
 */

import en from '../locales/en.json';
import { i18n } from '../utils/i18n';

type Params = Record<string, string | number>;
type Tree = { [key: string]: string | Tree };

function find(tree: unknown, path: string[]): string | Tree | undefined {
  let node: unknown = tree;
  for (const part of path) {
    if (!node || typeof node !== 'object' || !(part in node)) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' || (node && typeof node === 'object')
    ? (node as string | Tree)
    : undefined;
}

const locale = (): string => {
  try {
    return (i18n as { getLocale?: () => string }).getLocale?.() || 'en';
  } catch {
    return 'en';
  }
};

/** A message under `mail.`, with its placeholders filled in. */
export function mailText(key: string, params: Params = {}): string {
  const path = ['mail', ...key.split('.')];
  const loaded = (i18n as unknown as { translations?: unknown }).translations;
  let value = find(loaded, path) ?? find(en, path);
  if (value && typeof value === 'object') {
    // A plural: one string per category.
    const count = Number(params.count ?? 0);
    let category = 'other';
    try {
      category = new Intl.PluralRules(locale()).select(count);
    } catch {
      // An unknown locale tag: the "other" form.
    }
    value = value[category] ?? value.other;
  }
  if (typeof value !== 'string') return `mail.${key}`;
  return value.replace(/\{(\w+)\}/g, (match, name) =>
    params[name] !== undefined ? String(params[name]) : match,
  );
}

/** "a, b or c" in the current language. */
export function orList(items: string[]): string {
  try {
    return new Intl.ListFormat(locale(), { type: 'disjunction' }).format(items);
  } catch {
    return items.join(', ');
  }
}
