/// <reference types="vite/client" />

// Extend Vite's ImportMetaEnv with our custom variables
declare global {
  interface ImportMetaEnv {
    readonly VITE_APP_VERSION: string;
    readonly VITE_BUILD_HASH: string;
    readonly VITE_PKG_VERSION: string;
    /**
     * Set only by `pnpm build:e2e`. Gates the pairing-scanner decoder
     * injection point so a shipped build cannot be steered into a fake
     * decoder. See device-sync/scanner.ts.
     */
    readonly VITE_E2E?: string;
  }

  // The same globals, reached through globalThis (main.ts)
  var __swRegistration: ServiceWorkerRegistration | undefined;
  var __performAppUpdate: ((version?: string) => Promise<void>) | undefined;
  var __checkForWebUpdates: Window['__checkForWebUpdates'];
  var __markAppBootstrapped: (() => void) | undefined;
  var __TAURI_INTERNALS__: unknown;
  var gtag: ((...args: unknown[]) => void) | undefined;

  interface Window {
    __swRegistration?: ServiceWorkerRegistration;
    __performAppUpdate?: (version?: string) => Promise<void>;
    __checkForWebUpdates?: () => Promise<{
      upToDate: boolean;
      currentVersion: string | null;
      latestVersion: string | null;
    }>;
    /** Set by the terminal client (src/cli/app.ts): its own update check. */
    __forwardemailCheckForUpdates?: () => Promise<{
      upToDate: boolean;
      currentVersion: string;
      latestVersion: string | null;
      message: string;
    }>;
    gtag?: (...args: unknown[]) => void;
    /**
     * E2E-only: supplies a decoder to the pairing scanner so the flow can be
     * driven without a physical camera. Honoured only in VITE_E2E builds.
     */
    __feDeviceSyncDecoder?: () => Promise<unknown>;
  }
}

export {};
