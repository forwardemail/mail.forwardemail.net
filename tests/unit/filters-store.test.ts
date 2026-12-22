/**
 * The filters store owns exactly one Sieve script and must never rewrite one it
 * did not author — a script from the main site's editor or a ManageSieve client
 * holds rules this builder cannot reproduce, so overwriting it would silently
 * delete working mail rules.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const hoisted = vi.hoisted(() => ({
  remoteRequest: vi.fn(),
  // Set to stand in for the signed-in account; otherwise storage answers.
  email: null as string | null,
  accounts: [] as unknown[],
}));

vi.mock('../../src/utils/storage', async (original) => {
  const actual = (await original()) as { Local: { get(key: string): unknown } };
  return {
    ...actual,
    Local: {
      ...actual.Local,
      get: (key: string) =>
        key === 'email' && hoisted.email ? hoisted.email : actual.Local.get(key),
    },
    Accounts: { getAll: () => hoisted.accounts },
  };
});

vi.mock('../../src/utils/remote', () => ({
  Remote: { request: (...a: unknown[]) => hoisted.remoteRequest(...a) },
}));

const {
  loadFilters,
  saveFilters,
  deleteAllFilters,
  resetFilters,
  filterRules,
  filtersActive,
  filtersBlocked,
  filtersError,
  foreignScripts,
  managedScriptUnreadable,
} = await import('../../src/stores/filtersStore');
const { createRule, rulesToSieve, MANAGED_SCRIPT_NAME } =
  await import('../../src/utils/sieve-rules');

const { setMailEngineForTests } = await import('../../src/backends/imap-engine');

const managedRule = createRule({
  name: 'Newsletters',
  conditions: [{ field: 'from', op: 'contains', value: 'news@example.com' }],
  actions: { fileinto: 'Newsletters' },
});

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.remoteRequest.mockReset();
  hoisted.email = null;
  hoisted.accounts = [];
  setMailEngineForTests(null);
  resetFilters();
});

describe('an account on a custom mail server', () => {
  const ADA = 'ada@example.org';
  /** The filter service of Ada's server: scripts by name, one of them running. */
  let scripts: Map<string, string>;
  let running: string | null;
  let calls: Array<[string, Record<string, unknown>]>;
  let down: { kind: string; message: string } | null;
  /** What the server says it can do: Dovecot Pigeonhole's own list. */
  let extensions: string[];

  beforeEach(() => {
    hoisted.email = ADA;
    extensions = (
      'fileinto reject envelope encoded-character vacation subaddress ' +
      'comparator-i;ascii-numeric relational regex imap4flags copy include variables ' +
      'body enotify environment mailbox date index ihave duplicate mime foreverypart extracttext'
    ).split(' ');
    hoisted.accounts = [
      {
        email: ADA,
        kind: 'imap',
        imap: {
          host: 'mail.example.org',
          port: 993,
          security: 'tls',
          username: ADA,
          password: 'pw',
        },
      },
    ];
    scripts = new Map();
    running = null;
    calls = [];
    down = null;
    setMailEngineForTests(async (cmd, args = {}) => {
      if (cmd === 'mail_open') return 'h-ada';
      calls.push([cmd, args]);
      if (down) throw down;
      const name = String(args.name);
      switch (cmd) {
        // Folders as this server names them: under INBOX, parted by dots.
        case 'imap_folders':
          return [
            { path: 'INBOX', delimiter: '.', selectable: true },
            { path: 'INBOX.Newsletters', delimiter: '.', selectable: true },
            { path: 'INBOX.Sent', delimiter: '.', selectable: true, specialUse: 'sent' },
          ];
        case 'sieve_list':
          return {
            scripts: [...scripts.keys()].map((n) => ({ name: n, active: n === running })),
            extensions,
          };
        case 'sieve_read':
          return scripts.get(name);
        case 'sieve_save':
          if (args.activate && running && running !== name) {
            throw {
              kind: 'conflict',
              message: `Another filter script is running on this server: ${running}`,
            };
          }
          scripts.set(name, String(args.content));
          if (args.activate) running = name;
          return null;
        case 'sieve_delete':
          scripts.delete(name);
          if (running === name) running = null;
          return null;
        default:
          throw { kind: 'input', message: `unexpected ${cmd}` };
      }
    });
    resetFilters();
  });

  it('keeps its filters on its own server and asks nothing of Forward Email', async () => {
    await loadFilters();
    expect(get(filterRules)).toEqual([]);

    expect(await saveFilters([managedRule])).toBe(true);

    const stored = scripts.get(MANAGED_SCRIPT_NAME)!;
    // The folder by the server's own name, or the mail would be filed
    // into a folder that is not there.
    expect(stored).toContain('fileinto :create "INBOX.Newsletters";');
    expect(running).toBe(MANAGED_SCRIPT_NAME);
    // The builder still shows the folder as the app names it.
    expect(get(filterRules)).toEqual([managedRule]);
    expect(get(filtersActive)).toBe(true);
    expect(hoisted.remoteRequest).not.toHaveBeenCalled();
  });

  it('writes a forwarding rule the way a standard Sieve server takes it', async () => {
    const forward = createRule({
      name: 'Invoices',
      conditions: [{ field: 'subject', op: 'contains', value: 'invoice' }],
      actions: { redirect: 'books@example.org', fileinto: 'Clients/Acme' },
    });
    await loadFilters();
    expect(await saveFilters([forward])).toBe(true);
    const stored = scripts.get(MANAGED_SCRIPT_NAME)!;
    // redirect is part of Sieve itself. Dovecot refuses a script that asks
    // for it as an extension.
    expect(stored).toContain('require ["copy", "fileinto", "mailbox"];');
    expect(stored).toContain('redirect :copy "books@example.org";');
    // A folder that is not on the server yet goes where its folders go.
    expect(stored).toContain('fileinto :create "INBOX.Clients.Acme";');
  });

  it('files without :create on a server that lacks the "mailbox" extension', async () => {
    // A server that refuses a script asking for an extension it lacks would
    // refuse every folder filter, though plain fileinto works there.
    extensions = ['FILEINTO', 'IMAP4FLAGS', 'COPY', 'VACATION'];
    await loadFilters();
    expect(await saveFilters([managedRule])).toBe(true);
    const stored = scripts.get(MANAGED_SCRIPT_NAME)!;
    expect(stored).toContain('fileinto "INBOX.Newsletters";');
    expect(stored).not.toContain('mailbox');
    expect(stored).toContain('require ["fileinto"];');
  });

  it('reads back filters saved from another device', async () => {
    scripts.set(MANAGED_SCRIPT_NAME, rulesToSieve([managedRule]));
    running = MANAGED_SCRIPT_NAME;
    await loadFilters();
    expect(get(filterRules)).toEqual([managedRule]);
    expect(get(filtersActive)).toBe(true);
  });

  it('does not stop a script another app has running', async () => {
    scripts.set('roundcube', 'require ["vacation"];\nvacation "Away until Monday";\n');
    running = 'roundcube';
    await loadFilters();
    expect(get(foreignScripts).map((s) => [s.name, s.is_active])).toEqual([['roundcube', true]]);

    expect(await saveFilters([managedRule])).toBe(false);

    expect(running).toBe('roundcube');
    expect(scripts.has(MANAGED_SCRIPT_NAME)).toBe(false);
    expect(get(filtersError)).toMatch(/roundcube.*one script at a time/s);
    // The builder stays usable; this is not "filters do not exist here".
    expect(get(filtersBlocked)).toBe('');
  });

  it('does not save over filters changed elsewhere since they were read', async () => {
    scripts.set(MANAGED_SCRIPT_NAME, rulesToSieve([managedRule]));
    running = MANAGED_SCRIPT_NAME;
    await loadFilters();
    const other = createRule({
      name: 'Receipts',
      conditions: [{ field: 'subject', op: 'contains', value: 'receipt' }],
      actions: { fileinto: 'Receipts' },
    });
    scripts.set(MANAGED_SCRIPT_NAME, rulesToSieve([managedRule, other]));

    expect(await saveFilters([])).toBe(false);

    expect(scripts.get(MANAGED_SCRIPT_NAME)).toBe(rulesToSieve([managedRule, other]));
    expect(calls.filter(([cmd]) => cmd === 'sieve_save')).toEqual([]);
  });

  it('removes the script, and only its own, when every filter is deleted', async () => {
    scripts.set('roundcube', 'keep;');
    scripts.set(MANAGED_SCRIPT_NAME, rulesToSieve([managedRule]));
    running = MANAGED_SCRIPT_NAME;
    await loadFilters();

    expect(await deleteAllFilters()).toBe(true);

    expect([...scripts.keys()]).toEqual(['roundcube']);
    expect(get(filterRules)).toEqual([]);
  });

  it('says so when the server has no filter service', async () => {
    down = { kind: 'network', message: 'Connection refused (os error 61)' };
    await loadFilters();
    expect(get(filtersBlocked)).toBe('nosieve');
    expect(get(filtersError)).toBe('');
  });

  it('says a sender cannot be blocked there, after asking the server once', async () => {
    down = { kind: 'refused', message: 'Connection refused (os error 61)' };
    const { blockSender } = await import('../../src/stores/filtersStore');
    const { i18n } = await import('../../src/utils/i18n');
    expect(await blockSender('spam@example.com', 'Junk')).toEqual({
      ok: false,
      message: i18n.t('ui.cards.filters.noSieve'),
    });
    expect(calls.filter(([cmd]) => cmd === 'sieve_list')).toHaveLength(1);
  });

  it('shows what the server says is wrong with a script it will not take', async () => {
    await loadFilters();
    const refuse = { kind: 'input', message: "line 1: unknown Sieve capability `imap4flags'." };
    down = null;
    const engine = async (cmd: string) => {
      if (cmd === 'mail_open') return 'h-ada';
      if (cmd === 'sieve_list') return { scripts: [], extensions: ['fileinto'] };
      throw refuse;
    };
    setMailEngineForTests(engine);
    expect(await saveFilters([managedRule])).toBe(false);
    expect(get(filtersError)).toContain('unknown Sieve capability');
    expect(get(filtersBlocked)).toBe('');
  });
});

