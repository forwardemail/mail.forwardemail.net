/**
 * Every locale carries every string the English locale has, with the same
 * {placeholders}, so no screen falls back to a key path in one language.
 */
import fs from 'node:fs';
import path from 'node:path';

const localesDir = path.resolve(__dirname, '../../src/locales');
const read = (file) => JSON.parse(fs.readFileSync(path.join(localesDir, file), 'utf8'));

function flatten(object, prefix = '') {
  return Object.entries(object).flatMap(([key, value]) =>
    value && typeof value === 'object'
      ? flatten(value, `${prefix}${key}.`)
      : [[`${prefix}${key}`, String(value)]],
  );
}

const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

const english = new Map(flatten(read('en.json')));
const others = fs
  .readdirSync(localesDir)
  .filter((file) => file.endsWith('.json') && file !== 'en.json');

describe('locale files', () => {
  it('include the browser notification strings', () => {
    expect([...english.keys()].filter((key) => key.startsWith('browserNotifications.'))).toEqual([
      'browserNotifications.pushNotReceiving',
      'browserNotifications.fallbackActive',
      'browserNotifications.pushServiceHint',
      'browserNotifications.needsPermission',
      'browserNotifications.allow',
      'browserNotifications.blocked',
      'browserNotifications.unavailable',
      'browserNotifications.allowed',
      'browserNotifications.notAllowed',
    ]);
  });

  it('names every Settings section (the nav showed "settingsNav.ai" without one)', () => {
    const settings = fs.readFileSync(
      path.resolve(__dirname, '../../src/svelte/Settings.svelte'),
      'utf8',
    );
    const list = settings.slice(settings.indexOf('const allSections = ['));
    const ids = [...list.slice(0, list.indexOf('];')).matchAll(/id: '([\w-]+)'/g)].map(
      (match) => match[1],
    );
    expect(ids.length).toBeGreaterThan(5);
    const missing = ids.filter((id) => !english.has(`settingsNav.${id}`));
    expect(missing, 'Settings sections with no settingsNav name in en.json').toEqual([]);
  });

  it('has a file for each of the 25 languages', () => {
    expect(others).toHaveLength(24);
  });

  it.each(others)('%s has every English key, translated, with the same placeholders', (file) => {
    const translated = new Map(flatten(read(file)));
    for (const [key, text] of english) {
      expect(translated.has(key), `${file} is missing ${key}`).toBe(true);
      expect(placeholders(translated.get(key)), `${file} ${key}`).toEqual(placeholders(text));
      expect(translated.get(key).trim(), `${file} ${key} is empty`).not.toBe('');
      if (key.startsWith('browserNotifications.')) {
        expect(translated.get(key), `${file} ${key} is untranslated`).not.toBe(text);
      }
    }
  });

  it.each(others)('%s has no key the English file lacks', (file) => {
    const extra = flatten(read(file))
      .map(([key]) => key)
      .filter((key) => !english.has(key));
    expect(extra, `${file} has keys en.json does not`).toEqual([]);
  });

  it.each(others)('%s is translated, not a copy of the English file', (file) => {
    const translated = new Map(flatten(read(file)));
    // Sentences: several words, so not a name, a unit or a protocol.
    const sentences = [...english].filter(([, text]) => text.split(' ').length >= 4);
    const copied = sentences.filter(([key, text]) => translated.get(key) === text);
    expect(
      copied.map(([key]) => key),
      `${file} still has English`,
    ).toEqual([]);
  });
});
