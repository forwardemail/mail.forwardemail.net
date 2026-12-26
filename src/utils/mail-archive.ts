/**
 * Mail archives: reading and writing .mbox and .eml files, and the .zip
 * files exports come in.
 *
 * What is read, and from where:
 * - mbox (mboxo, mboxrd, mboxcl), as Gmail (Google Takeout), Thunderbird,
 *   Apple Mail ("Folder.mbox/mbox"), mutt and this app write it. The read
 *   state comes from Status/X-Status, X-Mozilla-Status and Gmail's
 *   X-Gmail-Labels.
 * - .eml, one message per file (Outlook on the web, Yahoo and most clients
 *   save one message this way).
 * - .zip of either, with Proton Mail's export: each .eml beside a
 *   .metadata.json saying whether it was read and which folder it was in.
 *
 * - Outlook data files (.pst), through pst.ts. Outlook for Mac's .olm is not
 *   read: the error says how to get the mail out of it.
 *
 * Messages are kept as bytes from end to end (a "binary string" in between,
 * one character per byte) so a message in an 8-bit charset other than UTF-8
 * comes through unchanged.
 */

import { i18n } from './i18n';
import { decodeMimeHeader } from './mime-utils.js';

/** What a Blob is made of. */
type Part = Blob | ArrayBuffer | ArrayBufferView<ArrayBuffer> | string;

export interface ArchivedMessage {
  /** The message as sent, lines ending in CRLF. */
  raw: Uint8Array;
  /** Where it came from, for the report: "Inbox.mbox #12" or a file name. */
  source: string;
  /** \Seen, \Answered, \Flagged, \Draft, as the archive says. */
  flags: string[];
  /** The archive marked it deleted (expunge pending): left out by default. */
  deleted: boolean;
  /** When it was received, in ms, from the archive (else the Date header). */
  received: number | null;
  /** The folder it was in, by the archive's own word, when it says. */
  folder: string | null;
  /** Labels other than folders (Gmail's own, Proton's). */
  labels: string[];
  messageId: string | null;
  /** Not an e-mail (an Outlook contact, event or task): counted, not saved. */
  notMail?: boolean;
  /** It could not be read (damaged, too large): why. Reported, the rest go on. */
  problem?: string;
}

const unreadable = (source: string, problem: string): ArchivedMessage => ({
  raw: new Uint8Array(0),
  source,
  flags: [],
  deleted: false,
  received: null,
  folder: null,
  labels: [],
  messageId: null,
  problem,
});

export class ArchiveError extends Error {}

// ---------------------------------------------------------------------------
// Bytes as binary strings

const CHUNK = 0x8000;

/** Past what any server takes as one message (the largest is 64 MB). */
export const MAX_MESSAGE_BYTES = 80 * 1024 * 1024;

export function bytesToBinary(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
  }
  return out;
}

export function binaryToBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/** Every line ending as CRLF, as IMAP and SMTP want it. */
export const toCrlf = (text: string): string => text.replace(/\r?\n/g, '\r\n');

// ---------------------------------------------------------------------------
// Headers

const headerBlock = (text: string): string => {
  const end = text.search(/\r?\n\r?\n/);
  return end < 0 ? text : text.slice(0, end);
};

/** One header's value, unfolded, or null. */
export function headerValue(text: string, name: string): string | null {
  const block = headerBlock(text).replace(/\r?\n[ \t]+/g, ' ');
  const wanted = name.toLowerCase();
  for (const line of block.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === wanted) {
      return line.slice(colon + 1).trim();
    }
  }
  return null;
}

const looksLikeMessage = (text: string): boolean =>
  /^[\x21-\x39\x3b-\x7e]+:/m.test(headerBlock(text).slice(0, 4096));

const dateOf = (value: string | null): number | null => {
  if (!value) return null;
  // (a real date is short; the rest of an overlong one is not read)
  const ms = Date.parse(value.slice(0, 200).replace(/\s*\([^)]*\)\s*$/, ''));
  return Number.isFinite(ms) && ms > 0 ? ms : null;
};

