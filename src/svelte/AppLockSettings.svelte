<script>
  /**
   * App Lock Settings Component
   *
   * Provides UI for configuring the app lock feature:
   *   - Enable/disable app lock
   *   - Set/change PIN
   *   - Register/remove passkey
   *   - Configure inactivity timeout
   *   - Lock on minimize option
   *
   * Placed in Settings > Privacy & Security, above the PGP section.
   */

  import { onMount } from 'svelte';
  import {
    isVaultConfigured,
    isLockEnabled,
    getLockPrefs,
    setLockPrefs,
    setupWithPin,
    setupWithPasskey,
    changePin,
    disableLock,
    removePasskeyEnvelope,
    isUnlocked,
    unlockWithPin,
  } from '../utils/crypto-store.js';
  import {
    isWebAuthnAvailable,
    isPrfSupported,
    hasPasskeyCredential,
    registerPasskey,
    removePasskeyCredential,
  } from '../utils/passkey-auth.js';
  import { startAppLockTimer } from '../main';
  import { refreshSyncWorkerPgpKeys } from '../utils/sync-worker-client.js';
  import { Local as LocalStore } from '../utils/storage.js';
  import { i18n, t } from '../utils/i18n';
  import { pgpPlaintextNoLongerProtected } from '../stores/pgpPlaintextPurge';
  import {
    stop as stopInactivityTimer,
    onPrefsChanged as notifyTimerPrefsChanged,
  } from '../utils/inactivity-timer.js';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import * as Card from '$lib/components/ui/card';
  import * as Select from '$lib/components/ui/select';
  import Lock from '@lucide/svelte/icons/lock';
  import ShieldCheck from '@lucide/svelte/icons/shield-check';
  import AlertCircle from '@lucide/svelte/icons/alert-circle';
  import CheckCircle from '@lucide/svelte/icons/check-circle';

  // --- State ---
  let enabled = false;
  let prefs = getLockPrefs();
  let showSetupPin = false;
  let showChangePin = false;
  let showDisableConfirm = false;
  let pinInput = '';
  let pinConfirm = '';
  let currentPinInput = '';
  let newPinInput = '';
  let newPinConfirm = '';
  let error = '';
  let success = '';
  let loading = false;
  let webauthnAvailable = false;
  let prfSupported = false;
  let passkeyRegistered = false;

  // Timeout options (in milliseconds); the label is a key under
  // ui.account.appLock.timeouts, read when shown so it follows the language.
  const TIMEOUT_OPTIONS = [
    { key: 'seconds30', value: 30 * 1000 },
    { key: 'minute1', value: 60 * 1000 },
    { key: 'minutes2', value: 2 * 60 * 1000 },
    { key: 'minutes5', value: 5 * 60 * 1000 },
    { key: 'minutes10', value: 10 * 60 * 1000 },
    { key: 'minutes15', value: 15 * 60 * 1000 },
    { key: 'minutes30', value: 30 * 60 * 1000 },
    { key: 'hour1', value: 60 * 60 * 1000 },
    { key: 'never', value: 0 },
  ];
  $: selectedTimeout = TIMEOUT_OPTIONS.find((o) => o.value === prefs.timeoutMs);

  const PIN_LENGTH_OPTIONS = [4, 6, 8];

  onMount(async () => {
    enabled = isLockEnabled() && isVaultConfigured();
    prefs = getLockPrefs();
    webauthnAvailable = isWebAuthnAvailable();
    prfSupported = await isPrfSupported();
    passkeyRegistered = hasPasskeyCredential();
  });

  function clearMessages() {
    error = '';
    success = '';
  }

  function clearInputs() {
    pinInput = '';
    pinConfirm = '';
    currentPinInput = '';
    newPinInput = '';
    newPinConfirm = '';
  }

  function validatePin(pin) {
    const len = prefs.pinLength || 6;
    if (!pin || pin.length !== len) {
      return i18n.t('ui.account.appLock.pinExactLength', { count: len });
    }
    if (!/^\d+$/.test(pin)) {
      return i18n.t('ui.account.appLock.pinDigitsOnly');
    }
    if (/^(.)\1+$/.test(pin)) {
      return i18n.t('ui.account.appLock.pinSameDigit');
    }
    let sequential = true;
    let reverseSequential = true;
    for (let i = 1; i < pin.length; i++) {
      if (Number(pin[i]) !== Number(pin[i - 1]) + 1) sequential = false;
      if (Number(pin[i]) !== Number(pin[i - 1]) - 1) reverseSequential = false;
    }
    if (sequential || reverseSequential) {
      return i18n.t('ui.account.appLock.pinSequential');
    }
    return null;
  }

  async function handleEnableLock() {
    showSetupPin = true;
    clearMessages();
    clearInputs();
  }

  async function handleSetupPin() {
    clearMessages();
    const validationError = validatePin(pinInput);
    if (validationError) {
      error = validationError;
      return;
    }
    if (pinInput !== pinConfirm) {
      error = i18n.t('ui.account.appLock.pinsDoNotMatch');
      return;
    }

    loading = true;
    try {
      await setupWithPin(pinInput);
      prefs = { ...prefs, enabled: true };
      setLockPrefs(prefs);
      enabled = true;
      // Decrypted PGP mail may now be cached on disk, encrypted
      refreshSyncWorkerPgpKeys();
      showSetupPin = false;
      clearInputs();
      success = i18n.t('ui.account.appLock.enabledSuccess');
      // Start the inactivity timer now that lock is enabled
      startAppLockTimer();
    } catch (err) {
      console.error('[AppLockSettings] Setup failed:', err);
      error = i18n.t('ui.account.appLock.setupFailed');
    } finally {
      loading = false;
    }
  }

  async function handleDisableLock() {
    clearMessages();
    loading = true;
    try {
      await disableLock();
      stopInactivityTimer();
      if (passkeyRegistered) {
        removePasskeyCredential();
        passkeyRegistered = false;
      }
      enabled = false;
      prefs = getLockPrefs();
      // The cache is plaintext again: decrypted PGP mail may not stay in it
      refreshSyncWorkerPgpKeys();
      void pgpPlaintextNoLongerProtected(LocalStore.get('email') || 'default');
      showDisableConfirm = false;
      success = i18n.t('ui.account.appLock.disabledSuccess');
    } catch (err) {
      console.error('[AppLockSettings] Disable failed:', err);
      error = i18n.t('ui.account.appLock.disableFailed');
    } finally {
      loading = false;
    }
  }

  async function handleChangePin() {
    clearMessages();
    const validationError = validatePin(newPinInput);
    if (validationError) {
      error = validationError;
      return;
    }
    if (newPinInput !== newPinConfirm) {
      error = i18n.t('ui.account.appLock.newPinsDoNotMatch');
      return;
    }
    if (!currentPinInput) {
      error = i18n.t('ui.account.appLock.enterCurrentPin');
      return;
    }

    loading = true;
    try {
      const changed = await changePin(currentPinInput, newPinInput);
      if (changed) {
        showChangePin = false;
        clearInputs();
        success = i18n.t('ui.account.appLock.pinChanged');
      } else {
        error = i18n.t('ui.account.appLock.currentPinIncorrect');
      }
    } catch (err) {
      console.error('[AppLockSettings] Change PIN failed:', err);
      error = i18n.t('ui.account.appLock.changeFailed');
    } finally {
      loading = false;
    }
  }

  async function handleRegisterPasskey() {
    clearMessages();
    loading = true;
    try {
      const result = await registerPasskey('Forward Email User');
      if (result.prfOutput) {
        await setupWithPasskey(result.prfOutput);
        prefs = { ...prefs, hasPasskey: true };
        setLockPrefs(prefs);
        refreshSyncWorkerPgpKeys();
        passkeyRegistered = true;
        success = i18n.t('ui.account.appLock.passkeyRegisteredSuccess');
      } else {
        error = i18n.t('ui.account.appLock.prfUnsupported');
      }
    } catch (err) {
      if (err.name === 'NotAllowedError') {
        error = i18n.t('ui.account.appLock.passkeyCancelled');
      } else {
        console.error('[AppLockSettings] Passkey registration failed:', err);
        error = i18n.t('ui.account.appLock.passkeyFailed');
      }
    } finally {
      loading = false;
    }
  }

  function handleRemovePasskey() {
    clearMessages();
    removePasskeyCredential();
    removePasskeyEnvelope();
    prefs = { ...prefs, hasPasskey: false };
    setLockPrefs(prefs);
    passkeyRegistered = false;
    success = i18n.t('ui.account.appLock.passkeyRemoved');
  }

  function handleTimeoutChange(val) {
    const value = Number(val);
    prefs = { ...prefs, timeoutMs: value };
    setLockPrefs(prefs);
    notifyTimerPrefsChanged();
  }

  function handlePinLengthChange(val) {
    const value = Number(val);
    prefs = { ...prefs, pinLength: value };
    setLockPrefs(prefs);
  }

  function handleLockOnMinimizeChange(checked) {
    prefs = { ...prefs, lockOnMinimize: checked };
    setLockPrefs(prefs);
  }