describe('loadFilters', () => {
  it('reads rules back out of the managed script', async () => {
    hoisted.remoteRequest
      .mockResolvedValueOnce([{ id: 's1', name: MANAGED_SCRIPT_NAME, is_active: true }])
      .mockResolvedValueOnce({ content: rulesToSieve([managedRule]) });

    await loadFilters();

    expect(get(filterRules)).toEqual([managedRule]);
    expect(get(filtersActive)).toBe(true);
    expect(get(managedScriptUnreadable)).toBe(false);
  });

  it('lists other scripts separately instead of adopting them', async () => {
    hoisted.remoteRequest.mockResolvedValueOnce([
      { id: 's9', name: 'my-own-sieve', is_active: true },
    ]);

    await loadFilters();

    expect(get(foreignScripts).map((s) => s.name)).toEqual(['my-own-sieve']);
    expect(get(filterRules)).toEqual([]);
    // Only the list call — no attempt to read a script we do not own.
    expect(hoisted.remoteRequest).toHaveBeenCalledTimes(1);
  });

  it('refuses to show or overwrite a managed script that was hand-edited', async () => {
    hoisted.remoteRequest
      .mockResolvedValueOnce([{ id: 's1', name: MANAGED_SCRIPT_NAME, is_active: true }])
      .mockResolvedValueOnce({ content: 'require ["fileinto"];\nif true { fileinto "X"; }' });

    await loadFilters();

    expect(get(managedScriptUnreadable)).toBe(true);
    expect(get(filterRules)).toEqual([]);

    const ok = await saveFilters([managedRule]);
    expect(ok).toBe(false);
    expect(get(filtersError)).toMatch(/edited outside the app/i);
    // The save must not have been attempted.
    expect(hoisted.remoteRequest).toHaveBeenCalledTimes(2);
  });

  it('reports the IMAP precondition as a blocked reason, not a raw error', async () => {
    hoisted.remoteRequest.mockRejectedValueOnce(
      new Error('IMAP must be enabled to use Sieve scripts.'),
    );

    await loadFilters();

    expect(get(filtersBlocked)).toBe('imap');
    expect(get(filtersError)).toBe('');
  });

  it('reports the catch-all precondition as a blocked reason', async () => {
    hoisted.remoteRequest.mockRejectedValueOnce(
      new Error('Sieve scripts are not allowed for catch-all or wildcard aliases.'),
    );

    await loadFilters();

    expect(get(filtersBlocked)).toBe('catchall');
  });

  it('surfaces an unexpected failure as an error rather than swallowing it', async () => {
    hoisted.remoteRequest.mockRejectedValueOnce(new Error('503 upstream down'));

    await loadFilters();

    expect(get(filtersBlocked)).toBe('');
    expect(get(filtersError)).toMatch(/503/);
  });
});

