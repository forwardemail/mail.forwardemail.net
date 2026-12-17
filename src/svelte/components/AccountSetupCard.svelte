<script lang="ts">
  /**
   * "Finish setting up", above the message list of an account on a custom
   * server. Mail is readable while this fills in; it never blocks anything.
   *
   * It shows what finishAccountSetup (src/backends/account-setup.ts) found or
   * did after sign-in: the outgoing server, and the calendar and contacts
   * servers. An address found in DNS waits for "Turn on". Anything else
   * points to the Servers part of Settings.
   *
   * Shown while something is not set up, or when the run after sign-in did
   * something this session, until the user closes it. Closing is remembered
   * for the account until it signs in again.
   */
  import X from '@lucide/svelte/icons/x';
  import Check from '@lucide/svelte/icons/check';
  import Loader from '@lucide/svelte/icons/loader-circle';
  import { imapSettingsFor } from '../../backends/imap-account';
  import { capabilitiesVersion } from '../../backends/capabilities';
  import {
    dismissSetup,
    isSetupDismissed,
    ranThisSession,
    setupFor,
    setupProgress,
    turnOnDavServer,
    type SetupKind,
    type SetupState,
  } from '../../backends/account-setup';

  interface Props {
    account: string;
    onOpenSettings: () => void;
  }

  const { account, onOpenSettings }: Props = $props();

  const LABELS: Record<SetupKind, string> = {
    smtp: 'Sending',
    calendar: 'Calendar',
    contacts: 'Contacts',
  };
  const KINDS: SetupKind[] = ['smtp', 'calendar', 'contacts'];

  const view = $derived.by(() => {
    void $capabilitiesVersion;
    const progress = $setupProgress;
    if (!account || !imapSettingsFor(account) || isSetupDismissed(account)) return null;
    const setup = setupFor(account, progress);
    // (what the provider does not offer is nothing to set up, and is not listed)
    const allDone = KINDS.every((k) => setup[k].state === 'done' || setup[k].state === 'none');
    if (allDone && !ranThisSession(account, progress)) return null;
    return { setup, allDone };
  });

  // The one line read aloud. The whole bar used to be a live region, so
  // every "checking..." in it was read out as it changed.
  const summary = $derived.by(() => {
    if (!view) return '';
    if (view.allDone) return 'All set up.';
    const busy = KINDS.some((k) => view.setup[k].state === 'checking');
    if (busy) return 'Finishing setting up.';
    const open = KINDS.filter((k) => !['done', 'none'].includes(view.setup[k].state)).map(
      (k) => LABELS[k],
    );
    return `Not set up yet: ${open.join(', ')}.`;
  });

  let turningOn = $state<SetupKind | null>(null);

  const turnOn = async (kind: SetupKind, item: SetupState) => {
    if (kind === 'smtp' || item.state !== 'found' || turningOn) return;
    turningOn = kind;
    try {
      await turnOnDavServer(account, kind, item.url);
    } finally {
      turningOn = null;
    }
  };

  const hostOf = (url: string) => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  };
</script>

{#if view}
  <div
    class="flex flex-wrap items-center gap-x-5 gap-y-1.5 border-b border-border bg-muted/40 px-4 py-2 text-sm"
    data-testid="account-setup"
  >
    <span class="font-medium">
      {view.allDone ? 'All set up' : 'Finish setting up'}
    </span>
    <span class="sr-only" role="status">{summary}</span>
    {#each KINDS as kind (kind)}
      {@const item = view.setup[kind]}
      {#if item.state !== 'none'}
        <span class="flex items-center gap-1.5" data-testid={`account-setup-${kind}`}>
          {#if item.state === 'done'}
            <Check class="h-3.5 w-3.5 text-state-success" aria-hidden="true" />
            <span>{LABELS[kind]}</span>
            <span class="font-mono text-xs text-muted-foreground">{item.host}</span>
          {:else if item.state === 'checking'}
            <Loader class="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-hidden="true" />
            <span>{LABELS[kind]}</span>
            <span class="text-muted-foreground">
              {item.host ? `checking ${item.host}…` : 'looking…'}
            </span>
          {:else if item.state === 'found'}
            <span>{LABELS[kind]}:</span>
            <span class="font-mono text-xs text-muted-foreground">{hostOf(item.url)}</span>
            <span class="text-xs text-muted-foreground" id={`account-setup-${kind}-why`}>
              (from your domain's DNS; signs in with your mail password)
            </span>
            <button
              type="button"
              class="font-medium underline underline-offset-2 hover:no-underline"
              disabled={turningOn !== null}
              aria-label={`Turn on ${LABELS[kind].toLowerCase()} at ${hostOf(item.url)}`}
              aria-describedby={`account-setup-${kind}-why`}
              onclick={() => turnOn(kind, item)}
            >
              {turningOn === kind ? 'Turning on…' : 'Turn on'}
            </button>
          {:else}
            <span>{LABELS[kind]}:</span>
            <span class="text-muted-foreground">
              {item.state === 'failed'
                ? `${item.host} did not work: ${item.message}`
                : 'not set up'}
            </span>
            <button
              type="button"
              class="font-medium underline underline-offset-2 hover:no-underline"
              aria-label={`Set up ${LABELS[kind].toLowerCase()} in Settings`}
              onclick={onOpenSettings}
            >
              Set up
            </button>
          {/if}
        </span>
      {/if}
    {/each}
    <button
      type="button"
      class="ml-auto inline-flex h-7 w-7 items-center justify-center hover:bg-accent"
      aria-label="Close the setup bar"
      onclick={() => dismissSetup(account)}
    >
      <X class="h-4 w-4" />
    </button>
  </div>
{/if}
