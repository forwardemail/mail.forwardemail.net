/**
 * Iframe srcdoc builder.
 *
 * Builds the HTML document for sandboxed email rendering. The runtime script
 * lives at /email-iframe.js (served from the parent origin) rather than
 * inline — Tauri's dev runtime injects a nonce into the webview CSP, and
 * inherited CSPs on srcdoc iframes ignore `'unsafe-inline'` once any nonce
 * is present. An external `'self'` script is immune to that interaction.
 */

import { DARK_SURFACE } from './dark-surface';
import { REMOTE_IMAGES_BLOCKED_MARKER } from './remote-images-marker';

const SCRIPT_URL = '/email-iframe.js';

function parentOrigin(): string {
  return typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin
    : "'self'";
}

function escapeForPreText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function linkifyEscapedText(escapedText: string): string {
  // Operate on already-escaped text so we don't introduce new HTML
  return escapedText.replace(
    /(https?:\/\/|mailto:)((?:(?!&(?:lt|gt);)[^\s<>"'])+)/g,
    (match: string, scheme: string, escapedRest: string) => {
      // The sentence's punctuation after a link is not part of it, nor is a
      // ")" that was opened before it. Unescaped first: "&amp;" ends in ";".
      const rest = escapedRest.replace(/&amp;/g, '&');
      let unopened = rest.split(')').length - rest.split('(').length;
      let end = rest.length;
      while (end > 0) {
        const last = rest[end - 1];
        if (last === ')' && unopened > 0) unopened--;
        else if (!'.,;:!?'.includes(last)) break;
        end--;
      }
      if (!end) return match;
      const url = `${scheme}${escapeForPreText(rest.slice(0, end))}`;
      return `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>${escapeForPreText(rest.slice(end))}`;
    },
  );
}

/**
 * `token` names this document. The runtime echoes it with every message it
 * posts, so the parent can ignore a late `ready` or `height` from the document
 * it already replaced (the previous email) instead of revealing the frame or
 * caching that height for the new one.
 */
export function buildIframeSrcdoc(
  emailHtml: string,
  isDarkMode: boolean = false,
  plainText: boolean = false,
  token: string = '',
): string {
  const bodyClass = isDarkMode ? 'fe-iframe-dark' : 'fe-iframe-light';
  const origin = parentOrigin();
  // Remote images blocked: enforce it in the document itself, so nothing the
  // sanitizer's rewrite misses (srcset, CSS url(), background=, poster=) can
  // reach the network either.
  const remoteBlocked = !plainText && emailHtml.includes(REMOTE_IMAGES_BLOCKED_MARKER);
  const imgSrc = remoteBlocked ? 'data: blob:' : 'data: https: http:';
  const fontSrc = remoteBlocked ? 'data:' : 'data: https:';
  const scriptSrc = `${origin}${SCRIPT_URL}`;
  // The document needs exactly one script. A source with a path matches that
  // file only, where the bare origin let any script the app serves run in the
  // email document, which on Tauri is same-origin with the app.
  const cspScriptSrc = origin === "'self'" ? origin : scriptSrc;
  const content = plainText
    ? `<pre class="fe-email-plaintext">${linkifyEscapedText(escapeForPreText(emailHtml))}</pre>`
    : emailHtml;

  const safeToken = String(token).replace(/[^\w:-]/g, '');

  // color-scheme matches the app theme. Without it the engine paints the
  // frame's default light canvas for a moment before the styles apply, which
  // flashed white in dark mode.
  return `<!DOCTYPE html>
<html class="${bodyClass}" data-fe-token="${safeToken}">
<head>
  <meta charset="utf-8">
  <meta name="color-scheme" content="${isDarkMode ? 'dark' : 'light'}">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${imgSrc}; font-src ${fontSrc}; script-src ${cspScriptSrc}; form-action 'none'; base-uri 'none';">
  <style>
    ${getResetStyles()}
    ${getAppearanceStyles()}
    ${getScrollbarStyles()}
    ${getQuoteToggleStyles()}
    ${getPlainTextStyles()}
  </style>
</head>
<body class="${bodyClass}">
  <div class="fe-email-viewport">
    <div class="fe-email-content">
      ${content}
    </div>
  </div>
  <script src="${scriptSrc}"></script>
</body>
</html>`;
}

function getPlainTextStyles(): string {
  return `
    .fe-email-plaintext {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace;
      font-size: 13px;
      line-height: 1.55;
      white-space: pre-wrap;
      word-wrap: break-word;
      overflow-wrap: anywhere;
      margin: 0;
      padding: 0;
    }
  `;
}

function getResetStyles(): string {
  return `
    *, *::before, *::after {
      box-sizing: border-box;
    }

    html, body {
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      font-size: 14px;
      line-height: 1.6;
      word-wrap: break-word;
      overflow-wrap: break-word;
      overflow-x: auto;
    }

    body {
      padding: 0;
      overflow-x: auto;
      overflow-y: auto;
    }

    /*
     * Shrink-to-fit host.
     *
     * Marketing email is authored at a fixed desktop width (600-800px
     * tables, min-width columns). Those layouts cannot reflow, so on a phone
     * they overflow sideways and the document height is measured against the
     * wide layout. email-iframe.js scales .fe-email-content down to the
     * viewport width; a CSS transform does not change layout, so the scaled
     * content would still occupy its unscaled height in the flow. The runtime
     * pins an explicit height here so the document height, and the height we
     * report to the parent, match what is actually painted.
     */
    .fe-email-viewport {
      width: 100%;
      /* Vertical clip keeps the taller unscaled layout box from contributing
         to the document's scroll height. The horizontal axis stays visible so
         an email too wide to scale (see FIT_MIN_SCALE) can still be reached
         through the body's own horizontal scroll. Engines without
         overflow: clip ignore this and fall back to visible, which is
         correct too: the transformed box already fits the pinned height. */
      overflow-x: visible;
      overflow-y: clip;
    }

    .fe-email-content {
      padding: 0;
      min-height: 1px;
      max-width: 100%;
      word-wrap: break-word;
      overflow-wrap: break-word;
      /* Ensure content is measured correctly */
      display: flow-root;
    }

    /* Email content styling */
    img {
      max-width: 100%;
      height: auto;
    }

    a {
      color: #3b82f6;
      text-decoration: underline;
      word-break: break-word;
      overflow-wrap: anywhere;
    }

    a:hover {
      color: #2563eb;
    }

    /* A link shows the hand pointer wherever the pointer is over it, also
     * over an image or a styled block inside it and whatever the email's own
     * CSS says. The desktop webview does not always pick it on its own. */
    a[href],
    a[href] * {
      cursor: pointer !important;
    }

    pre, code {
      max-width: 100%;
      white-space: pre-wrap;
      word-wrap: break-word;
      overflow-wrap: anywhere;
    }

    table {
      max-width: 100% !important;
      border-collapse: collapse;
    }

    td, th {
      max-width: 100%;
      word-wrap: break-word;
      overflow-wrap: break-word;
    }

    blockquote {
      margin: 0.5em 0;
      padding-left: 1em;
      border-left: 3px solid #d1d5db;
      color: #6b7280;
      max-width: 100%;
      word-wrap: break-word;
      overflow-wrap: break-word;
    }

    /* Remove .fe-message-canvas wrapper styling since we handle it in the iframe */
    .fe-message-canvas {
      all: unset;
      display: block;
    }
  `;
}

function getAppearanceStyles(): string {
  return `
    /*
     * Color Forcing Strategy:
     * We use !important on ALL elements to ensure visibility regardless of
     * inline styles in the email HTML. The embedded script also strips inline
     * color/background styles, but CSS !important provides a fallback.
     */

    /* Light mode - neutral light background */
    body.fe-iframe-light {
      background: #ffffff !important;
      color: #1f2937 !important;
    }

    /* Force light mode colors on all elements */
    body.fe-iframe-light * {
      color: #1f2937 !important;
      background-color: transparent !important;
    }

    /* Preserve quote toggle button styling */
    body.fe-iframe-light .fe-quote-toggle,
    body.fe-iframe-light .fe-quote-dots,
    body.fe-iframe-light .fe-quote-label {
      color: #6b7280 !important;
      background: #f3f4f6 !important;
    }

    body.fe-iframe-light a,
    body.fe-iframe-light a * {
      color: #3b82f6 !important;
    }

    body.fe-iframe-light blockquote,
    body.fe-iframe-light blockquote * {
      color: #6b7280 !important;
    }

    /* Dark mode — neutral grey surfaces mirroring tokens.css (.dark) so the
       email body matches the reader pane (--color-panel) instead of the old
       blue slate. See src/utils/dark-surface.ts. */
    body.fe-iframe-dark {
      background: ${DARK_SURFACE.panel} !important;
      color: ${DARK_SURFACE.text} !important;
    }

    /* Force dark mode colors on ALL elements */
    body.fe-iframe-dark * {
      color: ${DARK_SURFACE.text} !important;
      background-color: transparent !important;
      border-color: ${DARK_SURFACE.border} !important;
    }

    /* Preserve quote toggle button styling */
    body.fe-iframe-dark .fe-quote-toggle,
    body.fe-iframe-dark .fe-quote-dots,
    body.fe-iframe-dark .fe-quote-label {
      color: ${DARK_SURFACE.textMuted} !important;
      background: ${DARK_SURFACE.overlay} !important;
    }

    /* Slightly dimmer text for secondary content */
    body.fe-iframe-dark .moz-signature,
    body.fe-iframe-dark .gmail_signature,
    body.fe-iframe-dark [data-smartmail="gmail_signature"],
    body.fe-iframe-dark footer,
    body.fe-iframe-dark small,
    body.fe-iframe-dark .text-muted,
    body.fe-iframe-dark code {
      color: ${DARK_SURFACE.textMuted} !important;
    }

    body.fe-iframe-dark a,
    body.fe-iframe-dark a * {
      color: ${DARK_SURFACE.link} !important;
    }

    body.fe-iframe-dark blockquote,
    body.fe-iframe-dark blockquote * {
      color: ${DARK_SURFACE.textMuted} !important;
      border-left-color: ${DARK_SURFACE.borderStrong} !important;
    }

    body.fe-iframe-dark table,
    body.fe-iframe-dark th,
    body.fe-iframe-dark td,
    body.fe-iframe-dark tr {
      border-color: ${DARK_SURFACE.border} !important;
      background-color: transparent !important;
    }

    body.fe-iframe-dark hr {
      border-color: ${DARK_SURFACE.border} !important;
    }

    /* Ensure images are visible (don't invert them) */
    body.fe-iframe-dark img {
      background-color: transparent !important;
    }
  `;
}

function getScrollbarStyles(): string {
  return `
    html.fe-iframe-light {
      --fe-scrollbar-thumb: rgba(100, 116, 139, 0.38);
      --fe-scrollbar-thumb-hover: rgba(100, 116, 139, 0.58);
      --fe-scrollbar-thumb-active: rgba(100, 116, 139, 0.72);
    }

    html.fe-iframe-dark {
      --fe-scrollbar-thumb: rgba(163, 163, 163, 0.44);
      --fe-scrollbar-thumb-hover: rgba(189, 189, 189, 0.64);
      --fe-scrollbar-thumb-active: rgba(212, 212, 212, 0.8);
    }

    html, body, * {
      scrollbar-color: var(--fe-scrollbar-thumb) transparent;
      scrollbar-width: thin;
    }

    *::-webkit-scrollbar {
      width: 10px;
      height: 10px;
    }

    *::-webkit-scrollbar-track,
    *::-webkit-scrollbar-corner {
      background: transparent !important;
    }

    *::-webkit-scrollbar-thumb {
      min-width: 36px;
      min-height: 36px;
      border: 2px solid transparent;
      border-radius: 999px;
      background-color: var(--fe-scrollbar-thumb) !important;
      background-clip: padding-box;
    }

    *::-webkit-scrollbar-thumb:hover {
      background-color: var(--fe-scrollbar-thumb-hover) !important;
    }

    *::-webkit-scrollbar-thumb:active {
      background-color: var(--fe-scrollbar-thumb-active) !important;
    }
  `;
}

function getQuoteToggleStyles(): string {
  return `
    /* Quote collapse styles */
    .fe-quote-wrapper {
      margin: 8px 0;
    }

    .fe-quote-toggle {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 4px 8px;
      margin: 4px 0;
      background: #f3f4f6 !important;
      border: 1px solid #e5e7eb;
      border-radius: 4px;
      cursor: pointer;
      font-size: 12px;
      color: #6b7280 !important;
      font-family: inherit;
    }

    .fe-quote-toggle:hover {
      background: #e5e7eb !important;
      color: #374151 !important;
    }

    body.fe-iframe-dark .fe-quote-toggle {
      background: ${DARK_SURFACE.overlay} !important;
      border-color: ${DARK_SURFACE.border};
      color: ${DARK_SURFACE.textMuted} !important;
    }

    body.fe-iframe-dark .fe-quote-toggle:hover {
      background: ${DARK_SURFACE.borderStrong} !important;
      color: ${DARK_SURFACE.textSubtle} !important;
    }

    .fe-quote-dots {
      font-weight: bold;
      letter-spacing: 1px;
    }

    .fe-quote-content {
      transition: max-height 0.3s ease, opacity 0.3s ease;
    }

    .fe-quote-wrapper.fe-quote-collapsed .fe-quote-content {
      display: none;
    }

    .fe-quote-label {
      font-size: 11px;
    }
  `;
}
