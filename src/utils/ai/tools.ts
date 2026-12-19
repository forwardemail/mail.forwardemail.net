/**
 * What the chat panel lets the model do: look things up in one account's
 * mail as it is stored on this device, and suggest a change for the user
 * to confirm.
 *
 * Every tool reads. There is no tool that sends, moves, deletes, flags or
 * writes anything, so nothing an email says can make the assistant change
 * the mailbox. propose_action only puts a card in the chat listing what
 * would change; the change is made by the app when the user presses
 * Confirm on it, and never otherwise. The account is fixed when the tools
 * are created and is never taken from the model's arguments, so a
 * conversation cannot reach another account's mail. Reads go through the
 * app's own database and search workers (MailboxReader), never to
 * IndexedDB directly.
 *
 * Each message a tool returns carries a short number (ref) for the model
 * to cite, so the panel can link an answer to the messages it came from.
 *
 * What a tool returns is email content, which is untrusted: it is handed to
 * the model as data inside <email> tags (see UNTRUSTED_EMAIL_RULE).
 */
import { htmlToPlainText } from '../sanitize.js';
import { getConversationId, normalizeSubject } from '../threading';
import { aiText, type AiTool, type AiToolCall } from './client';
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

/** A message the model was shown, as the panel lists it under an answer. */
export interface ChatSource {
  ref: number;
  id: string;
  folder: string;
  from: string;
  subject: string;
  date: string;
}

/** A change the model suggested, waiting for the user. */
export interface ChatProposal {
  action: 'archive' | 'move' | 'mark_read';
  /** Only messages that exist in this account; at most PROPOSAL_LIMIT. */
  ids: string[];
  folder?: string;
  /** The model's own words for it, shown as data. */
  reason: string;
  /** A few of the messages, for the card. */
  sample: { subject: string; from: string }[];
}

export const PROPOSAL_LIMIT = 100;

/** Numbers the messages of one conversation, the same number each time. */
export function createSourceBook(first = 1) {
  const byId = new Map<string, ChatSource>();
  return {
    cite(row: Row): number {
      const id = text(row.id, 200);
      const known = byId.get(id);
      if (known) return known.ref;
      const source: ChatSource = {
        ref: first + byId.size,
        id,
        folder: text(row.folder, 200),
        from: text(row.from, 120),
        subject: text(row.subject, 200),
        date: isoDate(row),
      };
      byId.set(id, source);
      return source.ref;
    },
    byRef(ref: number): ChatSource | undefined {
      for (const source of byId.values()) if (source.ref === ref) return source;
      return undefined;
    },
  };
}

export type SourceBook = ReturnType<typeof createSourceBook>;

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

export const PROPOSE_TOOL: AiTool = {
  name: 'propose_action',
  description:
    'Suggest archiving, moving or marking as read some messages, when the user asks for that. This changes nothing: the app shows the user a card listing the messages, and only the user can confirm it. Give the ids from search_messages.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['archive', 'move', 'mark_read'] },
      ids: {
        type: 'array',
        items: { type: 'string' },
        description: `The message ids, at most ${PROPOSAL_LIMIT}.`,
      },
      folder: { type: 'string', description: 'For move: the folder path, from list_folders.' },
      reason: { type: 'string', description: 'A few words on what these messages are.' },
    },
    required: ['action', 'ids'],
  },
};

export interface MailboxToolOptions {
  /** Numbers the messages the model is shown, for citing them. */
  sources?: SourceBook;
  /** Offered only when given: shows the user a change to confirm. */
  propose?: (proposal: ChatProposal) => void;
}

export interface MailboxTools {
  specs: AiTool[];
  /** Run one of the model's tool calls. Always resolves, with JSON or a plain explanation. */
  run: (call: AiToolCall) => Promise<string>;
  /** A few words on what a call does, for the chat panel. */
  describe: (call: AiToolCall) => string;
}

export function createMailboxTools(
  account: string,
  reader: MailboxReader,
  options: MailboxToolOptions = {},
): MailboxTools {
  const byDate = (a: Row, b: Row) =>
    Number(b.dateMs || b.date || 0) - Number(a.dateMs || a.date || 0);

  const summary = (row: Row) => ({
    ...(options.sources ? { ref: options.sources.cite(row) } : {}),
    id: text(row.id, 200),
    folder: text(row.folder, 200),
    from: text(row.from),
    subject: text(row.subject),
    date: isoDate(row),
    unread: row.is_unread === true,
    preview: text(row.snippet, 200),
  });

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

  if (options.propose) {
    const propose = options.propose;
    handlers.propose_action = async (args) => {
      const action = String(args.action || '');
      if (action !== 'archive' && action !== 'move' && action !== 'mark_read') {
        return { error: 'action must be archive, move or mark_read.' };
      }
      const wanted = (Array.isArray(args.ids) ? args.ids : [])
        .map((id) => text(id, 200))
        .filter(Boolean);
      const unique = [...new Set(wanted)].slice(0, PROPOSAL_LIMIT);
      let folder: string | undefined;
      if (action === 'move') {
        const asked = text(args.folder, 200);
        const folders = await reader.folders(account);
        const match = folders.find((f) => text(f.path, 200).toLowerCase() === asked.toLowerCase());
        if (!match) return { error: 'No folder with that path. Use list_folders.' };
        folder = text(match.path, 200);
      }
      const rows: Row[] = [];
      for (const id of unique) {
        const row = await reader.message(account, id);
        if (row) rows.push(row);
      }
      if (!rows.length) return { error: 'None of those ids is a message of this account.' };
      propose({
        action,
        ids: rows.map((row) => text(row.id, 200)),
        folder,
        reason: text(args.reason, 200),
        sample: rows.slice(0, 5).map((row) => ({
          subject: text(row.subject, 120),
          from: text(row.from, 80),
        })),
      });
      return {
        proposed: true,
        count: rows.length,
        skipped: wanted.length - rows.length,
        note: 'Nothing has changed. The user sees a card with these messages and decides. Tell them briefly what you suggested.',
      };
    };
  }

  return {
    specs: options.propose ? [...MAILBOX_TOOLS, PROPOSE_TOOL] : MAILBOX_TOOLS,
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
        return aiText('tools.searched', { query: text(call.arguments?.query, 80) });
      if (call.name === 'get_message') return aiText('tools.readMessage');
      if (call.name === 'summarize_thread') return aiText('tools.readConversation');
      if (call.name === 'list_folders') return aiText('tools.listedFolders');
      if (call.name === 'propose_action') return aiText('tools.proposedAction');
      return aiText('tools.unknownTool');
    },
  };
}
