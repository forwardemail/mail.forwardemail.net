/**
 * The AI Assistant in one composer: what is being written, where it shows
 * and what happens when the user keeps or drops it.
 *
 * In the rich editor a result is written into the message itself as a
 * proposal (ai-review.ts): the text it would replace is struck through and
 * the new text appears beside it, as it streams. Nothing changes until the
 * user accepts. In the plain-text editor, which cannot show that, the result
 * is shown in the panel and goes in the same way once accepted.
 *
 * The toolbar panel, the menu over a selection, the review bar, the reply
 * suggestions and the subject suggestion all drive one session, so only one
 * request runs at a time and they never disagree about its state.
 */
import type { Editor } from '@tiptap/core';
import { writable, get, type Readable } from 'svelte/store';
import { i18n } from '../i18n';
import { AiError, aiText, chat, isAiAbort, type AiMessage } from './client';
import { aiEndpoint, loadAiConfig } from './config';
import {
  acceptAiReview,
  clearAiReview,
  getAiReview,
  startAiReview,
  updateAiReview,
} from './ai-review';
import { proposalRange, type ApplyTarget, type EditorSnapshot } from './compose-edit';
import { countWords, markdownToPlain } from './format';
import { plainStyle } from './style';
import {
  cleanOutput,
  composeMessages,
  MAX_TEXT_CHARS,
  resultLabel,
  reviseMessages,
  type ComposeAction,
  type ComposeTone,
} from './prompts';

export interface ComposeContext {
  snapshot: EditorSnapshot;
  subject: string;
  to: string[];
  isReply: boolean;
}

export interface ComposeAiDeps {
  account: () => string;
  /** The rich editor, or null while the plain-text editor is in use. */
  editor: () => Editor | null;
  read: () => ComposeContext | null;
  /** Put text in the plain-text editor. */
  applyPlain: (
    snapshot: EditorSnapshot,
    text: string,
    target: ApplyTarget,
  ) => 'replaced' | 'inserted';
  setSubject: (subject: string) => void;
  markDirty: () => void;
  toast?: (message: string, type?: string) => void;
}

export interface RunOptions {
  prompt?: string;
  tone?: ComposeTone;
  language?: string;
}

export type ComposeAiStatus = 'idle' | 'running' | 'review' | 'error';

export interface ComposeAiState {
  status: ComposeAiStatus;
  action: ComposeAction | null;
  /** Where the result is shown. */
  where: 'editor' | 'panel' | null;
  /** "Shortened", "Translated to Deutsch"... */
  label: string;
  output: string;
  error: string;
  /** The model stopped at its length limit: the end of the result is missing. */
  cutOff: boolean;
  /** Words in what is replaced, and in the result. */
  wordsBefore: number;
  wordsAfter: number;
  /** A rewrite of existing text, as opposed to new text. */
  rewrite: boolean;
}

export interface SubjectState {
  running: boolean;
  text: string;
  error: string;
}

const IDLE: ComposeAiState = {
  status: 'idle',
  action: null,
  where: null,
  label: '',
  output: '',
  error: '',
  cutOff: false,
  wordsBefore: 0,
  wordsAfter: 0,
  rewrite: false,
};

const REWRITES = new Set<ComposeAction>([
  'improve',
  'shorten',
  'expand',
  'fix',
  'rewrite',
  'tone',
  'translate',
]);

