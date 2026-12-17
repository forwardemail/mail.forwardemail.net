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
      busy = '';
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
      error = 'Enter the server name, port, username and password.';
      return null;
    }
    refusedCert = '';
    try {
      await testSmtpSettings(settings);
      return settings;
    } catch (err) {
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
    try {
      tested = Boolean(await check());
    } finally {
      busy = '';
    }
  };

  const save = async () => {
    error = '';
    tested = false;
    busy = 'save';
    try {
      const settings = await check();
      if (!settings) return;
      if (!saveSmtpSettings(account, settings)) {
        error = 'The settings could not be saved. Unlock the app and try again.';
        return;
      }
      // The engine still holds the old server under this account's handle.
      await closeSmtpAccount(account);
      saved = settings;
      editing = bare;
      password = '';
      onToast?.(`${account} now sends through ${settings.host}`, 'success');
      onDone?.();
    } finally {
      busy = '';
    }
  };

  const removeConsequence = $derived(
    incoming
      ? `${account} will not be able to send mail until another one is added.`
      : `${account} will send through Forward Email again.`,
  );

  const remove = () => {
    confirmingRemove = true;
  };

  const removeConfirmed = async () => {
    if (!saveSmtpSettings(account, null)) {
      onToast?.('The settings could not be changed. Unlock the app and try again.', 'error');
      return;
    }
    await closeSmtpAccount(account);
    saved = null;
    editing = bare;
    fillForm();
    onToast?.('Outgoing server removed', 'success');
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
          {saved.security === 'tls' ? 'SSL/TLS' : 'STARTTLS'}, signed in as {saved.username}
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
          Change
        </Button>
        <Button variant="ghost" onclick={remove}>Remove</Button>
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
        <Label for="smtp-host">SMTP server</Label>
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
          <Label for="smtp-security">Security</Label>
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
          <Label for="smtp-port">Port</Label>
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
        <Label for="smtp-username">Username</Label>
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
        <Label for="smtp-password">Password</Label>
        <Input
          id="smtp-password"
          type="password"
          autocomplete="off"
          placeholder={saved
            ? 'Leave empty to keep the saved password'
            : incoming
              ? 'Leave empty to use the incoming mail password'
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
              Only trust it if this fingerprint matches the one the server shows. The app will then
              accept this certificate, and no other, for this server.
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
              Trust this certificate
            </Button>
          </div>
        {/if}
      {:else if tested}
        <p class="text-sm text-muted-foreground" role="status">The server accepted the sign-in.</p>
      {/if}
      <div class="flex flex-wrap gap-2">
        {#if editing}
          <Button
            type="button"
            variant="ghost"
            disabled={busy !== ''}
            onclick={() => {
              editing = bare;
              fillForm();
              onDone?.();
            }}
          >
            Cancel
          </Button>
        {/if}
        <Button type="button" variant="outline" disabled={busy !== ''} onclick={test}>
          {busy === 'test' ? 'Testing…' : 'Test'}
        </Button>
        <Button type="submit" disabled={busy !== '' || !host.trim()}>
          {busy === 'save' ? 'Checking…' : 'Save'}
        </Button>
        {#if bare && saved && saved.auth !== 'xoauth2'}
          <Button type="button" variant="ghost" disabled={busy !== ''} onclick={remove}>
            Remove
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
      Add an SMTP server
    </Button>
  {/if}

  <p class="text-sm text-muted-foreground">
    The settings are checked when you save them and kept on this device only, protected by App Lock.
    Mail sent through your own server is not scheduled on a server, so a scheduled message goes out
    only while this app is open.
  </p>
{/snippet}

{#if allowed && bare}
  <div class="space-y-3" data-testid="outgoing-server-form">
    {@render form()}
  </div>
{:else if allowed}
  <Card.Root data-testid="outgoing-server">
    <Card.Header>
      <Card.Title>Outgoing server</Card.Title>
      <Card.Description>
        {#if incoming}
          {account} is on a custom IMAP server, so it needs an SMTP server to send mail.
        {:else}
          {account} sends through Forward Email. Add an SMTP server to send through it instead.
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
  title="Remove the outgoing server?"
  consequence={removeConsequence}
  onConfirm={() => void removeConfirmed()}
/>
