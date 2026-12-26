<script lang="ts">
  /**
   * The setup after the first sign-in on a device (five short steps, each
   * choice saved as it is made) and the tour of the main screen, which About
   * & Help can start again. Both can be left at any point.
   */
  import type { Readable } from 'svelte/store';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { ChoiceChips } from '$lib/components/ui/choice-chips';
  import { Switch } from '$lib/components/ui/switch';
  import { t } from '../utils/i18n';
  import { isTauri, isTauriMobile } from '../utils/platform.js';
  import { getPermissionState, requestPermission } from '../utils/notification-bridge.js';
  import {
    allowBrowserNotifications,
    registerCurrentDevicePush,
  } from '../utils/push-notifications.js';
  import { getEffectiveSettingValue, setSettingValue } from '../stores/settingsStore';
  import { endSetup, endTour, firstRunStage } from '../stores/firstRun';
  import { currentAccount } from '../stores/mailboxActions';
  import { loadAiConfig, saveAiConfig } from '../utils/ai/config';
  import Tour from './components/Tour.svelte';

  interface Props {
    route: Readable<string>;
    navigate: (path: string) => void;
    applyTheme?: (theme: string) => void;
    /** Shows a message with a button, until one of the two is pressed. */
    notify?: (message: string, action: { label: string; callback: () => void }) => void;
  }

  let { route, navigate, applyTheme, notify }: Props = $props();

  const STEPS = 5;
  let step = $state(1);
  let theme = $state('system');
  let layout = $state('full');
  let showSubject = $state(true);
  let blockImages = $state(true);
  let wantsLock = $state(false);
  let wantsAi = $state(false);
  let wantsPgp = $state(false);
  let permission = $state('default');
  let asking = $state(false);

  const open = $derived($firstRunStage === 'setup' && $route === 'mailbox');

  $effect(() => {
    if ($firstRunStage !== 'setup') return;
    step = 1;
    wantsLock = false;
    wantsAi = false;
    wantsPgp = false;
    theme = String(getEffectiveSettingValue('theme') || 'system');
    layout = getEffectiveSettingValue('layout_mode') === 'classic' ? 'classic' : 'full';
    showSubject = getEffectiveSettingValue('notification_preview_unlocked') === 'sender_subject';
    blockImages = Boolean(getEffectiveSettingValue('block_remote_images'));
    void getPermissionState().then((value) => (permission = value));
  });

  const titles = $derived([
    $t('firstRun.lookTitle'),
    $t('firstRun.notifyTitle'),
    $t('firstRun.privacyTitle'),
    $t('firstRun.extrasTitle'),
    $t('firstRun.readyTitle'),
  ]);
  const texts = $derived([
    $t('firstRun.lookText'),
    permission === 'unsupported' && !isTauri
      ? $t('ui.cards.push.unsupportedWeb')
      : $t('firstRun.notifyText'),
    $t('firstRun.privacyText'),
    $t('firstRun.extrasText'),
    $t('firstRun.readyText'),
  ]);

  const save = (id: string, value: unknown) => {
    void Promise.resolve(setSettingValue(id, value)).catch((error) =>
      console.warn('[first-run] could not save', id, error),
    );
  };

  // The prompt needs the press itself, so nothing is awaited before asking.
  const turnOn = async () => {
    asking = true;
    try {
      if (isTauri) {
        permission = await requestPermission();
        if (permission === 'granted' && isTauriMobile) await registerCurrentDevicePush();
      } else {
        permission = await allowBrowserNotifications();
      }
    } catch (error) {
      console.warn('[first-run] could not turn notifications on:', error);
    } finally {
      asking = false;
    }
  };

  // What was asked for is set up in Settings. The assistant is turned on here
  // (its button shows at once) and its provider is chosen there. App Lock and PGP keys are on the same page of it; the
  // assistant has its own, offered after theirs.
  const openChosen = () => {
    const security = wantsLock || wantsPgp;
    const ai = wantsAi;
    wantsLock = false;
    wantsPgp = false;
    wantsAi = false;
    if (ai) saveAiConfig($currentAccount, { ...loadAiConfig($currentAccount), enabled: true });
    const openAi = () => navigate('/mailbox/settings#ai');
    if (security) {
      navigate('/mailbox/settings#security');
      if (ai) notify?.($t('firstRun.nextAi'), { label: $t('firstRun.setUp'), callback: openAi });
    } else if (ai) openAi();
  };

  const finish = (next: 'tour' | 'off') => {
    endSetup(next);
    if (next === 'off') openChosen();
  };

  const row = 'flex items-start justify-between gap-4 border-b border-border py-3 last:border-b-0';
</script>