const GMAIL_FOLDERS: Record<string, string> = {
  inbox: 'INBOX',
  sent: 'Sent',
  drafts: 'Drafts',
  draft: 'Drafts',
  spam: 'Junk',
  trash: 'Trash',
  archived: 'Archive',
};
// Labels Gmail adds that are states, not places.
const GMAIL_STATES = new Set([
  'opened',
  'unread',
  'starred',
  'important',
  'chat',
  'category personal',
  'category social',
  'category promotions',
  'category updates',
  'category forums',
  'category purchases',
  'category travel',
  'category finance',
]);
// The one folder a message with several Gmail labels is filed in.
const GMAIL_ORDER = ['Trash', 'Junk', 'Drafts', 'Sent', 'INBOX'];

/** A comma-separated list, commas inside "quotes" kept, in one pass. */
const splitOutsideQuotes = (list: string): string[] => {
  const out: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < list.length; i++) {
    const c = list.charCodeAt(i);
    if (c === 34) quoted = !quoted;
    else if (c === 44 && !quoted) {
      out.push(list.slice(start, i));
      start = i + 1;
    }
  }
  out.push(list.slice(start));
  return out;
};

const unquoteLabel = (label: string): string => label.replace(/^"|"$/g, '').trim();

/**
 * What an archive's own headers say about a message: read or not, replied,
 * flagged, deleted, and (Gmail) which folder and labels.
 */
export function stateFromHeaders(text: string): {
  flags: Set<string>;
  deleted: boolean;
  folder: string | null;
  labels: string[];
  sawState: boolean;
} {
  const flags = new Set<string>();
  let deleted = false;
  let sawState = false;
  let folder: string | null = null;
  const labels: string[] = [];

  const status = headerValue(text, 'Status');
  if (status !== null) {
    sawState = true;
    if (status.includes('R')) flags.add('\\Seen');
  }
  const xStatus = headerValue(text, 'X-Status');
  if (xStatus !== null) {
    sawState = true;
    if (xStatus.includes('A')) flags.add('\\Answered');
    if (xStatus.includes('F')) flags.add('\\Flagged');
    if (xStatus.includes('T')) flags.add('\\Draft');
    if (xStatus.includes('D')) deleted = true;
  }
  const mozilla = headerValue(text, 'X-Mozilla-Status');
  if (mozilla && /^[0-9a-f]{1,4}$/i.test(mozilla)) {
    sawState = true;
    const bits = parseInt(mozilla, 16);
    if (bits & 0x1) flags.add('\\Seen');
    if (bits & 0x2) flags.add('\\Answered');
    if (bits & 0x4) flags.add('\\Flagged');
    if (bits & 0x8) deleted = true;
  }

  const gmail = headerValue(text, 'X-Gmail-Labels');
  if (gmail !== null) {
    sawState = true;
    // Gmail encodes the list as a whole, commas included, when a label is not ASCII.
    const names = splitOutsideQuotes(decodeMimeHeader(gmail)).map(unquoteLabel).filter(Boolean);
    const places = new Set<string>();
    let unread = false;
    let opened = false;
    for (const name of names) {
      const key = name.toLowerCase();
      if (key === 'unread') unread = true;
      else if (key === 'opened') opened = true;
      else if (key === 'starred') flags.add('\\Flagged');
      else if (GMAIL_FOLDERS[key]) places.add(GMAIL_FOLDERS[key]);
      else if (!GMAIL_STATES.has(key) && !key.startsWith('category ')) labels.push(name);
    }
    if (opened || !unread) flags.add('\\Seen');
    if (unread) flags.delete('\\Seen');
    if (places.has('Drafts')) flags.add('\\Draft');
    folder = GMAIL_ORDER.find((place) => places.has(place)) || (labels.length ? null : 'Archive');
  }
  return { flags, deleted, folder, labels, sawState };
}

