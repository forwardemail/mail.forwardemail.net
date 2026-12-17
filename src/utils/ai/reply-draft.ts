/**
 * "Draft reply with AI": write a reply to the open message and save it as a
 * draft for the user to review. Nothing here sends mail.
 *
 * One message gets one draft. The draft's id is derived from the account and
 * the message, so asking twice lands on the same record, and before anything
 * is written the account's drafts are checked for a reply to the same
 * message, whoever started it. When there is one, it is opened instead.
 *
 * A message that is still PGP encrypted is refused: only text the user has
 * already decrypted is ever sent to a provider.
 */
import { htmlToPlainText } from '../sanitize.js';
import { signatureHtml, isSignatureEmpty, type SignatureValue } from '../signature';
import { AiError, chat, type AiRequestOptions } from './client';
import { textToEditorHtml } from './compose-edit';
import { aiEndpoint, aiFeatureOn, loadAiConfig } from './config';
import { cleanOutput, composeMessages } from './prompts';

type Message = Record<string, unknown>;

export interface StoredDraft {
  id: string;
  inReplyTo?: string | null;
  replyToMessageId?: string | null;
}

export interface ReplyPrefill {
  subject: string;
  from?: string;
  to?: string[];
  cc?: string[];
  inReplyTo?: string;
  references?: string;
  replyToMessageId?: string | null;
  replyToMessageFolder?: string | null;
}

/** What the mailbox supplies; replaced in tests. */
export interface ReplyDraftDeps {
  /** Recipients, subject and threading headers of a reply (buildReplyPrefill). */
  prefill: (message: Message) => ReplyPrefill;
  /** The message's body as it is cached on this device, decrypted if it was. */
  body: (message: Message) => Promise<string>;
  /** The quoted original, as the composer expects it (buildReplyQuotedBody). */
  quote: (message: Message, body: string) => string;
  signature: (account: string) => SignatureValue & { enabled?: boolean };
  listDrafts: (account: string) => Promise<StoredDraft[]>;
  saveDraft: (draft: Record<string, unknown>) => Promise<unknown>;
}

const PGP_ARMOR = '-----BEGIN PGP MESSAGE-----';

// FNV-1a, twice with different seeds: 64 bits is plenty for one mailbox.
const hash = (value: string): string => {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x811c9dc5) + i;
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return `${hex(a)}${hex(b)}`;
};

const bare = (id: unknown) =>
  String(id ?? '')
    .trim()
    .replace(/^<|>$/g, '')
    .toLowerCase();

/**
 * The id of the one AI reply draft for a message: the same for the same
 * account and message every time, and different for any other pair.
 * `messageKey` is the message's Message-ID, or the server's id for it.
 */
export function replyDraftId(account: string, messageKey: string): string {
  return `draft_ai_${hash(`${String(account).trim().toLowerCase()}\n${bare(messageKey)}`)}`;
}

/** A draft that already answers this message: the AI one, or any other reply to it. */
export function findReplyDraft(
  drafts: StoredDraft[],
  { id, inReplyTo, messageId }: { id: string; inReplyTo?: string; messageId?: string | null },
): StoredDraft | null {
  const header = bare(inReplyTo);
  return (
    drafts.find((draft) => draft.id === id) ||
    drafts.find(
      (draft) =>
        (header && bare(draft.inReplyTo) === header) ||
        (messageId != null && messageId !== '' && draft.replyToMessageId === messageId),
    ) ||
    null
  );
}

const inFlight = new Map<string, Promise<{ draftId: string; existing: boolean }>>();

export interface ReplyDraftRequest {
  account: string;
  message: Message;
  /** True while the reader shows the message as PGP encrypted and locked. */
  locked?: boolean;
  signal?: AbortSignal;
  options?: AiRequestOptions;
}

/**
 * Make sure there is a reply draft for the message and say which one.
 * `existing` is true when nothing was written because there already was one.
 */
export async function draftReplyWithAi(
  { account, message, locked, signal, options }: ReplyDraftRequest,
  deps: ReplyDraftDeps,
): Promise<{ draftId: string; existing: boolean }> {
  if (!aiFeatureOn(account, 'autoDraft')) {
    throw new AiError(
      'not_configured',
      'Turn on "Draft a reply to the open message" in Settings > AI Assistant.',
    );
  }
  const prefill = deps.prefill(message);
  const messageKey = prefill.inReplyTo || String(prefill.replyToMessageId || '');
  if (!messageKey) throw new AiError('empty', 'This message cannot be replied to.');
  const id = replyDraftId(account, messageKey);
  const existing = async () =>
    findReplyDraft(await deps.listDrafts(account), {
      id,
      inReplyTo: prefill.inReplyTo,
      messageId: prefill.replyToMessageId,
    });

  const found = await existing();
  if (found) return { draftId: found.id, existing: true };
  // A second click while the first is still writing waits for the first.
  const key = `${account}\n${id}`;
  const running = inFlight.get(key);
  if (running) return running;

  const work = (async () => {
    const html = await deps.body(message);
    if (locked || html.includes(PGP_ARMOR)) {
      throw new AiError(
        'encrypted',
        'This message is still encrypted. Decrypt it first; the assistant only reads what you have decrypted.',
      );
    }
    const original = htmlToPlainText(html).trim() || String(message.snippet || '').trim();
    if (!original) {
      throw new AiError('empty', 'This message has no text to answer yet. Wait for it to load.');
    }
    const config = loadAiConfig(account);
    const result = await chat(
      aiEndpoint(account, config),
      composeMessages({
        action: 'reply',
        quoted: original,
        subject: prefill.subject,
        to: prefill.to,
        systemPrompt: config.systemPrompt,
      }),
      { ...options, signal },
    );
    const text = cleanOutput(result.text, 'reply');
    if (!text) throw new AiError('empty', 'The model returned nothing. Try again.');

    // A reply may have been started by hand while the model wrote.
    const meanwhile = await existing();
    if (meanwhile) return { draftId: meanwhile.id, existing: true };

    const signature = deps.signature(account);
    const signed = signature.enabled && !isSignatureEmpty(signature);
    await deps.saveDraft({
      account,
      id,
      from: prefill.from,
      to: prefill.to || [],
      cc: prefill.cc || [],
      subject: prefill.subject,
      body: `${textToEditorHtml(text)}${signed ? `<p><br></p>${signatureHtml(signature)}` : ''}${deps.quote(message, html || original)}`,
      inReplyTo: prefill.inReplyTo,
      references: prefill.references,
      replyToMessageId: prefill.replyToMessageId,
      replyToMessageFolder: prefill.replyToMessageFolder,
    });
    return { draftId: id, existing: false };
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, work);
  return work;
}
