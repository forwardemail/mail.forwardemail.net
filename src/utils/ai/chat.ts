/**
 * One turn of the chat panel: ask the model, run the mailbox lookups it
 * asks for, and ask again with what they found, until it answers.
 */
import {
  AiError,
  chat,
  type AiEndpoint,
  type AiMessage,
  type AiRequestOptions,
  type AiToolCall,
} from './client';
import { systemMessage, UNTRUSTED_EMAIL_RULE } from './prompts';
import type { MailboxTools } from './tools';

/** Lookups in one turn before the model is asked to answer with what it has. */
const MAX_ROUNDS = 6;
/** What is sent of an earlier conversation: about 12,000 tokens. */
const HISTORY_CHARS = 48_000;

const CHAT_RULES = (account: string) =>
  [
    `You are an assistant inside a mail app, helping with the mailbox of ${account}.`,
    'Use the tools to look things up in that mailbox before answering questions about its mail. The tools only read: you cannot send, move, delete or change anything, and you should say so if asked to.',
    'Answer briefly and in plain text, without Markdown. Mention the sender, subject and date of the messages you rely on. If you did not find something, say so rather than guessing.',
    UNTRUSTED_EMAIL_RULE,
    `Today is ${new Date().toISOString().slice(0, 10)}.`,
  ].join(' ');

const size = (message: AiMessage) =>
  message.content.length +
  ('toolCalls' in message && message.toolCalls ? JSON.stringify(message.toolCalls).length : 0);

/**
 * The latest part of a conversation that fits the budget. It is cut only in
 * front of a user's message, so a tool result is never sent without the
 * call it answers.
 */
export function fitHistory(messages: AiMessage[], budget = HISTORY_CHARS): AiMessage[] {
  let total = messages.reduce((sum, message) => sum + size(message), 0);
  let start = 0;
  while (total > budget) {
    const next = messages.findIndex((message, index) => index > start && message.role === 'user');
    if (next === -1) break;
    for (let i = start; i < next; i += 1) total -= size(messages[i]);
    start = next;
  }
  return messages.slice(start);
}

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
  options?: AiRequestOptions;
}

/**
 * Run the turn. Resolves to the messages it added to the conversation: any
 * tool calls and their results, then the answer.
 */
export async function runChatTurn(turn: ChatTurn): Promise<AiMessage[]> {
  const system = systemMessage(CHAT_RULES(turn.account), turn.systemPrompt);
  const added: AiMessage[] = [];
  let tools: MailboxTools | null = turn.tools;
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
        content:
          'This model cannot use tools, so I cannot look in the mailbox. Choose a model with tool support in Settings > AI Assistant.',
      });
      return added;
    }
    if (!specs || !tools || !result.toolCalls.length || last) {
      added.push({
        role: 'assistant',
        content:
          result.text ||
          (last ? 'I could not finish looking this up. Ask again about something narrower.' : ''),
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
      if (turn.signal?.aborted) throw new AiError('aborted', 'Cancelled.');
      added.push({ role: 'tool', toolCallId: call.id, name: call.name, content });
    }
  }
}
