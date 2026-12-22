/**
 * Reading Outlook data files (.pst), in the browser, the desktop apps and on
 * phones alike: no native code, the file read a piece at a time from disk.
 *
 * Written from Microsoft's published format ([MS-PST]), with the structure
 * of java-libpst (Apache-2.0) and pst-extractor (MIT) as a guide; the
 * decoding table for "compressible encryption" below is the one in both.
 * Reads Unicode (Outlook 2003 and later) and ANSI (Outlook 97-2002) files.
 *
 * Each e-mail comes out as an RFC 5322 message: the headers it arrived with
 * when Outlook kept them (PR_TRANSPORT_MESSAGE_HEADERS), else ones made from
 * its properties, and its text, HTML and attachments as MIME parts. Its read,
 * replied, flagged and draft state and its folder come along. Calendar items,
 * contacts, tasks and notes are counted and left out.
 */

import { i18n } from './i18n';

/** How the NDB layer hides data in "compressible encryption" files: byte map. */
const PERMUTE_DECODE = new Uint8Array([
  0x47, 0xf1, 0xb4, 0xe6, 0x0b, 0x6a, 0x72, 0x48, 0x85, 0x4e, 0x9e, 0xeb, 0xe2, 0xf8, 0x94, 0x53,
  0xe0, 0xbb, 0xa0, 0x02, 0xe8, 0x5a, 0x09, 0xab, 0xdb, 0xe3, 0xba, 0xc6, 0x7c, 0xc3, 0x10, 0xdd,
  0x39, 0x05, 0x96, 0x30, 0xf5, 0x37, 0x60, 0x82, 0x8c, 0xc9, 0x13, 0x4a, 0x6b, 0x1d, 0xf3, 0xfb,
  0x8f, 0x26, 0x97, 0xca, 0x91, 0x17, 0x01, 0xc4, 0x32, 0x2d, 0x6e, 0x31, 0x95, 0xff, 0xd9, 0x23,
  0xd1, 0x00, 0x5e, 0x79, 0xdc, 0x44, 0x3b, 0x1a, 0x28, 0xc5, 0x61, 0x57, 0x20, 0x90, 0x3d, 0x83,
  0xb9, 0x43, 0xbe, 0x67, 0xd2, 0x46, 0x42, 0x76, 0xc0, 0x6d, 0x5b, 0x7e, 0xb2, 0x0f, 0x16, 0x29,
  0x3c, 0xa9, 0x03, 0x54, 0x0d, 0xda, 0x5d, 0xdf, 0xf6, 0xb7, 0xc7, 0x62, 0xcd, 0x8d, 0x06, 0xd3,
  0x69, 0x5c, 0x86, 0xd6, 0x14, 0xf7, 0xa5, 0x66, 0x75, 0xac, 0xb1, 0xe9, 0x45, 0x21, 0x70, 0x0c,
  0x87, 0x9f, 0x74, 0xa4, 0x22, 0x4c, 0x6f, 0xbf, 0x1f, 0x56, 0xaa, 0x2e, 0xb3, 0x78, 0x33, 0x50,
  0xb0, 0xa3, 0x92, 0xbc, 0xcf, 0x19, 0x1c, 0xa7, 0x63, 0xcb, 0x1e, 0x4d, 0x3e, 0x4b, 0x1b, 0x9b,
  0x4f, 0xe7, 0xf0, 0xee, 0xad, 0x3a, 0xb5, 0x59, 0x04, 0xea, 0x40, 0x55, 0x25, 0x51, 0xe5, 0x7a,
  0x89, 0x38, 0x68, 0x52, 0x7b, 0xfc, 0x27, 0xae, 0xd7, 0xbd, 0xfa, 0x07, 0xf4, 0xcc, 0x8e, 0x5f,
  0xef, 0x35, 0x9c, 0x84, 0x2b, 0x15, 0xd5, 0x77, 0x34, 0x49, 0xb6, 0x12, 0x0a, 0x7f, 0x71, 0x88,
  0xfd, 0x9d, 0x18, 0x41, 0x7d, 0x93, 0xd8, 0x58, 0x2c, 0xce, 0xfe, 0x24, 0xaf, 0xde, 0xb8, 0x36,
  0xc8, 0xa1, 0x80, 0xa6, 0x99, 0x98, 0xa8, 0x2f, 0x0e, 0x81, 0x65, 0x73, 0xe4, 0xc2, 0xa2, 0x8a,
  0xd4, 0xe1, 0x11, 0xd0, 0x08, 0x8b, 0x2a, 0xf2, 0xed, 0x9a, 0x64, 0x3f, 0xc1, 0x6c, 0xf9, 0xec,
]);

