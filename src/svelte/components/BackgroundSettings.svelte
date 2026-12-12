<script lang="ts">
  import { onMount } from 'svelte';
  import * as Card from '$lib/components/ui/card';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import {
    backgroundRunningSupported,
    closeToTrayEnabled,
    getStartAtLogin,
    setCloseToTray,
    setStartAtLogin,
  } from '../../utils/background-running';

  interface Props {
    onToast?: (message: string, type: string) => void;
  }
  let { onToast }: Props = $props();

  const supported = backgroundRunningSupported();
  let closeToTray = $state(closeToTrayEnabled());
  // Null until the system has answered, and when it cannot be asked.
  let startAtLogin = $state<boolean | null>(null);
  let saving = $state(false);

  onMount(() => {
    if (!supported) return;
    void getStartAtLogin().then((value) => {
      startAtLogin = value;
    });
  });

  const changeCloseToTray = async (next: boolean) => {
    try {
      await setCloseToTray(next);
      closeToTray = next;
    } catch {
      closeToTray = closeToTrayEnabled();
      onToast?.('Could not change what closing the window does', 'error');
    }
  };

  const changeStartAtLogin = async (next: boolean) => {
    saving = true;
    try {
      startAtLogin = await setStartAtLogin(next);
      if (startAtLogin !== next) onToast?.('The system did not accept the change', 'error');
    } catch {
      startAtLogin = await getStartAtLogin();
      onToast?.('Could not change whether the app starts with the computer', 'error');
    } finally {
      saving = false;
    }
  };
</script>

{#if supported}
  <Card.Root data-testid="background-settings">
    <Card.Header>
      <Card.Title>Running in the background</Card.Title>
      <Card.Description>
        New mail, reminders and scheduled messages only work while the app is running.
      </Card.Description>
    </Card.Header>
    <Card.Content class="space-y-4">
      <label class="flex items-center gap-3">
        <Checkbox
          checked={closeToTray}
          onCheckedChange={(value) => changeCloseToTray(value === true)}
          data-testid="close-to-tray"
        />
        <span>Keep running when the window is closed</span>
      </label>
      <p class="text-sm text-muted-foreground">
        The app stays in the system tray or menu bar. Use Quit there, or in the menu, to stop it.
      </p>
      {#if startAtLogin !== null}
        <label class="flex items-center gap-3">
          <Checkbox
            checked={startAtLogin}
            disabled={saving}
            onCheckedChange={(value) => changeStartAtLogin(value === true)}
            data-testid="start-at-login"
          />
          <span>Start when I sign in to this computer</span>
        </label>
        <p class="text-sm text-muted-foreground">
          It starts in the tray, without opening a window.
        </p>
      {/if}
    </Card.Content>
  </Card.Root>
{/if}
