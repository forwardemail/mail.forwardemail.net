<script lang="ts">
  /**
   * The calendar server (CalDAV) of an account on a custom IMAP server.
   *
   * A Forward Email account keeps its calendars on Forward Email, so this
   * card is only shown for accounts on a custom server. Saving checks the
   * server first and keeps what it found, so Calendar appears right away.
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
  import { isTauriDesktop } from '../../utils/platform.js';
  import { probeOpaqueFrameSupport } from '../../utils/frame-isolation-probe';
  import { imapSettingsFor, type ImapSettings } from '../../backends/imap-account';
  import {
    cleanDavServer,
    davSettingsFor,
    saveDavSettings,
    type DavSettings,
  } from '../../backends/dav-account';
  import { closeDavAccount, testDavServer, type DavFound } from '../../backends/dav-engine';
  import { resetCalendarBackend } from '../../backends/calendar';
  import { davErrorText } from '../../backends/dav-errors';
  import { mailEngineEnabled } from '../../backends/engine-bridge';

  interface Props {
    account: string;
    onToast?: (message: string, type?: string) => void;
  }

  const { account, onToast }: Props = $props();

  let allowed = $state<boolean | null>(isTauriDesktop ? null : false);
  if (isTauriDesktop) {
    Promise.all([mailEngineEnabled(), probeOpaqueFrameSupport()])
      .then(([enabled, supported]) => {
        allowed = enabled && supported;
      })
      .catch(() => {
        allowed = false;
      });
  }

  let saved = $state<DavSettings | null>(null);
  let incoming = $state<ImapSettings | null>(null);
  let editing = $state(false);
  let url = $state('');
  let username = $state('');
  let password = $state('');
  let allowLocal = $state(false);
  let busy = $state<'' | 'test' | 'save'>('');
  let error = $state('');
  let found = $state<DavFound | null>(null);

  // The saved password is never put back into the field. Leaving it empty
  // keeps it, or for a new server uses the incoming mail password, which is
  // the same password on most servers.
  const fallbackPassword = $derived(saved?.password || incoming?.password || '');

  /** A first guess: the domain of the mail server, which discovery starts from. */
  const guessUrl = () => {
    const host = incoming?.host || '';
    const domain = host.replace(/^(imap|mail)\./i, '');
    return domain ? `https://${domain}` : '';
  };

  const fillForm = () => {
    url = saved?.url ?? guessUrl();
    username = saved?.username ?? incoming?.username ?? account;
    password = '';
    allowLocal = saved?.allowLocal ?? incoming?.allowLocal ?? false;
    error = '';
    found = null;
  };

  // Read again whenever the account on screen changes, and only then. The
  // body reads the state it has just written, so it runs untracked.
  $effect(() => {
    const shown = account;
    untrack(() => {
      saved = davSettingsFor(shown);
      incoming = imapSettingsFor(shown);
      editing = false;
      busy = '';
      fillForm();
    });
  });

  const formServer = () =>
    cleanDavServer({
      url,
      username: username.trim() || account,
      password: password || fallbackPassword,
      allowLocal,
    });

  const check = async () => {
    const server = formServer();
    if (!server) {
      error = 'Enter the server address, username and password.';
      return null;
    }
    try {
      const result = await testDavServer(server);
      if (!result.calendars) {
        error = 'The server signed you in but has no calendars for this account.';
        return null;
      }
      return { server, result };
    } catch (err) {
      error = davErrorText(err);
      return null;
    }
  };

  const test = async () => {
    error = '';
    found = null;
    busy = 'test';
    try {
      found = (await check())?.result ?? null;
    } finally {
      busy = '';
    }
  };

  const save = async () => {
    error = '';
    found = null;
    busy = 'save';
    try {
      const checked = await check();
      if (!checked) return;
      const settings: DavSettings = {
        ...checked.server,
        calendars: checked.result.calendars,
        contacts: checked.result.contacts,
      };
      // The engine and the calendar still hold the old server.
      await closeDavAccount(account);
      resetCalendarBackend(account);
      if (!saveDavSettings(account, settings)) {
        error = 'The settings could not be saved. Unlock the app and try again.';
        return;
      }
      saved = settings;
      editing = false;
      password = '';
      onToast?.('Calendar server saved. Calendar is now available for this account.', 'success');
    } finally {
      busy = '';
    }
  };

  const remove = async () => {
    if (!confirm('Remove the calendar server? Calendar will no longer show for this account.')) {
      return;
    }
    await closeDavAccount(account);
    resetCalendarBackend(account);
    if (!saveDavSettings(account, null)) {
      onToast?.('The settings could not be changed. Unlock the app and try again.', 'error');
      return;
    }
    saved = null;
    editing = false;
    fillForm();
    onToast?.('Calendar server removed', 'success');
  };

  const host = (value: string) => {
    try {
      return new URL(value).host;
    } catch {
      return value;
    }
  };
</script>

{#if allowed && incoming}
  <Card.Root data-testid="dav-server">
    <Card.Header>
      <Card.Title>Calendar server</Card.Title>
      <Card.Description>
        Add your provider's CalDAV server to use Calendar with {account}.
      </Card.Description>
    </Card.Header>
    <Card.Content class="space-y-3">
      {#if saved && !editing}
        <div
          class="flex items-center justify-between gap-2 border border-border px-3 py-2"
          data-testid="dav-server-saved"
        >
          <div class="min-w-0">
            <p class="truncate font-mono text-sm">{host(saved.url)}</p>
            <p class="truncate text-sm text-muted-foreground">Signed in as {saved.username}</p>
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
            <Label for="dav-url">Server address</Label>
            <Input
              id="dav-url"
              placeholder="https://caldav.example.com"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              bind:value={url}
              oninput={() => (found = null)}
            />
            <p class="text-xs text-muted-foreground">
              Usually just your provider's domain. The calendars on it are found from there.
            </p>
          </div>
          <div class="space-y-1.5">
            <Label for="dav-username">Username</Label>
            <Input
              id="dav-username"
              placeholder={account}
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              bind:value={username}
              oninput={() => (found = null)}
            />
          </div>
          <div class="space-y-1.5">
            <Label for="dav-password">Password</Label>
            <Input
              id="dav-password"
              type="password"
              autocomplete="off"
              placeholder={saved
                ? 'Leave empty to keep the saved password'
                : 'Leave empty to use the incoming mail password'}
              bind:value={password}
              oninput={() => (found = null)}
            />
          </div>
          <div class="flex items-center gap-2">
            <Checkbox id="dav-local" bind:checked={allowLocal} />
            <Label for="dav-local" class="cursor-pointer text-sm text-muted-foreground">
              This server is on my own network
            </Label>
          </div>
          {#if error}
            <p class="text-sm text-destructive" role="alert">{error}</p>
          {:else if found}
            <p class="text-sm text-muted-foreground" role="status">
              The server accepted the sign-in and has calendars for this account.
            </p>
          {/if}
          <div class="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={busy !== ''}
              onclick={() => {
                editing = false;
                fillForm();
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
          </div>
        </form>
      {:else}
        <Button
          variant="outline"
          data-testid="dav-server-add"
          onclick={() => {
            fillForm();
            editing = true;
          }}
        >
          Add a calendar server
        </Button>
      {/if}

      <p class="text-sm text-muted-foreground">
        The settings are checked when you save them and kept on this device only, protected by App
        Lock. Calendars are read from your server while this app is open; nothing about them goes to
        Forward Email.
      </p>
    </Card.Content>
  </Card.Root>
{/if}
