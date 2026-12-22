import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/utils/storage', () => ({
  Local: {
    get: vi.fn(() => null),
    set: vi.fn(),
  },
}));

import { sanitizeHtml, restoreBlockedImages, htmlToPlainText } from '../../src/utils/sanitize.js';

describe('sanitizeHtml', () => {
  it('returns empty result for falsy input', () => {
    const result = sanitizeHtml('');
    expect(result.html).toBe('');
    expect(result.hasBlockedImages).toBe(false);
    expect(result.trackingPixelCount).toBe(0);
    expect(result.blockedRemoteImageCount).toBe(0);
  });

  it('returns empty result for null', () => {
    const result = sanitizeHtml(null);
    expect(result.html).toBe('');
  });

  it('sanitizes basic HTML and preserves safe content', () => {
    const result = sanitizeHtml('<p>Hello <strong>world</strong></p>', {
      blockRemoteImages: false,
      blockTrackingPixels: false,
    });
    expect(result.html).toContain('<p>');
    expect(result.html).toContain('<strong>');
    expect(result.html).toContain('Hello');
  });

  it('strips script tags (XSS prevention)', () => {
    const result = sanitizeHtml('<p>Hi</p><script>alert("xss")</script>', {
      blockRemoteImages: false,
      blockTrackingPixels: false,
    });
    expect(result.html).not.toContain('<script>');
    expect(result.html).not.toContain('alert');
    expect(result.html).toContain('Hi');
  });

  it('strips event handlers', () => {
    const result = sanitizeHtml('<img src="x" onerror="alert(1)">', {
      blockRemoteImages: false,
      blockTrackingPixels: false,
    });
    expect(result.html).not.toContain('onerror');
  });

  it('preserves links through sanitization', () => {
    const result = sanitizeHtml('<a href="https://example.com">Link</a>', {
      blockRemoteImages: false,
      blockTrackingPixels: false,
    });
    expect(result.html).toContain('href="https://example.com"');
    expect(result.html).toContain('Link');
  });

  it('keeps data: URIs in images (inline content)', () => {
    const result = sanitizeHtml('<img src="data:image/png;base64,iVBOR">', {
      blockRemoteImages: true,
      blockTrackingPixels: true,
    });
    expect(result.html).toContain('data:image/png;base64,iVBOR');
    expect(result.hasBlockedImages).toBe(false);
  });

  describe('tracking pixel detection', () => {
    it('detects 1x1 pixel images', () => {
      const result = sanitizeHtml(
        '<img src="https://tracker.com/pixel.gif" width="1" height="1">',
        { blockRemoteImages: false, blockTrackingPixels: true },
      );
      expect(result.trackingPixelCount).toBe(1);
      expect(result.hasBlockedImages).toBe(true);
      expect(result.html).toContain('data-tracking-pixel="true"');
      expect(result.html).toContain('display: none');
    });

    it('detects small images (< 10px)', () => {
      const result = sanitizeHtml(
        '<img src="https://tracker.com/pixel.gif" width="3" height="5">',
        { blockRemoteImages: false, blockTrackingPixels: true },
      );
      expect(result.trackingPixelCount).toBe(1);
    });

    it('detects invisible images via style', () => {
      const result = sanitizeHtml(
        '<img src="https://tracker.com/pixel.gif" style="display: none">',
        { blockRemoteImages: false, blockTrackingPixels: true },
      );
      expect(result.trackingPixelCount).toBe(1);
    });

    it('detects opacity:0 as tracking pixel', () => {
      const result = sanitizeHtml('<img src="https://tracker.com/pixel.gif" style="opacity: 0">', {
        blockRemoteImages: false,
        blockTrackingPixels: true,
      });
      expect(result.trackingPixelCount).toBe(1);
    });

    it('detects visibility:hidden as tracking pixel', () => {
      const result = sanitizeHtml('<img src="https://t.com/p.gif" style="visibility: hidden">', {
        blockRemoteImages: false,
        blockTrackingPixels: true,
      });
      expect(result.trackingPixelCount).toBe(1);
    });

    it('does not flag normal-sized images as tracking pixels', () => {
      const result = sanitizeHtml(
        '<img src="https://cdn.example.com/photo.jpg" width="300" height="200">',
        { blockRemoteImages: false, blockTrackingPixels: true },
      );
      expect(result.trackingPixelCount).toBe(0);
      expect(result.hasBlockedImages).toBe(false);
    });

    it.each([
      'opacity:0.95',
      'opacity: 0.5; border: 0',
      'border-width:1px',
      'line-height:1px',
      'min-width:1px',
      'max-width:600px;border-width:1px',
    ])('does not take a picture styled "%s" for a pixel', (style) => {
      const url = 'https://cdn.example.com/a.png';
      for (const size of ['', ' width="600"']) {
        const { html, trackingPixelCount } = sanitizeHtml(
          `<img src="${url}"${size} style="${style}">`,
          { blockRemoteImages: true, blockTrackingPixels: true },
        );
        expect(trackingPixelCount).toBe(0);
        expect(restoreBlockedImages(html)).toContain(` src="${url}"`);
      }
    });

    it.each([
      'opacity:0',
      'opacity:0.0',
      'opacity:.01',
      'opacity:0 !important',
      'opacity:0%',
      'color:red;width:1px;height:1px',
      'max-width:1px;max-height:1px',
    ])('still takes a picture styled "%s" for a pixel', (style) => {
      const { trackingPixelCount } = sanitizeHtml(
        `<img src="https://t.example.com/p.gif" style="${style}">`,
        { blockRemoteImages: false, blockTrackingPixels: true },
      );
      expect(trackingPixelCount).toBe(1);
    });

    // The parser turns <image> into <img>, and a ">" inside an attribute ends
    // a text match of the tag early; neither may slip a pixel through.
    const PIXEL = 'https://track.example.test/o.gif';
    const loads = (html, url) => {
      const template = document.createElement('template');
      template.innerHTML = html;
      return [...template.content.querySelectorAll('img')].some(
        (img) => img.getAttribute('src') === url,
      );
    };
    for (const [label, html] of [
      ['an <image> tag', `<p>Hi</p><image src="${PIXEL}" width="1" height="1">`],
      ['a ">" inside alt', `<p>Hi</p><img alt=">" src="${PIXEL}" width="1" height="1">`],
    ]) {
      it(`blocks a pixel written as ${label}`, () => {
        const result = sanitizeHtml(html, { blockRemoteImages: false, blockTrackingPixels: true });
        expect(loads(result.html, PIXEL)).toBe(false);
        expect(result.html).toContain(`data-original-src="${PIXEL}"`);
        expect(result.html).toContain('data-tracking-pixel="true"');
        expect(result.trackingPixelCount).toBe(1);
        expect(result.hasBlockedImages).toBe(true);
      });

      it(`keeps a pixel written as ${label} blocked when other images are restored`, () => {
        const result = sanitizeHtml(html, { blockRemoteImages: true, blockTrackingPixels: true });
        expect(result.trackingPixelCount).toBe(1);
        expect(loads(restoreBlockedImages(result.html), PIXEL)).toBe(false);
      });
    }

    it('blocks a remote image written as an <image> tag, and restores it', () => {
      const url = 'https://cdn.example.test/hero.png';
      const result = sanitizeHtml(`<image src="${url}" width="600" height="300">`, {
        blockRemoteImages: true,
        blockTrackingPixels: true,
      });
      expect(loads(result.html, url)).toBe(false);
      expect(result.blockedRemoteImageCount).toBe(1);
      expect(loads(restoreBlockedImages(result.html), url)).toBe(true);
    });
  });

  describe('remote image blocking', () => {
    it('blocks remote images when enabled', () => {
      const result = sanitizeHtml('<img src="https://cdn.example.com/photo.jpg" alt="Photo">', {
        blockRemoteImages: true,
        blockTrackingPixels: false,
      });
      expect(result.blockedRemoteImageCount).toBe(1);
      expect(result.hasBlockedImages).toBe(true);
      expect(result.html).toContain('data-original-src="https://cdn.example.com/photo.jpg"');
      // The original src= attribute should be removed (only data-original-src remains)
      expect(result.html).not.toMatch(/\ssrc="https:\/\/cdn\.example\.com\/photo\.jpg"/);
    });

    it('does not block images when disabled', () => {
      const result = sanitizeHtml('<img src="https://cdn.example.com/photo.jpg">', {
        blockRemoteImages: false,
        blockTrackingPixels: false,
      });
      expect(result.blockedRemoteImageCount).toBe(0);
      expect(result.hasBlockedImages).toBe(false);
    });

    it('counts tracking pixels and remote images separately', () => {
      const html = `
        <img src="https://tracker.com/pixel.gif" width="1" height="1">
        <img src="https://cdn.example.com/photo.jpg" width="400" height="300">
        <img src="https://tracker.com/beacon.png" style="opacity: 0">
      `;
      const result = sanitizeHtml(html, { blockRemoteImages: true, blockTrackingPixels: true });
      expect(result.trackingPixelCount).toBe(2);
      expect(result.blockedRemoteImageCount).toBe(1);
    });
  });
});

