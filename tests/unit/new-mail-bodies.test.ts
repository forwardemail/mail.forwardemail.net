import { describe, expect, it } from 'vitest';
import {
  NEW_MAIL_BODY_LIMIT,
  mergeNewMailIds,
  warmsNewMail,
} from '../../src/utils/new-mail-bodies';

describe('warmsNewMail', () => {
  const folders = [
    { path: 'INBOX', specialUse: '\\Inbox' },
    { path: 'Bulk Mail', specialUse: '\\Junk' },
    { path: 'Gelöscht', specialUse: '\\Trash' },
    { path: 'Clients/Acme' },
  ];

  it('takes the inbox and folders of the user’s own', () => {
    expect(warmsNewMail('INBOX', folders)).toBe(true);
    expect(warmsNewMail('Clients/Acme', folders)).toBe(true);
  });

  it('leaves spam and trash by their role, whatever they are called', () => {
    expect(warmsNewMail('Bulk Mail', folders)).toBe(false);
    expect(warmsNewMail('Gelöscht', folders)).toBe(false);
  });

  it('leaves them by name when the server gives no role, nested ones too', () => {
    expect(warmsNewMail('Spam', [])).toBe(false);
    expect(warmsNewMail('INBOX.Junk', [])).toBe(false);
    expect(warmsNewMail('[Gmail]/Sent Mail', [])).toBe(false);
    expect(warmsNewMail('Deleted Items', [])).toBe(false);
  });

  it('does not take a folder only because a skipped name is part of its name', () => {
    expect(warmsNewMail('Spam reports from customers', [])).toBe(true);
  });
});

describe('mergeNewMailIds', () => {
  it('puts the newest first and drops repeats', () => {
    expect(mergeNewMailIds(['b', 'a'], ['c', 'b'])).toEqual(['c', 'b', 'a']);
  });

  it('keeps no more than the limit, dropping the oldest', () => {
    const waiting = Array.from({ length: NEW_MAIL_BODY_LIMIT }, (_, i) => `old${i}`);
    const merged = mergeNewMailIds(waiting, ['new1', 'new2']);
    expect(merged).toHaveLength(NEW_MAIL_BODY_LIMIT);
    expect(merged.slice(0, 2)).toEqual(['new1', 'new2']);
    expect(merged).not.toContain(`old${NEW_MAIL_BODY_LIMIT - 1}`);
  });
});
