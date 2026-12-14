<script lang="ts">
  import { onMount } from 'svelte';
  import { Button } from '$lib/components/ui/button';
  import Bell from '@lucide/svelte/icons/bell';
  import BellOff from '@lucide/svelte/icons/bell-off';
  import BellRing from '@lucide/svelte/icons/bell-ring';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Accounts } from '../../utils/storage';
  import {
    loadNotificationRules,
    saveNotificationRules,
    type NotificationRules,
  } from '../../utils/notification-rules';
  import {
    canTurnOffNotifications,
    getNotificationPermissionState,
    requestNotificationPermission,
    shareNotificationPreview,
    showTestNotification,
    turnOffNotifications,
  } from '../../utils/notification-manager.js';

  import type {
    NotificationPermissionState,
    NotificationToastHost,
  } from '../../utils/notification-manager.js';

  // isTauri comes from the parent, which already reads platform.js.
  let { toasts, isTauri = false }: { toasts?: NotificationToastHost | null; isTauri?: boolean } =
    $props();

  let permission = $state<NotificationPermissionState | 'loading'>('loading');
  let busy = $state(false);

  const refresh = async () => {
    permission = await getNotificationPermissionState();
  };

  onMount(() => {
    refresh();
    // The user may change it in the browser or system settings meanwhile.
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  });

  // Called straight from the click: browsers only show the prompt for a
  // request that a user action started.
  const allow = async () => {
    busy = true;
    try {
      const granted = await requestNotificationPermission();
      await refresh();
      toasts?.show?.(
        granted
          ? 'Notifications are on.'
          : isTauri
            ? 'Notifications are off. Allow Forward Email in your system notification settings.'
            : 'Notifications are off. Allow them for this site in your browser settings.',
        granted ? 'success' : 'info',
      );
    } finally {
      busy = false;
    }
  };

  const test = async () => {
    busy = true;
    try {
      const shown = await showTestNotification();
      if (!shown) {
        toasts?.show?.(
          'No notification could be shown. Check the notification settings for Forward Email.',
          'error',
        );
      } else if (!isTauri) {
        // The browser took it, but the system can still keep it from
        // showing (macOS and Windows let each browser show notifications
        // or not), and the page cannot tell.
        toasts?.show?.(
          'Test notification sent. If it did not appear, allow notifications for your browser in your system settings.',
          'info',
        );
      }
    } finally {
      busy = false;
    }
  };

  // Only where the app keeps the permission itself (the terminal client).
  const canTurnOff = canTurnOffNotifications();

  const turnOff = async () => {
    busy = true;
    try {
      await turnOffNotifications();
      await refresh();
      toasts?.show?.('Notifications are off.', 'info');
    } finally {
      busy = false;
    }
  };

  // When new mail may interrupt (utils/notification-rules.ts).
  let rules = $state<NotificationRules>(loadNotificationRules());
  const accounts: string[] = [
    ...new Set(
      (Accounts.getAll() as Array<{ email?: string }>)
        .map((account) =>
          String(account?.email || '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  ];

  // Saved here, and passed on to what draws push alerts with no page open.
  const save = (next: NotificationRules) => {
    rules = saveNotificationRules(next);
    shareNotificationPreview();
  };

  const setQuiet = (change: Partial<NotificationRules['quietHours']>) => {
    save({ ...rules, quietHours: { ...rules.quietHours, ...change } });
  };

  const setAccountAlerts = (account: string, on: boolean) => {
    const muted = rules.mutedAccounts.filter((a) => a !== account);
    save({ ...rules, mutedAccounts: on ? muted : [...muted, account] });
  };

  const description = $derived.by(() => {
    switch (permission) {
      case 'granted':
        return 'On. New mail shows a notification when Forward Email is not the window you are using.';
      case 'denied':
        return isTauri
          ? 'Blocked. Allow Forward Email in your system notification settings.'
          : 'Blocked for this site. Allow notifications in your browser’s site settings, then reload.';
      case 'unsupported':
        return 'Notifications are not available here. New mail still appears in the app.';
      case 'loading':
        return '';
      default:
        return 'Off. Allow notifications to hear about new mail while Forward Email is in the background.';
    }
  });
</script>

<div class="space-y-2" data-testid="new-mail-notifications">
  <div class="flex items-center gap-2 font-medium">
    <Bell class="h-4 w-4" />
    <span>New mail notifications</span>
  </div>
  <p class="text-sm text-muted-foreground" data-testid="new-mail-notifications-state">
    {description}
  </p>
  <div class="flex flex-wrap gap-2">
    {#if permission === 'default' || (isTauri && permission === 'denied')}
      <Button onclick={allow} disabled={busy}>
        <Bell class="mr-2 h-4 w-4" />
        Allow notifications
      </Button>
    {/if}
    {#if permission === 'granted'}
      <Button variant="outline" onclick={test} disabled={busy}>
        <BellRing class="mr-2 h-4 w-4" />
        Send a test notification
      </Button>
      {#if canTurnOff}
        <Button variant="outline" onclick={turnOff} disabled={busy}>
          <BellOff class="mr-2 h-4 w-4" />
          Turn off notifications
        </Button>
      {/if}
    {/if}
  </div>

  <div class="space-y-3 border-t border-border pt-3" data-testid="notification-rules">
    <label class="flex items-center gap-3">
      <Checkbox
        checked={rules.quietHours.enabled}
        onCheckedChange={(value) => setQuiet({ enabled: value === true })}
        data-testid="quiet-hours-toggle"
      />
      <span>Quiet hours</span>
    </label>
    {#if rules.quietHours.enabled}
      <div class="flex flex-wrap items-center gap-2 pl-7 text-sm">
        <span>From</span>
        <input
          type="time"
          class="h-9 border border-input bg-background px-2"
          aria-label="Quiet hours start"
          value={rules.quietHours.from}
          onchange={(event) => setQuiet({ from: event.currentTarget.value })}
          data-testid="quiet-hours-from"
        />
        <span>to</span>
        <input
          type="time"
          class="h-9 border border-input bg-background px-2"
          aria-label="Quiet hours end"
          value={rules.quietHours.to}
          onchange={(event) => setQuiet({ to: event.currentTarget.value })}
          data-testid="quiet-hours-to"
        />
      </div>
    {/if}
    <p class="text-sm text-muted-foreground" data-testid="quiet-hours-note">
      During quiet hours new mail arrives without a notification while the app is open. With it
      closed, your browser shows the alert without sound, and phones and Macs still alert as usual.
    </p>

    {#if accounts.length > 1}
      <div class="space-y-2">
        <div class="text-sm font-medium">Notify for</div>
        {#each accounts as account (account)}
          <label class="flex items-center gap-3 text-sm">
            <Checkbox
              checked={!rules.mutedAccounts.includes(account)}
              onCheckedChange={(value) => setAccountAlerts(account, value === true)}
              data-testid="notify-account"
            />
            <span class="break-all">{account}</span>
          </label>
        {/each}
      </div>
    {/if}
  </div>
</div>
