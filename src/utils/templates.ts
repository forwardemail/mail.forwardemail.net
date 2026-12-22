/**
 * Message templates: what one is, and what is in it.
 *
 * A template is a message the user writes often, kept as HTML. The parts
 * that change each time are blanks, written in the text itself as ⟦day⟧.
 * Being plain characters they survive everything a message goes through: a
 * draft saved and reopened, the switch to plain text, a file sent to a
 * colleague. The editor draws them as chips (template-blanks.ts).
 *
 * ⟦@first_name⟧ and ⟦@today⟧ are filled in by the app when the template is
 * used. Any other name waits for the user.
 *
 * This file has no storage, stores or DOM: the settings registry reads it, and
 * that is loaded in places without a page. What needs one (sanitizing, search
 * in the text) is in template-html.ts; saving is in stores/templatesStore.ts.
 */
export interface MailTemplate {
  id: string;
  name: string;
  /** Typed after "/" in a message, without the slash. May be empty. */
  shortcut: string;
  subject: string;
  html: string;
  /** Only offered when writing from this account. Empty: every account. */
  account: string;
  updatedAt: number;
}

export const TEMPLATES_KEY = 'mail_templates';
export const MAX_TEMPLATES = 100;
export const MAX_TEMPLATE_CHARS = 20_000;

export const BLANK_OPEN = '\u27e6';
export const BLANK_CLOSE = '\u27e7';
export const FIRST_NAME = '@first_name';
export const TODAY = '@today';

/** A new expression each time: a shared one would keep its lastIndex. */
export const blankPattern = () => /\u27e6([^\u27e6\u27e7\n]{1,80})\u27e7/g;

/** A name that can go between the brackets. */
export const cleanBlankName = (value: unknown): string =>
  String(value ?? '')
    .replace(/[\u27e6\u27e7\s]+/g, ' ')
    .trim()
    .replace(/^@+/, '')
    .slice(0, 60)
    .trim();

export const blankToken = (name: string): string => `${BLANK_OPEN}${name}${BLANK_CLOSE}`;

/**
 * The blanks left in a text, in order, each name once. One of the app's own
 * that is still there was not filled in, so it counts too.
 */
export function blankNames(text: string): string[] {
  const names = [...String(text || '').matchAll(blankPattern())]
    .map((match) => match[1].trim())
    .filter(Boolean);
  return [...new Set(names)];
}

const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

/** What can be typed after the slash: no spaces, no slash, lower case. */
export const cleanShortcut = (value: unknown): string =>
  (typeof value === 'string' ? value : '')
    .replace(/[/\s]+/g, '')
    .toLowerCase()
    .slice(0, 30);

export function normalizeTemplate(value: unknown): MailTemplate | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const name = text(raw.name, 80);
  const html = typeof raw.html === 'string' ? raw.html : '';
  if (!name || !html.trim() || html.length > MAX_TEMPLATE_CHARS) return null;
  const updatedAt = Number(raw.updatedAt);
  return {
    id: text(raw.id, 64) || newTemplateId(),
    name,
    shortcut: cleanShortcut(raw.shortcut),
    subject: text(raw.subject, 300),
    html,
    account: text(raw.account, 320).toLowerCase(),
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0,
  };
}

/** Whatever was stored or received, as a list that can be used. */
export function normalizeTemplates(value: unknown): MailTemplate[] {
  let list = value;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: MailTemplate[] = [];
  for (const item of list) {
    const template = normalizeTemplate(item);
    if (!template || seen.has(template.id)) continue;
    seen.add(template.id);
    out.push(template);
    if (out.length === MAX_TEMPLATES) break;
  }
  return out;
}

/**
 * Templates from elsewhere added to the ones here. Nothing here is lost: the
 * same template keeps whichever version was edited last.
 */
export function mergeTemplates(current: MailTemplate[], incoming: MailTemplate[]): MailTemplate[] {
  const byId = new Map(current.map((template) => [template.id, template]));
  for (const template of incoming) {
    const own = byId.get(template.id);
    if (!own || template.updatedAt > own.updatedAt) byId.set(template.id, template);
  }
  return [...byId.values()].slice(0, MAX_TEMPLATES);
}

export const newTemplateId = (): string =>
  globalThis.crypto?.randomUUID?.() ??
  `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

export const templatesFor = (list: MailTemplate[], account: string): MailTemplate[] =>
  list.filter((item) => !item.account || item.account === (account || '').toLowerCase());

export const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const textToTemplateHtml = (value: string): string =>
  value
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${escapeHtml(paragraph.trim()).replace(/\n/g, '<br>')}</p>`)
    .join('');

export interface AutoValues {
  /** Empty when there is nobody to name, or more than one. */
  firstName: string;
  today: string;
  /** What the first name's blank is called when the user has to fill it in. */
  firstNameLabel: string;
}

export const fillAuto = (
  value: string,
  auto: AutoValues,
  encode: (value: string) => string,
): string =>
  value.replace(blankPattern(), (token, name: string) => {
    if (name === FIRST_NAME) {
      return auto.firstName ? encode(auto.firstName) : encode(blankToken(auto.firstNameLabel));
    }
    if (name === TODAY) return encode(auto.today);
    return token;
  });

/** The subject with the app's own fields filled in; its blanks stay for the user. */
export const templateSubjectFor = (template: MailTemplate, auto: AutoValues): string =>
  fillAuto(template.subject, auto, (value) => value);

/** Blanks the user chose to send as they are, in brackets any mail app can show. */
export const blanksAsText = (value: string): string => value.replace(blankPattern(), '[$1]');

/** Values put in a text's blanks, by name. */
export const fillText = (value: string, values: Record<string, string>): string =>
  value.replace(blankPattern(), (token, name: string) => values[name.trim()] || token);

/**
 * What to call the recipient: the first word of their name. Nothing for an
 * address without a name, and nothing for a name that is not a person's to
 * greet by its first word ("Billing Department" would be "Hi Billing").
 * "Johnson, Alice" is read the way it was meant.
 */
export function firstNameFrom(displayName: string, email = ''): string {
  let name = String(displayName || '')
    .replace(/^["'\s]+|["'\s]+$/g, '')
    .trim();
  if (!name || name.includes('@') || name.toLowerCase() === email.toLowerCase()) return '';
  if (/^[^,]+,\s*\S/.test(name)) name = name.split(',')[1].trim();
  if (/\b(team|support|department|billing|sales|info|service|noreply|no-reply)\b/i.test(name)) {
    return '';
  }
  const first = name.split(/\s+/)[0];
  return /^\p{L}[\p{L}\p{M}'’.-]*$/u.test(first) && !/^(dr|mr|mrs|ms|prof)\.?$/i.test(first)
    ? first
    : '';
}

export const FILE_KIND = 'forwardemail-templates';

export const templatesToFile = (list: MailTemplate[]): string =>
  JSON.stringify(
    // (an account address is this user's business, not the colleague's)
    { type: FILE_KIND, version: 1, templates: list.map((item) => ({ ...item, account: '' })) },
    null,
    2,
  );
