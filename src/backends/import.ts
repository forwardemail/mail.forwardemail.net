/**
 * Accounts set up in Thunderbird on this computer (src-tauri/src/mail/
 * import.rs): address, servers and usernames, never passwords. They fill the
 * sign-in form; nothing is saved until the user signs in.
 */

import { invokeEngine } from './engine-bridge';
import type { SuggestedServer } from './autoconfig';

export interface ImportedAccount {
  email: string;
  name: string | null;
  imap: SuggestedServer;
  smtp: SuggestedServer | null;
}

export async function importFromThunderbird(): Promise<ImportedAccount[]> {
  const found = await invokeEngine<ImportedAccount[]>('mail_import_thunderbird', {});
  return Array.isArray(found) ? found.filter((a) => a?.email && a.imap?.host) : [];
}