function describe(text: string, source: string, extra: Partial<ArchivedMessage> = {}) {
  const state = stateFromHeaders(text);
  const message: ArchivedMessage = {
    raw: binaryToBytes(toCrlf(text)),
    source,
    flags: [...state.flags],
    deleted: state.deleted,
    received: dateOf(headerValue(text, 'Date')),
    folder: state.folder,
    labels: state.labels,
    messageId: (headerValue(text, 'Message-ID') || '').replace(/^<|>$/g, '').trim() || null,
    ...Object.fromEntries(Object.entries(extra).filter(([, value]) => value != null)),
  };
  // With no word on its state, an archived message was read.
  if (!state.sawState && !extra.flags) message.flags.push('\\Seen');
  return message;
}

// ---------------------------------------------------------------------------
// mbox

const FROM_LINE = /^From (\S+)\s+(.*)$/;

// The date a "From " line ends with, in the forms mail programs write: "Mon Jan
// 1 12:00:00 +0000 2024", "1 Jan 2024 12:00 +0000", "2024-01-01T12:00:00Z".
const FROM_DATE =
  /\d:\d\d(\s+([+-]\d{4}|[A-Z]{2,5})){0,2}\s+\d{4}(\s+[+-]\d{4})?(\s+remote from \S+)?\s*$|\b\d{4}\b.*\d:\d\d(\.\d+)?Z?(\s*([+-]\d\d:?\d\d|\(?[A-Z]{2,5}\)?)){0,2}\s*$/;

/**
 * Whether a line after a blank one starts the next message. Not every program
 * quotes a body line such as "From next week we are closed": only the date
 * tells them apart.
 */
const isSeparator = (line: string): boolean =>
  line.length < 500 && FROM_LINE.test(line) && FROM_DATE.test(line);

/** The date on an mbox "From " line, in ms, or null. */
const fromLineDate = (line: string): number | null => {
  const match = FROM_LINE.exec(line);
  if (!match) return null;
  // "Mon Jan  1 12:00:00 +0000 2024" (Gmail) or "Mon Jan 1 12:00:00 2024"
  const parts = match[2].trim().split(/\s+/);
  const year = parts.find((p) => /^\d{4}$/.test(p));
  const zone = parts.find((p) => /^[+-]\d{4}$/.test(p)) || '+0000';
  if (parts.length < 4 || !year) return null;
  const ms = Date.parse(`${parts[1]} ${parts[2]} ${year} ${parts[3]} ${zone}`);
  return Number.isFinite(ms) ? ms : null;
};

/**
 * The messages of an mbox, as they are read. `chunks` gives the file in
 * pieces (a 10 GB Takeout file is never held whole). Lines quoted ">From "
 * lose one ">" (mboxrd; harmless for mboxo, where a body line that began
 * "From " got one too).
 */
export async function* readMbox(
  chunks: AsyncIterable<Uint8Array>,
  name: string,
): AsyncGenerator<ArchivedMessage> {
  let pending = '';
  let current: string[] | null = null;
  // The size of the message being read: past MAX_MESSAGE_BYTES its lines are
  // dropped (it is then too large for any server, and is reported so), so a
  // file with one endless "message" is never held whole.
  let size = 0;
  let fromLine = '';
  let count = 0;
  let previousBlank = true;

  const finish = (): ArchivedMessage | null => {
    if (!current) return null;
    // The blank line before the next "From " belongs to the separator.
    while (current.length && current[current.length - 1] === '') current.pop();
    const text = `${current.join('\n')}\n`;
    current = null;
    if (!text.trim() || !looksLikeMessage(text)) return null;
    count += 1;
    const message = describe(text, `${name} #${count}`);
    message.received = fromLineDate(fromLine) ?? message.received;
    return message;
  };

  const take = function* (line: string): Generator<ArchivedMessage> {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (current === null ? FROM_LINE.test(line) : previousBlank && isSeparator(line)) {
      const done = finish();
      if (done) yield done;
      current = [];
      size = 0;
      fromLine = line;
      previousBlank = false;
      return;
    }
    if (current === null) {
      if (!line.trim()) return;
      // A file that does not start with "From ": not an mbox.
      throw new ArchiveError(i18n.t('ui.messages.mailArchive.notMbox', { name }));
    }
    if (size <= MAX_MESSAGE_BYTES) current.push(/^>+From /.test(line) ? line.slice(1) : line);
    size += line.length + 2;
    previousBlank = line === '';
  };

  for await (const chunk of chunks) {
    pending += bytesToBinary(chunk);
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) yield* take(line);
    // (no line break in all this: not text, or one line past any message)
    if (pending.length > MAX_MESSAGE_BYTES) {
      yield* take(pending);
      pending = '';
    }
  }
  if (pending) yield* take(pending);
  const done = finish();
  if (done) yield done;
  if (!count) throw new ArchiveError(i18n.t('ui.messages.mailArchive.noMessages', { name }));
}

