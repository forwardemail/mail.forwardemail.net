/**
 * What a model writes, turned into the editor's HTML or plain text, and the
 * prompts for tone, translation and a revised answer.
 */
import { describe, expect, it } from 'vitest';
import { countWords, markdownToHtml, markdownToPlain } from '../../src/utils/ai/format';
import { composeMessages, resultLabel, reviseMessages } from '../../src/utils/ai/prompts';

describe('markdownToHtml', () => {
  it('keeps paragraphs, line breaks, lists, bold and italic', () => {
    expect(markdownToHtml('Hi Sam,\n\nLine one\nline two')).toBe(
      '<p>Hi Sam,</p><p>Line one<br>line two</p>',
    );
    expect(markdownToHtml('Agenda:\n- **budget**\n- *travel*\n\n1. first\n2) second')).toBe(
      '<p>Agenda:</p><ul><li><p><strong>budget</strong></p></li><li><p><em>travel</em></p></li></ul>' +
        '<ol><li><p>first</p></li><li><p>second</p></li></ol>',
    );
  });

  it('turns a heading into a bold line, since email has no use for one', () => {
    expect(markdownToHtml('## Next steps\nShip it.')).toBe(
      '<p><strong>Next steps</strong></p><p>Ship it.</p>',
    );
  });

  it('escapes every character before reading any of it', () => {
    const html = markdownToHtml(
      '<img src=x onerror=alert(1)> **<script>alert(1)</script>** [x](javascript:alert(1))',
    );
    expect(html).not.toMatch(/<(img|script|a)\b/);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('<strong>&lt;script&gt;alert(1)&lt;/script&gt;</strong>');
  });

  it('leaves a lone asterisk, snake_case and arithmetic alone', () => {
    expect(markdownToHtml('3 * 4 = 12 and file_name_here')).toBe(
      '<p>3 * 4 = 12 and file_name_here</p>',
    );
  });
});

describe('markdownToPlain', () => {
  it('drops the emphasis marks and keeps the list markers', () => {
    expect(markdownToPlain('Hi **Sam**,\n\n- one\n- _two_\n\n1. a\n2. b')).toBe(
      'Hi Sam,\n\n- one\n- two\n\n1. a\n2. b',
    );
  });
});

describe('countWords', () => {
  it('counts words in any script, not punctuation', () => {
    expect(countWords("We'll meet — on Friday, at ten.")).toBe(6);
    expect(countWords('Grüße aus Köln')).toBe(3);
    expect(countWords('')).toBe(0);
  });
});

describe('the prompts', () => {
  it('asks for a tone, and a translation into the language picked', () => {
    const [, tone] = composeMessages({ action: 'tone', tone: 'formal', text: 'hey' });
    expect(tone.content).toContain('more formal');
    expect(tone.content).toContain('<draft>\nhey\n</draft>');
    const [, translate] = composeMessages({ action: 'translate', language: 'Deutsch', text: 'hi' });
    expect(translate.content).toContain('Translate this text into Deutsch.');
    expect(resultLabel('translate', { language: 'Deutsch' })).toBe('Translated to Deutsch');
    expect(resultLabel('tone', { tone: 'direct' })).toBe('Made more direct');
  });

  it('rewrites the selection as the user asks', () => {
    const [, user] = composeMessages({
      action: 'rewrite',
      prompt: 'make it a list',
      text: 'a, b and c',
    });
    expect(user.content).toContain('What to change: make it a list');
    expect(user.content).toContain('<draft>\na, b and c\n</draft>');
  });

  it('asks for a revision with the earlier answer in the conversation', () => {
    const request = composeMessages({ action: 'shorten', text: 'long text' });
    const revised = reviseMessages(request, 'short', 'warmer');
    expect(revised.slice(0, 2)).toEqual(request);
    expect(revised[2]).toEqual({ role: 'assistant', content: 'short' });
    expect(revised[3].content).toMatch(/^Change it: warmer\./);
    expect(reviseMessages(request, 'short', '  ').at(-1)!.content).toMatch(/^Write a different/);
  });
});
