/**
 * Compose Window Entry Point (Tauri Desktop Only)
 *
 * Lightweight entry that mounts only the Compose component in a separate
 * Tauri window. Communicates with the main window via Tauri events.
 */

// Styles
// Brand mono face. Loaded eagerly rather than through font-loader.js because
// --type-label is the design system's most-used element, so a swap after first
// paint would flash across the whole UI. wght.css is the normal-weight subset
// set (no italic); unicode-range means only the Latin file is fetched in
// practice. Bundled locally: the CSP allows font-src 'self' data: only.
import '@fontsource-variable/jetbrains-mono/wght.css';
import './styles/fe-tokens.css';
import './styles/base.css';
import './styles/tokens.css';
import './styles/components/index.css';
import './styles/pages/index.css';
import './styles/main.css';
import './styles/native-feel.css';
import './styles/layout-preview.css';

import { mount, type Component } from 'svelte';
import Compose from './svelte/Compose.svelte';
import { createToastHost } from './svelte/toastsHost';
import { getEffectiveSettingValue } from './stores/settingsStore';
import { setChosenTextScale } from './utils/os-text-scale';
import type { Loose } from './types/loose';
import type { ToastHost } from './types/toast';
import { installPasteNormalizer } from './utils/paste-normalizer';
import { installNativeFeel } from './utils/native-feel';
import { bindExternalLinkInterceptor } from './utils/external-links.js';
import { installRuntimeErrorNotifier } from './utils/runtime-error-notifier';
import { initDbCryptoBridge, setExternalIdbKey } from './utils/db-crypto-bridge.js';
import { listenForComposeLockState } from './utils/compose-crypto-sync';
import { setAccountsWithoutOutgoing, setOutboxSenders } from './backends/smtp-account';
import { setHandedOverIdentities } from './utils/identities';
import { setHandedOverTemplates } from './stores/templatesStore';
import { setDraftRelay } from './utils/draft-service';
import {
  isLockEnabled,
  isUnlocked,
  isVaultConfigured,
  restoreSessionDek,
  wasUnlockedThisSession,
} from './utils/crypto-store.js';

// This window writes drafts and the outbox to IndexedDB like the main window
// does, so it needs the same at-rest encryption wiring or those rows are
// stored as plaintext while App Lock is on. Register the config provider
// before anything can touch the database (the registration itself is
// synchronous): the db client then holds sensitive writes until the config
// is pushed, and fails closed while no key is available.
initDbCryptoBridge().catch((err) => {
  console.error('[compose] db crypto bridge init failed:', err);
});
// Lock, unlock and turning App Lock off in the main window after this window
// opened.
void listenForComposeLockState();
// Same-session DEK restore as main.ts. Compose windows usually have their own
// sessionStorage, in which case this finds nothing and the key arrives with
// compose:init instead (see applyHandedOverIdbKey).
if (isLockEnabled() && isVaultConfigured() && wasUnlockedThisSession() && !isUnlocked()) {
  restoreSessionDek().catch((err: unknown) => {
    console.warn('[compose] session DEK restore failed:', err);
  });
}

/** Install the IDB subkey the main window sent with compose:init (base64). */
async function applyHandedOverIdbKey(idbKey: unknown) {
  if (typeof idbKey !== 'string' || !idbKey) return;
  try {
    const binary = atob(idbKey);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    await setExternalIdbKey(bytes);
  } catch (err) {
    console.error('[compose] Could not apply the database key from the main window:', err);
  }
}

// Undo WebKit's percent-encoded uri-list paste for text copied out of the
// editor. See paste-normalizer.ts for details.
installPasteNormalizer();
installNativeFeel();
// A link in the quoted message opens in the browser. Followed here, the site
// would replace the message being written and run inside the app's window.
bindExternalLinkInterceptor();

