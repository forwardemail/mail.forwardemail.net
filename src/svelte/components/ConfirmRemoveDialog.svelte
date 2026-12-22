<script lang="ts">
  /**
   * Asks before something is removed, in the app's own dialog. Never use the
   * browser's confirm() for this: in the desktop and iOS apps it asks nothing
   * and its answer is always truthy.
   */
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { t } from '../../utils/i18n';

  interface Props {
    open: boolean;
    title: string;
    /** What happens afterwards. */
    consequence?: string;
    /** A second line. By default: only this device's settings are removed. */
    note?: string;
    /** The button that goes ahead: "Remove" by default. */
    confirmLabel?: string;
    onConfirm: () => void;
  }

  let {
    open = $bindable(false),
    title,
    consequence = '',
    note = $t('ui.mail.confirmRemove.body'),
    confirmLabel = $t('ui.mail.confirmRemove.remove'),
    onConfirm,
  }: Props = $props();
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="sm:max-w-[420px]" data-testid="confirm-remove">
    <Dialog.Header>
      <Dialog.Title>{title}</Dialog.Title>
    </Dialog.Header>
    {#if consequence || note}
      <div class="space-y-2 py-2 text-sm text-muted-foreground">
        {#if consequence}<p>{consequence}</p>{/if}
        {#if note}<p>{note}</p>{/if}
      </div>
    {/if}
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (open = false)}>{$t('common.cancel')}</Button>
      <Button
        variant="destructive"
        data-testid="confirm-remove-yes"
        onclick={() => {
          open = false;
          onConfirm();
        }}
      >
        {confirmLabel}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
