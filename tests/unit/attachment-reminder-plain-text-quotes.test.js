import { describe, it, expect } from 'vitest';
import {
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
