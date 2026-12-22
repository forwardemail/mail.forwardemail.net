<script lang="ts">
  /**
   * Unsubscribe from a mailing list, from the reader.
   *
   * Shown only when the message carries a usable List-Unsubscribe header (see
   * list-unsubscribe.ts), and nothing happens without a confirmation that
   * names the destination.
   *
   * A list that supports one-click (RFC 8058) gets its POST from this
   * device, without cookies or a referrer, when the web app's service worker
   * can send it. Otherwise (or if it could not be sent) an email target is
   * preferred: it goes out from the user's own account, is kept out of Sent,
   * and does not open a page that learns their IP address. An https target
   * opens in the system browser.
   */
  import { Button } from '$lib/components/ui/button';
  import * as Dialog from '$lib/components/ui/dialog';
  import MailMinus from '@lucide/svelte/icons/mail-minus';
  import {
    canSendOneClick,
    getUnsubscribeOptions,
    sendOneClickUnsubscribe,
  } from '../../utils/list-unsubscribe';
  import { openExternalUrl } from '../../utils/external-links.js';
  import { activeAccount, isActiveAccount } from '../../utils/account-scope';
  import { i18n, t } from '../../utils/i18n';

  interface Props {
    nodemailer?: unknown;
    /** Account the message was delivered to; the email is sent from it. */
    account?: string;
    onToast?: (message: string, type?: string) => void;
  }

  const { nodemailer = null, account = '', onToast }: Props = $props();

  const options = $derived(getUnsubscribeOptions(nodemailer));
  let confirming = $state(false);
  let working = $state(false);
  // Shown in place of the button once done, for hosts without toasts
  let done = $state('');
  // The one-click request could not be sent: the email or the page instead
  let oneClickFailed = $state(false);
  // The reader keeps this component across messages
  $effect(() => {
    void nodemailer;
    done = '';
    confirming = false;
    oneClickFailed = false;
  });

  const oneClick = $derived(
    Boolean(options?.oneClick && options.url) && !oneClickFailed && canSendOneClick(),
  );

  const destination = $derived.by(() => {
    if (options?.mail && !oneClick) return options.mail.to;
    if (options?.url) {
      try {
        return new URL(options.url).hostname;
      } catch {
        return '';
      }
    }
    return '';
  });

  async function unsubscribe() {
    if (!options || working) return;
    working = true;
    try {
      if (oneClick && options.url) {
        const host = destination;
        if (await sendOneClickUnsubscribe(options.url)) {
          done = i18n.t('ui.mail.unsubscribe.requestSent');
          onToast?.(i18n.t('ui.mail.unsubscribe.requestSentTo', { target: host }), 'success');
          confirming = false;
        } else {
          // (the dialog now offers the email or the page instead)
          oneClickFailed = true;
          onToast?.(i18n.t('ui.mail.unsubscribe.requestFailed', { target: host }), 'error');
        }
        return;
      }

      if (options.mail) {
        const from = account || activeAccount();
        const { queueEmail } = await import('../../utils/outbox-service.js');
        await queueEmail(
          {
            from,
            to: [options.mail.to],
            subject: options.mail.subject,
            text: options.mail.body,
            // Not something to keep in Sent
            save_sent: false,
          },
          // In All inboxes the message may be another account's: it is sent
          // through that account's server, with its login.
          { sendAs: isActiveAccount(from) ? null : from },
        );
        done = i18n.t('ui.mail.unsubscribe.requestSent');
        onToast?.(
          i18n.t('ui.mail.unsubscribe.requestSentTo', { target: options.mail.to }),
          'success',
        );
      } else if (options.url) {
        await openExternalUrl(options.url);
        done = i18n.t('ui.mail.unsubscribe.pageOpened');
        onToast?.(i18n.t('ui.mail.unsubscribe.pageOpenedOn', { host: destination }), 'success');
      }
      confirming = false;
    } catch (err) {
      // queueEmail has already shown the demo-mode notice
      if (!(err as { isDemo?: boolean })?.isDemo) {
        onToast?.((err as Error)?.message || i18n.t('ui.mail.unsubscribe.failed'), 'error');
      }
    } finally {
      working = false;
    }
  }
</script>

{#if options && done}
  <span class="text-xs text-muted-foreground" data-testid="reader-unsubscribe-done">{done}</span>
{:else if options}
  <Button
    variant="ghost"
    size="sm"
    class="h-7 px-2 text-xs"
    onclick={() => (confirming = true)}
    data-testid="reader-unsubscribe"
  >
    <MailMinus class="h-3.5 w-3.5" />
    {$t('ui.mail.unsubscribe.button')}
  </Button>

  <Dialog.Root bind:open={confirming}>
    <Dialog.Content class="sm:max-w-[420px]">
      <Dialog.Header>
        <Dialog.Title>{$t('ui.mail.unsubscribe.title')}</Dialog.Title>
      </Dialog.Header>
      <div class="py-2 text-sm text-muted-foreground">
        {#if oneClick}
          <p>
            {$t('ui.mail.unsubscribe.oneClickBefore')}
            <strong class="text-foreground">{destination}</strong>
            {$t('ui.mail.unsubscribe.oneClickAfter')}
          </p>
        {:else if options.mail}
          <p>
            {$t('ui.mail.unsubscribe.mailBefore', {
              account: account || $t('ui.mail.unsubscribe.yourAccount'),
            })}
            <strong class="text-foreground">{options.mail.to}</strong>{$t(
              'ui.mail.unsubscribe.mailAfter',
            )}
          </p>
        {:else}
          <p>
            {$t('ui.mail.unsubscribe.pageBefore')}
            <strong class="text-foreground">{destination}</strong>
            {$t('ui.mail.unsubscribe.pageAfter')}
          </p>
        {/if}
        <p class="mt-2">
          {$t('ui.mail.unsubscribe.warning')}
        </p>
      </div>
      <Dialog.Footer>
        <Button variant="ghost" onclick={() => (confirming = false)}>{$t('common.cancel')}</Button>
        <Button onclick={unsubscribe} disabled={working} data-testid="reader-unsubscribe-confirm">
          {working ? $t('ui.mail.unsubscribe.working') : $t('ui.mail.unsubscribe.button')}
        </Button>
      </Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>
{/if}
