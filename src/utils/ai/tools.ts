/**
 * What the chat panel lets the model do: look things up in one account's
 * mail as it is stored on this device.
 *
 * Every tool reads. There is no tool that sends, moves, deletes, flags or
 * writes anything, so nothing an email says can make the assistant change
 * the mailbox. The account is fixed when the tools are created and is never
 * taken from the model's arguments, so a conversation cannot reach another
 * account's mail. Reads go through the app's own database and search
 * workers (MailboxReader), never to IndexedDB directly.
 *
 * What a tool returns is email content, which is untrusted: it is handed to
 * the model as data inside <email> tags (see UNTRUSTED_EMAIL_RULE).
 */
import { htmlToPlainText } from '../sanitize.js';
import { getConversationId, normalizeSubject } from '../threading';
import type { AiTool, AiToolCall } from './client';
import { clip } from './prompts';

type Row = Record<string, unknown>;

/** How the tools reach the mailbox; the app's workers in production. */
export interface MailboxReader {
  search: (account: string, query: string, limit: number) => Promise<Row[]>;
  message: (account: string, id: string) => Promise<Row | null | undefined>;
  body: (account: string, id: string) => Promise<Row | null | undefined>;
  folders: (account: string) => Promise<Row[]>;
  labels: (account: string) => Promise<Row[]>;
}

const SEARCH_LIMIT = 20;
const BODY_CHARS = 6000;
const THREAD_MESSAGES = 10;
const THREAD_BODY_CHARS = 2000;
const PGP_ARMOR = '-----BEGIN PGP MESSAGE-----';

const text = (value: unknown, max = 300): string =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const isoDate = (row: Row): string => {
  const ms = Number(row.dateMs || row.date);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : text(row.date, 40);
};

const summary = (row: Row) => ({
  id: text(row.id, 200),
  folder: text(row.folder, 200),
  from: text(row.from),
  subject: text(row.subject),
  date: isoDate(row),
  unread: row.is_unread === true,
  preview: text(row.snippet, 200),
});

const fenced = (content: string, max: number) =>
  `<email>\n${clip(content, max).replace(/<\/?email>/gi, '')}\n</email>`;

/** A message's text, or why there is none to give. */
function readable(row: Row, body: Row | null | undefined, max: number): string {
  const raw = String(body?.body || body?.textContent || '');
  if (raw.includes(PGP_ARMOR)) {
    return '[This message is PGP encrypted and has not been decrypted on this device, so its text is not available.]';
  }
  const content = htmlToPlainText(raw).trim() || text(row.snippet, 500);
  return content
    ? fenced(content, max)
    : '[The text of this message is not stored on this device yet.]';
}

export const MAILBOX_TOOLS: AiTool[] = [
  {
    name: 'search_messages',
    description:
      'Search this account\u2019s mail stored on this device. Supports plain words and filters such as from:, to:, subject:, is:unread, has:attachment, after:2026-01-31, before:2026-02-28. Returns matching messages (id, sender, subject, date, preview), newest first.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The search, for example "invoice from:acme".' },
        limit: { type: 'integer', description: `How many to return, at most ${SEARCH_LIMIT}.` },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_message',
    description: 'Read one message in full by its id, as returned by search_messages.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The message id.' } },
      required: ['id'],
    },
  },
  {
    name: 'summarize_thread',
    description:
      'Get the messages of the conversation a message belongs to, oldest first and shortened, so that you can summarize it.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The id of any message in the thread.' } },
      required: ['id'],
    },
  },
  {
    name: 'list_folders',
    description: 'List this account\u2019s folders and labels.',
    parameters: { type: 'object', properties: {} },
  },
];

export interface MailboxTools {
  specs: AiTool[];
  /** Run one of the model's tool calls. Always resolves, with JSON or a plain explanation. */
  run: (call: AiToolCall) => Promise<string>;
  /** A few words on what a call does, for the chat panel. */
  describe: (call: AiToolCall) => string;
}

export function createMailboxTools(account: string, reader: MailboxReader): MailboxTools {
  const byDate = (a: Row, b: Row) =>
    Number(b.dateMs || b.date || 0) - Number(a.dateMs || a.date || 0);

  const handlers: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
    async search_messages(args) {
      const query = text(args.query, 200);
      if (!query) return { error: 'Give a query to search for.' };
      const limit = Math.min(SEARCH_LIMIT, Math.max(1, Math.round(Number(args.limit)) || 10));
      const found = await reader.search(account, query, limit);
      const results = [...found].sort(byDate).slice(0, limit).map(summary);
      return { query, count: results.length, results };
    },

    async get_message(args) {
      const id = text(args.id, 200);
      if (!id) return { error: 'Give the id of the message.' };
      const row = await reader.message(account, id);
      if (!row) return { error: 'No message with that id is stored for this account.' };
      return {
        ...summary(row),
        to: text(row.to),
        cc: text(row.cc),
        has_attachment: row.has_attachment === true,
        text: readable(row, await reader.body(account, id), BODY_CHARS),
      };
    },

    async summarize_thread(args) {
      const id = text(args.id, 200);
      if (!id) return { error: 'Give the id of a message in the thread.' };
      const row = await reader.message(account, id);
      if (!row) return { error: 'No message with that id is stored for this account.' };
      const conversation = getConversationId(row);
      const subject = normalizeSubject(String(row.subject || ''));
      const related = subject ? await reader.search(account, subject, 50) : [];
      const thread = new Map<string, Row>([[id, row]]);
      for (const other of related) {
        const otherId = text(other.id, 200);
        if (otherId && getConversationId(other) === conversation) thread.set(otherId, other);
      }
      const ordered = [...thread.values()].sort(byDate).reverse();
      const kept = ordered.slice(-THREAD_MESSAGES);
      const messages = [];
      for (const message of kept) {
        const messageId = text(message.id, 200);
        messages.push({
          ...summary(message),
          text: readable(message, await reader.body(account, messageId), THREAD_BODY_CHARS),
        });
      }
      return {
        subject: text(row.subject),
        total_messages: ordered.length,
        // Only the latest ones are given when the thread is long.
        omitted_older_messages: ordered.length - kept.length,
        messages,
      };
    },

    async list_folders() {
      const [folders, labels] = await Promise.all([
        reader.folders(account),
        reader.labels(account),
      ]);
      return {
        folders: folders.map((folder) => ({
          path: text(folder.path, 200),
          name: text(folder.name || folder.path, 200),
          unread: Number(folder.unread_count) || 0,
        })),
        labels: labels.map((label) => text(label.name, 200)).filter(Boolean),
      };
    },
  };

  return {
    specs: MAILBOX_TOOLS,
    async run(call) {
      // Only the tools listed above exist, whatever name the model sends.
      const handler = Object.hasOwn(handlers, call.name) ? handlers[call.name] : null;
      if (!handler)
        return JSON.stringify({ error: `There is no tool named ${text(call.name, 60)}.` });
      try {
        return JSON.stringify(await handler(call.arguments || {}));
      } catch {
        return JSON.stringify({ error: 'The mailbox could not be read just now.' });
      }
    },
    describe(call) {
      if (call.name === 'search_messages')
        return `Searched for "${text(call.arguments?.query, 80)}"`;
      if (call.name === 'get_message') return 'Read a message';
      if (call.name === 'summarize_thread') return 'Read a conversation';
      if (call.name === 'list_folders') return 'Listed folders';
      return 'Tried an unknown tool';
    },
  };
}
