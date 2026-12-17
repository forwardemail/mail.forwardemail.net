import { describe, it, expect, afterEach } from 'vitest';
import { readdirSync } from 'node:fs';
import { get } from 'svelte/store';
import {
  AVAILABLE_LOCALES,
  LOCALE_NAMES,
  i18n,
  locale,
  localeDirection,
  matchLocale,
  t,
} from '../../src/utils/i18n';
import { Local } from '../../src/utils/storage';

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

  it('gives a language to every way a browser spells it', () => {
    expect(matchLocale('de-DE')).toBe('de');
    expect(matchLocale('zh-CN')).toBe('zh');
    expect(matchLocale('zh-Hans-CN')).toBe('zh');
    expect(matchLocale('zh_CN')).toBe('zh');
    expect(matchLocale('FR-ca')).toBe('fr');
  });

  it('gives Norwegian to Bokmål and Nynorsk, and knows the old codes', () => {
    expect(matchLocale('nb-NO')).toBe('no');
    expect(matchLocale('nn')).toBe('no');
    expect(matchLocale('iw')).toBe('he');
    expect(matchLocale('in-ID')).toBe('id');
  });

  it('has nothing for a language with no translation', () => {
    expect(matchLocale('el-GR')).toBeNull();
    expect(matchLocale('auto')).toBeNull();
    expect(matchLocale('')).toBeNull();
    // Not Portuguese, though it starts the same.
    expect(matchLocale('pta')).toBeNull();
  });

  it('takes the first language in the list that has a translation', () => {
    browserAsksFor(['el-GR', 'pt-BR', 'en-US']);
    expect(i18n.detectBrowserLocale()).toBe('pt-BR');
  });

  it('falls back to English when none has one', () => {
    browserAsksFor(['el-GR', 'sw']);
    expect(i18n.detectBrowserLocale()).toBe('en');
  });

  it('loads the Portuguese file for a browser set to pt-BR', async () => {
    browserAsksFor(['pt-BR']);
    const loaded = await i18n.setLocale(i18n.detectBrowserLocale());
    expect(loaded).toBe(true);
    expect(i18n.t('settings.threadingDisabled')).toBe('Visualização em conversa desativada');
    await i18n.setLocale('en');
  });

  it('names every language in its own words', () => {
    expect(Object.keys(LOCALE_NAMES).sort()).toEqual([...AVAILABLE_LOCALES].sort());
    expect(LOCALE_NAMES.de).toBe('Deutsch');
    expect(LOCALE_NAMES.zh).toBe('简体中文');
  });
});

describe('choosing the language', () => {
  const languages = Object.getOwnPropertyDescriptor(Navigator.prototype, 'languages');
  const browserAsksFor = (list) =>
    Object.defineProperty(Navigator.prototype, 'languages', {
      get: () => list,
      configurable: true,
    });

  afterEach(async () => {
    if (languages) Object.defineProperty(Navigator.prototype, 'languages', languages);
    Local.remove('language');
    await i18n.setLocale('en');
  });

  it('shows English before any language has loaded', () => {
    expect(i18n.t('folders.inbox')).toBe('Inbox');
    expect(get(t)('folders.inbox')).toBe('Inbox');
  });

  it('follows the browser when nothing was chosen', async () => {
    browserAsksFor(['zh-CN', 'en-US']);
    await i18n.init();
    expect(i18n.getLanguage()).toBe('auto');
    expect(i18n.getLocale()).toBe('zh');
    expect(i18n.t('folders.inbox')).toBe('收件箱');
  });

  it('keeps a chosen language over the browser, for the next visit too', async () => {
    browserAsksFor(['fr-FR']);
    await i18n.setLanguage('zh');
    expect(Local.get('language')).toBe('zh');

    // The next visit: only what was saved is known.
    await i18n.setLocale('en');
    await i18n.init();
    expect(i18n.getLanguage()).toBe('zh');
    expect(i18n.getLocale()).toBe('zh');
  });

  it('goes back to the browser language when set to automatic', async () => {
    browserAsksFor(['de-AT']);
    await i18n.setLanguage('ja');
    expect(i18n.getLocale()).toBe('ja');
    await i18n.setLanguage('auto');
    expect(Local.get('language')).toBe('auto');
    expect(i18n.getLocale()).toBe('de');
  });

  it('treats a saved value it does not know as automatic', async () => {
    browserAsksFor(['es-MX']);
    Local.set('language', 'tlh');
    await i18n.init();
    expect(i18n.getLanguage()).toBe('auto');
    expect(i18n.getLocale()).toBe('es');
  });

  it('survives signing out of the last account', async () => {
    await i18n.setLanguage('ko');
    Local.set('email', 'someone@example.com');
    Local.clear();
    expect(Local.get('email')).toBeNull();
    expect(Local.get('language')).toBe('ko');
  });

  it('redraws what reads the stores when the language changes', async () => {
    const seen = [];
    const stop = t.subscribe((translate) => seen.push(translate('actions.reply')));
    await i18n.setLanguage('de');
    await i18n.setLanguage('en');
    stop();
    expect(seen).toEqual(['Reply', 'Antworten', 'Reply']);
    expect(get(locale)).toBe('en');
  });

  it('shows the last language asked for when two are asked for at once', async () => {
    const first = i18n.setLocale('fr');
    const second = i18n.setLocale('it');
    await Promise.all([first, second]);
    expect(i18n.getLocale()).toBe('it');
    expect(i18n.t('actions.reply')).toBe('Rispondi');
  });

  it('shows English for a string the language does not have', async () => {
    await i18n.setLocale('de');
    const saved = i18n.translations;
    i18n.translations = { folders: { inbox: saved.folders.inbox } };
    expect(i18n.t('folders.inbox')).toBe(saved.folders.inbox);
    expect(i18n.t('folders.drafts')).toBe('Drafts');
    expect(i18n.t('no.such.key')).toBe('no.such.key');
    i18n.translations = saved;
  });

  it('fills in placeholders', async () => {
    expect(i18n.t('sidebar.unreadCount', { count: 3 })).toBe('3 unread');
    await i18n.setLocale('de');
    expect(i18n.t('sidebar.unreadCount', { count: 3 })).toContain('3');
  });

  it('writes right to left for Arabic and Hebrew only', () => {
    expect(localeDirection('ar')).toBe('rtl');
    expect(localeDirection('he')).toBe('rtl');
    for (const code of AVAILABLE_LOCALES.filter((code) => code !== 'ar' && code !== 'he')) {
      expect(localeDirection(code)).toBe('ltr');
    }
  });

  it('tells the page its language and direction', async () => {
    await i18n.setLocale('ar');
    expect(document.documentElement.lang).toBe('ar');
    expect(document.documentElement.dir).toBe('rtl');
    await i18n.setLocale('zh');
    expect(document.documentElement.lang).toBe('zh');
    expect(document.documentElement.dir).toBe('ltr');
  });

  it('formats dates in a chosen language', async () => {
    await i18n.setLanguage('de');
    expect(i18n.getFormattingLocale()).toBe('de');
    expect(i18n.getShortFormattingLocale()).toBe('de-DE');
  });
});
