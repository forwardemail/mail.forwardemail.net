import { describe, it, expect } from 'vitest';
import {
  getSafeFilename,
  extractHeaders,
  looksLikeHtml,
  normalizeHeaders,
  buildOriginalViewerPage,
  pickOriginalContent,
  buildServerDraftPrefill,
} from '../../src/stores/mailbox-actions-helpers';
import { DARK_SURFACE } from '../../src/utils/dark-surface';

describe('getSafeFilename', () => {
  it('replaces unsafe characters with underscores and appends the suffix', () => {
    expect(getSafeFilename('Hello World!', 'eml')).toBe('Hello_World_.eml');
  });

  it('defaults to "message" for empty/whitespace subjects', () => {
    expect(getSafeFilename('', 'eml')).toBe('message.eml');
    expect(getSafeFilename('   ', 'eml')).toBe('message.eml');
    expect(getSafeFilename(undefined, 'txt')).toBe('message.txt');
  });

  it('keeps alphanumerics, dot, hyphen and underscore', () => {
    expect(getSafeFilename('re-2024_v1.2', 'eml')).toBe('re-2024_v1.2.eml');
  });

  it('strips path-unsafe characters including backslash, slash and brackets', () => {
    // The original regex bug let `\` `]` `^` through (and dropped `-`); guard it.
    expect(getSafeFilename('a\\b/c]d^e', 'eml')).toBe('a_b_c_d_e.eml');
  });
});

describe('extractHeaders', () => {
  it('returns everything before the first blank line', () => {
    expect(extractHeaders('From: a@b.com\nSubject: Hi\n\nbody text')).toBe(
      'From: a@b.com\nSubject: Hi',
    );
  });

  it('normalizes CRLF before splitting', () => {
    expect(extractHeaders('From: a@b.com\r\nSubject: Hi\r\n\r\nbody')).toBe(
      'From: a@b.com\nSubject: Hi',
    );
  });

  it('returns the whole trimmed string when there is no blank-line divider', () => {
    expect(extractHeaders('From: a@b.com\nSubject: Hi')).toBe('From: a@b.com\nSubject: Hi');
  });

  it('returns empty for empty input', () => {
    expect(extractHeaders('')).toBe('');
  });
});

describe('looksLikeHtml', () => {
  it('detects html/body tags', () => {
    expect(looksLikeHtml('<html><body>hi</body></html>')).toBe(true);
    expect(looksLikeHtml('prefix <body class="x">')).toBe(true);
  });

  it('is false for plain text or partial words', () => {
    expect(looksLikeHtml('just some text')).toBe(false);
    expect(looksLikeHtml('the htmlish word bodysuit')).toBe(false);
  });
});

describe('normalizeHeaders', () => {
  it('trims a string passthrough', () => {
    expect(normalizeHeaders('  From: a@b.com  ')).toBe('From: a@b.com');
  });

  it('joins an array with newlines', () => {
    expect(normalizeHeaders(['From: a@b.com', 'To: c@d.com'])).toBe('From: a@b.com\nTo: c@d.com');
  });

  it('renders an object, comma-joining array values', () => {
    expect(normalizeHeaders({ From: 'a@b.com', References: ['<1>', '<2>'] })).toBe(
      'From: a@b.com\nReferences: <1>, <2>',
    );
  });

  it('writes parsed address, date and structured values as text, not [object Object]', () => {
    const text = normalizeHeaders({
      from: { value: [{ address: 'a@example.com', name: 'A' }], text: 'A <a@example.com>' },
      to: { value: [{ address: 'b@example.com', name: '' }] },
      date: new Date('2026-12-04T09:39:13Z'),
      'content-type': {
        value: 'multipart/encrypted',
        params: { protocol: 'application/pgp-encrypted' },
      },
    });
    expect(text).not.toContain('[object Object]');
    expect(text).toBe(
      [
        'from: A <a@example.com>',
        'to: b@example.com',
        'date: Fri, 04 Dec 2026 09:39:13 GMT',
        'content-type: multipart/encrypted; protocol="application/pgp-encrypted"',
      ].join('\n'),
    );
  });

  it('falls back to parsing the raw header block when given a header-like string', () => {
    expect(normalizeHeaders(null, 'From: a@b.com\nSubject: Hi\n\nbody')).toBe(
      'From: a@b.com\nSubject: Hi',
    );
  });

  it('returns empty when the fallback raw has no header-looking lines', () => {
    expect(normalizeHeaders(null, 'just a body with no headers')).toBe('');
  });
});

