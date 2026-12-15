/**
 * vCard output for contacts: a fresh card for a new contact, and a merge of
 * the edited fields into the card the server holds for an existing one.
 */

import { shownValue, unfoldVCard, vcardPropKey } from './vcard-parse';

export { vcardPropKey };

/** The contact fields a vCard is written from. */
export interface VCardContact {
  name: string;
  email: string;
  phone: string;
  notes: string;
  company: string;
  jobTitle: string;
  timezone: string;
  website: string;
  birthday: string;
  photo: string;
  address: string;
  /** The vCard UID: made here for a new contact, the server's for a saved one. */
  uid?: string;
  /** Original vCard content from the server, used for round-trip-safe saves. */
  _originalContent?: string;
}

/**
 * Escape a text value for vCard output.
 */
export const escapeVCardText = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');

/**
 * A line cut into pieces of at most 75 bytes, each after the first starting
 * with a space (RFC 6350 section 3.2). A photo is otherwise one line of tens
 * of thousands of characters. A character is never split across two pieces.
 */
export const foldVCardLine = (line: string): string => {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;
  const pieces: string[] = [];
  let piece = '';
  let bytes = 0;
  for (const char of Array.from(line)) {
    const size = encoder.encode(char).length;
    // The space in front of a continuation counts toward its 75.
    if (bytes + size > (pieces.length ? 74 : 75)) {
      pieces.push(piece);
      piece = '';
      bytes = 0;
    }
    piece += char;
    bytes += size;
  }
  pieces.push(piece);
  return pieces.join('\r\n ');
};

/** A card with every line folded, for one written here from scratch. */
const foldedCard = (lines: string[]): string => lines.map(foldVCardLine).join('\r\n');

/**
 * The N (structured name) line for a display name: the last word is the
 * family name and the rest the given name, the same split the API makes when
 * it writes a card itself.
 */
export const structuredNameLine = (name: string): string => {
  const parts = (name || '').trim().split(/\s+/).filter(Boolean);
  const family = parts.length > 1 ? (parts.pop() as string) : '';
  return `N:${escapeVCardText(family)};${escapeVCardText(parts.join(' '))};;;`;
};

/**
 * A value made of parts (ORG is name;unit, ADR has seven). The form shows
 * the parts with `;` between them, so a `;` typed there separates parts.
 */
const structuredText = (value: string): string =>
  value
    .split(';')
    .map((part) => escapeVCardText(part))
    .join(';');

/** An ADR value. Text typed without parts is the street, the third of seven. */
const structuredAddress = (value: string): string =>
  value.includes(';') ? structuredText(value) : `;;${escapeVCardText(value)};;;;`;

/** A date from the form (YYYY-MM-DD) in the basic form every vCard version reads. */
const birthdayValue = (value: string): string =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.replace(/-/g, '') : value;

/** A PHOTO line for a picture the form holds as a data: address. */
const photoLine = (photo: string, v4: boolean): string => {
  const match = /^data:image\/([^;,]+);base64,(.*)$/is.exec(photo);
  // vCard 4 has no ENCODING parameter: the picture is the data: address itself.
  if (v4 && match) return `PHOTO:${photo}`;
  const type = (match?.[1] || 'png').toUpperCase();
  return `PHOTO;ENCODING=b;TYPE=${type}:${match ? match[2] : photo}`;
};

/** A UID for a contact created on this device. */
export const newVCardUid = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;

/**
 * Build a fresh minimal vCard from a Contact (used for brand-new contacts).
 *
 * N and UID are always written. vCard 3.0 requires N, and the API stores a
 * card sent to it as is: one without N reached the server and this app but
 * never appeared in Apple Contacts, which drops such a card during its
 * CardDAV sync.
 */
export const buildFreshVCard = (contact: VCardContact): string => {
  const lines = ['BEGIN:VCARD', 'VERSION:3.0'];
  if (contact.uid) lines.push(`UID:${contact.uid}`);
  if (contact.name) lines.push(`FN:${escapeVCardText(contact.name)}`);
  lines.push(structuredNameLine(contact.name));
  if (contact.email) lines.push(`EMAIL;TYPE=INTERNET:${contact.email}`);
  if (contact.phone) lines.push(`TEL:${contact.phone}`);
  if (contact.company) lines.push(`ORG:${structuredText(contact.company)}`);
  if (contact.jobTitle) lines.push(`TITLE:${escapeVCardText(contact.jobTitle)}`);
  if (contact.website) lines.push(`URL:${contact.website}`);
  if (contact.address) lines.push(`ADR:${structuredAddress(contact.address)}`);
  if (contact.birthday) lines.push(`BDAY:${birthdayValue(contact.birthday)}`);
  if (contact.timezone) lines.push(`TZ:${contact.timezone}`);
  if (contact.notes) lines.push(`NOTE:${escapeVCardText(contact.notes)}`);
  if (contact.photo) lines.push(photoLine(contact.photo, false));
  lines.push('END:VCARD');
  return foldedCard(lines);
};