<Dialog.Root {open} onOpenChange={(value) => !value && finish('off')}>
  <Dialog.Content
    class="sm:max-w-[520px]"
    showCloseButton={false}
    interactOutsideBehavior="ignore"
    data-testid="first-run"
  >
    <Dialog.Header>
      <p class="text-xs text-muted-foreground" aria-live="polite">
        {$t('firstRun.step', { n: step, total: STEPS })}
      </p>
      <Dialog.Title>{titles[step - 1]}</Dialog.Title>
      <Dialog.Description>{texts[step - 1]}</Dialog.Description>
    </Dialog.Header>

    <div class={step < STEPS ? 'min-h-[9rem]' : ''}>
      {#if step === 1}
        <div class="space-y-4">
          <ChoiceChips
            name="first-run-theme"
            label={$t('settingsNav.theme')}
            bind:value={theme}
            onchange={() => {
              save('theme', theme);
              applyTheme?.(theme);
            }}
            options={[
              { value: 'system', label: $t('settingsNav.themeAuto') },
              { value: 'light', label: $t('settingsNav.themeLight') },
              { value: 'dark', label: $t('settingsNav.themeDark') },
            ]}
          />
          <!-- A phone has room for one of the two at a time anyway. -->
          <div class="hidden md:block">
            <ChoiceChips
              name="first-run-layout"
              label={$t('settingsNav.layout')}
              bind:value={layout}
              onchange={() => save('layout_mode', layout)}
              options={[
                { value: 'full', label: $t('firstRun.layoutOver') },
                { value: 'classic', label: $t('firstRun.layoutBeside') },
              ]}
            />
          </div>
        </div>
      {:else if step === 2}
        <div class={row}>
          <span role="status">
            {permission === 'granted'
              ? $t('firstRun.notifyOn')
              : permission === 'denied'
                ? $t('firstRun.notifyBlocked')
                : $t('firstRun.notifyOff')}
          </span>
          {#if permission === 'default'}
            <Button size="sm" onclick={turnOn} disabled={asking} data-testid="first-run-notify">
              {$t('firstRun.turnOn')}
            </Button>
          {/if}
        </div>
        <label class={row}>
          <span>
            {$t('firstRun.showSubject')}
            <span class="block text-sm text-muted-foreground">
              {$t('firstRun.showSubjectHelp')}
            </span>
          </span>
          <Switch
            bind:checked={showSubject}
            onCheckedChange={(on) =>
              save('notification_preview_unlocked', on ? 'sender_subject' : 'none')}
          />
        </label>
      {:else if step === 3}
        <label class={row}>
          <span>
            {$t('firstRun.blockImages')}
            <span class="block text-sm text-muted-foreground">
              {$t('firstRun.blockImagesHelp')}
            </span>
          </span>
          <Switch
            bind:checked={blockImages}
            onCheckedChange={(on) => save('block_remote_images', on)}
            data-testid="first-run-images"
          />
        </label>
        <label class={row}>
          <span>
            {$t('firstRun.lock')}
            <span class="block text-sm text-muted-foreground">{$t('firstRun.lockHelp')}</span>
          </span>
          <Switch bind:checked={wantsLock} data-testid="first-run-lock" />
        </label>
      {:else if step === 4}
        <label class={row}>
          <span>
            {$t('settingsNav.ai')}
            <span class="block text-sm text-muted-foreground">{$t('firstRun.aiHelp')}</span>
          </span>
          <Switch bind:checked={wantsAi} data-testid="first-run-ai" />
        </label>
        <label class={row}>
          <span>
            {$t('ui.settings.pgp.title')}
            <span class="block text-sm text-muted-foreground">{$t('firstRun.pgpHelp')}</span>
          </span>
          <Switch bind:checked={wantsPgp} data-testid="first-run-pgp" />
        </label>
      {/if}
    </div>

    <Dialog.Footer class="flex-row flex-wrap items-center justify-between gap-2 sm:justify-between">
      {#if step < STEPS}
        <Button variant="ghost" onclick={() => finish('off')} data-testid="first-run-skip">
          {$t('firstRun.skipSetup')}
        </Button>
        <div class="flex gap-2">
          {#if step > 1}
            <Button variant="outline" onclick={() => (step -= 1)}>{$t('common.back')}</Button>
          {/if}
          <Button onclick={() => (step += 1)} data-testid="first-run-continue">
            {$t('common.continue')}
          </Button>
        </div>
      {:else}
        <Button variant="outline" onclick={() => (step -= 1)}>{$t('common.back')}</Button>
        <div class="flex flex-wrap gap-2">
          <Button variant="outline" onclick={() => finish('off')} data-testid="first-run-inbox">
            {$t('firstRun.goToInbox')}
          </Button>
          <Button onclick={() => finish('tour')} data-testid="first-run-tour">
            {$t('firstRun.takeTour')}
          </Button>
        </div>
      {/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

{#if $firstRunStage === 'tour'}
  <Tour
    {route}
    {navigate}
    onEnd={() => {
      endTour();
      openChosen();
    }}
    onTurnOnAi={() => {
      wantsAi = true;
      endTour();
      openChosen();
    }}
  />
{/if}