/** Text as it streams: a model's thinking left out, even before it is closed. */
const streamingText = (raw: string) =>
  raw
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, '')
    .replace(/^\s*```[a-z]*\n?/i, '')
    .trimStart();

// The user's own text a request worked on; its dashes are theirs to keep.
const ownText = (request: { snapshot: EditorSnapshot } | null) =>
  request ? request.snapshot.selection.text || request.snapshot.own.text : '';

const errorText = (err: unknown) =>
  err instanceof AiError ? err.message : i18n.t('ui.cards.aiCompose.genericError');

// One repaint per frame while text streams in, however fast it arrives.
const nextFrame = (run: () => void) =>
  typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : setTimeout(run, 16);

export interface ComposeAi {
  state: Readable<ComposeAiState>;
  subject: Readable<SubjectState>;
  /** Whether the toolbar panel is open. */
  panelOpen: Readable<boolean>;
  setPanelOpen: (open: boolean) => void;
  run: (action: ComposeAction, options?: RunOptions) => Promise<void>;
  retry: () => Promise<void>;
  adjust: (instruction: string) => Promise<void>;
  cancel: () => void;
  accept: () => void;
  discard: () => void;
  suggestSubject: () => Promise<void>;
  useSubject: () => void;
  dismissSubject: () => void;
  /** Stop and forget everything: the composer is closing or changed account. */
  reset: () => void;
}

interface LastRequest {
  action: ComposeAction;
  options: RunOptions;
  messages: AiMessage[];
  snapshot: EditorSnapshot;
  target: ApplyTarget;
}

export function createComposeAi(deps: ComposeAiDeps): ComposeAi {
  const state = writable<ComposeAiState>(IDLE);
  const subject = writable<SubjectState>({ running: false, text: '', error: '' });
  const panelOpen = writable(false);
  let controller: AbortController | null = null;
  let subjectController: AbortController | null = null;
  let last: LastRequest | null = null;

  const set = (patch: Partial<ComposeAiState>) => state.update((s) => ({ ...s, ...patch }));

  const stop = () => {
    controller?.abort();
    controller = null;
  };

  const closeReview = () => {
    const editor = deps.editor();
    if (editor) clearAiReview(editor);
  };

  /** Ask the model and stream its answer to wherever this result shows. */
  const stream = async (messages: AiMessage[]) => {
    if (!last) return;
    const { action } = last;
    stop();
    const request = new AbortController();
    controller = request;
    const editor = get(state).where === 'editor' ? deps.editor() : null;
    let raw = '';
    let scheduled = false;
    const paint = () => {
      scheduled = false;
      if (controller !== request) return;
      const shown = plainStyle(streamingText(raw), ownText(last));
      set({ output: shown });
      if (editor) updateAiReview(editor, shown, true);
    };
    set({ status: 'running', output: '', error: '', cutOff: false });
    if (editor) updateAiReview(editor, '', true);
    const finish = (text: string, cutOff = false) => {
      const output = cleanOutput(text, action, ownText(last));
      if (!output) {
        closeReview();
        set({
          status: 'error',
          output: '',
          error: aiText('errors.returnedNothingOtherModel'),
        });
        return;
      }
      if (editor) updateAiReview(editor, output, false);
      set({ status: 'review', output, cutOff, wordsAfter: countWords(output) });
    };
    // What replaces the user's text has to be made from all of it.
    const whole = REWRITES.has(action);
    try {
      if (whole && ownText(last).length > MAX_TEXT_CHARS) {
        throw new AiError('context_length', aiText('errors.tooLong'));
      }
      const result = await chat(aiEndpoint(deps.account()), messages, {
        signal: request.signal,
        whole,
        onText: (piece) => {
          if (controller !== request) return;
          raw += piece;
          if (!scheduled) {
            scheduled = true;
            nextFrame(paint);
          }
        },
      });
      if (controller !== request) return;
      controller = null;
      // The request this answer belongs to, for the next "adjust" to build on.
      if (last) last = { ...last, messages };
      finish(result.text, result.cutOff);
    } catch (err) {
      if (controller !== request && !isAiAbort(err)) return;
      controller = null;
      if (isAiAbort(err)) {
        // Stopped: what arrived so far is the result, for the user to keep or drop.
        if (get(state).status === 'idle') return;
        if (streamingText(raw).trim()) finish(raw);
        else {
          closeReview();
          state.set(IDLE);
        }
        return;
      }
      closeReview();
      set({ status: 'error', output: '', error: errorText(err) });
    }
  };

  const run = async (action: ComposeAction, options: RunOptions = {}) => {
    if (get(state).status === 'running') return;
    if (action === 'subject') return suggestSubject();
    const context = deps.read();
    if (!context) return;
    const { snapshot } = context;
    const rewrite = REWRITES.has(action);
    const text = snapshot.selection.text || snapshot.own.text;
    if (rewrite && !text) return;
    // A review still open is dropped: a new request replaces it.
    closeReview();
    const target: ApplyTarget = !rewrite ? 'insert' : snapshot.selection.text ? 'selection' : 'own';
    const editor = deps.editor();
    const config = loadAiConfig(deps.account());
    const messages = composeMessages({
      action,
      prompt: options.prompt,
      text,
      quoted: action === 'reply' ? snapshot.quoted : '',
      subject: context.subject,
      to: context.to,
      systemPrompt: config.systemPrompt,
      tone: options.tone,
      language: options.language,
    });
    last = { action, options, messages, snapshot, target };
    state.set({
      ...IDLE,
      status: 'running',
      action,
      where: editor ? 'editor' : 'panel',
      label: resultLabel(action, options),
      rewrite,
      wordsBefore: rewrite ? countWords(text) : 0,
    });
    if (editor) {
      const range = proposalRange(snapshot, target);
      startAiReview(editor, range.from, range.to);
      // The struck-through text is not selected any more; the caret waits after it.
      editor.commands.setTextSelection(range.to);
      // The result is in the message now; the panel would only cover it.
      panelOpen.set(false);
    } else {
      panelOpen.set(true);
    }
    await stream(messages);
  };

  const retry = async () => {
    if (!last || get(state).status === 'running') return;
    const { where } = get(state);
    const editor = deps.editor();
    if (where === 'editor' && (!editor || !getAiReview(editor))) {
      // The review was closed by an error: start over from the message as it is now.
      return run(last.action, last.options);
    }
    await stream(last.messages);
  };

  const adjust = async (instruction: string) => {
    const current = get(state);
    if (!last || current.status !== 'review' || !current.output) return;
    await stream(reviseMessages(last.messages, current.output, instruction));
  };

  const cancel = () => stop();

  const accept = () => {
    const current = get(state);
    if (current.status !== 'review' || !current.output || !last) return;
    let result: ReturnType<typeof acceptAiReview> = null;
    const editor = deps.editor();
    if (current.where === 'editor' && editor) {
      result = acceptAiReview(editor, current.output);
    } else if (current.where === 'panel') {
      result = deps.applyPlain(last.snapshot, markdownToPlain(current.output), last.target);
      panelOpen.set(false);
    }
    deps.markDirty();
    if (current.rewrite && result === 'inserted') {
      deps.toast?.(aiText('compose.insertedInstead'), 'info');
    } else if (result === 'unlinked') {
      deps.toast?.(aiText('compose.linkLost'), 'info');
    }
    state.set(IDLE);
  };

  const discard = () => {
    stop();
    closeReview();
    state.set(IDLE);
  };

  const suggestSubject = async () => {
    if (get(subject).running) return;
    const context = deps.read();
    const text = context?.snapshot.own.text || '';
    if (!context || !text) {
      subject.set({ running: false, text: '', error: aiText('errors.writeFirst') });
      return;
    }
    subjectController?.abort();
    const request = new AbortController();
    subjectController = request;
    subject.set({ running: true, text: '', error: '' });
    try {
      const result = await chat(
        aiEndpoint(deps.account()),
        composeMessages({
          action: 'subject',
          text,
          to: context.to,
          systemPrompt: loadAiConfig(deps.account()).systemPrompt,
        }),
        { signal: request.signal },
      );
      if (subjectController !== request) return;
      const suggestion = cleanOutput(result.text, 'subject');
      subject.set({
        running: false,
        text: suggestion,
        error: suggestion ? '' : aiText('errors.returnedNothing'),
      });
    } catch (err) {
      if (subjectController !== request) return;
      subject.set({ running: false, text: '', error: isAiAbort(err) ? '' : errorText(err) });
    } finally {
      if (subjectController === request) subjectController = null;
    }
  };

  const useSubject = () => {
    const { text } = get(subject);
    if (!text) return;
    deps.setSubject(text);
    subject.set({ running: false, text: '', error: '' });
  };

  const dismissSubject = () => {
    subjectController?.abort();
    subjectController = null;
    subject.set({ running: false, text: '', error: '' });
  };

  const reset = () => {
    stop();
    closeReview();
    dismissSubject();
    last = null;
    state.set(IDLE);
    panelOpen.set(false);
  };

  return {
    state: { subscribe: state.subscribe },
    subject: { subscribe: subject.subscribe },
    panelOpen: { subscribe: panelOpen.subscribe },
    setPanelOpen: (open) => panelOpen.set(open),
    run,
    retry,
    adjust,
    cancel,
    accept,
    discard,
    suggestSubject,
    useSubject,
    dismissSubject,
    reset,
  };
}
