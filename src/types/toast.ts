import type { Loose } from './loose';

/** The app's toast host (svelte/toastsHost.js). */
export interface ToastHost {
  show(message: string, type?: string, timeoutOrOptions?: Loose, action?: Loose): Loose;
  dismiss(id?: Loose): void;
  items?: { subscribe(run: (value: Loose) => void): () => void };
}