export class PstError extends Error {}

// The most records one table on a heap is read for (a heap holds far fewer).
const MAX_RECORDS = 100_000;
// How deep any tree in a real file goes, with room to spare.
const MAX_DEPTH = 8;
// One value (a body, an attachment): past what a server takes as a message.
const MAX_VALUE_BYTES = 80 * 1024 * 1024;

type Read = (offset: number, length: number) => Promise<Uint8Array>;

interface BlockRef {
  offset: number;
  size: number;
}

interface NodeEntry {
  nid: number;
  data: number;
  sub: number;
  parent: number;
}

const NID_TYPE = (nid: number) => nid & 0x1f;
const NID_TYPE_NORMAL_FOLDER = 0x02;
const NID_TYPE_NORMAL_MESSAGE = 0x04;
const NID_ROOT_FOLDER = 0x122;
const NID_RECIPIENT_TABLE = 0x692;
const NID_ATTACHMENT_TABLE = 0x671;

const u16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u32 = (b: Uint8Array, o: number) =>
  (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
// Block ids and offsets fit in 53 bits in any real file.
const u64 = (b: Uint8Array, o: number) => u32(b, o) + u32(b, o + 4) * 0x100000000;

const utf16 = new TextDecoder('utf-16le');

/** The node and block layer: which bytes a node or block id stands for. */
class Ndb {
  unicode = true;
  crypt = 0;
  nodes = new Map<number, NodeEntry>();
  blocks = new Map<number, BlockRef>();

  constructor(private read: Read) {}

  async open() {
    const head = await this.read(0, 564);
    if (u32(head, 0) !== 0x4e444221) throw new PstError(i18n.t('ui.messages.pst.notOutlookFile'));
    const version = u16(head, 10);
    if (version === 14 || version === 15) this.unicode = false;
    else if (version === 23) this.unicode = true;
    else if (version >= 36) {
      throw new PstError(i18n.t('ui.messages.pst.offlineCache'));
    } else throw new PstError(i18n.t('ui.messages.pst.versionUnsupported'));
    this.crypt = head[this.unicode ? 513 : 461];
    if (this.crypt === 2) {
      throw new PstError(i18n.t('ui.messages.pst.highEncryption'));
    }
    const nbt = this.unicode ? u64(head, 224) : u32(head, 188);
    const bbt = this.unicode ? u64(head, 240) : u32(head, 196);
    await this.walk(bbt, 0x80);
    await this.walk(nbt, 0x81);
  }

  // (A real index is a few levels deep. The depth is held so a damaged or
  // made-up file whose pages point at each other is not walked for ever.)
  private async walk(offset: number, type: number, depth = 0): Promise<void> {
    if (depth > MAX_DEPTH) throw new PstError(i18n.t('ui.messages.pst.indexDamaged'));
    const page = await this.read(offset, 512);
    if (page.length < 512) throw new PstError(i18n.t('ui.messages.pst.indexDamaged'));
    const meta = this.unicode ? 488 : 496;
    const count = page[meta];
    const entrySize = page[meta + 2];
    const level = page[meta + 3];
    if (page[this.unicode ? 496 : 500] !== type)
      throw new PstError(i18n.t('ui.messages.pst.indexDamaged'));
    for (let i = 0; i < count; i++) {
      const at = i * entrySize;
      if (level > 0) {
        const child = this.unicode ? u64(page, at + 16) : u32(page, at + 8);
        await this.walk(child, type, depth + 1);
      } else if (type === 0x80) {
        const bid = this.unicode ? u64(page, at) : u32(page, at);
        const ib = this.unicode ? u64(page, at + 8) : u32(page, at + 4);
        const cb = u16(page, this.unicode ? at + 16 : at + 8);
        this.blocks.set(bid - (bid % 2), { offset: ib, size: cb });
      } else {
        const w = this.unicode ? 8 : 4;
        const nid = u32(page, at);
        const data = this.unicode ? u64(page, at + w) : u32(page, at + w);
        const sub = this.unicode ? u64(page, at + 2 * w) : u32(page, at + 2 * w);
        const parent = u32(page, at + 3 * w);
        this.nodes.set(nid, { nid, data, sub, parent });
      }
    }
  }

  /** One block's bytes as stored (external blocks decoded). */
  async block(bid: number): Promise<Uint8Array> {
    const ref = this.blocks.get(bid - (bid % 2));
    if (!ref) throw new PstError(i18n.t('ui.messages.pst.blockMissing'));
    const data = await this.read(ref.offset, ref.size);
    const internal = (bid & 0x2) !== 0;
    if (!internal && this.crypt === 1) {
      const out = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i++) out[i] = PERMUTE_DECODE[data[i]];
      return out;
    }
    return data;
  }

  /** A data tree (block, XBLOCK or XXBLOCK) as its list of data blocks. */
  async dataBlocks(
    bid: number,
    budget = { left: MAX_VALUE_BYTES },
    depth = 0,
  ): Promise<Uint8Array[]> {
    if (!bid) return [];
    if (depth > MAX_DEPTH) throw new PstError(i18n.t('ui.messages.pst.blockMissing'));
    const data = await this.block(bid);
    if ((bid & 0x2) === 0) {
      // (more than any message a server takes: not read into memory)
      budget.left -= data.length;
      if (budget.left < 0)
        throw new PstError(i18n.t('ui.messages.mailTransfer.tooLarge', { size: '80+' }));
      return [data];
    }
    const level = data[1];
    const count = u16(data, 2);
    const w = this.unicode ? 8 : 4;
    const out: Uint8Array[] = [];
    for (let i = 0; i < count; i++) {
      const child = this.unicode ? u64(data, 8 + i * w) : u32(data, 8 + i * w);
      if (level === 1) {
        const block = await this.block(child);
        budget.left -= block.length;
        if (budget.left < 0)
          throw new PstError(i18n.t('ui.messages.mailTransfer.tooLarge', { size: '80+' }));
        out.push(block);
      } else out.push(...(await this.dataBlocks(child, budget, depth + 1)));
    }
    return out;
  }

  /** The subnodes under a node: nid to its data and own subnodes. */
  async subnodes(bid: number, into = new Map<number, { data: number; sub: number }>(), depth = 0) {
    if (!bid) return into;
    if (depth > MAX_DEPTH) throw new PstError(i18n.t('ui.messages.pst.blockMissing'));
    const data = await this.block(bid);
    const level = data[1];
    const count = u16(data, 2);
    const w = this.unicode ? 8 : 4;
    const start = this.unicode ? 8 : 4;
    for (let i = 0; i < count; i++) {
      if (level === 0) {
        const at = start + i * 3 * w;
        const nid = u32(data, at);
        const d = this.unicode ? u64(data, at + w) : u32(data, at + w);
        const s = this.unicode ? u64(data, at + 2 * w) : u32(data, at + 2 * w);
        into.set(nid, { data: d, sub: s });
      } else {
        const at = start + i * 2 * w;
        const child = this.unicode ? u64(data, at + w) : u32(data, at + w);
        await this.subnodes(child, into, depth + 1);
      }
    }
    return into;
  }
}

