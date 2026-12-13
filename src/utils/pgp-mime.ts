/**
 * Build the RFC 3156 PGP/MIME message the API sends as a raw body.
 *
 * The composer normally posts structured fields (to/subject/html/text) and lets
 * the server build the MIME. That cannot work for encryption: the ciphertext
 * has to cover the body and attachments as one MIME tree, and the server must
 * not see the plaintext. So the client builds the whole RFC 5322 message and
 * posts it as `raw`.
 *
 * Nothing here talks to OpenPGP. It takes the armored ciphertext and wraps it,
 * which keeps the structure unit-testable without a crypto dependency.
 */

export interface MimeAttachment {
  filename?: string;
  name?: string;
  contentType?: string;
  /** Base64 content, as the composer already holds it. */
  content?: string;
  cid?: string;
}

export interface MessageParts {
  text?: string;
  html?: string;
  attachments?: MimeAttachment[];
}

export interface OuterHeaders {
  from: string;
  to?: string[];
  cc?: string[];
  subject?: string;
  replyTo?: string;
  date?: Date;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
}

const CRLF = '\r\n';
/** RFC 5322 section 2.1.1: a line should stay within 78 characters. */
const LINE_LIMIT = 78;
/**
 * The longest run without a space a header value keeps as it is. A line must
 * stay within 998 characters (RFC 5322 section 2.1.1), and this leaves room
 * for the header's name in front.
 */
const LONGEST_WORD = 900;

let boundarySeq = 0;

/** Boundary that cannot collide with base64 or quoted-printable content. */
export function makeBoundary(prefix = 'fe'): string {
  boundarySeq += 1;
  const rand = Math.random().toString(36).slice(2, 10);
  return `--=_${prefix}_${Date.now().toString(36)}_${boundarySeq}_${rand}`;
}

/**
 * Collapse CR, LF and every other C0/C1 control into a single space.
 *
 * Header values come from the composer, drafts and mailto: links. A raw CR or
 * LF would end the current header and let the value add its own (a hidden
 * Bcc, a second Content-Type, or a blank line that ends the header block).
 */
export function stripHeaderControls(value: unknown): string {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ');
}

/** The declared type on one line when it starts with a plain type/subtype, else octet-stream. */
function safeContentType(value: unknown): string {
  const clean = stripHeaderControls(value).trim();
  const declared = clean.split(/[;,\s]/)[0];
  return /^[\w.+-]+\/[\w.+-]+$/.test(declared) ? clean : 'application/octet-stream';
}