describe('sanitizeHtml <style> rewriting', () => {
  // The sanitized body is parsed again (the reader's srcdoc). Markup that
  // the stylesheet rewrite lets back into a <style> element must stay text.
  const reparse = (html) => new DOMParser().parseFromString(html, 'text/html');

  for (const payload of [
    '<p>hi</p><style><@import;/style><@import;img src=x onerror=alert(1)></style>',
    '<p>hi</p><style>a{}<@import x;/style><@import x;script src=//evil.example/x.js></@import;script></style>',
    '<style>p{color:red}</style><style><@import;/style><@import;a href="javascript:alert(1)">x</a></style>',
  ]) {
    it(`keeps markup in a stylesheet from reopening HTML: ${payload.slice(0, 40)}`, () => {
      const { html } = sanitizeHtml(payload, { blockRemoteImages: false });
      const doc = reparse(html);
      expect(doc.querySelector('img[onerror], script, a[href^="javascript"]')).toBeNull();
      for (const el of doc.querySelectorAll('*')) {
        for (const attr of el.attributes) expect(attr.name.startsWith('on')).toBe(false);
      }
      expect(html).not.toMatch(/<\/style>\s*<(img|script|a)\b/i);
    });
  }

  it('keeps a child combinator and the rules around it', () => {
    const { html } = sanitizeHtml('<style>.a > .b { margin: 0 }</style><p class="a">x</p>', {
      blockRemoteImages: false,
    });
    expect(html).toContain('.a > .b');
  });
});

