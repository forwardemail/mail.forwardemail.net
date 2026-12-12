/** What to tell the user when a calendar (CalDAV) or contacts (CardDAV) server cannot be used. */

import { imapSignInErrorText } from './imap-errors';
import { mailText } from './mail-text';
import type { DavKind } from './dav-account';

const OWN_TEXT = new Set([
  'auth',
  'tls',
  'input',
  'unsupported',
  'forbidden',
  'conflict',
  'quota',
  'readonly',
  'moved',
]);
const PROTOCOL: Record<DavKind, string> = { calendar: 'CalDAV', contacts: 'CardDAV' };

function text(kind: string, k: DavKind): string | null {
  if (!OWN_TEXT.has(kind)) return null;
  return mailText(`dav.${kind}`, {
    server: mailText(`dav.words.${k}.server`),
    things: mailText(`dav.words.${k}.things`),
    protocol: PROTOCOL[k],
  });
}

export function davErrorText(error: unknown, kind: DavKind = 'calendar'): string {
  const errorKind = (error as { kind?: unknown })?.kind;
  const known = typeof errorKind === 'string' ? text(errorKind, kind) : null;
  // Network, timeout, a server on the local network and the rest read the
  // same as for mail.
  return known ?? imapSignInErrorText(error);
}
