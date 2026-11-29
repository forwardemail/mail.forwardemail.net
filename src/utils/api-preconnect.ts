import { config } from '../config';
import { anyForwardEmailAccount } from '../backends/imap-account';

/**
 * Warm up the connection to the Forward Email API, but only when it will be
 * used: on the sign-in page, or with a Forward Email account signed in.
 *
 * This used to be a static <link rel="preconnect"> in index.html, so every
 * launch opened a connection to Forward Email even when every account was on
 * the user's own mail server.
 */
export function preconnectApi(doc: Document = document): boolean {
  if (!anyForwardEmailAccount()) return false;
  let origin: string;
  try {
    origin = new URL(config.apiBase).origin;
  } catch {
    return false;
  }
  for (const rel of ['preconnect', 'dns-prefetch']) {
    if (doc.head.querySelector(`link[rel="${rel}"][href="${origin}"]`)) continue;
    const link = doc.createElement('link');
    link.rel = rel;
    link.href = origin;
    doc.head.appendChild(link);
  }
  return true;
}
