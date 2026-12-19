<script lang="ts">
  /**
   * Asks before a server's settings are removed from this device, in the
   * app's own dialog rather than the browser's confirm(), which the desktop
   * webview shows as a bare system box with the page address as its title.
   */
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { t } from '../../utils/i18n';

  interface Props {
    open: boolean;
    title: string;
    /** What happens to the account afterwards. */
    consequence: string;
    onConfirm: () => void;
  }

  let { open = $bindable(false), title, consequence, onConfirm }: Props = $props();
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="sm:max-w-[420px]" data-testid="confirm-remove">
    <Dialog.Header>
      <Dialog.Title>{title}</Dialog.Title>
    </Dialog.Header>
    <div class="space-y-2 py-2 text-sm text-muted-foreground">
      <p>{consequence}</p>
      <p>{$t('ui.mail.confirmRemove.body')}</p>
    </div>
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
        {$t('ui.mail.confirmRemove.remove')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
