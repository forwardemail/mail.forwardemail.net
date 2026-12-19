<script lang="ts">
  import { onMount } from 'svelte';
  import { Button } from '$lib/components/ui/button';
  import * as Alert from '$lib/components/ui/alert';
  import * as Card from '$lib/components/ui/card';
  import * as Dialog from '$lib/components/ui/dialog';
  import AlertCircle from '@lucide/svelte/icons/alert-circle';
  import Bell from '@lucide/svelte/icons/bell';
  import BellOff from '@lucide/svelte/icons/bell-off';
  import CheckCircle from '@lucide/svelte/icons/check-circle';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Laptop from '@lucide/svelte/icons/laptop';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import Smartphone from '@lucide/svelte/icons/smartphone';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Wrench from '@lucide/svelte/icons/wrench';
  import { i18n, t } from '../../utils/i18n';
  import {
    allowBrowserNotifications,
    deregisterCurrentDevicePush,
    getPushNotificationStatus,
    openNotificationSettings,
    registerCurrentDevicePush,
    removePushRegistration,
    reregisterCurrentDevicePush,
    selectFcmPushProvider,
    selectUnifiedPushDistributor,
    subscribePushStatus,
  } from '../../utils/push-notifications.js';
  import type {
    PushHealth,
    PushManagementCode,
    PushManagementResult,
    PushNotificationStatus,
    PushRegistrationStatus,
  } from '../../utils/push-notifications.js';

  interface ToastApi {
    show?: (message: string, type?: string) => void;
  }

  interface Props {
    toasts?: ToastApi | null;
    openExternal: (url: string) => Promise<void> | void;
  }

  type Confirmation =
    { action: 'deregister' } | { action: 'remove'; registration: PushRegistrationStatus };

  let { toasts = null, openExternal }: Props = $props();
  let status = $state<PushNotificationStatus | null>(null);
  let loading = $state(true);
  let activeAction = $state('');
  let error = $state('');
  // Native or server reason behind the last failed action, shown under the
  // summary so a failure is diagnosable instead of a generic retry prompt.
  let errorDetail = $state('');
  // Set when iOS or macOS will no longer show the permission prompt, so the
  // only way forward is the system settings app.
  let showOpenSettings = $state(false);
  let confirmationOpen = $state(false);
  let confirmation = $state<Confirmation | null>(null);
  let refreshSequence = 0;
  // Bumped when the translations load or change, so text read through tr()
  // renders again.
  let localeVersion = $state(0);

  const tr = (key: string): string => {
    void localeVersion;
    return String(i18n.t(`browserNotifications.${key}`));
  };

  const healthMeta: Record<PushHealth, { label: string; description: string; badgeClass: string }> =
    $derived({
      active: {
        label: $t('ui.cards.push.health.active'),
        description: $t('ui.cards.push.health.activeDescription'),
        badgeClass: 'border-state-success/30 bg-state-success/10 text-state-success',
      },
      'not-registered': {
        label: $t('ui.cards.push.health.notRegistered'),
        description: $t('ui.cards.push.health.notRegisteredDescription'),
        badgeClass: 'border-border bg-muted text-muted-foreground',
      },
      'needs-repair': {
        label: $t('ui.cards.push.health.needsRepair'),
        description: $t('ui.cards.push.health.needsRepairDescription'),
        badgeClass: 'border-state-caution/30 bg-state-caution/10 text-state-caution',
      },
      'permission-not-granted': {
        label: $t('ui.cards.push.health.permissionNotGranted'),
        description: $t('ui.cards.push.health.permissionNotGrantedDescription'),
        badgeClass: 'border-state-caution/30 bg-state-caution/10 text-state-caution',
      },
      'needs-distributor': {
        label: $t('ui.cards.push.health.needsDistributor'),
        description: $t('ui.cards.push.health.needsDistributorDescription'),
        badgeClass: 'border-state-caution/30 bg-state-caution/10 text-state-caution',
      },
      'server-unavailable': {
        label: $t('ui.cards.push.health.serverUnavailable'),
        description: $t('ui.cards.push.health.serverUnavailableDescription'),
        badgeClass: 'border-state-caution/30 bg-state-caution/10 text-state-caution',
      },
      unsupported: {
        label: $t('ui.cards.push.health.unsupported'),
        description: $t('ui.cards.push.health.unsupportedDescription'),
        badgeClass: 'border-border bg-muted text-muted-foreground',
      },
    });

  const permissionLabel = (value: PushNotificationStatus['permission']) => {
    switch (value) {
      case 'granted':
        return $t('ui.cards.push.permission.allowed');
      case 'not-granted':
        return $t('ui.cards.push.permission.notAllowed');
      case 'unsupported':
        return $t('ui.cards.push.permission.notApplicable');
      default:
        return $t('ui.cards.push.permission.unknown');
    }
  };

  const formatDate = (value: string | null, fallback = $t('ui.cards.push.notYet')) => {
    if (!value) return fallback;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return fallback;
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  };

  const isMacOS = () => status?.platform === 'macos';
  const isWeb = () => status?.platform === 'web';

  // The browser build shows new mail itself while it is open when Web Push
  // cannot deliver it. Say which way this browser works, and what the user
  // can do when nothing can show a notification.
  const browserNotice = $derived.by(() => {
    const state = status?.browserNotifications;
    if (!status || !state || !status.authenticated || status.demo) return null;
    switch (state.mode) {
      case 'fallback':
        return {
          icon: 'on',
          text: status.supported
            ? `${tr('pushNotReceiving')} ${tr('fallbackActive')}`
            : tr('fallbackActive'),
          hint:
            state.pushFailure === 'push-service-unavailable' && !error ? tr('pushServiceHint') : '',
          allow: false,
        };
      case 'needs-permission':
        // A browser with Web Push asks from "Allow & register this device".
        return status.supported
          ? null
          : { icon: 'off', text: tr('needsPermission'), hint: '', allow: true };
      case 'blocked':
        return { icon: 'off', text: tr('blocked'), hint: '', allow: false };
      case 'unavailable':
        return { icon: 'off', text: tr('unavailable'), hint: '', allow: false };
      default:
        return null;
    }
  });

  // Without Web Push the browser permission still decides whether the open
  // app can show a notification, so show that one.
  const shownPermission = (): PushNotificationStatus['permission'] => {
    const state = status?.browserNotifications;
    if (!status || status.supported || !isWeb() || !state) return status?.permission ?? 'unknown';
    if (state.permission === 'granted') return 'granted';
    if (state.permission === 'unsupported') return 'unsupported';
    return 'not-granted';
  };

  const actionError = (code: PushManagementCode) => {
    switch (code) {
      case 'authentication-required':
        return $t('ui.cards.push.errors.signInFirst');
      case 'demo-mode':
        return $t('ui.cards.push.errors.demoMode');
      case 'permission-denied':
        return isWeb()
          ? $t('ui.cards.push.errors.permissionDeniedWeb')
          : $t('ui.cards.push.errors.permissionDenied');
      case 'permission-blocked':
        return isMacOS()
          ? $t('ui.cards.push.errors.permissionBlockedMac')
          : $t('ui.cards.push.errors.permissionBlocked');
      case 'token-unavailable':
        return isWeb()
          ? $t('ui.cards.push.errors.tokenUnavailableWeb')
          : $t('ui.cards.push.errors.tokenUnavailable');
      case 'server-rejected':
        return $t('ui.cards.push.errors.serverRejected');
      case 'push-service-unavailable':
        return $t('ui.cards.push.errors.pushServiceUnavailable');
      case 'registration-timeout':
        return $t('ui.cards.push.errors.registrationTimeout');
      case 'distributor-required':
        return $t('ui.cards.push.errors.distributorRequired');
      case 'server-unavailable':
        return $t('ui.cards.push.errors.serverUnavailable');
      case 'deregistration-failed':
        return $t('ui.cards.push.errors.deregistrationFailed');
      case 'unsupported':
        return isMacOS()
          ? $t('ui.cards.push.errors.unsupportedMac')
          : isWeb()
            ? $t('ui.cards.push.errors.unsupportedWeb')
            : $t('ui.cards.push.errors.unsupported');
      default:
        return $t('ui.cards.push.errors.registrationFailed');
    }
  };

  const refreshStatus = async (showLoading = true) => {
    const sequence = ++refreshSequence;
    if (showLoading) loading = true;
    try {
      const next = await getPushNotificationStatus();
      if (sequence !== refreshSequence) return;
      status = next;
      error = '';
    } catch (err) {
      if (sequence !== refreshSequence) return;
      error = err instanceof Error ? err.message : $t('ui.cards.push.errors.loadFailed');
    } finally {
      if (sequence === refreshSequence) loading = false;
    }
  };

  const applyResult = (result: PushManagementResult, successMessage: string) => {
    status = result.status;
    if (result.ok) {
      error = '';
      errorDetail = '';
      showOpenSettings = false;
      toasts?.show?.(successMessage, 'success');
      return;
    }

    error = actionError(result.code);
    errorDetail =
      typeof result.detail === 'string' && result.detail && result.detail !== error
        ? result.detail
        : '';
    showOpenSettings =
      (result.status?.platform === 'ios' || result.status?.platform === 'macos') &&
      (result.code === 'permission-blocked' || result.code === 'permission-denied');
    toasts?.show?.(error, 'error');
  };

  const openSystemSettings = async () => {
    if (!(await openNotificationSettings())) {
      error = isMacOS() ? $t('ui.cards.push.openSettingsMac') : $t('ui.cards.push.openSettingsIos');
    }
  };

  const runAction = async (name: string, operation: () => Promise<void>) => {
    if (activeAction) return;
    activeAction = name;
    error = '';
    errorDetail = '';
    showOpenSettings = false;
    try {
      await operation();
    } catch (err) {
      error = err instanceof Error ? err.message : $t('ui.cards.push.errors.actionFailed');
      toasts?.show?.(error, 'error');
    } finally {
      activeAction = '';
    }
  };

  // Runs from the button click: the browser shows its prompt only then.
  const allowNotifications = () =>
    runAction('allow-browser', async () => {
      const permission = await allowBrowserNotifications();
      toasts?.show?.(
        permission === 'granted' ? tr('allowed') : tr('notAllowed'),
        permission === 'granted' ? 'success' : 'info',
      );
      await refreshStatus(false);
    });

  const registerDevice = () =>
    runAction('register', async () => {
      applyResult(await registerCurrentDevicePush(), $t('ui.cards.push.toasts.registered'));
    });

  const reregisterDevice = () =>
    runAction('reregister', async () => {
      applyResult(await reregisterCurrentDevicePush(), $t('ui.cards.push.toasts.reregistered'));
    });

  const requestDeregister = () => {
    confirmation = { action: 'deregister' };
    confirmationOpen = true;
  };

  const requestRemove = (registration: PushRegistrationStatus) => {
    confirmation = { action: 'remove', registration };
    confirmationOpen = true;
  };

  const confirmDestructiveAction = async () => {
    const pending = confirmation;
    confirmationOpen = false;
    confirmation = null;
    if (!pending) return;

    if (pending.action === 'deregister') {
      await runAction('deregister', async () => {
        applyResult(await deregisterCurrentDevicePush(), $t('ui.cards.push.toasts.deregistered'));
      });
      return;
    }

    await runAction(`remove:${pending.registration.id}`, async () => {
      applyResult(
        await removePushRegistration(pending.registration.id),
        $t('ui.cards.push.toasts.removed'),
      );
    });
  };

  const chooseUnifiedPush = () =>
    runAction('provider', async () => {
      if (!(await selectUnifiedPushDistributor())) {
        throw new Error($t('ui.cards.push.errors.noDistributor'));
      }
      applyResult(
        await registerCurrentDevicePush(),
        $t('ui.cards.push.toasts.unifiedPushSelected'),
      );
    });

  const chooseFcm = () =>
    runAction('provider', async () => {
      if (!(await selectFcmPushProvider())) {
        throw new Error($t('ui.cards.push.errors.fcmInit'));
      }
      const next = await getPushNotificationStatus();
      status = next;
      if (next.health !== 'active') {
        error = actionError(
          next.health === 'server-unavailable' ? 'server-unavailable' : 'registration-failed',
        );
        toasts?.show?.(error, 'error');
        return;
      }
      toasts?.show?.($t('ui.cards.push.toasts.fcmSelected'), 'success');
    });

  const openDistributorDirectory = async () => {
    try {
      await openExternal('https://unifiedpush.org/users/distributors/');
    } catch (err) {
      error = err instanceof Error ? err.message : $t('ui.cards.push.errors.directoryFailed');
    }
  };

  const canManage = () => Boolean(status?.supported && status.authenticated && !status.demo);

  const hasCurrentDeviceState = () =>
    Boolean(status?.currentRegistration || status?.localTokenPresent || status?.initialized);

  const canChooseUnifiedPush = () =>
    status?.platform === 'android' &&
    status.androidProviderMode !== 'fcm' &&
    status.unifiedPush !== null;

  const canChooseFcm = () =>
    status?.platform === 'android' && status.androidProviderMode !== 'unified-push';

  onMount(() => {
    void refreshStatus();
    const stopLocale = i18n.onChange(() => {
      localeVersion += 1;
    });
    const stopStatus = subscribePushStatus(() => {
      if (!activeAction) void refreshStatus(false);
    });
    return () => {
      stopLocale();
      stopStatus();
    };
  });
