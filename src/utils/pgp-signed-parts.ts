/**
 * Take a received RFC 3156 multipart/signed message apart for checking.
 *
 * The signature covers the first body part exactly as it appears between the
 * boundary lines, its own headers included, with CRLF line endings. So the
 * part is cut out of the raw message text rather than rebuilt from a parsed
 * tree: any re-encoding (a header unfolded, a line ending changed) would make
 * a genuine signature fail.
 */

import PostalMime, { type Attachment } from 'postal-mime';
import { isPgpContent } from '../workers/sync-pure';

export interface SignedParts {
  /** The signed body part, CRLF line endings, without the delimiter CRLFs. */
  signed: string;
  /** The armored detached signature. */
  signature: string;
}

const CRLF = '\r\n';
const ARMOR_BEGIN = '-----BEGIN PGP SIGNATURE-----';
const ARMOR_END = '-----END PGP SIGNATURE-----';

// What a header line may look like. Anything else (a name with a byte order
// mark or a space in it, a line folded with another whitespace character, a
// control character, a line without a name) is read in different ways.
const HEADER_LINE = /^[!-9;-~]+:(?:\t|\P{Cc})*$/u;
const FOLDED_LINE = /^[ \t]+[^\s\p{Cc}](?:\t|\P{Cc})*$/u;

/** A header block and the body after it, split at the first blank line. */
function splitHeaderBody(raw: string): { headers: string; body: string } | null {
  const match = /\r?\n\r?\n/.exec(raw);
  // (a blank first line: no headers, everything is body)
  if (!match || /^\r?\n/.test(raw)) return null;
  return { headers: raw.slice(0, match.index), body: raw.slice(match.index + match[0].length) };
}

/** The block's one Content-Type, unfolded. Null when it has another number of them. */
function onlyContentType(headers: string): string | null {
  const lines: string[] = [];
  for (const line of headers.split(CRLF)) {
    if (lines.length && FOLDED_LINE.test(line)) lines[lines.length - 1] += line;
    else if (HEADER_LINE.test(line)) lines.push(line);
    else return null;
  }
  const values = lines
    .filter((line) => /^content-type:/i.test(line))
    .map((line) => line.slice(line.indexOf(':') + 1).replace(/[ \t]+/g, ' '));
  return values.length === 1 ? values[0].replace(/^ | $/g, '') : null;
}

function param(value: string, name: string): string {
  const re = new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i');
  const m = re.exec(value);
  return (m?.[1] ?? m?.[2] ?? '').trim();
}

/** True when the headers declare an OpenPGP multipart/signed message. */
export function isPgpSignedContentType(contentType: string): boolean {
  return (
    /^\s*multipart\/signed\b/i.test(contentType) &&
    /application\/pgp-signature/i.test(param(contentType, 'protocol'))
  );
}

