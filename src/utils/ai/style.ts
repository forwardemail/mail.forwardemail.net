/**
 * How the AI Assistant should sound: like the person writing, not like an
 * assistant.
 *
 * The rule goes into every prompt that writes text people read. Models still
 * slip in dashes now and then, so English text gets its em dashes swapped
 * for commas after the fact too. Text the user wrote with dashes of their
 * own keeps them, and so does any language where the dash is ordinary
 * grammar. Told not to use emoji, some models write [check] instead, so
 * those stand-ins are taken out as well.
 */

export const STYLE_RULE = [
  'Write the way a person writes an email, not the way an assistant does.',
  'When writing in English, never use em dashes (—) or en dashes (–) between words; use a comma, a colon, a full stop or brackets instead.',
  'Leave out stock phrases such as "I hope this email finds you well", "I hope you are doing well", "I wanted to reach out", "delve", "Certainly!", "Great question" and "I\'d be happy to".',
  'Do not use emoji or symbols such as check marks unless the text you are given uses them, and do not write a stand-in for one in words or brackets (like [check]): leave it out.',
  'Do not pile up adjectives or group things in threes for rhythm.',
].join(' ');

/** For the chat: answers that stop when the answer does. */
export const CHAT_STYLE_RULE =
  'Do not end by offering more help or by repeating what you just said.';

const DASH = /[\u2013\u2014]/;
const FUNCTION_WORDS =
  /\b(?:the|and|to|of|a|is|are|you|your|for|that|it|in|we|i|on|with|this|be|have|will|was|not|at|can)\b/gi;

/**
 * English, roughly: in English prose about a quarter of the words are these
 * few. Short text counts as English when it is plain ASCII apart from dashes.
 */
function looksEnglish(text: string): boolean {
  const words = text.match(/\p{L}+/gu) || [];
  if (words.length < 6) return /^[\x20-\x7e\s\u2013\u2014]*$/.test(text);
  return (text.match(FUNCTION_WORDS) || []).length / words.length >= 0.15;
}

function swapDashes(prose: string): string {
  return (
    prose
      // A dash used as a list marker.
      .replace(/^([ \t]*)[\u2013\u2014][ \t]+/gm, '$1- ')
      // Between numbers it is a range.
      .replace(/(\d)[ \t]*\u2014[ \t]*(\d)/g, '$1\u2013$2')
      // At the end of a line: the line just ends.
      .replace(/[ \t]*\u2014[ \t]*$/gm, '')
      // Between words, spaced or not. An unspaced en dash is a range and stays.
      .replace(/[ \t]*\u2014[ \t]*|[ \t]+\u2013[ \t]+/g, ', ')
      // A comma that now sits before other punctuation, or doubled.
      .replace(/,[ \t]*([,.;:!?)])/g, '$1')
  );
}

// What a model told not to use emoji sometimes writes in their place.
const EMOJI_STAND_IN =
  /[ \t]*\[(?:check(?:[ -]?mark)?|tick|cross(?:[ -]?mark)?|x[ -]?mark|warning|star|sparkles?|rocket|thumbs?[ -]?up|party|emoji)(?:[ -]emoji)?\][ \t]?/gi;

/**
 * Models also write [check] where they could not confirm something, as in
 * "pricing would be [check]." or a numbered answer that is only "4. [check]".
 * Taking that out leaves a hole the reader cannot see, so it stays when it
 * is all there is on its line (after a list marker) or a full stop or other
 * punctuation follows it.
 */
function holdsAPlace(match: string, before: string, after: string): boolean {
  const lineBefore = before.slice(before.lastIndexOf('\n') + 1);
  const lineAfter = after.split('\n')[0];
  const alone = /^\s*(?:\d+[.)]|[-*+\u2022])?\s*$/.test(lineBefore) && !lineAfter.trim();
  return alone || (/[ \t]$/.test(match) ? false : /^[.,;:!?)]/.test(after));
}

/**
 * The model's text with emoji stand-ins like [check] taken out and, in
 * English, its em dashes turned into commas. Code (in backticks or fences)
 * is left alone. `own` is the user's text the model worked from: when that
 * has dashes, they are the user's style and stay.
 */
export function plainStyle(text: string, own = ''): string {
  const value = String(text || '');
  const dashes = DASH.test(value) && !DASH.test(own) && looksEnglish(value);
  if (!dashes && !/\[[a-z]/i.test(value)) return value;
  return value
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, index) => {
      if (index % 2) return part;
      const kept = part.replace(EMOJI_STAND_IN, (match, at: number, whole: string) =>
        // (only [check] marks a place; [rocket]. is still an emoji)
        /\[check\]/i.test(match) &&
        holdsAPlace(match, whole.slice(0, at), whole.slice(at + match.length))
          ? match
          : /^[ \t]/.test(match) && !/^(?:[.,;:!?)]|\n|$)/.test(whole.slice(at + match.length))
            ? ' '
            : '',
      );
      return dashes ? swapDashes(kept) : kept;
    })
    .join('');
}
