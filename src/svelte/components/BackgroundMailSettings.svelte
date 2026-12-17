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

  const WAYS: Record<Exclude<BackgroundMode, 'off'>, { label: string; detail: string }> = {
    periodic: {
      label: 'Check on a timer',
      detail:
        'Your phone looks for new mail in the background as often as you choose below, when it sees fit. Uses little battery.',
    },
    watch: {
      label: 'Keep a connection open',
      detail:
        'New mail shows within seconds. Android keeps a notification in place while the connection is open, and it uses more battery.',
    },
  };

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
        (err as Error)?.message || 'Could not change how new mail is checked.',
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
    minutes < 60 ? `${minutes} minutes` : minutes === 60 ? 'hour' : `${minutes / 60} hours`;

  const openBatterySettings = () => {
    invokeEngine<void>('mail_background_battery', {}).catch(() => {
      toasts?.show?.('Open your phone’s battery settings and allow Forward Email.', 'info');
    });
  };

  // What the phone is doing right now, in a sentence.
  const now = $derived.by(() => {
    if (!status || status.mode === 'off') return '';
    const battery = status.batteryLevel ? `Battery at ${status.batteryLevel}%` : 'Battery';
    if (status.paused) return `${battery} is low: not checking until it is charging or higher.`;
    if (status.low && status.minutes) {
      return `${battery} is low: checking every ${every(status.minutes)}${
        status.mode === 'watch' ? ', with the connection closed' : ''
      }.`;
    }
    return '';
  });

  const lastCheck = $derived.by(() => {
    if (!status || status.mode === 'off' || !status.lastCheck) return '';
    const minutes = Math.max(0, Math.round((Date.now() - status.lastCheck) / 60000));
    if (minutes < 1) return 'Last checked just now.';
    if (minutes < 60) return `Last checked ${minutes} minute${minutes === 1 ? '' : 's'} ago.`;
    const hours = Math.round(minutes / 60);
    return `Last checked ${hours} hour${hours === 1 ? '' : 's'} ago.`;
  });

  // The look of the app's text fields, for the native dropdowns here.
  const field =
    'w-full h-9 border border-input bg-surface-sunken pl-3 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50';
</script>

{#if status && status.modes.length > 0}
  <Card.Root data-testid="background-mail">
    <Card.Header>
      <Card.Title>New mail in the background</Card.Title>
      <Card.Description>
        For accounts on other mail providers. Your phone signs in to them itself, so nothing goes
        through Forward Email. To do that with the app closed, it keeps their sign-in in its own
        protected storage, outside App Lock.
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
          <span>Look for new mail in the background</span>
        </label>

        {#if on}
          {#if canConnect}
            <div role="radiogroup" aria-label="How to look for new mail" class="space-y-3">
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
              {status.mode === 'watch' ? 'With the connection closed, check every' : 'Check every'}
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
                  {minutes === 60 ? '1 hour' : every(minutes)}
                </option>
              {/each}
            </select>
            <p class="text-sm text-muted-foreground">
              {#if systemDecides}
                The soonest your phone may check again. iOS decides the moment, and waits longer
                when the app is used little.
              {:else if status.mode === 'watch'}
                Used while the connection is closed to save battery, or when Android has ended it.
              {:else}
                Android may wait longer while the phone sleeps.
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
              <span class="block">Go easier on a low battery</span>
              <span class="block text-sm text-muted-foreground">
                While the battery is low and the phone is not charging. {systemDecides
                  ? 'Low Power Mode'
                  : 'Battery Saver'} counts as low at any level.
              </span>
            </span>
          </label>

          {#if options.battery}
            <div class="grid gap-3 sm:grid-cols-2">
              <div class="space-y-1.5">
                <label class="block text-sm font-medium" for="background-mail-threshold">
                  The battery is low below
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
                  While it is low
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
                  <option value="slower">Check a quarter as often</option>
                  <option value="pause">Do not check</option>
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
            Notifications are off for Forward Email, so new mail found in the background cannot be
            shown. Allow them above or in your phone’s settings.
          </p>
        {/if}
        {#if status.refresh === 'denied' || status.refresh === 'restricted'}
          <p class="text-sm text-destructive" data-testid="background-mail-refresh">
            Background App Refresh is off for Forward Email, so your phone will not check. Turn it
            on under Settings, General, Background App Refresh.
          </p>
        {/if}
        {#if status.mode === 'watch' && status.unrestricted === false}
          <div class="space-y-2" data-testid="background-mail-battery">
            <p class="text-sm text-muted-foreground">
              Your phone may still close the connection while it sleeps, and new mail then shows
              when it next wakes. To prevent that, let Forward Email run without battery limits.
            </p>
            <Button variant="outline" size="sm" onclick={openBatterySettings}>
              Battery settings
            </Button>
          </div>
        {/if}
        {#if lastCheck}
          <p class="text-sm text-muted-foreground">{lastCheck}</p>
        {/if}
        {#if status.lastFailed}
          <p class="text-sm text-destructive" data-testid="background-mail-failed">
            The last check could not read {status.lastFailed === 1
              ? 'one account'
              : `${status.lastFailed} accounts`}. Open that account here to see why: it may need its
            password again.
          </p>
        {/if}
      {/if}
    </Card.Content>
  </Card.Root>
{/if}