/**
 * A minimal /v1/sieve-scripts server: one list, scripts by id. The store reads
 * back after every write, so a fixed sequence of mocked responses would encode
 * the call order rather than the behaviour.
 */
function fakeServer(initial: { id: string; name: string; content: string }[] = []) {
  const scripts = new Map(initial.map((x) => [x.id, { ...x, is_active: true }]));
  let nextId = 1;
  const calls: { action: string; auth?: string }[] = [];
  hoisted.remoteRequest.mockImplementation(
    async (action: string, payload: Record<string, unknown>, opts: Record<string, unknown>) => {
      calls.push({ action, auth: opts?.authHeader as string | undefined });
      const id = decodeURIComponent(
        String(opts?.pathOverride || '')
          .split('/')
          .pop() || '',
      );
      switch (action) {
        case 'SieveScripts':
          return [...scripts.values()].map(({ content: _c, ...rest }) => rest);
        case 'SieveScript':
          return scripts.get(id);
        case 'SieveScriptCreate': {
          const created = {
            id: `new${nextId++}`,
            name: String(payload.name),
            content: String(payload.content),
            is_active: true,
          };
          scripts.set(created.id, created);
          return created;
        }
        case 'SieveScriptUpdate': {
          const cur = scripts.get(id);
          if (!cur) throw Object.assign(new Error('Not found'), { status: 404 });
          cur.content = String(payload.content);
          return cur;
        }
        case 'SieveScriptDelete':
          scripts.delete(id);
          return {};
        default:
          throw new Error(`unexpected ${action}`);
      }
    },
  );
  return { scripts, calls };
}