const ASCTIME_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ASCTIME_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const pad = (n: number) => String(n).padStart(2, '0');

const asctime = (ms: number): string => {
  const d = new Date(Number.isFinite(ms) && ms > 0 ? ms : 0);
  return `${ASCTIME_DAYS[d.getUTCDay()]} ${ASCTIME_MONTHS[d.getUTCMonth()]} ${String(
    d.getUTCDate(),
  ).padStart(2, ' ')} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(
    d.getUTCSeconds(),
  )} ${d.getUTCFullYear()}`;
};

/**
 * One message as mboxrd, the variant every reader takes: the "From " line,
 * Status and X-Status for its read state (mutt, Thunderbird and Apple Mail
 * read them, and so does readMbox), the message with LF line ends and every
 * line that starts ">*From " quoted once more, and a blank line.
 */
export function mboxEntry(
  raw: Uint8Array | string,
  { flags = [], received = null }: { flags?: string[]; received?: number | null } = {},
): Uint8Array {
  let text = typeof raw === 'string' ? raw : bytesToBinary(raw);
  text = text.replace(/\r\n/g, '\n');
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 10) end -= 1;
  text = `${text.slice(0, end)}\n`;
  // Drop states an earlier export (or whoever sent it) wrote: read back, they
  // would be taken for this message's own state, deleted included.
  const split = text.search(/\n\n/);
  const head = split < 0 ? text : text.slice(0, split);
  const body = split < 0 ? '' : text.slice(split);
  const kept = `\n${head}`
    .replace(/\n(Status|X-Status|X-Mozilla-Status|X-Gmail-Labels):[^\n]*(\n[ \t][^\n]*)*/gi, '')
    .slice(1);
  const has = (flag: string) => flags.includes(flag);
  const status = `Status: ${has('\\Seen') ? 'RO' : 'O'}`;
  const xStatus = `X-Status: ${[
    has('\\Answered') ? 'A' : '',
    has('\\Flagged') ? 'F' : '',
    has('\\Draft') ? 'T' : '',
  ].join('')}`;
  const quoted = `${kept}\n${status}\n${xStatus}${body}`.replace(/^(>*From )/gm, '>$1');
  const when = received ?? dateOf(headerValue(text, 'Date')) ?? 0;
  return binaryToBytes(`From MAILER-DAEMON ${asctime(when)}\n${quoted}\n`);
}

// ---------------------------------------------------------------------------
// .eml

export function readEml(
  bytes: Uint8Array,
  name: string,
  extra: Partial<ArchivedMessage> = {},
): ArchivedMessage {
  let text = bytesToBinary(bytes);
  // Some tools save an mbox "From " line at the top of a single message.
  if (/^From \S+ /.test(text) && !/^From:/i.test(text)) text = text.replace(/^[^\n]*\n/, '');
  if (!looksLikeMessage(text))
    throw new ArchiveError(i18n.t('ui.messages.mailArchive.notEmail', { name }));
  // (a message saved by itself is not one waiting to be removed from a mailbox)
  return describe(text, name, { deleted: false, ...extra });
}

