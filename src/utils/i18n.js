import { derived, writable } from 'svelte/store';
import en from '../locales/en.json';
import { Local } from './storage';
import { warn } from './logger.ts';

// BCP 47 language-region tag in the exact shape Schedule-X validates against:
// two lowercase language letters, a hyphen, two uppercase region letters.
const REGION_LOCALE = /^[a-z]{2}-[A-Z]{2}$/;

/** The languages there is a file for in src/locales. */
export const AVAILABLE_LOCALES = [
  'ar',
  'cs',
  'da',
  'de',
  'en',
  'es',
  'fi',
  'fr',
  'he',
  'hu',
  'id',
  'it',
  'ja',
  'ko',
  'nl',
  'no',
  'pl',
  'pt-BR',
  'ru',
  'sv',
  'th',
  'tr',
  'uk',
  'vi',
  'zh',
];

/**
 * Each language in its own name, as the language picker lists it.
 * @type {Record<string, string>}
 */
export const LOCALE_NAMES = {
  ar: 'العربية',
  cs: 'Čeština',
  da: 'Dansk',
  de: 'Deutsch',
  en: 'English',
  es: 'Español',
  fi: 'Suomi',
  fr: 'Français',
  he: 'עברית',
  hu: 'Magyar',
  id: 'Bahasa Indonesia',
  it: 'Italiano',
  ja: '日本語',
  ko: '한국어',
  nl: 'Nederlands',
  no: 'Norsk',
  pl: 'Polski',
  'pt-BR': 'Português (Brasil)',
  ru: 'Русский',
  sv: 'Svenska',
  th: 'ไทย',
  tr: 'Türkçe',
  uk: 'Українська',
  vi: 'Tiếng Việt',
  zh: '简体中文',
};

/** The languages written right to left. */
const RTL_LOCALES = ['ar', 'he'];

/** The setting that means "the language of the browser or the system". */
export const AUTO_LANGUAGE = 'auto';

/** Where the chosen language is kept (the `language` setting, on this device). */
const LANGUAGE_KEY = 'language';

// Language codes a browser can report under another name: Norwegian Bokmål
// and Nynorsk, and the codes Hebrew and Indonesian had before 1989.
const LANGUAGE_ALIASES = { nb: 'no', nn: 'no', iw: 'he', in: 'id' };

/**
 * The translation to use for a language the browser asks for: the same tag
 * if there is one, otherwise one in the same language. "pt" and "pt-PT"
 * both get pt-BR, the only Portuguese there is, "zh-CN" and "zh-Hans" get zh,
 * and "nb-NO" gets no. Nothing when the language has no translation.
 */
export function matchLocale(tag) {
  const wanted = String(tag || '')
    .toLowerCase()
    .replace(/_/g, '-');
  if (!wanted) return null;
  const exact = AVAILABLE_LOCALES.find((locale) => locale.toLowerCase() === wanted);
  if (exact) return exact;
  const subtag = wanted.split('-')[0];
  const language = LANGUAGE_ALIASES[subtag] || subtag;
  return (
    AVAILABLE_LOCALES.find((locale) => locale.toLowerCase().split('-')[0] === language) || null
  );
}

/** 'rtl' for a language written right to left, otherwise 'ltr'. */
export const localeDirection = (locale) => (RTL_LOCALES.includes(locale) ? 'rtl' : 'ltr');

/** The string at a key path ('folders.inbox') in a locale file, if it is there. */
function lookup(tree, keyPath) {
  let value = tree;
  for (const key of keyPath.split('.')) {
    if (!value || typeof value !== 'object' || !(key in value)) return undefined;
    value = value[key];
  }
  return value;
}

class I18n {
  constructor() {
    // English answers until another language has loaded, and for any string a
    // language does not have.
    this.translations = en;
    this.currentLocale = 'en';
    this.formattingLocale = undefined; // Full BCP 47 tag for date/number formatting
    this.fallbackLocale = 'en';
    this.changeListeners = [];
  }

  /**
   * Initialize i18n with user's preferred language
   */
  async init() {
    // The language chosen in the picker, otherwise the browser's, otherwise English.
    await this.setLocale(this.resolveLanguage(this.getLanguage()));
  }