describe('restoreBlockedImages', () => {
  it('returns empty for falsy input', () => {
    expect(restoreBlockedImages('')).toBe('');
    expect(restoreBlockedImages(null)).toBe('');
  });

  it('restores blocked non-tracking images', () => {
    const blocked =
      '<img data-original-src="https://cdn.example.com/photo.jpg" alt="Photo" style="display: inline-block; min-width: 100px;">';
    const restored = restoreBlockedImages(blocked);
    expect(restored).toContain('src="https://cdn.example.com/photo.jpg"');
    expect(restored).not.toContain('data-original-src');
  });

  it('does not restore tracking pixels by default', () => {
    const blocked =
      '<img data-original-src="https://t.com/p.gif" data-tracking-pixel="true" style="display: none;">';
    const restored = restoreBlockedImages(blocked);
    // Should NOT restore tracking pixels — input unchanged
    expect(restored).toContain('data-tracking-pixel="true"');
    expect(restored).not.toMatch(/\ssrc="https:\/\/t\.com\/p\.gif"/);
  });

  it('restores tracking pixels when includeTrackingPixels is true', () => {
    const blocked =
      '<img data-original-src="https://t.com/p.gif" data-tracking-pixel="true" style="display: none;">';
    const restored = restoreBlockedImages(blocked, { includeTrackingPixels: true });
    expect(restored).toContain('src="https://t.com/p.gif"');
  });

  it('handles mixed blocked and unblocked images', () => {
    const html =
      '<img src="data:image/png;base64,abc"> <img data-original-src="https://cdn.example.com/img.jpg" style="min-width: 100px;">';
    const restored = restoreBlockedImages(html);
    expect(restored).toContain('data:image/png;base64,abc');
    expect(restored).toContain('src="https://cdn.example.com/img.jpg"');
  });

  it("keeps the image's own style after blocking and loading", () => {
    const { html } = sanitizeHtml(
      '<p>Hi</p><img src="https://cdn.example.com/logo.png" width="32" height="32" alt="" style="vertical-align: middle; margin-right: 8px">',
      { blockRemoteImages: true },
    );
    const restored = restoreBlockedImages(html);
    expect(restored).toContain('style="vertical-align: middle; margin-right: 8px"');
    expect(restored).not.toContain('data-original-style');
    expect(restored.match(/\sstyle=/g)).toHaveLength(1);
  });

  it('keeps image URLs with query strings intact after blocking and loading', () => {
    const { html } = sanitizeHtml(
      '<p>Hi</p><img src="https://cdn.example.com/i.png?w=600&amp;h=300" alt="Banner">',
      { blockRemoteImages: true },
    );
    const restored = restoreBlockedImages(html);
    expect(restored).toContain('src="https://cdn.example.com/i.png?w=600&amp;h=300"');
    const img = new DOMParser().parseFromString(restored, 'text/html').querySelector('img');
    expect(img.getAttribute('src')).toBe('https://cdn.example.com/i.png?w=600&h=300');
  });

  it('only puts back blocked CSS urls inside stylesheets', () => {
    const { html } = sanitizeHtml(
      '<p title="/*fe-blocked-url:https://x.example/a onmouseover=alert(1) b*/none">Hi</p><img src="https://cdn.example.com/i.png">',
      { blockRemoteImages: true },
    );
    const restored = restoreBlockedImages(html);
    const p = new DOMParser().parseFromString(restored, 'text/html').querySelector('p');
    expect(p.getAttributeNames()).toEqual(['title']);
  });
});

