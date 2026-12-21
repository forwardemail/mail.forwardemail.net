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
  import { i18n, t } from '../../utils/i18n';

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

  const textFor = (which: DavKind, protocol: string, placeholder: string) => ({
    title: $t(`ui.account.dav.${which}.title`),
    protocol,
    feature: $t(`ui.account.dav.${which}.feature`),
    things: $t(`ui.account.dav.${which}.things`),
    none: $t(`ui.account.dav.${which}.none`),
    add: $t(`ui.account.dav.${which}.add`),
    removeTitle: $t(`ui.account.dav.${which}.removeTitle`),
    removed: $t(`ui.account.dav.${which}.removed`),
    available: $t(`ui.account.dav.${which}.available`),
    help: $t(`ui.account.dav.${which}.help`),
    placeholder,
  });
  const TEXT = $derived({
    calendar: textFor('calendar', 'CalDAV', 'https://caldav.example.com'),
    contacts: textFor('contacts', 'CardDAV', 'https://carddav.example.com'),
  });

  const other = $derived<DavKind>(kind === 'calendar' ? 'contacts' : 'calendar');
  const text = $derived(TEXT[kind]);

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
  // The look-up, test or save running now. Cancel moves it on, so an answer
  // that arrives after Cancel changes nothing.
  let run = 0;
  const stop = () => {
    run++;
    busy = '';
  };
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
      stop();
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
    const mine = ++run;
    try {
      const suggestion = await findDavServers(account);
      if (mine !== run) return;
      const address = suggestion?.[kind];
      if (!suggestion || !address) {
        lookupNote = i18n.t('ui.account.dav.noneFound', {
          protocol: text.protocol,
          domain: domain(),
        });
        return;
      }
      url = address;
      lookupNote =
        suggestion.source === 'provider'
          ? i18n.t('ui.account.dav.foundProvider', { domain: domain() })
          : i18n.t('ui.account.dav.foundDns', { domain: domain() });
    } catch (err) {
      // The engine's own words: not a full address, or too many lookups.
      if (mine === run)
        lookupNote = (err as Error)?.message || i18n.t('ui.account.dav.lookupFailed');
    } finally {
      if (mine === run) busy = '';
    }
  };

  const check = async () => {
    refusedCert = '';
    const server = formServer();
    if (!server) {
      error = i18n.t('ui.account.dav.errorMissing');
      return null;
    }
    const mine = run;
    try {
      const result = await testDavServer(server);
      if (mine !== run) return null;
      // The user chose the server this one sent them on to: show and save that.
      if (result.url) url = result.url;
      if (!result[kind === 'calendar' ? 'calendars' : 'contacts']) {
        error = text.none;
        return null;
      }
      return result;
    } catch (err) {
      if (mine !== run) return null;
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
    const mine = ++run;
    try {
      const result = await check();
      if (mine !== run) return;
      found = result;
      alsoOther = offerOther;
    } finally {
      if (mine === run) busy = '';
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
    const mine = ++run;
    try {
      const result = await check();
      if (!result || mine !== run) return;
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
        error = i18n.t('ui.account.server.saveFailed');
        return;
      }
      readSaved(account);
      editing = bare;
      password = '';
      found = null;
      onToast?.(both ? i18n.t('ui.account.dav.bothAvailable') : text.available, 'success');
      onDone?.();
    } finally {
      if (mine === run) busy = '';
    }
  };

  let confirmingRemove = $state(false);

  const remove = () => {
    confirmingRemove = true;
  };

  const removeConfirmed = async () => {
    await forget(kind);
    if (!saveDavServer(account, kind, null)) {
      onToast?.(i18n.t('ui.account.server.changeFailed'), 'error');
      return;
    }
    readSaved(account);
    editing = bare;
    fillForm();
    onToast?.(text.removed, 'success');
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
          {saved.password
            ? $t('ui.account.dav.signedInAs', { username: saved.username })
            : $t('ui.account.dav.signedInAsIncoming', { username: saved.username })}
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
          {$t('common.change')}
        </Button>
        <Button variant="ghost" onclick={remove}>{$t('ui.account.server.remove')}</Button>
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
        <Label for={`dav-${kind}-url`}>{$t('ui.account.dav.serverAddress')}</Label>
        <div class="flex gap-2">
          <Input
            id={`dav-${kind}-url`}
            placeholder={text.placeholder}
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
            {busy === 'find' ? $t('ui.account.dav.lookingUp') : $t('ui.account.dav.lookUp')}
          </Button>
        </div>
        <p class="text-xs text-muted-foreground" role="status">
          {lookupNote ||
            $t('ui.account.dav.urlHelp', { protocol: text.protocol, domain: domain() })}
        </p>
      </div>
      <div class="space-y-1.5">
        <Label for={`dav-${kind}-username`}>{$t('ui.account.server.username')}</Label>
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
        <Label for={`dav-${kind}-password`}>{$t('login.password')}</Label>
        <Input
          id={`dav-${kind}-password`}
          type="password"
          autocomplete="off"
          placeholder={saved
            ? $t('ui.account.server.keepPassword')
            : $t('ui.account.server.useIncomingPassword')}
          bind:value={password}
          oninput={() => (found = null)}
        />
      </div>
      {#if error}
        <p class="text-sm text-destructive" role="alert">{error}</p>
        {#if refusedCert}
          <div class="space-y-2 text-sm" data-testid={`dav-${kind}-cert-problem`}>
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
      {:else if found}
        <p class="text-sm text-muted-foreground" role="status">
          {$t('ui.account.dav.accepted', { things: text.things })}
        </p>
        {#if offerOther}
          <div class="flex items-center gap-2">
            <Checkbox id={`dav-${kind}-both`} bind:checked={alsoOther} />
            <Label for={`dav-${kind}-both`} class="cursor-pointer text-sm">
              {$t('ui.account.dav.alsoOther', {
                things: TEXT[other].things,
                feature: TEXT[other].feature,
              })}
            </Label>
          </div>
        {/if}
      {/if}
      <div class="flex flex-wrap gap-2">
        <!-- While a look-up, test or save runs, Cancel stops it and keeps the form -->
        <Button
          type="button"
          variant="ghost"
          data-testid="dav-server-cancel"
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
        <Button type="button" variant="outline" disabled={busy !== ''} onclick={test}>
          {busy === 'test' ? $t('ui.account.server.testing') : $t('ui.account.server.test')}
        </Button>
        <Button type="submit" disabled={busy !== '' || !url.trim()}>
          {busy === 'save' ? $t('common.checking') : $t('ui.account.server.save')}
        </Button>
        {#if bare && saved}
          <Button type="button" variant="ghost" disabled={busy !== ''} onclick={remove}>
            {$t('ui.account.server.remove')}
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
      {text.add}
    </Button>
  {/if}

  <p class="text-sm text-muted-foreground">
    {text.help}
  </p>
{/snippet}

{#if allowed && incoming && bare}
  <div class="space-y-3" data-testid={`dav-server-${kind}-form`}>
    {@render form()}
  </div>
{:else if allowed && incoming}
  <Card.Root data-testid={`dav-server-${kind}`}>
    <Card.Header>
      <Card.Title>{text.title}</Card.Title>
      <Card.Description>
        {$t('ui.account.dav.description', {
          protocol: text.protocol,
          feature: text.feature,
          account,
        })}
      </Card.Description>
    </Card.Header>
    <Card.Content class="space-y-3">
      {@render form()}
    </Card.Content>
  </Card.Root>
{/if}

<ConfirmRemoveDialog
  bind:open={confirmingRemove}
  title={text.removeTitle}
  consequence={$t('ui.account.dav.removeConsequence', { feature: text.feature })}
  onConfirm={() => void removeConfirmed()}
/>
