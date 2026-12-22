// @vitest-environment node
import PostalMime from 'postal-mime';
import { describe, expect, it } from 'vitest';
import { readPst } from '../../src/utils/pst';
import { readArchives } from '../../src/utils/mail-archive';
import { writePst } from './helpers/pst-writer';

const TOP = 0x8022;
const INBOX = 0x8042;
const PROJECTS = 0x8062;
const S = 0x1f;

const file = writePst(
  [
    { nid: TOP, parent: 0x122, name: 'Top of Outlook data file' },
    { nid: INBOX, parent: TOP, name: 'Inbox' },
    { nid: PROJECTS, parent: INBOX, name: 'Projects' },
  ],
  [
    {
      nid: 0x200024,
      parent: INBOX,
      props: [
        { id: 0x001a, type: S, value: 'IPM.Note' },
        {
          id: 0x007d,
          type: S,
          value:
            'Microsoft Mail Internet Headers Version 2.0\r\nFrom: Ann <ann@example.test>\r\nTo: bo@example.test\r\nSubject: Kept headers\r\nDate: Mon, 1 Jan 2024 12:00:00 +0000\r\nMessage-ID: <kept@example.test>\r\nContent-Type: text/plain; charset=us-ascii\r\n',
        },
        { id: 0x1035, type: S, value: '<kept@example.test>' },
        { id: 0x1000, type: S, value: 'Café body' },
        { id: 0x0e07, type: 3, value: 1 },
        { id: 0x1090, type: 3, value: 2 },
        { id: 0x0e06, type: 0x40, value: new Date('2024-01-01T12:00:05Z') },
      ],
    },
    {
      nid: 0x200044,
      parent: PROJECTS,
      props: [
        { id: 0x001a, type: S, value: 'IPM.Note' },
        { id: 0x0037, type: S, value: 'Made from properties' },
        { id: 0x0c1a, type: S, value: 'Cy' },
        { id: 0x5d01, type: S, value: 'cy@example.test' },
        { id: 0x0039, type: 0x40, value: new Date('2024-02-02T08:00:00Z') },
        { id: 0x1035, type: S, value: '<made@example.test>' },
        { id: 0x1000, type: S, value: 'Plain' },
        { id: 0x0e07, type: 3, value: 8 },
        { id: 0x1081, type: 3, value: 102 },
      ],
    },
    {
      nid: 0x200064,
      parent: INBOX,
      props: [{ id: 0x001a, type: S, value: 'IPM.Contact' }],
    },
  ],
);

const read = async (o: number, l: number) => file.slice(o, o + l);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const b64 = (s: string) =>
  new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