// ---------------------------------------------------------------------------
// zip

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array, crc = 0): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  /** The file a piece at a time (an .mbox of many GB is never held whole). */
  chunks: () => AsyncGenerator<Uint8Array>;
  /**
   * The whole file, for one that is a single message: more than
   * MAX_MESSAGE_BYTES is refused, however little of the .zip it took up.
   */
  read: () => Promise<Uint8Array>;
}

async function* streamOf(blob: Blob, deflated: boolean): AsyncGenerator<Uint8Array> {
  if (!deflated) {
    yield* chunksOf(blob);
    return;
  }
  if (typeof DecompressionStream === 'undefined') {
    throw new ArchiveError(i18n.t('ui.messages.mailArchive.zipUnsupported'));
  }
  const reader = (
    blob.stream().pipeThrough(new DecompressionStream('deflate-raw' as never)) as ReadableStream
  ).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => {
        // (damaged data: only the file it belongs to cannot be read)
        throw new ArchiveError(i18n.t('ui.messages.mailArchive.zipUnreadable'));
      });
      if (done) return;
      yield value as Uint8Array;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** The files in a .zip (stored or deflated, as every export tool writes). */
export async function readZip(file: Blob): Promise<ZipEntry[]> {
  const size = file.size;
  const tail = new Uint8Array(await file.slice(Math.max(0, size - 65_557)).arrayBuffer());
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let end = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new ArchiveError(i18n.t('ui.messages.mailArchive.zipUnreadable'));
  let count = view.getUint16(end + 10, true);
  let dirSize = view.getUint32(end + 12, true);
  let dirOffset = view.getUint32(end + 16, true);
  // Zip64: the real figures are in their own record.
  if (dirOffset === 0xffffffff || count === 0xffff) {
    const locator = end - 20;
    if (locator >= 0 && view.getUint32(locator, true) === 0x07064b50) {
      const at = Number(view.getBigUint64(locator + 8, true));
      const rec = new DataView(await file.slice(at, at + 56).arrayBuffer());
      count = Number(rec.getBigUint64(32, true));
      dirSize = Number(rec.getBigUint64(40, true));
      dirOffset = Number(rec.getBigUint64(48, true));
    }
  }
  const dir = new DataView(await file.slice(dirOffset, dirOffset + dirSize).arrayBuffer());
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let n = 0; n < count && at + 46 <= dir.byteLength; n++) {
    if (dir.getUint32(at, true) !== 0x02014b50) break;
    const method = dir.getUint16(at + 10, true);
    let compressed = dir.getUint32(at + 20, true);
    const nameLength = dir.getUint16(at + 28, true);
    const extraLength = dir.getUint16(at + 30, true);
    const commentLength = dir.getUint16(at + 32, true);
    let local = dir.getUint32(at + 42, true);
    const nameBytes = new Uint8Array(dir.buffer, dir.byteOffset + at + 46, nameLength);
    const name = new TextDecoder().decode(nameBytes);
    // Zip64 sizes and offset in the extra field.
    let extra = at + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      const id = dir.getUint16(extra, true);
      const len = dir.getUint16(extra + 2, true);
      if (id === 0x0001) {
        let p = extra + 4;
        if (dir.getUint32(at + 24, true) === 0xffffffff) p += 8;
        if (compressed === 0xffffffff) {
          compressed = Number(dir.getBigUint64(p, true));
          p += 8;
        }
        if (local === 0xffffffff) local = Number(dir.getBigUint64(p, true));
      }
      extra += 4 + len;
    }
    at = extraEnd + commentLength;
    if (name.endsWith('/')) continue;
    const chunks = async function* (): AsyncGenerator<Uint8Array> {
      if (method !== 0 && method !== 8) {
        throw new ArchiveError(i18n.t('ui.messages.mailArchive.compressionUnsupported', { name }));
      }
      const head = new DataView(await file.slice(local, local + 30).arrayBuffer());
      if (head.byteLength < 30)
        throw new ArchiveError(i18n.t('ui.messages.mailArchive.zipUnreadable'));
      const start = local + 30 + head.getUint16(26, true) + head.getUint16(28, true);
      yield* streamOf(file.slice(start, start + compressed), method === 8);
    };
    entries.push({
      name,
      chunks,
      read: async () => {
        const parts: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of chunks()) {
          size += chunk.length;
          if (size > MAX_MESSAGE_BYTES) {
            throw new ArchiveError(
              i18n.t('ui.messages.mailTransfer.tooLarge', { size: Math.round(size / 1048576) }),
            );
          }
          parts.push(chunk);
        }
        const out = new Uint8Array(size);
        let at = 0;
        for (const part of parts) {
          out.set(part, at);
          at += part.length;
        }
        return out;
      },
    });
  }
  return entries;
}

