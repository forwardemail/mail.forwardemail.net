// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  ArchiveError,
  binaryToBytes,
  bytesToBinary,
  crc32,
  folderFromFileName,
  mboxEntry,
  readArchives,
  readEml,
  readZip,
  stateFromHeaders,
  writeZip,
} from '../../src/utils/mail-archive';

/** What a Blob is made of. */
type Part = Blob | ArrayBuffer | ArrayBufferView | string;

const enc = (text: string) => new TextEncoder().encode(text);
const text = (bytes: Uint8Array) => bytesToBinary(bytes);
const collect = async (files: Array<{ name: string; blob: Blob }>) => {
  const out = [];
  for await (const message of readArchives(files)) out.push(message);
  return out;
};
const msg = (subject: string, extra = '') =>
  `From: a@example.test\nTo: b@example.test\nSubject: ${subject}\nMessage-ID: <${subject}@example.test>\nDate: Mon, 1 Jan 2024 12:00:00 +0000\n${extra}\nHello\nFrom the start of a line\n>From quoted once\n`;

describe('mbox', () => {
  it('splits, unquotes and keeps the received date of each message', async () => {
    const mbox =
      `From sender@example.test Tue Feb 06 10:00:00 +0000 2024\n${msg('one')}\n` +
      `From sender@example.test Wed Feb  7 11:00:00 2024\n${msg('two')
        .replace(/^(>*From )/gm, '>$1')
        .replace('>From: a', 'From: a')}\n`;
    const [one, two] = await collect([{ name: 'Work.mbox', blob: new Blob([mbox]) }]);
    expect(one.messageId).toBe('one@example.test');
    expect(one.folder).toBe('Work');
    expect(one.received).toBe(Date.parse('2024-02-06T10:00:00Z'));
    expect(text(one.raw)).toContain('\r\nSubject: one\r\n');
    expect(text(two.raw)).toContain('\r\nFrom the start of a line\r\n>From quoted once\r\n');
    expect(two.received).toBe(Date.parse('2024-02-07T11:00:00Z'));
    // No word on state: read.
    expect(one.flags).toEqual(['\\Seen']);
  });

  it('writes mboxrd that reads back to the same message and state', async () => {
    const raw = enc(msg('round').replace(/\n/g, '\r\n'));
    const entry = mboxEntry(raw, { flags: ['\\Flagged', '\\Answered'], received: 0 });
    expect(text(entry)).toMatch(/^From MAILER-DAEMON Thu Jan {2}1 00:00:00 1970\n/);
    expect(text(entry)).toContain('\n>From the start of a line\n>>From quoted once\n');
    const [back] = await collect([{ name: 'x.mbox', blob: new Blob([entry as Part]) }]);
    expect(back.flags.sort()).toEqual(['\\Answered', '\\Flagged']);
    expect(text(back.raw)).toContain('From the start of a line\r\n>From quoted once');
  });

  it('keeps 8-bit bytes as they were', async () => {
    const bytes = new Uint8Array([
      ...enc('From x Mon Jan 1 00:00:00 2024\nSubject: '),
      0xe9,
      0x80,
      0x0a,
      0x0a,
      0xff,
      0x0a,
    ]);
    const [one] = await collect([{ name: 'l.mbox', blob: new Blob([bytes]) }]);
    expect([...one.raw.slice(9, 11)]).toEqual([0xe9, 0x80]);
    expect(binaryToBytes(bytesToBinary(new Uint8Array([0, 128, 255])))).toEqual(
      new Uint8Array([0, 128, 255]),
    );
  });

  it('turns down a file that is not mail, and Outlook data files', async () => {
    const messages = await collect([
      { name: 'notes.mbox', blob: new Blob(['hello\nworld\n']) },
      { name: 'Outlook.pst', blob: new Blob(['!BDN']) },
      { name: 'broken.zip', blob: new Blob(['PK damaged']) },
      { name: 'good.eml', blob: new Blob([msg('good')]) },
    ]);
    expect(messages.map((m) => [m.source, Boolean(m.problem)])).toEqual([
      ['notes.mbox', true],
      ['Outlook.pst', true],
      ['broken.zip', true],
      ['good.eml', false],
    ]);
    expect(messages[1].problem).toMatch(/Outlook/);
  });

  it('keeps a body line that starts with "From " and no date in its message', async () => {
    const lines = [
      'From next week we are closed.',
      'From 2024 on, we open at 9:00 every day',
      'From the 10:00 call in 2024',
    ];
    const mbox = `From a@example.test Mon Jan  1 12:00:00 2024\n${msg('one')}\n${lines.join('\n\n')}\n\nMore\n`;
    const [one, ...others] = await collect([{ name: 'x.mbox', blob: new Blob([mbox]) }]);
    expect(others).toEqual([]);
    for (const line of [...lines, 'More']) expect(text(one.raw)).toContain(`\r\n${line}\r\n`);
  });

  it.each([
    'From - Mon Jan 01 12:00:00 2024',
    'From a@example.test Mon Jan  1 12:00 2024',
    'From a@example.test Mon Jan  1 12:00:00 PST 2024',
    'From a@example.test Mon Jan  1 12:00:00 2024 +0100',
    'From a Mon Jan  1 12:00:00 2024 remote from host',
    'From a@example.test Mon, 1 Jan 2024 12:00:00 +0000',
    'From a@example.test Mon, 1 Jan 2024 12:00:00 +0100 (CET)',
    'From a@example.test 2024-01-01T12:00:00.000Z',
    'From a@example.test 2024-01-01 12:00:00+01:00',
  ])('starts a message at "%s"', async (line) => {
    const mbox = `${line}\n${msg('one')}\n${line}\n${msg('two')}\n`;
    const messages = await collect([{ name: 'x.mbox', blob: new Blob([mbox]) }]);
    expect(messages.map((m) => m.messageId)).toEqual(['one@example.test', 'two@example.test']);
  });

  it('does not take a state the sender wrote for the state of the message', async () => {
    const raw = enc(
      msg('sent', 'X-Mozilla-Status: 0008\nX-Gmail-Labels: Trash,\n Unread\nX-Kept: a\n b\n'),
    );
    const [back] = await collect([
      { name: 'Work.mbox', blob: new Blob([mboxEntry(raw, { flags: ['\\Seen'] }) as Part]) },
    ]);
    expect(back).toMatchObject({ deleted: false, folder: 'Work', flags: ['\\Seen'] });
    expect(text(back.raw)).toContain('+0000\r\nX-Kept: a\r\n b\r\nStatus: RO\r\n');
    expect(readEml(raw, 'sent.eml').deleted).toBe(false);
  });
});

