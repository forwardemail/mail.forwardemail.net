/**
 * The engine sends a calendar or contacts password only to the server the
 * user entered (src-tauri mail/dav.rs). When discovery is sent on to another
 * server that asks for it, the user is asked whether to use that one; only
 * then is it signed in to, and it is the address saved.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { MailEngineError, setMailEngineForTests } from '../../src/backends/engine-bridge';
import { testDavServer } from '../../src/backends/dav-engine';
import { davErrorText } from '../../src/backends/dav-errors';

type Call = { cmd: string; args: Record<string, unknown> };

const ENTERED = 'https://example.com/';
const ELSEWHERE = 'https://p07-caldav.icloud.com/1234567/calendars/';

const found = {
  calendars: true,
  contacts: false,
  calendarHome: '/1234567/calendars/',
  contactsHome: null,
};

/** A server at ENTERED whose discovery goes on to ELSEWHERE, which asks for the password. */
function engine(useIt: boolean) {
  const calls: Call[] = [];
  setMailEngineForTests(async (cmd, args = {}) => {
    calls.push({ cmd, args });
    if (cmd === 'dav_use_moved') return useIt;
    const url = String((args.dav as { url: string }).url);
    if (url === ENTERED) {
      throw {
        kind: 'moved',
        message: 'The server sent the app on to another server that asks for your password',
        url: ELSEWHERE,
      };
    }
    return found;
  });
  return calls;
}

const server = { url: ENTERED, username: 'ada@example.com', password: 'app-password' };

afterEach(() => setMailEngineForTests(null));

describe('a calendar server that sends discovery to another server', () => {
  it('is used, and its address given back to save, once the user agrees', async () => {
    const calls = engine(true);
    const result = await testDavServer(server);
    expect(result).toEqual({ ...found, url: ELSEWHERE });
    expect(calls.map((c) => c.cmd)).toEqual(['dav_test', 'dav_use_moved', 'dav_test']);
    expect(calls[1].args).toEqual({ from: ENTERED, to: ELSEWHERE });
    expect((calls[2].args.dav as { url: string }).url).toBe(ELSEWHERE);
  });

  it('is not signed in to when the user says no, and says why', async () => {
    const calls = engine(false);
    const error = await testDavServer(server).catch((e) => e);
    expect(error).toBeInstanceOf(MailEngineError);
    expect(error.kind).toBe('moved');
    expect(calls.map((c) => c.cmd)).toEqual(['dav_test', 'dav_use_moved']);
    expect(davErrorText(error, 'calendar')).toContain('The password was not sent there');
  });

  it('keeps the address entered when nothing moved', async () => {
    setMailEngineForTests(async () => found);
    expect(await testDavServer({ ...server, url: ELSEWHERE })).toEqual(found);
  });
});
