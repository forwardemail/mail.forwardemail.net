// Pure seams extracted from mailboxActions.ts so they can be unit-tested without
// loading the store graph (mailboxActions imports Remote/db/Local/stores at
// module load). This first slice is the "View Original / Download .eml" cluster:
// header extraction + the standalone HTML viewer page. They have no
// Remote/db/Local/store dependencies — only the DARK_SURFACE token map.
//
// Security-relevant bits pinned by tests/unit/mailbox-actions-helpers.test.ts:
// the `</`-sequence escape that stops embedded message data from breaking out of
// the <script> tag, and the subject `<`/`>` escaping in the page <h1>.
import { DARK_SURFACE, LIGHT_SURFACE } from '../utils/dark-surface';
import { displayAddresses, extractAddressList } from '../utils/address';

/**
 * Sanitize a subject into a safe download filename. Keeps alphanumerics plus
 * `-_.`; everything else collapses to `_`.
 *
 * NB the character class is `[^a-z0-9_.-]`, NOT the original `[^a-z0-9\\-_.]`:
 * in the latter the `\\-_` is parsed as the RANGE `\`–`_`, which (a) excluded
 * the literal hyphen the author meant to keep and (b) let `\`, `]`, `^` through
 * — backslash in particular is unwanted in a download filename. Fixed during the
 * extraction; pinned by tests/unit/mailbox-actions-helpers.test.ts.
 */
export const getSafeFilename = (subject = '', suffix = 'eml'): string => {
  const base = subject?.trim() || 'message';
  return `${base.replace(/[^a-z0-9_.-]+/gi, '_') || 'message'}.${suffix}`;
};

/** The header block of a raw RFC822 message — everything before the blank line. */
export const extractHeaders = (raw = ''): string => {
  if (!raw) return '';
  const normalized = raw.replace(/\r\n/g, '\n');
  const dividerIndex = normalized.indexOf('\n\n');
  return dividerIndex === -1 ? normalized.trim() : normalized.slice(0, dividerIndex).trim();
};

/** Cheap heuristic for whether a payload is already HTML (vs. raw source). */
export const looksLikeHtml = (raw = ''): boolean =>
  /<html[\s>]/i.test(raw) || /<body[\s>]/i.test(raw);

// The text of one header value in the shapes the API and the cache give
// them: a string, a list, a date, an address list ({ text } or { value: [...] }
// from the parser) or a structured value ({ value, params }), never
// "[object Object]".
const headerValueText = (value: unknown, depth = 0): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toUTCString();
  if (depth > 4) return '';
  if (Array.isArray(value)) {
    return value
      .map((item) => headerValueText(item, depth + 1))
      .filter(Boolean)
      .join(', ');
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.text === 'string') return record.text;
    if (typeof record.address === 'string') {
      const name = typeof record.name === 'string' ? record.name : '';
      return name ? `${name} <${record.address}>` : record.address;
    }
    if ('value' in record) {
      const main = headerValueText(record.value, depth + 1);
      const params =
        record.params && typeof record.params === 'object'
          ? Object.entries(record.params as Record<string, unknown>)
              .map(([key, param]) => `${key}=${JSON.stringify(headerValueText(param, depth + 1))}`)
              .join('; ')
          : '';
      return params ? `${main}; ${params}` : main;
    }
  }
  return '';
};

/**
 * Coerce the various header shapes the API/cache return (string, string[],
 * header object) into a single header text block, falling back to parsing the
 * header block out of the raw source.
 */
export const normalizeHeaders = (rawHeaders: unknown, fallbackRaw = ''): string => {
  if (typeof rawHeaders === 'string') return rawHeaders.trim();
  if (Array.isArray(rawHeaders)) return rawHeaders.join('\n').trim();
  if (rawHeaders instanceof Map) rawHeaders = Object.fromEntries(rawHeaders);
  if (rawHeaders && typeof rawHeaders === 'object') {
    return Object.entries(rawHeaders as Record<string, unknown>)
      .map(([key, value]) => `${key}: ${headerValueText(value)}`)
      .join('\n')
      .trim();
  }
  const extracted = extractHeaders(fallbackRaw);
  if (extracted && /^[\w-]+\s*:/m.test(extracted)) return extracted;
  return '';
};

