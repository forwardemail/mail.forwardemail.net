import { describe, expect, it } from 'vitest';
import { truncatePreview } from '../../src/utils/preview.js';
import { indexableBodyText } from '../../src/utils/search-body-text.js';

describe('truncatePreview', () => {
  it('keeps the text between an ampersand and a later semicolon', () => {
    const text = 'Research & development costs rose; see the report';
    expect(truncatePreview(text, 120)).toBe(text);
  });

  it('drops tags and entities, and cuts at the length given', () => {
    expect(truncatePreview('<b>Hi</b>&nbsp;there&#8217;s&#x27;more', 120)).toBe('Hi there s more');
    expect(truncatePreview('one two three', 7)).toBe('one two...');
  });
});

describe('markup that never closes', () => {
  const N = 90_000;
  const BODIES = [
    `<!--${'<'.repeat(N)}-->`,
    '<style '.repeat(N / 6),
    '<style>'.repeat(N / 6),
    '<script>'.repeat(N / 6),
  ];

  it('does not hold up the search index or the list', () => {
    for (const body of BODIES) {
      const started = performance.now();
      indexableBodyText({ textContent: '', body });
      truncatePreview(body);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  it('leaves the text around closed markup', () => {
    const html = '<style>p{}</style><p>Hello</p><script>x()</script><b>there</b>';
    expect(indexableBodyText({ textContent: '', body: html })).toBe('Hello there');
    expect(truncatePreview(html)).toBe('Hello there');
  });
});
