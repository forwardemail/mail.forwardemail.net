/**
 * Advice about how large a message's attachments are, shown in the composer
 * before a server refuses the message.
 *
 * A file grows by a third when it is encoded for email, so the limits
 * people quote (25 MB at most providers) are reached by about 18 MB of
 * files.
 */

import { i18n } from './i18n';

const MB = 1024 * 1024;

/** What most providers accept for a whole message. */
export const COMMON_MESSAGE_LIMIT = 25 * MB;
/** What Forward Email accepts for a whole message. */
export const FORWARD_EMAIL_MESSAGE_LIMIT = 50 * MB;

/** The size the files take up inside the message. */
export const encodedSize = (bytes: number): number => Math.ceil((Math.max(0, bytes) * 4) / 3);

export interface SizeAdvice {
  /** `over`: the sending server will refuse it. `large`: some recipients' servers will. */
  level: 'large' | 'over';
  message: string;
}

const inMb = (bytes: number): string => {
  const value = bytes / MB;
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} MB`;
};

/**
 * @param bytes The files as they are on disk, added together.
 * @param sendLimit What the sending server accepts for a whole message, when known.
 */
export function attachmentSizeAdvice(bytes: number, sendLimit?: number | null): SizeAdvice | null {
  const size = encodedSize(Number(bytes) || 0);
  if (sendLimit && size > sendLimit) {
    return {
      level: 'over',
      message: i18n.t('ui.utils.attachmentSize.over', { size: inMb(size), limit: inMb(sendLimit) }),
    };
  }
  if (size > COMMON_MESSAGE_LIMIT) {
    return {
      level: 'large',
      message: i18n.t('ui.utils.attachmentSize.large', { size: inMb(size) }),
    };
  }
  return null;
}
