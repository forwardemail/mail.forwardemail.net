/** The parts of templates (templates.ts) that read or clean their HTML. */
import { htmlToPlainText, sanitizeHtml } from './sanitize.js';
import {
  escapeHtml,
  FILE_KIND,
  fillAuto,
  normalizeTemplates,
  type AutoValues,
  type MailTemplate,
} from './templates';

/**
 * HTML that may be kept as a template. A template can come from a file or
 * another device, so it is sanitized like any HTML the app did not write.
 * Pictures are left out: in a message they are whole files, far too big for
 * the storage templates live in.
 */
export function cleanTemplateHtml(html: unknown): string {
  if (typeof html !== 'string' || !html.trim()) return '';
  const safe =
    sanitizeHtml(html, { blockRemoteImages: false, blockTrackingPixels: false })?.html || '';
  return (
    safe
      .replace(/<img\b[^>]*>/gi, '')
      // (the line break a reply keeps at the end of its lines)
      .replace(/([^>])<br[^>]*><\/p>/gi, '$1</p>')
      .replace(/\sdata-raw-(?:html|variant)=("[^"]*"|'[^']*'|[^\s>]*)/gi, '')
      .trim()
  );
}

/** Matches for what was typed, the shortcut first, then the name, then the text. */
export function searchTemplates(list: MailTemplate[], query: string): MailTemplate[] {
  const q = query.trim().toLowerCase().replace(/^\//, '');
  if (!q) return list;
  const rank = (item: MailTemplate): number => {
    const name = item.name.toLowerCase();
    if (item.shortcut.startsWith(q)) return 0;
    if (name.startsWith(q)) return 1;
    if (name.includes(q) || item.shortcut.includes(q)) return 2;
    if (`${item.subject} ${htmlToPlainText(item.html)}`.toLowerCase().includes(q)) return 3;
    return -1;
  };
  return list
    .map((item) => ({ item, at: rank(item) }))
    .filter((entry) => entry.at !== -1)
    .sort((a, b) => a.at - b.at)
    .map((entry) => entry.item);
}

/** The template as it goes into a message: safe HTML with the app's own fields filled in. */
export const templateHtmlFor = (template: MailTemplate, auto: AutoValues): string =>
  fillAuto(cleanTemplateHtml(template.html), auto, escapeHtml);

/** The templates in a file, cleaned; empty when it is not a templates file. */
export function templatesFromFile(content: string): MailTemplate[] {
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch {
    return [];
  }
  const file = data as { type?: unknown; templates?: unknown } | null;
  if (file?.type !== FILE_KIND) return [];
  return normalizeTemplates(file.templates)
    .map((item) => ({ ...item, account: '', html: cleanTemplateHtml(item.html) }))
    .filter((item) => item.html);
}
