<script lang="ts">
  /**
   * New mail on other providers while the phone app is in the background
   * (backends/mail-background.ts). Shown in the phone apps only, when an
   * account on another provider is signed in.
   */
  import { onMount } from 'svelte';
  import { Button } from '$lib/components/ui/button';
  import * as Card from '$lib/components/ui/card';
  import { invokeEngine } from '../../backends/engine-bridge';
  import {
    BACKGROUND_INTERVALS,
    BACKGROUND_THRESHOLDS,
    backgroundStatus,
    loadBackgroundOptions,
    setBackgroundMode,
    setBackgroundOptions,
    type BackgroundMode,
    type BackgroundOptions,
    type BackgroundStatus,
  } from '../../backends/mail-background';
  import type { NotificationToastHost } from '../../utils/notification-manager.js';
  import { t } from '../../utils/i18n';

  let { toasts }: { toasts?: NotificationToastHost | null } = $props();

  let status = $state<BackgroundStatus | null>(null);
  let options = $state<BackgroundOptions>(loadBackgroundOptions());
  let busy = $state(false);
  // Counts the changes tried. A checkbox, radio button or list changes
  // itself when tapped, so after a change the phone refused they are drawn
  // again from what is really on.
  let tried = $state(0);

  const refresh = async () => {
    status = await backgroundStatus();
  };

  onMount(() => {
    refresh();
    // The user may change what the system allows, and the battery changes.
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  });

  const WAYS: Record<Exclude<BackgroundMode, 'off'>, { label: string; detail: string }> = $derived({
    periodic: {
      label: $t('ui.cards.backgroundMail.periodicLabel'),
      detail: $t('ui.cards.backgroundMail.periodicDetail'),
    },
    watch: {
      label: $t('ui.cards.backgroundMail.watchLabel'),
      detail: $t('ui.cards.backgroundMail.watchDetail'),
    },
  });

  const on = $derived(Boolean(status && status.mode !== 'off'));
  const canConnect = $derived(Boolean(status?.modes.includes('watch')));
  // iOS decides when a refresh runs; the time chosen is the soonest.
  const systemDecides = $derived(status?.refresh !== undefined);

  const attempt = async (change: () => Promise<unknown>) => {
    if (busy) return;
    busy = true;
    try {
      await change();
    } catch (err) {
      toasts?.show?.(
        (err as Error)?.message || $t('ui.cards.backgroundMail.changeFailed'),
        'error',
      );
    } finally {
      options = loadBackgroundOptions();
      await refresh();
      busy = false;
      tried += 1;
    }
  };

  const turn = (wanted: boolean) =>
    attempt(() => setBackgroundMode(wanted ? (status?.modes[0] ?? 'periodic') : 'off'));

  const choose = (mode: BackgroundMode) => {
    if (status?.mode === mode) return;
    return attempt(() => setBackgroundMode(mode));
  };

  const set = (change: Partial<BackgroundOptions>) =>
    attempt(() => setBackgroundOptions({ ...options, ...change }));

  const every = (minutes: number) =>
    minutes < 60
      ? $t('ui.cards.backgroundMail.everyMinutes', { count: minutes })
      : minutes === 60
        ? $t('ui.cards.backgroundMail.everyHour')
        : $t('ui.cards.backgroundMail.everyHours', { count: minutes / 60 });

  const openBatterySettings = () => {
    invokeEngine<void>('mail_background_battery', {}).catch(() => {
      toasts?.show?.($t('ui.cards.backgroundMail.openBatterySettings'), 'info');
    });
  };

  // What the phone is doing right now, in a sentence.
  const now = $derived.by(() => {
    if (!status || status.mode === 'off') return '';
    const battery = status.batteryLevel
      ? $t('ui.cards.backgroundMail.batteryAt', { level: status.batteryLevel })
      : $t('ui.cards.backgroundMail.battery');
    if (status.paused) return $t('ui.cards.backgroundMail.lowPaused', { battery });
    if (status.low && status.minutes) {
      return $t(
        status.mode === 'watch'
          ? 'ui.cards.backgroundMail.lowCheckingClosed'
          : 'ui.cards.backgroundMail.lowChecking',
        { battery, every: every(status.minutes) },
      );
    }
    return '';
  });

  const lastCheck = $derived.by(() => {
    if (!status || status.mode === 'off' || !status.lastCheck) return '';
    const minutes = Math.max(0, Math.round((Date.now() - status.lastCheck) / 60000));
    if (minutes < 1) return $t('ui.cards.backgroundMail.lastCheckedNow');
    if (minutes < 60) {
      return $t(
        minutes === 1
          ? 'ui.cards.backgroundMail.lastCheckedMinute'
          : 'ui.cards.backgroundMail.lastCheckedMinutes',
        { count: minutes },
      );
    }
    const hours = Math.round(minutes / 60);
    return $t(
      hours === 1
        ? 'ui.cards.backgroundMail.lastCheckedHour'
        : 'ui.cards.backgroundMail.lastCheckedHours',
      { count: hours },
    );
  });

  // The look of the app's text fields, for the native dropdowns here.
  const field =
    'w-full h-9 border border-input bg-surface-sunken pl-3 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50';
</script>

