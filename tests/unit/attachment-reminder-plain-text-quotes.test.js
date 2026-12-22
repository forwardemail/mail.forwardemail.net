import { describe, it, expect } from 'vitest';
import {
  detectAttachmentKeywords,
  extractUserContent,
  shouldShowAttachmentReminder,
} from '../../src/utils/attachment-reminder';

describe('attachment reminder with plain text quotes', () => {
  const quoted =
    'Thanks, will do.\n\nOn Mon, Bob wrote:\n> Please see the attached file.\n> > attachment too';

  it('ignores quoted lines starting with ">"', () => {
    const text = extractUserContent(quoted);
    expect(text).toContain('Thanks, will do.');
    expect(text).not.toContain('attached');
    expect(text).not.toContain('attachment');
  });

  it('does not remind when only the quoted text mentions an attachment', () => {
    const r = shouldShowAttachmentReminder({ subject: 'Re: files', body: quoted, attachments: [] });
    expect(r.shouldRemind).toBe(false);
  });

  it('still reminds when the new text mentions an attachment', () => {
    const r = shouldShowAttachmentReminder({
      subject: 'Re: files',
      body: 'I attached the report.\n> old text',
      attachments: [],
    });
    expect(r.shouldRemind).toBe(true);
  });
});

describe('attachment reminder keywords', () => {
  const reminds = (body) =>
    shouldShowAttachmentReminder({ subject: '', body, attachments: [] }).shouldRemind;

  it('finds a keyword that ends a paragraph or a line', () => {
    expect(reminds('<p>Report attached</p><p>Thanks</p>')).toBe(true);
    expect(reminds('<p>Report attached<br>Thanks</p>')).toBe(true);
    expect(reminds('<ul><li>Report attached</li><li>Thanks</li></ul>')).toBe(true);
  });

  it('finds whole words in any alphabet', () => {
    expect(detectAttachmentKeywords('Смотрите вложение, пожалуйста').found).toBe(true);
    expect(detectAttachmentKeywords('en pièce jointe').found).toBe(true);
    expect(detectAttachmentKeywords('the reattachment surgery').found).toBe(false);
    expect(detectAttachmentKeywords('перевложение').found).toBe(false);
  });
});