  /** The saved choice: a language code, or 'auto' to follow the browser. */
  getLanguage() {
    return matchLocale(Local.get(LANGUAGE_KEY)) || AUTO_LANGUAGE;
  }

  /** The language a choice ('auto' or a code) means on this device. */
  resolveLanguage(choice) {
    return matchLocale(choice) || this.detectBrowserLocale();
  }

  /**
   * Choose the language ('auto' follows the browser), remember the choice on
   * this device and redraw the interface in it.
   */
  async setLanguage(choice) {
    const chosen = matchLocale(choice) || AUTO_LANGUAGE;
    Local.set(LANGUAGE_KEY, chosen);
    return this.setLocale(this.resolveLanguage(chosen));
  }

  /**
   * Detect browser's preferred language
   */
  detectBrowserLocale() {
    if (typeof navigator === 'undefined') return 'en';

    const wanted = navigator.languages?.length
      ? navigator.languages
      : [navigator.language || navigator.userLanguage];
    for (const tag of wanted) {
      const match = matchLocale(tag);
      if (match) return match;
    }
    return 'en';
  }

  /**
   * Detect the full BCP 47 locale from the browser for formatting purposes.
   * Unlike detectBrowserLocale(), this preserves the region code (e.g., 'en-GB').
   */
  detectFormattingLocale() {
    // A language chosen in the picker also sets how dates and numbers read.
    const chosen = matchLocale(Local.get(LANGUAGE_KEY));
    if (chosen) return chosen;
    if (typeof navigator === 'undefined') return undefined;
    return navigator.language || navigator.userLanguage || undefined;
  }

  /**
   * Get the locale to use for date/number formatting.
   * Returns the full BCP 47 tag (e.g., 'en-GB') or undefined to use browser default.
   */
  getFormattingLocale() {
    return this.formattingLocale;
  }

  /**
   * Set an explicit formatting locale override.
   * Pass 'auto' or undefined to revert to browser detection.
   */
  setFormattingLocale(locale) {
    if (!locale || locale === 'auto') {
      this.formattingLocale = this.detectFormattingLocale();
    } else {
      this.formattingLocale = locale;
    }
    this.notifyChange();
  }

  /**
   * Get a locale in the strict `xx-XX` form (two lowercase language letters,
   * a hyphen, two uppercase region letters) required by libraries like
   * Schedule-X. Schedule-X throws "Invalid locale" for anything else —
   * including the bare "en" some browsers report in navigator.language, a
   * lowercase region ("en-us"), a script subtag ("zh-Hans-CN"), or a numeric
   * region ("es-419") — and that throw crashes the calendar route through the
   * global fatal-error overlay.
   *
   * Normalizes casing and, when a region is missing or non-conformant, derives
   * a likely one via Intl.Locale's CLDR data ("en" -> "en-US", "de" -> "de-DE").
   * Returns undefined when no conformant tag can be produced (e.g. 3-letter
   * languages like "fil") so callers can apply their own default.
   */
  getShortFormattingLocale() {
    const full = this.formattingLocale;
    if (!full) return undefined;
    if (REGION_LOCALE.test(full)) return full;
    try {
      const loc = new Intl.Locale(full).maximize();
      const candidate = `${(loc.language || '').toLowerCase()}-${(loc.region || '').toUpperCase()}`;
      if (REGION_LOCALE.test(candidate)) return candidate;
    } catch {
      // Intl.Locale throws on malformed tags — fall through to undefined.
    }
    return undefined;
  }

  /**
   * Set the current locale and load translations
   */
  async setLocale(locale) {
    // The language asked for last wins, whichever file arrives first.
    const request = (this.requested = (this.requested || 0) + 1);
    try {
      // Try to load the requested locale
      const translations = await this.loadTranslations(locale);
      if (request !== this.requested) return false;
      this.translations = translations;
      this.currentLocale = locale;
      this.formattingLocale = this.detectFormattingLocale();
      this.applyToDocument();

      // Notify listeners
      this.notifyChange();

      return true;
    } catch (error) {
      warn(`Failed to load locale "${locale}", falling back to "${this.fallbackLocale}"`, error);

      // Fall back to English if requested locale fails
      if (locale !== this.fallbackLocale) {
        this.translations = en;
        this.currentLocale = this.fallbackLocale;
        this.applyToDocument();
        // Text rendered before the translations loaded shows key paths until
        // its listeners hear about the fallback.
        this.notifyChange();
      }

      return false;
    }
  }

