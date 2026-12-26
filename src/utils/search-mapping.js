import { capIndexedBody, indexableBodyText } from './search-body-text.js';
import { fold } from './search-highlight';

export const mapMessageToDoc = (msg = {}, bodyText = '') => ({
  id: msg.id,
  folder: msg.folder || '',
  subject: msg.subject || '',
  from: msg.from || '',
  to: msg.to || '',
  cc: msg.cc || '',
  snippet: msg.snippet || '',
  date: msg.date || msg.dateMs || '',
  body: bodyText ? capIndexedBody(bodyText) : indexableBodyText(msg),
  labels: msg.labels || msg.label_ids || msg.labelIds || [],
});

/**
 * The rows that hold every word of `text`, for mail that has no index loaded
 * (an account that is not on screen). It reads the fields the index holds,
 * and ignores case and accents as the index does. No words: every row.
 *
 * @param {any[]} rows
 * @param {string} text
 * @param {Map<string, string> | null} bodies body text by message id
 */
export const rowsWithWords = (rows = [], text = '', bodies = null) => {
  const words = fold(text).split(/\s+/).filter(Boolean);
  if (!words.length) return rows;
  return rows.filter((row) => {
    const { subject, from, to, cc, snippet, body, labels } = mapMessageToDoc(
      row,
      bodies?.get(row.id) || '',
    );
    const held = fold([subject, from, to, cc, snippet, body, labels].flat().join(' '));
    return words.every((word) => held.includes(word));
  });
};
