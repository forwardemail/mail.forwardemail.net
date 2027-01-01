<script lang="ts">
  /**
   * "Finish setting up", above the message list of an account on a custom
   * server. Mail is readable while this fills in; it never blocks anything.
   *
   * It shows what finishAccountSetup (src/backends/account-setup.ts) found or
   * did after sign-in: the outgoing server, and the calendar and contacts
   * servers. An address found in DNS waits for "Turn on". A calendar that
   * takes only its provider's sign-in page (Google's) gets that sign-in, where
   * this build can open the page. Anything else points to the Servers part of
   * Settings.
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
  import { providerForHost } from '../../backends/providers';
  import {
    DAV_OVER_OAUTH,
    OAUTH_SERVERS,
    isOAuthProvider,
    listOAuthProviders,
    type OAuthProvider,
  } from '../../backends/oauth';
  import { davErrorText } from '../../backends/dav-errors';
  import {
    connectDavOverOAuth,
    dismissSetup,
    isSetupDismissed,
    ranThisSession,
    setupFor,
    setupProgress,
    turnOnDavServer,
    type SetupKind,
    type SetupState,
  } from '../../backends/account-setup';
  import { t } from '../../utils/i18n';

  interface Props {
    account: string;
    onOpenSettings: () => void;
  }

  const { account, onOpenSettings }: Props = $props();

  const LABELS: Record<SetupKind, string> = $derived({
    smtp: $t('ui.account.setup.kinds.smtp'),
    calendar: $t('ui.account.setup.kinds.calendar'),
    contacts: $t('ui.account.setup.kinds.contacts'),
  });
  // The same names inside a sentence (lower case in English).
  const IN_SENTENCE: Record<SetupKind, string> = $derived({
    smtp: $t('ui.account.setup.kindsInSentence.smtp'),
    calendar: $t('ui.account.setup.kindsInSentence.calendar'),
    contacts: $t('ui.account.setup.kindsInSentence.contacts'),
  });
  const KINDS: SetupKind[] = ['smtp', 'calendar', 'contacts'];

  // The provider's own sign-in page, for what takes nothing else (as on the
  // Servers card in Settings): offered where this build can open the page.
  let oauthAvailable = $state<OAuthProvider[]>([]);
  listOAuthProviders()
    .then((names) => {
      oauthAvailable = names;
    })
    .catch(() => {});
  const oauthProvider = $derived.by((): OAuthProvider | null => {
    void $capabilitiesVersion;
    const id = providerForHost(imapSettingsFor(account)?.host)?.id;
    return isOAuthProvider(id) && oauthAvailable.includes(id) ? id : null;
  });
  const offersOAuth = (kind: SetupKind) =>
    kind !== 'smtp' && oauthProvider !== null && Boolean(DAV_OVER_OAUTH[oauthProvider][kind]);

  const view = $derived.by(() => {
    void $capabilitiesVersion;
    const progress = $setupProgress;
    if (!account || !imapSettingsFor(account) || isSetupDismissed(account)) return null;
    const found = setupFor(account, progress);
    // What the provider does not offer is nothing to set up, and is not
    // listed, unless its sign-in page gives it.
    const setup = { ...found };
    for (const kind of KINDS) {
      if (found[kind].state === 'none' && offersOAuth(kind)) setup[kind] = { state: 'missing' };
    }
    const allDone = KINDS.every((k) => setup[k].state === 'done' || setup[k].state === 'none');
    if (allDone && !ranThisSession(account, progress)) return null;
    return { setup, allDone };
  });

  // The one line read aloud. The whole bar used to be a live region, so
  // every "checking..." in it was read out as it changed.
  const summary = $derived.by(() => {
    if (!view) return '';
    if (view.allDone) return $t('ui.account.setup.summaryAllDone');
    const busy = KINDS.some((k) => view.setup[k].state === 'checking');
    if (busy) return $t('ui.account.setup.summaryBusy');
    const open = KINDS.filter((k) => !['done', 'none'].includes(view.setup[k].state)).map(
      (k) => LABELS[k],
    );
    return $t('ui.account.setup.summaryOpen', { list: open.join(', ') });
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

  // Nothing tells the app that the provider's page was closed. Cancel stops
  // waiting for it, and whatever it answers afterwards is not saved.
  let signingIn = $state<SetupKind | null>(null);
  let signInAbort = $state.raw<AbortController | null>(null);
  let signInError = $state('');
  const cancelSignIn = () => {
    signInAbort?.abort();
    signInAbort = null;
    signingIn = null;
  };

  const signIn = async (kind: SetupKind) => {
    if (!oauthProvider || kind === 'smtp' || signingIn) return;
    signingIn = kind;
    signInError = '';
    const abort = new AbortController();
    signInAbort = abort;
    try {
      await connectDavOverOAuth(account, oauthProvider, { signal: abort.signal });
    } catch (error) {
      if (!abort.signal.aborted) signInError = davErrorText(error, kind);
    } finally {
      if (signInAbort === abort) {
        signInAbort = null;
        signingIn = null;
      }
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
      {view.allDone ? $t('ui.account.setup.allSetUp') : $t('ui.account.setup.finish')}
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
              {item.host
                ? $t('ui.account.setup.checkingHost', { host: item.host })
                : $t('ui.account.setup.looking')}
            </span>
          {:else if item.state === 'found'}
            <span>{$t('ui.account.setup.labelColon', { label: LABELS[kind] })}</span>
            <span class="font-mono text-xs text-muted-foreground">{hostOf(item.url)}</span>
            <span class="text-xs text-muted-foreground" id={`account-setup-${kind}-why`}>
              {$t('ui.account.setup.fromDns')}
            </span>
            <button
              type="button"
              class="font-medium underline underline-offset-2 hover:no-underline"
              disabled={turningOn !== null}
              aria-label={$t('ui.account.setup.turnOnAria', {
                service: IN_SENTENCE[kind],
                host: hostOf(item.url),
              })}
              aria-describedby={`account-setup-${kind}-why`}
              onclick={() => turnOn(kind, item)}
            >
              {turningOn === kind
                ? $t('ui.account.setup.turningOn')
                : $t('ui.account.setup.turnOn')}
            </button>
          {:else}
            <span>{$t('ui.account.setup.labelColon', { label: LABELS[kind] })}</span>
            <span class="text-muted-foreground">
              {signingIn !== kind && signInError && offersOAuth(kind)
                ? signInError
                : item.state === 'failed'
                  ? $t('ui.account.setup.failed', { host: item.host, message: item.message })
                  : $t('ui.account.setup.notSetUp')}
            </span>
            {#if offersOAuth(kind)}
              <button
                type="button"
                class="font-medium underline underline-offset-2 hover:no-underline disabled:no-underline disabled:opacity-60"
                data-testid={`account-setup-${kind}-oauth`}
                disabled={signingIn !== null}
                onclick={() => signIn(kind)}
              >
                {signingIn === kind
                  ? $t('ui.mail.servers.waitingBrowser')
                  : $t('login.signInWith', {
                      provider: OAUTH_SERVERS[oauthProvider as OAuthProvider].label,
                    })}
              </button>
              {#if signingIn === kind && signInAbort}
                <button
                  type="button"
                  class="font-medium underline underline-offset-2 hover:no-underline"
                  data-testid={`account-setup-${kind}-oauth-cancel`}
                  onclick={cancelSignIn}
                >
                  {$t('common.cancel')}
                </button>
              {/if}
            {:else}
              <button
                type="button"
                class="font-medium underline underline-offset-2 hover:no-underline"
                aria-label={$t('ui.account.setup.setUpAria', { service: IN_SENTENCE[kind] })}
                onclick={onOpenSettings}
              >
                {$t('ui.account.setup.setUp')}
              </button>
            {/if}
          {/if}
        </span>
      {/if}
    {/each}
    <button
      type="button"
      class="ml-auto inline-flex h-7 w-7 items-center justify-center hover:bg-accent"
      aria-label={$t('ui.account.setup.close')}
      onclick={() => dismissSetup(account)}
    >
      <X class="h-4 w-4" />
    </button>
  </div>
{/if}
