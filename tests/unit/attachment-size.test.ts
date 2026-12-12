import { describe, expect, it } from 'vitest';
import {
  FORWARD_EMAIL_MESSAGE_LIMIT,
  attachmentSizeAdvice,
  encodedSize,
} from '../../src/utils/attachment-size';

const MB = 1024 * 1024;

describe('attachment size advice', () => {
  it('counts the third a file grows by when it is encoded', () => {
    expect(encodedSize(3 * MB)).toBe(4 * MB);
    expect(encodedSize(0)).toBe(0);
    expect(encodedSize(-5)).toBe(0);
  });

  it('says nothing for ordinary attachments', () => {
    expect(attachmentSizeAdvice(0)).toBeNull();
    expect(attachmentSizeAdvice(5 * MB)).toBeNull();
    // 18 MB of files is 24 MB in the message: still under 25.
    expect(attachmentSizeAdvice(18 * MB, FORWARD_EMAIL_MESSAGE_LIMIT)).toBeNull();
  });

  it('warns once the message passes what most servers accept', () => {
    // 19 MB of files is over 25 MB once encoded, though the files are not.
    const advice = attachmentSizeAdvice(19 * MB, FORWARD_EMAIL_MESSAGE_LIMIT);
    expect(advice?.level).toBe('large');
    expect(advice?.message).toContain('about 25 MB');
    expect(advice?.message).toContain('may not reach everyone');
  });

  it('says the sending server will refuse it once past its limit', () => {
    const advice = attachmentSizeAdvice(40 * MB, FORWARD_EMAIL_MESSAGE_LIMIT);
    expect(advice?.level).toBe('over');
    expect(advice?.message).toContain('about 53 MB');
    expect(advice?.message).toContain('50 MB your mail server accepts');
  });

  it('uses the limit of the server in use, when that is smaller', () => {
    const advice = attachmentSizeAdvice(9 * MB, 10 * MB);
    expect(advice?.level).toBe('over');
    expect(advice?.message).toContain('10 MB your mail server accepts');
  });

  it('only gives the general warning when the server limit is not known', () => {
    expect(attachmentSizeAdvice(40 * MB)?.level).toBe('large');
    expect(attachmentSizeAdvice(40 * MB, null)?.level).toBe('large');
  });
});