describe('saveFilters', () => {
  it('creates the script on first save and activates it in the same call', async () => {
    const server = fakeServer();
    await loadFilters();

    const ok = await saveFilters([managedRule]);

    expect(ok).toBe(true);
    const create = hoisted.remoteRequest.mock.calls.find(([a]) => a === 'SieveScriptCreate')!;
    // An inactive script looks saved but filters nothing.
    expect(create[1]).toMatchObject({ name: MANAGED_SCRIPT_NAME, activate: true });
    expect((create[1] as { content: string }).content).toContain('fileinto :create "Newsletters";');
    expect(create[2]).toMatchObject({ method: 'POST' });
    expect([...server.scripts.values()]).toHaveLength(1);
    expect(get(filtersActive)).toBe(true);
    expect(get(filterRules)).toEqual([managedRule]);
  });

  it('updates in place once the script exists, keeping one script per account', async () => {
    const server = fakeServer([
      { id: 's1', name: MANAGED_SCRIPT_NAME, content: rulesToSieve([managedRule]) },
    ]);
    await loadFilters();

    expect(await saveFilters([])).toBe(true);

    const update = hoisted.remoteRequest.mock.calls.find(([a]) => a === 'SieveScriptUpdate')!;
    expect(update[2]).toMatchObject({ method: 'PUT', pathOverride: '/v1/sieve-scripts/s1' });
    expect([...server.scripts.keys()]).toEqual(['s1']);
  });

  it('shows what the server stored after saving, not what was sent', async () => {
    const server = fakeServer([
      { id: 's1', name: MANAGED_SCRIPT_NAME, content: rulesToSieve([managedRule]) },
    ]);
    await loadFilters();
    const renamed = { ...managedRule, name: 'Renamed' };

    await saveFilters([renamed]);

    // The last calls are the read-back of the script just written.
    expect(server.calls.slice(-2).map((c) => c.action)).toEqual(['SieveScripts', 'SieveScript']);
    expect(get(filterRules)).toEqual([renamed]);
  });

  it('refuses to overwrite filters changed elsewhere since they were loaded', async () => {
    const server = fakeServer([
      { id: 's1', name: MANAGED_SCRIPT_NAME, content: rulesToSieve([managedRule]) },
    ]);
    await loadFilters();
    // Another device saves a different rule set meanwhile.
    const theirs = createRule({
      name: 'From another device',
      conditions: [{ field: 'subject', op: 'contains', value: 'invoice' }],
      actions: { label: 'billing' },
    });
    server.scripts.get('s1')!.content = rulesToSieve([theirs]);

    const ok = await saveFilters([]);

    expect(ok).toBe(false);
    expect(hoisted.remoteRequest.mock.calls.some(([a]) => a === 'SieveScriptUpdate')).toBe(false);
    // Reloaded, so the screen now mirrors the server.
    expect(get(filterRules)).toEqual([theirs]);
    expect(get(filtersError)).toMatch(/changed on another device/i);
  });

  it('does not recreate a script that was deleted elsewhere', async () => {
    const server = fakeServer([
      { id: 's1', name: MANAGED_SCRIPT_NAME, content: rulesToSieve([managedRule]) },
    ]);
    await loadFilters();
    server.scripts.delete('s1');

    expect(await saveFilters([managedRule])).toBe(false);
    expect(server.scripts.size).toBe(0);
    expect(get(filterRules)).toEqual([]);
  });

  it('keeps the previous rules in the store when the save fails', async () => {
    hoisted.remoteRequest
      .mockResolvedValueOnce([{ id: 's1', name: MANAGED_SCRIPT_NAME, is_active: true }])
      .mockResolvedValueOnce({ content: rulesToSieve([managedRule]) });
    await loadFilters();
    hoisted.remoteRequest
      // the pre-save check finds the script unchanged
      .mockResolvedValueOnce([{ id: 's1', name: MANAGED_SCRIPT_NAME, is_active: true }])
      .mockResolvedValueOnce({ content: rulesToSieve([managedRule]) })
      .mockRejectedValueOnce(new Error('nope'));

    const ok = await saveFilters([]);

    expect(ok).toBe(false);
    // A failed save that cleared the list would look like the rules were lost.
    expect(get(filterRules)).toEqual([managedRule]);
  });
});