/** A quoted-string parameter value: no controls, quotes or backslashes. */
function safeParamValue(value: string): string {
  return stripHeaderControls(value).replace(/["\\]/g, '').trim();
}

/**
 * The filename parameter of Content-Disposition. A name that is not plain
 * ASCII is written the RFC 2231 way, so no header line carries raw UTF-8.
 * Encoded, a long name in Japanese or Chinese runs past the 998 characters a
 * line may hold, so it is cut into numbered pieces (RFC 2231 section 3), one
 * a line, never inside a %XX.
 */
function filenameParams(filename: string): string[] {
  if (/^[\x20-\x7E]*$/.test(filename)) return [`filename="${filename}"`];
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const whole = `filename*=UTF-8''${encoded}`;
  if (whole.length <= LINE_LIMIT - 2) return [whole];
  const pieces = encoded.match(/(?:%[0-9A-F]{2}|[^%]){1,18}/g) || [];
  return pieces.map((piece, i) => `filename*${i}*=${i ? '' : "UTF-8''"}${piece}`);
}

/**
 * Encode a header value per RFC 2047 when it is not plain ASCII.
 *
 * Without this, an accented name or an emoji subject would be emitted as raw
 * UTF-8 bytes in a header, which many receivers render as mojibake.
 */
export function encodeHeaderValue(value: string): string {
  const str = stripHeaderControls(value);
  if (!str) return '';
  // Plain ASCII is left as it is, unless one run of it without a space (a
  // long link pasted as the subject) is too long for any line: a header is
  // only wrapped at a space, and an encoded-word can be cut anywhere.
  if (/^[\x20-\x7E]*$/.test(str) && str.split(' ').every((word) => word.length <= LONGEST_WORD)) {
    return str;
  }
  // An encoded-word may be 75 characters at most (RFC 2047 section 2), so a
  // long value is a run of short ones with a space between, which a reader
  // joins back together. 42 bytes is 56 base64 characters: with the wrapping
  // and "Subject: " in front that still fits one line.
  const encoder = new TextEncoder();
  const words: string[] = [];
  let chunk: number[] = [];
  const flush = () => {
    if (chunk.length) words.push(`=?UTF-8?B?${btoa(String.fromCharCode(...chunk))}?=`);
    chunk = [];
  };
  // Whole characters only: an encoded-word must not split one.
  for (const char of Array.from(str)) {
    const bytes = encoder.encode(char);
    if (chunk.length + bytes.length > 42) flush();
    chunk.push(...bytes);
  }
  flush();
  return words.join(' ');
}

/**
 * An address with its domain in the ASCII form every server takes
 * ("bücher.example" is "xn--bcher-kva.example", RFC 5891). Without this a
 * message to such a domain needs a server with SMTPUTF8, and most refuse it.
 * The part before the @ is left alone: only the receiving server may read it.
 */
export function asciiDomain(address: string): string {
  const at = address.lastIndexOf('@');
  const domain = address.slice(at + 1);
  // eslint-disable-next-line no-control-regex
  if (at < 0 || /^[\x00-\x7F]*$/.test(domain) || /[\s/?#:@\\[\]]/.test(domain)) return address;
  try {
    const host = new URL(`http://${domain}`).hostname;
    return /^[a-z0-9.-]+$/.test(host) ? `${address.slice(0, at + 1)}${host}` : address;
  } catch {
    return address;
  }
}

/** Wrap a header at its spaces so no line runs past the limit. */
export function foldAtSpaces(line: string): string {
  if (line.length <= LINE_LIMIT) return line;
  const out: string[] = [];
  let current = '';
  for (const word of line.split(' ')) {
    if (current && current.length + 1 + word.length > LINE_LIMIT) {
      out.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) out.push(current);
  return out.join(`${CRLF} `);
}

/** The Subject header, encoded and wrapped as needed. */
export function subjectLine(subject: string | undefined): string {
  return foldAtSpaces(`Subject: ${encodeHeaderValue(subject || '')}`);
}

/** An address header: on one line when it fits, else one address a line. */
export function addressLine(name: string, addresses: string[]): string {
  const entries = addresses.map((entry) => encodeAddressList([entry])).filter(Boolean);
  const oneLine = `${name}: ${entries.join(', ')}`;
  if (oneLine.length <= LINE_LIMIT) return oneLine;
  return entries
    .map((entry, i) =>
      foldAtSpaces(`${i ? '' : `${name}: `}${entry}${i < entries.length - 1 ? ',' : ''}`),
    )
    .join(`${CRLF} `);
}

/** A header with parameters: on one line when it fits, else one parameter a line. */
function paramLine(value: string, params: string[]): string {
  const oneLine = [value, ...params].join('; ');
  if (oneLine.length <= LINE_LIMIT) return oneLine;
  // A name made of encoded-words is wrapped at the spaces between them, which
  // a reader drops again. A plain name is kept on its line unless it could not
  // otherwise be sent.
  const fold = (part: string) =>
    part.length > LONGEST_WORD || (part.length > LINE_LIMIT && part.includes('=?UTF-8?B?'))
      ? foldAtSpaces(part)
      : part;
  return [value, ...params].map(fold).join(`;${CRLF} `);
}

/** Encode an address list, leaving the addr-spec alone and encoding display names. */
export function encodeAddressList(addresses: string[] | undefined): string {
  return (addresses || [])
    .map((entry) => {
      const clean = stripHeaderControls(entry);
      const match = clean.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
      if (!match) return asciiDomain(clean.trim());
      const [, name, rawAddr] = match;
      const addr = asciiDomain(rawAddr.trim());
      if (!name) return addr;
      const stripped = name.replace(/^"|"$/g, '').replace(/\\"/g, '"');
      const encoded = encodeHeaderValue(stripped);
      // An RFC 2047 encoded-word is already a single token. A plain name that
      // holds any RFC 5322 special (a comma, period, parenthesis...) has to be
      // re-quoted, or "Doe, Jane <j@e.com>" parses as two mailboxes.
      const needsQuotes = encoded === stripped && /[()<>[\]:;@\\,."]/.test(stripped);
      const display = needsQuotes ? `"${stripped.replace(/(["\\])/g, '\\$1')}"` : encoded;
      return `${display} <${addr}>`;
    })
    .filter(Boolean)
    .join(', ');
}

/** Split base64 into the 76-character lines RFC 2045 requires. */
export function wrapBase64(content: string): string {
  const clean = String(content || '').replace(/\s+/g, '');
  const lines: string[] = [];
  for (let i = 0; i < clean.length; i += 76) lines.push(clean.slice(i, i + 76));
  return lines.join(CRLF);
}

function base64OfUtf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return wrapBase64(btoa(binary));
}

/**
 * Build the MIME tree that gets encrypted: the body, plus attachments.
 *
 * Bodies are base64'd rather than sent as-is so no line of user text can be
 * mistaken for a boundary or get mangled by line-ending rewriting.
 */
export function buildInnerMime(parts: MessageParts): string {
  const attachments = (parts.attachments || []).filter((a) => a?.content);
  const hasText = Boolean(parts.text);
  const hasHtml = Boolean(parts.html);

  const bodySection = (): string => {
    const textPart = () =>
      [
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: base64',
        '',
        base64OfUtf8(parts.text || ''),
      ].join(CRLF);
    const htmlPart = () =>
      [
        'Content-Type: text/html; charset=utf-8',
        'Content-Transfer-Encoding: base64',
        '',
        base64OfUtf8(parts.html || ''),
      ].join(CRLF);

    if (hasText && hasHtml) {
      const alt = makeBoundary('alt');
      return [
        `Content-Type: multipart/alternative; boundary="${alt}"`,
        '',
        `--${alt}`,
        textPart(),
        `--${alt}`,
        htmlPart(),
        `--${alt}--`,
      ].join(CRLF);
    }
    return hasHtml ? htmlPart() : textPart();
  };

  const cidOf = (att: MimeAttachment) => stripHeaderControls(att.cid || '').replace(/[<>\s]/g, '');
  const attachmentPart = (att: MimeAttachment): string => {
    const filename = safeParamValue(att.filename || att.name || '') || 'attachment';
    const type = safeContentType(att.contentType);
    const cid = cidOf(att);
    return [
      paramLine(`Content-Type: ${type}`, [`name="${encodeHeaderValue(filename)}"`]),
      'Content-Transfer-Encoding: base64',
      cid ? `Content-ID: <${cid}>` : null,
      paramLine(`Content-Disposition: ${cid ? 'inline' : 'attachment'}`, filenameParams(filename)),
      '',
      wrapBase64(att.content || ''),
    ]
      .filter((line) => line !== null)
      .join(CRLF);
  };
  const multipart = (subtype: string, label: string, sections: string[], param = ''): string => {
    const boundary = makeBoundary(label);
    const chunks = [
      paramLine(`Content-Type: multipart/${subtype}`, [
        `boundary="${boundary}"`,
        ...(param ? [param] : []),
      ]),
      '',
    ];
    for (const section of sections) chunks.push(`--${boundary}`, section);
    chunks.push(`--${boundary}--`);
    return chunks.join(CRLF);
  };

  // A picture the HTML shows by its Content-ID travels with the body in a
  // multipart/related part (RFC 2387). Left among the attachments, Gmail and
  // Outlook list it as a file as well, and some clients do not draw it at
  // all. A part with a Content-ID the HTML never names stays an attachment:
  // inside multipart/related a client is free to hide it.
  const html = hasHtml ? String(parts.html).toLowerCase() : '';
  const shownInBody = (att: MimeAttachment): boolean => {
    const cid = cidOf(att).toLowerCase();
    if (!cid || !html) return false;
    // The whole id, not the start of a longer one.
    return [cid, encodeURIComponent(cid).toLowerCase()].some((name) => {
      for (
        let at = html.indexOf(`cid:${name}`);
        at >= 0;
        at = html.indexOf(`cid:${name}`, at + 1)
      ) {
        const next = html[at + 4 + name.length];
        if (next === undefined || /["'\s)>&]/.test(next)) return true;
      }
      return false;
    });
  };
  const embedded = attachments.filter(shownInBody);
  const attached = attachments.filter((att) => !shownInBody(att));

  let body = bodySection();
  if (embedded.length) {
    // The start part is the first one, which is the default, so only the
    // type parameter is needed.
    const rootType = hasText ? 'multipart/alternative' : 'text/html';
    body = multipart(
      'related',
      'rel',
      [body, ...embedded.map(attachmentPart)],
      `type="${rootType}"`,
    );
  }
  if (!attached.length) return body;
  return multipart('mixed', 'mix', [body, ...attached.map(attachmentPart)]);
}

/**
 * Wrap armored ciphertext in the multipart/encrypted envelope and add the
 * outer headers.
 *
 * The Subject stays in the clear: RFC 3156 has no way to hide it, and every
 * mail client expects to read it without a key. Callers that want it hidden
 * must replace it before calling.
 */
function outerHeaderLines(headers: OuterHeaders): string[] {
  const date = headers.date || new Date();
  const lines: string[] = [
    'MIME-Version: 1.0',
    `Date: ${date.toUTCString().replace(/GMT$/, '+0000')}`,
    addressLine('From', [headers.from]),
  ];
  // Wrapped like any other message: a long list of people or a long thread
  // on one line can pass the 998 characters a server has to accept, and it
  // may then refuse the message or cut the line.
  if (headers.to?.length) lines.push(addressLine('To', headers.to));
  if (headers.cc?.length) lines.push(addressLine('Cc', headers.cc));
  if (headers.replyTo) lines.push(addressLine('Reply-To', [headers.replyTo]));
  lines.push(subjectLine(headers.subject));
  const messageId = stripHeaderControls(headers.messageId).trim();
  const inReplyTo = stripHeaderControls(headers.inReplyTo).trim();
  const references = stripHeaderControls(headers.references).trim();
  if (messageId) lines.push(`Message-ID: ${messageId}`);
  if (inReplyTo) lines.push(foldAtSpaces(`In-Reply-To: ${inReplyTo}`));
  if (references) lines.push(foldAtSpaces(`References: ${references}`));
  return lines;
}

export function buildPgpMimeMessage(armored: string, headers: OuterHeaders): string {
  const boundary = makeBoundary('pgp');
  const lines = outerHeaderLines(headers);

  lines.push(
    paramLine('Content-Type: multipart/encrypted', [
      'protocol="application/pgp-encrypted"',
      `boundary="${boundary}"`,
    ]),
    '',
    'This is an OpenPGP/MIME encrypted message (RFC 3156).',
    '',
    `--${boundary}`,
    'Content-Type: application/pgp-encrypted',
    'Content-Description: PGP/MIME version identification',
    '',
    'Version: 1',
    '',
    `--${boundary}`,
    'Content-Type: application/octet-stream; name="encrypted.asc"',
    'Content-Description: OpenPGP encrypted message',
    'Content-Disposition: inline; filename="encrypted.asc"',
    '',
    String(armored || '')
      .replace(/\r?\n/g, CRLF)
      .trim(),
    '',
    `--${boundary}--`,
    '',
  );

  return lines.join(CRLF);
}

/**
 * Wrap a MIME entity and its detached signature in the multipart/signed
 * envelope (RFC 3156 section 5) and add the outer headers.
 *
 * `entity` must be the exact text that was signed, CRLF line endings
 * included: receivers check the signature over the first part's bytes as they
 * appear between the boundaries. buildInnerMime base64-encodes every body, so
 * no line has the trailing whitespace transports would strip.
 */
export function buildPgpSignedMessage(
  entity: string,
  armoredSignature: string,
  micalg: string,
  headers: OuterHeaders,
): string {
  const boundary = makeBoundary('sig');
  const safeMicalg = /^pgp-[a-z0-9-]+$/.test(micalg) ? micalg : 'pgp-sha256';
  const lines = outerHeaderLines(headers);
  lines.push(
    paramLine('Content-Type: multipart/signed', [
      `micalg="${safeMicalg}"`,
      'protocol="application/pgp-signature"',
      `boundary="${boundary}"`,
    ]),
    '',
    'This is an OpenPGP/MIME signed message (RFC 3156).',
    `--${boundary}`,
    entity.replace(/\r?\n/g, CRLF),
    `--${boundary}`,
    'Content-Type: application/pgp-signature; name="signature.asc"',
    'Content-Description: OpenPGP digital signature',
    'Content-Disposition: attachment; filename="signature.asc"',
    '',
    String(armoredSignature || '')
      .replace(/\r?\n/g, CRLF)
      .trim(),
    '',
    `--${boundary}--`,
    '',
  );
  return lines.join(CRLF);
}