type Subnodes = Map<number, { data: number; sub: number }>;

/** A heap on a node: its blocks, and the items in them by heap id. */
class Heap {
  constructor(
    public blocks: Uint8Array[],
    public ndb: Ndb,
    public subs: Subnodes,
  ) {}

  static async load(ndb: Ndb, data: number, sub: number): Promise<Heap> {
    const blocks = await ndb.dataBlocks(data);
    if (!blocks.length || blocks[0][2] !== 0xec)
      throw new PstError(i18n.t('ui.messages.pst.heapDamaged'));
    return new Heap(blocks, ndb, await ndb.subnodes(sub));
  }

  get clientSig() {
    return this.blocks[0][3];
  }

  get userRoot() {
    return u32(this.blocks[0], 4);
  }

  item(hid: number): Uint8Array {
    if (!hid) return new Uint8Array(0);
    const index = (hid >>> 5) & 0x7ff;
    const block = this.blocks[hid >>> 16];
    if (!block || !index) return new Uint8Array(0);
    const map = u16(block, 0);
    const start = u16(block, map + 4 + (index - 1) * 2);
    const end = u16(block, map + 4 + index * 2);
    return block.subarray(start, end);
  }

  /** A value by HNID: a heap item, or the data of a subnode. */
  async value(hnid: number): Promise<Uint8Array> {
    if ((hnid & 0x1f) === 0) return this.item(hnid);
    const sub = this.subs.get(hnid);
    if (!sub) return new Uint8Array(0);
    return concat(await this.ndb.dataBlocks(sub.data));
  }
}

