import { DEMO_ACCOUNT, type App } from './session.js';

/** Put a record in the app's database on this phone. */
async function store(app: App, table: string, record: Record<string, unknown>): Promise<void> {
  const answer = (await app.browser.executeAsync(
    (
      name: string,
      value: Record<string, unknown>,
      done: (result: { saved: boolean; why?: string }) => void,
    ) => {
      const open = indexedDB.open('webmail-cache-v1');
      open.onerror = () => done({ saved: false, why: String(open.error) });
      open.onsuccess = () => {
        const db = open.result;
        const work = db.transaction(name, 'readwrite');
        work.objectStore(name).put(value);
        work.oncomplete = () => {
          db.close();
          done({ saved: true });
        };
        work.onerror = () => {
          db.close();
          done({ saved: false, why: String(work.error) });
        };
      };
    },
    table,
    record,
  )) as { saved: boolean; why?: string };
  if (!answer.saved) throw new Error(`could not write to ${table}: ${answer.why}`);
}

/** The id of a demo message, which is in the address while it is open. */
async function idOf(app: App, subject: string): Promise<string> {
  await app.inbox();
  await app.openMessage(subject);
  await app.waitFor(() => location.hash.includes('/'), 'the message in the address');
  const id = await app.browser.execute(() =>
    decodeURIComponent(location.hash.split('/').pop() || ''),
  );
  await app.inbox();
  return id;
}

/**
 * Put a body of our own under a demo message, as if this phone had saved it
 * when the message was first read. It goes through the app's own sanitizer
 * and reader, so a link or a very long email can be looked at although the
 * demo has none.
 */
export async function giveMessage(app: App, subject: string, html: string): Promise<void> {
  // (without a tracking pixel count it is sanitized when it is opened)
  await store(app, 'messageBodies', {
    account: DEMO_ACCOUNT,
    id: await idOf(app, subject),
    folder: 'INBOX',
    body: html,
    textContent: '',
    attachments: [],
    updatedAt: Date.now(),
  });
}

/**
 * Put the row of a demo message in the database, where the assistant reads.
 * A mailbox that is signed in keeps its list there; the demo does not.
 */
export async function storeRow(app: App, subject: string, from: string): Promise<void> {
  const now = Date.now();
  await store(app, 'messages', {
    account: DEMO_ACCOUNT,
    id: await idOf(app, subject),
    folder: 'INBOX',
    subject,
    from,
    date: new Date(now).toISOString(),
    dateMs: now,
    is_unread: false,
    flags: ['\\Seen'],
  });
}
