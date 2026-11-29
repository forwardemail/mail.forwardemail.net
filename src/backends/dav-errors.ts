/** What to tell the user when a calendar server (CalDAV) cannot be used. */

import { imapSignInErrorText } from './imap-errors';

const TEXT: Record<string, string> = {
  auth: 'The calendar server did not accept that username and password. Some providers want an app password for calendars.',
  tls: 'A secure connection to the calendar server could not be made. The address has to start with https://.',
  input: 'Check the server address, username and password. The address has to start with https://.',
  unsupported:
    'No calendar server was found at that address. Try the exact CalDAV address your provider gives.',
  forbidden: 'The calendar server refused this account.',
  conflict: 'It was changed somewhere else first. Your change was not saved.',
  quota: 'The calendar server has no room for this.',
};

export function davErrorText(error: unknown): string {
  const kind = (error as { kind?: unknown })?.kind;
  if (typeof kind === 'string' && TEXT[kind]) return TEXT[kind];
  // Network, timeout, a server on the local network and the rest read the
  // same as for mail.
  return imapSignInErrorText(error);
}
