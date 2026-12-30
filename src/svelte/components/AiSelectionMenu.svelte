<script lang="ts">
  /**
   * A small menu over text selected in the message: improve, shorten, fix,
   * change the tone, translate, or say what to do. Shown only in the rich
   * editor, only over the user's own text (not the quote or the signature),
   * and not while the mouse is still selecting.
   */
  import type { Editor } from '@tiptap/core';
  import type { ComposeAi } from '../../utils/ai/compose-session';
  import { editorOwnEnd } from '../../utils/ai/compose-edit';
  import { COMPOSE_TONES, TRANSLATE_LANGUAGES } from '../../utils/ai/prompts';
  import { t } from '../../utils/i18n';

  interface Props {
    session: ComposeAi;
    editor: Editor | null;
    enabled: boolean;
  }

  let { session, editor, enabled }: Props = $props();

  const ai = $derived(session.state);

  let selecting = $state(false);
  let hasSelection = $state(false);
  let focused = $state(false);
  let dismissed = $state(false);
  let mode = $state<'main' | 'tone' | 'translate'>('main');
  let top = $state(0);
  let left = $state(0);
  let menu = $state<HTMLElement | null>(null);

  const visible = $derived(
    enabled &&
      Boolean(editor) &&
      hasSelection &&
      focused &&
      !selecting &&
      !dismissed &&
      $ai.status === 'idle',
  );

  const place = () => {
    if (!editor || !menu) return;
    const { from, to } = editor.state.selection;
    const start = editor.view.coordsAtPos(from);
    const end = editor.view.coordsAtPos(to);
    const height = menu.offsetHeight || 40;
    const width = menu.offsetWidth || 420;
    const margin = 8;
    let y = start.top - height - 6;
    if (y < margin) y = end.bottom + 6;
    top = y;
    left = Math.max(margin, Math.min(start.left, window.innerWidth - width - margin));
  };

  const update = () => {
    if (!editor) return;
    const { from, to, empty } = editor.state.selection;
    const inOwnText =
      !empty && to <= editorOwnEnd(editor) && editor.state.doc.textBetween(from, to).trim() !== '';
    if (!inOwnText) {
      mode = 'main';
      dismissed = false;
    }
    hasSelection = inOwnText;
    if (inOwnText) requestAnimationFrame(place);
  };

  $effect(() => {
    const current = editor;
    if (!current) return;
    const dom = current.view.dom as HTMLElement;
    const onSelection = () => {
      dismissed = false;
      update();
    };
    const onFocus = () => (focused = true);
    const onBlur = ({ event }: { event: FocusEvent }) => {
      // Focus moving into the menu keeps it open.
      if (menu && event?.relatedTarget instanceof Node && menu.contains(event.relatedTarget))
        return;
      focused = false;
    };
    const onDown = () => (selecting = true);
    const onUp = () => {
      if (!selecting) return;
      selecting = false;
      update();
    };
    current.on('selectionUpdate', onSelection);
    current.on('focus', onFocus);
    current.on('blur', onBlur);
    dom.addEventListener('mousedown', onDown);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('scroll', update, true);
    focused = current.isFocused;
    update();
    return () => {
      current.off('selectionUpdate', onSelection);
      current.off('focus', onFocus);
      current.off('blur', onBlur);
      dom.removeEventListener('mousedown', onDown);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('scroll', update, true);
    };
  });

  $effect(() => {
    if (visible && menu) requestAnimationFrame(place);
  });

  // The menu's buttons must not take the selection away from the editor.
  const keep = (event: MouseEvent) => event.preventDefault();

  const run = (action: 'improve' | 'shorten' | 'fix' | 'tone' | 'translate', options = {}) => {
    mode = 'main';
    void session.run(action, options);
  };

  const onKeydown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    dismissed = true;
    editor?.commands.focus();
  };

  const itemClass =
    'inline-flex h-8 items-center whitespace-nowrap px-2.5 text-[length:calc(13px*var(--fe-text-scale,1))] font-medium text-[var(--fg-inverse)] hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60';
</script>

{#if visible}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    bind:this={menu}
    role="toolbar"
    aria-label={$t('ui.aiPanels.selectionMenu.toolbarLabel')}
    tabindex="-1"
    class="fixed z-[60] flex max-w-[calc(100vw-1rem)] flex-wrap items-center gap-0.5 bg-[var(--surface-inverse)] p-1 shadow-lg"
    style="top: {top}px; left: {left}px"
    onmousedown={keep}
    onkeydown={onKeydown}
    data-testid="compose-ai-selection"
  >
    {#if mode === 'main'}
      <button
        type="button"
        class={itemClass}
        onclick={() => run('improve')}
        data-testid="compose-ai-sel-improve"
      >
        {$t('ui.cards.aiCompose.actions.improve')}
      </button>
      <button
        type="button"
        class={itemClass}
        onclick={() => run('shorten')}
        data-testid="compose-ai-sel-shorten"
      >
        {$t('ui.cards.aiCompose.actions.shorten')}
      </button>
      <button
        type="button"
        class={itemClass}
        onclick={() => run('fix')}
        data-testid="compose-ai-sel-fix"
      >
        {$t('ui.aiPanels.selectionMenu.fix')}
      </button>
      <button type="button" class={itemClass} aria-haspopup="true" onclick={() => (mode = 'tone')}>
        {$t('ui.aiPanels.selectionMenu.tone')}
      </button>
      <button
        type="button"
        class={itemClass}
        aria-haspopup="true"
        onclick={() => (mode = 'translate')}
        data-testid="compose-ai-sel-translate"
      >
        {$t('ui.aiPanels.selectionMenu.translate')}
      </button>
      <span class="mx-1 h-5 w-px bg-white/25" aria-hidden="true"></span>
      <button type="button" class={itemClass} onclick={() => session.setPanelOpen(true)}>
        {$t('ui.aiPanels.selectionMenu.askAi')}
      </button>
    {:else}
      <button
        type="button"
        class={itemClass}
        aria-label={$t('common.back')}
        onclick={() => (mode = 'main')}
      >
        ‹
      </button>
      {#if mode === 'tone'}
        {#each COMPOSE_TONES as tone (tone.id)}
          <button type="button" class={itemClass} onclick={() => run('tone', { tone: tone.id })}>
            {$t(`ui.aiPanels.tones.${tone.id}`)}
          </button>
        {/each}
      {:else}
        {#each TRANSLATE_LANGUAGES as language (language)}
          <button type="button" class={itemClass} onclick={() => run('translate', { language })}>
            {language}
          </button>
        {/each}
      {/if}
    {/if}
  </div>
{/if}