</script>

<Card.Root>
  <Card.Header>
    <Card.Title class="flex items-center gap-2">
      <Lock class="h-5 w-5" />
      {$t('ui.account.appLock.title')}
    </Card.Title>
    <Card.Description>
      {$t('ui.account.appLock.description')}
    </Card.Description>
  </Card.Header>
  <Card.Content class="space-y-4">
    {#if success}
      <div class="flex items-center gap-2 text-sm text-state-success" role="status">
        <CheckCircle class="h-4 w-4" />
        <span>{success}</span>
      </div>
    {/if}
    {#if error}
      <div class="flex items-center gap-2 text-sm text-destructive" role="alert">
        <AlertCircle class="h-4 w-4" />
        <span>{error}</span>
      </div>
    {/if}

    {#if !enabled}
      {#if !showSetupPin}
        <Button onclick={handleEnableLock} disabled={loading}>
          {$t('ui.account.appLock.enable')}
        </Button>
      {:else}
        <div class="space-y-3 rounded-md border border-border p-4">
          <div class="space-y-1">
            <Label for="pin-length">{$t('ui.account.appLock.pinLength')}</Label>
            <Select.Root
              type="single"
              value={String(prefs.pinLength || 6)}
              onValueChange={handlePinLengthChange}
            >
              <Select.Trigger class="flex h-9 w-full rounded-md">
                {$t('ui.account.appLock.digits', { count: prefs.pinLength || 6 })}
              </Select.Trigger>
              <Select.Content>
                {#each PIN_LENGTH_OPTIONS as len}
                  <Select.Item value={String(len)}>
                    {$t('ui.account.appLock.digits', { count: len })}
                  </Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
          </div>

          <div class="space-y-1">
            <Label for="new-pin">{$t('ui.account.appLock.enterPin')}</Label>
            <Input
              id="new-pin"
              type="password"
              inputmode="numeric"
              pattern="[0-9]*"
              maxlength={prefs.pinLength || 6}
              bind:value={pinInput}
              placeholder={$t('ui.account.appLock.enterPinPlaceholder', {
                count: prefs.pinLength || 6,
              })}
              autocomplete="off"
              disabled={loading}
            />
          </div>

          <div class="space-y-1">
            <Label for="confirm-pin">{$t('ui.account.appLock.confirmPin')}</Label>
            <Input
              id="confirm-pin"
              type="password"
              inputmode="numeric"
              pattern="[0-9]*"
              maxlength={prefs.pinLength || 6}
              bind:value={pinConfirm}
              placeholder={$t('ui.account.appLock.confirmPin')}
              autocomplete="off"
              disabled={loading}
            />
          </div>

          <div class="flex gap-2">
            <Button onclick={handleSetupPin} disabled={loading}>
              {loading
                ? $t('ui.account.appLock.settingUp')
                : $t('ui.account.appLock.setPinAndEnable')}
            </Button>
            <Button
              variant="outline"
              onclick={() => {
                showSetupPin = false;
                clearInputs();
                clearMessages();
              }}
              disabled={loading}
            >
              {$t('common.cancel')}
            </Button>
          </div>
        </div>
      {/if}
    {:else}
      <!-- Inactivity timeout -->
      <div class="space-y-1">
        <Label for="timeout">{$t('ui.account.appLock.autoLock')}</Label>
        <Select.Root
          type="single"
          value={String(prefs.timeoutMs)}
          onValueChange={handleTimeoutChange}
        >
          <Select.Trigger class="flex h-9 w-full rounded-md">
            {selectedTimeout
              ? $t('ui.account.appLock.timeouts.' + selectedTimeout.key)
              : $t('ui.account.appLock.selectTimeout')}
          </Select.Trigger>
          <Select.Content>
            {#each TIMEOUT_OPTIONS as opt}
              <Select.Item value={String(opt.value)}>
                {$t('ui.account.appLock.timeouts.' + opt.key)}
              </Select.Item>
            {/each}
          </Select.Content>
        </Select.Root>
      </div>

      <!-- Lock on minimize -->
      <div class="flex items-center gap-2">
        <Checkbox
          checked={prefs.lockOnMinimize || false}
          onCheckedChange={handleLockOnMinimizeChange}
          id="lock-on-minimize"
        />
        <Label for="lock-on-minimize" class="text-sm font-normal">
          {$t('ui.account.appLock.lockOnMinimize')}
        </Label>
      </div>

      <!-- Change PIN -->
      {#if !showChangePin}
        <Button
          variant="outline"
          size="sm"
          onclick={() => {
            showChangePin = true;
            clearMessages();
            clearInputs();
          }}
        >
          {$t('ui.account.appLock.changePin')}
        </Button>
      {:else}
        <div class="space-y-3 rounded-md border border-border p-4">
          <div class="space-y-1">
            <Label for="current-pin">{$t('ui.account.appLock.currentPin')}</Label>
            <Input
              id="current-pin"
              type="password"
              inputmode="numeric"
              pattern="[0-9]*"
              maxlength={prefs.pinLength || 6}
              bind:value={currentPinInput}
              placeholder={$t('ui.account.appLock.currentPin')}
              autocomplete="off"
              disabled={loading}
            />
          </div>
          <div class="space-y-1">
            <Label for="new-pin-change">{$t('ui.account.appLock.newPin')}</Label>
            <Input
              id="new-pin-change"
              type="password"
              inputmode="numeric"
              pattern="[0-9]*"
              maxlength={prefs.pinLength || 6}
              bind:value={newPinInput}
              placeholder={$t('ui.account.appLock.newPin')}
              autocomplete="off"
              disabled={loading}
            />
          </div>
          <div class="space-y-1">
            <Label for="confirm-new-pin">{$t('ui.account.appLock.confirmNewPin')}</Label>
            <Input
              id="confirm-new-pin"
              type="password"
              inputmode="numeric"
              pattern="[0-9]*"
              maxlength={prefs.pinLength || 6}
              bind:value={newPinConfirm}
              placeholder={$t('ui.account.appLock.confirmNewPin')}
              autocomplete="off"
              disabled={loading}
            />
          </div>
          <div class="flex gap-2">
            <Button onclick={handleChangePin} disabled={loading}>
              {loading ? $t('ui.account.appLock.changing') : $t('ui.account.appLock.changePin')}
            </Button>
            <Button
              variant="outline"
              onclick={() => {
                showChangePin = false;
                clearInputs();
                clearMessages();
              }}
              disabled={loading}
            >
              {$t('common.cancel')}
            </Button>
          </div>
        </div>
      {/if}

      <!-- Passkey management -->
      {#if webauthnAvailable}
        <div class="rounded-md border border-border p-4 space-y-3">
          <div>
            <p class="text-sm font-medium">{$t('ui.account.appLock.passkey')}</p>
            <p class="text-xs text-muted-foreground mt-1">
              {$t('ui.account.appLock.passkeyDescription')}
            </p>
          </div>
          {#if prfSupported}
            {#if passkeyRegistered}
              <div class="flex items-center gap-3">
                <span
                  class="inline-flex items-center gap-1 rounded-md bg-state-success/10 px-2 py-1 text-xs font-medium text-state-success ring-1 ring-inset ring-state-success/20"
                >
                  <ShieldCheck class="h-3 w-3" />
                  {$t('ui.account.appLock.passkeyRegistered')}
                </span>
                <Button
                  variant="destructive"
                  size="sm"
                  onclick={handleRemovePasskey}
                  disabled={loading}
                >
                  {$t('ui.account.appLock.remove')}
                </Button>
              </div>
            {:else}
              <Button
                variant="outline"
                size="sm"
                onclick={handleRegisterPasskey}
                disabled={loading}
              >
                {loading
                  ? $t('ui.account.appLock.registering')
                  : $t('ui.account.appLock.registerPasskey')}
              </Button>
            {/if}
          {:else}
            <p class="text-xs text-muted-foreground italic">
              {$t('ui.account.appLock.prfRequired')}
            </p>
          {/if}
        </div>
      {/if}

      <!-- Disable lock -->
      {#if !showDisableConfirm}
        <Button
          variant="destructive"
          size="sm"
          onclick={() => {
            showDisableConfirm = true;
            clearMessages();
          }}
        >
          {$t('ui.account.appLock.disable')}
        </Button>
      {:else}
        <div class="rounded-md border border-destructive/50 bg-destructive/5 p-4 space-y-3">
          <p class="text-sm text-destructive">
            {$t('ui.account.appLock.disableWarning')}
          </p>
          <div class="flex gap-2">
            <Button variant="destructive" size="sm" onclick={handleDisableLock} disabled={loading}>
              {loading
                ? $t('ui.account.appLock.disabling')
                : $t('ui.account.appLock.confirmDisable')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onclick={() => {
                showDisableConfirm = false;
                clearMessages();
              }}
              disabled={loading}
            >
              {$t('common.cancel')}
            </Button>
          </div>
        </div>
      {/if}
    {/if}
  </Card.Content>
</Card.Root>
