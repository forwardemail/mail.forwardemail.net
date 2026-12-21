<script lang="ts">
  /**
   * An account's own outgoing (SMTP) server.
   *
   * A Forward Email account sends through Forward Email unless one is saved
   * here. An account on a custom IMAP server cannot send until one is. The
   * settings are saved on this device with the account (smtp-account.ts) and
   * are checked against the server before they are saved.
   *
   * Desktop only, and only where the email frame is isolated from the app,
   * for the same reason as signing in to a custom IMAP server (Login.svelte).
   */
  import { untrack } from 'svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import * as Card from '$lib/components/ui/card';
  import ConfirmRemoveDialog from './ConfirmRemoveDialog.svelte';
  import { probeOpaqueFrameSupport } from '../../utils/frame-isolation-probe';
  import {
    imapSettingsFor,
    securityForPort,
    tidyServerInput,
    type MailSecurity,
  } from '../../backends/imap-account';
  import {
    cleanSmtpSettings,
    saveSmtpSettings,
    smtpSettingsFor,
    type SmtpSettings,
  } from '../../backends/smtp-account';
  import { closeSmtpAccount, testSmtpSettings } from '../../backends/smtp-engine';
  import { imapSignInErrorText } from '../../backends/imap-errors';
  import { mailEngineAvailable, mailEngineEnabled } from '../../backends/engine-bridge';
  import { i18n, t } from '../../utils/i18n';

  interface Props {
    account: string;
    onToast?: (message: string, type?: string) => void;
    /**
     * Just the form, for a row of the Servers list in Settings: no card
     * around it, and open for editing straight away.
     */
    bare?: boolean;
    /** Bare only: called after saving, removing or cancelling. */
    onDone?: () => void;
  }

  const { account, onToast, bare = false, onDone }: Props = $props();

  // The desktop app, or a browser with the Forward Email extension.
  let allowed = $state<boolean | null>(mailEngineAvailable() ? null : false);
  if (mailEngineAvailable()) {
    Promise.all([mailEngineEnabled(), probeOpaqueFrameSupport()])
      .then(([enabled, supported]) => {
        allowed = enabled && supported;
      })
      .catch(() => {
        allowed = false;
      });
  }

  let saved = $state<SmtpSettings | null>(null);
  let incoming = $state<SmtpSettings | null>(null);
  let editing = $state(false);
  let host = $state('');
  let port = $state('465');
  let security = $state<MailSecurity>('tls');
  let username = $state('');
  let password = $state('');
  // A certificate the user chose to trust for this server (see net.rs).
  let trustedCert = $state('');
  // A certificate the engine refused, with its fingerprint to compare.
  let refusedCert = $state('');
  let confirmingRemove = $state(false);
  let busy = $state<'' | 'test' | 'save'>('');
  // The test or save running now. Cancel moves it on, so an answer that
  // arrives after Cancel changes nothing.
  let run = 0;
  const stop = () => {
    run++;
    busy = '';
  };
  let error = $state('');
  let tested = $state(false);

  // The saved password is never put back into the field. Leaving the field
  // empty keeps it, or for a new server on an IMAP account uses the incoming
  // one, which is the same password on most servers.
  const fallbackPassword = $derived(saved?.password || incoming?.password || '');

  const fillForm = () => {
    const from = saved;
    // A first guess for an IMAP account: imap.example.com is very often
    // smtp.example.com with the same sign-in.
    const guessedHost = incoming?.host.replace(/^imap\./i, 'smtp.') || '';
    host = from?.host ?? guessedHost;
    port = String(from?.port ?? 465);
    security = from?.security ?? 'tls';
    // Saved settings that pair a well-known port with the other security
    // were chosen that way, and are kept.
    securityChosen = (securityForPort(port) ?? security) !== security;
    username = from?.username ?? incoming?.username ?? account;
    password = '';
    trustedCert = from?.trustedCert ?? '';
    refusedCert = '';
    error = '';
    tested = false;
  };

  const sameHost = (a?: string, b?: string) =>
    Boolean(a && b) && a!.trim().toLowerCase() === b!.trim().toLowerCase();

  // A certificate trusted for incoming mail on the same host serves sending
  // too (Proton Bridge uses one for both).
  const certFor = (forHost: string) =>
    trustedCert || (sameHost(forHost, incoming?.host) ? incoming?.trustedCert : '') || '';

  // Read again whenever the account on screen changes, and only then. The
  // body reads the state it has just written (fillForm reads `saved`), so it
  // runs untracked: tracked, every run would schedule the next one.
  $effect(() => {
    const shown = account;
    untrack(() => {
      saved = smtpSettingsFor(shown);
      incoming = imapSettingsFor(shown);
      editing = bare;
      stop();
      fillForm();
    });
  });

  // A server pasted with its port or as an address ("smtp.example.com:587",
  // "smtps://smtp.example.com") is put into the fields it belongs in.
  const tidyHost = () => {
    const typed = tidyServerInput(host);
    if (typed.host === host) return;
    host = typed.host;
    tested = false;
    if (typed.port) port = String(typed.port);
    const next = typed.security || (typed.port ? securityForPort(typed.port) : null);
    if (next) {
      security = next;
      securityChosen = false;
    }
  };

  // A well-known port goes with one kind of security, so choosing the port
  // chooses it too. Any other port leaves the choice alone, and so does a
  // port typed after the security was picked by hand: a server may use a
  // well-known port its own way (SSL/TLS on 587, say). Run when the port
  // field is left, not on each key: "5870" passes through "587" on the way.
  let securityChosen = false;
  const followPort = () => {
    if (securityChosen) return;
    const next = securityForPort(String(port).trim());
    if (next) security = next;
  };

  const setSecurity = (value: string) => {
    const next: MailSecurity = value === 'starttls' ? 'starttls' : 'tls';
    // Follow the usual port for the choice unless the user typed their own.
    if (port === '465' || port === '587' || !port) port = next === 'tls' ? '465' : '587';
    security = next;
    securityChosen = true;
    tested = false;
  };

  const formSettings = (): SmtpSettings | null => {
    // Test or Save pressed with the caret still in a field.
    tidyHost();
    followPort();
    return cleanSmtpSettings({
      host,
      port: Number(port),
      security,
      username: username.trim() || account,
      password: password || fallbackPassword,
      ...(certFor(host) ? { trustedCert: certFor(host) } : {}),
    });
  };

  const check = async (): Promise<SmtpSettings | null> => {
    const settings = formSettings();
    if (!settings) {
      error = i18n.t('ui.account.outgoing.errorMissing');
      return null;
    }
    refusedCert = '';
    const mine = run;
    try {
      await testSmtpSettings(settings);
      return mine === run ? settings : null;
    } catch (err) {
      if (mine !== run) return null;
      error = imapSignInErrorText(err);
      const e = err as { kind?: string; fingerprint?: string };
      if (e?.kind === 'cert' && e.fingerprint) refusedCert = e.fingerprint;
      return null;
    }
  };

  /** The user compared the fingerprint: test again trusting that certificate. */
  const trustRefused = async () => {
    trustedCert = refusedCert;
    await test();
  };

  const test = async () => {
    error = '';
    tested = false;
    busy = 'test';
    const mine = ++run;
    try {
      const ok = Boolean(await check());
      if (mine === run) tested = ok;
    } finally {
      if (mine === run) busy = '';
    }
  };

  const save = async () => {
    error = '';
    tested = false;
    busy = 'save';
    const mine = ++run;
    try {
      const settings = await check();
      if (!settings || mine !== run) return;
      if (!saveSmtpSettings(account, settings)) {
        error = i18n.t('ui.account.server.saveFailed');
        return;
      }
      // The engine still holds the old server under this account's handle.
      await closeSmtpAccount(account);
      saved = settings;
      editing = bare;
      password = '';
      onToast?.(i18n.t('ui.account.outgoing.saved', { account, host: settings.host }), 'success');
      onDone?.();
    } finally {
      if (mine === run) busy = '';
    }
  };

  const removeConsequence = $derived(
    incoming
      ? $t('ui.account.outgoing.removeConsequenceImap', { account })
      : $t('ui.account.outgoing.removeConsequence', { account }),
  );

  const remove = () => {
    confirmingRemove = true;
  };

  const removeConfirmed = async () => {
    if (!saveSmtpSettings(account, null)) {
      onToast?.(i18n.t('ui.account.server.changeFailed'), 'error');
      return;
    }
    await closeSmtpAccount(account);
    saved = null;
    editing = bare;
    fillForm();
    onToast?.(i18n.t('ui.account.outgoing.removed'), 'success');
    onDone?.();
  };