describe('what archives say about a message', () => {
  it('reads Gmail labels into a folder, labels and flags', () => {
    const state = stateFromHeaders(
      'X-Gmail-Labels: Inbox,Starred,Unread,"Work, 2024",Category Updates\nSubject: x\n\n',
    );
    expect(state.folder).toBe('INBOX');
    expect([...state.flags]).toEqual(['\\Flagged']);
    expect(state.labels).toEqual(['Work, 2024']);
    expect(stateFromHeaders('X-Gmail-Labels: Sent,Opened\n\n').folder).toBe('Sent');
    expect(stateFromHeaders('X-Gmail-Labels: Trash,Inbox,Opened\n\n').folder).toBe('Trash');
    expect(stateFromHeaders('X-Gmail-Labels: Archived,Opened\n\n').folder).toBe('Archive');
  });

  it('reads Gmail labels encoded as one list', () => {
    const state = stateFromHeaders('X-Gmail-Labels: =?UTF-8?Q?Spam,Unread,Caf=C3=A9?=\n\n');
    expect(state.folder).toBe('Junk');
    expect([...state.flags]).toEqual([]);
    expect(state.labels).toEqual(['Café']);
    const folded = stateFromHeaders(
      'X-Gmail-Labels: =?UTF-8?Q?Caf=C3=A9,Unr?=\r\n =?UTF-8?B?ZWFkLOaXpeacrA==?=\r\n\r\n',
    );
    expect([...folded.flags]).toEqual([]);
    expect(folded.labels).toEqual(['Café', '日本']);
  });

  it('reads Thunderbird and mutt states', () => {
    expect([...stateFromHeaders('X-Mozilla-Status: 0003\n\n').flags].sort()).toEqual([
      '\\Answered',
      '\\Seen',
    ]);
    expect(stateFromHeaders('X-Mozilla-Status: 0009\n\n').deleted).toBe(true);
    expect([...stateFromHeaders('Status: RO\nX-Status: F\n\n').flags].sort()).toEqual([
      '\\Flagged',
      '\\Seen',
    ]);
    expect([...stateFromHeaders('Status: O\n\n').flags]).toEqual([]);
  });

  it('names a folder after the file', () => {
    expect(folderFromFileName('Takeout/Mail/Inbox.mbox')).toBe('INBOX');
    expect(folderFromFileName('Sent Messages.mbox/mbox')).toBe('Sent Messages');
    expect(folderFromFileName('All mail Including Spam and Trash.mbox')).toBeNull();
    expect(folderFromFileName('Takeout/Mail/All mail Including Spam and Trash.mbox')).toBeNull();
    expect(folderFromFileName('Work/Projects.mbox')).toBe('Work/Projects');
    expect(folderFromFileName('Work/Projects/00001 Hello.eml')).toBe('Work/Projects');
  });
});

