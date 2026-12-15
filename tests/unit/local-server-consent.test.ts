/**
 * A server on this computer or the local network is refused by the engine
 * until the user allows it in a native dialog (src-tauri mail/local_hosts.rs).
 * A check the user started asks, then runs again; nothing else asks, and the
 * page has no way to turn the block off itself.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { MailEngineError, setMailEngineForTests } from '../../src/backends/engine-bridge';
import { testImapSettings } from '../../src/backends/imap-engine';
import { testSmtpSettings } from '../../src/backends/smtp-engine';
import { testDavServer } from '../../src/backends/dav-engine';
import { cleanImapSettings } from '../../src/backends/imap-account';
import { cleanDavServer } from '../../src/backends/dav-account';

type Call = { cmd: string; args: Record<string, unknown> };

const localRefusal = (host: string, port: number) => ({
  kind: 'local',
  message: 'That server is on this computer or the local network',
  host,
  port,
});

/**
 * An engine that refuses the servers not yet allowed, and allows the ones the
 * user agrees to (`answers`, by host:port), as the engine does: one port at a time.
 */
function engine(answers: Record<string, boolean>, { redirectTo = '' } = {}) {
  const calls: Call[] = [];
  const allowed = new Set<string>();
  setMailEngineForTests(async (cmd, args = {}) => {
    calls.push({ cmd, args });
    if (cmd === 'mail_allow_local') {
      const server = `${args.host}:${args.port}`;
      if (answers[server]) allowed.add(server);
      return answers[server] === true;
    }
    const settings = (args.imap || args.smtp || args.dav) as Record<string, unknown>;
    const url = settings.url ? new URL(String(settings.url)) : null;
    const host = String(settings.host ?? url?.hostname);
    const port = Number(settings.port ?? (url?.port || 443));
    if (!allowed.has(`${host}:${port}`)) throw localRefusal(host, port);
    // A calendar server that sends discovery on to another machine at home
    if (redirectTo && !allowed.has(`${redirectTo}:443`)) throw localRefusal(redirectTo, 443);
    return cmd === 'dav_test' ? { calendars: true, contacts: false } : null;
  });
  return calls;
}

const imap = {
  host: 'nas.home.arpa',
  port: 993,
  security: 'tls' as const,
  username: 'me',
  password: 'pw',
};

afterEach(() => setMailEngineForTests(null));

describe('a server on the local network', () => {
  it('is offered to the user when they test it, and tested again once allowed', async () => {
    const calls = engine({ 'nas.home.arpa:993': true });
    await testImapSettings(imap);
    expect(calls.map((c) => c.cmd)).toEqual(['mail_test', 'mail_allow_local', 'mail_test']);
    expect(calls[1].args).toEqual({ host: 'nas.home.arpa', port: 993 });
  });

  it('is asked about again for another port on the same machine', async () => {
    // Allowing IMAP on the home server does not open its SMTP port.
    const calls = engine({ 'nas.home.arpa:993': true, 'nas.home.arpa:587': true });
    await testImapSettings(imap);
    await testSmtpSettings({ ...imap, port: 587, security: 'starttls' });
    expect(calls.filter((c) => c.cmd === 'mail_allow_local').map((c) => c.args)).toEqual([
      { host: 'nas.home.arpa', port: 993 },
      { host: 'nas.home.arpa', port: 587 },
    ]);
  });

  it('stays refused when the user says no, with the engine words kept', async () => {
    const calls = engine({ 'nas.home.arpa:587': false });
    const error = await testSmtpSettings({ ...imap, port: 587, security: 'starttls' }).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(MailEngineError);
    expect(error.kind).toBe('local');
    expect(error.host).toBe('nas.home.arpa');
    expect(calls.map((c) => c.cmd)).toEqual(['smtp_test', 'mail_allow_local']);
  });

  it('asks about the host a calendar server redirected to, too', async () => {
    const calls = engine(
      { 'dav.home.arpa:443': true, 'nas.home.arpa:443': true },
      {
        redirectTo: 'nas.home.arpa',
      },
    );
    await testDavServer({ url: 'https://dav.home.arpa/', username: 'me', password: 'pw' });
    expect(calls.filter((c) => c.cmd === 'mail_allow_local').map((c) => c.args.host)).toEqual([
      'dav.home.arpa',
      'nas.home.arpa',
    ]);
  });

  it('is never allowed by the settings the page sends', () => {
    // An account record from before this change still carries the old flag.
    expect(cleanImapSettings({ ...imap, allowLocal: true })).not.toHaveProperty('allowLocal');
    expect(
      cleanDavServer({
        url: 'https://dav.home.arpa',
        username: 'me',
        password: 'pw',
        allowLocal: true,
      }),
    ).not.toHaveProperty('allowLocal');
  });
});