// Block <input type="file"> — WebKit's runOpenPanel crashes Tauri on macOS.
// File picking uses Tauri's dialog plugin instead (see file-picker.ts).
document.addEventListener(
  'click',
  (e) => {
    const target = e.target as HTMLElement;
    if (target instanceof HTMLInputElement && target.type === 'file') {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  },
  true,
);

// Apply theme from localStorage (shared with main window)
function applyTheme() {
  const theme = getEffectiveSettingValue('theme') || 'system';
  const prefersDark =
    window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const isDark = theme === 'dark' || (theme === 'system' && prefersDark);
  document.documentElement.classList.toggle('dark', isDark);
}

applyTheme();
// (and the text size chosen there)
setChosenTextScale(Number(getEffectiveSettingValue('text_size')));

// The compose window follows the main window's layout preview so the two do
// not sit side by side with different corners. Read once: the window is
// short-lived and the setting is changed from the main window.
document.documentElement.toggleAttribute(
  'data-layout-preview',
  Boolean(getEffectiveSettingValue('layout_preview')),
);

// Toast host
const toastsRoot = document.getElementById('toasts-root');
const toasts: ToastHost = toastsRoot
  ? createToastHost(toastsRoot)
  : { show: () => {}, dismiss: () => {} };

// Compose API reference
let composeApi: Record<string, unknown> = {};

// Mount Compose component
const composeRoot = document.getElementById('compose-root');
if (composeRoot) {
  mount(Compose as Component<Loose>, {
    target: composeRoot,
    props: {
      nativeWindow: true,
      toasts,
      onAddAccount: async () => {
        try {
          const { emit } = await import('@tauri-apps/api/event');
          await emit('compose:add-account', {});
        } catch {
          // Not in Tauri context — ignore
        }
      },
      // "Set up sending" opens Settings in the main window, which owns the
      // account settings and the mail engine.
      onSetUpSending: async () => {
        try {
          const { emit } = await import('@tauri-apps/api/event');
          await emit('compose:open-server-settings', {});
        } catch {
          // Not in Tauri context: ignore
        }
      },
      onManageTemplates: async () => {
        try {
          const { emit } = await import('@tauri-apps/api/event');
          await emit('compose:open-templates', {});
        } catch {
          // Not in Tauri context: ignore
        }
      },
      registerApi: (api: Record<string, unknown>) => {
        composeApi = api;
        initFromTauriEvent();
      },
      onSent: async (result?: {
        archive?: boolean;
        queued?: boolean;
        scheduled?: boolean;
        sendAt?: unknown;
        draftId?: string;
        serverDraftId?: string;
        sourceMessageId?: string;
        sentCopyPayload?: Record<string, unknown>;
        // The send/queued/scheduled toast to surface in the MAIN window. We
        // don't show it here — this window closes right after — so we relay it.
        toast?: { message: string; type?: string };
      }) => {
        // Notify the main window about the send so it can clean up the draft
        // (the compose webview can't access IDB / db worker reliably) and show
        // the toast where the user is actually looking.
        try {
          const { emit } = await import('@tauri-apps/api/event');
          await emit('compose:sent', result || {});
        } catch {
          // Not in Tauri context — ignore
        }
        // Fallback close. Compose.svelte's closeNativeWindow() is the primary,
        // macOS-crash-safe close (it defers off the AppKit tick and disables
        // the close animation, see closeNativeWindow() for why); this is a
        // backstop in case that path didn't run.
        setTimeout(async () => {
          try {
            const { getCurrentWindow } = await import('@tauri-apps/api/window');
            const win = getCurrentWindow();
            if (/Mac/i.test(navigator.platform || '')) {
              try {
                const { invoke } = await import('@tauri-apps/api/core');
                await invoke('macos_disable_close_animation', { label: win.label });
              } catch {
                // Best-effort — fall through to closing normally either way.
              }
            }
            win.close();
          } catch {
            window.close();
          }
        }, 500);
      },
    },
  });
  // Mounted: the compose.html fatal overlay stands down for runtime errors
  // (it checks this flag) and the throttled toast takes over. Mount failures
  // above still reach the overlay because the flag is set only after mount.
  (globalThis as { __appBootstrapped?: boolean }).__appBootstrapped = true;
  installRuntimeErrorNotifier(toasts);
}

// Long enough for a draft with attachments to upload on a slow line.
const DRAFT_SAVE_WAIT_MS = 60_000;
const draftSaves = new Map<string, (error: string | null) => void>();
let draftAnswers: Promise<unknown> | null = null;

/**
 * Ask the main window to save a draft this window wrote to the database, and
 * wait for it to say how that went. Only the main window may use the mail
 * engine (see utils/draft-service.js, setDraftRelay).
 */
async function saveDraftInMainWindow(account: string, id: string): Promise<void> {
  const { listen, emit } = await import('@tauri-apps/api/event');
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  draftAnswers ||= listen('compose:draft-saved', (event: { payload: unknown }) => {
    const { requestId, error } = (event.payload || {}) as { requestId?: string; error?: string };
    const settle = requestId ? draftSaves.get(requestId) : null;
    if (settle) settle(error || null);
  });
  await draftAnswers;
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const answer = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      draftSaves.delete(requestId);
      reject(
        Object.assign(new Error('The main window did not answer. The draft is on this device.'), {
          unanswered: true,
        }),
      );
    }, DRAFT_SAVE_WAIT_MS);
    draftSaves.set(requestId, (error) => {
      clearTimeout(timer);
      draftSaves.delete(requestId);
      if (error) reject(new Error(error));
      else resolve();
    });
  });
  await emit('compose:save-draft', { label: getCurrentWindow().label, requestId, account, id });
  await answer;
}

