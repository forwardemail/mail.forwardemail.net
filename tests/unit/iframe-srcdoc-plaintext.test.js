/**
 * Links in an email shown as plain text (src/utils/iframe-srcdoc.ts).
 */
import { describe, expect, it } from 'vitest';
import { buildIframeSrcdoc } from '../../src/utils/iframe-srcdoc.ts';

const body = (text) =>
  buildIframeSrcdoc(text, false, true).match(
    /<pre class="fe-email-plaintext">([\s\S]*?)<\/pre>/,
  )[1];

describe('plain-text links', () => {
  it('ends a link written in angle brackets before the closing bracket', () => {
    expect(body('visit forwardemail.net <https://forwardemail.net>')).toBe(
      'visit forwardemail.net &lt;<a href="https://forwardemail.net" target="_blank" rel="noopener noreferrer">https://forwardemail.net</a>&gt;',
    );
    expect(body('<mailto:support@forwardemail.net>')).toContain(
      'href="mailto:support@forwardemail.net"',
    );
  });

  it('keeps a query string whole', () => {
    expect(body('https://example.com/a?x=1&y=2 next')).toContain(
      'href="https://example.com/a?x=1&amp;y=2"',
    );
  });

  it.each([
    ['See https://example.com/a.', 'https://example.com/a', '.'],
    ['(https://example.com/a)', 'https://example.com/a', ')'],
    ['(see https://example.com/a).', 'https://example.com/a', ').'],
    ['https://example.com/a_(b), then', 'https://example.com/a_(b)', ', then'],
    ['Really https://example.com/?a=1&amp?!', 'https://example.com/?a=1&amp;amp', '?!'],
    ['https://example.com/?a=1& next', 'https://example.com/?a=1&amp;', ' next'],
    ['https://example.com/?a=1&b=2; next', 'https://example.com/?a=1&amp;b=2', '; next'],
    ['mailto:a@example.com.', 'mailto:a@example.com', '.'],
  ])('leaves the punctuation after a link out of it: %s', (text, href, after) => {
    const html = body(text);
    expect(html).toContain(`href="${href}"`);
    expect(html.endsWith(`>${href}</a>${after}`)).toBe(true);
  });

  it('makes no link of a scheme with only punctuation after it', () => {
    expect(body('starts with https://... or so')).toBe('starts with https://... or so');
  });
});