const concat = (parts: Uint8Array[]): Uint8Array => {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** A BTree on the heap: its leaf records. */
function bthRecords(heap: Heap, hid: number): { key: Uint8Array; data: Uint8Array }[] {
  const head = heap.item(hid);
  if (head[0] !== 0xb5) return [];
  const keySize = head[1];
  const dataSize = head[2];
  const levels = head[3];
  const out: { key: Uint8Array; data: Uint8Array }[] = [];
  if (levels > MAX_DEPTH || !keySize) return out;
  const visit = (at: number, level: number) => {
    const rows = heap.item(at);
    const size = keySize + (level > 0 ? 4 : dataSize);
    for (let i = 0; i + size <= rows.length && out.length < MAX_RECORDS; i += size) {
      if (level > 0) visit(u32(rows, i + keySize), level - 1);
      else
        out.push({
          key: rows.subarray(i, i + keySize),
          data: rows.subarray(i + keySize, i + size),
        });
    }
  };
  visit(u32(head, 4), levels);
  return out;
}

type Value = string | number | boolean | Uint8Array | Date | null;
type Props = Map<number, Value>;

const FIXED: Record<number, number> = { 0x2: 2, 0x3: 4, 0xb: 1, 0x4: 4, 0xa: 4 };

function decodeValue(type: number, bytes: Uint8Array, codepage: string): Value {
  switch (type) {
    case 0x1f:
      return utf16.decode(bytes).replace(/\0+$/, '');
    case 0x1e:
      return decodeText(bytes, codepage).replace(/\0+$/, '');
    case 0x40: {
      // FILETIME: 100 ns since 1601
      const ticks = u32(bytes, 0) + u32(bytes, 4) * 0x100000000;
      const ms = ticks / 10_000 - 11_644_473_600_000;
      return Number.isFinite(ms) && ms > 0 ? new Date(ms) : null;
    }
    case 0x14:
      return u32(bytes, 0) + u32(bytes, 4) * 0x100000000;
    default:
      return bytes;
  }
}

const decodeText = (bytes: Uint8Array, codepage: string) => {
  try {
    return new TextDecoder(codepage || 'windows-1252').decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
};

/** A property context: a node's properties by id. */
async function readPc(heap: Heap, codepage = ''): Promise<Props> {
  const props: Props = new Map();
  if (heap.clientSig !== 0xbc) return props;
  for (const { key, data } of bthRecords(heap, heap.userRoot)) {
    const id = u16(key, 0);
    const type = u16(data, 0);
    const raw = u32(data, 2);
    if (type in FIXED) {
      props.set(id, type === 0xb ? (raw & 0xff) !== 0 : type === 0x2 ? raw & 0xffff : raw);
    } else if (type === 0x0d) {
      props.set(id, raw); // an object: its subnode id
    } else {
      props.set(id, decodeValue(type, await heap.value(raw), codepage));
    }
  }
  return props;
}

/** A table context: its rows, each as properties by id. */
async function readTc(heap: Heap, codepage = ''): Promise<Props[]> {
  if (heap.clientSig !== 0x7c) return [];
  const info = heap.item(heap.userRoot);
  const columns = info[1];
  const rowEnd = u16(info, 2 + 3 * 2);
  const ceb = u16(info, 2 + 2 * 2);
  const hnidRows = u32(info, 14);
  const cols: { id: number; type: number; at: number; size: number; bit: number }[] = [];
  for (let i = 0; i < columns; i++) {
    const at = 22 + i * 8;
    cols.push({
      type: u16(info, at),
      id: u16(info, at + 2),
      at: u16(info, at + 4),
      size: info[at + 6],
      bit: info[at + 7],
    });
  }
  if (!hnidRows || !rowEnd) return [];
  // Rows in a subnode are split across blocks; in the heap they are one item.
  let chunks: Uint8Array[];
  if ((hnidRows & 0x1f) === 0) chunks = [heap.item(hnidRows)];
  else {
    const sub = heap.subs.get(hnidRows);
    chunks = sub ? await heap.ndb.dataBlocks(sub.data) : [];
  }
  const rows: Props[] = [];
  for (const chunk of chunks) {
    for (let at = 0; at + rowEnd <= chunk.length; at += rowEnd) {
      const row = chunk.subarray(at, at + rowEnd);
      const props: Props = new Map();
      for (const col of cols) {
        if (!(row[ceb + (col.bit >> 3)] & (1 << (7 - (col.bit & 7))))) continue;
        const cell = row.subarray(col.at, col.at + col.size);
        if (col.type in FIXED) {
          const raw = col.size >= 4 ? u32(cell, 0) : col.size === 2 ? u16(cell, 0) : cell[0];
          props.set(col.id, col.type === 0xb ? raw !== 0 : raw);
        } else if (col.size === 8) {
          props.set(col.id, decodeValue(col.type, cell, codepage));
        } else {
          props.set(col.id, decodeValue(col.type, await heap.value(u32(cell, 0)), codepage));
        }
      }
      rows.push(props);
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Messages

export interface PstMessage {
  raw: Uint8Array;
  folder: string;
  flags: string[];
  received: number | null;
  messageId: string | null;
  source: string;
}

const str = (v: Value | undefined): string => (typeof v === 'string' ? v : '');
const bytesOf = (v: Value | undefined): Uint8Array | null =>
  v instanceof Uint8Array ? v : typeof v === 'string' ? new TextEncoder().encode(v) : null;

const CODEPAGES: Record<number, string> = {
  65001: 'utf-8',
  1252: 'windows-1252',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  932: 'shift_jis',
  936: 'gbk',
  949: 'euc-kr',
  950: 'big5',
  20127: 'us-ascii',
  28591: 'iso-8859-1',
  28592: 'iso-8859-2',
  28605: 'iso-8859-15',
};

const encodeWord = (text: string) =>
  /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${b64(new TextEncoder().encode(text))}?=`;

const b64 = (bytes: Uint8Array) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
  }
  return btoa(s);
};

const wrap76 = (text: string) => text.replace(/.{76}/g, '$&\r\n');

/** A value on one header line: no line breaks or other control characters. */
// eslint-disable-next-line no-control-regex
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

/** A name before an address, quoted: "Doe, John" is one name, not two. */
const displayName = (name: string) =>
  /^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, '\\$&')}"` : encodeWord(name);

const address = (name: string, email: string) => {
  // (nothing that could end the address or the line it is on)
  const mail = oneLine(email).replace(/[\s<>,;"]+/g, '');
  if (!mail || !mail.includes('@')) return name ? `${displayName(name)} <>` : '';
  if (!name || name === mail) return mail;
  return `${displayName(name)} <${mail}>`;
};

/**
 * A subject less the mark Outlook stores before one with a prefix ("RE: "):
 * U+0001 and a character that gives the prefix's length ([MS-PST] 2.5.3.1.1.1).
 */
// eslint-disable-next-line no-control-regex
const subjectOf = (text: string) => text.replace(/^\u0001[\s\S]/, '');

const rfc2822Date = (d: Date) => d.toUTCString().replace('GMT', '+0000');

/** Header lines of the headers Outlook kept, less those about the body. */
function keptHeaders(text: string): string {
  const unfolded = text
    .replace(/\r?\n/g, '\r\n')
    .replace(/^Microsoft Mail Internet Headers Version 2\.0\r\n/i, '')
    .trim();
  const out: string[] = [];
  let skip = false;
  for (const line of unfolded.split('\r\n')) {
    if (/^[ \t]/.test(line)) {
      if (!skip) out.push(line);
      continue;
    }
    skip = /^(content-type|content-transfer-encoding|mime-version|content-disposition):/i.test(
      line,
    );
    if (!skip && line) out.push(line);
  }
  return out.join('\r\n');
}

const part = (headers: string[], body: Uint8Array) =>
  `${headers.join('\r\n')}\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(b64(body))}\r\n`;

let boundaryCount = 0;
const boundary = () => `----=_fe_pst_${Date.now().toString(36)}_${(boundaryCount += 1)}`;

interface Attachment {
  name: string;
  type: string;
  cid: string;
  data: Uint8Array;
}

/** The whole message, as RFC 5322 text. */
export function buildMime(fields: {
  headers: string;
  text: string;
  html: string;
  attachments: Attachment[];
}): Uint8Array {
  const textPart = part(
    ['Content-Type: text/plain; charset=UTF-8'],
    new TextEncoder().encode(fields.text),
  );
  const htmlPart = part(
    ['Content-Type: text/html; charset=UTF-8'],
    new TextEncoder().encode(fields.html),
  );
  let body: string;
  let type: string;
  if (fields.html && fields.text) {
    const b = boundary();
    type = `multipart/alternative; boundary="${b}"`;
    body = `--${b}\r\n${textPart}--${b}\r\n${htmlPart}--${b}--\r\n`;
  } else if (fields.html) {
    type = 'text/html; charset=UTF-8';
    body = '';
  } else {
    type = 'text/plain; charset=UTF-8';
    body = '';
  }
  let head = `${fields.headers}\r\nMIME-Version: 1.0\r\n`;
  if (!fields.attachments.length) {
    if (body) return new TextEncoder().encode(`${head}Content-Type: ${type}\r\n\r\n${body}`);
    return new TextEncoder().encode(
      `${head}${(fields.html ? htmlPart : textPart).replace(/^/, '')}`,
    );
  }
  const mixed = boundary();
  head += `Content-Type: multipart/mixed; boundary="${mixed}"\r\n\r\n`;
  let out = `--${mixed}\r\n`;
  out += body ? `Content-Type: ${type}\r\n\r\n${body}` : fields.html ? htmlPart : textPart;
  for (const file of fields.attachments) {
    const name = file.name || 'attachment';
    const encoded = encodeWord(name).replace(/"/g, '');
    out += `--${mixed}\r\n${part(
      [
        `Content-Type: ${/^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? file.type : 'application/octet-stream'}; name="${encoded}"`,
        `Content-Disposition: ${file.cid ? 'inline' : 'attachment'}; filename="${encoded}"`,
        ...(file.cid ? [`Content-ID: <${oneLine(file.cid).replace(/[\s<>]+/g, '')}>`] : []),
      ],
      file.data,
    )}`;
  }
  out += `--${mixed}--\r\n`;
  return new TextEncoder().encode(head + out);
}

// MAPI property ids
const P = {
  messageClass: 0x001a,
  subject: 0x0037,
  submitTime: 0x0039,
  sentRepName: 0x0042,
  sentRepEmail: 0x0065,
  transportHeaders: 0x007d,
  displayTo: 0x0e04,
  deliveryTime: 0x0e06,
  messageFlags: 0x0e07,
  body: 0x1000,
  html: 0x1013,
  internetMessageId: 0x1035,
  references: 0x1039,
  inReplyTo: 0x1042,
  lastVerb: 0x1081,
  flagStatus: 0x1090,
  senderName: 0x0c1a,
  senderEmail: 0x0c1f,
  senderSmtp: 0x5d01,
  sentRepSmtp: 0x5d02,
  recipientType: 0x0c15,
  displayName: 0x3001,
  emailAddress: 0x3003,
  smtpAddress: 0x39fe,
  attachData: 0x3701,
  attachFilename: 0x3704,
  attachMethod: 0x3705,
  attachLongFilename: 0x3707,
  attachMime: 0x370e,
  attachCid: 0x3712,
  codepage: 0x3ffd,
  internetCodepage: 0x3fde,
  rowId: 0x67f2,
} as const;

/** Mail only: notes, posts, receipts and meeting mail; not contacts or events. */
const isMail = (cls: string) =>
  !cls || /^(ipm\.note|ipm\.post|ipm\.schedule\.meeting|report\.ipm\.note|ipm$)/i.test(cls);

async function messageOf(
  ndb: Ndb,
  node: NodeEntry,
): Promise<{ raw: Uint8Array; props: Props } | 'skip'> {
  const heap = await Heap.load(ndb, node.data, node.sub);
  let props = await readPc(heap);
  const cp = CODEPAGES[Number(props.get(P.internetCodepage) || props.get(P.codepage))] || '';
  if (cp && !ndb.unicode) props = await readPc(heap, cp);
  if (!isMail(str(props.get(P.messageClass)))) return 'skip';

  const kept = str(props.get(P.transportHeaders));
  let headers: string;
  if (/^[\w-]+:/m.test(kept) && /^(from|date):/im.test(kept)) {
    headers = keptHeaders(kept);
  } else {
    // Made from the message's properties.
    const recipients: Record<number, string[]> = { 1: [], 2: [], 3: [] };
    const table = heap.subs.get(NID_RECIPIENT_TABLE);
    if (table) {
      const rows = await readTc(await Heap.load(ndb, table.data, table.sub), cp);
      for (const row of rows) {
        const type = Number(row.get(P.recipientType)) || 1;
        const line = address(
          str(row.get(P.displayName)),
          str(row.get(P.smtpAddress)) || str(row.get(P.emailAddress)),
        );
        if (line) (recipients[type] ??= []).push(line);
      }
    }
    const from = address(
      str(props.get(P.sentRepName)) || str(props.get(P.senderName)),
      str(props.get(P.sentRepSmtp)) ||
        str(props.get(P.senderSmtp)) ||
        str(props.get(P.sentRepEmail)) ||
        str(props.get(P.senderEmail)),
    );
    const when = (props.get(P.submitTime) || props.get(P.deliveryTime)) as Date | null;
    const lines = [
      from ? `From: ${from}` : '',
      recipients[1].length ? `To: ${recipients[1].join(', ')}` : '',
      recipients[2].length ? `Cc: ${recipients[2].join(', ')}` : '',
      recipients[3].length ? `Bcc: ${recipients[3].join(', ')}` : '',
      `Subject: ${encodeWord(subjectOf(str(props.get(P.subject))))}`,
      when instanceof Date ? `Date: ${rfc2822Date(when)}` : '',
      oneLine(str(props.get(P.internetMessageId)))
        ? `Message-ID: ${oneLine(str(props.get(P.internetMessageId)))}`
        : '',
      oneLine(str(props.get(P.inReplyTo)))
        ? `In-Reply-To: ${oneLine(str(props.get(P.inReplyTo)))}`
        : '',
      oneLine(str(props.get(P.references)))
        ? `References: ${oneLine(str(props.get(P.references)))}`
        : '',
    ];
    headers = lines.filter(Boolean).join('\r\n');
  }

  const htmlValue = props.get(P.html);
  const html =
    htmlValue instanceof Uint8Array
      ? decodeText(htmlValue, cp || 'utf-8')
      : typeof htmlValue === 'string'
        ? htmlValue
        : '';
  const text = str(props.get(P.body));

  const attachments: Attachment[] = [];
  const attachTable = heap.subs.get(NID_ATTACHMENT_TABLE);
  if (attachTable) {
    const rows = await readTc(await Heap.load(ndb, attachTable.data, attachTable.sub), cp);
    for (const row of rows) {
      const sub = heap.subs.get(Number(row.get(P.rowId)));
      if (!sub) continue;
      const attach = await readPc(await Heap.load(ndb, sub.data, sub.sub), cp);
      const method = Number(attach.get(P.attachMethod));
      // 1: by value. Embedded messages (5) and links are left out.
      if (method !== 1 && method !== 0) continue;
      const data = bytesOf(attach.get(P.attachData));
      if (!data) continue;
      attachments.push({
        name: str(attach.get(P.attachLongFilename)) || str(attach.get(P.attachFilename)),
        type: str(attach.get(P.attachMime)),
        cid: str(attach.get(P.attachCid)),
        data,
      });
    }
  }

  return { raw: buildMime({ headers, text, html, attachments }), props };
}

const flagsOf = (props: Props): string[] => {
  const flags: string[] = [];
  const status = Number(props.get(P.messageFlags)) || 0;
  if (status & 0x1) flags.push('\\Seen');
  if (status & 0x8) flags.push('\\Draft');
  if (Number(props.get(P.flagStatus)) === 2) flags.push('\\Flagged');
  const verb = Number(props.get(P.lastVerb));
  if (verb === 102 || verb === 103) flags.push('\\Answered');
  return flags;
};

/** Read from a Blob (a File the user picked), a piece at a time. */
export const blobReader =
  (blob: Blob): Read =>
  async (offset, length) =>
    new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());

/**
 * Every e-mail in an Outlook data file, with the folder it is in ("Inbox",
 * "Projects/2024"; Outlook's own top folders are left out of the path).
 */
export async function* readPst(
  read: Read,
  name: string,
): AsyncGenerator<PstMessage & { skipped?: boolean; problem?: string }> {
  const ndb = new Ndb(read);
  await ndb.open();

  // Folder names and paths, from the folders' own properties.
  const names = new Map<number, string>();
  for (const node of ndb.nodes.values()) {
    if (NID_TYPE(node.nid) !== NID_TYPE_NORMAL_FOLDER) continue;
    try {
      const props = await readPc(await Heap.load(ndb, node.data, node.sub));
      names.set(node.nid, str(props.get(P.displayName)));
    } catch {
      names.set(node.nid, '');
    }
  }
  const pathOf = (nid: number): string => {
    const parts: string[] = [];
    let at = ndb.nodes.get(nid);
    for (let depth = 0; at && depth < 64; depth++) {
      if (at.nid === NID_ROOT_FOLDER || at.parent === at.nid) break;
      const parent = ndb.nodes.get(at.parent);
      // The message store's top folder ("Top of Personal Folders")
      if (!parent || parent.nid === NID_ROOT_FOLDER) break;
      parts.unshift(names.get(at.nid) || 'Folder');
      at = parent;
    }
    return parts.join('/').replace(/^(Top of [^/]*|Root - Mailbox|IPM_SUBTREE)\//i, '') || 'INBOX';
  };

  let count = 0;
  for (const node of ndb.nodes.values()) {
    if (NID_TYPE(node.nid) !== NID_TYPE_NORMAL_MESSAGE) continue;
    if (NID_TYPE(node.parent) !== NID_TYPE_NORMAL_FOLDER) continue;
    count += 1;
    const folder = pathOf(node.parent);
    const source = `${name} #${count}`;
    let result;
    try {
      result = await messageOf(ndb, node);
    } catch (err) {
      // One damaged item is reported, and the rest of the file is still read.
      yield {
        raw: new Uint8Array(0),
        folder,
        flags: [],
        received: null,
        messageId: null,
        source,
        problem: (err as Error)?.message || i18n.t('ui.messages.pst.blockMissing'),
      };
      continue;
    }
    if (result === 'skip') {
      yield {
        raw: new Uint8Array(0),
        folder,
        flags: [],
        received: null,
        messageId: null,
        source,
        skipped: true,
      };
      continue;
    }
    const delivered = result.props.get(P.deliveryTime) || result.props.get(P.submitTime);
    const messageId = str(result.props.get(P.internetMessageId)).replace(/^<|>$/g, '') || null;
    yield {
      raw: result.raw,
      folder,
      flags: flagsOf(result.props),
      received: delivered instanceof Date ? delivered.getTime() : null,
      messageId,
      source,
    };
  }
}
