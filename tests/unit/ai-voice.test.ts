/**
 * Dictation through the browser's speech recognition: supported only where
 * the browser has it, and what is heard is handed over as text.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDictation, voiceSupported } from '../../src/utils/ai/voice';

type Recognizer = {
  lang: string;
  interimResults: boolean;
  onresult?: (event: unknown) => void;
  onerror?: (event: { error: string }) => void;
  onend?: () => void;
  start: () => void;
  stop: () => void;
};

const scope = globalThis as unknown as Record<string, unknown>;

function install({ failStart = false } = {}) {
  const made: Recognizer[] = [];
  scope.webkitSpeechRecognition = class {
    lang = '';

    interimResults = false;

    constructor() {
      made.push(this as unknown as Recognizer);
    }

    start() {
      if (failStart) throw new Error('already started');
    }

    stop() {
      (this as unknown as Recognizer).onend?.();
    }

    abort() {}
  };
  return made;
}

afterEach(() => {
  delete scope.webkitSpeechRecognition;
  delete scope.SpeechRecognition;
});

describe('dictation', () => {
  it('is unavailable where the browser has no speech recognition', () => {
    expect(voiceSupported()).toBe(false);
    const onEnd = vi.fn();
    expect(startDictation({ onText: vi.fn(), onEnd })).toBeNull();
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('hands over what is heard as it grows, then ends once', () => {
    const made = install();
    expect(voiceSupported()).toBe(true);
    const onText = vi.fn();
    const onEnd = vi.fn();
    const dictation = startDictation({ onText, onEnd, lang: 'en-GB' });
    const [recognizer] = made;
    expect(recognizer.lang).toBe('en-GB');
    expect(recognizer.interimResults).toBe(true);

    recognizer.onresult?.({ results: [[{ transcript: 'write to ' }]] });
    recognizer.onresult?.({
      results: [[{ transcript: 'write to Sam' }], [{ transcript: ' today' }]],
    });
    expect(onText.mock.calls.map(([text]) => text)).toEqual(['write to', 'write to Sam today']);

    dictation?.stop();
    recognizer.onend?.();
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledWith(undefined);
  });

  it('explains a blocked microphone, and treats silence as nothing wrong', () => {
    const made = install();
    const blocked = vi.fn();
    startDictation({ onText: vi.fn(), onEnd: blocked });
    made[0].onerror?.({ error: 'not-allowed' });
    made[0].onend?.();
    expect(blocked).toHaveBeenCalledWith(expect.stringContaining('microphone is blocked'));

    const silent = vi.fn();
    startDictation({ onText: vi.fn(), onEnd: silent });
    made[1].onerror?.({ error: 'no-speech' });
    made[1].onend?.();
    expect(silent).toHaveBeenCalledWith(undefined);
  });

  it('reports when listening could not start', () => {
    install({ failStart: true });
    const onEnd = vi.fn();
    expect(startDictation({ onText: vi.fn(), onEnd })).toBeNull();
    expect(onEnd).toHaveBeenCalledWith('Dictation could not start.');
  });
});