describe('account binding', () => {
  it('drops a load that finished after the account was reset', async () => {
    let release: (v: unknown) => void = () => {};
    hoisted.remoteRequest.mockImplementationOnce(
      () => new Promise((resolve) => (release = resolve)),
    );
    const pending = loadFilters();
    // Account switch: storage now names another account, and the switch resets.
    localStorage.setItem('webmail_email', 'other@example.com');
    resetFilters();
    release([{ id: 's1', name: MANAGED_SCRIPT_NAME, is_active: true }]);
    await pending;

    expect(get(filterRules)).toEqual([]);
    expect(hoisted.remoteRequest).toHaveBeenCalledTimes(1);
    localStorage.removeItem('webmail_email');
  });

  it("keeps the new account's filters when the switch resets after they loaded", async () => {
    localStorage.setItem('webmail_email', 'new@example.com');
    fakeServer([{ id: 's1', name: MANAGED_SCRIPT_NAME, content: rulesToSieve([managedRule]) }]);
    await loadFilters();

    // switchAccount calls resetFilters after an await, by which time the view
    // has already loaded the new account.
    resetFilters();

    expect(get(filterRules)).toEqual([managedRule]);
    localStorage.removeItem('webmail_email');
  });
});

describe('deleteAllFilters', () => {
  it('deletes the script and clears state', async () => {
    const server = fakeServer([
      { id: 's1', name: MANAGED_SCRIPT_NAME, content: rulesToSieve([managedRule]) },
    ]);
    await loadFilters();

    const ok = await deleteAllFilters();

    expect(ok).toBe(true);
    expect(server.scripts.size).toBe(0);
    expect(get(filterRules)).toEqual([]);
    expect(get(filtersActive)).toBe(false);
    const del = hoisted.remoteRequest.mock.calls.find(([a]) => a === 'SieveScriptDelete')!;
    expect(del[2]).toMatchObject({ method: 'DELETE' });
  });

  it('does not delete filters changed elsewhere since they were loaded', async () => {
    const server = fakeServer([
      { id: 's1', name: MANAGED_SCRIPT_NAME, content: rulesToSieve([managedRule]) },
    ]);
    await loadFilters();
    server.scripts.get('s1')!.content = rulesToSieve([{ ...managedRule, name: 'Edited' }]);

    expect(await deleteAllFilters()).toBe(false);
    expect(server.scripts.size).toBe(1);
  });

  it('is a no-op when no script was ever created', async () => {
    hoisted.remoteRequest.mockResolvedValueOnce([]);
    await loadFilters();
    hoisted.remoteRequest.mockClear();

    expect(await deleteAllFilters()).toBe(true);
    expect(hoisted.remoteRequest).not.toHaveBeenCalled();
  });
});

