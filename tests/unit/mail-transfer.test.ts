// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  backend: null as Record<string, unknown> | null,
  requests: [] as Array<{ params: Record<string, unknown>; options: Record<string, unknown> }>,
  requestFails: [] as unknown[],
}));

vi.mock('../../src/backends', () => ({ getMailBackend: () => h.backend }));
vi.mock('../../src/utils/db', () => ({ db: {} }));
vi.mock('../../src/utils/auth', () => ({ getAuthHeaderForAccount: () => 'Basic abc' }));
vi.mock('../../src/utils/remote.js', () => ({
  Remote: {
    request: async (
      _action: string,
      params: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => {
      const fail = h.requestFails.shift();
      if (fail) throw fail;
      h.requests.push({ params, options });
      // The server knows this Message-ID in that folder already.
      return String(params.raw || '').includes('<there@') ? { existing: true } : { id: 'x' };
    },
  },
}));

import { mboxEntry, readArchives, readZip } from '../../src/utils/mail-archive';
import {
  exportMail,
  importMail,
  isRetryable,
  resolveFolder,
  withRetries,
} from '../../src/utils/mail-transfer';
import { onlineStatus } from '../../src/utils/network-status';

const enc = (text: string) => new TextEncoder().encode(text);
const message = (id: string, extra = '') =>
  `From: a@example.test\r\nSubject: ${id}\r\nMessage-ID: <${id}@example.test>\r\nDate: Mon, 1 Jan 2024 12:00:00 +0000\r\n${extra}\r\nBody ${id}\r\n`;
const mbox = (...entries: Array<[string, string[]]>) =>
  new Blob(
    entries.map(([id, flags]) =>
      mboxEntry(enc(message(id)), { flags, received: 1_700_000_000_000 }),
    ),
  );

const folders = [
  { path: 'INBOX' },
  { path: 'Sent Items', special_use: '\\Sent' },
  { path: 'Junk', special_use: '\\Junk' },
];

beforeEach(() => {
  h.requests = [];
  h.requestFails = [];
  h.backend = null;
});

describe('where imported mail goes', () => {
  it('maps the special folders to the account’s own', () => {
    const list = [
      { path: 'INBOX', special: 'inbox' },
      { path: 'Sent Items', special: 'sent' },
      { path: 'Junk', special: 'junk' },
    ];
    expect(resolveFolder('Sent', list)).toBe('Sent Items');
    expect(resolveFolder('Sent Mail', list)).toBe('Sent Items');
    expect(resolveFolder('Spam', list)).toBe('Junk');
    expect(resolveFolder('inbox', list)).toBe('INBOX');
    expect(resolveFolder('Projects.2024', list)).toBe('Projects/2024');
    expect(resolveFolder('Trash', list)).toBe('Trash');
    expect(resolveFolder('[Gmail]/Sent Mail', list)).toBe('Sent Items');
    expect(resolveFolder('INBOX/Spam', list)).toBe('Junk');
  });

  it('keeps the user’s own folders apart from the special ones they are named after', () => {
    const list = [
      { path: 'INBOX', special: 'inbox' },
      { path: 'Archive', special: 'archive' },
      { path: 'Trash', special: 'trash' },
    ];
    expect(resolveFolder('Work/Archive', list)).toBe('Work/Archive');
    expect(resolveFolder('Clients/Bin', list)).toBe('Clients/Bin');
  });
});

describe('trying again', () => {
  it('tells passing failures from lasting ones', () => {
    expect(isRetryable({ status: 503 })).toBe(true);
    expect(isRetryable({ status: 429 })).toBe(true);
    expect(isRetryable({ status: 400 })).toBe(false);
    expect(isRetryable({ kind: 'network' })).toBe(true);
    expect(isRetryable({ kind: 'quota' })).toBe(false);
    expect(isRetryable(new TypeError('Failed to fetch'))).toBe(true);
  });

  it('tries again with a wait, and gives up on a lasting failure', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const done = withRetries(async () => {
        calls += 1;
        if (calls < 3) throw { status: 502 };
        return 'ok';
      });
      await vi.advanceTimersByTimeAsync(3000);
      await expect(done).resolves.toBe('ok');
      expect(calls).toBe(3);
      calls = 0;
      await expect(
        withRetries(async () => {
          calls += 1;
          throw { status: 413, message: 'Too large' };
        }),
      ).rejects.toMatchObject({ status: 413 });
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('when the browser says it is offline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { onLine: false });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    onlineStatus.set(true);
  });

  it('works on when the connection was checked and is there', async () => {
    const work = vi.fn(async () => 'ok');
    const done = withRetries(work);
    await vi.advanceTimersByTimeAsync(0);
    expect(work).toHaveBeenCalledTimes(1);
    await expect(done).resolves.toBe('ok');
  });

  it('waits when it was checked and is away, until it is back or the user stops', async () => {
    onlineStatus.set(false);
    const work = vi.fn(async () => 'ok');
    const waiting: boolean[] = [];
    const done = withRetries(work, { onWaiting: (w) => waiting.push(w) });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(work).not.toHaveBeenCalled();
    onlineStatus.set(true);
    await expect(done).resolves.toBe('ok');
    expect(waiting).toEqual([true, false]);

    onlineStatus.set(false);
    const controller = new AbortController();
    const stopped = withRetries(work, { signal: controller.signal });
    controller.abort();
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('does not give up on a server it cannot reach while the connection is away', async () => {
    let away = true;
    const work = vi.fn(async () => {
      if (away) throw { kind: 'network' };
      return 'ok';
    });
    const done = withRetries(work, { tries: 2 });
    await vi.advanceTimersByTimeAsync(120_000);
    away = false;
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(done).resolves.toBe('ok');
  });
});

describe('importing into a Forward Email account', () => {
  it('saves each message once, byte for byte, with its state, date and folder', async () => {
    const created: string[] = [];
    h.backend = {
      kind: 'forwardemail',
      listFolders: async () => folders,
      createFolder: async (path: string) => void created.push(path),
    };
    const progress: number[] = [];
    const result = await importMail({
      account: 'me@example.test',
      files: [
        { name: 'Sent.mbox', blob: mbox(['one', ['\\Seen', '\\Answered']], ['one', ['\\Seen']]) },
        { name: 'Projects.mbox', blob: mbox(['two', ['\\Flagged']]) },
      ],
      onProgress: (p) => progress.push(p.done),
    });
    expect(result).toMatchObject({ imported: 2, skipped: 1, failed: 0, cancelled: false });
    expect(created).toEqual(['Projects']);
    expect(h.requests).toHaveLength(2);
    const [first, second] = h.requests;
    expect(first.params).toMatchObject({
      folder: 'Sent Items',
      flags: ['\\Seen', '\\Answered'],
      received_at: new Date(1_700_000_000_000).toISOString(),
    });
    // UTF-8 goes as text, a third smaller than base64
    expect(first.params.raw_encoding).toBeUndefined();
    expect(first.params.raw).toContain('Message-ID: <one@example.test>\r\n');
    expect(second.params).toMatchObject({ folder: 'Projects', flags: ['\\Flagged'] });
    expect(first.options).toMatchObject({
      method: 'POST',
      authHeader: 'Basic abc',
      // no copy of the message back
      pathOverride: '/v1/messages?raw=false&nodemailer=false',
    });
    expect(progress.at(-1)).toBe(3);
  });

  it('sends a message in an 8-bit charset as base64, byte for byte', async () => {
    h.backend = {
      kind: 'forwardemail',
      listFolders: async () => folders,
      createFolder: async () => {},
    };
    const latin1 = new Uint8Array([
      ...enc(message('cafe').replace('Body cafe', 'Caf')),
      0xe9,
      13,
      10,
    ]);
    const result = await importMail({
      account: 'me@example.test',
      files: [{ name: 'INBOX.mbox', blob: new Blob([mboxEntry(latin1, { flags: [] })]) }],
    });
    expect(result).toMatchObject({ imported: 1, failed: 0 });
    const [{ params }] = h.requests;
    expect(params.raw_encoding).toBe('base64');
    const sent = Uint8Array.from(atob(String(params.raw)), (c) => c.charCodeAt(0));
    expect([...sent.slice(-3)]).toEqual([0xe9, 13, 10]);
  });

  it('counts what the folder already held as skipped', async () => {
    h.backend = {
      kind: 'forwardemail',
      listFolders: async () => folders,
      createFolder: async () => {},
    };
    const result = await importMail({
      account: 'me@example.test',
      files: [{ name: 'INBOX.mbox', blob: mbox(['there', []], ['new', []]) }],
    });
    expect(result).toMatchObject({ imported: 1, skipped: 1, failed: 0 });
  });

  it('reports what the server refused and goes on with the rest', async () => {
    h.backend = {
      kind: 'forwardemail',
      listFolders: async () => folders,
      createFolder: async () => {},
    };
    h.requestFails = [{ status: 400, message: 'Bad message' }];
    const result = await importMail({
      account: 'me@example.test',
      files: [{ name: 'INBOX.mbox', blob: mbox(['bad', []], ['good', []]) }],
    });
    expect(result).toMatchObject({ imported: 1, failed: 1 });
    expect(result.problems[0]).toMatchObject({ source: 'INBOX.mbox #1' });
    expect(result.problems[0].reason).toMatch(/Bad message \(400\)/);
  });

  it('names a file it cannot read', async () => {
    h.backend = {
      kind: 'forwardemail',
      listFolders: async () => folders,
      createFolder: async () => {},
    };
    const result = await importMail({
      account: 'me@example.test',
      files: [{ name: 'backup.pst', blob: new Blob(['!BDN']) }],
    });
    expect(result.failed).toBe(1);
    expect(result.problems[0].reason).toMatch(/Outlook/);
  });
});

describe('files that are not mail among others', () => {
  it('names them and saves the rest', async () => {
    h.backend = {
      kind: 'forwardemail',
      listFolders: async () => folders,
      createFolder: async () => {},
    };
    const result = await importMail({
      account: 'me@example.test',
      files: [
        { name: 'good.eml', blob: new Blob([message('good')]) },
        { name: 'empty.eml', blob: new Blob([]) },
        { name: 'good2.eml', blob: new Blob([message('good2')]) },
      ],
    });
    expect(result).toMatchObject({ imported: 2, failed: 1 });
    expect(result.problems).toEqual([expect.objectContaining({ source: 'empty.eml' })]);
  });
});

describe('importing into an IMAP account', () => {
  it('saves one copy when the answer to the save is lost', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const stored: string[] = [];
      h.backend = {
        kind: 'imap',
        listFolders: async () => folders,
        createFolder: async () => {},
        hasMessageId: async (_folder: string, id: string) => stored.includes(id),
        appendMessage: async () => {
          stored.push('new@example.test');
          if (stored.length === 1) throw { kind: 'unconfirmed', message: 'Connection lost' };
        },
      };
      const done = importMail({
        account: 'me@example.test',
        files: [{ name: 'Inbox.mbox', blob: mbox(['new', []]) }],
      });
      while (!stored.length) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(5000);
      expect(await done).toMatchObject({ imported: 1, skipped: 0, failed: 0 });
      expect(stored).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips what the folder already holds and keeps the received date', async () => {
    const appended: Array<{ folder: string; flags: string[]; at: number | null; raw: string }> = [];
    h.backend = {
      kind: 'imap',
      listFolders: async () => folders,
      createFolder: async () => {},
      hasMessageId: async (_folder: string, id: string) => id === 'old@example.test',
      appendMessage: async (folder: string, raw: Uint8Array, flags: string[], at: number | null) =>
        void appended.push({ folder, flags, at, raw: new TextDecoder().decode(raw) }),
    };
    const result = await importMail({
      account: 'me@example.test',
      files: [{ name: 'Inbox.mbox', blob: mbox(['old', ['\\Seen']], ['new', []]) }],
    });
    expect(result).toMatchObject({ imported: 1, skipped: 1 });
    expect(appended).toEqual([
      expect.objectContaining({ folder: 'INBOX', flags: [], at: 1_700_000_000_000 }),
    ]);
  });
});

describe('backing up', () => {
  it('writes each folder as an .mbox in a .zip, and reads back the same', async () => {
    const sources: Record<string, string> = {
      a: message('a'),
      b: message('b'),
      c: message('c'),
    };
    h.backend = {
      kind: 'imap',
      listFolders: async () => [{ path: 'INBOX' }, { path: 'Sent' }],
      requestMessageList: async ({ folder, page }: { folder: string; page: number }) =>
        page > 1
          ? []
          : folder === 'INBOX'
            ? [
                { id: 'a', flags: ['\\Seen'], date: 1_700_000_000_000 },
                { id: 'b', is_unread: true, is_flagged: true },
              ]
            : [{ id: 'c', flags: ['\\Seen', '\\Answered'] }],
      sourceBytes: async (id: string) => enc(sources[id]),
    };
    const result = await exportMail({ account: 'me@example.test' });
    expect(result).toMatchObject({ imported: 3, failed: 0, total: 3 });
    expect(result.fileName).toMatch(/^me at example\.test \d{4}-\d\d-\d\d\.zip$/);
    expect((await readZip(result.file!)).map((e) => e.name)).toEqual(['INBOX.mbox', 'Sent.mbox']);
    const back = [];
    for await (const m of readArchives([{ name: 'backup.zip', blob: result.file! }])) back.push(m);
    expect(back.map((m) => [m.messageId, m.folder, m.flags.sort()])).toEqual([
      ['a@example.test', 'INBOX', ['\\Seen']],
      ['b@example.test', 'INBOX', ['\\Flagged']],
      ['c@example.test', 'Sent', ['\\Answered', '\\Seen']],
    ]);
    expect(back[0].received).toBe(1_700_000_000_000);
  });

  it('writes one .eml per message, in a directory per folder', async () => {
    h.backend = {
      kind: 'imap',
      listFolders: async () => [{ path: 'Work/Projects' }],
      requestMessageList: async ({ page }: { page: number }) =>
        page > 1 ? [] : [{ id: 'a', subject: 'Plans: Q1/Q2' }, { id: 'b' }],
      sourceBytes: async (id: string) => enc(message(id)),
    };
    const result = await exportMail({ account: 'me@example.test', format: 'eml' });
    expect(result.fileName).toMatch(/\.zip$/);
    const entries = await readZip(result.file!);
    expect(entries.map((e) => e.name)).toEqual([
      'Work/Projects/00001 Plans_ Q1_Q2.eml',
      'Work/Projects/00002 message.eml',
    ]);
    // And they come back into the same folder.
    const back = [];
    for await (const m of readArchives([{ name: 'backup.zip', blob: result.file! }])) back.push(m);
    expect(back.map((m) => [m.messageId, m.folder])).toEqual([
      ['a@example.test', 'Work/Projects'],
      ['b@example.test', 'Work/Projects'],
    ]);
  });
});