  /** Tell the browser, screen readers and the layout which language is shown. */
  applyToDocument() {
    if (typeof document === 'undefined') return;
    document.documentElement.lang = this.currentLocale;
    document.documentElement.dir = localeDirection(this.currentLocale);
  }

  /**
   * Load translations for a locale. English is part of the app; every other
   * language is its own file, fetched when it is first used.
   */
  async loadTranslations(locale) {
    if (locale === this.fallbackLocale) return en;
    if (!AVAILABLE_LOCALES.includes(locale)) throw new Error(`Locale "${locale}" not found`);
    try {
      const module = await import(`../locales/${locale}.json`);
      return module.default || module;
    } catch {
      throw new Error(`Locale "${locale}" not found`);
    }
  }

  /**
   * Get a translation by key path (e.g., 'messages.noSubject'). A string the
   * current language does not have is shown in English.
   */
  t(keyPath, params = {}) {
    let value = lookup(this.translations, keyPath);
    if (value === undefined) value = lookup(en, keyPath);
    if (value === undefined) {
      warn(`Translation key not found: ${keyPath}`);
      return keyPath; // Return key path if translation not found
    }

    // Handle string interpolation
    if (typeof value === 'string') {
      return this.interpolate(value, params);
    }

    return value;
  }

  /**
   * Interpolate parameters into translation string
   * Example: "Hello {name}" with {name: "World"} => "Hello World"
   */
  interpolate(str, params) {
    return str.replace(/\{(\w+)\}/g, (match, key) => {
      return params[key] !== undefined ? params[key] : match;
    });
  }

  /**
   * Get current locale
   */
  getLocale() {
    return this.currentLocale;
  }

  /**
   * Get available locales
   */
  getAvailableLocales() {
    return AVAILABLE_LOCALES;
  }

  /**
   * Register a listener for locale changes
   */
  onChange(callback) {
    this.changeListeners.push(callback);
    return () => {
      this.changeListeners = this.changeListeners.filter((cb) => cb !== callback);
    };
  }

  /**
   * Notify all listeners of locale change
   */
  notifyChange() {
    localeStore.set(this.currentLocale);
    this.changeListeners.forEach((callback) => {
      try {
        callback(this.currentLocale);
      } catch (error) {
        console.error('Error in i18n change listener', error);
      }
    });
  }

  /**
   * Format a number according to locale
   */
  formatNumber(number, options = {}) {
    if (typeof Intl === 'undefined') return number.toString();
    return new Intl.NumberFormat(this.formattingLocale || this.currentLocale, options).format(
      number,
    );
  }

  /**
   * Format a date according to locale
   */
  formatDate(date, options = {}) {
    if (typeof Intl === 'undefined') return date.toString();
    return new Intl.DateTimeFormat(this.formattingLocale || this.currentLocale, options).format(
      date,
    );
  }

  /**
   * Format file size with localized units
   */
  formatFileSize(bytes) {
    if (bytes < 1024) {
      return this.t('storage.bytes', { size: bytes });
    } else if (bytes < 1024 * 1024) {
      return this.t('storage.kilobytes', { size: (bytes / 1024).toFixed(2) });
    } else if (bytes < 1024 * 1024 * 1024) {
      return this.t('storage.megabytes', { size: (bytes / (1024 * 1024)).toFixed(2) });
    } else {
      return this.t('storage.gigabytes', { size: (bytes / (1024 * 1024 * 1024)).toFixed(2) });
    }
  }
}

const localeStore = writable('en');

// Export singleton instance
export const i18n = new I18n();
// For modules that must not import this one (see utils/device-sync/text.ts)
globalThis.__feTranslate = (key, params) => i18n.t(key, params);

/** The language on screen, as a store. */
export const locale = { subscribe: localeStore.subscribe };

/**
 * The translator as a store: `$t('folders.inbox')` in a Svelte component is
 * drawn again, in the new language, when the language changes.
 */
export const t = derived(localeStore, () => (keyPath, params) => i18n.t(keyPath, params));
