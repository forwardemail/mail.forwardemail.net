/**
 * Print a message the way Gmail and Thunderbird do: a page of its own with
 * the account at the top, the subject, a From / To / Cc / Date block, the
 * body and the names of its attachments, and the print dialog opened on it.
 *
 * The page is a new tab (about:blank, written here) so the reader's layout,
 * sidebar and toolbars stay out of it; where a tab cannot be opened (a popup
 * blocker, the desktop and mobile apps) it is a hidden frame in this page.
 *
 * The page shares the app's origin, so nothing in it runs: its CSP allows no
 * script at all, every header field goes in as text, and the body (already
 * sanitized for the reader) sits in a shadow root, where its CSS cannot
 * restyle the header or the page. The app calls print() itself.
 */
import { i18n } from './i18n';
import { REMOTE_IMAGES_BLOCKED_MARKER } from './remote-images-marker';
import { pauseRendererWatchdog } from './tauri-bridge.js';

export interface PrintableAttachment {
  name: string;
  size?: string;
}

export interface PrintableMessage {
  subject?: string;
  from?: string;
  to?: string;
  cc?: string;
  date?: string | number | Date | null;
  /** The sanitized HTML the reader shows. */
  html?: string;
  /** With plainText: the text to print. */
  text?: string;
  plainText?: boolean;
  attachments?: PrintableAttachment[];
  /** The signed-in account, at the top of the page. */
  account?: string;
}

// (how long the dialog waits for the message's pictures)
const IMAGE_WAIT_MS = 3000;

const PAGE_STYLES = `
  @page { margin: 14mm 12mm; }
  html { background: #fff; }
  body {
    margin: 0 auto;
    max-width: 960px;
    padding: 16px;
    color: #202124;
    font: 13px/1.45 Arial, Helvetica, sans-serif;
    -webkit-text-size-adjust: 100%;
  }
  @media print { body { padding: 0; max-width: none; } }
  .fe-print-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding-bottom: 10px;
    border-bottom: 1px solid #c4c7c5;
  }
  .fe-print-brand {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 18px;
    font-weight: 600;
  }
  .fe-print-brand img { width: 26px; height: 26px; }
  .fe-print-account { color: #5f6368; font-weight: 600; text-align: right; overflow-wrap: anywhere; }
  .fe-print-subject {
    margin: 14px 0 2px;
    font-size: 17px;
    font-weight: 700;
    overflow-wrap: anywhere;
  }
  .fe-print-count {
    color: #5f6368;
    font-size: 12px;
    padding-bottom: 10px;
    border-bottom: 1px solid #c4c7c5;
  }
  .fe-print-headers {
    margin: 12px 0 18px;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .fe-print-row { display: flex; justify-content: space-between; gap: 16px; }
  .fe-print-from { font-weight: 700; overflow-wrap: anywhere; }
  .fe-print-date { white-space: nowrap; }
  .fe-print-to, .fe-print-cc { overflow-wrap: anywhere; }
  .fe-print-label { color: #5f6368; }
  /* The message cannot place anything over the header above it: the transform
     makes this the box that absolute and fixed positions count from. Set outside
     its shadow root, where its own CSS cannot undo it. (not contain: layout,
     which would cut a wide email off instead of shrinking it to the paper) */
  .fe-print-frame { display: flow-root; transform: translate(0); overflow-y: clip; }
  .fe-print-attachments {
    margin-top: 20px;
    padding-top: 10px;
    border-top: 1px solid #c4c7c5;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .fe-print-attachments h2 { margin: 0 0 6px; font-size: 13px; }
  .fe-print-attachments ul { margin: 0; padding-left: 18px; }
  .fe-print-attachments li { overflow-wrap: anywhere; }
  .fe-print-size { color: #5f6368; }
  [hidden] { display: none !important; }
`;

// Inside the body's shadow root: keep the message's own look, but fit it to
// the page (wide tables and pictures shrink, long words and links wrap).
const BODY_STYLES = `
  :host { display: block; }
  .fe-print-content {
    color: #202124;
    font: 13px/1.5 Arial, Helvetica, sans-serif;
    overflow-wrap: anywhere;
  }
  .fe-print-content img, .fe-print-content video { max-width: 100% !important; height: auto !important; }
  .fe-print-content table { max-width: 100% !important; }
  .fe-print-content pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  .fe-print-content blockquote {
    margin: 8px 0 8px 4px;
    padding-left: 10px;
    border-left: 2px solid #c4c7c5;
    color: #5f6368;
  }
  /* (the reader's "Show quoted text" button: on paper, the quote shows) */
  .fe-quote-toggle { display: none !important; }
  .fe-quote-content { display: block !important; }
  .fe-print-plaintext {
    margin: 0;
    font: 12.5px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
`;

const DATE_FORMAT: Intl.DateTimeFormatOptions = {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
};

/** "Thu, Dec 10, 2026, 7:49 AM", or '' for no date or a bad one. */
export function formatPrintDate(value: PrintableMessage['date']): string {
  if (value === null || value === undefined || value === '') return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(undefined, DATE_FORMAT).format(date);
}

