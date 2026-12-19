/**
 * A small Outlook data file (.pst, Unicode, [MS-PST]) for tests: folders and
 * messages with the properties given, no attachments. Laid out as Outlook
 * lays one out where it matters to a reader (header, node and block B-trees,
 * heaps with property contexts); nothing else (no allocation maps, CRCs).
 */
type Prop = { id: number; type: number; value: string | number | Date | boolean };

export interface PstFolder {
  nid: number;
  parent: number;
  name: string;
}

export interface PstMail {
  nid: number;
  parent: number;
  props: Prop[];
  /** Written with a heap that cannot be read, as a damaged file has. */
  damaged?: boolean;
}

const le = (n: number, bytes: number) => {
  const out = new Uint8Array(bytes);
  let v = n;
  for (let i = 0; i < bytes; i++) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  return out;
};

const utf16 = (text: string) => {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) out.set(le(text.charCodeAt(i), 2), i * 2);
  return out;
};

const filetime = (d: Date) => le((d.getTime() + 11_644_473_600_000) * 10_000, 8);

/** A heap holding one property context. */
function pcHeap(props: Prop[]): Uint8Array {
  const items: Uint8Array[] = [];
  const add = (bytes: Uint8Array) => {
    items.push(bytes);
    return items.length << 5;
  };
  const records = [...props].sort((a, b) => a.id - b.id);
  const rows: number[] = [];
  const recordBytes: Uint8Array[] = [];
  for (const p of records) {
    let value: number;
    if (p.type === 0x1f) value = add(utf16(String(p.value)));
    else if (p.type === 0x40) value = add(filetime(p.value as Date));
    else if (p.type === 0xb) value = p.value ? 1 : 0;
    else value = Number(p.value);
    recordBytes.push(new Uint8Array([...le(p.id, 2), ...le(p.type, 2), ...le(value, 4)]));
    rows.push(value);
  }
  const recordsHid = add(new Uint8Array(recordBytes.flatMap((r) => [...r])));
  const bthHid = add(new Uint8Array([0xb5, 2, 6, 0, ...le(recordsHid, 4)]));
  let at = 12;
  const offsets = [at];
  for (const item of items) offsets.push((at += item.length));
  const map = new Uint8Array([
    ...le(items.length, 2),
    ...le(0, 2),
    ...offsets.flatMap((o) => [...le(o, 2)]),
  ]);
  const head = new Uint8Array([...le(at, 2), 0xec, 0xbc, ...le(bthHid, 4), 0, 0, 0, 0]);
  return new Uint8Array([...head, ...items.flatMap((i) => [...i]), ...map]);
}

/** The whole file. */
export function writePst(folders: PstFolder[], mails: PstMail[]): Uint8Array {
  const blocks: Array<{ bid: number; data: Uint8Array }> = [];
  const nodes: Array<{ nid: number; bid: number; parent: number }> = [];
  let bid = 4;
  const node = (nid: number, parent: number, props: Prop[], damaged = false) => {
    const data = pcHeap(props);
    if (damaged) data[2] = 0;
    blocks.push({ bid, data });
    nodes.push({ nid, bid, parent });
    bid += 4;
  };
  node(0x122, 0x122, [{ id: 0x3001, type: 0x1f, value: '' }]);
  for (const f of folders) node(f.nid, f.parent, [{ id: 0x3001, type: 0x1f, value: f.name }]);
  for (const m of mails) node(m.nid, m.parent, m.props, m.damaged);

  // Blocks from 1024, each at a 64-byte boundary.
  let offset = 1024;
  const placed = blocks.map((b) => {
    const at = offset;
    offset += Math.ceil((b.data.length + 16) / 64) * 64;
    return { ...b, at };
  });
  const bbtAt = Math.ceil(offset / 512) * 512;
  const nbtAt = bbtAt + 512;
  const file = new Uint8Array(nbtAt + 512);

  file.set([0x21, 0x42, 0x44, 0x4e], 0); // !BDN
  file.set(le(0x4d53, 2), 8);
  file.set(le(23, 2), 10); // Unicode
  file.set(le(0, 8), 216);
  file.set(le(nbtAt, 8), 224);
  file.set(le(bbtAt, 8), 240);
  file[513] = 0; // not encoded

  const page = (at: number, type: number, entries: Uint8Array[], size: number) => {
    entries.forEach((entry, i) => file.set(entry, at + i * size));
    file[at + 488] = entries.length;
    file[at + 489] = Math.floor(488 / size);
    file[at + 490] = size;
    file[at + 491] = 0;
    file[at + 496] = type;
    file[at + 497] = type;
  };
  for (const b of placed) file.set(b.data, b.at);
  page(
    bbtAt,
    0x80,
    placed.map(
      (b) =>
        new Uint8Array([
          ...le(b.bid, 8),
          ...le(b.at, 8),
          ...le(b.data.length, 2),
          2,
          0,
          0,
          0,
          0,
          0,
        ]),
    ),
    24,
  );
  page(
    nbtAt,
    0x81,
    nodes.map(
      (n) =>
        new Uint8Array([
          ...le(n.nid, 8),
          ...le(n.bid, 8),
          ...le(0, 8),
          ...le(n.parent, 4),
          0,
          0,
          0,
          0,
        ]),
    ),
    32,
  );
  return file;
}
