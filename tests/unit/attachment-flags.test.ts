/**
 * The list paperclip read only `attachments`, `has_attachments` and
 * `attachment_count`. List rows carry none of those: a synced message says
 * `has_attachment` and a conversation `hasAttachment`, so the icon never
 * showed in the message list.
 */
import { describe, expect, it } from 'vitest';
import { filterDownloadableAttachments, hasAttachments } from '../../src/utils/attachment-flags';

describe('hasAttachments', () => {
  it('reads the flag a synced message row carries', () => {
    expect(hasAttachments({ id: 'm1', has_attachment: true })).toBe(true);
    expect(hasAttachments({ id: 'm1', has_attachment: 1 })).toBe(true);
    expect(hasAttachments({ id: 'm1', has_attachment: '1' })).toBe(true);
    expect(hasAttachments({ id: 'm1', has_attachment: false })).toBe(false);
    expect(hasAttachments({ id: 'm1', has_attachment: 0 })).toBe(false);
  });

  it('reads the flag a conversation carries', () => {
    expect(hasAttachments({ id: 'c1', hasAttachment: true, messages: [] })).toBe(true);
    expect(hasAttachments({ id: 'c1', hasAttachment: false, messages: [] })).toBe(false);
  });

  it('finds an attachment in any message of a conversation', () => {
    const conv = { id: 'c1', messages: [{ id: 'm1' }, { id: 'm2', has_attachment: true }] };
    expect(hasAttachments(conv)).toBe(true);
  });

  it('leaves out a signature logo when the full list is known', () => {
    const logo = {
      contentId: 'logo@example.test',
      contentType: 'image/png',
      disposition: 'inline',
    };
    expect(hasAttachments({ id: 'm1', attachments: [logo] })).toBe(false);
    expect(hasAttachments({ id: 'm1', attachments: [logo, { filename: 'a.pdf' }] })).toBe(true);
    expect(filterDownloadableAttachments([logo, { filename: 'a.pdf' }])).toEqual([
      { filename: 'a.pdf' },
    ]);
  });

  it('lists an inline image under a message shown as plain text, which shows no image', () => {
    const logo = {
      contentId: 'logo@example.test',
      contentType: 'image/png',
      disposition: 'inline',
    };
    expect(filterDownloadableAttachments([logo], { plainText: true })).toEqual([logo]);
    expect(filterDownloadableAttachments([logo], { plainText: false })).toEqual([]);
  });
});

describe('PGP/MIME envelope parts', () => {
  const envelope = [
    { filename: 'PGP_MIME_version_identification', contentType: 'application/pgp-encrypted' },
    { filename: 'encrypted.asc', contentType: 'application/octet-stream' },
  ];

  it('are not counted as attachments', () => {
    expect(filterDownloadableAttachments(envelope)).toEqual([]);
    expect(hasAttachments({ attachments: envelope })).toBe(false);
  });

  it('leave a real attachment inside an encrypted message counted', () => {
    const real = { filename: 'invoice.pdf', contentType: 'application/pdf' };
    expect(filterDownloadableAttachments([...envelope, real])).toEqual([real]);
  });

  it('do not hide a user file that is named encrypted.asc but is not an octet-stream', () => {
    const doc = { filename: 'encrypted.asc', contentType: 'text/plain' };
    expect(filterDownloadableAttachments([doc])).toEqual([doc]);
  });
});
