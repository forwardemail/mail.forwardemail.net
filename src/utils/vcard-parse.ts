/**
 * Reading a vCard into the fields the Contacts screen shows.
 *
 * The same reading decides what a save may rewrite: a field is written back
 * only when the form differs from what `shownValue` made of the stored line
 * (vcard-generate.ts), so a line the user never touched is kept as it is.
 */

export interface ParsedVCard {
  uid?: string;
  name?: string;
  emails: string[];
  phones: string[];
  notes?: string;
  company?: string;
  jobTitle?: string;
  website?: string;
  birthday?: string;
  timezone?: string;
  photo?: string;
  address?: string;
}

/** The logical lines of a vCard, with folded lines joined (RFC 6350 section 3.2). */
export function unfoldVCard(content: string): string[] {
  const lines: string[] = [];
  for (const line of String(content || '').split(/\r?\n/)) {
    if (!line) continue;
    if (/^[ \t]/.test(line) && lines.length) lines[lines.length - 1] += line.slice(1);
    else lines.push(line);
  }
  return lines;
}

export const unescapeVCardText = (value: string): string =>
  value.replace(/\\([,;nN\\])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c));

/** The parts of a structured value (ADR, ORG, N), split at each `;` that is not escaped. */
export function vcardComponents(raw: string): string[] {
  const parts: string[] = [];
  let part = '';
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      part += raw[i] + raw[i + 1];
      i += 1;
    } else if (raw[i] === ';') {
      parts.push(part);
      part = '';
    } else part += raw[i];
  }
  parts.push(part);
  return parts;
}

/**
 * The property name of a line's part before the colon, without parameters
 * or a group prefix ("item1.TEL;type=CELL" is TEL).
 */
export const vcardPropKey = (keyPart: string): string => {
  const rawKey = keyPart.split(';')[0].toUpperCase();
  return rawKey.includes('.') ? rawKey.split('.').pop()! : rawKey;
};

/** What the form shows for one stored line. */
export function shownValue(key: string, keyPart: string, raw: string): string {
  if (key === 'TEL') {
    // VALUE=uri numbers are written "tel:+15551234567".
    return unescapeVCardText(raw).replace(/^tel:/i, '');
  }
  if (key === 'BDAY') {
    const value = raw.trim();
    return /^\d{8}$/.test(value)
      ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
      : value;
  }
  if (key === 'PHOTO') {
    const value = unescapeVCardText(raw).trim();
    if (!value) return '';
    if (/^data:/i.test(value)) return value;
    // A picture kept somewhere else is not fetched: showing it would tell
    // that server each time the contact is opened.
    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return '';
    const type = /TYPE=([^;:]+)/i.exec(keyPart)?.[1]?.toLowerCase() || 'png';
    return `data:image/${type};base64,${value}`;
  }
  if (key === 'ADR') {
    const parts = vcardComponents(raw).map(unescapeVCardText);
    const filled = parts.filter((p) => p.trim());
    // An address held in one part reads as plain text. One in several
    // parts is shown with its separators, so it can be edited part by part.
    return filled.length === 1 ? filled[0] : filled.length ? parts.join(';') : '';
  }
  return unescapeVCardText(raw);
}

export function parseVCard(content: string | null | undefined): ParsedVCard {
  const parsed: ParsedVCard = { emails: [], phones: [] };
  let structuredName = '';
  if (!content) return parsed;
  // The form edits the first of each kind, so the first is the one shown.
  const first = <K extends keyof ParsedVCard>(field: K, value: ParsedVCard[K]) => {
    if (parsed[field] === undefined && value) parsed[field] = value;
  };
  for (const line of unfoldVCard(content)) {
    const colonIndex = line.indexOf(':');
    if (colonIndex === -1) continue;
    const keyPart = line.slice(0, colonIndex);
    const key = vcardPropKey(keyPart);
    const value = shownValue(key, keyPart, line.slice(colonIndex + 1));

    if (key === 'UID') first('uid', value.trim());
    else if (key === 'FN') first('name', value);
    else if (key === 'N' && !structuredName) {
      const [last, firstName, additional, prefix, suffix] = vcardComponents(
        line.slice(colonIndex + 1),
      ).map(unescapeVCardText);
      const parts = [prefix, firstName, additional, last, suffix].filter(Boolean);
      structuredName = parts.join(' ').replace(/\s+/g, ' ').trim();
    } else if (key === 'EMAIL') {
      if (value) parsed.emails.push(value);
    } else if (key === 'TEL') {
      if (value) parsed.phones.push(value);
    } else if (key === 'NOTE') first('notes', value);
    else if (key === 'ORG') first('company', value);
    else if (key === 'TITLE') first('jobTitle', value);
    else if (key === 'URL') first('website', value);
    else if (key === 'BDAY') first('birthday', value);
    else if (key === 'TZ') first('timezone', value);
    else if (key === 'PHOTO') first('photo', value);
    else if (key === 'ADR') first('address', value);
  }
  // FN is the name to show, wherever N stands in the card.
  first('name', structuredName);
  return parsed;
}