describe('pickOriginalContent', () => {
  it('prefers raw, then body, then textContent', () => {
    expect(pickOriginalContent({ raw: 'R', body: 'B', textContent: 'T' })).toBe('R');
    expect(pickOriginalContent({ body: 'B', textContent: 'T' })).toBe('B');
    expect(pickOriginalContent({ textContent: 'T' })).toBe('T');
  });

  it('returns empty for null/empty content', () => {
    expect(pickOriginalContent(null)).toBe('');
    expect(pickOriginalContent({})).toBe('');
  });
});

describe('buildOriginalViewerPage', () => {
  it('embeds the message data as JSON and derives the download filename', () => {
    const page = buildOriginalViewerPage({
      raw: 'RAW SOURCE',
      headers: 'H',
      subject: 'My Subject',
    });
    expect(page).toContain('"raw":"RAW SOURCE"');
    expect(page).toContain('"filename":"My_Subject.eml"');
  });

  it('HTML-escapes the subject in the <h1> (no markup injection)', () => {
    const page = buildOriginalViewerPage({ subject: '<img src=x onerror=alert(1)>' });
    expect(page).toContain('<h1>&lt;img src=x onerror=alert(1)&gt;</h1>');
    expect(page).not.toContain('<h1><img');
  });

  it('escapes </ sequences in embedded data so it cannot break out of <script>', () => {
    const page = buildOriginalViewerPage({ raw: '</script><script>alert(1)</script>' });
    // Only the page's own closing </script> tag remains literal; the data's are escaped.
    expect(page.split('</script>').length - 1).toBe(1);
    expect(page).toContain('\\u003c/script>');
  });

  it('keeps the viewer script intact when the source opens an HTML comment', () => {
    const page = buildOriginalViewerPage({ raw: '<!--<script>x</script>' });
    const script = page.slice(page.indexOf('<script>') + '<script>'.length);
    // No "<" from the data reaches the script body, so "<!--" cannot change
    // how the HTML parser finds the closing tag.
    expect(script.slice(0, script.indexOf('</script>'))).not.toContain('<!--');
  });

  it('includes dark-surface tokens only when not in light mode', () => {
    const dark = buildOriginalViewerPage({ isLightMode: false });
    const light = buildOriginalViewerPage({ isLightMode: true });
    expect(dark).toContain(`background: ${DARK_SURFACE.surface}`);
    expect(light).not.toContain(`background: ${DARK_SURFACE.surface}`);
  });

  it('embeds raw source into the page data', () => {
    const page = buildOriginalViewerPage({ raw: 'Subject: test\r\n\r\nHello body' });
    expect(page).toContain('Subject: test');
  });

  // The page itself, run: what a reader sees and what each button gives.
  const openPage = (options) => {
    const page = buildOriginalViewerPage(options);
    const doc = new DOMParser().parseFromString(page, 'text/html');
    const downloads = [];
    const script = doc.querySelector('script').textContent;
    const fakeUrl = {
      createObjectURL: (blob) => (downloads.push(blob), 'blob:x'),
      revokeObjectURL() {},
    };
    // (the page's own script, run against its document)
    new Function('document', 'URL', 'navigator', script)(doc, fakeUrl, {
      clipboard: { writeText: async () => {} },
    });
    return { doc, downloads };
  };

  it('lists the headers as rows, folded lines joined, and finds one', () => {
    const { doc } = openPage({
      raw: 'From: a@example.com\r\nSubject: Hi\r\nX-Long: one\r\n two\r\n\r\nbody',
    });
    const rows = [...doc.querySelectorAll('#headerRows tr')].map((row) =>
      [...row.children].map((cell) => cell.textContent),
    );
    expect(rows).toEqual([
      ['From', 'a@example.com'],
      ['Subject', 'Hi'],
      ['X-Long', 'one two'],
    ]);
    const filter = doc.getElementById('filter');
    filter.value = 'subj';
    filter.dispatchEvent(new Event('input'));
    expect([...doc.querySelectorAll('#headerRows tr')].map((row) => row.hidden)).toEqual([
      true,
      false,
      true,
    ]);
  });

  it('offers the source and the decrypted source of an encrypted message, each to download', () => {
    const { doc, downloads } = openPage({
      raw: 'Subject: Hi\r\nContent-Type: multipart/encrypted\r\n\r\nciphertext',
      decryptedRaw: 'Subject: Hi\r\nContent-Type: text/plain\r\n\r\nHello',
      subject: 'Hi',
    });
    expect(doc.getElementById('tab-decrypted').hidden).toBe(false);
    expect(doc.getElementById('encryptedNote').hidden).toBe(false);
    expect(doc.getElementById('decryptedText').textContent).toContain('Hello');
    doc.getElementById('downloadSource').click();
    doc.getElementById('downloadDecrypted').click();
    expect(downloads).toHaveLength(2);
    expect(downloads.map((blob) => blob.type)).toEqual(['message/rfc822', 'message/rfc822']);
    const names = [...doc.querySelectorAll('#toast')].map((toast) => toast.textContent);
    expect(names.at(-1)).toBe('Downloading Hi-decrypted.eml');
  });

  it('shows no decrypted tab for a message that is not encrypted', () => {
    const { doc } = openPage({ raw: 'Subject: Hi\r\n\r\nHello' });
    expect(doc.getElementById('tab-decrypted').hidden).toBe(true);
    expect(doc.getElementById('encryptedNote').hidden).toBe(true);
  });

  it('shows decrypted text as text, never as markup', () => {
    const { doc } = openPage({
      raw: 'Subject: Hi\r\nContent-Type: multipart/encrypted\r\n\r\nciphertext',
      decrypted: '<p>Hello <img src="https://t.example/p"></p>',
    });
    expect(doc.getElementById('tab-decrypted').textContent).toBe('Decrypted text');
    expect(doc.getElementById('decryptedText').textContent).toBe('Hello');
    expect(doc.querySelector('main img')).toBeNull();
    expect(doc.getElementById('downloadDecrypted').hidden).toBe(true);
  });
});

