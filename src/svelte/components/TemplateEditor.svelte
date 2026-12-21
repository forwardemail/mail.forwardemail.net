<script lang="ts">
  /**
   * One template being written, in Settings > Templates and in the composer's
   * "Save this message as a template". Blanks are put in with the buttons over
   * the text: around the selected words, or as a new one to name.
   */
  import { onDestroy, onMount, untrack } from 'svelte';
  import { Editor } from '@tiptap/core';
  import StarterKit from '@tiptap/starter-kit';
  import Link from '@tiptap/extension-link';
  import Underline from '@tiptap/extension-underline';
  import TextStyle from '@tiptap/extension-text-style';
  import Color from '@tiptap/extension-color';
  import FontFamily from '@tiptap/extension-font-family';
  import Highlight from '@tiptap/extension-highlight';
  import TextAlign from '@tiptap/extension-text-align';
  import { TextSelection } from '@tiptap/pm/state';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import Bold from '@lucide/svelte/icons/bold';
  import Italic from '@lucide/svelte/icons/italic';
  import Link2 from '@lucide/svelte/icons/link-2';
  import Plus from '@lucide/svelte/icons/plus';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import { i18n, t } from '../../utils/i18n';
  import { FontSize, TextDirection } from '../../utils/compose-format';
  import { htmlToPlainText } from '../../utils/sanitize.js';
  import {
    blankToken,
    cleanBlankName,
    cleanShortcut,
    FIRST_NAME,
    MAX_TEMPLATE_CHARS,
    MAX_TEMPLATES,
    TODAY,
    type MailTemplate,
  } from '../../utils/templates';
  import { cleanTemplateHtml } from '../../utils/template-html';
  import { TemplateBlanks } from '../../utils/template-blanks';
  import { listTemplates, saveTemplate } from '../../stores/templatesStore';
  import { isAiAbort } from '../../utils/ai/client';
  import {
    aiConfigVersion,
    aiDestinationLabel,
    aiEndpoint,
    aiFeatureOn,
    loadAiConfig,
  } from '../../utils/ai/config';
  import { suggestBlanks, type BlankSuggestion } from '../../utils/ai/template-ai';

  interface Props {
    template: MailTemplate;
    /** The accounts it can be kept for; the choice shows when there are several. */
    accounts: string[];
    /** Whose AI Assistant suggests blanks. */
    aiAccount: string;
    onSaved: (template: MailTemplate) => void;
    onCancel: () => void;
    onDuplicate?: (template: MailTemplate) => void;
    onDelete?: () => void;
    onDirty?: (dirty: boolean) => void;
  }

  let {
    template,
    accounts,
    aiAccount,
    onSaved,
    onCancel,
    onDuplicate,
    onDelete,
    onDirty = () => {},
  }: Props = $props();

  // The host keys this component by template, so one is edited from start to end.
  const start = untrack(() => template);
  const uid = $props.id();
  let name = $state(start.name);
  let shortcut = $state(start.shortcut);
  let subject = $state(start.subject);
  let account = $state(start.account);
  let html = $state(start.html);
  let error = $state('');
  let saving = $state(false);
  let editorEl = $state<HTMLDivElement | null>(null);
  let editor: Editor | null = null;
  let revision = $state(0);

  const edited = () => {
    error = '';
    onDirty(true);
  };

  onMount(() => {
    editor = new Editor({
      element: editorEl!,
      extensions: [
        StarterKit,
        Link.configure({ openOnClick: false, autolink: true, linkOnPaste: true }),
        Underline,
        TextStyle,
        FontSize,
        Color,
        FontFamily,
        Highlight.configure({ multicolor: true }),
        TextAlign.configure({ types: ['heading', 'paragraph', 'listItem'] }),
        TextDirection,
        TemplateBlanks.configure({
          fill: false,
          autoLabel: (id) => i18n.t(id === FIRST_NAME ? 'templates.firstName' : 'templates.today'),
        }),
      ],
      editorProps: {
        attributes: {
          'aria-label': i18n.t('templates.message'),
          'aria-multiline': 'true',
          role: 'textbox',
        },
      },
      content: cleanTemplateHtml(start.html),
      onUpdate: ({ editor: view }) => {
        html = view.getHTML();
        edited();
      },
      onTransaction: () => (revision += 1),
    });
    html = editor.getHTML();
  });
  onDestroy(() => {
    request?.abort();
    editor?.destroy();
  });

  const isActive = (mark: string) => {
    void revision;
    return Boolean(editor?.isActive(mark));
  };

  const insert = (token: string) => editor?.chain().focus().insertContent(token).run();

  const addBlank = () => {
    if (!editor) return;
    const { from, to } = editor.state.selection;
    const words = cleanBlankName(editor.state.doc.textBetween(from, to, ' ', ' '));
    const label = words || i18n.t('templates.blank').toLowerCase();
    // (text, not HTML: the selected words may hold a "<")
    editor.view.dispatch(editor.state.tr.insertText(blankToken(label), from, to));
    // The name is selected, ready to be typed over.
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, from + 1, from + 1 + label.length),
      ),
    );
    editor.view.focus();
  };

  const link = () => {
    if (!editor) return;
    const url = window.prompt(
      i18n.t('ui.account.signature.linkUrl'),
      editor.getAttributes('link')?.href || '',
    );
    if (url === null) return;
    const chain = editor.chain().focus().extendMarkRange('link');
    if (!url.trim()) chain.unsetLink().run();
    else chain.setLink({ href: /^[a-z][\w+.-]*:/i.test(url) ? url : `https://${url}` }).run();
  };

  const value = (): MailTemplate => ({
    ...start,
    name: name.trim(),
    shortcut: cleanShortcut(shortcut),
    subject: subject.trim(),
    account,
    html: cleanTemplateHtml(html),
  });

  const problem = (next: MailTemplate): string => {
    if (!next.name) return i18n.t('templates.nameRequired');
    if (!htmlToPlainText(next.html).trim()) return i18n.t('templates.messageRequired');
    if (next.html.length > MAX_TEMPLATE_CHARS) return i18n.t('templates.tooLong');
    const others = listTemplates().filter((item) => item.id !== next.id);
    if (others.length >= MAX_TEMPLATES) {
      return i18n.t('templates.tooMany', { count: MAX_TEMPLATES });
    }
    const taken = others.some(
      (item) =>
        next.shortcut &&
        item.shortcut === next.shortcut &&
        (!item.account || !next.account || item.account === next.account),
    );
    return taken ? i18n.t('templates.shortcutTaken', { shortcut: `/${next.shortcut}` }) : '';
  };

  const save = async () => {
    if (saving) return;
    const next = value();
    error = problem(next);
    if (error) return;
    saving = true;
    try {
      if (await saveTemplate(next)) {
        onDirty(false);
        onSaved(next);
      } else {
        error = i18n.t('templates.saveFailed');
      }
    } catch {
      error = i18n.t('templates.saveFailed');
    } finally {
      saving = false;
    }
  };

  // ── Blanks suggested by the AI Assistant ──
  const aiOn = $derived.by(() => {
    void $aiConfigVersion;
    return aiFeatureOn(aiAccount, 'compose');
  });
  let request: AbortController | null = null;
  let asking = $state(false);
  let suggestions = $state<(BlankSuggestion & { on: boolean })[] | null>(null);

  const suggest = async () => {
    if (!editor || asking) return;
    const message = editor.getText({ blockSeparator: '\n' }).trim();
    if (!message) return;
    const own = new AbortController();
    request = own;
    asking = true;
    error = '';
    suggestions = null;
    try {
      const found = await suggestBlanks(
        aiEndpoint(aiAccount),
        { message, systemPrompt: loadAiConfig(aiAccount).systemPrompt },
        { signal: own.signal },
      );
      if (request === own) suggestions = found.map((item) => ({ ...item, on: true }));
    } catch (err) {
      if (request === own && !isAiAbort(err)) error = (err as Error).message;
    } finally {
      if (request === own) asking = false;
    }
  };

  const applySuggestions = () => {
    if (!editor || !suggestions) return;
    const chosen = suggestions.filter((item) => item.on && cleanBlankName(item.name));
    const { tr, doc } = editor.state;
    const places: { from: number; to: number; token: string }[] = [];
    doc.descendants((node, pos) => {
      if (!node.isTextblock) return true;
      const text = node.textBetween(0, node.content.size, undefined, '\ufffc');
      for (const item of chosen) {
        for (let i = text.indexOf(item.text); i !== -1; i = text.indexOf(item.text, i + 1)) {
          const from = pos + 1 + i;
          const to = from + item.text.length;
          if (places.some((place) => from < place.to && to > place.from)) continue;
          places.push({ from, to, token: blankToken(cleanBlankName(item.name)) });
        }
      }
      return false;
    });
    places.sort((a, b) => b.from - a.from);
    for (const place of places) tr.insertText(place.token, place.from, place.to);
    editor.view.dispatch(tr);
    suggestions = null;
  };
