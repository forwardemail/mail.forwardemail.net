/** The parts of templates (templates.ts) that read or clean their HTML. */
import { htmlToPlainText, sanitizeQuotedHtml } from './sanitize.js';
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
 * another device, and its preview is part of the app's own page, so it is
 * sanitized like a quoted message: no style sheet, nothing that loads.
 * Pictures are left out: in a message they are whole files, far too big for
 * the storage templates live in. Quotes become plain paragraphs: in a message
 * the user's own text ends at the first one, and its blanks with it.
 *
 * The sanitizer has the last word: text edits on its result could turn part of
 * an attribute into markup.
 */
export function cleanTemplateHtml(html: unknown): string {
  if (typeof html !== 'string' || !html.trim()) return '';
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  body.querySelectorAll('img').forEach((el) => el.remove());
  body.querySelectorAll('blockquote').forEach((el) => el.replaceWith(...el.childNodes));
  // (the line break a reply keeps at the end of its lines)
  body.querySelectorAll('p > br:last-child').forEach((el) => {
    if (!el.nextSibling && el.previousSibling?.nodeType === Node.TEXT_NODE) el.remove();
  });
  body.querySelectorAll('[data-raw-html], [data-raw-variant]').forEach((el) => {
    el.removeAttribute('data-raw-html');
    el.removeAttribute('data-raw-variant');
  });
  return sanitizeQuotedHtml(body.innerHTML).trim();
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
