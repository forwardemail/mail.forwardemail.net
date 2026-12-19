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
 * Only what was asked and answered is saved, with the sender, subject and
 * date of the messages an answer cites. What the tools read from the
 * mailbox lives in memory for the length of the conversation and is gone on
 * a switch, a lock, Clear or a reload.
 *
 * A change the model suggests (propose_action) is shown on a card and made
 * only when the user presses Confirm, by the app's own mailbox actions
 * (utils/ai/chat-actions.ts), for the account the conversation belongs to.
 */
import { get, writable, type Writable } from 'svelte/store';
import { db } from '../utils/db';
import { i18n } from '../utils/i18n';
import { runChatTurn, type ChatExcerpt, type ChatFocus } from '../utils/ai/chat';
import {
  AiError,
  aiText,
  isAiAbort,
  type AiMessage,
  type AiRequestOptions,
} from '../utils/ai/client';
import {
  aiEndpoint,
  aiFeatureOn,
  loadAiChat,
  loadAiConfig,
  saveAiChat,
  type AiChatTurn,
  type ChatAction,
} from '../utils/ai/config';
import {
  createMailboxTools,
  createSourceBook,
  type ChatProposal,
  type ChatSource,
  type MailboxReader,
  type SourceBook,
} from '../utils/ai/tools';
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
// The numbers the model cites messages by, for this conversation.
let sources: SourceBook = createSourceBook();
let actionCount = 0;

/** Makes a suggested change; replaced in tests. */
export type ChatActionRunner = (
  account: string,
  action: ChatProposal,
) => Promise<{ done: number; failed: number; message?: string }>;

let runAction: ChatActionRunner = async (owner, action) =>
  (await import('../utils/ai/chat-actions')).runChatAction(owner, action);
let request: AbortController | null = null;
// The message the last question was about, for asking it again.
let lastFocus: ChatFocus | null = null;
let lastExcerpt: ChatExcerpt | null = null;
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
  // (numbered after the ones earlier answers already use)
  const used = shown.flatMap((turn) => turn.sources || []).map((source) => source.ref);
  sources = createSourceBook(used.length ? Math.max(...used) + 1 : 1);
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

/** The sources an answer cites, in the order it first cites them. */
const citedIn = (answer: string): ChatSource[] => {
  const found: ChatSource[] = [];
  for (const match of answer.matchAll(/\[(\d{1,3})\]/g)) {
    const source = sources.byRef(Number(match[1]));
    if (source && !found.includes(source)) found.push(source);
  }
  return found;
};