const { Local } = await import('../../src/utils/storage');
const { applyFilterToExisting, existingFilterUnsupportedReason } =
  await import('../../src/stores/filtersStore');
const { resetLightweightSupportForTests } = await import('../../src/utils/api-capabilities');

describe('applyFilterToExisting', () => {
  const row = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    subject: `Message ${id}`,
    from: [{ name: 'Alice', address: 'alice@example.com' }],
    to: [{ address: 'me@example.com' }],
    flags: [],
    labels: [],
    ...extra,
  });

  const fakeActions = () => ({
    markRead: vi.fn(async () => {}),
    star: vi.fn(async () => {}),
    addLabel: vi.fn(async () => {}),
    move: vi.fn(async () => {}),
  });

  /** Serves `rows` as Inbox pages and records each list request's params. */
  const serveInbox = (rows: Record<string, unknown>[]) => {
    const calls: Record<string, unknown>[] = [];
    hoisted.remoteRequest.mockImplementation(
      async (_name: string, params: Record<string, unknown>) => {
        calls.push(params);
        const page = Number(params.page) || 1;
        const limit = Number(params.limit) || 100;
        return rows.slice((page - 1) * limit, page * limit);
      },
    );
    return calls;
  };

  beforeEach(() => {
    Local.set('email', 'me@example.com');
    Local.set('alias_auth', 'me@example.com:correct-horse');
    resetLightweightSupportForTests();
  });

  it('scans only the Inbox', async () => {
    const calls = serveInbox([row('1')]);
    const rule = createRule({
      conditions: [{ field: 'from', op: 'contains', value: 'alice' }],
      actions: { star: true },
    });
    await applyFilterToExisting(rule, { account: 'me@example.com', actions: fakeActions() });
    expect(calls.length).toBeGreaterThan(0);
    for (const params of calls) expect(params.folder).toBe('INBOX');
  });

  it('matches "is exactly" on the bare address, not the display string', async () => {
    serveInbox([
      row('1'),
      row('2', { from: [{ name: 'Bob', address: 'bob@example.com' }] }),
      row('3', { from: 'Alice Smith <ALICE@example.com>' }),
    ]);
    const actions = fakeActions();
    const rule = createRule({
      conditions: [{ field: 'from', op: 'is', value: 'alice@example.com' }],
      actions: { star: true },
    });
    const result = await applyFilterToExisting(rule, { account: 'me@example.com', actions });
    expect(result).toMatchObject({ matched: 2, cancelled: false });
    expect(actions.star.mock.calls.map(([m]) => (m as { id: string }).id).sort()).toEqual([
      '1',
      '3',
    ]);
  });

  it('only sets state: read and starred messages are not toggled back', async () => {
    serveInbox([
      row('1', { flags: ['\\Seen', '\\Flagged'], labels: ['work'] }),
      row('2', { flags: [] }),
    ]);
    const actions = fakeActions();
    const rule = createRule({
      conditions: [{ field: 'from', op: 'contains', value: 'alice' }],
      actions: { markRead: true, star: true, label: 'Work' },
    });
    await applyFilterToExisting(rule, { account: 'me@example.com', actions });
    expect(actions.markRead.mock.calls.map(([m]) => (m as { id: string }).id)).toEqual(['2']);
    expect(actions.star.mock.calls.map(([m]) => (m as { id: string }).id)).toEqual(['2']);
    // Labels go through contextLabel's "add", which leaves an existing label alone.
    expect(actions.addLabel).toHaveBeenCalledWith(expect.objectContaining({ id: '2' }), 'work');
  });

  it('moves through the mailbox action after scanning, with the new flags', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => row(String(i + 1)));
    serveInbox(rows);
    const actions = fakeActions();
    const progress: unknown[] = [];
    const rule = createRule({
      conditions: [{ field: 'to', op: 'is', value: 'me@example.com' }],
      actions: { markRead: true, fileinto: 'Archive' },
    });
    const result = await applyFilterToExisting(rule, {
      account: 'me@example.com',
      actions,
      onProgress: (p) => progress.push(p),
    });
    expect(result).toMatchObject({ scanned: 150, matched: 150, updated: 150 });
    const moved = actions.move.mock.calls.flatMap(([list]) => list as { is_unread: boolean }[]);
    expect(moved).toHaveLength(150);
    expect(moved.every((m) => m.is_unread === false)).toBe(true);
    expect(actions.move.mock.calls.every(([, folder]) => folder === 'Archive')).toBe(true);
    expect(progress[0]).toMatchObject({ scanned: 100, matched: 100, updated: 0 });
    expect(progress.at(-1)).toMatchObject({ updated: 150 });
  });

  it('stops when cancelled and keeps what was already changed', async () => {
    serveInbox(Array.from({ length: 20 }, (_, i) => row(String(i + 1))));
    const controller = new AbortController();
    const actions = fakeActions();
    // Cancelled while the second batch of four is being changed
    actions.star.mockImplementation(async () => {
      if (actions.star.mock.calls.length === 5) controller.abort();
    });
    const rule = createRule({
      conditions: [{ field: 'from', op: 'contains', value: 'alice' }],
      actions: { star: true },
    });
    const result = await applyFilterToExisting(rule, {
      account: 'me@example.com',
      actions,
      signal: controller.signal,
    });
    expect(result.cancelled).toBe(true);
    expect(result.updated).toBe(4);
    expect(actions.star.mock.calls.length).toBeLessThan(20);
  });

  it('stops when the account is switched mid-run', async () => {
    serveInbox(Array.from({ length: 12 }, (_, i) => row(String(i + 1))));
    const actions = fakeActions();
    actions.star.mockImplementation(async () => {
      Local.set('email', 'other@example.com');
    });
    const rule = createRule({
      conditions: [{ field: 'from', op: 'contains', value: 'alice' }],
      actions: { star: true },
    });
    const result = await applyFilterToExisting(rule, { account: 'me@example.com', actions });
    expect(result.error).toMatch(/switched accounts/);
    expect(actions.star.mock.calls.length).toBeLessThan(12);
  });

  it('counts only messages it changed, and skips a filter that is off', async () => {
    serveInbox([row('1', { flags: ['\\Flagged'] }), row('2')]);
    const rule = createRule({
      conditions: [{ field: 'from', op: 'contains', value: 'alice' }],
      actions: { star: true },
    });
    const result = await applyFilterToExisting(rule, {
      account: 'me@example.com',
      actions: fakeActions(),
    });
    expect(result).toMatchObject({ matched: 2, updated: 1 });
    expect(existingFilterUnsupportedReason({ ...rule, enabled: false })).toMatch(/Turn this/);
  });

  it('refuses to run for an account that is not the active one', async () => {
    serveInbox([row('1')]);
    const actions = fakeActions();
    const rule = createRule({
      conditions: [{ field: 'from', op: 'contains', value: 'alice' }],
      actions: { star: true },
    });
    const result = await applyFilterToExisting(rule, { account: 'other@example.com', actions });
    expect(result.error).toBeTruthy();
    expect(hoisted.remoteRequest).not.toHaveBeenCalled();
    expect(actions.star).not.toHaveBeenCalled();
  });

  it('explains the rules it cannot apply to existing mail', () => {
    const base = { conditions: [{ field: 'from' as const, op: 'contains' as const, value: 'a' }] };
    expect(
      existingFilterUnsupportedReason(createRule({ ...base, actions: { delete: true } })),
    ).toMatch(/new mail only/);
    expect(
      existingFilterUnsupportedReason(
        createRule({
          conditions: [{ field: 'body', op: 'is', value: 'x' }],
          actions: { star: true },
        }),
      ),
    ).toMatch(/contains/);
    expect(existingFilterUnsupportedReason(createRule({ ...base, actions: {} }))).toMatch(/Choose/);
    expect(existingFilterUnsupportedReason(createRule({ ...base, actions: { star: true } }))).toBe(
      '',
    );
  });
});
