import { describe, expect, it } from 'vitest';
import { parseBlankValues, parseSuggestions } from '../../src/utils/ai/template-ai';

describe('values for blanks', () => {
  it('reads an answer wrapped in thinking and a code block', () => {
    const answer =
      '<think>{"values":{"day":"Monday"}}</think>```json\n{"values":{"Day":"on Tuesday","amount":420,}}\n```';
    expect(parseBlankValues(answer, ['day', 'amount'])).toEqual({
      day: 'on Tuesday',
      amount: '420',
    });
  });

  it('leaves out what the model did not know, and names nobody asked for', () => {
    const answer =
      '{"values":{"day":null,"place":"unknown","date":"Not mentioned in the email","subject":"x"}}';
    expect(parseBlankValues(answer, ['day', 'place', 'date'])).toEqual({});
  });

  it('cannot bring a new blank in', () => {
    expect(parseBlankValues('{"values":{"day":"⟦evil⟧\\nTuesday"}}', ['day'])).toEqual({
      day: 'evil Tuesday',
    });
  });

  it('gives nothing for an answer that is not JSON', () => {
    expect(parseBlankValues('Sorry, I cannot do that.', ['day'])).toEqual({});
  });
});

describe('suggested blanks', () => {
  const message = 'Hi Alice, invoice 4711 is due on March 3.';
  it('keeps only words that are in the message, none inside another', () => {
    const answer = JSON.stringify({
      blanks: [
        { text: 'invoice 4711', name: 'invoice' },
        { text: '4711', name: 'number' },
        { text: 'April 9', name: 'date' },
        { text: 'March 3', name: '@date' },
        { text: 'Alice', name: '' },
      ],
    });
    expect(parseSuggestions(answer, message)).toEqual([
      { text: 'invoice 4711', name: 'invoice' },
      { text: 'March 3', name: 'date' },
    ]);
  });

  it('leaves the words of a blank alone', () => {
    const answer =
      '{"blanks":[{"text":"@first_name","name":"first name"},{"text":"day","name":"weekday"}]}';
    expect(parseSuggestions(answer, 'Hi ⟦@first_name⟧ see you ⟦day⟧')).toEqual([]);
  });
});