const send = async (
  text: string,
  overrides: {
    reader?: MailboxReader;
    options?: AiRequestOptions;
    focus?: ChatFocus | null;
    excerpt?: ChatExcerpt | null;
  } = {},
): Promise<void> => {
  const question = text.trim();
  const owner = get(account);
  if (!question || !owner || get(busy)) return;
  if (!aiFeatureOn(owner, 'chat')) {
    error.set(i18n.t('ui.messages.aiChatStore.chatOff'));
    return;
  }
  const mine = generation;
  const controller = new AbortController();
  request = controller;
  lastFocus = overrides.focus || null;
  lastExcerpt = overrides.excerpt || null;
  const asked: AiMessage = { role: 'user', content: question };
  context = [...context, asked];
  turns.update((list) => [...list, { role: 'user', content: question }]);
  streaming.set('');
  activity.set([]);
  error.set('');
  busy.set(true);

  let written = '';
  let added: AiMessage[] = [];
  const suggested: ChatAction[] = [];
  try {
    const config = loadAiConfig(owner);
    const tools = createMailboxTools(owner, overrides.reader || mailboxReader, {
      sources,
      propose: (proposal) => {
        actionCount += 1;
        suggested.push({ ...proposal, key: `a${actionCount}`, status: 'pending' });
      },
    });
    added = await runChatTurn({
      account: owner,
      endpoint: aiEndpoint(owner, config),
      messages: context,
      tools,
      systemPrompt: config.systemPrompt,
      focus: overrides.focus || null,
      excerpt: overrides.excerpt || null,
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
    else {
      error.set(
        err instanceof AiError ? err.message : i18n.t('ui.messages.aiChatStore.somethingWentWrong'),
      );
    }
  }
  // The conversation was replaced while the model worked (another account,
  // a lock, Clear): this answer belongs to nothing on screen.
  if (mine !== generation) return;
  if (request === controller) request = null;
  context = [...context, ...added];
  const answer = added.filter((message) => message.role === 'assistant').at(-1);
  const content = answer?.content.trim() || '';
  if (content || suggested.length) {
    const cited = citedIn(content);
    turns.update((list) => [
      ...list,
      {
        role: 'assistant',
        content: content || aiText('chat.suggestIntro'),
        ...(cited.length ? { sources: cited } : {}),
        ...(suggested.length ? { actions: suggested } : {}),
      },
    ]);
  }
  streaming.set('');
  busy.set(false);
  saveAiChat(owner, get(turns));
};

/**
 * Ask the last question again: Try again after a failure, or Regenerate for
 * a different answer. The question and what followed it are taken back
 * first, so the conversation holds it once.
 */
const again = async (overrides: Parameters<typeof send>[1] = {}): Promise<void> => {
  if (get(busy)) return;
  const shown = get(turns);
  const at = shown.map((turn) => turn.role).lastIndexOf('user');
  if (at === -1) return;
  const cut = context.map((message) => message.role).lastIndexOf('user');
  context = cut === -1 ? [] : context.slice(0, cut);
  turns.set(shown.slice(0, at));
  await send(shown[at].content, { focus: lastFocus, excerpt: lastExcerpt, ...overrides });
};

const setActionStatus = (key: string, patch: Partial<ChatAction>) =>
  turns.update((list) =>
    list.map((turn) =>
      turn.actions?.some((action) => action.key === key)
        ? {
            ...turn,
            actions: turn.actions.map((action) =>
              action.key === key ? { ...action, ...patch } : action,
            ),
          }
        : turn,
    ),
  );

const findAction = (key: string) =>
  get(turns)
    .flatMap((turn) => turn.actions || [])
    .find((action) => action.key === key);

/** Make a suggested change: the user pressed Confirm on its card. */
const confirmAction = async (key: string): Promise<void> => {
  const action = findAction(key);
  const owner = get(account);
  if (!action || action.status !== 'pending' || !owner) return;
  const mine = generation;
  setActionStatus(key, { status: 'running' });
  try {
    const { done, failed, message } = await runAction(owner, action);
    if (mine !== generation) return;
    const kind =
      action.action === 'archive' ? 'archived' : action.action === 'move' ? 'moved' : 'read';
    const changed = aiText(`chat.result.${kind}${done === 1 ? 'One' : 'Many'}`, {
      count: done,
      folder: action.folder,
    });
    setActionStatus(key, {
      status: done ? 'done' : 'failed',
      result:
        message ||
        (done
          ? aiText(failed ? 'chat.result.withFailed' : 'chat.result.allDone', { changed, failed })
          : aiText('chat.nothingChanged')),
    });
  } catch {
    if (mine !== generation) return;
    setActionStatus(key, { status: 'failed', result: aiText('chat.nothingChanged') });
  }
};

const cancelAction = (key: string) => {
  if (findAction(key)?.status === 'pending') setActionStatus(key, { status: 'cancelled' });
};

/** Tests replace how changes are made. */
const setActionRunner = (runner: ChatActionRunner) => {
  runAction = runner;
};

export const aiChatStore = {
  state: { account, turns, streaming, activity, busy, error },
  actions: {
    setAccount,
    send,
    again,
    stop,
    clear,
    lock,
    confirmAction,
    cancelAction,
    setActionRunner,
  },
};
