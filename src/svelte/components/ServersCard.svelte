<script lang="ts">
  /**
   * Every server an account on a custom IMAP server uses, in one list:
   * incoming mail, sending, calendar and contacts. Each row says where it
   * stands (from account-setup.ts, the same as the card above the message
   * list) and opens its own form in place.
   *
   * "Look up servers" runs the same search as after sign-in for whatever is
   * not set up yet.
   */
  import { get } from 'svelte/store';
  import { Button } from '$lib/components/ui/button';
  import * as Card from '$lib/components/ui/card';
  import OutgoingServerCard from './OutgoingServerCard.svelte';
  import DavServerCard from './DavServerCard.svelte';
  import ConnectionCheck from './ConnectionCheck.svelte';
  import type { ImapSettings } from '../../backends/imap-account';
  import { smtpSettingsFor } from '../../backends/smtp-account';
  import { capabilitiesVersion } from '../../backends/capabilities';
  import { findMailSettings, type SuggestedServer } from '../../backends/autoconfig';
  import { mailText, orList } from '../../backends/mail-text';
  import { i18n, t } from '../../utils/i18n';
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
    finishAccountSetup,
    setupFor,
    setupProgress,
    turnOnDavServer,
    type SetupKind,
    type SetupState,
  } from '../../backends/account-setup';

  interface Props {
    account: string;
    incoming: ImapSettings;
    onToast?: (message: string, type?: string) => void;
  }

  const { account, incoming, onToast }: Props = $props();

  type Row = 'incoming' | SetupKind;

  const ROWS: Record<SetupKind, { label: string; kind: string; protocol: string }> = $derived({
    smtp: {
      label: $t('mail.diagnose.sending'),
      kind: $t('mail.servers.kinds.smtp'),
      protocol: 'SMTP',
    },
    calendar: {
      label: $t('nav.calendar'),
      kind: $t('mail.servers.kinds.calendar'),
      protocol: 'CalDAV',
    },
    contacts: {
      label: $t('nav.contacts'),
      kind: $t('mail.servers.kinds.contacts'),
      protocol: 'CardDAV',
    },
  });
  const KINDS: SetupKind[] = ['smtp', 'calendar', 'contacts'];

  let open = $state<Row | null>(null);
  let busy = $state<'' | 'lookup' | SetupKind>('');
  let lookupNote = $state('');

  // Opening another account's settings closes what was open.
  $effect(() => {
    void account;
    open = null;
    lookupNote = '';
  });

  const setup = $derived.by(() => {
    void $capabilitiesVersion;
    return setupFor(account, $setupProgress);
  });

  const missing = $derived(KINDS.filter((k) => setup[k].state !== 'done'));

  // The servers the connection check looks at: incoming, and sending once
  // it is set up. Calendar and contacts are web servers, checked when saved.
  const checkTargets = $derived.by(() => {
    void $capabilitiesVersion;
    void setup;
    const outgoing = smtpSettingsFor(account);
    return [
      { label: mailText('diagnose.incoming'), protocol: 'imap' as const, settings: incoming },
      ...(outgoing
        ? [{ label: mailText('diagnose.sending'), protocol: 'smtp' as const, settings: outgoing }]
        : []),
    ];
  });

  const statusText = (item: SetupState): string => {
    switch (item.state) {
      case 'done':
        return mailText('servers.status.done');
      case 'checking':
        return item.host
          ? mailText('servers.status.checking', { host: item.host })
          : mailText('servers.status.looking');
      case 'found':
        return mailText('servers.status.found');
      case 'failed':
        return item.message;
      default:
        return mailText('servers.status.missing');
    }
  };

  const hostText = (item: SetupState): string => {
    if (item.state === 'done') return item.host;
    if (item.state === 'found') return hostOf(item.url);
    if (item.state === 'failed') return item.host;
    return '';
  };

  const hostOf = (url: string) => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  };

  const suggestedUrl = (kind: SetupKind): string | undefined => {
    const item = setup[kind];
    if (item.state === 'found') return item.url;
    if (item.state === 'failed') return `https://${item.host}`;
    return undefined;
  };

  const toggle = (row: Row) => {
    open = open === row ? null : row;
  };

  const turnOn = async (kind: SetupKind) => {
    const item = setup[kind];
    if (kind === 'smtp' || item.state !== 'found' || busy) return;
    busy = kind;
    try {
      if (await turnOnDavServer(account, kind, item.url)) {
        onToast?.(i18n.t('ui.mail.servers.nowAvailableOne', { what: ROWS[kind].label }), 'success');
      }
    } finally {
      busy = '';
    }
  };

  // A provider whose calendar or contacts take only its own sign-in page
  // (Google's calendar takes no app password): offered where this build can
  // open that page (docs/SECRETS.md, OAuth).
  let oauthAvailable = $state<OAuthProvider[]>([]);
  listOAuthProviders()
    .then((names) => {
      oauthAvailable = names;
    })
    .catch(() => {});
  const oauthProvider = $derived.by((): OAuthProvider | null => {
    const id = providerForHost(incoming?.host)?.id;
    return isOAuthProvider(id) && oauthAvailable.includes(id) ? id : null;
  });
  const offersOAuth = (kind: SetupKind) =>
    kind !== 'smtp' && oauthProvider !== null && Boolean(DAV_OVER_OAUTH[oauthProvider][kind]);

  // Nothing tells the app that the provider's page was closed. Cancel stops
  // waiting for it, and whatever it answers afterwards is not saved.
  let signInAbort = $state.raw<AbortController | null>(null);
  const cancelSignIn = () => {
    signInAbort?.abort();
    signInAbort = null;
    busy = '';
  };

  const signInForDav = async (kind: SetupKind) => {
    if (!oauthProvider || kind === 'smtp' || busy) return;
    busy = kind;
    const abort = new AbortController();
    signInAbort = abort;
    try {
      const on = await connectDavOverOAuth(account, oauthProvider, { signal: abort.signal });
      if (on.length) {
        onToast?.(
          i18n.t(
            on.length > 1 ? 'ui.mail.servers.nowAvailableMany' : 'ui.mail.servers.nowAvailableOne',
            { what: on.map((k) => ROWS[k].label).join(i18n.t('ui.mail.servers.and')) },
          ),
          'success',
        );
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      onToast?.(davErrorText(error, kind), 'error');
    } finally {
      if (signInAbort === abort) {
        signInAbort = null;
        busy = '';
      }
    }
  };

  const lookUp = async () => {
    if (busy) return;
    busy = 'lookup';
    lookupNote = '';
    try {
      // An outgoing server only comes with the mail settings, so those are
      // asked for when sending is not set up.
      let suggestedSmtp: SuggestedServer | undefined;
      if (!smtpSettingsFor(account)) {
        const found = await findMailSettings(account).catch(() => null);
        // Signing in there sends this account's password, so only when it goes
        // with the server the account is on. A domain can receive mail at one
        // provider and keep its mailbox at another.
        if (found?.imap?.host === incoming.host.trim().toLowerCase()) {
          suggestedSmtp = found.smtp ?? undefined;
        }
      }
      await finishAccountSetup(account, { suggestedSmtp, showCard: false });
      const after = setupFor(account, get(setupProgress));
      const left = KINDS.filter((k) => after[k].state === 'missing');
      lookupNote = left.length
        ? mailText('servers.nothingPublished', {
            count: left.length,
            what: orList(left.map((k) => mailText(`servers.kinds.${k}`))),
          })
        : '';
    } finally {
      busy = '';
    }
  };
</script>

<Card.Root data-testid="servers">
  <Card.Header>
    <Card.Title>{$t('settingsNav.server')}</Card.Title>
    <Card.Description>
      {$t('ui.mail.servers.description', { account })}
    </Card.Description>
  </Card.Header>
  <Card.Content class="divide-y divide-border p-0">
    <section data-testid="servers-incoming">
      <div class="flex items-center gap-3 px-6 py-3">
        <div class="w-28 shrink-0">
          <p class="text-sm font-medium">{$t('mail.diagnose.incoming')}</p>
          <p class="text-xs text-muted-foreground">IMAP</p>
        </div>
        <div class="min-w-0 flex-1">
          <p class="truncate font-mono text-sm">{incoming.host}:{incoming.port}</p>
          <p class="truncate text-xs text-muted-foreground">
            {$t('ui.mail.servers.signedInAs', { username: incoming.username })}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          aria-label={open === 'incoming'
            ? $t('ui.mail.servers.closeIncoming')
            : $t('ui.mail.servers.detailsIncoming')}
          aria-expanded={open === 'incoming'}
          aria-controls="servers-incoming-details"
          onclick={() => toggle('incoming')}
        >
          {open === 'incoming' ? $t('common.close') : $t('ui.mail.servers.details')}
        </Button>
      </div>
      {#if open === 'incoming'}
        <div class="space-y-3 px-6 pb-4" id="servers-incoming-details">
          <dl class="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
            <dt class="text-muted-foreground">{$t('ui.mail.servers.server')}</dt>
            <dd class="break-all">{incoming.host}</dd>
            <dt class="text-muted-foreground">{$t('login.port')}</dt>
            <dd>{incoming.port}</dd>
            <dt class="text-muted-foreground">{$t('login.security')}</dt>
            <dd>{incoming.security === 'starttls' ? 'STARTTLS' : 'SSL/TLS'}</dd>
            <dt class="text-muted-foreground">{$t('ui.mail.servers.username')}</dt>
            <dd class="break-all">{incoming.username}</dd>
            <dt class="text-muted-foreground">{$t('ui.mail.servers.signIn')}</dt>
            <dd>
              {incoming.auth === 'xoauth2'
                ? $t('ui.mail.servers.providerSignInPage')
                : $t('login.password')}
            </dd>
            {#if incoming.trustedCert}
              <dt class="text-muted-foreground">{$t('mail.diagnose.certificate')}</dt>
              <dd class="break-all font-mono text-xs" data-testid="servers-incoming-cert">
                {$t('ui.mail.servers.trustedByYou', { fingerprint: incoming.trustedCert })}
              </dd>
            {/if}
          </dl>
          <p class="text-sm text-muted-foreground">
            {$t('ui.mail.servers.passwordHelp')}
          </p>
        </div>
      {/if}
    </section>

    {#each KINDS as kind (kind)}
      {@const item = setup[kind]}
      <section data-testid={`servers-${kind}`}>
        <div class="flex items-center gap-3 px-6 py-3">
          <div class="w-28 shrink-0">
            <p class="text-sm font-medium">{ROWS[kind].label}</p>
            <p class="text-xs text-muted-foreground">{ROWS[kind].protocol}</p>
          </div>
          <div class="min-w-0 flex-1">
            {#if hostText(item)}
              <p class="truncate font-mono text-sm">{hostText(item)}</p>
            {/if}
            <p
              class={`text-xs ${item.state === 'failed' ? 'text-destructive' : item.state === 'done' ? 'text-state-success' : 'text-muted-foreground'}`}
              data-testid={`servers-${kind}-status`}
            >
              {statusText(item)}
            </p>
          </div>
          {#if offersOAuth(kind) && item.state !== 'done' && open !== kind}
            <Button
              size="sm"
              data-testid={`servers-${kind}-oauth`}
              disabled={busy !== ''}
              onclick={() => signInForDav(kind)}
            >
              {busy === kind
                ? $t('ui.mail.servers.waitingBrowser')
                : $t('login.signInWith', {
                    provider: OAUTH_SERVERS[oauthProvider as OAuthProvider].label,
                  })}
            </Button>
            {#if busy === kind && signInAbort}
              <Button
                variant="outline"
                size="sm"
                data-testid={`servers-${kind}-oauth-cancel`}
                onclick={cancelSignIn}
              >
                {$t('common.cancel')}
              </Button>
            {/if}
          {/if}
          {#if item.state === 'found' && open !== kind}
            <Button
              size="sm"
              aria-label={$t('ui.mail.servers.turnOnAt', {
                kind: ROWS[kind].kind,
                host: hostText(item),
              })}
              disabled={busy !== ''}
              onclick={() => turnOn(kind)}
            >
              {busy === kind ? $t('ui.mail.servers.turningOn') : $t('ui.mail.servers.turnOn')}
            </Button>
          {/if}
          <Button
            variant="outline"
            size="sm"
            disabled={item.state === 'checking' || busy === kind}
            aria-label={$t(
              open === kind
                ? 'ui.mail.servers.closeServer'
                : item.state === 'done'
                  ? 'ui.mail.servers.changeServer'
                  : item.state === 'failed'
                    ? 'ui.mail.servers.fixServer'
                    : 'ui.mail.servers.setUpServer',
              { kind: ROWS[kind].kind },
            )}
            aria-expanded={open === kind}
            aria-controls={`servers-${kind}-details`}
            onclick={() => toggle(kind)}
          >
            {open === kind
              ? $t('common.close')
              : item.state === 'done'
                ? $t('common.change')
                : item.state === 'failed'
                  ? $t('ui.mail.servers.fix')
                  : $t('ui.mail.servers.setUp')}
          </Button>
        </div>
        {#if open === kind}
          <div class="px-6 pb-4" id={`servers-${kind}-details`}>
            {#if kind === 'smtp'}
              <OutgoingServerCard {account} {onToast} bare onDone={() => (open = null)} />
            {:else}
              <DavServerCard
                {account}
                {kind}
                {onToast}
                bare
                suggestedUrl={suggestedUrl(kind)}
                onDone={() => (open = null)}
              />
            {/if}
          </div>
        {/if}
      </section>
    {/each}

    <section class="space-y-2 px-6 py-3" data-testid="servers-check">
      <p class="text-sm font-medium">{mailText('diagnose.title')}</p>
      <ConnectionCheck targets={checkTargets} {onToast} />
    </section>

    {#if missing.length}
      <div class="flex flex-wrap items-center gap-3 px-6 py-3">
        <Button variant="outline" size="sm" disabled={busy !== ''} onclick={lookUp}>
          {busy === 'lookup' ? $t('ui.mail.servers.lookingUp') : $t('ui.mail.servers.lookUp')}
        </Button>
        <p class="min-w-0 flex-1 text-xs text-muted-foreground" role="status">
          {lookupNote || $t('ui.mail.servers.lookUpHelp')}
        </p>
      </div>
    {/if}
  </Card.Content>
</Card.Root>
