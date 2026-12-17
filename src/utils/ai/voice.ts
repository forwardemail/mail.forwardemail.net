/**
 * Dictation for the AI Assistant, through the browser's own speech
 * recognition (the Web Speech API).
 *
 * Where the browser has no speech recognition (Firefox, most desktop and
 * mobile webviews) `voiceSupported()` is false and nothing voice-related is
 * shown. In Chrome and Safari the browser itself turns speech into text,
 * usually with the browser vendor's online service; the Settings card says so.
 *
 * What is heard is only ever put in a text field for the user to read, edit
 * and send. Nothing is acted on by voice alone.
 */

// The API is prefixed in Chromium and Safari and has no TypeScript types.
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

const recognitionClass = (): (new () => Recognition) | null => {
  const scope = globalThis as unknown as Record<string, new () => Recognition>;
  return scope.SpeechRecognition || scope.webkitSpeechRecognition || null;
};

export const voiceSupported = (): boolean => recognitionClass() !== null;

export interface Dictation {
  stop: () => void;
}

const ERRORS: Record<string, string> = {
  'not-allowed': 'The microphone is blocked for this app. Allow it in the browser to dictate.',
  'service-not-allowed': 'Speech recognition is turned off in this browser.',
  'audio-capture': 'No microphone was found.',
  network: 'Speech recognition needs a connection in this browser.',
};

/**
 * Listen until the speaker pauses or `stop()` is called. `onText` gets the
 * whole transcript so far each time it grows; `onEnd` is called once, with a
 * message when listening failed. Returns null where there is no recognition.
 */
export function startDictation({
  onText,
  onEnd,
  lang,
}: {
  onText: (transcript: string) => void;
  onEnd: (error?: string) => void;
  lang?: string;
}): Dictation | null {
  const Class = recognitionClass();
  if (!Class) return null;
  const recognition = new Class();
  recognition.lang = lang || (typeof navigator !== 'undefined' ? navigator.language : '') || 'en';
  recognition.continuous = false;
  recognition.interimResults = true;
  let failure: string | undefined;
  let ended = false;
  recognition.onresult = (event) => {
    let transcript = '';
    for (let i = 0; i < event.results.length; i += 1) {
      transcript += event.results[i][0]?.transcript || '';
    }
    onText(transcript.trim());
  };
  recognition.onerror = (event) => {
    // Silence and a deliberate stop are not failures.
    if (event.error === 'no-speech' || event.error === 'aborted') return;
    failure = ERRORS[event.error || ''] || 'Dictation stopped unexpectedly.';
  };
  recognition.onend = () => {
    if (ended) return;
    ended = true;
    onEnd(failure);
  };
  try {
    recognition.start();
  } catch {
    onEnd('Dictation could not start.');
    return null;
  }
  return { stop: () => recognition.stop() };
}
