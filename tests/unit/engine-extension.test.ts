/**
 * The page's side of the browser extension (src/backends/engine-extension.ts),
 * with a stand-in for the extension's script in the page. What the real
 * extension and engine do with these messages is covered end to end by
 * scripts/test-extension.mjs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FROM_EXTENSION,
  MARKER,
  TO_EXTENSION,
  inParts,
  joiner,
  type Reply,
  type Request,
} from '../../extension/protocol';
import {
  extensionPresent,
  invokeExtension,
  onExtensionEvent,
  resetExtensionBridgeForTests,
} from '../../src/backends/engine-extension';
import {
  MailEngineError,
  invokeEngine,
  mailEngineAvailable,
  mailEngineEnabled,
  mailEngineIsExtension,
  mailEngineSetup,
  setMailEngineForTests,
} from '../../src/backends/engine-bridge';

let sent: Request[];
let stop: (() => void) | null = null;

/** jsdom's postMessage leaves `source` and `origin` empty; a browser fills them in. */
const post = (channel: string, message: unknown, from: unknown = window) =>
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { channel, message },
      source: from as Window,
      origin: from === window ? window.location.origin : 'null',
    }),
  );

const reply = (message: Reply | { closed: true }, from?: unknown) =>
  post(FROM_EXTENSION, message, from);

/** Stands in for the extension: records what the page asks, answers with `answer`. */
function extension(answer: (request: { id: number; cmd: string; args: unknown }) => void) {
  const join = joiner();
  const original = window.postMessage.bind(window);
  window.postMessage = ((data: { channel?: string; message?: Request }) => {
    if (data?.channel !== TO_EXTENSION || !data.message) return;
    const message = data.message;
    sent.push(message);
    if ('part' in message) {
      const whole = join(message);
      if (whole !== null) queueMicrotask(() => answer({ id: message.id, ...JSON.parse(whole) }));
      return;
    }
    queueMicrotask(() => answer({ id: message.id, cmd: message.cmd, args: message.args }));
  }) as typeof window.postMessage;
  stop = () => {
    window.postMessage = original;
  };
}

beforeEach(() => {
  sent = [];
  resetExtensionBridgeForTests();
  document.documentElement.dataset[MARKER] = '1.2.7';
});
afterEach(() => {
  stop?.();
  stop = null;
  delete document.documentElement.dataset[MARKER];
});

describe('whether the extension is there', () => {
  it('is read from the mark the extension leaves on the page', () => {
    expect(extensionPresent()).toBe(true);
    expect(mailEngineAvailable()).toBe(true);
    expect(mailEngineIsExtension()).toBe(true);
    delete document.documentElement.dataset[MARKER];
    expect(extensionPresent()).toBe(false);
    expect(mailEngineAvailable()).toBe(false);
  });
});

describe('a command through the extension', () => {
  it('goes out with its arguments and comes back with the answer', async () => {
    extension(({ id, cmd, args }) =>
      reply({ id, ok: true, result: { cmd, args, folders: ['INBOX'] } }),
    );
    const answer = await invokeEngine<Record<string, unknown>>('imap_folders', { handle: 'h1' });
    expect(answer).toEqual({ cmd: 'imap_folders', args: { handle: 'h1' }, folders: ['INBOX'] });
    expect(sent).toEqual([{ id: 1, cmd: 'imap_folders', args: { handle: 'h1' } }]);
  });

  it('turns a refusal into the same error the desktop app gives', async () => {
    extension(({ id }) =>
      reply({
        id,
        ok: false,
        error: { kind: 'cert', message: 'The certificate is not trusted.', fingerprint: 'AB:CD' },
      }),
    );
    const error = await invokeEngine('mail_test', { imap: {} }).catch((e) => e);
    expect(error).toBeInstanceOf(MailEngineError);
    expect(error.kind).toBe('cert');
    expect(error.fingerprint).toBe('AB:CD');
  });

  it('hands bytes back as bytes', async () => {
    extension(({ id }) =>
      reply({ id, ok: true, result: { $bytes: btoa('Subject: Hi\r\n\r\nBody') } }),
    );
    const buffer = await invokeEngine<ArrayBuffer>('imap_raw', {
      handle: 'h',
      folder: 'INBOX',
      uid: 1,
    });
    expect(new TextDecoder().decode(new Uint8Array(buffer))).toBe('Subject: Hi\r\n\r\nBody');
  });

  it('joins an answer that comes in parts, whatever else arrives between them', async () => {
    const whole = JSON.stringify({ id: 1, ok: true, result: 'é€😀"'.repeat(5000) });
    extension(({ id }) => {
      const third = Math.ceil(whole.length / 3);
      reply({ id, part: 0, of: 3, data: whole.slice(0, third) });
      reply({ event: 'mail:changed', payload: { handle: 'h', folder: 'INBOX' } });
      reply({ id, part: 1, of: 3, data: whole.slice(third, 2 * third) });
      reply({ id, part: 2, of: 3, data: whole.slice(2 * third) });
    });
    expect(await invokeEngine('imap_message', {})).toBe('é€😀"'.repeat(5000));
  });

  it('sends a long request in parts that join back to it', () => {
    const args = { message: 'a'.repeat(250) };
    const parts = inParts(7, 'imap_append', args, 100);
    expect(parts.length).toBeGreaterThan(2);
    const join = joiner();
    let whole: string | null = null;
    for (const part of parts) whole = join(part as Extract<Request, { part: number }>);
    expect(JSON.parse(whole!)).toEqual({ cmd: 'imap_append', args });
    // A short one goes as it is.
    expect(inParts(8, 'mail_enabled', {})).toEqual([{ id: 8, cmd: 'mail_enabled', args: {} }]);
  });

  it('keeps two commands apart when their answers come back out of order', async () => {
    const held: Array<() => void> = [];
    extension(({ id, cmd }) => held.push(() => reply({ id, ok: true, result: cmd })));
    const first = invokeExtension('imap_rows');
    const second = invokeExtension('imap_status');
    await Promise.resolve();
    held[1]();
    held[0]();
    expect(await Promise.all([first, second])).toEqual(['imap_rows', 'imap_status']);
  });
});