/**
 * A file being put together from many pieces (a folder's .mbox), kept as
 * Blobs of a few MB: a browser keeps those outside the page's memory, on
 * disk when there are many, so a mailbox of several GB can be exported.
 */
export class Spool {
  blobs: Blob[] = [];
  size = 0;
  crc = 0;
  private batch: Uint8Array[] = [];
  private held = 0;

  add(bytes: Uint8Array): this {
    this.crc = crc32(bytes, this.crc);
    this.size += bytes.length;
    this.batch.push(bytes);
    this.held += bytes.length;
    if (this.held >= 8 * 1024 * 1024) this.done();
    return this;
  }

  /** Everything added so far is in `blobs`. */
  done(): this {
    if (this.batch.length) this.blobs.push(new Blob(this.batch as Part[]));
    this.batch = [];
    this.held = 0;
    return this;
  }
}

/**
 * A .zip of the files given, stored (mail barely compresses and this keeps
 * the export fast). Zip64 is written when it goes past 4 GB or 65,534 files.
 */
export function writeZip(files: Array<{ name: string; data: Uint8Array[] | Spool }>): Blob {
  const parts: Part[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const encoder = new TextEncoder();
  for (const file of files) {
    const name = encoder.encode(file.name);
    let size = 0;
    let crc = 0;
    let body: Part[];
    if (file.data instanceof Spool) {
      ({ size, crc } = file.data.done());
      body = file.data.blobs;
    } else {
      for (const part of file.data) {
        size += part.length;
        crc = crc32(part, crc);
      }
      body = file.data as Part[];
    }
    const big = size >= 0xffffffff || offset >= 0xffffffff;
    const zip64 = new Uint8Array(big ? 28 : 0);
    if (big) {
      const z = new DataView(zip64.buffer);
      z.setUint16(0, 0x0001, true);
      z.setUint16(2, 24, true);
      z.setBigUint64(4, BigInt(size), true);
      z.setBigUint64(12, BigInt(size), true);
      z.setBigUint64(20, BigInt(offset), true);
    }
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, big ? 45 : 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint32(14, crc, true);
    local.setUint32(18, big ? 0xffffffff : size, true);
    local.setUint32(22, big ? 0xffffffff : size, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, big ? 20 : 0, true);
    const localZip64 = big ? zip64.slice(0, 20) : new Uint8Array(0);
    if (big) new DataView(localZip64.buffer).setUint16(2, 16, true);
    parts.push(local.buffer, name, localZip64);
    for (const part of body) parts.push(part);

    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, big ? 45 : 20, true);
    entry.setUint16(6, big ? 45 : 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, big ? 0xffffffff : size, true);
    entry.setUint32(24, big ? 0xffffffff : size, true);
    entry.setUint16(28, name.length, true);
    entry.setUint16(30, zip64.length, true);
    entry.setUint32(42, big ? 0xffffffff : offset, true);
    central.push(new Uint8Array(entry.buffer), name, zip64);
    offset += 30 + name.length + localZip64.length + size;
  }
  const dirSize = central.reduce((total, part) => total + part.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, Math.min(files.length, 0xffff), true);
  end.setUint16(10, Math.min(files.length, 0xffff), true);
  end.setUint32(12, dirSize, true);
  end.setUint32(16, Math.min(offset, 0xffffffff), true);
  const tail: Part[] = [];
  if (offset >= 0xffffffff || files.length >= 0xffff) {
    const rec = new DataView(new ArrayBuffer(56));
    rec.setUint32(0, 0x06064b50, true);
    rec.setBigUint64(4, 44n, true);
    rec.setUint16(12, 45, true);
    rec.setUint16(14, 45, true);
    rec.setBigUint64(24, BigInt(files.length), true);
    rec.setBigUint64(32, BigInt(files.length), true);
    rec.setBigUint64(40, BigInt(dirSize), true);
    rec.setBigUint64(48, BigInt(offset), true);
    const loc = new DataView(new ArrayBuffer(20));
    loc.setUint32(0, 0x07064b50, true);
    loc.setBigUint64(8, BigInt(offset + dirSize), true);
    loc.setUint32(16, 1, true);
    tail.push(rec.buffer, loc.buffer);
  }
  return new Blob([...parts, ...(central as Part[]), ...tail, end.buffer], {
    type: 'application/zip',
  });
}

