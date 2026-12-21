import { describe, expect, it } from 'vitest';
import { cleanOutput, composeMessages } from '../../src/utils/ai/prompts';
import { plainStyle } from '../../src/utils/ai/style';
import { answerHtml } from '../../src/utils/ai/format';

describe('plainStyle', () => {
  it('turns em dashes between words into commas', () => {
    expect(plainStyle('Thanks for the update — I will send the report on Friday.')).toBe(
      'Thanks for the update, I will send the report on Friday.',
    );
    expect(plainStyle('The plan—if it works—is to ship it next week with you.')).toBe(
      'The plan, if it works, is to ship it next week with you.',
    );
    expect(plainStyle('We can meet on Monday – or Tuesday if that is better for you.')).toBe(
      'We can meet on Monday, or Tuesday if that is better for you.',
    );
  });

  it('keeps ranges, list markers and the end of a sentence tidy', () => {
    expect(plainStyle('The office is open 9\u201417 and the team will be in.')).toBe(
      'The office is open 9\u201317 and the team will be in.',
    );
    expect(plainStyle('Pages 4\u20139 are the ones you need to read for it.')).toBe(
      'Pages 4\u20139 are the ones you need to read for it.',
    );
    expect(plainStyle('Here is what we need:\n\u2014 the contract\n\u2014 the invoice')).toBe(
      'Here is what we need:\n- the contract\n- the invoice',
    );
    expect(plainStyle('It is done and it is in the folder for you \u2014.')).toBe(
      'It is done and it is in the folder for you.',
    );
  });

  it('leaves code alone', () => {
    const text =
      'Run this in the terminal \u2014 it is the fix:\n```\necho a \u2014 b\n```\nor `x \u2014 y`.';
    expect(plainStyle(text)).toBe(
      'Run this in the terminal, it is the fix:\n```\necho a \u2014 b\n```\nor `x \u2014 y`.',
    );
  });

  it("keeps the user's dashes when their own text has them", () => {
    const own = 'I think \u2014 honestly \u2014 we should wait.';
    const out = 'I think \u2014 honestly \u2014 we should wait until the end of the month.';
    expect(plainStyle(out, own)).toBe(out);
  });

  it('leaves languages where the dash is grammar alone', () => {
    const russian = 'Москва \u2014 столица России, и встреча будет там в пятницу.';
    expect(plainStyle(russian)).toBe(russian);
    const french =
      'Nous avons reçu votre message \u2014 merci beaucoup \u2014 et nous répondrons demain.';
    expect(plainStyle(french)).toBe(french);
  });

  it('handles a short English line, like a subject', () => {
    expect(plainStyle('Budget \u2014 Q3 review')).toBe('Budget, Q3 review');
  });
});

describe('emoji stand-ins', () => {
  it('takes out [check] and friends, wherever the model put them', () => {
    expect(plainStyle('- [check] Invoice paid\n- [check] Contract signed')).toBe(
      '- Invoice paid\n- Contract signed',
    );
    expect(plainStyle('[Check mark] The meeting is moved to Friday.')).toBe(
      'The meeting is moved to Friday.',
    );
    expect(
      plainStyle('Both are done [check] and the rest can wait [warning emoji] until May.'),
    ).toBe('Both are done and the rest can wait until May.');
  });

  it('keeps brackets that mean something, and code', () => {
    const text = 'He wrote "recieve" [sic], see [2]. Tasks:\n- [x] sent\n- [ ] paid\n`[check]`';
    expect(plainStyle(text)).toBe(text);
  });

  it('still takes out other stand-ins before punctuation or alone on a line', () => {
    expect(plainStyle('Shipped [rocket]! Thanks [thumbs up].')).toBe('Shipped! Thanks.');
    expect(plainStyle('Done\n\n- [star]\n\n[sparkles]')).toBe('Done\n\n-\n\n');
  });

  it('keeps [check] where it marks something the model could not confirm', () => {
    // From a drafted reply: taking these out left "would be ." and a bare "4."
    const text =
      'Enterprise pricing would be [check]. No hold on the first send [check].\n\n4. [check]\n\n- [check]';
    expect(plainStyle(text)).toBe(text);
    expect(cleanOutput(`Answers:\n\n${text}`, 'reply')).toBe(`Answers:\n\n${text}`);
  });

  it('does it in any language', () => {
    expect(plainStyle('[check] Счёт оплачен.')).toBe('Счёт оплачен.');
  });
});

describe('the style rule in the prompts', () => {
  it('asks compose for no em dashes and no stock phrases', () => {
    const [system] = composeMessages({ action: 'draft', prompt: 'say hi' });
    expect(system.content).toMatch(/never use em dashes/);
    expect(system.content).toMatch(/I hope this email finds you well/);
    expect(system.content).toMatch(/\[check\]/);
  });

  it("cleans compose output, unless the user's text had dashes", () => {
    expect(cleanOutput('Sounds good \u2014 see you on Friday at the office then.', 'reply')).toBe(
      'Sounds good, see you on Friday at the office then.',
    );
    expect(
      cleanOutput(
        'Sounds good \u2014 see you on Friday at the office then.',
        'improve',
        'sounds good \u2014 see you friday',
      ),
    ).toBe('Sounds good \u2014 see you on Friday at the office then.');
  });

  it('cleans a chat answer before it is shown', () => {
    expect(answerHtml('You have two invoices \u2014 both are due this week.')).toBe(
      '<p>You have two invoices, both are due this week.</p>\n',
    );
  });
});