describe('eml and zip', () => {
  it('reads an .eml', () => {
    const one = readEml(enc(msg('single')), 'single.eml');
    expect(one.messageId).toBe('single@example.test');
    expect(one.received).toBe(Date.parse('2024-01-01T12:00:00Z'));
    expect(() => readEml(enc('just text'), 'x.eml')).toThrow(ArchiveError);
  });

  it('writes a zip that reads back, and reads Proton exports in it', async () => {
    expect(crc32(enc('123456789'))).toBe(0xcbf43926);
    const zip = writeZip([
      { name: 'mail/a.eml', data: [enc(msg('a'))] },
      {
        name: 'mail/a.metadata.json',
        data: [
          enc(JSON.stringify({ Payload: { LabelIDs: ['0', '10'], Unread: 1, Time: 1700000000 } })),
        ],
      },
      { name: 'Sent.mbox', data: [mboxEntry(enc(msg('b')), { flags: ['\\Seen'] })] },
    ]);
    const entries = await readZip(zip);
    expect(entries.map((e) => e.name)).toEqual(['mail/a.eml', 'mail/a.metadata.json', 'Sent.mbox']);
    const messages = await collect([{ name: 'export.zip', blob: zip }]);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      folder: 'INBOX',
      flags: ['\\Flagged'],
      received: 1700000000000,
    });
    expect(messages[1]).toMatchObject({
      folder: 'Sent',
      flags: ['\\Seen'],
      messageId: 'b@example.test',
    });
  });
  it('writes more files than the first zip format counts to', async () => {
    const data = [enc('x')];
    const zip = writeZip(Array.from({ length: 65_600 }, (_, i) => ({ name: `${i}.eml`, data })));
    const entries = await readZip(zip);
    expect(entries).toHaveLength(65_600);
    expect(entries[65_599].name).toBe('65599.eml');
    expect(text(await entries[65_599].read())).toBe('x');
  });

  it('reads on past a file that is not mail, and says which', async () => {
    const zip = writeZip([
      { name: 'mail/bad.eml', data: [enc('\u0000\u0001 not a message')] },
      { name: 'Empty.mbox', data: [enc('\n')] },
      { name: 'mail/good.eml', data: [enc(msg('good'))] },
    ]);
    const messages = await collect([{ name: 'export.zip', blob: zip }]);
    expect(messages.map((m) => [m.source, Boolean(m.problem)])).toEqual([
      ['export.zip/mail/bad.eml', true],
      ['export.zip/Empty.mbox', true],
      ['export.zip/mail/good.eml', false],
    ]);
  });

  it('reads on past a compressed file whose data is damaged', async () => {
    const { deflateRawSync } = await import('node:zlib');
    const data = new Uint8Array(deflateRawSync(enc(msg('damaged'))));
    data.fill(0xff, 0, 20);
    const bytes = new Uint8Array(
      await writeZip([{ name: 'damaged.eml', data: [data] }]).arrayBuffer(),
    );
    // Marked as deflated, which writeZip never does.
    bytes[bytes.length - 22 - 46 - 'damaged.eml'.length + 10] = 8;
    const zip = new Blob([bytes]);
    const messages = await collect([
      { name: 'export.zip', blob: zip },
      { name: 'good.eml', blob: new Blob([msg('good')]) },
    ]);
    expect(messages.map((m) => [m.source, Boolean(m.problem)])).toEqual([
      ['export.zip/damaged.eml', true],
      ['good.eml', false],
    ]);
  });

  it('reads a compressed mailbox in a zip a piece at a time', async () => {
    const { deflateRawSync } = await import('node:zlib');
    const mbox = enc(
      Array.from({ length: 300 }, (_, i) =>
        text(mboxEntry(enc(msg(`n${i}`, `X-Pad: ${'x'.repeat(2000)}\n`)))),
      ).join(''),
    );
    const data = new Uint8Array(deflateRawSync(mbox));
    const name = enc('Takeout/Mail/Work.mbox');
    const u16 = (n: number) => [n & 255, n >>> 8];
    const u32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24];
    const sizes = [...u32(crc32(mbox)), ...u32(data.length), ...u32(mbox.length)];
    const local = [
      0x50,
      0x4b,
      3,
      4,
      20,
      0,
      0,
      8,
      8,
      0,
      0,
      0,
      0,
      0,
      ...sizes,
      ...u16(name.length),
      0,
      0,
    ];
    const central = [
      0x50,
      0x4b,
      1,
      2,
      20,
      0,
      20,
      0,
      0,
      8,
      8,
      0,
      0,
      0,
      0,
      0,
      ...sizes,
      ...u16(name.length),
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
    ];
    const offset = local.length + name.length + data.length;
    const end = [
      0x50,
      0x4b,
      5,
      6,
      0,
      0,
      0,
      0,
      1,
      0,
      1,
      0,
      ...u32(central.length + name.length),
      ...u32(offset),
      0,
      0,
    ];
    const zip = new Blob([
      new Uint8Array(local),
      name,
      data,
      new Uint8Array(central),
      name,
      new Uint8Array(end),
    ] as Part[]);
    const messages = await collect([{ name: 'takeout.zip', blob: zip }]);
    expect(messages).toHaveLength(300);
    expect(messages[299]).toMatchObject({ folder: 'Work', messageId: 'n299@example.test' });
  });

  it('is not slowed down by what a message can be made to hold', () => {
    const started = Date.now();
    // blank lines without end, in a message to export
    const entry = mboxEntry(enc(`${msg('blank')}${'\n'.repeat(400_000)}tail\n`));
    expect(text(entry).endsWith('tail\n\n')).toBe(true);
    // a label list and a date made to be read over and over
    const labels = `X-Gmail-Labels: ${'"a,b",'.repeat(60_000)}Inbox,"`;
    expect(stateFromHeaders(`${labels}\n\nx`).folder).toBe('INBOX');
    expect(
      readEml(enc(`Subject: x\nDate: ${'('.repeat(200_000)}\n\nx`), 'x.eml').received,
    ).toBeNull();
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
