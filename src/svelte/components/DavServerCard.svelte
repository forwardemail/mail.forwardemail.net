<script lang="ts">
  /**
   * The calendar server (CalDAV) or the contacts server (CardDAV) of an
   * account on a custom IMAP server. Settings shows one card for each,
   * because providers often put them on different hosts (Forward Email has
   * caldav.forwardemail.net and carddav.forwardemail.net).
   *
   * A Forward Email account keeps its calendars and contacts on Forward Email,
   * so this card is only shown for accounts on a custom server. Saving checks
   * the server first. When the server turns out to have the other kind too
   * and none is set for it, the card offers to use it for both.
   * The settings are kept on this device with the account (dav-account.ts).
   *
   * Desktop only, and only where the email frame is isolated from the app,
   * for the same reason as signing in to a custom IMAP server (Login.svelte).
   */
  import { untrack } from 'svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import * as Card from '$lib/components/ui/card';
  import ConfirmRemoveDialog from './ConfirmRemoveDialog.svelte';
  import { probeOpaqueFrameSupport } from '../../utils/frame-isolation-probe';
  import { imapSettingsFor, type ImapSettings } from '../../backends/imap-account';
  import {
    cleanDavServer,
    mailCertFor,
    saveDavServer,
    storedDavServerFor,
    type DavKind,
    type StoredDavServer,
  } from '../../backends/dav-account';
  import {
    closeDavAccount,
    findDavServers,
    testDavServer,
    type DavFound,
  } from '../../backends/dav-engine';
  import { resetCalendarBackend } from '../../backends/calendar';
  import { resetContactsBackend } from '../../backends/contacts';
  import { davErrorText } from '../../backends/dav-errors';
  import { capabilitiesVersion } from '../../backends/capabilities';
  import { mailEngineAvailable, mailEngineEnabled } from '../../backends/engine-bridge';

  interface Props {
    account: string;
    kind: DavKind;
    onToast?: (message: string, type?: string) => void;
    /**
     * Just the form, for a row of the Servers list in Settings: no card
     * around it, and open for editing straight away.
     */
    bare?: boolean;
    /** Bare only: called after saving, removing or cancelling. */
    onDone?: () => void;
    /** An address found after sign-in, to start from when none is saved. */
    suggestedUrl?: string;
  }

  const { account, kind, onToast, bare = false, onDone, suggestedUrl }: Props = $props();

  const TEXT = {
    calendar: {
      title: 'Calendar server',
      protocol: 'CalDAV',
      feature: 'Calendar',
      things: 'calendars',
      none: 'The server signed you in but has no calendars for this account.',
      placeholder: 'https://caldav.example.com',
    },
    contacts: {
      title: 'Contacts server',
      protocol: 'CardDAV',
      feature: 'Contacts',
      things: 'address books',
      none: 'The server signed you in but has no address book for this account.',
      placeholder: 'https://carddav.example.com',
    },
  } as const;

  const other = $derived<DavKind>(kind === 'calendar' ? 'contacts' : 'calendar');
  const t = $derived(TEXT[kind]);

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

  let saved = $state<StoredDavServer | null>(null);
  let otherSaved = $state(false);
  let incoming = $state<ImapSettings | null>(null);
  let editing = $state(false);
  let url = $state('');
  let username = $state('');
  let password = $state('');
  let busy = $state<'' | 'find' | 'test' | 'save'>('');
  let error = $state('');
  let lookupNote = $state('');
  let found = $state<DavFound | null>(null);
  let alsoOther = $state(false);
  // A certificate the user chose to trust for this server (see net.rs).
  let trustedCert = $state('');
  // A certificate the engine refused, with its fingerprint to compare.
  let refusedCert = $state('');

  // A certificate trusted for incoming mail on the same host serves here too.
  const certFor = (address: string) => trustedCert || mailCertFor(address, incoming) || '';

  // The saved password is never put back into the field. Leaving it empty
  // keeps it, or for a new server uses the incoming mail password, which is
  // the same password on most servers.
  const fallbackPassword = $derived(saved?.password || incoming?.password || '');

  // Offered only when the server has the other kind and none is set for it.
  const offerOther = $derived(
    Boolean(found?.[other === 'calendar' ? 'calendars' : 'contacts']) && !otherSaved,
  );

  const fillForm = () => {
    url = saved?.url ?? suggestedUrl ?? '';
    username = saved?.username ?? incoming?.username ?? account;
    password = '';
    error = '';
    lookupNote = '';
    found = null;
    alsoOther = false;
    trustedCert = saved?.trustedCert ?? '';
    refusedCert = '';
  };

  const readSaved = (shown: string) => {
    saved = storedDavServerFor(shown, kind);
    otherSaved = Boolean(storedDavServerFor(shown, other));
    incoming = imapSettingsFor(shown);
  };

  // Read again whenever the account on screen changes, and only then. The
  // body reads the state it has just written, so it runs untracked.
  $effect(() => {
    const shown = account;
    untrack(() => {
      readSaved(shown);
      editing = bare;
      busy = '';
      fillForm();
    });
  });

  // The other card may have saved this server for both.
  $effect(() => {
    void $capabilitiesVersion;
    untrack(() => {
      if (!editing) readSaved(account);
      else otherSaved = Boolean(storedDavServerFor(account, other));
    });
  });

  const formServer = () =>
    cleanDavServer({
      url,
      username: username.trim() || account,
      password: password || fallbackPassword,
      trustedCert: certFor(url),
    });

  const domain = () => account.split('@').pop() || account;

  const lookUp = async () => {
    error = '';
    lookupNote = '';
    found = null;
    busy = 'find';
    try {
      const suggestion = await findDavServers(account);
      const address = suggestion?.[kind];
      if (!suggestion || !address) {
        lookupNote = `No ${t.protocol} server is published for ${domain()}. Ask your provider for the address.`;
        return;
      }
      url = address;
      lookupNote =
        suggestion.source === 'provider'
          ? `The address for the provider that hosts mail for ${domain()}.`
          : `The address from the DNS records of ${domain()}. Check it before saving.`;
    } catch (err) {
      // The engine's own words: not a full address, or too many lookups.
      lookupNote = (err as Error)?.message || 'The lookup could not be run.';
    } finally {
      busy = '';
    }
  };

  const check = async () => {
    refusedCert = '';
    const server = formServer();
    if (!server) {
      error = 'Enter the server address, username and password.';
      return null;
    }
    try {
      const result = await testDavServer(server);
      // The user chose the server this one sent them on to: show and save that.
      if (result.url) url = result.url;
      if (!result[kind === 'calendar' ? 'calendars' : 'contacts']) {
        error = t.none;
        return null;
      }
      return result;
    } catch (err) {
      error = davErrorText(err, kind);
      const e = err as { kind?: string; fingerprint?: string };
      refusedCert = e?.kind === 'cert' && e.fingerprint ? e.fingerprint : '';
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
    found = null;
    busy = 'test';
    try {
      found = await check();
      alsoOther = offerOther;
    } finally {
      busy = '';
    }
  };

  const forget = async (which: DavKind) => {
    // The engine and the screens still hold the old server.
    await closeDavAccount(account, which);
    if (which === 'calendar') resetCalendarBackend(account);
    else resetContactsBackend(account);
  };

  const save = async () => {
    error = '';
    const wasOffered = found && offerOther ? alsoOther : null;
    busy = 'save';
    try {
      const result = await check();
      if (!result) return;
      found = result;
      // Ticked after a test, or offered for the first time by this check.
      const both = offerOther && (wasOffered ?? true);
      const stored: StoredDavServer = {
        url: url.trim(),
        username: username.trim() || account,
        // Empty keeps the saved password, or for a new server follows the
        // incoming mail password.
        ...(password ? { password } : saved?.password ? { password: saved.password } : {}),
        // Kept only when trusted here: one trusted for incoming mail on the
        // same host is followed from there, so trusting a new one there
        // reaches this server too.
        ...(trustedCert ? { trustedCert } : {}),
      };
      await forget(kind);
      if (both) await forget(other);
      if (
        !saveDavServer(account, kind, stored) ||
        (both && !saveDavServer(account, other, stored))
      ) {
        error = 'The settings could not be saved. Unlock the app and try again.';
        return;
      }
      readSaved(account);
      editing = bare;
      password = '';
      found = null;
      const names = both
        ? 'Calendar and Contacts are'
        : `${t.feature} ${kind === 'calendar' ? 'is' : 'are'}`;
      onToast?.(`${names} now available for this account.`, 'success');
      onDone?.();
    } finally {
      busy = '';
    }
  };

  let confirmingRemove = $state(false);

  const remove = () => {
    confirmingRemove = true;
  };

  const removeConfirmed = async () => {
    await forget(kind);
    if (!saveDavServer(account, kind, null)) {
      onToast?.('The settings could not be changed. Unlock the app and try again.', 'error');
      return;
    }
    readSaved(account);
    editing = bare;
    fillForm();
    onToast?.(`${t.title} removed`, 'success');
    onDone?.();
  };

  const host = (value: string) => {
    try {
      return new URL(value).host;
    } catch {
      return value;
    }
  };
</script>

{#snippet form()}
  {#if saved && !editing}
    <div
      class="flex items-center justify-between gap-2 border border-border px-3 py-2"
      data-testid={`dav-server-${kind}-saved`}
    >
      <div class="min-w-0">
        <p class="truncate font-mono text-sm">{host(saved.url)}</p>
        <p class="truncate text-sm text-muted-foreground">
          Signed in as {saved.username}{saved.password ? '' : ', with the incoming mail password'}
        </p>
      </div>
      <div class="flex shrink-0 gap-2">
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
  {:else if editing}
    <form
      class="space-y-3"
      onsubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div class="space-y-1.5">
        <Label for={`dav-${kind}-url`}>Server address</Label>
        <div class="flex gap-2">
          <Input
            id={`dav-${kind}-url`}
            placeholder={t.placeholder}
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            bind:value={url}
            oninput={() => {
              found = null;
              lookupNote = '';
            }}
          />
          <Button type="button" variant="outline" disabled={busy !== ''} onclick={lookUp}>
            {busy === 'find' ? 'Looking up…' : 'Look up'}
          </Button>
        </div>
        <p class="text-xs text-muted-foreground" role="status">
          {lookupNote ||
            `Your provider's ${t.protocol} address, or just its domain. Look up asks the DNS records of ${domain()}.`}
        </p>
      </div>
      <div class="space-y-1.5">
        <Label for={`dav-${kind}-username`}>Username</Label>
        <Input
          id={`dav-${kind}-username`}
          placeholder={account}
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          bind:value={username}
          oninput={() => (found = null)}
        />
      </div>
      <div class="space-y-1.5">
        <Label for={`dav-${kind}-password`}>Password</Label>
        <Input
          id={`dav-${kind}-password`}
          type="password"
          autocomplete="off"
          placeholder={saved
            ? 'Leave empty to keep the saved password'
            : 'Leave empty to use the incoming mail password'}
          bind:value={password}
          oninput={() => (found = null)}
        />
      </div>
      {#if error}
        <p class="text-sm text-destructive" role="alert">{error}</p>
        {#if refusedCert}
          <div class="space-y-2 text-sm" data-testid={`dav-${kind}-cert-problem`}>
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
      {:else if found}
        <p class="text-sm text-muted-foreground" role="status">
          The server accepted the sign-in and has {t.things} for this account.
        </p>
        {#if offerOther}
          <div class="flex items-center gap-2">
            <Checkbox id={`dav-${kind}-both`} bind:checked={alsoOther} />
            <Label for={`dav-${kind}-both`} class="cursor-pointer text-sm">
              It has {TEXT[other].things} too. Use it for {TEXT[other].feature} as well
            </Label>
          </div>
        {/if}
      {/if}
      <div class="flex flex-wrap gap-2">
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
        <Button type="button" variant="outline" disabled={busy !== ''} onclick={test}>
          {busy === 'test' ? 'Testing…' : 'Test'}
        </Button>
        <Button type="submit" disabled={busy !== '' || !url.trim()}>
          {busy === 'save' ? 'Checking…' : 'Save'}
        </Button>
        {#if bare && saved}
          <Button type="button" variant="ghost" disabled={busy !== ''} onclick={remove}>
            Remove
          </Button>
        {/if}
      </div>
    </form>
  {:else}
    <Button
      variant="outline"
      data-testid={`dav-server-${kind}-add`}
      onclick={() => {
        fillForm();
        editing = true;
      }}
    >
      Add a {t.title.toLowerCase()}
    </Button>
  {/if}

  <p class="text-sm text-muted-foreground">
    The settings are checked when you save them and kept on this device only, protected by App Lock. {kind ===
    'calendar'
      ? 'Calendars are'
      : 'Contacts are'} read from your server while this app is open; nothing about them goes to Forward
    Email.
  </p>
{/snippet}

{#if allowed && incoming && bare}
  <div class="space-y-3" data-testid={`dav-server-${kind}-form`}>
    {@render form()}
  </div>
{:else if allowed && incoming}
  <Card.Root data-testid={`dav-server-${kind}`}>
    <Card.Header>
      <Card.Title>{t.title}</Card.Title>
      <Card.Description>
        Add your provider's {t.protocol} server to use {t.feature} with {account}.
      </Card.Description>
    </Card.Header>
    <Card.Content class="space-y-3">
      {@render form()}
    </Card.Content>
  </Card.Root>
{/if}

<ConfirmRemoveDialog
  bind:open={confirmingRemove}
  title={`Remove the ${t.title.toLowerCase()}?`}
  consequence={`${t.feature} will no longer show for this account.`}
  onConfirm={() => void removeConfirmed()}
/>