// A draft that reached the Drafts folder from another client or the API has
// no local record, so everything compose needs comes off the list row and,
// when fetched, the server detail. The row is a display rendering: joined
// recipient strings, no body, no files.
describe('buildServerDraftPrefill', () => {
  const row = {
    id: 'msg-1',
    folder: 'Drafts',
    subject: 'Quarterly numbers',
    to: '"Ada Lovelace" <ada@example.com>, bob@example.com',
    cc: 'carol@example.com',
    bcc: '"Dee, Dana" <dana@example.com>',
    reply_to: 'replies@example.com',
    in_reply_to: '<orig@example.com>',
    references: '<root@example.com> <orig@example.com>',
  };

  it('splits the joined recipient strings into one entry per address', () => {
    const prefill = buildServerDraftPrefill({ msg: row, apiId: 'srv-1' });

    expect(prefill.to).toEqual(['Ada Lovelace <ada@example.com>', 'bob@example.com']);
    expect(prefill.cc).toEqual(['carol@example.com']);
    // The comma inside the quoted display name is not a separator, and the
    // quotes stay because the chip text is parsed again as an address on send.
    expect(prefill.bcc).toEqual(['"Dee, Dana" <dana@example.com>']);
  });

  it('carries reply-to and the threading headers from the row', () => {
    const prefill = buildServerDraftPrefill({ msg: row, apiId: 'srv-1' });

    expect(prefill.replyTo).toBe('replies@example.com');
    expect(prefill.inReplyTo).toBe('<orig@example.com>');
    expect(prefill.references).toBe('<root@example.com> <orig@example.com>');
  });

  it('binds compose to the server message and the row for cleanup', () => {
    const prefill = buildServerDraftPrefill({ msg: row, apiId: 'srv-1' });

    expect(prefill.serverDraftId).toBe('srv-1');
    expect(prefill.sourceMessageId).toBe('msg-1');
    expect(prefill.subject).toBe('Quarterly numbers');
  });

  // Lightweight list rows come without address fields at all, so the detail
  // fetch is the only source. Its parsed headers are the mailparser shape.
  it('falls back to the detail for recipients and headers the row lacks', () => {
    const bare = { id: 'msg-2', folder: 'Drafts', subject: 'Re: thread' };
    const detail = {
      nodemailer: {
        to: { value: [{ name: 'Ada', address: 'ada@example.com' }] },
        cc: { value: [{ address: 'carol@example.com' }] },
        inReplyTo: '<orig@example.com>',
        references: ['<root@example.com>', '<orig@example.com>'],
        headers: { 'reply-to': 'replies@example.com' },
      },
    };

    const prefill = buildServerDraftPrefill({ msg: bare, apiId: 'srv-2', detail });

    expect(prefill.to).toEqual(['Ada <ada@example.com>']);
    expect(prefill.cc).toEqual(['carol@example.com']);
    expect(prefill.bcc).toEqual([]);
    expect(prefill.replyTo).toBe('replies@example.com');
    expect(prefill.inReplyTo).toBe('<orig@example.com>');
    expect(prefill.references).toBe('<root@example.com> <orig@example.com>');
  });

  it('prefers the detail recipients over the row rendering when both exist', () => {
    const detail = { nodemailer: { to: { value: [{ address: 'only@example.com' }] } } };

    const prefill = buildServerDraftPrefill({ msg: row, apiId: 'srv-1', detail });

    expect(prefill.to).toEqual(['only@example.com']);
  });

  it('hands over html when there is one and attachments untouched', () => {
    const attachments = [{ name: 'a.txt', contentType: 'text/plain', content: 'aGk=', size: 2 }];

    const prefill = buildServerDraftPrefill({
      msg: row,
      apiId: 'srv-1',
      html: '<p>Hello</p>',
      text: 'Hello',
      attachments,
    });

    expect(prefill.html).toBe('<p>Hello</p>');
    expect(prefill.text).toBeUndefined();
    expect(prefill.attachments).toBe(attachments);
  });

  // Compose ignores a text prefill unless it is already in plain-text mode,
  // which a fresh open never is; a text-only draft has to arrive as HTML.
  it('converts a text-only body to escaped paragraphs', () => {
    const prefill = buildServerDraftPrefill({ msg: row, apiId: 'srv-1', text: 'a < b\nline 2' });

    expect(prefill.html).toBe('<p>a &lt; b</p><p>line 2</p>');
  });

  it('omits the optional keys rather than passing empty strings', () => {
    const prefill = buildServerDraftPrefill({ msg: { id: 'x', subject: '' }, apiId: 'x' });

    expect(prefill).toEqual({
      to: [],
      cc: [],
      bcc: [],
      subject: '',
      attachments: [],
      sourceMessageId: 'x',
      serverDraftId: 'x',
    });
  });
});

