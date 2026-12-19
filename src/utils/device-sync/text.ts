/**
 * Pairing-code messages in the app's language. These modules are also loaded
 * where the app's i18n is not (tests that read codes in Node), so they never
 * import it: i18n.js registers itself on globalThis when the app starts, and
 * without it the English text is used.
 */
type Translate = (key: string, params?: Record<string, unknown>) => string;

export function deviceSyncText(
  key: string,
  english: string,
  params: Record<string, unknown> = {},
): string {
  const t = (globalThis as { __feTranslate?: Translate }).__feTranslate;
  const full = `ui.utils.deviceSync.${key}`;
  if (t) {
    const text = t(full, params);
    if (text && text !== full) return text;
  }
  return english.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m));
}