// ---------------------------------------------------------------------------
// Any file

// Proton's export: label ids of its system folders.
const PROTON_FOLDERS: Record<string, string> = {
  '0': 'INBOX',
  '3': 'Trash',
  '4': 'Junk',
  '6': 'Archive',
  '7': 'Sent',
  '8': 'Drafts',
};

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

/**
 * The folder a file's path names: "Inbox.mbox" or "Sent Mail.mbox/mbox" (Apple
 * Mail) is that folder, "Work/Projects.mbox" is Work/Projects, and an .eml
 * is in the folder its directory names ("Work/Projects/0001 Hello.eml").
 * Google Takeout's "All mail Including Spam and Trash" names none: its
 * messages say where they belong (X-Gmail-Labels).
 */
export function folderFromFileName(path: string): string | null {
  let parts = path.split(/[\\/]/).filter(Boolean);
  if (parts[0] === 'Takeout' && parts[1] === 'Mail') parts = parts.slice(2);
  if (!parts.length) return null;
  const last = parts[parts.length - 1];
  if (/\.eml$/i.test(last)) parts = parts.slice(0, -1);
  else if (/^mbox$/i.test(last) && parts.length > 1) parts = parts.slice(0, -1);
  parts = parts.map((part) => part.replace(/\.(mbox|mbx|mbs|sbd)$/i, '').trim()).filter(Boolean);
  if (!parts.length) return null;
  const name = parts.join('/');
  if (/^all mail including spam and trash$/i.test(parts[parts.length - 1])) return null;
  if (/^inbox$/i.test(name)) return 'INBOX';
  return name;
}

async function* chunksOf(blob: Blob): AsyncGenerator<Uint8Array> {
  const step = 4 * 1024 * 1024;
  for (let at = 0; at < blob.size; at += step) {
    yield new Uint8Array(await blob.slice(at, at + step).arrayBuffer());
  }
}

const isZip = (head: Uint8Array) => head[0] === 0x50 && head[1] === 0x4b;

/**
 * Every message in the files given (mbox, eml, zip of either), one at a
 * time. A file that cannot be read comes as one with its `problem`, and the
 * files after it are still read.
 */
export async function* readArchives(
  files: Array<{ name: string; blob: Blob }>,
): AsyncGenerator<ArchivedMessage> {
  for (const { name, blob } of files) {
    try {
      yield* readArchive(name, blob);
    } catch (err) {
      if (!(err instanceof ArchiveError)) throw err;
      yield unreadable(baseName(name), err.message);
    }
  }
}

