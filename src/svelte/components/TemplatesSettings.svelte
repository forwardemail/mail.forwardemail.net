<script lang="ts">
  /** Settings > Templates: the list, one template being edited, and moving them by file. */
  import { onDestroy } from 'svelte';
  import * as Card from '$lib/components/ui/card';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import Plus from '@lucide/svelte/icons/plus';
  import { pickFiles } from '../../utils/file-picker';
  import { isTauriDesktop } from '../../utils/platform.js';
  import { downloadFile } from '../../utils/download';
  import { i18n, t } from '../../utils/i18n';
  import { Accounts } from '../../utils/storage.js';
  import {
    MAX_TEMPLATES,
    newTemplateId,
    templatesToFile,
    textToTemplateHtml,
    type MailTemplate,
  } from '../../utils/templates';
  import { templatesFromFile } from '../../utils/template-html';
  import {
    deleteTemplate,
    importTemplates,
    saveTemplate,
    templates,
  } from '../../stores/templatesStore';
  import TemplateEditor from './TemplateEditor.svelte';

  interface Props {
    account: string;
    onToast?: (message: string, type?: string) => void;
  }

  let { account, onToast = () => {} }: Props = $props();

  let editing = $state<MailTemplate | null>(null);
  let dirty = $state(false);
  let removing = $state<MailTemplate | null>(null);
  // What to do once the user agrees to lose the changes.
  let leaving = $state<(() => void) | null>(null);
  let fileInput = $state<HTMLInputElement | null>(null);

  const accounts = $derived.by(() => {
    void account;
    return (Accounts.getAll() as { email: string }[]).map((item) => item.email.toLowerCase());
  });
  const isNew = $derived(!$templates.some((item) => item.id === editing?.id));

  const blank = (value: Partial<MailTemplate> = {}): MailTemplate => ({
    id: newTemplateId(),
    name: '',
    shortcut: '',
    subject: '',
    html: '',
    account: '',
    updatedAt: 0,
    ...value,
  });

  const edit = (template: MailTemplate | null) => {
    const go = () => {
      dirty = false;
      editing = template;
    };
    if (dirty) leaving = go;
    else go();
  };
  onDestroy(() => (editing = null));

  const addExamples = async () => {
    const examples = [
      ['followUp', 'followup'],
      ['invoice', 'invoice'],
      ['decline', 'decline'],
    ];
    for (const [key, shortcut] of examples.reverse()) {
      await saveTemplate(
        blank({
          name: i18n.t(`templates.examples.${key}.name`),
          subject: i18n.t(`templates.examples.${key}.subject`),
          shortcut,
          html: textToTemplateHtml(i18n.t(`templates.examples.${key}.body`)),
        }),
      );
    }
  };

  // The desktop app has its own file dialog; a file input does nothing there.
  const chooseFile = async () => {
    if (!isTauriDesktop) {
      fileInput?.click();
      return;
    }
    try {
      const [file] = (await pickFiles({ accept: '.json' })) || [];
      if (file) await load(file);
    } catch (error) {
      onToast((error as Error).message, 'error');
    }
  };

  const load = async (file: File) => {
    const incoming =
      file.size <= 5_000_000 ? templatesFromFile(await file.text().catch(() => '')) : [];
    if (!incoming.length) {
      onToast(i18n.t('templates.importFailed'), 'error');
      return;
    }
    const added = await importTemplates(incoming);
    if (added < 0) onToast(i18n.t('templates.saveFailed'), 'error');
    else onToast(i18n.t('templates.imported', { count: added }), 'success');
  };

  const exportTemplates = async () => {
    const filename = 'templates.json';
    const saved = await downloadFile(templatesToFile($templates), filename, 'application/json');
    if (saved === false) {
      onToast(i18n.t('ui.messages.mailService.saveFailed', { filename }), 'error');
    }
  };
</script>