</script>

<div class="space-y-4" data-testid="template-editor">
  <div class="grid gap-4 sm:grid-cols-[1fr_12rem]">
    <div class="space-y-2">
      <Label for={`${uid}-name`}>{$t('templates.name')}</Label>
      <Input
        id={`${uid}-name`}
        maxlength={80}
        bind:value={name}
        oninput={edited}
        data-testid="template-name"
      />
    </div>
    <div class="space-y-2">
      <Label for={`${uid}-shortcut`}>{$t('templates.shortcut')}</Label>
      <div class="flex items-center gap-1">
        <span class="text-muted-foreground" aria-hidden="true">/</span>
        <Input
          id={`${uid}-shortcut`}
          maxlength={31}
          autocapitalize="none"
          autocomplete="off"
          spellcheck={false}
          bind:value={shortcut}
          oninput={edited}
          onblur={() => (shortcut = cleanShortcut(shortcut))}
          data-testid="template-shortcut"
        />
      </div>
    </div>
  </div>
  <div class="space-y-2">
    <Label for={`${uid}-subject`}>{$t('templates.subjectOptional')}</Label>
    <Input
      id={`${uid}-subject`}
      maxlength={300}
      dir="auto"
      bind:value={subject}
      oninput={edited}
      data-testid="template-subject"
    />
  </div>
  <div class="space-y-2">
    <span class="text-sm font-medium">{$t('templates.message')}</span>
    <div class="border border-border">
      <div class="flex flex-wrap items-center gap-1 border-b border-border bg-muted/40 p-1">
        <Button
          variant="ghost"
          size="icon"
          class="h-8 w-8 {isActive('bold') ? 'bg-accent' : ''}"
          aria-label={$t('compose.bold')}
          aria-pressed={isActive('bold')}
          onclick={() => editor?.chain().focus().toggleBold().run()}
        >
          <Bold class="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          class="h-8 w-8 {isActive('italic') ? 'bg-accent' : ''}"
          aria-label={$t('compose.italic')}
          aria-pressed={isActive('italic')}
          onclick={() => editor?.chain().focus().toggleItalic().run()}
        >
          <Italic class="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          class="h-8 w-8 {isActive('link') ? 'bg-accent' : ''}"
          aria-label={$t('compose.insertLink')}
          aria-pressed={isActive('link')}
          onclick={link}
        >
          <Link2 class="h-4 w-4" />
        </Button>
        <span class="mx-1 h-5 w-px bg-border" aria-hidden="true"></span>
        <Button variant="ghost" size="sm" onclick={addBlank} data-testid="template-add-blank">
          <Plus class="mr-1 h-4 w-4" />{$t('templates.blank')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onclick={() => insert(blankToken(FIRST_NAME))}
          data-testid="template-add-first-name"
        >
          <Plus class="mr-1 h-4 w-4" />{$t('templates.firstName')}
        </Button>
        <Button variant="ghost" size="sm" onclick={() => insert(blankToken(TODAY))}>
          <Plus class="mr-1 h-4 w-4" />{$t('templates.today')}
        </Button>
      </div>
      <div
        bind:this={editorEl}
        class="fe-template-editor fe-rich-text prose prose-sm dark:prose-invert max-w-none"
        data-testid="template-body"
      ></div>
    </div>
    <p class="text-xs text-muted-foreground">{$t('templates.blankHelp')}</p>
    {#if /<img\b/i.test(start.html)}
      <p class="text-xs text-muted-foreground">{$t('templates.picturesLeftOut')}</p>
    {/if}
  </div>

  {#if aiOn}
    <div class="space-y-2">
      <div class="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={asking}
          onclick={suggest}
          data-testid="template-ai-suggest"
        >
          <Sparkles class="mr-2 h-4 w-4" />{$t('templates.suggestBlanks')}
        </Button>
        <span class="text-xs text-muted-foreground">
          {$t('templates.suggestNote', { destination: aiDestinationLabel(aiAccount) })}
        </span>
      </div>
      {#if suggestions}
        <div class="space-y-2 border border-border p-3 text-sm" role="status">
          {#if suggestions.length}
            {#each suggestions as item (item.text)}
              <label class="flex items-start gap-2">
                <Checkbox bind:checked={item.on} />
                <span class="min-w-0 break-words">
                  {item.name}
                  <span class="text-muted-foreground">
                    {$t('templates.was', { text: item.text })}
                  </span>
                </span>
              </label>
            {/each}
            <div class="flex gap-2">
              <Button
                size="sm"
                disabled={!suggestions.some((item) => item.on)}
                onclick={applySuggestions}
                data-testid="template-ai-apply"
              >
                {$t('templates.accept')}
              </Button>
              <Button variant="ghost" size="sm" onclick={() => (suggestions = null)}>
                {$t('compose.discard')}
              </Button>
            </div>
          {:else}
            {$t('templates.suggestNone')}
          {/if}
        </div>
      {/if}
    </div>
  {/if}

  {#if accounts.length > 1 || account}
    <div class="space-y-2">
      <Label for={`${uid}-account`}>{$t('templates.useWith')}</Label>
      <select
        id={`${uid}-account`}
        class="h-9 w-full border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        bind:value={account}
        onchange={edited}
      >
        <option value="">{$t('templates.allAccounts')}</option>
        {#each [...new Set([...accounts, ...(account ? [account] : [])])] as item (item)}
          <option value={item}>{item}</option>
        {/each}
      </select>
    </div>
  {/if}

  {#if error}
    <p class="text-sm text-destructive" role="alert" data-testid="template-error">{error}</p>
  {/if}
  <div class="flex flex-wrap items-center gap-2">
    <Button onclick={save} disabled={saving} data-testid="template-save">
      {$t('templates.save')}
    </Button>
    <Button variant="ghost" onclick={onCancel}>{$t('common.cancel')}</Button>
    <span class="flex-1"></span>
    {#if onDuplicate}
      <Button variant="ghost" onclick={() => onDuplicate(value())}>
        {$t('templates.duplicate')}
      </Button>
    {/if}
    {#if onDelete}
      <Button
        variant="ghost"
        class="text-destructive"
        onclick={onDelete}
        data-testid="template-delete"
      >
        {$t('templates.delete')}
      </Button>
    {/if}
  </div>
</div>