describe('Outlook data files', () => {
  it('reads each e-mail with its folder, state and date', async () => {
    const all = [];
    for await (const m of readPst(read, 'Outlook.pst')) all.push(m);
    expect(all).toHaveLength(3);
    const [kept, made, contact] = all;
    expect(kept).toMatchObject({
      folder: 'Inbox',
      flags: ['\\Seen', '\\Flagged'],
      messageId: 'kept@example.test',
      received: Date.parse('2024-01-01T12:00:05Z'),
    });
    const keptText = text(kept.raw);
    expect(keptText).toMatch(/^From: Ann <ann@example.test>\r\n/);
    expect(keptText).not.toContain('Microsoft Mail Internet Headers');
    expect(keptText).not.toContain('us-ascii');
    expect(keptText).toContain('Content-Type: text/plain; charset=UTF-8');
    expect(b64(keptText.split('\r\n\r\n')[1].replace(/\r\n/g, ''))).toBe('Café body');

    expect(made).toMatchObject({
      folder: 'Inbox/Projects',
      flags: ['\\Draft', '\\Answered'],
      received: Date.parse('2024-02-02T08:00:00Z'),
    });
    const madeText = text(made.raw);
    expect(madeText).toContain('From: "Cy" <cy@example.test>\r\n');
    expect(madeText).toContain('Subject: Made from properties\r\n');
    expect(madeText).toContain('Date: Fri, 02 Feb 2024 08:00:00 +0000\r\n');
    expect(madeText).toContain('Message-ID: <made@example.test>\r\n');

    expect(contact.skipped).toBe(true);
  });

  it('comes in through the archive reader, contacts left out', async () => {
    const all = [];
    for await (const m of readArchives([
      { name: 'backup.pst', blob: new Blob([file as unknown as ArrayBuffer]) },
    ]))
      all.push(m);
    expect(all.map((m) => [m.folder, m.notMail ?? false])).toEqual([
      ['Inbox', false],
      ['Inbox/Projects', false],
      ['Inbox', true],
    ]);
  });

  it('reports a damaged item and reads the rest', async () => {
    const mail = (nid: number, subject: string, extra: object = {}) => ({
      nid,
      parent: INBOX,
      props: [
        { id: 0x001a, type: S, value: 'IPM.Note' },
        { id: 0x0037, type: S, value: subject },
        { id: 0x5d01, type: S, value: 'cy@example.test' },
      ],
      ...extra,
    });
    const damaged = writePst(
      [
        { nid: TOP, parent: 0x122, name: 'Top of Outlook data file' },
        { nid: INBOX, parent: TOP, name: 'Inbox' },
      ],
      [
        mail(0x200024, 'Before'),
        mail(0x200044, 'Broken', { damaged: true }),
        mail(0x200064, 'After'),
      ],
    );
    const all = [];
    for await (const m of readPst(async (o, l) => damaged.slice(o, o + l), 'Outlook.pst'))
      all.push(m);
    expect(all.map((m) => Boolean(m.problem))).toEqual([false, true, false]);
    expect(all[1].problem).toMatch(/damaged/);
    expect(text(all[2].raw)).toContain('Subject: After\r\n');
  });

  it('keeps a value on its own header line', async () => {
    const injected = writePst(
      [
        { nid: TOP, parent: 0x122, name: 'Top of Outlook data file' },
        { nid: INBOX, parent: TOP, name: 'Inbox' },
      ],
      [
        {
          nid: 0x200024,
          parent: INBOX,
          props: [
            { id: 0x001a, type: S, value: 'IPM.Note' },
            { id: 0x0037, type: S, value: 'Hello' },
            { id: 0x5d01, type: S, value: 'cy@example.test>\r\nBcc: other@example.test' },
            { id: 0x1035, type: S, value: '<id@example.test>\r\nX-Added: yes' },
          ],
        },
      ],
    );
    const all = [];
    for await (const m of readPst(async (o, l) => injected.slice(o, o + l), 'Outlook.pst'))
      all.push(m);
    const head = text(all[0].raw).split('\r\n\r\n')[0];
    expect(head).not.toMatch(/^Bcc:/m);
    expect(head).not.toMatch(/^X-Added:/m);
    expect(head).toContain('Message-ID: <id@example.test> X-Added: yes\r\n');
  });

  it('keeps names with a comma whole, and drops the mark before a subject', async () => {
    const made = writePst(
      [
        { nid: TOP, parent: 0x122, name: 'Oberste Ebene der Outlook-Datendatei' },
        { nid: INBOX, parent: TOP, name: 'Posteingang' },
      ],
      [
        {
          nid: 0x200024,
          parent: INBOX,
          props: [
            { id: 0x001a, type: S, value: 'IPM.Note' },
            { id: 0x0037, type: S, value: '\u0001\u0005RE: Budget' },
            { id: 0x0c1a, type: S, value: 'Doe, John "JD" (Sales)' },
            { id: 0x5d01, type: S, value: 'john@example.test' },
          ],
        },
        {
          nid: 0x200044,
          parent: TOP,
          props: [
            { id: 0x001a, type: S, value: 'IPM.Note' },
            { id: 0x0c1a, type: S, value: 'Doe, John' },
          ],
        },
      ],
    );
    const all = [];
    for await (const m of readPst(async (o, l) => made.slice(o, o + l), 'Outlook.pst')) all.push(m);
    expect(text(all[0].raw)).toContain('Subject: RE: Budget\r\n');
    expect((await PostalMime.parse(all[0].raw)).from).toEqual({
      name: 'Doe, John "JD" (Sales)',
      address: 'john@example.test',
    });
    expect((await PostalMime.parse(all[1].raw)).from?.name).toBe('Doe, John');
    // Outlook's own top folder is left out, whatever its language.
    expect(all.map((m) => m.folder)).toEqual(['Posteingang', 'INBOX']);
  });

  it('gives up on an index whose pages point at each other', async () => {
    const looped = new Uint8Array(2048);
    looped.set([0x21, 0x42, 0x44, 0x4e]);
    looped[10] = 23;
    looped[240] = 0x00;
    looped[241] = 0x04; // the block index: the page at 1024
    const page = 1024;
    looped[page + 488] = 1; // one entry
    looped[page + 490] = 24;
    looped[page + 491] = 1; // not a leaf
    looped[page + 496] = 0x80;
    looped[page + 17] = 0x04; // its child: itself
    await expect(async () => {
      for await (const _ of readPst(async (o, l) => looped.slice(o, o + l), 'x.pst')) void _;
    }).rejects.toThrow(/index is damaged/);
  });

  it('says what to do with files it cannot read', async () => {
    const ost = new Uint8Array(600);
    ost.set([0x21, 0x42, 0x44, 0x4e]);
    ost[10] = 36;
    await expect(async () => {
      for await (const _ of readPst(async (o, l) => ost.slice(o, o + l), 'cache.ost')) void _;
    }).rejects.toThrow(/Export to a file/);
    const other = new Uint8Array(600);
    await expect(async () => {
      for await (const _ of readPst(async (o, l) => other.slice(o, o + l), 'x.pst')) void _;
    }).rejects.toThrow(/not an Outlook data file/);
  });
});