<Card.Root>
  <Card.Header>
    <Card.Title>{$t('templates.title')}</Card.Title>
    <Card.Description>{$t('templates.settingsDescription')}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-6 {editing ? 'md:grid-cols-[13rem_minmax(0,1fr)]' : ''}">
    <!-- On a phone the list makes room for the template being edited. -->
    <div class="space-y-3 {editing ? 'hidden md:block' : ''}">
      <div class="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={$templates.length >= MAX_TEMPLATES}
          onclick={() => edit(blank())}
          data-testid="template-new"
        >
          <Plus class="mr-1 h-4 w-4" />{$t('templates.newTemplate')}
        </Button>
        {#if !$templates.length && !editing}
          <Button
            size="sm"
            variant="ghost"
            onclick={addExamples}
            data-testid="template-add-examples"
          >
            {$t('templates.addExamples')}
          </Button>
        {/if}
      </div>
      {#if $templates.length}
        <ul class="border border-border" data-testid="template-list">
          {#each $templates as template (template.id)}
            <li class="border-b border-border last:border-b-0">
              <button
                type="button"
                class="flex min-h-11 w-full flex-col justify-center px-3 py-1.5 text-left text-sm hover:bg-accent {editing?.id ===
                template.id
                  ? 'bg-accent'
                  : ''}"
                aria-current={editing?.id === template.id ? 'true' : undefined}
                onclick={() => editing?.id !== template.id && edit(template)}
              >
                <span class="w-full truncate font-medium">{template.name}</span>
                {#if template.shortcut || template.account}
                  <span class="w-full truncate text-xs text-muted-foreground">
                    {[template.shortcut && `/${template.shortcut}`, template.account]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                {/if}
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
    {#if editing}
      {#key editing.id}
        <TemplateEditor
          template={editing}
          {accounts}
          aiAccount={account}
          onDirty={(value) => (dirty = value)}
          onCancel={() => edit(null)}
          onSaved={() => {
            onToast(i18n.t('templates.saved'), 'success');
            edit(null);
          }}
          onDuplicate={isNew
            ? undefined
            : (template) =>
                edit(
                  blank({
                    ...template,
                    id: newTemplateId(),
                    shortcut: '',
                    name: i18n.t('templates.copyOf', { name: template.name }).slice(0, 80),
                  }),
                )}
          onDelete={isNew ? undefined : () => (removing = editing)}
        />
      {/key}
    {/if}
  </Card.Content>
</Card.Root>

<Card.Root>
  <Card.Header>
    <Card.Title>{$t('templates.moveTitle')}</Card.Title>
    <Card.Description>{$t('templates.moveDescription')}</Card.Description>
  </Card.Header>
  <Card.Content class="flex flex-wrap gap-2">
    <Button
      variant="outline"
      disabled={!$templates.length}
      onclick={exportTemplates}
      data-testid="template-export"
    >
      {$t('templates.export')}
    </Button>
    <Button variant="outline" onclick={chooseFile}>{$t('templates.import')}</Button>
    <input
      type="file"
      accept=".json,application/json"
      class="hidden"
      bind:this={fileInput}
      onchange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void load(file);
      }}
      data-testid="template-import-file"
    />
  </Card.Content>
</Card.Root>

<Dialog.Root open={Boolean(removing)} onOpenChange={(open) => !open && (removing = null)}>
  <Dialog.Content class="sm:max-w-[400px]">
    <Dialog.Header>
      <Dialog.Title>{$t('templates.deleteConfirm', { name: removing?.name || '' })}</Dialog.Title>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (removing = null)}>{$t('common.cancel')}</Button>
      <Button
        variant="destructive"
        onclick={async () => {
          const id = removing?.id;
          removing = null;
          dirty = false;
          editing = null;
          if (id && (await deleteTemplate(id))) onToast(i18n.t('templates.deleted'), 'success');
        }}
        data-testid="template-delete-confirm"
      >
        {$t('templates.delete')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root open={Boolean(leaving)} onOpenChange={(open) => !open && (leaving = null)}>
  <Dialog.Content class="sm:max-w-[400px]">
    <Dialog.Header>
      <Dialog.Title>{$t('ui.cards.filters.unsaved')}</Dialog.Title>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="ghost" onclick={() => (leaving = null)}>{$t('common.cancel')}</Button>
      <Button
        variant="destructive"
        onclick={() => {
          const go = leaving;
          leaving = null;
          go?.();
        }}
      >
        {$t('compose.discard')}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
