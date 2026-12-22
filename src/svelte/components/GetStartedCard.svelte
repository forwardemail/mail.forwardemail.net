<script lang="ts">
  import { onMount } from 'svelte';
  import * as Card from '$lib/components/ui/card';
  import { Button } from '$lib/components/ui/button';
  import CheckCircle from '@lucide/svelte/icons/check-circle';
  import Circle from '@lucide/svelte/icons/circle';
  import { Local } from '../../utils/storage.js';
  import { t } from '../../utils/i18n';
  import { isTauri } from '../../utils/platform.js';
  import { isDemoMode } from '../../utils/demo-mode.js';
  import {
    getPushNotificationStatus,
    subscribePushStatus,
  } from '../../utils/push-notifications.js';
  import { firstRunStage, isExistingDevice, startTour } from '../../stores/firstRun';
  import { templates } from '../../stores/templatesStore';
  import { isSignatureEmpty } from '../../utils/signature';
  import {
    getEffectiveSettingValue,
    LocalSettings,
    setSettingValue,
    localSettingsVersion,
  } from '../../stores/settingsStore';
  import {
    isThemeChosen,
    resolveNotificationComplete,
    shouldShowGetStarted,
    type PushPermission,
  } from '../../utils/get-started';

  /**
   * The card stays routing-agnostic: the empty inbox navigates to the settings
   * page while Settings itself just switches sections, so each host passes the
   * behavior in. 'notifications' is an anchor inside the General section, not a
   * section of its own, so hosts scroll to it rather than switching.
   */
  let {
    onNavigate,
    visible = $bindable(false),
  }: {
    onNavigate: (target: 'notifications' | 'appearance' | 'signature' | 'templates') => void;
    /** Reports whether the card is showing, so a host can adjust its own copy. */
    visible?: boolean;
  } = $props();

  const webPermission = () =>
    typeof Notification !== 'undefined' ? Notification.permission : null;

  let notificationsComplete = $state(false);

  // localSettingsVersion bumps on every setSettingValue, so both the theme
  // choice and the dismissal re-derive without extra wiring.
  const dismissed = $derived.by(() => {
    void $localSettingsVersion;
    return Boolean(getEffectiveSettingValue('get_started_dismissed'));
  });
  const themeComplete = $derived.by(() => {
    void $localSettingsVersion;
    return isThemeChosen(Local.get('theme'));
  });

  const signatureComplete = $derived.by(() => {
    void $localSettingsVersion;
    const signature = LocalSettings.getSignature();
    return signature.enabled && !isSignatureEmpty(signature);
  });
  // Someone who used the app before there was a setup knows their way: a card
  // they had finished does not come back with two more things to do.
  const newcomer = $derived.by(() => {
    void $localSettingsVersion;
    return !isExistingDevice();
  });

  const steps = $derived([
    {
      id: 'notifications' as const,
      label: $t('ui.mail.getStarted.notificationsLabel'),
      description: $t('ui.mail.getStarted.notificationsDescription'),
      complete: notificationsComplete,
    },
    {
      id: 'appearance' as const,
      label: $t('ui.mail.getStarted.appearanceLabel'),
      description: $t('ui.mail.getStarted.appearanceDescription'),
      complete: themeComplete,
    },
    ...(newcomer
      ? [
          {
            id: 'signature' as const,
            label: $t('ui.mail.getStarted.signatureLabel'),
            description: $t('ui.mail.getStarted.signatureDescription'),
            complete: signatureComplete,
          },
          {
            id: 'templates' as const,
            label: $t('ui.mail.getStarted.templateLabel'),
            description: $t('ui.mail.getStarted.templateDescription'),
            complete: $templates.length > 0,
          },
        ]
      : []),
  ]);

  const show = $derived(shouldShowGetStarted({ dismissed, demoMode: isDemoMode(), items: steps }));

  $effect(() => {
    visible = show;
  });

  const refreshNotifications = () => {
    notificationsComplete = resolveNotificationComplete(null, webPermission());
    if (isTauri) {
      // Read-only status probe, fired after mount so no plugin call ever sits
      // on the page-load path.
      void getPushNotificationStatus()
        .then((status) => {
          notificationsComplete = resolveNotificationComplete(
            ((status as { permission?: string } | null)?.permission as PushPermission) ?? null,
            webPermission(),
          );
        })
        .catch(() => {
          // Status is best effort; the item just stays incomplete.
        });
    }
  };

  // Notifications can be turned on while the card is up: in the setup over it,
  // or further down in Settings.
  $effect(() => {
    void $firstRunStage;
    refreshNotifications();
  });
  onMount(() => subscribePushStatus(refreshNotifications));

  const dismiss = () => {
    void setSettingValue('get_started_dismissed', true);
  };
</script>

{#if show}
  <Card.Root data-testid="get-started-card">
    <Card.Header>
      <Card.Title>{$t('ui.mail.getStarted.title')}</Card.Title>
      <Card.Description>{$t('ui.mail.getStarted.description')}</Card.Description>
    </Card.Header>
    <Card.Content class="space-y-4">
      {#each steps as step (step.id)}
        <div class="flex items-center justify-between gap-4">
          <div class="flex items-start gap-3">
            {#if step.complete}
              <CheckCircle class="mt-0.5 h-5 w-5 shrink-0 text-state-success" />
            {:else}
              <Circle class="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
            {/if}
            <div class="min-w-0 text-left">
              <div class="font-medium">{step.label}</div>
              <p class="text-sm text-muted-foreground">{step.description}</p>
            </div>
          </div>
          {#if !step.complete}
            <Button variant="outline" size="sm" onclick={() => onNavigate(step.id)}>
              {$t('ui.mail.getStarted.openSettings')}
            </Button>
          {/if}
        </div>
      {/each}
    </Card.Content>
    <Card.Footer class="gap-2">
      {#if newcomer}
        <Button variant="ghost" size="sm" onclick={startTour}>{$t('firstRun.takeTour')}</Button>
      {/if}
      <Button variant="ghost" size="sm" onclick={dismiss}>{$t('ui.mail.toasts.dismiss')}</Button>
    </Card.Footer>
  </Card.Root>
{/if}