</script>

<Card.Root aria-busy={loading || Boolean(activeAction)}>
  <Card.Header>
    <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div class="space-y-1.5">
        <Card.Title class="flex items-center gap-2">
          <Bell class="h-5 w-5" />
          {$t('ui.cards.push.title')}
        </Card.Title>
        <Card.Description>
          {$t('ui.cards.push.description')}
        </Card.Description>
      </div>
      {#if status}
        <span
          class={`inline-flex w-fit items-center rounded-full border px-2.5 py-1 text-xs font-medium ${healthMeta[status.health].badgeClass}`}
          data-testid="push-health-badge"
        >
          {healthMeta[status.health].label}
        </span>
      {/if}
    </div>
  </Card.Header>

  <Card.Content class="space-y-5">
    <div class="min-h-5 text-sm text-muted-foreground" aria-live="polite">
      {#if loading && !status}
        {$t('ui.cards.push.checking')}
      {:else if activeAction}
        {$t('ui.cards.push.updating')}
      {:else if status}
        {healthMeta[status.health].description}
      {/if}
    </div>

    {#if error}
      <Alert.Root variant="destructive">
        <AlertCircle class="h-4 w-4" />
        <Alert.Description>
          <p>{error}</p>
          {#if errorDetail}
            <p class="mt-1 break-words font-mono text-xs" data-testid="push-error-detail">
              {errorDetail}
            </p>
          {/if}
          {#if showOpenSettings}
            <Button class="mt-3" size="sm" variant="outline" onclick={openSystemSettings}>
              <ExternalLink class="mr-2 h-4 w-4" />
              {$t('ui.cards.push.openSettings')}
            </Button>
          {/if}
        </Alert.Description>
      </Alert.Root>
    {/if}

    {#if status}
      {#if !status.supported}
        <Alert.Root>
          <AlertCircle class="h-4 w-4" />
          <Alert.Description>
            {#if status.platform === 'macos'}
              {$t('ui.cards.push.unsupportedMac')}
            {:else if status.platform === 'web'}
              {$t('ui.cards.push.unsupportedWeb')}
            {:else}
              {$t('ui.cards.push.unsupportedOther')}
            {/if}
          </Alert.Description>
        </Alert.Root>
      {:else if !status.authenticated}
        <Alert.Root>
          <AlertCircle class="h-4 w-4" />
          <Alert.Description>
            {$t('ui.cards.push.errors.signInFirst')}
          </Alert.Description>
        </Alert.Root>
      {:else if status.demo}
        <Alert.Root>
          <AlertCircle class="h-4 w-4" />
          <Alert.Description>
            {$t('ui.cards.push.demoNotice')}
          </Alert.Description>
        </Alert.Root>
      {:else if status.permission === 'not-granted' && status.browserNotifications?.mode !== 'blocked'}
        <Alert.Root>
          <BellOff class="h-4 w-4" />
          <Alert.Description>
            {#if status.provider === 'unified-push'}
              {$t('ui.cards.push.permissionUnifiedPush')}
            {:else if status.platform === 'web'}
              {$t('ui.cards.push.permissionWeb')}
            {:else}
              {$t('ui.cards.push.permissionNative')}
            {/if}
          </Alert.Description>
        </Alert.Root>
      {/if}

      {#if browserNotice}
        <Alert.Root data-testid="browser-notifications-notice">
          {#if browserNotice.icon === 'on'}
            <Bell class="h-4 w-4" />
          {:else}
            <BellOff class="h-4 w-4" />
          {/if}
          <Alert.Description>
            <p>{browserNotice.text}</p>
            {#if browserNotice.hint}
              <p class="mt-1">{browserNotice.hint}</p>
            {/if}
            {#if browserNotice.allow}
              <Button
                class="mt-3"
                size="sm"
                onclick={allowNotifications}
                disabled={Boolean(activeAction)}
              >
                <Bell class="mr-2 h-4 w-4" />
                {tr('allow')}
              </Button>
            {/if}
          </Alert.Description>
        </Alert.Root>
      {/if}

      <dl class="grid gap-3 text-sm sm:grid-cols-2" data-testid="push-status-summary">
        <div class="rounded-md border p-3">
          <dt class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {$t('ui.cards.push.platform')}
          </dt>
          <dd class="mt-1 flex items-center gap-2 font-medium">
            {#if status.platform === 'macos' || status.platform === 'web'}
              <Laptop class="h-4 w-4 text-muted-foreground" />
            {:else}
              <Smartphone class="h-4 w-4 text-muted-foreground" />
            {/if}
            {status.platform === 'ios'
              ? 'iOS'
              : status.platform === 'android'
                ? 'Android'
                : status.platform === 'macos'
                  ? 'macOS'
                  : status.platform === 'web'
                    ? $t('ui.cards.push.thisBrowser')
                    : $t('ui.cards.push.health.unsupported')}
          </dd>
        </div>
        <div class="rounded-md border p-3">
          <dt class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {$t('ui.cards.push.provider')}
          </dt>
          <dd class="mt-1 font-medium">
            {status.providerLabel || $t('ui.cards.push.notSelected')}
          </dd>
        </div>
        <div class="rounded-md border p-3">
          <dt class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {$t('ui.cards.push.notificationPermission')}
          </dt>
          <dd class="mt-1 font-medium">{permissionLabel(shownPermission())}</dd>
        </div>
        <div class="rounded-md border p-3">
          <dt class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {$t('ui.cards.push.currentDevice')}
          </dt>
          <dd class="mt-1 font-medium">
            {status.currentRegistration
              ? $t('ui.cards.push.registered')
              : $t('ui.cards.push.notConfirmed')}
          </dd>
        </div>
        <div class="rounded-md border p-3">
          <dt class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {$t('ui.cards.push.tokenFingerprint')}
          </dt>
          <dd class="mt-1 font-mono font-medium" data-testid="push-token-fingerprint">
            {status.currentRegistration?.tokenFingerprint ||
              status.localTokenFingerprint ||
              $t('ui.cards.push.notAvailable')}
          </dd>
        </div>
        <div class="rounded-md border p-3">
          <dt class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {$t('ui.cards.push.lastServerActivity')}
          </dt>
          <dd class="mt-1 font-medium">
            {formatDate(
              status.currentRegistration?.lastUsedAt || null,
              $t('ui.cards.push.notDelivered'),
            )}
          </dd>
        </div>
      </dl>

      {#if status.currentRegistration && status.currentRegistration.failureCount > 0}
        <p class="text-xs text-muted-foreground">
          {$t('ui.cards.push.recentFailures', {
            count: status.currentRegistration.failureCount,
          })}
        </p>
      {/if}

      <div class="flex flex-wrap gap-2" aria-label={$t('ui.cards.push.controls')}>
        {#if canManage() && !hasCurrentDeviceState() && status.health !== 'needs-distributor'}
          <Button onclick={registerDevice} disabled={Boolean(activeAction)}>
            <Bell class="mr-2 h-4 w-4" />
            {status.permission === 'not-granted'
              ? $t('ui.cards.push.allowRegister')
              : $t('ui.cards.push.register')}
          </Button>
        {:else if canManage() && hasCurrentDeviceState()}
          <Button onclick={reregisterDevice} disabled={Boolean(activeAction)}>
            <Wrench class="mr-2 h-4 w-4" />
            {status.health === 'needs-repair'
              ? $t('ui.cards.push.repair')
              : $t('ui.cards.push.reregister')}
          </Button>
          <Button
            variant="destructive"
            onclick={requestDeregister}
            disabled={Boolean(activeAction)}
          >
            <BellOff class="mr-2 h-4 w-4" />
            {$t('ui.cards.push.deregister')}
          </Button>
        {/if}
        <Button
          variant="outline"
          onclick={() => refreshStatus()}
          disabled={loading || Boolean(activeAction)}
        >
          <RefreshCw class={`mr-2 h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          {$t('ui.cards.push.refresh')}
        </Button>
      </div>

      {#if status.platform === 'android'}
        <div class="space-y-3 rounded-md border p-4" data-testid="android-push-provider-controls">
          <div>
            <h3 class="text-sm font-semibold">{$t('ui.cards.push.androidProvider')}</h3>
            <p class="mt-1 text-xs text-muted-foreground">
              {#if status.androidProviderMode === 'auto'}
                {$t('ui.cards.push.buildAuto')}
              {:else if status.androidProviderMode === 'unified-push'}
                {$t('ui.cards.push.buildUnifiedPush')}
              {:else}
                {$t('ui.cards.push.buildFcm')}
              {/if}
            </p>
          </div>

          {#if canChooseUnifiedPush() && status.provider === 'unified-push'}
            <dl class="grid gap-2 text-sm sm:grid-cols-2">
              <div>
                <dt class="text-muted-foreground">{$t('ui.cards.push.distributor')}</dt>
                <dd class="font-medium">
                  {status.unifiedPush?.distributor || $t('ui.cards.push.noneSelected')}
                </dd>
              </div>
              <div>
                <dt class="text-muted-foreground">{$t('ui.cards.push.compatibleApps')}</dt>
                <dd class="font-medium">
                  {$t('ui.cards.push.installed', {
                    count: status.unifiedPush?.availableDistributors?.length || 0,
                  })}
                </dd>
              </div>
              <div>
                <dt class="text-muted-foreground">{$t('ui.cards.push.localSubscription')}</dt>
                <dd class="font-medium">
                  {status.unifiedPush?.subscription
                    ? $t('ui.cards.push.available')
                    : $t('ui.cards.push.notAvailable')}
                </dd>
              </div>
            </dl>
          {/if}

          <div class="flex flex-wrap gap-2">
            {#if canChooseUnifiedPush()}
              <Button
                variant="outline"
                onclick={chooseUnifiedPush}
                disabled={!canManage() || Boolean(activeAction)}
              >
                {status.provider === 'unified-push'
                  ? $t('ui.cards.push.chooseDistributor')
                  : $t('ui.cards.push.useUnifiedPush')}
              </Button>
              <Button
                variant="ghost"
                onclick={openDistributorDirectory}
                disabled={Boolean(activeAction)}
              >
                <ExternalLink class="mr-2 h-4 w-4" />
                {$t('ui.cards.push.findDistributor')}
              </Button>
            {/if}
            {#if canChooseFcm() && status.provider !== 'fcm'}
              <Button
                variant="outline"
                onclick={chooseFcm}
                disabled={!canManage() || Boolean(activeAction)}
              >
                {$t('ui.cards.push.useFcm')}
              </Button>
            {/if}
          </div>
        </div>
      {/if}

      {#if status.otherRegistrations.length > 0}
        <details class="rounded-md border" data-testid="other-push-registrations">
          <summary class="cursor-pointer px-4 py-3 text-sm font-medium">
            {$t('ui.cards.push.otherRegistrations', { count: status.otherRegistrations.length })}
          </summary>
          <div class="space-y-3 border-t p-4">
            <p class="text-xs text-muted-foreground">
              {$t('ui.cards.push.otherHelp')}
            </p>
            {#each status.otherRegistrations as registration (registration.id)}
              <div
                class="flex flex-col gap-3 rounded-md border p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div class="min-w-0 text-sm">
                  <div class="font-medium">
                    {registration.deviceName || $t('ui.cards.push.unnamedDevice')} · {registration.providerLabel}
                  </div>
                  <div class="mt-1 break-words text-xs text-muted-foreground">
                    {$t('ui.cards.push.fingerprint')}
                    <span class="font-mono">
                      {registration.tokenFingerprint || $t('ui.cards.push.unavailable')}
                    </span>
                    · {$t('ui.cards.push.lastActivity', {
                      date: formatDate(registration.lastUsedAt),
                    })}
                    · {$t('ui.cards.push.failures', { count: registration.failureCount })}
                  </div>
                  {#if registration.expiresAt}
                    <div class="mt-1 text-xs text-muted-foreground">
                      {$t('ui.cards.push.expires', { date: formatDate(registration.expiresAt) })}
                    </div>
                  {/if}
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onclick={() => requestRemove(registration)}
                  disabled={Boolean(activeAction)}
                  aria-label={$t('ui.cards.push.removeFor', {
                    device: registration.deviceName || registration.providerLabel,
                  })}
                >
                  <Trash2 class="mr-2 h-4 w-4" />
                  {$t('ui.cards.push.remove')}
                </Button>
              </div>
            {/each}
          </div>
        </details>
      {/if}

      <p class="text-xs text-muted-foreground">
        {$t('ui.cards.push.tokenNote')}
      </p>
    {/if}
  </Card.Content>
</Card.Root>

<Dialog.Root bind:open={confirmationOpen}>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>
        {confirmation?.action === 'deregister'
          ? $t('ui.cards.push.confirmDeregisterTitle')
          : $t('ui.cards.push.confirmRemoveTitle')}
      </Dialog.Title>
      <Dialog.Description>
        {#if confirmation?.action === 'deregister'}
          {$t('ui.cards.push.confirmDeregisterBody')}
        {:else}
          {$t('ui.cards.push.confirmRemoveBody', {
            device: confirmation?.registration.deviceName || $t('ui.cards.push.thisDevice'),
          })}
        {/if}
      </Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button
        variant="ghost"
        onclick={() => {
          confirmationOpen = false;
          confirmation = null;
        }}
      >
        {$t('common.cancel')}
      </Button>
      <Button variant="destructive" onclick={confirmDestructiveAction}>
        {confirmation?.action === 'deregister'
          ? $t('ui.cards.push.deregisterDevice')
          : $t('ui.cards.push.removeRegistration')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