/** Whether text is an RFC 822 message: it starts with a header field. */
export const looksLikeRawMessage = (text: unknown): text is string =>
  typeof text === 'string' && /^[!-9;-~]+[ \t]*:/.test(text) && !/^\s*</.test(text);

// The header fields of a header block, each with its folded lines.
const headerFieldsOf = (block: string, newline: string): string[] => {
  const fields: string[] = [];
  for (const line of block.split(newline)) {
    if (/^[ \t]/.test(line) && fields.length) fields[fields.length - 1] += newline + line;
    else if (line) fields.push(line);
  }
  return fields;
};

/**
 * The message as it reads decrypted: `raw` with its encrypted content
 * replaced by `plaintext`, what decrypting it gave.
 *
 * PGP/MIME (RFC 3156, as Forward Email encrypts a mailbox's mail and as
 * other clients send): the decrypted part is a MIME entity with its own
 * Content-Type, which takes the place of the outer fields that describe the
 * encryption. Its body, from the blank line on, is the body as it was before
 * it was encrypted. Inline PGP: a text body that is one armored block is
 * replaced. '' when `raw` is neither.
 */
export const decryptedSource = (raw: string, plaintext: string): string => {
  if (!raw || !plaintext || typeof raw !== 'string' || typeof plaintext !== 'string') return '';
  const newline = raw.includes('\r\n') ? '\r\n' : '\n';
  const divider = raw.indexOf(newline + newline);
  if (divider === -1) return '';
  const fields = headerFieldsOf(raw.slice(0, divider), newline);
  const body = raw.slice(divider + newline.length * 2);
  const contentType = fields.find((field) => /^content-type[ \t]*:/i.test(field)) || '';
  if (/^content-type[ \t]*:[ \t]*multipart\/encrypted/i.test(contentType)) {
    const kept = fields.filter(
      (field) =>
        !/^content-(?:type|transfer-encoding)[ \t]*:/i.test(field) &&
        !/^content-description[ \t]*:[ \t]*openpgp encrypted message[ \t]*$/i.test(field),
    );
    const head = kept.join(newline);
    // (no header fields of its own: the blank line ends the outer ones, as
    //  a mailbox writes it, or the entity starts with its own, RFC 3156)
    if (/^\r?\n\r?\n/.test(plaintext)) return head + plaintext;
    if (/^\r?\n/.test(plaintext)) return head + newline + plaintext;
    if (looksLikeRawMessage(plaintext)) return head + newline + plaintext;
    // (text, not MIME, as some clients encrypt)
    return `${head}${newline}Content-Type: text/plain; charset=utf-8${newline}${newline}${plaintext}`;
  }
  // (inline PGP: a text body that is the armored block, not a message that
  //  quotes or forwards one)
  const armor = /^\s*-----BEGIN PGP MESSAGE-----[\s\S]*?-----END PGP MESSAGE-----\s*$/;
  if (
    (!contentType || /^content-type[ \t]*:[ \t]*text\/plain/i.test(contentType)) &&
    armor.test(body)
  ) {
    return raw.slice(0, divider + newline.length * 2) + body.replace(armor, () => plaintext);
  }
  return '';
};

/**
 * Whether a mailbox encrypted `raw` as it stored it (Forward Email's
 * encrypt-message.js marks it so), rather than its sender: what a spam
 * report attaches is checked against the message as it was delivered.
 */
export const isEncryptedByMailbox = (raw: string): boolean => {
  const divider = raw.search(/\r?\n\r?\n/);
  const head = (divider === -1 ? raw : raw.slice(0, divider)).replace(/\r?\n[ \t]+/g, ' ');
  return (
    /^content-type[ \t]*:[ \t]*multipart\/encrypted/im.test(head) &&
    /^content-description[ \t]*:[ \t]*openpgp encrypted message[ \t]*$/im.test(head)
  );
};

