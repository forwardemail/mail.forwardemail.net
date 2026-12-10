import { afterEach, describe, expect, it } from 'vitest';
import { formatPrintDate, writePrintDocument } from '../../src/utils/print-message';
import { REMOTE_IMAGES_BLOCKED_MARKER } from '../../src/utils/remote-images-marker';

// A frame's document to write the page into, as printMessage does where no
// tab can be opened.
const frames: HTMLIFrameElement[] = [];
function blankDocument(): Document {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  frames.push(frame);
  return frame.contentDocument!;
}
afterEach(() => {
  for (const frame of frames.splice(0)) frame.remove();
});

const csp = (doc: Document) =>
  doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') || '';

describe('writePrintDocument', () => {
  it('sets every field of the message as text, never as markup', () => {
    const doc = blankDocument();
    const evil = '<img src=x onerror="alert(1)">';
    writePrintDocument(doc, {
      subject: `Hi ${evil}`,
      from: `Eve ${evil} <eve@example.com>`,
      to: `Bob ${evil}`,
      cc: evil,
      account: evil,
      attachments: [{ name: `${evil}.pdf`, size: `${evil}` }],
      html: '<p>Body</p>',
      date: '2026-12-10T13:49:00Z',
    });
    expect(doc.title).toBe(`Hi ${evil}`);
    expect(doc.querySelector('.fe-print-subject')?.textContent).toBe(`Hi ${evil}`);
    expect(doc.querySelector('.fe-print-from')?.textContent).toBe(`Eve ${evil} <eve@example.com>`);
    expect(doc.querySelector('.fe-print-account')?.textContent).toBe(evil);
    expect(doc.querySelector('.fe-print-attachments li')?.textContent).toContain(`${evil}.pdf`);
    // (the logo is the page's only picture outside the message)
    expect(doc.querySelectorAll('img')).toHaveLength(1);
    expect(doc.querySelectorAll('[onerror]')).toHaveLength(0);
  });

  it('runs nothing: no script source at all, whatever the message holds', () => {
    const doc = blankDocument();
    writePrintDocument(doc, { subject: 'x', html: '<p>hi</p>' });
    const policy = csp(doc);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("script-src 'none'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("base-uri 'none'");
    expect(doc.querySelectorAll('script')).toHaveLength(0);
  });

  it('loads remote pictures only when the reader showed them', () => {
    const shown = blankDocument();
    writePrintDocument(shown, { html: '<img src="https://example.com/a.png">' });
    expect(csp(shown)).toMatch(/img-src [^;]*https:/);

    const blocked = blankDocument();
    writePrintDocument(blocked, { html: `<p>hi</p>${REMOTE_IMAGES_BLOCKED_MARKER}` });
    expect(csp(blocked)).toMatch(/img-src 'self' data: blob:;/);
  });

  it('puts the message in a shadow root, where its CSS cannot reach the page', () => {
    const doc = blankDocument();
    writePrintDocument(doc, {
      subject: 'Styled',
      html: '<style>.fe-print-subject { display: none }</style><p class="x">Hello</p>',
    });
    const root = doc.querySelector('.fe-print-body')?.shadowRoot;
    expect(root?.querySelector('.fe-print-content p.x')?.textContent).toBe('Hello');
    // (the page's own subject is outside it)
    expect(root?.querySelector('.fe-print-subject')).toBeNull();
    expect(doc.querySelector('.fe-print-body p')).toBeNull();
  });

  it('prints the text when the reader shows text, as text', () => {
    const doc = blankDocument();
    writePrintDocument(doc, {
      subject: 'Plain',
      html: '<p>ignored</p>',
      plainText: true,
      text: 'Line one\n<b>not bold</b>',
    });
    const pre = doc.querySelector('.fe-print-body')?.shadowRoot?.querySelector('pre');
    expect(pre?.textContent).toBe('Line one\n<b>not bold</b>');
    expect(pre?.querySelector('b')).toBeNull();
  });

  it('leaves out the rows it has nothing for', () => {
    const doc = blankDocument();
    writePrintDocument(doc, { subject: '', from: 'a@example.com', to: 'b@example.com' });
    expect(doc.title).toBe('(no subject)');
    expect(doc.querySelector<HTMLElement>('.fe-print-to')?.hidden).toBe(false);
    expect(doc.querySelector<HTMLElement>('.fe-print-cc')?.hidden).toBe(true);
    expect(doc.querySelector<HTMLElement>('.fe-print-attachments')?.hidden).toBe(true);
  });

  it('counts the attachments', () => {
    const doc = blankDocument();
    writePrintDocument(doc, {
      attachments: [{ name: 'a.pdf', size: '2 KB' }, { name: 'b.png' }, { name: '' }],
    });
    expect(doc.querySelector('.fe-print-attachments h2')?.textContent).toBe('2 attachments');
    expect(
      [...doc.querySelectorAll('.fe-print-attachments li')].map((li) => li.textContent),
    ).toEqual(['a.pdf (2 KB)', 'b.png']);
  });
});

describe('formatPrintDate', () => {
  it('formats a date, and gives nothing for no date or a bad one', () => {
    expect(formatPrintDate('2026-12-10T13:49:00Z')).toMatch(/2026/);
    expect(formatPrintDate(undefined)).toBe('');
    expect(formatPrintDate('')).toBe('');
    expect(formatPrintDate('not a date')).toBe('');
  });
});
