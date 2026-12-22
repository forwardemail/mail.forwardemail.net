// @vitest-environment node
/**
 * The sender's own plain-text part, through the real sync worker and
 * postal-mime. postal-mime makes text from the HTML when a message has none,
 * so the text part is only reported when the MIME tree really carries one;
 * the reader's "plain text when available" format depends on it.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;

vi.hoisted(() => {
  (globalThis as Record<string, unknown>).self = globalThis;
});

const posted: Row[] = [];
const onmessage = () => (self as unknown as { onmessage: (event: unknown) => void }).onmessage;

let seq = 0;
async function parse(raw: string, existingAttachments: Row[] = []) {
  const taskId = `t${++seq}`;
  onmessage()({
    data: { type: 'task', taskId, task: { type: 'parseRaw', raw, existingAttachments } },
  });
  await vi.waitFor(
    () =>
      expect(
        posted.find(
          (m) => m.taskId === taskId && (m.type === 'taskComplete' || m.type === 'taskError'),
        ),
      ).toBeTruthy(),
    { timeout: 15_000 },
  );
  const done = posted.find((m) => m.taskId === taskId && m.type === 'taskComplete') as Row;
  return (done?.summary || done?.result || done) as Row;
}

beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  (self as unknown as { postMessage: (msg: Row) => void }).postMessage = (msg) => {
    posted.push(msg);
  };
  await import('../../src/workers/sync.worker.ts');
  onmessage()({
    data: {
      type: 'init',
      config: { apiBase: 'https://api.example.com', account: 'me@x.test', authHeader: 'Basic x' },
    },
  });
});

const alternative = [
  'Content-Type: multipart/alternative; boundary="b"',
  '',
  '--b',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'The plain version, written by the sender.',
  '--b',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>The <b>formatted</b> version.</p>',
  '--b--',
  '',
].join('\r\n');

describe('sync worker: the text part of a message', () => {
  it('is the plain-text alternative the sender included', async () => {
    const result = await parse(alternative);
    expect(result.success).toBe(true);
    expect(String(result.textPart).trim()).toBe('The plain version, written by the sender.');
    expect(result.body).toContain('<b>formatted</b>');
  });

  it('is empty for an HTML-only message, even though a text version is made from it', async () => {
    const result = await parse('Content-Type: text/html\r\n\r\n<p>Only <i>HTML</i> here.</p>');
    expect(result.success).toBe(true);
    expect(result.textPart).toBe('');
    // textContent (for search and previews) still has the words.
    expect(String(result.textContent)).toContain('Only');
  });

  it('is the body of a plain-text message', async () => {
    const result = await parse('Content-Type: text/plain\r\n\r\nJust words.');
    expect(String(result.textPart).trim()).toBe('Just words.');
  });

  it('ignores a text file attached to an HTML message', async () => {
    const raw = [
      'Content-Type: multipart/mixed; boundary="m"',
      '',
      '--m',
      'Content-Type: text/html',
      '',
      '<p>See the notes.</p>',
      '--m',
      'Content-Type: text/plain; name="notes.txt"',
      'Content-Disposition: attachment; filename="notes.txt"',
      '',
      'attached notes',
      '--m--',
      '',
    ].join('\r\n');
    const result = await parse(raw);
    expect(result.textPart).toBe('');
  });
});

describe('sync worker: a message attached to another', () => {
  // As a spam report from the webmail arrived: Nodemailer marks an attached
  // message inline unless told otherwise, and postal-mime then shows it in
  // the body and listed no attachment.
  const report = (disposition: string) =>
    [
      'Subject: Fwd: Prize',
      'Content-Type: multipart/mixed; boundary="m"',
      '',
      '--m',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'The original message is attached as original.eml.',
      '--m',
      'Content-Type: message/rfc822; name=original.eml',
      `Content-Disposition: ${disposition}; filename=original.eml`,
      '',
      'From: prize@example.com',
      'Subject: You won',
      '',
      'Claim it now.',
      '--m--',
      '',
    ].join('\r\n');

  it('is listed as its .eml, whether it is marked inline or as an attachment', async () => {
    for (const disposition of ['inline', 'attachment']) {
      const result = await parse(report(disposition));
      expect(result.success).toBe(true);
      const attachments = result.attachments as Row[];
      const eml = attachments.filter((att) => att.contentType === 'message/rfc822');
      expect(eml.map((att) => att.filename)).toEqual(['original.eml']);
      const href = String(eml[0].href);
      expect(href.startsWith('data:message/rfc822;base64,')).toBe(true);
      expect(Buffer.from(href.split(',')[1], 'base64').toString()).toContain('Claim it now.');
    }
  });
});

describe('the attachments of a parsed message', () => {
  const mixed = (...parts: Array<[string, string, string?]>) =>
    [
      'From: a@x.test',
      'Subject: files',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b1"',
      '',
      ...parts.flatMap(([name, content, type]) => [
        '--b1',
        `Content-Type: ${type || 'application/octet-stream'}; name="${name}"`,
        `Content-Disposition: attachment; filename="${name}"`,
        '',
        content,
      ]),
      '--b1--',
      '',
    ].join('\r\n');
  const files = async (raw: string, existing: Row[] = []) =>
    (await parse(raw, existing)).attachments as Row[];

  it('keeps two files that share a name, each with its size', async () => {
    const raw = mixed(['scan.pdf', 'first'], ['scan.pdf', 'second one'], ['scan.pdf', 'third']);
    const found = await files(raw, [
      { filename: 'scan.pdf', size: 5 },
      { filename: 'scan.pdf' },
      { filename: 'other.pdf', size: 5 },
    ]);
    expect(found.map((a) => a.filename)).toEqual(['scan.pdf', 'scan.pdf', 'scan.pdf', 'other.pdf']);
    expect(new Set(found.slice(0, 3).map((a) => a.href)).size).toBe(3);
    expect(found.every((a) => Number(a.size) >= 5)).toBe(true);
  });

  it('lists files whose names only look like PGP parts, not the PGP parts', async () => {
    const raw = mixed(
      ['conversion.txt', 'a'],
      ['openpgp-guide.pdf', 'b'],
      ['key.asc', 'c', 'application/pgp-keys'],
      ['signature.asc', 'd', 'application/pgp-signature'],
      ['version.txt', 'Version: 1', 'application/pgp-encrypted'],
      ['encrypted.asc', 'e'],
    );
    expect((await files(raw)).map((a) => a.filename)).toEqual([
      'conversion.txt',
      'openpgp-guide.pdf',
      'key.asc',
    ]);
  });
});

describe('sync worker: messages attached inside each other', () => {
  const nested = (levels: number) => {
    let raw = 'Subject: innermost\r\nContent-Type: text/plain\r\n\r\nHello';
    for (let level = levels; level > 0; level -= 1) {
      raw = [
        `Subject: level ${level}`,
        `Content-Type: multipart/mixed; boundary="b${level}"`,
        '',
        `--b${level}`,
        'Content-Type: message/rfc822',
        `Content-Disposition: attachment; filename="level-${level}.eml"`,
        '',
        raw,
        `--b${level}--`,
        '',
      ].join('\r\n');
    }
    return raw;
  };
  const names = async (levels: number) =>
    ((await parse(nested(levels))).attachments as Array<{ name: string }>).map((a) => a.name);

  it('lists the ones a person could have forwarded', async () => {
    expect((await names(3)).sort()).toEqual(['level-1.eml', 'level-2.eml', 'level-3.eml']);
  });

  it('stops unpacking a long chain of them', async () => {
    const listed = await names(60);
    expect(listed).toContain('level-1.eml');
    expect(listed).toHaveLength(9);
  });
});
