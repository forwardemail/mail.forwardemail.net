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
  import { t } from '../../utils/i18n';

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

  const changeCloseToTray = (next: boolean) => {
    setCloseToTray(next);
    closeToTray = closeToTrayEnabled();
  };

  const changeStartAtLogin = async (next: boolean) => {
    saving = true;
    try {
      startAtLogin = await setStartAtLogin(next);
      if (startAtLogin !== next) onToast?.($t('ui.cards.background.notAccepted'), 'error');
    } catch {
      startAtLogin = await getStartAtLogin();
      onToast?.($t('ui.cards.background.startAtLoginFailed'), 'error');
    } finally {
      saving = false;
    }
  };
</script>

{#if supported}
  <Card.Root data-testid="background-settings">
    <Card.Header>
      <Card.Title>{$t('ui.cards.background.title')}</Card.Title>
      <Card.Description>
        {$t('ui.cards.background.description')}
      </Card.Description>
    </Card.Header>
    <Card.Content class="space-y-4">
      <label class="flex items-center gap-3">
        <Checkbox
          checked={closeToTray}
          onCheckedChange={(value) => changeCloseToTray(value === true)}
          data-testid="close-to-tray"
        />
        <span>{$t('ui.cards.background.closeToTray')}</span>
      </label>
      <p class="text-sm text-muted-foreground">
        {$t('ui.cards.background.closeToTrayHelp')}
      </p>
      {#if startAtLogin !== null}
        <label class="flex items-center gap-3">
          <Checkbox
            checked={startAtLogin}
            disabled={saving}
            onCheckedChange={(value) => changeStartAtLogin(value === true)}
            data-testid="start-at-login"
          />
          <span>{$t('ui.cards.background.startAtLogin')}</span>
        </label>
        <p class="text-sm text-muted-foreground">
          {$t('ui.cards.background.startAtLoginHelp')}
        </p>
      {/if}
    </Card.Content>
  </Card.Root>
{/if}