export interface OriginalViewerOptions {
  raw?: string;
  headers?: string;
  subject?: string;
  /** The message decrypted whole (decryptedSource), when it is encrypted. */
  decryptedRaw?: string;
  /** Its decrypted text, shown when it could not be decrypted whole. */
  decrypted?: string;
  isLightMode?: boolean;
  /**
   * The app's i18n.t, for the page's text (keys under ui.messages.originalViewer).
   * Without it the page is in English, so this module stays free of the store graph.
   */
  translate?: (key: string) => string;
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const escapeAttr = (text: string): string => escapeHtml(text).replace(/"/g, '&quot;');

// The viewer page's text in English, by its key under ui.messages.originalViewer.
const ORIGINAL_VIEWER_TEXT = {
  title: 'Original message',
  encryptedNote:
    'This message is stored encrypted. {source} is the copy on the server; {decryptedSource} is decrypted on this device, and a download of it is not encrypted.',
  headers: 'Headers',
  source: 'Source',
  decryptedSource: 'Decrypted source',
  findHeader: 'Find a header',
  copyHeaders: 'Copy headers',
  noHeaders: 'No headers available.',
  copySource: 'Copy source',
  downloadEml: 'Download .eml',
  copy: 'Copy',
  downloadDecryptedEml: 'Download decrypted .eml',
  sourceNotAvailable: 'The source of this message is not available.',
  decryptedText: 'Decrypted text',
  text: 'Text',
  storedEncryptedNote:
    'This message is stored encrypted. Source is the copy on the server; Decrypted text is what it says, decrypted on this device.',
  sourceNotLoadedNote:
    'The source of this message could not be loaded from the server. Text is what this device keeps of it.',
  textOnly: 'The text only.',
  headersCopied: 'Headers copied',
  sourceCopied: 'Source copied',
  decryptedSourceCopied: 'Decrypted source copied',
  headersNotCopied: 'Could not copy headers',
  sourceNotCopied: 'Could not copy source',
  decryptedSourceNotCopied: 'Could not copy decrypted source',
  downloading: 'Downloading {name}',
};

/**
 * Build the standalone "Original message" viewer page: the headers as a
 * table, the source, and for an encrypted message the decrypted source, one
 * tab at a time, each with its own copy and download buttons. Returned as a
 * self-contained document opened in a new tab.
 */
export const buildOriginalViewerPage = ({
  raw = '',
  headers = '',
  subject = '',
  decryptedRaw = '',
  decrypted = '',
  isLightMode = true,
  translate,
}: OriginalViewerOptions = {}): string => {
  const L = Object.fromEntries(
    Object.entries(ORIGINAL_VIEWER_TEXT).map(([key, english]) => [
      key,
      translate ? translate(`ui.messages.originalViewer.${key}`) : english,
    ]),
  ) as typeof ORIGINAL_VIEWER_TEXT;
  const encryptedNote = escapeHtml(L.encryptedNote)
    .replace('{source}', `<strong>${escapeHtml(L.source)}</strong>`)
    .replace('{decryptedSource}', `<strong>${escapeHtml(L.decryptedSource)}</strong>`);
  const filename = getSafeFilename(subject, 'eml');
  const decryptedFilename = getSafeFilename(`${subject?.trim() || 'message'}-decrypted`, 'eml');
  const surface = isLightMode ? LIGHT_SURFACE : DARK_SURFACE;
  const palette = `
    :root {
      --page: ${surface.surface};
      --panel: ${surface.panel};
      --well: ${surface.base};
      --button: ${surface.overlay};
      --border: ${surface.border};
      --border-strong: ${surface.borderStrong};
      --text: ${surface.text};
      --muted: ${surface.textMuted};
      --link: ${surface.link};
      color-scheme: ${isLightMode ? 'light' : 'dark'};
    }
    body { background: ${surface.surface}; color: ${surface.text}; }
  `;

  const scriptContent = `
    const DATA = ${JSON.stringify({
      raw,
      headers,
      decryptedRaw,
      decrypted,
      filename,
      decryptedFilename,
      text: {
        sourceNotAvailable: L.sourceNotAvailable,
        decryptedText: L.decryptedText,
        text: L.text,
        storedEncryptedNote: L.storedEncryptedNote,
        sourceNotLoadedNote: L.sourceNotLoadedNote,
        textOnly: L.textOnly,
        headersCopied: L.headersCopied,
        sourceCopied: L.sourceCopied,
        decryptedSourceCopied: L.decryptedSourceCopied,
        headersNotCopied: L.headersNotCopied,
        sourceNotCopied: L.sourceNotCopied,
        decryptedSourceNotCopied: L.decryptedSourceNotCopied,
        downloading: L.downloading,
      },
    })
      // Every "<" as a JS escape: message source containing "<!--<script>"
      // would otherwise switch the HTML parser into script-data escape states
      // and leave this <script> unterminated.
      .replace(/</g, '\\u003c')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029')};

    const $ = (id) => document.getElementById(id);
    const rawText = DATA.raw || '';
    const divider = rawText.search(/\\r?\\n\\r?\\n/);
    const headerText = DATA.headers || (divider > 0 ? rawText.slice(0, divider) : '');

    // One row per header field, its folded lines joined.
    const fields = [];
    for (const line of headerText.split(/\\r?\\n/)) {
      if (/^[ \\t]/.test(line) && fields.length) fields[fields.length - 1].value += ' ' + line.trim();
      else {
        const colon = line.indexOf(':');
        if (colon > 0) fields.push({ name: line.slice(0, colon), value: line.slice(colon + 1).trim() });
      }
    }
    const table = $('headerRows');
    for (const field of fields) {
      const row = document.createElement('tr');
      const name = document.createElement('th');
      name.scope = 'row';
      name.textContent = field.name;
      const value = document.createElement('td');
      value.textContent = field.value;
      row.append(name, value);
      table.append(row);
    }
    if (!fields.length) $('noHeaders').hidden = false;
    $('headerCount').textContent = fields.length ? '(' + fields.length + ')' : '';
    $('filter').addEventListener('input', (event) => {
      const query = event.target.value.trim().toLowerCase();
      for (const row of table.rows) {
        row.hidden = Boolean(query) && !row.textContent.toLowerCase().includes(query);
      }
    });

    $('sourceText').textContent = rawText || DATA.text.sourceNotAvailable;
    $('sourceSize').textContent = rawText ? formatSize(new Blob([rawText]).size) : '';

    if (DATA.decryptedRaw) {
      $('tab-decrypted').hidden = false;
      $('encryptedNote').hidden = false;
      $('decryptedText').textContent = DATA.decryptedRaw;
      $('decryptedSize').textContent = formatSize(new Blob([DATA.decryptedRaw]).size);
    } else if (DATA.decrypted) {
      // Decrypted on this device but not whole, or the source out of reach:
      // the text kept here only.
      $('tab-decrypted').hidden = false;
      $('encryptedNote').hidden = false;
      $('tab-decrypted').textContent = rawText ? DATA.text.decryptedText : DATA.text.text;
      $('encryptedNote').textContent = rawText
        ? DATA.text.storedEncryptedNote
        : DATA.text.sourceNotLoadedNote;
      $('decryptedSize').textContent = DATA.text.textOnly;
      $('downloadDecrypted').hidden = true;
      const text = /<[a-z][\\s\\S]*>/i.test(DATA.decrypted)
        ? new DOMParser().parseFromString(DATA.decrypted, 'text/html').body.textContent
        : DATA.decrypted;
      $('decryptedText').textContent = (text || '').trim();
    }

    function formatSize(bytes) {
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    }

    // Tabs: one panel at a time; arrow keys move between them.
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
    const select = (tab, focus) => {
      for (const other of tabs) {
        const selected = other === tab;
        other.setAttribute('aria-selected', String(selected));
        other.tabIndex = selected ? 0 : -1;
        $(other.getAttribute('aria-controls')).hidden = !selected;
      }
      if (focus) tab.focus();
    };
    for (const tab of tabs) {
      tab.addEventListener('click', () => select(tab, false));
      tab.addEventListener('keydown', (event) => {
        const shown = tabs.filter((item) => !item.hidden);
        const at = shown.indexOf(tab);
        const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
        if (!step) return;
        event.preventDefault();
        select(shown[(at + step + shown.length) % shown.length], true);
      });
    }
    select(tabs[0], false);

    let toastTimer;
    const showToast = (message) => {
      const toast = $('toast');
      toast.textContent = message;
      toast.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => (toast.hidden = true), 2000);
    };
    const copyText = async (text, copied, notCopied) => {
      let ok = false;
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        const area = document.createElement('textarea');
        area.value = text;
        document.body.append(area);
        area.select();
        ok = document.execCommand('copy');
        area.remove();
      }
      showToast(ok ? copied : notCopied);
    };
    const download = (text, name) => {
      const url = URL.createObjectURL(new Blob([text], { type: 'message/rfc822' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      showToast(DATA.text.downloading.replace('{name}', name));
    };
    $('copyHeaders').onclick = () =>
      copyText(headerText, DATA.text.headersCopied, DATA.text.headersNotCopied);
    $('copySource').onclick = () =>
      copyText(rawText, DATA.text.sourceCopied, DATA.text.sourceNotCopied);
    $('downloadSource').onclick = () => download(rawText, DATA.filename);
    $('copyDecrypted').onclick = () =>
      copyText(
        $('decryptedText').textContent,
        DATA.text.decryptedSourceCopied,
        DATA.text.decryptedSourceNotCopied,
      );
    $('downloadDecrypted').onclick = () => download(DATA.decryptedRaw, DATA.decryptedFilename);
    if (!rawText) {
      $('copySource').disabled = true;
      $('downloadSource').disabled = true;
    }
  `;

  // Escape </ sequences so embedded data can't break out of the script tag
  const safeScriptContent = scriptContent.replace(/<\//g, '<\\/');

  return `<!doctype html>
<html lang="${escapeAttr(translate ? globalThis.document?.documentElement?.lang || 'en' : 'en')}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <!-- The page's only script is the viewer below. Nothing it shows is
       rendered as HTML: no image, frame or form in a message can load. -->
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'none'; form-action 'none'; base-uri 'none'" />
  <title>${escapeHtml(L.title)}</title>
  <style>
    ${palette}
    * { box-sizing: border-box; }
    body { margin: 0; font: 14px/1.45 system-ui, -apple-system, 'Segoe UI', sans-serif; }
    header { position: sticky; top: 0; z-index: 1; background: var(--panel); border-bottom: 1px solid var(--border); padding: 12px 16px 0; }
    h1 { font-size: 16px; font-weight: 600; margin: 0 0 4px; overflow-wrap: anywhere; }
    .note { margin: 0 0 8px; color: var(--muted); font-size: 13px; }
    [role="tablist"] { display: flex; gap: 4px; overflow-x: auto; margin: 8px -4px 0; padding: 0 4px; }
    [role="tab"] { background: none; border: 0; border-bottom: 2px solid transparent; color: var(--muted); padding: 8px 10px; font: inherit; cursor: pointer; white-space: nowrap; }
    [role="tab"][aria-selected="true"] { color: var(--text); border-bottom-color: var(--link); font-weight: 600; }
    [role="tab"]:focus-visible, button:focus-visible, input:focus-visible { outline: 2px solid var(--link); outline-offset: 1px; }
    main { padding: 12px 16px 24px; }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 10px; }
    .toolbar .size { color: var(--muted); font-size: 12px; margin-right: auto; }
    button.action { background: var(--button); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 7px 12px; min-height: 36px; font: inherit; cursor: pointer; }
    button.action:hover { border-color: var(--border-strong); }
    button.action:disabled { opacity: 0.5; cursor: default; }
    input[type="search"] { flex: 1 1 180px; min-width: 0; min-height: 36px; padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--well); color: var(--text); font: inherit; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; font: 12.5px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    th, td { text-align: left; vertical-align: top; padding: 5px 8px; border-bottom: 1px solid var(--border); overflow-wrap: anywhere; }
    th { width: 28%; max-width: 220px; color: var(--muted); font-weight: 500; }
    pre { margin: 0; background: var(--well); border: 1px solid var(--border); border-radius: 8px; padding: 12px; white-space: pre-wrap; overflow-wrap: anywhere; font: 12.5px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    #toast { position: fixed; right: 16px; bottom: 16px; background: var(--button); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; box-shadow: 0 4px 12px rgba(0,0,0,0.2); }
    @media (max-width: 600px) {
      header { padding: 10px 12px 0; }
      main { padding: 10px 12px 20px; }
      table, tbody, tr, th, td { display: block; width: auto; max-width: none; }
      th { border-bottom: 0; padding: 6px 0 0; }
      td { padding: 0 0 6px; }
      .toolbar .size { width: 100%; }
    }
  </style>
</head>
<body>
  <header>
    <h1>${subject ? escapeHtml(subject) : escapeHtml(L.title)}</h1>
    <p class="note" id="encryptedNote" hidden>${encryptedNote}</p>
    <div role="tablist" aria-label="${escapeAttr(L.title)}">
      <button type="button" role="tab" id="tab-headers" aria-controls="panel-headers">${escapeHtml(L.headers)} <span id="headerCount"></span></button>
      <button type="button" role="tab" id="tab-source" aria-controls="panel-source">${escapeHtml(L.source)}</button>
      <button type="button" role="tab" id="tab-decrypted" aria-controls="panel-decrypted" hidden>${escapeHtml(L.decryptedSource)}</button>
    </div>
  </header>
  <main>
    <section id="panel-headers" role="tabpanel" aria-labelledby="tab-headers">
      <div class="toolbar">
        <input type="search" id="filter" placeholder="${escapeAttr(L.findHeader)}" aria-label="${escapeAttr(L.findHeader)}" />
        <button type="button" class="action" id="copyHeaders">${escapeHtml(L.copyHeaders)}</button>
      </div>
      <table><tbody id="headerRows"></tbody></table>
      <p class="note" id="noHeaders" hidden>${escapeHtml(L.noHeaders)}</p>
    </section>
    <section id="panel-source" role="tabpanel" aria-labelledby="tab-source" hidden>
      <div class="toolbar">
        <span class="size" id="sourceSize"></span>
        <button type="button" class="action" id="copySource">${escapeHtml(L.copySource)}</button>
        <button type="button" class="action" id="downloadSource">${escapeHtml(L.downloadEml)}</button>
      </div>
      <pre id="sourceText"></pre>
    </section>
    <section id="panel-decrypted" role="tabpanel" aria-labelledby="tab-decrypted" hidden>
      <div class="toolbar">
        <span class="size" id="decryptedSize"></span>
        <button type="button" class="action" id="copyDecrypted">${escapeHtml(L.copy)}</button>
        <button type="button" class="action" id="downloadDecrypted">${escapeHtml(L.downloadDecryptedEml)}</button>
      </div>
      <pre id="decryptedText"></pre>
    </section>
  </main>
  <div id="toast" role="status" aria-live="polite" hidden></div>
  <script>${safeScriptContent}</script>
</body>
</html>`;
};

/** Prefer decrypted body if present; otherwise fall back to raw/original. */
export const pickOriginalContent = (
  content: { raw?: string; body?: string; textContent?: string } | null | undefined,
): string => {
  if (!content) return '';
  return content.raw || content.body || content.textContent || '';
};

// ---------------------------------------------------------------------------
// Server drafts
// ---------------------------------------------------------------------------

type DraftRow = Record<string, unknown> & {
  id?: string;
  subject?: string;
  in_reply_to?: string | null;
  references?: string | null;
};

export interface ServerDraftPrefillInput {
  /** The Drafts folder list row, as normalized by the sync layer. */
  msg: DraftRow;
  /** Id to update and delete on the server, from getMessageApiId(msg). */
  apiId: string;
  /** Result of GET /v1/messages/:id when one was fetched, else null. */
  detail?: Record<string, unknown> | null;
  /** Sanitized HTML body, from the cache or from the detail fetch. */
  html?: string;
  /** Plain text body, when the message has no HTML part. */
  text?: string;
  /** Compose attachment objects (name, contentType, base64 content, size). */
  attachments?: unknown[];
}

// The row renders a name with quotes ("Ada Lovelace" <ada@x>) while the
// parsed object form comes out bare (Ada Lovelace <ada@x>), and compose chips
// show whichever they were given. Drop the quotes only when nothing in the
// name needs them; a comma or a bracket has to stay quoted because the chip
// text is parsed again as an address when the message is sent.
const unquoteSimpleName = (address: string): string => {
  const match = address.match(/^"([^"\\]*)"\s*(<[^>]*>)$/);
  if (!match) return address;
  const [, name, angle] = match;
  return /[,;:<>@()[\]]/.test(name) ? address : `${name} ${angle}`;
};

const escapeTextForHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// One paragraph per line and an empty one per blank line, which is how the
// editor shows text: its paragraphs have no space between them.
const textToHtml = (text: string): string =>
  text
    .replace(/\s+$/, '')
    .split(/\r?\n/)
    .map((line) => `<p>${escapeTextForHtml(line)}</p>`)
    .join('');

/**
 * The text of a body that is one text part shown by the reader, or '' when
 * the body is anything else.
 *
 * A message with no HTML part is cached as its text in a <pre> (inside the
 * reader's wrapper when it came from the open message). Put in the editor as
 * is, a draft like that became one code block and was sent as one.
 */
export const textOfPreformattedBody = (html: string): string => {
  if (!html || !/<pre[\s>]/i.test(html) || typeof DOMParser === 'undefined') return '';
  const doc = new DOMParser().parseFromString(html, 'text/html');
  let node: Element | null = doc.body;
  // Step through wrappers that hold nothing but the next element.
  while (node && node.tagName !== 'PRE') {
    const hasText = Array.from(node.childNodes).some(
      (child) => child.nodeType === 3 && (child.textContent || '').trim(),
    );
    if (hasText || node.children.length !== 1) return '';
    node = node.children[0];
  }
  // Markup inside it means the sender's own HTML used a <pre>.
  if (!node || node.children.length) return '';
  return node.textContent || '';
};

const headerLookup = (headers: unknown, name: string): string => {
  if (!headers || typeof headers !== 'object') return '';
  const lower = name.toLowerCase();
  const record = headers as Record<string, unknown>;
  const key = Object.keys(record).find((k) => k.toLowerCase() === lower);
  if (!key) return '';
  const value = record[key];
  if (Array.isArray(value)) return value.map(String).join(' ').trim();
  return value == null ? '' : String(value).trim();
};

/**
 * Read a threading header off whatever shape we have: the normalized row
 * (snake_case), the detail result's parsed nodemailer fields, or its raw
 * header map.
 */
const threadingHeader = (
  msg: DraftRow,
  detail: Record<string, unknown> | null | undefined,
  rowKey: 'in_reply_to' | 'references',
): string => {
  const camel = rowKey === 'in_reply_to' ? 'inReplyTo' : 'references';
  const headerName = rowKey === 'in_reply_to' ? 'in-reply-to' : 'references';
  const fromRow = msg[rowKey] ?? msg[camel];
  if (typeof fromRow === 'string' && fromRow.trim()) return fromRow.trim();
  if (Array.isArray(fromRow) && fromRow.length) return fromRow.map(String).join(' ').trim();
  const nm = (detail?.nodemailer as Record<string, unknown> | undefined) || undefined;
  const parsed = detail?.[camel] ?? detail?.[rowKey] ?? nm?.[camel];
  if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
  if (Array.isArray(parsed) && parsed.length) return parsed.map(String).join(' ').trim();
  return headerLookup(nm?.headers, headerName) || headerLookup(detail?.headers, headerName);
};

/**
 * Turn a Drafts folder message into a compose prefill.
 *
 * The row alone is not enough: its recipients are comma-joined display
 * strings, it never carries a body or attachments, and a draft written by
 * another client (or by the API) is only editable in place if compose knows
 * the server id. This is the one spot that maps all of that, so the shape
 * compose receives is the same whether the body came from the cache or from
 * a detail fetch. Pure so it can be tested without a store or a network.
 */
export const buildServerDraftPrefill = ({
  msg,
  apiId,
  detail = null,
  html = '',
  text = '',
  attachments = [],
}: ServerDraftPrefillInput): Record<string, unknown> => {
  // extractAddressList handles the row's string form and, when the row is
  // missing the field (lightweight list mode), the detail's parsed headers.
  // Prefer the detail when both exist: the row is a display rendering and
  // the detail keeps the original quoting.
  const addressField = (field: 'to' | 'cc' | 'bcc' | 'replyTo'): string[] => {
    const fromDetail = detail ? displayAddresses(extractAddressList(detail, field)) : [];
    const list = fromDetail.length ? fromDetail : displayAddresses(extractAddressList(msg, field));
    return list.map(unquoteSimpleName);
  };

  const replyTo = addressField('replyTo');
  const inReplyTo = threadingHeader(msg, detail, 'in_reply_to');
  const references = threadingHeader(msg, detail, 'references');

  const prefill: Record<string, unknown> = {
    to: addressField('to'),
    cc: addressField('cc'),
    bcc: addressField('bcc'),
    subject: typeof msg.subject === 'string' ? msg.subject : '',
    attachments: Array.isArray(attachments) ? attachments : [],
    sourceMessageId: msg.id,
    serverDraftId: apiId,
  };
  if (replyTo.length) prefill.replyTo = replyTo[0];
  if (inReplyTo) prefill.inReplyTo = inReplyTo;
  if (references) prefill.references = references;
  // Compose only reads a text prefill in plain-text mode, which a fresh open
  // never is, so a text-only draft is handed over as minimal HTML instead of
  // arriving empty.
  const preformatted = textOfPreformattedBody(html);
  if (preformatted) prefill.html = textToHtml(preformatted);
  else if (html) prefill.html = html;
  else if (text) prefill.html = textToHtml(text);
  return prefill;
};
