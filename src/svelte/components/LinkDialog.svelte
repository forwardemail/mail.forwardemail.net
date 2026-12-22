<script lang="ts">
  /**
   * Asks for the address of a link in a small rich-text editor (signature,
   * template). In the app's own dialog: the macOS and iOS webviews have no
   * window.prompt(), so the button did nothing there.
   */
  import type { Editor } from '@tiptap/core';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { linkHref } from '../../utils/address';
  import { t } from '../../utils/i18n';

  let editor: Editor | null = null;
  let open = $state(false);
  let url = $state('');

  export function ask(target: Editor) {
    editor = target;
    url = target.getAttributes('link')?.href || '';
    open = true;
  }

  const apply = () => {
    open = false;
    const chain = editor?.chain().focus().extendMarkRange('link');
    const href = url.trim();
    if (!href) chain?.unsetLink().run();
    else chain?.setLink({ href: linkHref(href) }).run();
  };
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="sm:max-w-[400px]">
    <Dialog.Header>
      <Dialog.Title>{$t('compose.insertLinkTitle')}</Dialog.Title>
    </Dialog.Header>
    <Input
      aria-label={$t('ui.account.signature.linkUrl')}
      placeholder="https://example.com"
      inputmode="url"
      autocapitalize="off"
      bind:value={url}
      onkeydown={(event: KeyboardEvent) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        apply();
      }}
    />
    <p class="text-xs text-muted-foreground">{$t('compose.removeLinkHint')}</p>
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (open = false)}>{$t('common.cancel')}</Button>
      <Button onclick={apply}>
        {url.trim() ? $t('compose.insertLinkTitle') : $t('compose.removeLink')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
