<script lang="ts">
  /**
   * Asks before a link in a message opens, showing the whole address with
   * the real host marked, so a phishing link or a tracking link is seen
   * before the browser goes there. On by default on phones and tablets,
   * where a stray tap opens a link and nothing shows its target first
   * (Settings > Privacy & Security).
   *
   * The address and the link's text come from the email. They are only ever
   * set as text, and nothing is fetched to build the dialog.
   */
  import { untrack } from 'svelte';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { getEffectiveSettingValue } from '../../stores/settingsStore';
  import { openExternalUrl } from '../../utils/external-links.js';
  import { describeLinkForConfirm, type LinkConfirm } from '../../utils/link-preview';
  import { linkToOpen } from '../../utils/tracking-params';
  import { t } from '../../utils/i18n';

  interface Props {
    /** Names the message and account on screen; the dialog closes when it changes. */
    resetKey?: string;
  }

  let { resetKey = '' }: Props = $props();

  let link: LinkConfirm | null = $state(null);
  let copied = $state(false);
  let cancelButton: HTMLButtonElement | null = $state(null);

  /**
   * Shows the dialog for a link. False when the setting is off or the link
   * is not one the app opens: the caller then goes on as it always has.
   * A link clicked while the dialog is up takes the place of the first.
   */
  export function ask(url: string, text = ''): boolean {
    if (getEffectiveSettingValue('confirm_open_links') !== true) return false;
    // Tracking parameters come off first when the user turned that on, so
    // the address shown is the one that opens.
    const next = describeLinkForConfirm(linkToOpen(url), text);
    if (!next) return false;
    link = next;
    copied = false;
    return true;
  }

  $effect(() => {
    void resetKey;
    untrack(() => (link = null));
  });

  async function copy() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      copied = true;
    } catch (err) {
      console.warn('[LinkConfirm] copy failed:', err);
    }
  }

  async function open() {
    if (!link) return;
    const { url } = link;
    link = null;
    try {
      await openExternalUrl(url, {
        log: (...args: unknown[]) => console.warn('[LinkConfirm]', ...args),
      });
    } catch (err) {
      console.warn('[LinkConfirm] Failed to open URL:', err);
    }
  }
</script>

<Dialog.Root
  bind:open={
    () => link !== null,
    (value) => {
      if (!value) link = null;
    }
  }
>
  <Dialog.Content
    class="sm:max-w-[480px]"
    data-testid="link-confirm"
    onOpenAutoFocus={(event) => {
      // Cancel has the focus, so Enter or a second stray tap opens nothing.
      event.preventDefault();
      cancelButton?.focus();
    }}
  >
    {#if link}
      <Dialog.Header>
        <Dialog.Title>{$t('ui.linkConfirm.title')}</Dialog.Title>
        <Dialog.Description>{$t('ui.linkConfirm.description')}</Dialog.Description>
      </Dialog.Header>
      <!-- Always left to right, also in Arabic and Hebrew: an address
           reordered by the text direction reads as another address. -->
      <p
        dir="ltr"
        class="max-h-40 min-w-0 overflow-y-auto border border-border bg-muted/30 p-3 text-start font-mono text-sm break-all text-muted-foreground select-text"
        data-testid="link-confirm-url"
      >
        {link.before}<strong class="font-bold text-foreground" data-testid="link-confirm-host">
          {link.host}
        </strong>{link.after}
      </p>
      {#if link.mismatch || link.hasUserinfo || link.isIdn || link.insecure}
        <ul class="space-y-1 text-sm text-state-caution" data-testid="link-confirm-warnings">
          {#if link.mismatch}
            <li data-testid="link-confirm-mismatch">
              {$t('ui.linkConfirm.mismatch', { host: link.mismatch.textHost })}
            </li>
          {/if}
          {#if link.hasUserinfo}
            <li data-testid="link-confirm-userinfo">{$t('ui.linkConfirm.userinfo')}</li>
          {/if}
          {#if link.isIdn}
            <li data-testid="link-confirm-idn">{$t('ui.linkConfirm.idn')}</li>
          {/if}
          {#if link.insecure}
            <li data-testid="link-confirm-insecure">{$t('ui.linkConfirm.insecure')}</li>
          {/if}
        </ul>
      {/if}
      <Dialog.Footer>
        <Button
          variant="ghost"
          bind:ref={cancelButton}
          data-testid="link-confirm-cancel"
          onclick={() => (link = null)}
        >
          {$t('common.cancel')}
        </Button>
        <Button variant="outline" data-testid="link-confirm-copy" onclick={copy}>
          {copied ? $t('ui.linkConfirm.copied') : $t('ui.linkConfirm.copy')}
        </Button>
        <Button data-testid="link-confirm-open" onclick={open}>
          {$t('ui.linkConfirm.open')}
        </Button>
      </Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>
