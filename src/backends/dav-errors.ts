/** What to tell the user when a calendar (CalDAV) or contacts (CardDAV) server cannot be used. */

import { imapSignInErrorText } from './imap-errors';
import type { DavKind } from './dav-account';

const WORDS: Record<DavKind, { server: string; things: string; protocol: string }> = {
  calendar: { server: 'calendar server', things: 'calendars', protocol: 'CalDAV' },
  contacts: { server: 'contacts server', things: 'contacts', protocol: 'CardDAV' },
};

function text(kind: string, k: DavKind): string | null {
  const { server, things, protocol } = WORDS[k];
  switch (kind) {
    case 'auth':
      return `The ${server} did not accept that username and password. Some providers want an app password for ${things}.`;
    case 'tls':
      return `A secure connection to the ${server} could not be made. The address has to start with https://.`;
    case 'input':
      return 'Check the server address, username and password. The address has to start with https://.';
    case 'unsupported':
      return `No ${server} was found at that address. Try the exact ${protocol} address your provider gives.`;
    case 'forbidden':
      return `The ${server} refused this account.`;
    case 'conflict':
      return 'It was changed somewhere else first. Your change was not saved.';
    case 'quota':
      return `The ${server} has no room for this.`;
    default:
      return null;
  }
}

export function davErrorText(error: unknown, kind: DavKind = 'calendar'): string {
  const errorKind = (error as { kind?: unknown })?.kind;
  const known = typeof errorKind === 'string' ? text(errorKind, kind) : null;
  // Network, timeout, a server on the local network and the rest read the
  // same as for mail.
  return known ?? imapSignInErrorText(error);
}