describe('buildOriginalViewerPage hardening', () => {
  it('keeps hostile message source inside the data, not the page', async () => {
    const { buildOriginalViewerPage } = await import('../../src/stores/mailbox-actions-helpers');
    const hostile =
      'Subject: x\n\n</script><script>window.pwned=1</script><img src=https://t.example/p>';
    const page = buildOriginalViewerPage({ raw: hostile, headers: '', subject: '<b>&</b>' });

    // Exactly one script element: the viewer's own.
    expect(page.match(/<script>/g)).toHaveLength(1);
    expect(page).not.toContain('</script><script>window.pwned');
    // Remote fetches (tracking pixels in a decrypted HTML body) are refused.
    expect(page).toMatch(/Content-Security-Policy" content="[^"]*img-src 'none';/);
    expect(page).toContain('<h1>&lt;b&gt;&amp;&lt;/b&gt;</h1>');
  });
});

// A message with no HTML part is cached as its text inside a <pre>. Opened
// as a draft that way it became one code block in the editor.
describe('a draft whose cached body is a text part', () => {
  const draft = { id: 'd1', subject: 'Re: JMAP', to: 'a@example.com' };
  const TEXT = 'Hi,\n\nJMAP is a separate protocol.\nIt has its own API.\n\nBest,\nSupport';
  const escaped = TEXT.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const PARAGRAPHS =
    '<p>Hi,</p><p></p><p>JMAP is a separate protocol.</p><p>It has its own API.</p>' +
    '<p></p><p>Best,</p><p>Support</p>';

  it('opens as paragraphs when the cache holds the bare <pre>', () => {
    const html = `<pre style="white-space:pre-wrap">${escaped}\n</pre>`;
    expect(buildServerDraftPrefill({ msg: draft, apiId: 'd1', html }).html).toBe(PARAGRAPHS);
  });

  it('opens as paragraphs when the body came from the open message in the reader', () => {
    const html =
      `<div class="fe-message-canvas"><pre style="white-space:pre-wrap">${escaped}\n</pre>` +
      '<!--fe-remote-images-blocked--></div>';
    expect(buildServerDraftPrefill({ msg: draft, apiId: 'd1', html }).html).toBe(PARAGRAPHS);
  });

  it('keeps text that looks like markup as text', () => {
    const html = '<pre style="white-space:pre-wrap">use &lt;b&gt; for bold</pre>';
    expect(buildServerDraftPrefill({ msg: draft, apiId: 'd1', html }).html).toBe(
      '<p>use &lt;b&gt; for bold</p>',
    );
  });

  it('leaves an HTML draft that uses <pre> for code alone', () => {
    for (const html of [
      '<p>Run this:</p><pre>npm test</pre>',
      '<pre><code>npm test</code></pre>',
      '<div>Note <pre>npm test</pre></div>',
    ]) {
      expect(buildServerDraftPrefill({ msg: draft, apiId: 'd1', html }).html).toBe(html);
    }
  });
});