async function* readArchive(name: string, blob: Blob): AsyncGenerator<ArchivedMessage> {
  const lower = name.toLowerCase();
  if (/\.olm$/.test(lower)) {
    throw new ArchiveError(
      i18n.t('ui.messages.mailArchive.outlookForMac', { name: baseName(name) }),
    );
  }
  const magic = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  if (/\.(pst|ost)$/.test(lower) || bytesToBinary(magic) === '!BDN') {
    const { readPst, blobReader, PstError } = await import('./pst');
    try {
      for await (const item of readPst(blobReader(blob), baseName(name))) {
        yield {
          raw: item.raw,
          source: item.source,
          flags: item.flags,
          deleted: false,
          received: item.received,
          folder: item.folder,
          labels: [],
          messageId: item.messageId,
          notMail: item.skipped,
          problem: item.problem,
        };
      }
    } catch (err) {
      if (err instanceof PstError) throw new ArchiveError(`${baseName(name)}: ${err.message}`);
      throw err;
    }
    return;
  }
  if (/\.(json|txt|html|csv)$/.test(lower)) return;
  const head = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  if (isZip(head)) {
    const entries = await readZip(blob);
    const metadata = new Map(
      entries.filter((e) => /\.metadata\.json$/i.test(e.name)).map((e) => [e.name, e]),
    );
    for (const entry of entries) {
      if (/\.eml$/i.test(entry.name)) {
        const source = `${baseName(name)}/${entry.name}`;
        let message: ArchivedMessage;
        try {
          const extra = await protonState(
            metadata.get(entry.name.replace(/\.eml$/i, '.metadata.json')),
          );
          message = readEml(await entry.read(), source, extra);
        } catch (err) {
          // One file that is not a message does not stop the rest.
          if (!(err instanceof ArchiveError)) throw err;
          yield unreadable(source, err.message);
          continue;
        }
        yield { ...message, folder: message.folder ?? folderFromFileName(entry.name) };
      } else if (/(\.mbox|\.mbx|\/mbox)$/i.test(entry.name)) {
        const folder = folderFromFileName(entry.name);
        try {
          for await (const message of readMbox(entry.chunks(), entry.name)) {
            yield { ...message, folder: message.folder ?? folder };
          }
        } catch (err) {
          // (an empty or damaged mailbox among others: the others go on)
          if (!(err instanceof ArchiveError)) throw err;
          yield unreadable(`${baseName(name)}/${entry.name}`, err.message);
        }
      }
    }
    return;
  }
  if (/\.eml$/i.test(lower) || (!/mbox/i.test(lower) && !/^From /.test(bytesToBinary(head)))) {
    const message = readEml(new Uint8Array(await blob.arrayBuffer()), baseName(name));
    // A folder picked whole: the folder each file sits in.
    const folder = name.includes('/') ? folderFromFileName(name) : null;
    yield { ...message, folder: message.folder ?? folder };
    return;
  }
  const folder = folderFromFileName(name);
  for await (const message of readMbox(chunksOf(blob), baseName(name))) {
    yield { ...message, folder: message.folder ?? folder };
  }
}

async function protonState(entry: ZipEntry | undefined): Promise<Partial<ArchivedMessage>> {
  if (!entry) return {};
  try {
    const meta = JSON.parse(new TextDecoder().decode(await entry.read()));
    const payload = meta?.Payload || meta;
    const ids: string[] = (payload?.LabelIDs || []).map(String);
    const flags: string[] = [];
    if (!payload?.Unread) flags.push('\\Seen');
    if (ids.includes('10')) flags.push('\\Flagged');
    if (ids.includes('8') || ids.includes('1')) flags.push('\\Draft');
    const folder =
      ['3', '4', '8', '7', '0', '6']
        .map((id) => (ids.includes(id) ? PROTON_FOLDERS[id] : null))
        .find(Boolean) || null;
    const time = Number(payload?.Time);
    return {
      flags,
      folder,
      received: Number.isFinite(time) && time > 0 ? time * 1000 : undefined,
    } as Partial<ArchivedMessage>;
  } catch {
    return {};
  }
}
