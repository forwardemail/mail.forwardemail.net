<script lang="ts">
  /**
   * Receiving half of QR device pairing.
   *
   * Watches the camera for pairing frames, reassembles the bundle, and shows
   * exactly what arrived before writing anything. The confirmation screen
   * renders the same ImportPlan that applyPlan() executes, so what the user
   * approves and what lands on disk cannot drift apart.
   *
   * A code can carry several accounts, on Forward Email or any other provider.
   * Each is listed with what will happen to it; the ones already signed in
   * here keep their sign-in, and the outcome is reported account by account.
   *
   * Nothing is written until the user taps Add. Installing sign-in credentials
   * and private keys because a camera saw a pattern is not something to do
   * silently.
   *
   * It also accepts the account setup codes forwardemail.net shows for Apple
   * Mail and Thunderbird Mobile, so users can scan whichever code they have.
   * Those carry only a sign-in and go through the normal sign-in check.
   */
  import { onDestroy } from 'svelte';
  import { Button } from '$lib/components/ui/button';
  import CameraIcon from '@lucide/svelte/icons/camera';
  import AlertCircle from '@lucide/svelte/icons/alert-circle';
  import KeyIcon from '@lucide/svelte/icons/key';
  import CheckIcon from '@lucide/svelte/icons/check';
  import {
    DeviceSyncError,
    FrameCollector,
    applyBundleImport,
    isPairingCodeComplete,
    openSealedBundle,
    planBundleImport,
    unwrapSealKey,
  } from '../../utils/device-sync';
  import { Input } from '$lib/components/ui/input';
  import type {
    AccountImport,
    AccountImportResult,
    DeviceSyncBundle,
  } from '../../utils/device-sync';
  import { mailEngineEnabled } from '../../backends/engine-bridge';
  import {
    QR_CAMERA_CONSTRAINTS,
    resolveQrDecoder,
    startScanLoop,
  } from '../../utils/device-sync/scanner';
  import type { QrDecoder, QrFrameSource } from '../../utils/device-sync/scanner';
  import { summarizePgpKeys } from '../../utils/device-sync/pgp-summary';
  import type { PgpKeySummary } from '../../utils/device-sync/pgp-summary';
  import { Local } from '../../utils/storage.js';
  import { fetchAppleProfileCredentials, parseAccountQr } from '../../utils/device-sync/account-qr';
  import type { AccountQr } from '../../utils/device-sync/account-qr';
  import { signInWithAliasPassword } from '../../utils/alias-sign-in';
  import { cleanupDemoAccount, isDemoMode } from '../../utils/demo-mode';
  import { i18n, t } from '../../utils/i18n';
  import { settingLabel } from '../../stores/settingsRegistry';

  let {
    onCancel,
    onDone,
    createDecoder = resolveQrDecoder,
    imapSupported = mailEngineEnabled,
  }: {
    onCancel: () => void;
    onDone: (result: { account: string | null }) => void;
    /** Whether this device can sign in to another provider's mail server. */
    imapSupported?: () => Promise<boolean>;
    /** Injectable so tests and e2e can drive the decode path without a camera. */
    createDecoder?: () => Promise<QrDecoder | null>;
  } = $props();

  type Phase =
    | 'starting'
    | 'scanning'
    | 'opening'
    | 'code'
    | 'unlocking'
    | 'confirm'
    | 'account'
    | 'signing-in'
    | 'applying'
    | 'results'
    | 'done'
    | 'failed';

  let phase = $state<Phase>('starting');
  let error = $state('');
  let received = $state(0);
  let total = $state(0);

  let bundle = $state<DeviceSyncBundle | null>(null);
  let imports = $state<AccountImport[]>([]);
  let keySummaries = $state<Record<string, PgpKeySummary[]>>({});
  let results = $state<AccountImportResult[]>([]);
  let activated: string | null = null;
  // The import was written. From here on, leaving is finishing: the first
  // new account is already the active one in storage, and the app has to
  // switch to it.
  let applied = $state(false);
  const importable = $derived(imports.filter((item) => item.status !== 'skipped'));
  const newAccounts = $derived(imports.filter((item) => item.status === 'new'));
  let accountQr = $state<AccountQr | null>(null);
  let video = $state<HTMLVideoElement | null>(null);
  let codeInput = $state('');
  let codeError = $state('');
  let assembled: {
    sealed: Uint8Array;
    key: Uint8Array;
    sessionSalt: Uint8Array;
    codeProtected: boolean;
  } | null = null;

  let stream: MediaStream | null = null;
  let decoder: QrDecoder | null = null;
  let stopLoop: (() => void) | null = null;
  // The decoder and the camera can still be starting when the user leaves.
  let closed = false;
  const collector = new FrameCollector();

  const progressLabel = $derived(total > 0 ? `${received} / ${total}` : '');

  const teardown = () => {
    stopLoop?.();
    stopLoop = null;
    decoder?.close();
    decoder = null;
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    if (video) video.srcObject = null;
  };

  const fail = (message: string) => {
    teardown();
    error = message;
    phase = 'failed';
  };

  /**
   * A complete set of frames arrived. If the sender required a pairing code the
   * key in those frames is wrapped, so ask for the code before we can open
   * anything - that is the whole point of it: the frames alone are not enough.
   */
  const framesComplete = () => {
    stopLoop?.();
    stopLoop = null;

    const result = collector.assemble();
    assembled = result;
    // The camera is no longer needed either way; release it before a screen
    // that may sit waiting on typing.
    teardown();

    if (result.codeProtected) {
      phase = 'code';
      return;
    }
    // The camera is gone but decrypting and planning take real time on a
    // phone, including a first-use dynamic import of openpgp for the key
    // summaries. Without an explicit phase the UI kept the dead viewfinder up,
    // still captioned to point at the code.
    phase = 'opening';
    void openBundle(result.key);
  };

  const submitCode = async () => {
    if (!assembled || !isPairingCodeComplete(codeInput)) return;
    codeError = '';
    phase = 'unlocking';
    try {
      const key = await unwrapSealKey(assembled.key, codeInput, assembled.sessionSalt);
      await openBundle(key);
    } catch {
      codeError = i18n.t('ui.account.scanPairing.codeWrong');
      phase = 'code';
    }
  };

  const openBundle = async (key: Uint8Array) => {
    if (!assembled) return;
    try {
      const opened = await openSealedBundle(assembled.sealed, key);
      bundle = opened;

      const planned = await planBundleImport(opened, {
        fallbackAccount: Local.get('email'),
        imapSupported: await imapSupported().catch(() => false),
      });
      if (planned.length === 0) {
        fail(i18n.t('ui.account.scanPairing.noAccount'));
        return;
      }

      const summaries: Record<string, PgpKeySummary[]> = {};
      for (const item of planned) {
        if (item.status === 'skipped') continue;
        summaries[item.email] = await summarizePgpKeys(item.entry.pgp?.keys ?? []);
      }
      imports = planned;
      keySummaries = summaries;
      phase = 'confirm';
    } catch (cause) {
      if (cause instanceof DeviceSyncError && cause.code === 'EXPIRED') {
        fail(i18n.t('ui.account.scanPairing.expired'));
        return;
      }
      // A wrong pairing code is indistinguishable from a corrupt payload - both
      // fail the AEAD tag. Send the user back to the code rather than to a dead
      // end, since a typo is by far the likelier cause.
      if (
        assembled?.codeProtected &&
        cause instanceof DeviceSyncError &&
        cause.code === 'BAD_KEY'
      ) {
        codeError = i18n.t('ui.account.scanPairing.codeWrong');
        phase = 'code';
        return;
      }
      fail(
        cause instanceof DeviceSyncError
          ? cause.message
          : i18n.t('ui.account.scanPairing.unreadable'),
      );
    }
  };

  const onValue = (value: string) => {
    if (phase !== 'scanning') return;

    const account = parseAccountQr(value);
    if (account) {
      teardown();
      accountQr = account;
      phase = 'account';
      return;
    }

    const result = collector.accept(value);
    if (!result.accepted && !result.restarted) return;

    received = result.received;
    total = result.total;
    if (result.complete) framesComplete();
  };

  const start = async () => {
    phase = 'starting';
    error = '';
    collector.reset();
    assembled = null;
    accountQr = null;
    codeInput = '';
    codeError = '';
    received = 0;
    total = 0;

    try {
      decoder = await createDecoder();
    } catch {
      decoder = null;
    }

    if (closed) {
      teardown();
      return;
    }
    if (!decoder) {
      fail(i18n.t('ui.account.scanPairing.noScanner'));
      return;
    }

    try {
      stream = await navigator.mediaDevices.getUserMedia(
        QR_CAMERA_CONSTRAINTS as MediaStreamConstraints,
      );
    } catch (cause) {
      const name = (cause as Error)?.name;
      fail(
        name === 'NotAllowedError'
          ? i18n.t('ui.account.scanPairing.cameraDenied')
          : name === 'NotFoundError'
            ? i18n.t('ui.account.scanPairing.noCamera')
            : i18n.t('ui.account.scanPairing.cameraFailed', {
                reason: name || i18n.t('ui.account.scanPairing.unknownError'),
              }),
      );
      return;
    }
    if (closed) {
      teardown();
      return;
    }

    if (video) {
      video.srcObject = stream;
      try {
        await video.play();
      } catch {
        // Autoplay rejection still leaves a live stream the decoder can read.
      }
      if (closed) return;
    }

    phase = 'scanning';
    stopLoop = startScanLoop({
      decoder,
      source: () => (video && video.readyState >= 2 ? (video as QrFrameSource) : null),
      onValue,
    });
  };

  const confirm = async () => {
    if (importable.length === 0) return;
    phase = 'applying';
    // As every sign-in does: the demo account and its cache go before a real
    // account comes in.
    if (newAccounts.length > 0 && isDemoMode()) await cleanupDemoAccount().catch(() => {});
    const outcome = await applyBundleImport(imports);
    results = outcome.results;
    activated = outcome.activatedAccount;
    applied = true;
    // One account that went in needs no report. Several, or any that did not
    // go in, are listed one by one before the app moves on.
    if (results.length === 1 && results[0].ok) {
      finish();
      return;
    }
    if (results.length === 1) {
      fail(results[0].error || i18n.t('ui.account.scanPairing.saveFailed'));
      return;
    }
    phase = 'results';
  };

  const finish = () => {
    phase = 'done';
    onDone({ account: activated });
  };

  const signInFromAccountQr = async () => {
    if (!accountQr) return;
    const qr = accountQr;
    phase = 'signing-in';
    try {
      const creds =
        qr.kind === 'apple-profile'
          ? await fetchAppleProfileCredentials(qr)
          : { email: qr.email, password: qr.password };
      await signInWithAliasPassword(creds.email, creds.password, { staySignedIn: true });
      phase = 'done';
      onDone({ account: creds.email });
    } catch (cause) {
      fail((cause as Error)?.message || i18n.t('ui.account.scanPairing.signInFailed'));
    }
  };

  const cancel = () => {
    closed = true;
    teardown();
    if (applied) finish();
    else onCancel();
  };

  void start();
  onDestroy(() => {
    closed = true;
    teardown();
  });