function removeDraftInMainWindow(account: string, id: string): void {
  void (async () => {
    try {
      const { emit } = await import('@tauri-apps/api/event');
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await emit('compose:remove-draft', { label: getCurrentWindow().label, account, id });
    } catch {
      // The draft stays on the server and can be deleted from Drafts.
    }
  })();
}

/**
 * Set up Tauri event handshake with the main window.
 *
 * Protocol:
 *   1. Listen for `compose:init` (main window sends prefill data)
 *   2. Emit `compose:ready` with our window label so the main window knows we're listening
 *   3. Main window responds with `compose:init` containing the prefill
 *
 * Fallback: if no init event arrives within 2s, open a blank compose.
 */
async function initFromTauriEvent() {
  try {
    const { listen, emit } = await import('@tauri-apps/api/event');
    const { getCurrentWindow } = await import('@tauri-apps/api/window');

    let initialized = false;

    // Listen for prefill data from the main window
    listen('compose:init', (event: { payload: unknown }) => {
      if (initialized) return;
      initialized = true;

      const {
        action,
        prefill,
        auth,
        sentFolder,
        undoSendDelay,
        idbKey,
        outboxSenders,
        identities,
        engineAccounts,
        withoutOutgoing,
        templates,
      } = event.payload as {
        action?: string;
        prefill?: Record<string, unknown>;
        auth?: Record<string, string>;
        sentFolder?: string;
        undoSendDelay?: string;
        idbKey?: string;
        outboxSenders?: string[];
        identities?: Record<string, unknown>;
        engineAccounts?: string[];
        withoutOutgoing?: string[];
        templates?: unknown;
      };

      setOutboxSenders(outboxSenders);
      setHandedOverIdentities(identities);
      setAccountsWithoutOutgoing(withoutOutgoing);
      setHandedOverTemplates(templates, (template) => {
        void emit('compose:save-template', template);
      });
      setDraftRelay(
        Array.isArray(engineAccounts) && engineAccounts.length
          ? {
              accounts: engineAccounts,
              save: saveDraftInMainWindow,
              remove: removeDraftInMainWindow,
            }
          : null,
      );

      // App Lock: the main window may pass its IDB subkey so drafts and the
      // outbox written here are sealed like everywhere else. Without it this
      // window fails closed (local draft and outbox writes are refused).
      void applyHandedOverIdbKey(idbKey);

      // Mirror the undo-send device setting into this webview's localStorage so
      // getEffectiveSettingValue('undo_send_delay') reads it here too. Safe to
      // persist (it's not a secret, unlike the tab-scoped auth keys above).
      if (undoSendDelay !== undefined) {
        try {
          localStorage.setItem('webmail_undo_send_delay', undoSendDelay);
        } catch {
          // Storage may be unavailable
        }
      }

      // Inject auth credentials into storage for this webview.
      // On Windows, WebView2 may isolate storage per webview, so the
      // compose window needs credentials passed explicitly from main.
      // Keys must use the 'webmail_' prefix to match the Local utility.
      //
      // sessionStorage ONLY: all four keys (email, alias_auth, api_key,
      // authToken) are tab-scoped, so Local.get reads sessionStorage first,
      // and writing localStorage here would persist plaintext credentials,
      // clobbering the App-Lock-encrypted copies on platforms where windows
      // share localStorage (macOS/Linux WebKit).
      if (auth) {
        const PREFIX = 'webmail_';
        for (const [key, value] of Object.entries(auth)) {
          if (value) {
            try {
              sessionStorage.setItem(`${PREFIX}${key}`, value);
            } catch {
              // Storage may be unavailable
            }
          }
        }
      }

      // Hand over the Sent folder resolved by the main window so the compose
      // window can save its own Sent copy (with full attachment content).
      if (sentFolder && typeof composeApi.setSentFolder === 'function') {
        composeApi.setSentFolder(sentFolder);
      }

      if (action === 'reply' && typeof composeApi.reply === 'function') {
        composeApi.reply(prefill);
      } else if (action === 'forward' && typeof composeApi.forward === 'function') {
        composeApi.forward(prefill);
      } else if (typeof composeApi.open === 'function') {
        composeApi.open(prefill);
      }
    });

    // Signal to main window that we're ready to receive init data
    const label = getCurrentWindow().label;
    emit('compose:ready', { label });

    // Fallback: if main window doesn't respond within 2s, open blank compose
    setTimeout(() => {
      if (!initialized) {
        initialized = true;
        if (typeof composeApi.open === 'function') composeApi.open();
      }
    }, 2000);
  } catch {
    // Not in Tauri — open blank compose immediately
    if (typeof composeApi.open === 'function') composeApi.open();
  }
}
