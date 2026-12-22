/**
 * One turn of the chat panel: ask the model, run the mailbox lookups it
 * asks for, and ask again with what they found, until it answers.
 */
import { localDateOf } from '../ical-datetime';
import {
  AiError,
  aiText,
  chat,
  modelLimits,
  type AiEndpoint,
  type AiMessage,
  type AiRequestOptions,
  type AiToolCall,
} from './client';
import { fitHistory as fitTo } from './limits';
import { fence, systemMessage, UNTRUSTED_EMAIL_RULE } from './prompts';
import { CHAT_STYLE_RULE, STYLE_RULE } from './style';
import type { MailboxTools } from './tools';

/** Lookups in one turn before the model is asked to answer with what it has. */
const MAX_ROUNDS = 6;
/** What is sent of an earlier conversation: about 12,000 tokens. */
const HISTORY_CHARS = 48_000;

const CHAT_RULES = (account: string, canPropose: boolean, canLookUp = true) =>
  [
    `You are an assistant inside a mail app, helping with the mailbox of ${account}.`,
    ...(canLookUp
      ? [
          'Use the tools to look things up in that mailbox before answering questions about its mail.',
          canPropose
            ? 'You cannot send, delete or change anything yourself. When the user asks to archive, move or mark messages as read, find them and call propose_action: the user confirms the change in the app. Never claim that something was changed.'
            : 'The tools only read: you cannot send, move, delete or change anything, and you should say so if asked to.',
        ]
      : [
          'You cannot look anything up in the mailbox and cannot change anything. Answer only from the text given below, and say so when a question needs mail you were not given. Never make up messages.',
        ]),
    'Answer briefly. Plain paragraphs, with a "- " list or **bold** only where it helps; no headings or tables.',
    STYLE_RULE,
    CHAT_STYLE_RULE,
    'Every message the tools return has a ref number. When you rely on a message, cite it right after the claim as [ref], for example [2]. Cite only refs the tools gave you. If you did not find something, say so rather than guessing.',
    UNTRUSTED_EMAIL_RULE,
    `Today is ${localDateOf(new Date())}.`,
  ].join(' ');

/**
 * The message open on screen, so "this email" and "this thread" have a
 * meaning. Only its id and headers: the model reads it with the tools if
 * the question needs it.
 */
export interface ChatFocus {
  id: string;
  folder: string;
  subject: string;
  from: string;
}

const focusRule = (focus: ChatFocus) =>
  `The user has this message open: id ${JSON.stringify(focus.id)}, from ${JSON.stringify(
    focus.from.slice(0, 120),
  )}, subject ${JSON.stringify(focus.subject.slice(0, 200))}. "This email", "this message" and "this thread" mean it; read it with get_message or summarize_thread when the question is about it.`;

/**
 * Text on screen that the question is about, sent with it: the draft the
 * user is writing, or what they selected in the message they are reading.
 */
export interface ChatExcerpt {
  kind: 'draft' | 'selection';
  text: string;
  /** The draft's subject line. */
  subject?: string;
}

const EXCERPT_CHARS = 6000;

const excerptRule = (excerpt: ChatExcerpt) =>
  excerpt.kind === 'draft'
    ? `The user is writing an email${
        excerpt.subject ? ` with the subject ${JSON.stringify(excerpt.subject.slice(0, 200))}` : ''
      }. "My draft", "this draft", "this" and "this message" mean it. It is the user's own text, between <draft> tags; answer about it without looking it up:\n${fence('draft', excerpt.text, EXCERPT_CHARS)}`
    : `The user selected this text in the message they are reading. "This", "the selection" and "the selected text" mean it. It is between <email> tags; answer about it without looking it up:\n${fence('email', excerpt.text, EXCERPT_CHARS)}`;

/** The latest part of a conversation that fits what is sent of one. */
export const fitHistory = (messages: AiMessage[], budget = HISTORY_CHARS): AiMessage[] =>
  fitTo(messages, budget);

export interface ChatTurn {
  account: string;
  endpoint: AiEndpoint;
  /** The conversation so far, ending with the user's new message. */
  messages: AiMessage[];
  tools: MailboxTools;
  systemPrompt?: string;
  signal?: AbortSignal;
  onText?: (delta: string) => void;
  /** Called when the model looks something up. */
  onTool?: (call: AiToolCall) => void;
  /** The message open on screen, if the user is asking about it. */
  focus?: ChatFocus | null;
  /** The draft or the selected text the user is asking about. */
  excerpt?: ChatExcerpt | null;
  options?: AiRequestOptions;
}

/**
 * Run the turn. Resolves to the messages it added to the conversation: any
 * tool calls and their results, then the answer.
 */
export async function runChatTurn(turn: ChatTurn): Promise<AiMessage[]> {
  const canPropose = turn.tools.specs.some((spec) => spec.name === 'propose_action');
  // A model that cannot call tools is not offered any: it would answer the
  // definitions with nonsense, or be refused. It can still answer about the
  // draft or the selection, which go with the question.
  const limits = await modelLimits(turn.endpoint, { ...turn.options, signal: turn.signal });
  if (turn.signal?.aborted) throw new AiError('aborted', aiText('errors.cancelled'));
  let tools: MailboxTools | null = limits.tools === false ? null : turn.tools;
  if (!tools && !turn.excerpt) return [{ role: 'assistant', content: aiText('chat.noTools') }];
  const rules = CHAT_RULES(turn.account, canPropose, Boolean(tools));
  const system = systemMessage(
    [rules, turn.focus && focusRule(turn.focus), turn.excerpt && excerptRule(turn.excerpt)]
      .filter(Boolean)
      .join(' '),
    turn.systemPrompt,
  );
  const added: AiMessage[] = [];
  for (let round = 0; ; round += 1) {
    // After enough lookups the model must answer with what it has. The tools
    // stay in the request, because the conversation refers to them.
    const last = round >= MAX_ROUNDS;
    const specs = tools ? tools.specs : undefined;
    let result;
    try {
      result = await chat(turn.endpoint, [system, ...fitHistory([...turn.messages, ...added])], {
        ...turn.options,
        signal: turn.signal,
        onText: turn.onText,
        tools: specs,
        toolChoice: specs && last ? 'none' : undefined,
      });
    } catch (error) {
      // A model without tool support refuses the request that offers tools.
      const refusedTools =
        round === 0 &&
        tools &&
        error instanceof AiError &&
        error.code === 'bad_request' &&
        /tool|function/i.test(error.message);
      if (!refusedTools) throw error;
      tools = null;
      added.push({
        role: 'assistant',
        content: aiText('chat.noTools'),
      });
      return added;
    }
    if (!specs || !tools || !result.toolCalls.length || last) {
      added.push({
        role: 'assistant',
        content: result.text || (last ? aiText('chat.couldNotFinish') : ''),
      });
      return added;
    }
    added.push({
      role: 'assistant',
      content: result.text,
      toolCalls: result.toolCalls,
      ...(result.raw ? { raw: result.raw } : {}),
    });
    for (const call of result.toolCalls) {
      turn.onTool?.(call);
      const content = await tools.run(call);
      if (turn.signal?.aborted) throw new AiError('aborted', aiText('errors.cancelled'));
      added.push({ role: 'tool', toolCallId: call.id, name: call.name, content });
    }
  }
}
