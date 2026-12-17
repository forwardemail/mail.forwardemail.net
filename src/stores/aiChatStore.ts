/**
 * The AI Assistant's chat panel: one conversation at a time, belonging to
 * the account on screen.
 *
 * Switching accounts stops any request, drops everything held in memory and
 * loads the other account's own conversation. An answer that arrives after
 * a switch is discarded, so nothing read from one mailbox is shown or saved
 * under another. Locking the app empties the panel; the saved conversation
 * stays encrypted until the app is unlocked (utils/ai/config.ts).
 *
 * Only what was asked and answered is saved. What the tools read from the
 * mailbox lives in memory for the length of the conversation and is gone on
 * a switch, a lock, Clear or a reload.
 */
import { get, writable, type Writable } from 'svelte/store';
import { db } from '../utils/db';
import { runChatTurn } from '../utils/ai/chat';
import { AiError, isAiAbort, type AiMessage, type AiRequestOptions } from '../utils/ai/client';
import {
  aiEndpoint,
  aiFeatureOn,
  loadAiChat,
  loadAiConfig,
  saveAiChat,
  type AiChatTurn,
} from '../utils/ai/config';
import { createMailboxTools, type MailboxReader } from '../utils/ai/tools';
import { searchStore } from './searchStore';

const account: Writable<string> = writable('');
/** What the panel shows: the questions and the answers. */
const turns: Writable<AiChatTurn[]> = writable([]);
/** The answer being written. */
const streaming: Writable<string> = writable('');
/** What the assistant looked up for the answer being written. */
const activity: Writable<string[]> = writable([]);
const busy: Writable<boolean> = writable(false);
const error: Writable<string> = writable('');

// The conversation as the model sees it, tool traffic included. Memory only.
let context: AiMessage[] = [];
let request: AbortController | null = null;
// Bumped whenever the conversation is replaced, so a late answer is dropped.
let generation = 0;

/** The mailbox as the tools read it: through the database and search workers. */
export const mailboxReader: MailboxReader = {
  async search(owner, query, limit) {
    await searchStore.actions.ensureInitialized();
    const client = searchStore.actions.getWorkerClient();
    if (client) {
      const found = await client.search({
        account: owner,
        query,
        crossFolder: true,
        limit,
        candidateIds: [],
        includeBody: get(searchStore.state.includeBody),
      });
      return found?.results || [];
    }
    // No search worker (it failed to start): match the words in the cached list.
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = await db.messages.where('account').equals(owner).toArray();
    return rows
      .filter((row: Record<string, unknown>) => {
        const haystack =
          `${row.subject || ''} ${row.from || ''} ${row.snippet || ''}`.toLowerCase();
        return words.every((word) => haystack.includes(word));
      })
      .slice(0, limit);
  },
  message: (owner, id) => db.messages.get([owner, id]),
  body: (owner, id) => db.messageBodies.get([owner, id]),
  folders: (owner) => db.folders.where('account').equals(owner).toArray(),
  labels: async (owner) => (await db.settingsLabels.get(owner))?.labels || [],
};

const stop = () => {
  request?.abort();
  request = null;
};

const reset = (shown: AiChatTurn[]) => {
  stop();
  generation += 1;
  context = shown.map((turn) => ({ role: turn.role, content: turn.content }));
  turns.set(shown);
  streaming.set('');
  activity.set([]);
  busy.set(false);
  error.set('');
};

/** Show the conversation of this account, and forget the previous account's. */
const setAccount = (next: string | null | undefined) => {
  const owner = next || '';
  if (owner === get(account) && owner) return;
  account.set(owner);
  reset(owner && aiFeatureOn(owner, 'chat') ? loadAiChat(owner) : []);
};

/** Empty the conversation and what is saved of it. */
const clear = () => {
  const owner = get(account);
  reset([]);
  if (owner) saveAiChat(owner, []);
};

/** The app was locked: keep nothing readable in memory. */
const lock = () => {
  account.set('');
  reset([]);
};

const send = async (
  text: string,
  overrides: { reader?: MailboxReader; options?: AiRequestOptions } = {},
): Promise<void> => {
  const question = text.trim();
  const owner = get(account);
  if (!question || !owner || get(busy)) return;
  if (!aiFeatureOn(owner, 'chat')) {
    error.set('Turn on the chat in Settings > AI Assistant.');
    return;
  }
  const mine = generation;
  const controller = new AbortController();
  request = controller;
  const asked: AiMessage = { role: 'user', content: question };
  context = [...context, asked];
  turns.update((list) => [...list, { role: 'user', content: question }]);
  streaming.set('');
  activity.set([]);
  error.set('');
  busy.set(true);

  let written = '';
  let added: AiMessage[] = [];
  try {
    const config = loadAiConfig(owner);
    const tools = createMailboxTools(owner, overrides.reader || mailboxReader);
    added = await runChatTurn({
      account: owner,
      endpoint: aiEndpoint(owner, config),
      messages: context,
      tools,
      systemPrompt: config.systemPrompt,
      signal: controller.signal,
      options: overrides.options,
      onText: (piece) => {
        if (mine !== generation) return;
        written += piece;
        streaming.set(written);
      },
      onTool: (call) => {
        if (mine !== generation) return;
        // Text written before a lookup was the model thinking aloud.
        written = '';
        streaming.set('');
        activity.update((list) => [...list, tools.describe(call)]);
      },
    });
  } catch (err) {
    if (mine !== generation) return;
    // Stopped: keep what was written so far as the answer.
    if (isAiAbort(err)) added = written.trim() ? [{ role: 'assistant', content: written }] : [];
    else error.set(err instanceof AiError ? err.message : 'Something went wrong. Try again.');
  }
  // The conversation was replaced while the model worked (another account,
  // a lock, Clear): this answer belongs to nothing on screen.
  if (mine !== generation) return;
  if (request === controller) request = null;
  context = [...context, ...added];
  const answer = added.filter((message) => message.role === 'assistant').at(-1);
  if (answer?.content.trim()) {
    turns.update((list) => [...list, { role: 'assistant', content: answer.content.trim() }]);
  }
  streaming.set('');
  busy.set(false);
  saveAiChat(owner, get(turns));
};

export const aiChatStore = {
  state: { account, turns, streaming, activity, busy, error },
  actions: { setAccount, send, stop, clear, lock },
};
