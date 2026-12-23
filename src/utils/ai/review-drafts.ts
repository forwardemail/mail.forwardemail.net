/**
 * "Draft for review with AI": write replies to one or more messages in the
 * background, save each in Drafts and label the message it answers, so the
 * drafts still to be read are easy to find. Nothing here sends mail.
 */
import { warn } from '../logger.ts';
import { AiError, isAiAbort, type AiErrorCode } from './client';

/** How many messages one press may draft for: each takes a model seconds to minutes. */
export const REVIEW_LIMIT = 20;

type Message = Record<string, unknown>;

export interface ReviewFailure {
  message: Message;
  error: unknown;
}

export interface ReviewResult {
  drafted: number;
  /** Already had a reply draft. */
  existing: number;
  /** Left out, because the text is still encrypted. */
  encrypted: number;
  failed: ReviewFailure[];
  cancelled: boolean;
}

export interface ReviewRun {
  /** A reason to leave a message out that can be seen on this device, before any work. */
  check?: (message: Message) => Promise<'existing' | 'encrypted' | null>;
  signal?: AbortSignal;
  /** Counts only the messages a reply is written for. */
  onProgress?: (index: number, total: number) => void;
}

// The next message would only meet the same problem.
const STOPS: AiErrorCode[] = [
  'not_configured',
  'locked',
  'bad_url',
  'auth',
  'rate_limit',
  'model_not_found',
  'not_found',
  'offline',
  'network',
];

/**
 * One after the other, so a model on the user's own computer is not asked
 * for several answers at once. One failure does not stop the rest, unless it
 * is one that every message would meet. What is left out is sorted out first,
 * so the progress counts replies and not lookups.
 */
export async function draftAllForReview(
  messages: Message[],
  draft: (message: Message) => Promise<{ existing: boolean }>,
  { check, signal, onProgress }: ReviewRun = {},
): Promise<ReviewResult> {
  const result: ReviewResult = {
    drafted: 0,
    existing: 0,
    encrypted: 0,
    failed: [],
    cancelled: false,
  };
  const todo: Message[] = [];
  for (const message of messages) {
    const reason = (await check?.(message)) ?? null;
    if (reason === 'existing') result.existing += 1;
    // On its own, the message is refused below with the reason in words.
    else if (reason === 'encrypted' && messages.length > 1) result.encrypted += 1;
    else todo.push(message);
  }
  for (const [index, message] of todo.entries()) {
    if (signal?.aborted) {
      result.cancelled = true;
      break;
    }
    onProgress?.(index + 1, todo.length);
    try {
      const { existing } = await draft(message);
      if (existing) result.existing += 1;
      else result.drafted += 1;
    } catch (error) {
      if (isAiAbort(error)) {
        result.cancelled = true;
        break;
      }
      const code = error instanceof AiError ? error.code : null;
      if (code === 'encrypted' && messages.length > 1) {
        result.encrypted += 1;
        continue;
      }
      if (!code) warn('[ai] Could not draft a reply for review', error);
      if (code && STOPS.includes(code)) {
        result.failed.push(...todo.slice(index).map((rest) => ({ message: rest, error })));
        break;
      }
      result.failed.push({ message, error });
    }
  }
  return result;
}