</script>

{#snippet form()}
  {#if saved && !editing}
    <div
      class="flex items-center justify-between gap-2 border border-border px-3 py-2"
      data-testid="outgoing-server-saved"
    >
      <div class="min-w-0">
        <p class="truncate font-mono text-sm">{saved.host}:{saved.port}</p>
        <p class="truncate text-sm text-muted-foreground">
          {$t('ui.account.outgoing.savedSummary', {
            security: saved.security === 'tls' ? 'SSL/TLS' : 'STARTTLS',
            username: saved.username,
          })}
        </p>
      </div>
      <!-- Set by the provider's sign-in. There is no password to change. -->
      <div class="flex shrink-0 gap-2" hidden={saved.auth === 'xoauth2'}>
        <Button
          variant="outline"
          onclick={() => {
            fillForm();
            editing = true;
          }}
        >
          {$t('common.change')}
        </Button>
        <Button variant="ghost" onclick={remove}>{$t('ui.account.server.remove')}</Button>
      </div>
    </div>
  {:else if editing || incoming}
    <form
      class="space-y-3"
      onsubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div class="space-y-1.5">
        <Label for="smtp-host">{$t('ui.account.outgoing.smtpServer')}</Label>
        <Input
          id="smtp-host"
          placeholder="smtp.example.com"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          bind:value={host}
          oninput={() => {
            tested = false;
            trustedCert = '';
          }}
          onblur={tidyHost}
        />
      </div>
      <div class="grid grid-cols-2 gap-3">
        <div class="space-y-1.5">
          <Label for="smtp-security">{$t('ui.account.server.security')}</Label>
          <select
            id="smtp-security"
            class="w-full h-9 border border-input bg-surface-sunken pl-3 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
            value={security}
            onchange={(e) => setSecurity((e.currentTarget as HTMLSelectElement).value)}
          >
            <option value="tls">SSL/TLS</option>
            <option value="starttls">STARTTLS</option>
          </select>
        </div>
        <div class="space-y-1.5">
          <Label for="smtp-port">{$t('login.port')}</Label>
          <Input
            id="smtp-port"
            inputmode="numeric"
            autocomplete="off"
            bind:value={port}
            oninput={() => (tested = false)}
            onchange={followPort}
          />
        </div>
      </div>
      <div class="space-y-1.5">
        <Label for="smtp-username">{$t('ui.account.server.username')}</Label>
        <Input
          id="smtp-username"
          placeholder={account}
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          bind:value={username}
          oninput={() => (tested = false)}
        />
      </div>
      <div class="space-y-1.5">
        <Label for="smtp-password">{$t('login.password')}</Label>
        <Input
          id="smtp-password"
          type="password"
          autocomplete="off"
          placeholder={saved
            ? $t('ui.account.server.keepPassword')
            : incoming
              ? $t('ui.account.server.useIncomingPassword')
              : ''}
          bind:value={password}
          oninput={() => (tested = false)}
        />
      </div>
      {#if error}
        <p class="text-sm text-destructive" role="alert">{error}</p>
        {#if refusedCert}
          <div class="space-y-2 text-sm" data-testid="smtp-cert-problem">
            <p class="text-muted-foreground">
              {$t('ui.account.server.certHelp')}
            </p>
            <code class="block break-all rounded bg-muted p-2 font-mono text-xs">
              SHA-256 {refusedCert}
            </code>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy !== ''}
              onclick={trustRefused}
            >
              {$t('ui.account.server.trustCert')}
            </Button>
          </div>
        {/if}
      {:else if tested}
        <p class="text-sm text-muted-foreground" role="status">
          {$t('ui.account.server.accepted')}
        </p>
      {/if}
      <div class="flex flex-wrap gap-2">
        <!-- While a test or save runs, Cancel stops it and keeps the form -->
        {#if editing || busy}
          <Button
            type="button"
            variant="ghost"
            data-testid="outgoing-server-cancel"
            onclick={() => {
              if (busy) {
                stop();
                return;
              }
              editing = bare;
              fillForm();
              onDone?.();
            }}
          >
            {$t('common.cancel')}
          </Button>
        {/if}
        <Button type="button" variant="outline" disabled={busy !== ''} onclick={test}>
          {busy === 'test' ? $t('ui.account.server.testing') : $t('ui.account.server.test')}
        </Button>
        <Button type="submit" disabled={busy !== '' || !host.trim()}>
          {busy === 'save' ? $t('common.checking') : $t('ui.account.server.save')}
        </Button>
        {#if bare && saved && saved.auth !== 'xoauth2'}
          <Button type="button" variant="ghost" disabled={busy !== ''} onclick={remove}>
            {$t('ui.account.server.remove')}
          </Button>
        {/if}
      </div>
    </form>
  {:else}
    <Button
      variant="outline"
      data-testid="outgoing-server-add"
      onclick={() => {
        fillForm();
        editing = true;
      }}
    >
      {$t('ui.account.outgoing.add')}
    </Button>
  {/if}

  <p class="text-sm text-muted-foreground">
    {$t('ui.account.outgoing.help')}
  </p>
{/snippet}

{#if allowed && bare}
  <div class="space-y-3" data-testid="outgoing-server-form">
    {@render form()}
  </div>
{:else if allowed}
  <Card.Root data-testid="outgoing-server">
    <Card.Header>
      <Card.Title>{$t('ui.account.outgoing.title')}</Card.Title>
      <Card.Description>
        {#if incoming}
          {$t('ui.account.outgoing.descriptionImap', { account })}
        {:else}
          {$t('ui.account.outgoing.description', { account })}
        {/if}
      </Card.Description>
    </Card.Header>
    <Card.Content class="space-y-3">
      {@render form()}
    </Card.Content>
  </Card.Root>
{/if}

<ConfirmRemoveDialog
  bind:open={confirmingRemove}
  title={$t('ui.account.outgoing.removeTitle')}
  consequence={removeConsequence}
  onConfirm={() => void removeConfirmed()}
/>
