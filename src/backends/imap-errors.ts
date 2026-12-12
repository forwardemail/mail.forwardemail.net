/** What to tell the user when signing in to a custom mail server fails. */

import { mailText } from './mail-text';

/** The error kinds that have a message of their own (mail.errors in the locales). */
const KINDS = new Set([
  'auth',
  'tls',
  'timeout',
  'network',
  'dns',
  'refused',
  'closed',
  'local',
  'rate',
  'input',
  'unsupported',
  'denied',
  'rejected',
  'busy',
  'quota',
  'missing',
  'nofolder',
  'exists',
  'readonly',
  'nolabels',
  'server',
  'cert',
  'cert_changed',
  // The account's organisation must approve the app (oauth.rs).
  'admin',
  // A Microsoft 365 admin turned off sending from mail apps (smtp.rs).
  'smtp_off',
]);

export function imapSignInErrorText(error: unknown): string {
  const e = (error || {}) as { kind?: unknown; message?: unknown };
  const kind = typeof e.kind === 'string' ? e.kind : '';
  const detail = typeof e.message === 'string' ? e.message.trim() : '';
  if (!KINDS.has(kind)) return detail || mailText('errors.fallback');
  const lead = mailText(`errors.${kind}`);
  // The server's own words help with a wrong password or an odd TLS setup.
  // A certificate's own reason ("has expired", "self-signed") replaces the lead.
  if (kind === 'cert' && detail) return detail;
  return detail && ['auth', 'tls', 'rejected', 'busy', 'server', 'quota'].includes(kind)
    ? mailText('errors.withDetail', { lead, detail })
    : lead;
}