{#if status && status.modes.length > 0}
  <Card.Root data-testid="background-mail">
    <Card.Header>
      <Card.Title>{$t('ui.cards.backgroundMail.title')}</Card.Title>
      <Card.Description>
        {$t('ui.cards.backgroundMail.description')}
      </Card.Description>
    </Card.Header>
    <Card.Content class="space-y-4">
      {#key tried}
        <label class="flex items-center gap-3">
          <input
            type="checkbox"
            checked={on}
            disabled={busy}
            onchange={(e) => turn((e.currentTarget as HTMLInputElement).checked)}
          />
          <span>{$t('ui.cards.backgroundMail.enable')}</span>
        </label>

        {#if on}
          {#if canConnect}
            <div
              role="radiogroup"
              aria-label={$t('ui.cards.backgroundMail.howLabel')}
              class="space-y-3"
            >
              {#each status.modes as mode (mode)}
                {#if mode !== 'off'}
                  <label class="flex items-start gap-3">
                    <input
                      type="radio"
                      name="background-mail"
                      class="mt-1"
                      value={mode}
                      checked={status.mode === mode}
                      disabled={busy}
                      onchange={() => choose(mode)}
                    />
                    <span>
                      <span class="block">{WAYS[mode].label}</span>
                      <span class="block text-sm text-muted-foreground">{WAYS[mode].detail}</span>
                    </span>
                  </label>
                {/if}
              {/each}
            </div>
          {/if}

          <div class="space-y-1.5">
            <label class="block text-sm font-medium" for="background-mail-interval">
              {status.mode === 'watch'
                ? $t('ui.cards.backgroundMail.checkEveryClosed')
                : $t('ui.cards.backgroundMail.checkEvery')}
            </label>
            <select
              id="background-mail-interval"
              class={field}
              value={String(options.interval)}
              disabled={busy}
              onchange={(e) =>
                set({ interval: Number((e.currentTarget as HTMLSelectElement).value) })}
            >
              {#each BACKGROUND_INTERVALS as minutes (minutes)}
                <option value={String(minutes)}>
                  {minutes === 60 ? $t('ui.cards.backgroundMail.oneHour') : every(minutes)}
                </option>
              {/each}
            </select>
            <p class="text-sm text-muted-foreground">
              {#if systemDecides}
                {$t('ui.cards.backgroundMail.intervalIos')}
              {:else if status.mode === 'watch'}
                {$t('ui.cards.backgroundMail.intervalWatch')}
              {:else}
                {$t('ui.cards.backgroundMail.intervalAndroid')}
              {/if}
            </p>
          </div>

          <label class="flex items-start gap-3">
            <input
              type="checkbox"
              class="mt-1"
              checked={options.battery}
              disabled={busy}
              onchange={(e) => set({ battery: (e.currentTarget as HTMLInputElement).checked })}
            />
            <span>
              <span class="block">{$t('ui.cards.backgroundMail.lowBattery')}</span>
              <span class="block text-sm text-muted-foreground">
                {$t('ui.cards.backgroundMail.lowBatteryHelp', {
                  mode: systemDecides
                    ? $t('ui.cards.backgroundMail.lowPowerMode')
                    : $t('ui.cards.backgroundMail.batterySaver'),
                })}
              </span>
            </span>
          </label>

          {#if options.battery}
            <div class="grid gap-3 sm:grid-cols-2">
              <div class="space-y-1.5">
                <label class="block text-sm font-medium" for="background-mail-threshold">
                  {$t('ui.cards.backgroundMail.thresholdLabel')}
                </label>
                <select
                  id="background-mail-threshold"
                  class={field}
                  value={String(options.threshold)}
                  disabled={busy}
                  onchange={(e) =>
                    set({ threshold: Number((e.currentTarget as HTMLSelectElement).value) })}
                >
                  {#each BACKGROUND_THRESHOLDS as percent (percent)}
                    <option value={String(percent)}>{percent}%</option>
                  {/each}
                </select>
              </div>
              <div class="space-y-1.5">
                <label class="block text-sm font-medium" for="background-mail-low">
                  {$t('ui.cards.backgroundMail.whileLow')}
                </label>
                <select
                  id="background-mail-low"
                  class={field}
                  value={options.low}
                  disabled={busy}
                  onchange={(e) =>
                    set({
                      low:
                        (e.currentTarget as HTMLSelectElement).value === 'pause'
                          ? 'pause'
                          : 'slower',
                    })}
                >
                  <option value="slower">{$t('ui.cards.backgroundMail.slower')}</option>
                  <option value="pause">{$t('ui.cards.backgroundMail.pause')}</option>
                </select>
              </div>
            </div>
          {/if}
        {/if}
      {/key}

      {#if status.mode !== 'off'}
        {#if now}
          <p class="text-sm text-muted-foreground" data-testid="background-mail-now">{now}</p>
        {/if}
        {#if !status.notifications}
          <p class="text-sm text-destructive" data-testid="background-mail-notifications">
            {$t('ui.cards.backgroundMail.notificationsOff')}
          </p>
        {/if}
        {#if status.refresh === 'denied' || status.refresh === 'restricted'}
          <p class="text-sm text-destructive" data-testid="background-mail-refresh">
            {$t('ui.cards.backgroundMail.refreshOff')}
          </p>
        {/if}
        {#if status.mode === 'watch' && status.unrestricted === false}
          <div class="space-y-2" data-testid="background-mail-battery">
            <p class="text-sm text-muted-foreground">
              {$t('ui.cards.backgroundMail.batteryLimits')}
            </p>
            <Button variant="outline" size="sm" onclick={openBatterySettings}>
              {$t('ui.cards.backgroundMail.batterySettings')}
            </Button>
          </div>
        {/if}
        {#if lastCheck}
          <p class="text-sm text-muted-foreground">{lastCheck}</p>
        {/if}
        {#if status.lastFailed}
          <p class="text-sm text-destructive" data-testid="background-mail-failed">
            {status.lastFailed === 1
              ? $t('ui.cards.backgroundMail.lastFailedOne')
              : $t('ui.cards.backgroundMail.lastFailedMany', { count: status.lastFailed })}
          </p>
        {/if}
      {/if}
    </Card.Content>
  </Card.Root>
{/if}