</script>

<div class="fixed inset-0 z-50 flex flex-col bg-background">
  <header class="flex items-center justify-between border-b border-border p-4">
    <h1 class="flex items-center gap-2 text-base font-semibold">
      <CameraIcon class="h-4 w-4" />
      {$t('ui.account.scanPairing.title')}
    </h1>
    <!-- Not while accounts are being written: closing then would leave the
         app on one account and the stored sign-in on another. -->
    <Button
      variant="ghost"
      size="sm"
      onclick={cancel}
      disabled={phase === 'applying' || phase === 'signing-in'}
      data-testid="pairing-close"
    >
      {applied ? $t('common.close') : $t('common.cancel')}
    </Button>
  </header>

  {#if phase === 'starting' || phase === 'scanning'}
    <div class="relative flex-1 overflow-hidden bg-black">
      <!-- svelte-ignore a11y_media_has_caption -->
      <!--
        Held invisible until the stream is actually playing. Without that there
        is a stretch during 'starting' where the element exists with no source,
        which is exactly when a webview reaches for its own placeholder chrome.
      -->
      <video
        bind:this={video}
        class="fe-camera-preview h-full w-full object-cover transition-opacity"
        class:opacity-0={phase !== 'scanning'}
        playsinline
        muted
        autoplay
      ></video>

      <div class="pointer-events-none absolute inset-0 flex items-center justify-center">
        <div class="h-64 w-64 rounded-lg border-2 border-white/80"></div>
      </div>
    </div>

    <footer class="space-y-1 p-4 text-center">
      <p class="text-sm">
        {phase === 'starting'
          ? $t('ui.account.scanPairing.starting')
          : $t('ui.account.scanPairing.pointAtCode')}
      </p>
      {#if total > 1}
        <p class="text-sm text-muted-foreground" aria-live="polite">
          {$t('ui.account.scanPairing.receiving', { progress: progressLabel })}
        </p>
      {/if}
      <p class="text-xs text-muted-foreground">
        {$t('ui.account.scanPairing.scanHint')}
      </p>
    </footer>
  {:else if phase === 'code' || phase === 'unlocking'}
    <div class="flex flex-1 flex-col justify-center gap-4 p-6">
      <div class="space-y-1">
        <h2 class="text-lg font-semibold">{$t('ui.account.scanPairing.enterCode')}</h2>
        <p class="text-sm text-muted-foreground">
          {$t('ui.account.scanPairing.enterCodeHelp')}
        </p>
      </div>

      <Input
        bind:value={codeInput}
        placeholder="XXXX-XXXX"
        autocapitalize="characters"
        autocomplete="one-time-code"
        spellcheck="false"
        class="text-center font-mono text-xl tracking-widest"
        disabled={phase === 'unlocking'}
        onkeydown={(event: KeyboardEvent) => event.key === 'Enter' && submitCode()}
      />

      {#if codeError}
        <p class="text-sm text-destructive">{codeError}</p>
      {/if}

      <Button
        onclick={submitCode}
        disabled={phase === 'unlocking' || !isPairingCodeComplete(codeInput)}
      >
        {phase === 'unlocking' ? $t('common.checking') : $t('common.continue')}
      </Button>
      {#if phase === 'unlocking'}
        <p class="text-center text-xs text-muted-foreground">
          {$t('ui.account.scanPairing.slow')}
        </p>
      {/if}
    </div>
  {:else if phase === 'confirm' && imports.length > 0}
    <div class="fe-mobile-page-scroll flex-1 space-y-4 overflow-y-auto p-4">
      <h2 class="text-lg font-semibold">
        {imports.length === 1
          ? $t('ui.account.scanPairing.confirmOne')
          : $t('ui.account.scanPairing.confirmMany', { count: imports.length })}
      </h2>

      {#each imports as item (item.email)}
        {@const plan = item.plan}
        {@const keys = keySummaries[item.email] ?? []}
        <section class="space-y-2 border border-border p-3" data-testid="pairing-import-account">
          <div class="space-y-1">
            <p class="break-all font-medium">{item.email}</p>
            <p class="text-sm text-muted-foreground">
              {#if item.status === 'new'}
                {item.server
                  ? $t('ui.account.scanPairing.newAccountServer', { server: item.server })
                  : $t('ui.account.scanPairing.newAccount')}
              {:else if item.status === 'existing'}
                {$t('ui.account.scanPairing.existing')}
              {:else}
                {$t('ui.account.scanPairing.skipped', { reason: item.reason })}
              {/if}
            </p>
          </div>

          {#if keys.length > 0}
            <p class="text-sm text-muted-foreground">
              {$t('ui.account.scanPairing.keysToAdd', { count: plan.pgp?.added.length ?? 0 })}
              {#if (plan.pgp?.duplicates.length ?? 0) > 0}
                {$t('ui.account.scanPairing.keysAlreadyHere', {
                  count: plan.pgp?.duplicates.length,
                })}
              {/if}
            </p>
            {#each keys as key (key.name + (key.fingerprint ?? ''))}
              <div class="flex items-start gap-2 border border-border p-2 text-sm">
                <KeyIcon class="mt-0.5 h-4 w-4 shrink-0" />
                <div class="min-w-0">
                  <p class="font-medium">{key.name}</p>
                  {#if key.error}
                    <p class="text-destructive">{key.error}</p>
                  {:else}
                    <p class="font-mono text-xs text-muted-foreground">
                      {key.shortId}{key.algorithm ? ` · ${key.algorithm}` : ''}
                    </p>
                    {#if key.userIds.length > 0}
                      <p class="truncate text-xs text-muted-foreground">{key.userIds[0]}</p>
                    {/if}
                  {/if}
                </div>
              </div>
            {/each}
            {#if (plan.pgp?.renamed.length ?? 0) > 0}
              <p class="text-xs text-muted-foreground">
                {$t('ui.account.scanPairing.renamed', { name: plan.pgp?.renamed[0].to })}
              </p>
            {/if}
          {/if}

          {#if plan.settings.length > 0 || plan.extras.length > 0}
            <p class="text-sm text-muted-foreground">
              {$t('ui.account.scanPairing.settingsChange', {
                count: plan.settings.length + plan.extras.length,
              })}
            </p>
            <ul class="text-sm">
              {#each plan.settings.slice(0, 6) as change (change.id)}
                <li class="text-muted-foreground">{settingLabel(change.id, $t)}</li>
              {/each}
            </ul>
          {/if}
        </section>
      {/each}

      {#if bundle?.src}
        <p class="text-xs text-muted-foreground">
          {$t('ui.account.scanPairing.source', { app: bundle.src.app, os: bundle.src.os })}
        </p>
      {/if}
    </div>

    <footer class="flex gap-2 border-t border-border p-4">
      <Button variant="ghost" class="flex-1" onclick={cancel}>{$t('common.cancel')}</Button>
      <Button class="flex-1" onclick={confirm} disabled={importable.length === 0}>
        {newAccounts.length > 1
          ? $t('ui.account.scanPairing.addMany', { count: newAccounts.length })
          : newAccounts.length === 1 || imports.length === 1
            ? $t('nav.addAccount')
            : $t('ui.account.scanPairing.addKeysAndSettings')}
      </Button>
    </footer>
  {:else if phase === 'results'}
    <div class="fe-mobile-page-scroll flex-1 space-y-3 overflow-y-auto p-4">
      <h2 class="text-lg font-semibold">
        {$t('ui.account.scanPairing.resultsTitle', {
          done: results.filter((result) => result.ok).length,
          total: results.length,
        })}
      </h2>
      {#each results as result (result.email)}
        <div class="flex items-start gap-2 border border-border p-3 text-sm">
          {#if result.ok}
            <CheckIcon class="mt-0.5 h-4 w-4 shrink-0" />
          {:else}
            <AlertCircle class="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
          {/if}
          <div class="min-w-0" data-testid="pairing-import-result">
            <p class="break-all font-medium">{result.email}</p>
            <p class="text-muted-foreground">
              {result.ok
                ? result.added
                  ? $t('ui.account.scanPairing.resultAdded')
                  : $t('ui.account.scanPairing.resultUpdated')
                : $t('ui.account.scanPairing.resultFailed', { error: result.error || '' })}
            </p>
          </div>
        </div>
      {/each}
    </div>

    <footer class="border-t border-border p-4">
      <Button class="w-full" onclick={finish}>{$t('ui.account.scanPairing.done')}</Button>
    </footer>
  {:else if phase === 'account' && accountQr}
    <div class="flex flex-1 flex-col justify-center gap-4 p-6">
      <div class="space-y-1">
        <h2 class="text-lg font-semibold">{$t('ui.account.scanPairing.signInTitle')}</h2>
        <p class="break-all font-medium">{accountQr.email}</p>
        <p class="text-sm text-muted-foreground">
          {$t('ui.account.scanPairing.signInHelp')}
        </p>
      </div>
    </div>

    <footer class="flex gap-2 border-t border-border p-4">
      <Button variant="ghost" class="flex-1" onclick={cancel}>{$t('common.cancel')}</Button>
      <Button class="flex-1" onclick={signInFromAccountQr}>
        {$t('ui.account.scanPairing.signIn')}
      </Button>
    </footer>
  {:else if phase === 'applying' || phase === 'opening' || phase === 'signing-in'}
    <div class="flex flex-1 items-center justify-center p-4">
      <p class="text-sm text-muted-foreground">
        {phase === 'opening'
          ? $t('ui.account.scanPairing.reading')
          : phase === 'signing-in'
            ? $t('ui.account.scanPairing.signingIn')
            : $t('ui.account.scanPairing.saving')}
      </p>
    </div>
  {:else if phase === 'done'}
    <div class="flex flex-1 flex-col items-center justify-center gap-2 p-4">
      <CheckIcon class="h-8 w-8" />
      <p class="text-sm">{$t('ui.account.scanPairing.added')}</p>
    </div>
  {:else}
    <div class="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
      <AlertCircle class="h-8 w-8 text-destructive" />
      <p class="text-sm">{error}</p>
      <div class="flex gap-2">
        <Button variant="ghost" onclick={cancel}>{$t('common.cancel')}</Button>
        <Button onclick={start}>{$t('common.tryAgain')}</Button>
      </div>
    </div>
  {/if}
</div>