function shell(remoteImagesBlocked: boolean): string {
  // Pictures the reader showed: inline ones (data:, blob:) always, remote
  // ones only when the user let them load. 'self' is the logo.
  const imgSrc = remoteImagesBlocked ? "'self' data: blob:" : "'self' data: blob: https:";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src ${imgSrc}; font-src data:; media-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Print</title>
<style>${PAGE_STYLES}</style>
</head>
<body>
<header class="fe-print-top">
  <div class="fe-print-brand"><img src="/icons/favicon.svg" alt=""><span>Forward Email</span></div>
  <div class="fe-print-account"></div>
</header>
<h1 class="fe-print-subject"></h1>
<div class="fe-print-count">1 message</div>
<article class="fe-print-message">
  <div class="fe-print-headers">
    <div class="fe-print-row"><span class="fe-print-from"></span><span class="fe-print-date"></span></div>
    <div class="fe-print-to"><span class="fe-print-label">To: </span><span class="fe-print-value"></span></div>
    <div class="fe-print-cc"><span class="fe-print-label">Cc: </span><span class="fe-print-value"></span></div>
  </div>
  <div class="fe-print-frame"><div class="fe-print-body"></div></div>
  <section class="fe-print-attachments" hidden>
    <h2></h2>
    <ul></ul>
  </section>
</article>
</body>
</html>`;
}

/**
 * Write the print page for `msg` into `doc` (a new tab's or a frame's
 * document, empty). Every field of the message is set as text.
 */
export function writePrintDocument(doc: Document, msg: PrintableMessage): void {
  const html = msg.html || '';
  doc.open();
  doc.write(shell(html.includes(REMOTE_IMAGES_BLOCKED_MARKER)));
  doc.close();

  const subject = (msg.subject || '').trim() || '(no subject)';
  doc.title = subject;
  const setText = (selector: string, value: string) => {
    const el = doc.querySelector(selector);
    if (el) el.textContent = value;
  };
  setText('.fe-print-account', msg.account || '');
  setText('.fe-print-subject', subject);
  setText('.fe-print-from', msg.from || '');
  setText('.fe-print-date', formatPrintDate(msg.date));
  for (const [field, value] of [
    ['to', msg.to],
    ['cc', msg.cc],
  ] as const) {
    const row = doc.querySelector<HTMLElement>(`.fe-print-${field}`);
    if (!row) continue;
    if (value) row.querySelector('.fe-print-value')!.textContent = value;
    else row.hidden = true;
  }

  const files = (msg.attachments || []).filter((att) => att?.name);
  const section = doc.querySelector<HTMLElement>('.fe-print-attachments');
  if (section && files.length) {
    section.hidden = false;
    section.querySelector('h2')!.textContent =
      files.length === 1 ? '1 attachment' : `${files.length} attachments`;
    const list = section.querySelector('ul')!;
    for (const att of files) {
      const item = doc.createElement('li');
      item.append(att.name);
      if (att.size) {
        const size = doc.createElement('span');
        size.className = 'fe-print-size';
        size.textContent = ` (${att.size})`;
        item.append(size);
      }
      list.append(item);
    }
  }

  const host = doc.querySelector<HTMLElement>('.fe-print-body');
  if (!host) return;
  const root = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style');
  style.textContent = BODY_STYLES;
  const content = doc.createElement('div');
  content.className = 'fe-print-content';
  if (msg.plainText) {
    const pre = doc.createElement('pre');
    pre.className = 'fe-print-plaintext';
    pre.textContent = msg.text || '';
    content.append(pre);
  } else {
    content.innerHTML = html;
  }
  root.append(style, content);
}

/** Resolves once the page's pictures have loaded or failed, or after `ms`. */
function picturesLoaded(doc: Document, ms = IMAGE_WAIT_MS): Promise<void> {
  const images = [
    ...doc.images,
    ...(doc.querySelector('.fe-print-body')?.shadowRoot?.querySelectorAll('img') || []),
  ].filter((img) => !img.complete);
  const loads = images.map(
    (img) =>
      new Promise<void>((resolve) => {
        img.addEventListener('load', () => resolve(), { once: true });
        img.addEventListener('error', () => resolve(), { once: true });
      }),
  );
  return Promise.race([
    Promise.all(loads).then(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
  ]);
}

/**
 * Open the print page for `msg` and its print dialog. A new tab where one can
 * be opened (`useTab`), else a hidden frame here, removed after printing.
 */
export async function printMessage(
  msg: PrintableMessage,
  { useTab = true }: { useTab?: boolean } = {},
): Promise<void> {
  let target: Window | null = null;
  let frame: HTMLIFrameElement | null = null;
  if (useTab) {
    let opened: Window | null = null;
    try {
      opened = window.open('', '_blank');
      // (a blocked popup, or a window this page cannot write to)
      if (opened?.document) target = opened;
    } catch {
      // cross-origin: reading its document threw
    }
    if (opened && !target) {
      try {
        opened.close();
      } catch {
        // already gone
      }
    }
  }
  if (!target) {
    frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText =
      'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    document.body.append(frame);
    target = frame.contentWindow;
    if (!target) {
      frame.remove();
      throw new Error(i18n.t('ui.utils.system.printUnavailable'));
    }
  }

  writePrintDocument(target.document, msg);
  // (nothing in the page needs the app: cut the tab's way back to it)
  if (!frame) {
    try {
      target.opener = null;
    } catch {
      // read-only in some engines
    }
  }

  await picturesLoaded(target.document);
  await pauseRendererWatchdog();
  if (frame) {
    const remove = () => setTimeout(() => frame?.remove(), 0);
    target.addEventListener('afterprint', remove, { once: true });
    // (and if the engine never says the dialog closed)
    setTimeout(remove, 60_000);
  }
  target.focus();
  target.print();
}