describe('htmlToPlainText', () => {
  it('without a DOM, reads tags that never close at once', () => {
    vi.stubGlobal('DOMParser', undefined);
    try {
      expect(htmlToPlainText('<p>Hello <b>there</b></p>')).toBe('Hello there');
      const started = performance.now();
      htmlToPlainText('<p'.repeat(50_000));
      expect(performance.now() - started).toBeLessThan(500);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns empty string for falsy input', () => {
    expect(htmlToPlainText('')).toBe('');
    expect(htmlToPlainText(null)).toBe('');
    expect(htmlToPlainText(undefined)).toBe('');
  });

  it('extracts text and drops tags', () => {
    const text = htmlToPlainText('<p>Hello <strong>world</strong></p>');
    expect(text).toContain('Hello world');
    expect(text).not.toContain('<');
  });

  it('removes scripts and styles entirely', () => {
    const text = htmlToPlainText('<style>p{color:red}</style><script>alert(1)</script><p>Body</p>');
    expect(text).toContain('Body');
    expect(text).not.toContain('alert');
    expect(text).not.toContain('color:red');
  });

  it('separates block elements with newlines', () => {
    const text = htmlToPlainText('<p>One</p><p>Two</p><p>Three</p>');
    const lines = text.split('\n').filter(Boolean);
    expect(lines).toEqual(['One', 'Two', 'Three']);
  });

  it('preserves <br> as a single newline', () => {
    const text = htmlToPlainText('Line one<br>Line two');
    expect(text).toBe('Line one\nLine two');
  });

  it('appends href next to link text when not already shown', () => {
    const text = htmlToPlainText('<a href="https://example.com">click here</a>');
    expect(text).toContain('click here');
    expect(text).toContain('<https://example.com>');
  });

  it('does not duplicate href when link text already contains the URL', () => {
    const text = htmlToPlainText('<a href="https://example.com">https://example.com</a>');
    expect(text.match(/https:\/\/example\.com/g)?.length).toBe(1);
  });

  it('replaces images with alt text', () => {
    const text = htmlToPlainText('Before<img src="x" alt="cat photo">After');
    expect(text).toContain('[cat photo]');
  });

  it('falls back to [image] when no alt is set', () => {
    const text = htmlToPlainText('<img src="x">');
    expect(text).toBe('[image]');
  });

  it('collapses excessive whitespace', () => {
    const text = htmlToPlainText('<p>A</p>\n\n\n\n<p>B</p>');
    expect(text).not.toMatch(/\n{3,}/);
  });

  it('quotes the original kept in a reply or forward', () => {
    const original = '<p>Lunch at noon?</p><p>Café on 5th</p>';
    const encoded = btoa(unescape(encodeURIComponent(original)));
    const text = htmlToPlainText(
      `<p><br></p><p class="fe-reply-attribution">On Thu, Ana wrote:</p>` +
        `<blockquote data-raw-html="${encoded}" data-raw-variant="reply"></blockquote>`,
    );
    expect(text).toBe('On Thu, Ana wrote:\n> Lunch at noon?\n> Café on 5th');
  });

  it('drops a quote whose data cannot be decoded', () => {
    const text = htmlToPlainText('<p>Hi</p><blockquote data-raw-html="%%%"></blockquote>');
    expect(text).toBe('Hi');
  });
});
