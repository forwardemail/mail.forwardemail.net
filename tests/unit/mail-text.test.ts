/**
 * The custom-server messages come from the locale files, with plurals, and
 * fall back to English before a locale has loaded.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { i18n } from '../../src/utils/i18n';
import pt from '../../src/locales/pt-BR.json';
import { mailText, orList } from '../../src/backends/mail-text';
import { imapSignInErrorText } from '../../src/backends/imap-errors';
import { davErrorText } from '../../src/backends/dav-errors';

const loaded = i18n as unknown as { translations: unknown; currentLocale: string };

afterEach(() => {
  loaded.translations = {};
  loaded.currentLocale = 'en';
});

describe('mail messages', () => {
  it('are English until a locale loads, never a key path', () => {
    expect(mailText('errors.auth')).toBe('The server did not accept that username and password.');
    expect(mailText('no.such.key')).toBe('mail.no.such.key');
  });

  it('pick the plural form for the count', () => {
    const one = mailText('servers.nothingPublished', { count: 1, what: 'sending' });
    const two = mailText('servers.nothingPublished', { count: 2, what: orList(['a', 'b']) });
    expect(one).toBe('Nothing is published for sending. Set it up by hand.');
    expect(two).toBe('Nothing is published for a or b. Set them up by hand.');
  });

  it('come in the loaded language, errors included', () => {
    loaded.translations = pt;
    loaded.currentLocale = 'pt-BR';
    expect(imapSignInErrorText({ kind: 'busy' })).toBe(
      'O servidor está ocupado. Tente novamente em instantes.',
    );
    expect(davErrorText({ kind: 'forbidden' }, 'contacts')).toBe(
      'O servidor de contatos recusou esta conta.',
    );
    expect(orList(['envio', 'calendário'])).toBe('envio ou calendário');
  });
});