describe('what the page listens to', () => {
  it('ignores a message that did not come from this very window', async () => {
    let asked: number | null = null;
    extension(({ id }) => {
      asked = id;
    });
    const pending = invokeExtension('mail_enabled');
    let settled = false;
    pending.then(
      () => (settled = true),
      () => (settled = true),
    );
    await Promise.resolve();
    // An email's frame is another window: its forged answer is not taken.
    const frame = document.createElement('iframe');
    document.body.append(frame);
    reply({ id: asked!, ok: true, result: true }, frame.contentWindow);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    reply({ id: asked!, ok: true, result: 'the real one' });
    expect(await pending).toBe('the real one');
    frame.remove();
  });

  it('passes on the engine news', () => {
    const heard: unknown[] = [];
    const off = onExtensionEvent((event, payload) => heard.push([event, payload]));
    reply({ event: 'mail:changed', payload: { handle: 'h', folder: 'INBOX', flagsOnly: false } });
    off();
    reply({ event: 'mail:changed', payload: {} });
    expect(heard).toEqual([['mail:changed', { handle: 'h', folder: 'INBOX', flagsOnly: false }]]);
  });

  it('fails what is waiting when the extension restarts', async () => {
    extension(() => {});
    const pending = invokeEngine('imap_rows', {}).catch((e) => e);
    await Promise.resolve();
    reply({ closed: true });
    const error = await pending;
    expect(error).toBeInstanceOf(MailEngineError);
    expect(error.kind).toBe('extension');
  });
});

describe('parts that cannot be right', () => {
  it('are refused, so nothing sent can make the other side build an endless list', () => {
    const join = joiner();
    for (const bad of [
      { id: 1, part: 4e9, of: 4e9 + 1, data: 'x' },
      { id: 1, part: 2, of: 2, data: 'x' },
      { id: 1, part: -1, of: 2, data: 'x' },
      { id: 1, part: 0.5, of: 2, data: 'x' },
      { id: 1, part: 0, of: 0, data: 'x' },
    ]) {
      expect(() => join(bad), JSON.stringify(bad)).toThrow();
    }
    // Parts may come in any order, and only all of them make a message.
    expect(join({ id: 2, part: 1, of: 2, data: 'b' })).toBeNull();
    expect(join({ id: 2, part: 1, of: 2, data: 'b' })).toBeNull();
    expect(join({ id: 2, part: 0, of: 2, data: 'a' })).toBe('ab');
    // A count that changes half way is not one message.
    expect(join({ id: 3, part: 0, of: 3, data: 'a' })).toBeNull();
    expect(() => join({ id: 3, part: 1, of: 2, data: 'b' })).toThrow();
  });
});

describe('the extension without the app', () => {
  it('is told apart from an engine that answers', async () => {
    extension(({ id }) =>
      reply({
        id,
        ok: false,
        error: { kind: 'nohost', message: 'Specified native messaging host not found.' },
      }),
    );
    expect(await mailEngineSetup()).toBe('app');
    stop?.();
    extension(({ id }) => reply({ id, ok: true, result: true }));
    expect(await mailEngineSetup()).toBe('ready');
    stop?.();
    // an app from before it had the engine answers, and says no
    extension(({ id }) => reply({ id, ok: true, result: false }));
    expect(await mailEngineSetup()).toBe('update');
    stop?.();
    extension(({ id }) => reply({ id, ok: false, error: { kind: 'io', message: 'broken' } }));
    expect(await mailEngineSetup()).toBe('error');
  });

  it('is asked again once the app may have been installed', async () => {
    let installed = false;
    extension(({ id }) =>
      installed
        ? reply({ id, ok: true, result: true })
        : reply({ id, ok: false, error: { kind: 'nohost', message: 'not found' } }),
    );
    setMailEngineForTests(null);
    expect(await mailEngineEnabled()).toBe(false);
    installed = true;
    expect(await mailEngineEnabled()).toBe(true);
  });
});
