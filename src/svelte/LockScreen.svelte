<script>
  /**
   * LockScreen Component
   *
   * iOS-style lock screen overlay with PIN pad and optional passkey
   * authentication. Renders as a full-screen modal that blocks all
   * app interaction until the user successfully authenticates.
   */

  import { onMount, onDestroy } from 'svelte';
  import {
    isVaultConfigured,
    unlockWithPin,
    unlockWithPasskey,
    isUnlocked,
    getLockPrefs,
  } from '../utils/crypto-store.js';
  import {
    isWebAuthnAvailable,
    hasPasskeyCredential,
    authenticatePasskey,
  } from '../utils/passkey-auth.js';
  import { i18n, t } from '../utils/i18n';

  /** Emit a real DOM event from the overlay element so that imperative
   *  callers (main.ts) who listen on the overlay can react. */
  function emitUnlock() {
    const root = document.getElementById('app-lock-overlay');
    if (root) root.dispatchEvent(new CustomEvent('unlock', { bubbles: true }));
  }

  // --- State ---
  let pin = '';
  let maxLength = 6;
  let error = '';
  let shake = false;
  let loading = false;
  let attempts = 0;
  let lockoutUntil = 0;
  let lockoutTimer = null;
  let lockoutRemaining = '';
  let showPasskeyOption = false;

  const MAX_ATTEMPTS = 10;
  const LOCKOUT_DURATIONS = [0, 0, 0, 30, 60, 120, 300, 600, 1800, 3600];

  // Everything behind the overlay is made inert while it is up. Blurring
  // stray focus (trapFocus below) was not enough: an open dialog's focus trap
  // (compose, settings sheets) pulled focus straight back, trapFocus blurred it
  // again, and the two fought on every keypad tap, which is what made PIN
  // entry skip and lag. Inert content cannot take focus or input at all.
  const KEEP_INTERACTIVE = new Set(['app-lock-overlay', 'fe-fallback-recovery']);
  let inertedElements = [];

  function makeBackgroundInert() {
    const overlay = document.getElementById('app-lock-overlay');
    for (const element of Array.from(document.body?.children || [])) {
      if (KEEP_INTERACTIVE.has(element.id)) continue;
      if (overlay && element.contains(overlay)) continue;
      if (element.hasAttribute('inert')) continue;
      element.setAttribute('inert', '');
      inertedElements.push(element);
    }
  }

  function restoreBackground() {
    for (const element of inertedElements) {
      element.removeAttribute('inert');
    }
    inertedElements = [];
  }

  onMount(async () => {
    // Immediately blur any focused element (e.g., TipTap editor) so keystrokes
    // don't leak into the app behind the lock overlay.
    if (document.activeElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }
    makeBackgroundInert();

    const prefs = getLockPrefs();
    maxLength = prefs.pinLength || 6;

    // Check if passkey is available — show the button but don't auto-trigger
    // the system biometric dialog, which is intrusive on every page load.
    if (prefs.hasPasskey && hasPasskeyCredential() && isWebAuthnAvailable()) {
      showPasskeyOption = true;
    }

    // Restore lockout state. Kept in localStorage, not sessionStorage: a
    // session-scoped counter reset whenever the app was relaunched (or the
    // page reloaded after a crash), which made the escalating lockout free to
    // bypass for anyone guessing the PIN.
    try {
      const lockoutData =
        localStorage.getItem('webmail_lockout') ?? sessionStorage.getItem('webmail_lockout');
      if (lockoutData) {
        const parsed = JSON.parse(lockoutData);
        attempts = parsed.attempts || 0;
        lockoutUntil = parsed.lockoutUntil || 0;
        if (lockoutUntil > Date.now()) {
          startLockoutTimer();
        }
      }
    } catch {
      // ignore
    }
  });

  // Prevent focus from escaping the lock overlay to elements behind it
  function trapFocus(event) {
    const overlay = document.getElementById('app-lock-overlay');
    if (overlay && !overlay.contains(event.target)) {
      event.target?.blur?.();
    }
  }
  window.addEventListener('focusin', trapFocus, true);

  onDestroy(() => {
    if (lockoutTimer) clearInterval(lockoutTimer);
    window.removeEventListener('focusin', trapFocus, true);
    restoreBackground();
  });

  function getLockoutDuration(attemptCount) {
    const idx = Math.min(attemptCount, LOCKOUT_DURATIONS.length - 1);
    return (LOCKOUT_DURATIONS[idx] || 0) * 1000;
  }

  function startLockoutTimer() {
    if (lockoutTimer) clearInterval(lockoutTimer);
    updateLockoutDisplay();
    lockoutTimer = setInterval(() => {
      if (Date.now() >= lockoutUntil) {
        clearInterval(lockoutTimer);
        lockoutTimer = null;
        // Changing it is what enables the keypad again.
        lockoutUntil = 0;
        lockoutRemaining = '';
        error = '';
      } else {
        updateLockoutDisplay();
      }
    }, 1000);
  }

  function updateLockoutDisplay() {
    const remaining = Math.ceil((lockoutUntil - Date.now()) / 1000);
    if (remaining <= 0) {
      lockoutRemaining = '';
      return;
    }
    const mins = Math.floor(remaining / 60);
    const secs = remaining % 60;
    lockoutRemaining =
      mins > 0
        ? i18n.t('ui.account.lockScreen.minutesSeconds', {
            minutes: mins,
            seconds: secs.toString().padStart(2, '0'),
          })
        : i18n.t('ui.account.lockScreen.seconds', { seconds: secs });
    error = i18n.t('ui.account.lockScreen.tooManyAttempts', { time: lockoutRemaining });
  }

  function saveLockoutState() {
    try {
      sessionStorage.removeItem('webmail_lockout');
    } catch {
      // ignore
    }
    try {
      localStorage.setItem(
        'webmail_lockout',
        JSON.stringify({
          attempts,
          lockoutUntil,
        }),
      );
    } catch {
      // ignore
    }
  }

  function handleDigit(digit) {
    if (loading || lockoutUntil > Date.now()) return;
    if (pin.length >= maxLength) return;

    error = '';
    pin += digit;

    if (pin.length === maxLength) {
      handlePinSubmit();
    }
  }

  function handleBackspace() {
    if (loading || lockoutUntil > Date.now()) return;
    pin = pin.slice(0, -1);
    error = '';
  }

  async function handlePinSubmit() {
    if (loading) return;
    if (pin.length < maxLength) {
      error = i18n.t('ui.account.lockScreen.enterFullPin');
      return;
    }

    // Check lockout
    if (lockoutUntil > Date.now()) {
      pin = '';
      return;
    }

    loading = true;
    error = '';

    try {
      const success = await unlockWithPin(pin);
      if (success) {
        attempts = 0;
        lockoutUntil = 0;
        saveLockoutState();
        emitUnlock();
      } else {
        attempts++;
        const duration = getLockoutDuration(attempts);
        if (duration > 0) {
          lockoutUntil = Date.now() + duration;
          startLockoutTimer();
        } else {
          error = i18n.t('ui.account.lockScreen.incorrectPin', { count: MAX_ATTEMPTS - attempts });
        }
        saveLockoutState();

        if (attempts >= MAX_ATTEMPTS) {
          error = i18n.t('ui.account.lockScreen.maxAttempts');
        }

        pin = '';
        shake = true;
        setTimeout(() => {
          shake = false;
        }, 500);
      }
    } catch (err) {
      console.error('[LockScreen] PIN unlock failed:', err);
      error = i18n.t('ui.account.lockScreen.unlockFailed');
      pin = '';
    } finally {
      loading = false;
    }
  }

  async function handlePasskeyAuth() {
    if (loading) return;
    loading = true;
    error = '';

    try {
      const result = await authenticatePasskey();
      if (result.success && result.prfOutput) {
        const unlocked = await unlockWithPasskey(result.prfOutput);
        if (unlocked) {
          attempts = 0;
          lockoutUntil = 0;
          saveLockoutState();
          emitUnlock();
          return;
        }
      }
      error = i18n.t('ui.account.lockScreen.passkeyAuthFailed');
      attempts++;
      const duration = getLockoutDuration(attempts);
      if (duration > 0) {
        lockoutUntil = Date.now() + duration;
        startLockoutTimer();
      }
      saveLockoutState();
      if (attempts >= MAX_ATTEMPTS) {
        error = i18n.t('ui.account.lockScreen.maxAttempts');
      }
    } catch (err) {
      if (err.name === 'NotAllowedError') {
        error = i18n.t('ui.account.lockScreen.cancelled');
      } else {
        console.error('[LockScreen] Passkey auth failed:', err);
        error = i18n.t('ui.account.lockScreen.passkeyFailed');
        attempts++;
        const duration = getLockoutDuration(attempts);
        if (duration > 0) {
          lockoutUntil = Date.now() + duration;
          startLockoutTimer();
        }
        saveLockoutState();
        if (attempts >= MAX_ATTEMPTS) {
          error = i18n.t('ui.account.lockScreen.maxAttempts');
        }
      }
    } finally {
      loading = false;
    }
  }

  // Keypad buttons act on pointerdown rather than click. On iOS a click only
  // fires after the finger lifts and WebKit's tap recognizer has decided the
  // touch was not a double-tap or scroll, so quick PIN entry dropped or
  // delayed digits. The click that still follows a handled pointerdown is
  // ignored; clicks with no preceding pointer (assistive tech) still work.
  let lastPointerPressAt = 0;
  const CLICK_AFTER_POINTER_MS = 1000;

  function pressKey(action, event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.currentTarget?.disabled) return;
    event.preventDefault();
    lastPointerPressAt = Date.now();
    action();
  }

  function clickKey(action) {
    if (Date.now() - lastPointerPressAt < CLICK_AFTER_POINTER_MS) return;
    action();
  }

  function handleKeydown(event) {
    // Moving between this screen's own buttons, and pressing the focused one,
    // is left to the browser. Nothing behind can take focus (it is inert).
    if (event.key === 'Tab') return;
    if (
      (event.key === 'Enter' || event.key === ' ') &&
      event.target?.closest?.('#app-lock-overlay button')
    ) {
      return;
    }

    // Block ALL keystrokes from reaching elements behind the lock overlay
    // (e.g., TipTap editor in an open compose window)
    event.preventDefault();
    event.stopPropagation();

    if (event.key >= '0' && event.key <= '9') {
      handleDigit(event.key);
    } else if (event.key === 'Backspace' || event.key === 'Delete') {
      handleBackspace();
    } else if (event.key === 'Enter' && pin.length === maxLength) {
      handlePinSubmit();
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<div
  class="lock-screen"
  role="dialog"
  aria-modal="true"
  aria-label={$t('ui.account.lockScreen.dialogLabel')}
>
  <div class="lock-container">
    <!-- Lock icon -->
    <div class="lock-icon" aria-hidden="true">
      <svg
        width="48"
        height="48"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
        <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
      </svg>
    </div>

    <h1 class="lock-title">Forward Email</h1>
    <p class="lock-subtitle">{$t('ui.account.lockScreen.subtitle')}</p>

    <!-- PIN dots -->
    <div
      class="pin-dots"
      class:shake
      aria-label={$t('ui.account.lockScreen.pinEntry', { entered: pin.length, total: maxLength })}
    >
      {#each Array(maxLength) as _, i}
        <div
          class="pin-dot"
          class:filled={i < pin.length}
          class:active={i === pin.length}
          aria-hidden="true"
        ></div>
      {/each}
    </div>

    <!-- Error message -->
    {#if error}
      <p class="error-message" role="alert">{error}</p>
    {/if}

    <!-- Loading indicator -->
    {#if loading}
      <div class="loading-indicator" aria-label={$t('ui.account.lockScreen.authenticating')}>
        <div class="spinner"></div>
      </div>
    {/if}

    <!-- Number pad -->
    <div class="numpad" role="group" aria-label={$t('ui.account.lockScreen.keypad')}>
      {#each [['1', '2', '3'], ['4', '5', '6'], ['7', '8', '9'], ['passkey', '0', 'backspace']] as row}
        <div class="numpad-row">
          {#each row as key}
            {#if key === 'passkey'}
              {#if showPasskeyOption}
                <button
                  class="numpad-key special"
                  type="button"
                  onclick={handlePasskeyAuth}
                  disabled={loading || lockoutUntil > Date.now()}
                  aria-label={$t('ui.account.lockScreen.unlockWithPasskey')}
                  title={$t('ui.account.lockScreen.usePasskey')}
                >
                  <svg
                    width="24"
                    height="24"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"></path>
                    <polyline points="10 17 15 12 10 7"></polyline>
                    <line x1="15" y1="12" x2="3" y2="12"></line>
                  </svg>
                </button>
              {:else}
                <div class="numpad-key placeholder"></div>
              {/if}
            {:else if key === 'backspace'}
              <button
                class="numpad-key special"
                type="button"
                onpointerdown={(event) => pressKey(handleBackspace, event)}
                onclick={() => clickKey(handleBackspace)}
                disabled={loading || pin.length === 0}
                aria-label={$t('ui.account.lockScreen.deleteDigit')}
              >
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path d="M21 4H8l-7 8 7 8h13a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2z"></path>
                  <line x1="18" y1="9" x2="12" y2="15"></line>
                  <line x1="12" y1="9" x2="18" y2="15"></line>
                </svg>
              </button>
            {:else}
              <button
                class="numpad-key digit"
                type="button"
                onpointerdown={(event) => pressKey(() => handleDigit(key), event)}
                onclick={() => clickKey(() => handleDigit(key))}
                disabled={loading || lockoutUntil > Date.now()}
                aria-label={key}
              >
                {key}
              </button>
            {/if}
          {/each}
        </div>
      {/each}
    </div>

    {#if showPasskeyOption}
      <p class="passkey-hint">{$t('ui.account.lockScreen.passkeyHint')}</p>
    {/if}
  </div>
</div>

<style>
  .lock-screen {
    position: fixed;
    inset: 0;
    touch-action: manipulation;
    z-index: 99999;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--surface-canvas);
    color: var(--fg-primary);
    font-family: var(--font-body);
    user-select: none;
    -webkit-user-select: none;
  }

  .lock-container {
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 2rem;
    max-width: 320px;
    width: 100%;
  }

  .lock-icon {
    margin-bottom: 1.5rem;
    opacity: 0.8;
  }

  .lock-title {
    font-size: 1.5rem;
    font-weight: 600;
    margin: 0 0 0.25rem;
  }

  .lock-subtitle {
    font-size: 0.875rem;
    opacity: 0.6;
    margin: 0 0 2rem;
  }

  .pin-dots {
    display: flex;
    gap: 14px;
    margin-bottom: 1.5rem;
    min-height: 16px;
  }

  .pin-dot {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    border: 2px solid var(--border-strong);
    transition: all 0.15s ease;
  }

  .pin-dot.filled {
    background: var(--fg-primary);
    border-color: var(--fg-primary);
    transform: scale(1.1);
  }

  .pin-dot.active {
    border-color: var(--fg-secondary);
  }

  .shake {
    animation: shake 0.5s ease-in-out;
  }

  @keyframes shake {
    0%,
    100% {
      transform: translateX(0);
    }
    20% {
      transform: translateX(-10px);
    }
    40% {
      transform: translateX(10px);
    }
    60% {
      transform: translateX(-6px);
    }
    80% {
      transform: translateX(6px);
    }
  }

  .error-message {
    color: var(--state-danger);
    font-size: 0.8125rem;
    margin: 0 0 1rem;
    text-align: center;
    min-height: 1.2em;
  }

  .loading-indicator {
    margin-bottom: 1rem;
  }

  .spinner {
    width: 24px;
    height: 24px;
    border: 2px solid var(--border-default);
    border-top-color: var(--fg-primary);
    border-radius: 50%;
    animation: spin 0.6s linear infinite;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .numpad {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .numpad-row {
    display: flex;
    gap: 20px;
    justify-content: center;
  }

  .numpad-key {
    width: 72px;
    height: 72px;
    border-radius: 50%;
    border: none;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: all 0.1s ease;
    -webkit-tap-highlight-color: transparent;
    /* No double-tap-to-zoom recognizer, so every tap registers promptly. */
    touch-action: manipulation;
    -webkit-touch-callout: none;
  }

  .numpad-key.digit {
    background: var(--surface-raised);
    color: var(--fg-primary);
    font-size: 1.75rem;
    font-weight: 300;
  }

  .numpad-key.digit:hover:not(:disabled) {
    background: var(--action-ghost-hover-bg);
  }

  .numpad-key.digit:active:not(:disabled) {
    background: var(--border-strong);
    transform: scale(0.95);
  }

  .numpad-key.special {
    background: transparent;
    color: var(--fg-secondary);
  }

  .numpad-key.special:hover:not(:disabled) {
    color: var(--fg-primary);
  }

  .numpad-key.placeholder {
    visibility: hidden;
    cursor: default;
  }

  .numpad-key:disabled {
    opacity: 0.3;
    cursor: not-allowed;
  }

  .passkey-hint {
    font-size: 0.75rem;
    opacity: 0.4;
    margin-top: 1.5rem;
  }

  /* Responsive adjustments for smaller screens */
  @media (max-height: 600px) {
    .lock-container {
      padding: 1rem;
    }

    .lock-icon {
      margin-bottom: 0.75rem;
    }

    .lock-subtitle {
      margin-bottom: 1rem;
    }

    .numpad-key {
      width: 60px;
      height: 60px;
    }

    .numpad-key.digit {
      font-size: 1.5rem;
    }

    .numpad-row {
      gap: 16px;
    }

    .numpad {
      gap: 8px;
    }
  }

  /* Safe area insets for mobile (--sai-* injected by Android WebView) */
  .lock-screen {
    padding-top: var(--sai-top, env(safe-area-inset-top, 0px));
    padding-bottom: var(--sai-bottom, env(safe-area-inset-bottom, 0px));
  }
</style>
