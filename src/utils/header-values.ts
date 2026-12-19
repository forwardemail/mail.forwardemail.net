/**
 * The values of the header columns a user added to the table view
 * (message-columns.ts): any header field, such as X-Mailer or List-Id.
 *
 * A message list does not carry every header, so they are fetched for the
 * rows of the list: from the Forward Email API, the list again with
 * `header_fields` (headers it parsed when it stored the message, so cheap);
 * otherwise, and offline, from the message's source where this device has
 * saved it. Kept in memory, per account and message.
 */
import { writable } from 'svelte/store';
import { getMailBackend } from '../backends';
import { db } from './db';
import { headerValue } from './mail-archive';

type Values = Record<string, string>;

const values = new Map<string, Values>();
const asked = new Set<string>();

/** Bumped when values come in, so the rows showing them redraw. */
export const headerValuesVersion = writable(0);

const key = (account: string, id: unknown) => `${account}\n${String(id)}`;

/**
 * A message's value for a header, or '' while unknown. `version` is
 * headerValuesVersion's value, passed so markup reading it redraws.
 */
export function headerValueOf(
  account: string,
  id: unknown,
  name: string,
  version?: number,
): string {
  void version;
  const found = values.get(key(account, id));
  // (its own fields only: "constructor" is a header name like any other)
  return found && Object.hasOwn(found, name) ? found[name] : '';
}

const PAGE = 50;
// Rows asked for in one go; a longer list is worked through in turns.
const BATCH = 200;
// The list the last call was for: a turn for an earlier one stops.
let latest = '';

/**
 * Fetch the named headers for the messages given (the list, in its order),
 * once each. `folder` is the folder they are listed from.
 */
export async function loadHeaderValues(
  account: string,
  folder: string,
  ids: Array<string | number>,
  names: string[],
): Promise<void> {
  if (!names.length || !ids.length) return;
  const wanted = names.join(',');
  const list = `${account}\n${folder}\n${wanted}`;
  latest = list;
  const askedKey = (id: unknown) => `${key(account, id)}\n${wanted}`;
  const first = ids.findIndex((id) => !asked.has(askedKey(id)));
  if (first < 0) return;
  const missing = ids
    .slice(first)
    .filter((id) => !asked.has(askedKey(id)))
    .slice(0, BATCH);
  for (const id of missing) asked.add(askedKey(id));
  const missingSet = new Set(missing.map(String));
  let changed = false;
  let refused = false;

  const backend = getMailBackend(account);
  if (backend && typeof backend.headerFields === 'function') {
    // IMAP: the server is asked for those fields of those messages.
    try {
      const found = await backend.headerFields(missing, names);
      for (const [id, header] of found) {
        missingSet.delete(id);
        const fields: Values = {};
        for (const name of names) {
          const value = headerValue(header, name);
          if (value) fields[name] = value;
        }
        values.set(key(account, id), fields);
        changed = true;
      }
    } catch {
      refused = true; // offline, or an engine from before this: what is saved here, below
    }
  } else if (backend && backend.kind !== 'imap' && folder) {
    // The list again from the page the first of them is on (not from the
    // top: far down a long list that was a request for every page above),
    // until every one is found.
    const from = Math.floor(first / PAGE) + 1;
    const pages = Math.ceil(missing.length / PAGE) + 1;
    for (let page = from; page < from + pages && missingSet.size; page++) {
      try {
        const answer = await backend.requestMessageList({
          folder,
          page,
          limit: PAGE,
          lightweight: true,
          raw: false,
          attachments: false,
          header_fields: wanted,
        });
        const rows = (Array.isArray(answer) ? answer : answer?.Result || []) as Array<{
          id?: unknown;
          header_fields?: Values;
        }>;
        for (const row of rows) {
          if (!missingSet.has(String(row.id))) continue;
          missingSet.delete(String(row.id));
          values.set(key(account, row.id), { ...row.header_fields });
          changed = true;
        }
        if (rows.length < PAGE) break;
      } catch {
        refused = true;
        break; // offline or refused: what is saved here, below
      }
    }
  }

  // What this device has the source of.
  for (const id of missingSet) {
    try {
      const body = (await db.messageBodies.get([account, String(id)])) as
        { raw?: string } | undefined;
      if (!body?.raw) continue;
      const found: Values = {};
      for (const name of names) {
        const value = headerValue(body.raw, name);
        if (value) found[name] = value;
      }
      values.set(key(account, id), found);
      changed = true;
    } catch {
      // not saved here
    }
  }
  if (changed) headerValuesVersion.update((n) => n + 1);
  // Not answered (offline, say): asked again when the list next changes.
  if (refused) {
    for (const id of missingSet) if (!values.has(key(account, id))) asked.delete(askedKey(id));
    return;
  }
  // The rest of a long list, while it is still the one on screen.
  if (latest === list && ids.slice(first).some((id) => !asked.has(askedKey(id)))) {
    await loadHeaderValues(account, folder, ids, names);
  }
}

/** Forget what was fetched (sign-out, account removed). */
export function clearHeaderValues(): void {
  values.clear();
  asked.clear();
  headerValuesVersion.update((n) => n + 1);
}
