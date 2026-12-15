import { describe, it, expect, afterEach } from 'vitest';
import { readdirSync } from 'node:fs';
import { AVAILABLE_LOCALES, i18n, matchLocale } from '../../src/utils/i18n';

// Schedule-X's translate() throws "Invalid locale: <x>" unless the tag matches
// /^[a-z]{2}-[A-Z]{2}$/ exactly. That throw is uncaught during the calendar's
// synchronous render and blanks the whole app via the global fatal overlay, so
// getShortFormattingLocale() must only ever emit a conformant tag (or
// undefined, which the call site defaults to 'en-US').
const SCHEDULE_X_LOCALE = /^[a-z]{2}-[A-Z]{2}$/;

describe('i18n.getShortFormattingLocale', () => {
  afterEach(() => {
    // setFormattingLocale(undefined) reverts to browser detection.
    i18n.setFormattingLocale(undefined);
  });

  it('upgrades a bare language to a region tag (the crash repro)', () => {
    i18n.setFormattingLocale('en');
    const out = i18n.getShortFormattingLocale();
    expect(out).toBe('en-US');
    expect(out).toMatch(SCHEDULE_X_LOCALE);
  });

  it('passes a conformant tag through unchanged', () => {
    i18n.setFormattingLocale('en-GB');
    expect(i18n.getShortFormattingLocale()).toBe('en-GB');
  });

  it('normalizes a lowercase region', () => {
    i18n.setFormattingLocale('en-us');
    expect(i18n.getShortFormattingLocale()).toBe('en-US');
  });

  it('drops a script subtag and keeps the region', () => {
    i18n.setFormattingLocale('zh-Hans-CN');
    const out = i18n.getShortFormattingLocale();
    expect(out).toBe('zh-CN');
    expect(out).toMatch(SCHEDULE_X_LOCALE);
  });

  it('derives a region for other bare languages', () => {
    i18n.setFormattingLocale('de');
    expect(i18n.getShortFormattingLocale()).toBe('de-DE');
  });

  it('returns undefined for tags that cannot be made conformant', () => {
    // Numeric region (es-419) and 3-letter language (fil) can never match the
    // 2-letter/2-letter shape; caller falls back to its own default.
    i18n.setFormattingLocale('es-419');
    expect(i18n.getShortFormattingLocale()).toBeUndefined();
    i18n.setFormattingLocale('fil');
    expect(i18n.getShortFormattingLocale()).toBeUndefined();
  });

  it('returns undefined when no formatting locale is set', () => {
    i18n.formattingLocale = undefined;
    expect(i18n.getShortFormattingLocale()).toBeUndefined();
  });

  it('never emits a non-conformant tag for a broad set of inputs', () => {
    for (const input of ['en', 'fr', 'pt', 'EN-us', 'en-GB', 'zh-Hans-CN', 'de']) {
      i18n.setFormattingLocale(input);
      const out = i18n.getShortFormattingLocale();
      if (out !== undefined) expect(out).toMatch(SCHEDULE_X_LOCALE);
    }
  });
});

describe('choosing a translation for the browser language', () => {
  const languages = Object.getOwnPropertyDescriptor(Navigator.prototype, 'languages');
  afterEach(() => {
    if (languages) Object.defineProperty(Navigator.prototype, 'languages', languages);
  });
  const browserAsksFor = (list) =>
    Object.defineProperty(Navigator.prototype, 'languages', {
      get: () => list,
      configurable: true,
    });

  it('lists exactly the files in src/locales', () => {
    const files = readdirSync('src/locales')
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.replace(/\.json$/, ''));
    expect([...AVAILABLE_LOCALES].sort()).toEqual(files.sort());
  });

  it('gives Brazilian Portuguese to a browser set to it, however it is spelled', () => {
    expect(matchLocale('pt-BR')).toBe('pt-BR');
    expect(matchLocale('pt-br')).toBe('pt-BR');
  });

  it('gives the only Portuguese there is to other Portuguese speakers', () => {
    expect(matchLocale('pt')).toBe('pt-BR');
    expect(matchLocale('pt-PT')).toBe('pt-BR');
  });

  it('gives English to every kind of English', () => {
    expect(matchLocale('en-GB')).toBe('en');
    expect(matchLocale('en')).toBe('en');
  });

  it('has nothing for a language with no translation', () => {
    expect(matchLocale('de-DE')).toBeNull();
    expect(matchLocale('')).toBeNull();
    // Not Portuguese, though it starts the same.
    expect(matchLocale('pta')).toBeNull();
  });

  it('takes the first language in the list that has a translation', () => {
    browserAsksFor(['de-DE', 'pt-BR', 'en-US']);
    expect(i18n.detectBrowserLocale()).toBe('pt-BR');
  });

  it('falls back to English when none has one', () => {
    browserAsksFor(['de-DE', 'ja']);
    expect(i18n.detectBrowserLocale()).toBe('en');
  });

  it('loads the Portuguese file for a browser set to pt-BR', async () => {
    browserAsksFor(['pt-BR']);
    const loaded = await i18n.setLocale(i18n.detectBrowserLocale());
    expect(loaded).toBe(true);
    expect(i18n.t('settings.threadingDisabled')).toBe('Visualização em conversa desativada');
    await i18n.setLocale('en');
  });
});