/** The form field each editable property is written from. */
const FIELDS: Record<string, keyof VCardContact> = {
  FN: 'name',
  EMAIL: 'email',
  TEL: 'phone',
  NOTE: 'notes',
  ORG: 'company',
  TITLE: 'jobTitle',
  URL: 'website',
  ADR: 'address',
  BDAY: 'birthday',
  TZ: 'timezone',
  PHOTO: 'photo',
};

/**
 * One property line for a value from the form. `keyPart` is the stored
 * line's name with its group and parameters, kept where they still apply.
 */
function writeLine(key: string, value: string, keyPart: string, raw: string, v4: boolean): string {
  // Parameters that say how the old value was encoded do not fit a new one.
  const head = /ENCODING=|CHARSET=/i.test(keyPart) ? key : keyPart;
  switch (key) {
    case 'EMAIL':
    case 'URL':
      return `${head}:${value}`;
    case 'TEL':
      return `${head}:${/^tel:/i.test(raw) ? 'tel:' : ''}${value}`;
    case 'ORG':
      return `${head}:${structuredText(value)}`;
    case 'ADR':
      return `${head}:${structuredAddress(value)}`;
    case 'BDAY':
      return `BDAY:${birthdayValue(value)}`;
    case 'TZ':
      return `TZ:${value}`;
    case 'PHOTO':
      return photoLine(value, v4);
    default:
      return `${head}:${escapeVCardText(value)}`;
  }
}

/**
 * The vCard to save for a contact.
 *
 * A new contact (no `_originalContent`) gets a fresh card. A saved one gets
 * the card the server holds with the edit written into it: a property is
 * rewritten only when the form differs from what it showed for the stored
 * line. Every other line is kept exactly as it was, among them the
 * properties the form has no field for (more phones and addresses, labels,
 * PRODID, REV, what another app added) and the ones it shows but the user
 * left alone, with their parameters and structure.
 */
export const generateVCard = (contact: VCardContact): string => {
  if (!contact._originalContent) return buildFreshVCard(contact);

  const lines = unfoldVCard(contact._originalContent);
  const v4 = lines.some((l) => /^VERSION:\s*4/i.test(l));
  const seen = new Set<string>();
  const result: string[] = [];
  let renamed = false;
  let nameLine = -1;

  for (const line of lines) {
    const colonIndex = line.indexOf(':');
    const keyPart = colonIndex === -1 ? '' : line.slice(0, colonIndex);
    const key = vcardPropKey(keyPart);
    const field = FIELDS[key];
    // Only the first of each kind is in the form.
    if (!field || seen.has(key)) {
      if (key === 'N' && !seen.has('N')) nameLine = result.length;
      seen.add(key);
      result.push(line);
      continue;
    }
    seen.add(key);
    const raw = line.slice(colonIndex + 1);
    const value = String(contact[field] || '');
    if (value === shownValue(key, keyPart, raw)) {
      result.push(line);
      continue;
    }
    if (key === 'FN') renamed = true;
    // An emptied field removes its line.
    if (value) result.push(foldVCardLine(writeLine(key, value, keyPart, raw, v4)));
  }

  // N is the name other apps sort and often show by, so it follows a rename.
  if (renamed && nameLine !== -1 && contact.name) {
    result[nameLine] = foldVCardLine(structuredNameLine(contact.name));
  }

  // Fields the stored card had no line for go before END:VCARD.
  const toInsert: string[] = [];
  // A card saved before N and UID were always written gets them on its next
  // save, so it starts to sync to strict CardDAV clients too. The UID is the
  // one the server already holds for the contact.
  if (!seen.has('UID') && contact.uid) toInsert.push(`UID:${contact.uid}`);
  if (!seen.has('FN') && contact.name) toInsert.push(`FN:${escapeVCardText(contact.name)}`);
  if (!seen.has('N')) toInsert.push(structuredNameLine(contact.name));
  for (const [key, field] of Object.entries(FIELDS)) {
    const value = String(contact[field] || '');
    if (key === 'FN' || seen.has(key) || !value) continue;
    toInsert.push(writeLine(key, value, key === 'EMAIL' ? 'EMAIL;TYPE=INTERNET' : key, '', v4));
  }
  const end = result.findIndex((l) => l.toUpperCase().startsWith('END:VCARD'));
  result.splice(end >= 0 ? end : result.length, 0, ...toInsert.map(foldVCardLine));

  return result.join('\r\n');
};