// A type and plain parameters only, in printable ASCII. Comments, escapes, RFC
// 2231 parameters (boundary*0=) and a quoted space or ";" are where parsers
// disagree about what the boundary is.
const PLAIN_CONTENT_TYPE =
  /^[\w/.+-]+(?: ?; ?[\w-]+ ?= ?(?:"[!#-:<-[\]-~]*"|[!#-'*-:<-[\]-~]+))* ?;?$/;

/**
 * The next line that is this boundary's delimiter (RFC 2046), from `from` on.
 * Null too when it has spaces after it: allowed, but the API's parser does
 * not take that for a delimiter and the reader's does.
 */
function findDelimiter(body: string, boundary: string, from: number) {
  const delimiter = `${CRLF}--${boundary}`;
  for (let at = body.indexOf(delimiter, from); at !== -1; at = body.indexOf(delimiter, at + 1)) {
    const after = at + delimiter.length;
    const lineEnd = body.indexOf(CRLF, after);
    const end = lineEnd === -1 ? body.length : lineEnd;
    const rest = /^(--)?([ \t]*)$/.exec(body.slice(after, end));
    if (rest) return rest[2] ? null : { at, end, closing: Boolean(rest[1]) };
  }
  return null;
}

/** What the reader shows of a message: the same parser, on the same source. */
const rendered = (raw: string) => new PostalMime().parse(raw);

const sameContent = (a: Attachment['content'], b: Attachment['content']) => {
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  const [left, right] = [new Uint8Array(a), new Uint8Array(b)];
  return left.length === right.length && left.every((byte, i) => byte === right[i]);
};

/** Whether the reader shows the signed part, all of it, and nothing else. */
async function showsOnlySigned(raw: string, signed: string): Promise<boolean> {
  // The signed part as the only part of a message, so nothing outside it counts
  // (a random boundary: the sender cannot have put it in the part)
  const boundary = `signed-${crypto.randomUUID()}`;
  const alone = [
    `Content-Type: multipart/mixed; boundary=${boundary}`,
    '',
    `--${boundary}`,
    signed,
    `--${boundary}--`,
    '',
  ].join(CRLF);
  try {
    const [whole, part] = [await rendered(raw), await rendered(alone)];
    const listed = whole.attachments.slice();
    // (the signature is listed last, and the reader leaves it out)
    if (listed.pop()?.mimeType !== 'application/pgp-signature') return false;
    return (
      whole.html === part.html &&
      whole.text === part.text &&
      listed.length === part.attachments.length &&
      listed.every((file, i) => {
        const { content, ...about } = file;
        const { content: signedContent, ...signedAbout } = part.attachments[i];
        return (
          JSON.stringify(about) === JSON.stringify(signedAbout) &&
          sameContent(content, signedContent)
        );
      })
    );
  } catch {
    return false;
  }
}

/**
 * The signed part and its signature, or null when the message is not signed
 * or is put together in a way that leaves any doubt about what was signed.
 *
 * A signature may only vouch for what the reader shows, and that comes from a
 * full MIME parse (PostalMime), not from here. So two things must hold: the
 * message has the one plain shape RFC 3156 describes, which every parser
 * reads alike, and the reader's parser shows the same from the whole message
 * as from the signed part alone.
 */
export async function splitSignedMime(raw: string): Promise<SignedParts | null> {
  const parts = splitPlainSigned(raw);
  return parts && (await showsOnlySigned(raw, parts.signed)) ? parts : null;
}

function splitPlainSigned(raw: string): SignedParts | null {
  if (!raw || typeof raw !== 'string') return null;
  // Bytes that were not UTF-8 all read as U+FFFD here, while the reader can be
  // given the bytes themselves: this text may not be what it shows.
  if (raw.includes('\uFFFD')) return null;
  // The reader decrypts and shows an encrypted block, wherever it is
  if (isPgpContent(raw)) return null;
  // One line-ending convention throughout, the one signatures are made over
  const text = raw.replace(/\r?\n/g, CRLF);
  // A CR on its own ends a line in some parsers, and before a CRLF in PostalMime
  if (/\r(?!\n)/.test(text)) return null;
  const top = splitHeaderBody(text);
  if (!top) return null;
  // Refused, because parsers can disagree about which bytes were signed:
  //   - a second top-level Content-Type header (parsers differ on which wins)
  //   - a duplicated boundary= parameter (likewise)
  //   - a boundary written in a way parsers read differently
  //   - a third body part after the signature (RFC 3156 allows exactly two)
  //   - a second part that is not a signature, which the reader would show
  const contentType = onlyContentType(top.headers);
  if (!contentType || !PLAIN_CONTENT_TYPE.test(contentType)) return null;
  if (!isPgpSignedContentType(contentType)) return null;
  if ((contentType.match(/;\s*boundary\s*=/gi) || []).length !== 1) return null;
  const boundary = param(contentType, 'boundary');
  if (!boundary) return null;

  const body = `${CRLF}${top.body}`;
  const first = findDelimiter(body, boundary, 0);
  if (!first || first.closing) return null;
  const second = findDelimiter(body, boundary, first.end);
  if (!second || second.closing) return null;
  const signed = body.slice(first.end + CRLF.length, second.at);

  // The signature part runs from the second delimiter to the third, and the
  // signature must be found inside it (not in some later part). The third
  // delimiter must be the closing one (--boundary--): anything else means a
  // further part follows, which the reader would render unsigned.
  const third = findDelimiter(body, boundary, second.end);
  if (!third?.closing) return null;
  // (nor may anything after the end look like a part again)
  if (body.includes(`--${boundary}`, third.end)) return null;

  const signaturePart = splitHeaderBody(body.slice(second.end + CRLF.length, third.at));
  if (!signaturePart) return null;
  const partType = onlyContentType(signaturePart.headers);
  if (!partType || !/^application\/pgp-signature ?(?:;|$)/i.test(partType)) return null;
  // (the API's parser looks for further parts at any boundary a header names)
  if (/boundary/i.test(partType)) return null;
  const armor = signaturePart.body;
  const begin = armor.indexOf(ARMOR_BEGIN);
  const end = begin === -1 ? -1 : armor.indexOf(ARMOR_END, begin + ARMOR_BEGIN.length + 1);
  if (!signed || end === -1) return null;
  const signature = armor.slice(begin, end + ARMOR_END.length);
  return { signed, signature };
}

/**
 * Whether a message, as the API parsed it (`nodemailer`), is PGP signed-only.
 * Reads the raw header line first; the parsed header keeps value and params
 * apart.
 */
export function isPgpSignedNodemailer(nodemailer: unknown): boolean {
  const source = (nodemailer || {}) as {
    headerLines?: { key?: string; line?: string }[];
    headers?: Record<string, unknown>;
  };
  const line = (source.headerLines || []).find(
    (l) => String(l?.key || '').toLowerCase() === 'content-type',
  )?.line;
  if (line) return isPgpSignedContentType(line.slice(line.indexOf(':') + 1));
  const parsed = source.headers?.['content-type'] as
    { value?: string; params?: Record<string, string> } | string | undefined;
  if (typeof parsed === 'string') return isPgpSignedContentType(parsed);
  if (!parsed?.value) return false;
  const params = Object.entries(parsed.params || {})
    .map(([k, v]) => `; ${k}="${v}"`)
    .join('');
  return isPgpSignedContentType(`${parsed.value}${params}`);
}
