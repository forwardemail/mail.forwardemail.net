<script lang="ts">
  /**
   * The AI Assistant's panel: the chat about the mail of the account on
   * screen (stores/aiChatStore.ts), and the floating button that opens it
   * where no rail holds that button. Mounted once for the whole app
   * (main.ts), above the composer, so it is there on every page and next to
   * a message being written, never behind it. Rendered only when the chat is
   * on for the account.
   *
   * On a computer or tablet the panel is a window that can be dragged by its
   * header and resized, or a column docked at the right that pushes the page
   * aside; on a phone it is a sheet. Minimising keeps the conversation, the
   * text in the box, the place in the conversation and an answer still
   * being written (stores/aiDock.ts).
   *
   * What the model writes is read as Markdown and cleaned down to text
   * elements (utils/ai/format.ts), the same while it is written and after.
   * A number it cites, [2], links to the message it came from; the messages
   * an answer cites are listed under it. A change it suggests is a card that
   * does nothing until Confirm is pressed.
   */
  import { Button } from '$lib/components/ui/button';
  import { Textarea } from '$lib/components/ui/textarea';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import Check from '@lucide/svelte/icons/check';
  import Copy from '@lucide/svelte/icons/copy';
  import CornerDownLeft from '@lucide/svelte/icons/corner-down-left';
  import Mic from '@lucide/svelte/icons/mic';
  import Minus from '@lucide/svelte/icons/minus';
  import PanelRight from '@lucide/svelte/icons/panel-right';
  import PictureInPicture2 from '@lucide/svelte/icons/picture-in-picture-2';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Send from '@lucide/svelte/icons/send';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import Square from '@lucide/svelte/icons/square';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import X from '@lucide/svelte/icons/x';
  import { onDestroy, onMount, tick } from 'svelte';
  import { get } from 'svelte/store';
  import AiLauncher from './AiLauncher.svelte';
  import { aiChatStore } from '../../stores/aiChatStore';
  import { AI_DOCK_DEFAULT, AI_DOCK_LIMITS, aiDock, type AiDockMode } from '../../stores/aiDock';
  import { currentAccount } from '../../stores/mailboxActions';
  import { answerHtml } from '../../utils/ai/format';
  import type { ChatExcerpt } from '../../utils/ai/chat';
  import type { ChatSource } from '../../utils/ai/tools';
  import { openNotificationTarget } from '../../utils/notification-open';
  import { aiChatRequest } from '../../stores/aiChatRequest';
  import { aiConfigVersion, aiFeatureOn, loadAiConfig } from '../../utils/ai/config';
  import { isLoopbackUrl } from '../../utils/ai/providers';
  import { startDictation, voiceSupported, type Dictation } from '../../utils/ai/voice';
  import { t } from '../../utils/i18n';

  const { turns, streaming, activity, busy, error } = aiChatStore.state;
  const { setAccount, send, again, stop, clear, lock, confirmAction, cancelAction } =
    aiChatStore.actions;
  const {
    layout,
    open,
    draft,
    focus: focusStore,
    selection,
    compose,
    railButtons,
    enabled: enabledStore,
  } = aiDock.state;
  const { setLayout, setOpen, resetPlace } = aiDock.actions;

  const account = $derived($currentAccount || '');
  /** The message open on screen, which "this email" refers to. */
  const focus = $derived($focusStore);

  // What the next question can be about, the nearest to hand first: text
  // selected in the open message, the draft being written, the open message.
  type About = 'selection' | 'draft' | 'message';
  const composeOpen = $derived(Boolean($compose?.open));
  const aboutOptions = $derived<About[]>([
    ...(focus && $selection.trim() ? (['selection'] as const) : []),
    ...(composeOpen ? (['draft'] as const) : []),
    ...(focus ? (['message'] as const) : []),
  ]);
  // The user's pick: one of them, or none at all. Until they pick, it is
  // whatever came to hand last: a message opened for writing, or a selection.
  let aboutChoice = $state<About | 'none' | null>(null);
  $effect(() => {
    // Another message: start over.
    void focus?.id;
    aboutChoice = null;
  });
  $effect(() => {
    aboutChoice = composeOpen ? 'draft' : null;
  });
  $effect(() => {
    if ($selection.trim()) aboutChoice = 'selection';
  });
  const about = $derived<About | null>(
    aboutChoice === 'none'
      ? null
      : aboutChoice && aboutOptions.includes(aboutChoice)
        ? aboutChoice
        : (aboutOptions[0] ?? null),
  );
  // (text selected in a message is asked about with the message it is in)
  const focusShown = $derived(about === 'message' || about === 'selection' ? focus : null);
  const aboutLabel = (kind: About) =>
    kind === 'draft'
      ? $t('ui.aiDock.aboutDraft')
      : kind === 'selection'
        ? $t('ui.aiDock.aboutSelection')
        : focus?.subject || $t('ui.aiPanels.common.noSubject');
  /** The draft or the selection as it is now, to send with the question. */
  const excerptNow = (): ChatExcerpt | null => {
    if (about === 'selection') return { kind: 'selection', text: $selection };
    if (about !== 'draft') return null;
    const written = $compose?.read();
    return { kind: 'draft', subject: written?.subject || '', text: written?.text || '' };
  };

  // `question` is what is asked of the model; the label shown is translated.
  const SUGGEST_FOCUSED = [
    { key: 'ui.aiPanels.chat.suggest.summarizeThread', question: 'Summarize this thread' },
    { key: 'ui.aiPanels.chat.suggest.whatWanted', question: 'What does this email want from me?' },
    { key: 'ui.aiPanels.chat.suggest.findEarlier', question: 'Find earlier messages about this' },
  ];
  const SUGGEST_DRAFT = [
    { key: 'ui.aiDock.suggest.reviewDraft', question: 'Review my draft and suggest improvements' },
    { key: 'ui.aiDock.suggest.shortenDraft', question: 'Write a shorter version of my draft' },
  ];
  const SUGGEST_SELECTION = [
    { key: 'ui.aiDock.suggest.explainSelection', question: 'Explain the selected text' },
    { key: 'ui.aiPanels.chat.suggest.findEarlier', question: 'Find earlier messages about this' },
  ];
  const SUGGEST = [
    { key: 'ui.aiPanels.chat.suggest.needsReply', question: 'What needs a reply from me?' },
    { key: 'ui.aiPanels.chat.suggest.catchUp', question: 'Catch me up on unread mail' },
    { key: 'ui.aiPanels.chat.suggest.findInvoices', question: 'Find invoices from last month' },
  ];
  const suggestions = $derived(
    about === 'draft'
      ? SUGGEST_DRAFT
      : about === 'selection'
        ? SUGGEST_SELECTION
        : about === 'message'
          ? SUGGEST_FOCUSED
          : SUGGEST,
  );

  const escape = (value: string) =>
    value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  /**
   * An answer as HTML: read and cleaned by answerHtml, with the numbers it
   * cites turned into links to them.
   */
  const answerMarkup = (content: string, sources: ChatSource[] | undefined, index: number) => {
    const known = new Map((sources || []).map((source) => [source.ref, source]));
    const html = answerHtml(content, { copyLabel: $t('ui.aiDock.copyCode') });
    // (only in the text: never inside a tag)
    return html.replace(/<[^>]*>|\[(\d{1,3})\]/g, (whole, ref) => {
      const source = ref ? known.get(Number(ref)) : null;
      if (!source) return whole;
      const label = escape(
        $t('ui.aiPanels.chat.openSource', {
          ref,
          subject: source.subject || $t('ui.aiPanels.chat.sourceFallback'),
        }),
      );
      return `<button type="button" class="fe-cite" data-turn="${index}" data-ref="${ref}" aria-label="${label}">${ref}</button>`;
    });
  };

  const openSource = (source: ChatSource) => {
    openNotificationTarget({ account, folder: source.folder, messageId: source.id });
  };

  let copied = $state('');
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  /** Copy text, and say so on the button that did it for a moment. */
  const copyText = async (text: string, mark: string) => {
    try {
      await navigator.clipboard.writeText(text);
      flash(mark);
    } catch {
      copied = '';
    }
  };

  const flash = (mark: string) => {
    copied = mark;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copied = ''), 1500);
  };

  /**
   * Put an answer into the message being written, at the caret, without the
   * numbers that cite mail. The composer does it, as for its own AI actions.
   */
  const insertAnswer = async (content: string, mark: string) => {
    const done = await $compose?.insert(content.replace(/\s*\[\d{1,3}\]/g, ''));
    if (done) flash(mark);
  };

  const onLogClick = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    const copyCode = target?.closest?.('button[data-ai-copy]') as HTMLElement | null;
    if (copyCode) {
      const code = copyCode.parentElement?.querySelector('pre')?.textContent || '';
      const label = copyCode.textContent;
      void navigator.clipboard
        .writeText(code.replace(/\n$/, ''))
        .then(() => {
          copyCode.textContent = $t('ui.aiDock.copied');
          setTimeout(() => (copyCode.textContent = label), 1500);
        })
        .catch(() => {});
      return;
    }
    const cite = (event.target as HTMLElement | null)?.closest?.(
      'button.fe-cite',
    ) as HTMLElement | null;
    if (!cite) return;
    const turn = $turns[Number(cite.dataset.turn)];
    const source = turn?.sources?.find((item) => item.ref === Number(cite.dataset.ref));
    if (source) openSource(source);
  };

  const shortDate = (iso: string) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? ''
      : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  };

  const actionTitle = (action: { action: string; ids: string[]; folder?: string }) => {
    const count = action.ids.length;
    const form = count === 1 ? 'One' : 'Many';
    if (action.action === 'archive') return $t(`ui.aiPanels.chat.actionArchive${form}`, { count });
    if (action.action === 'move')
      return $t(`ui.aiPanels.chat.actionMove${form}`, { count, folder: action.folder });
    return $t(`ui.aiPanels.chat.actionMarkRead${form}`, { count });
  };

  const actionConfirm = (action: { action: string; ids: string[] }) => {
    const count = action.ids.length;
    if (action.action === 'archive') return $t('ui.aiPanels.chat.confirmArchive', { count });
    if (action.action === 'move') return $t('ui.aiPanels.chat.confirmMove', { count });
    return $t('ui.aiPanels.chat.confirmMarkRead', { count });
  };

  const ask = (question: string) => {
    if (!question.trim() || $busy) return;
    void send(question, { focus: focusShown, excerpt: excerptNow() });
  };

  const enabled = $derived($enabledStore);
  const canDictate = $derived.by(() => {
    void $aiConfigVersion;
    return voiceSupported() && aiFeatureOn(account, 'voice');
  });
  const destination = $derived.by(() => {
    void $aiConfigVersion;
    const { baseUrl } = loadAiConfig(account);
    if (isLoopbackUrl(baseUrl)) return $t('ui.cards.aiChat.localModel');
    try {
      return new URL(baseUrl).host;
    } catch {
      return $t('ui.cards.aiChat.yourProvider');
    }
  });

  let listening = $state(false);
  let dictation: Dictation | null = null;
  let inputEl = $state<HTMLTextAreaElement | null>(null);
  let panelEl = $state<HTMLElement | null>(null);
  let logEl = $state<HTMLElement | null>(null);

  // The conversation follows the account; with the chat off there is none.
  $effect(() => {
    setAccount(enabled ? account : '');
  });
  const shown = $derived(enabled && $open);

  // ── Where the panel is ─────────────────────────────────────────────────

  // Below the tablet width the panel is a sheet; above it, the user's choice.
  let wide = $state(true);
  let viewport = $state({ width: 1280, height: 800 });
  const mode = $derived<AiDockMode | 'sheet'>(wide ? $layout.mode : 'sheet');
  // A docked column pushes the page aside where the window is wide enough to
  // leave the page its room; in a narrower one it lies over the right of it.
  const canPush = $derived(viewport.width >= AI_DOCK_LIMITS.pageWidth + AI_DOCK_LIMITS.minWidth);
  // While the panel is dragged or resized: its box, not yet saved.
  let moving = $state<{ x: number; y: number; width: number; height: number } | null>(null);
  let dockDrag = $state<number | null>(null);
  const EDGE = 8;

  const clamp = (value: number, min: number, max: number) =>
    Math.min(Math.max(value, min), Math.max(min, max));

  /** The floating window's box, kept whole inside the window of the app. */
  const box = $derived.by(() => {
    const from = moving || $layout;
    const width = clamp(from.width, AI_DOCK_LIMITS.minWidth, viewport.width - EDGE * 2);
    const height = clamp(from.height, AI_DOCK_LIMITS.minHeight, viewport.height - EDGE * 2);
    return {
      width,
      height,
      // (null: where the app puts it, in the bottom right corner; styles/ai-dock.css)
      x: from.x === null ? null : clamp(from.x, EDGE, viewport.width - width - EDGE),
      y: from.y === null ? null : clamp(from.y, EDGE, viewport.height - height - EDGE),
    };
  });
  const dockMax = $derived(
    Math.min(
      AI_DOCK_LIMITS.maxDockWidth,
      viewport.width - (canPush ? AI_DOCK_LIMITS.pageWidth : AI_DOCK_LIMITS.minWidth),
    ),
  );
  const dockWidth = $derived(
    clamp(dockDrag ?? $layout.dockWidth, AI_DOCK_LIMITS.minWidth, dockMax),
  );
  const panelStyle = $derived(
    mode === 'floating'
      ? `--fe-ai-width:${box.width}px;width:${box.width}px;height:${box.height}px;${
          box.x === null || box.y === null ? '' : `left:${box.x}px;top:${box.y}px;`
        }`
      : mode === 'docked'
        ? `width:${dockWidth}px;`
        : '',
  );
  const docked = $derived(shown && mode === 'docked');
  // A composer that fills or dims the window is over the rail and its button.
  let composeCoversRail = $state(false);
  // The floating button shows where no rail holds one (or shows one), and steps aside for
  // the window or the sheet it opened (a docked column leaves it in place).
  const floatingButton = $derived(
    enabled && (!$open || docked) && ($railButtons === 0 || composeCoversRail),
  );

  // The page makes room: for a docked column, and at the bottom right corner
  // for the button, so nothing else is put on top of it (styles/ai-dock.css).
  // The rail holds that corner with the assistant off too, so toasts and a
  // floating composer stand beside it then as well.
  $effect(() => {
    const root = document.documentElement;
    if (docked) root.setAttribute('data-fe-ai-docked', canPush ? 'push' : 'over');
    else root.removeAttribute('data-fe-ai-docked');
    root.style.setProperty('--fe-ai-dock-width', docked ? `${dockWidth}px` : '0px');
    root.style.setProperty(
      '--fe-ai-corner',
      !wide ? '0px' : $railButtons > 0 ? '56px' : floatingButton ? '60px' : '0px',
    );
  });

  const startMove = (event: PointerEvent, resize: '' | 'nw' | 'se') => {
    if (mode !== 'floating' || event.button !== 0 || !panelEl) return;
    if (!resize && (event.target as HTMLElement).closest('button, a, input, [role="menuitem"]')) {
      return;
    }
    event.preventDefault();
    const rect = panelEl.getBoundingClientRect();
    const start = { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    const { minWidth, minHeight } = AI_DOCK_LIMITS;
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);
    const onMove = (move: PointerEvent) => {
      const dx = move.clientX - event.clientX;
      const dy = move.clientY - event.clientY;
      if (!resize) {
        moving = {
          ...start,
          x: clamp(start.x + dx, EDGE, viewport.width - start.width - EDGE),
          y: clamp(start.y + dy, EDGE, viewport.height - start.height - EDGE),
        };
      } else if (resize === 'se') {
        moving = {
          ...start,
          width: clamp(start.width + dx, minWidth, viewport.width - start.x - EDGE),
          height: clamp(start.height + dy, minHeight, viewport.height - start.y - EDGE),
        };
      } else {
        // The top left corner moves; the bottom right one stays where it is.
        const width = clamp(start.width - dx, minWidth, start.x + start.width - EDGE);
        const height = clamp(start.height - dy, minHeight, start.y + start.height - EDGE);
        moving = {
          width,
          height,
          x: start.x + start.width - width,
          y: start.y + start.height - height,
        };
      }
    };
    const onEnd = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      if (moving) setLayout(moving);
      moving = null;
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  };

  /** The handles answer to the arrow keys too. */
  const keyResize = (event: KeyboardEvent, resize: 'nw' | 'se' | 'dock') => {
    const step = {
      ArrowLeft: [-16, 0],
      ArrowRight: [16, 0],
      ArrowUp: [0, -16],
      ArrowDown: [0, 16],
    }[event.key];
    if (!step || !panelEl) return;
    event.preventDefault();
    const [dx, dy] = step;
    if (resize === 'dock') {
      setLayout({
        dockWidth: clamp(dockWidth - dx, AI_DOCK_LIMITS.minWidth, dockMax),
      });
      return;
    }
    const rect = panelEl.getBoundingClientRect();
    const grow = resize === 'se' ? 1 : -1;
    const width = clamp(rect.width + grow * dx, AI_DOCK_LIMITS.minWidth, viewport.width - EDGE * 2);
    const height = clamp(
      rect.height + grow * dy,
      AI_DOCK_LIMITS.minHeight,
      viewport.height - EDGE * 2,
    );
    setLayout({
      width,
      height,
      x: resize === 'se' ? rect.left : rect.right - width,
      y: resize === 'se' ? rect.top : rect.bottom - height,
    });
  };

  const startDockResize = (event: PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);
    const onMove = (move: PointerEvent) => {
      // The column is at the right: its width is what is between the
      // pointer and that edge.
      dockDrag = viewport.width - move.clientX;
    };
    const onEnd = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      if (dockDrag !== null) setLayout({ dockWidth });
      dockDrag = null;
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  };

  const setMode = (next: AiDockMode) => {
    setLayout({ mode: next });
    // (the layout remembers whether a docked panel was open)
    setOpen(true);
  };

  // ── The conversation in view ───────────────────────────────────────────

  // The newest text stays in view until the user scrolls up to read; then
  // it is left alone, and a button offers the way back down.
  let following = $state(true);
  let savedTop = 0;
  const onLogScroll = () => {
    if (!logEl) return;
    savedTop = logEl.scrollTop;
    following = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 48;
  };
  const toLatest = () => {
    following = true;
    logEl?.scrollTo({ top: logEl.scrollHeight });
  };

  // The answer being written, drawn at most once a frame however fast it arrives.
  let live = $state('');
  let frame = 0;
  $effect(() => {
    if (!$streaming) {
      live = '';
      return;
    }
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      live = get(streaming);
    });
  });
  const liveHtml = $derived(
    live.trim() ? answerHtml(live, { streaming: true, copyLabel: $t('ui.aiDock.copyCode') }) : '',
  );

  $effect(() => {
    void $turns;
    void liveHtml;
    void $activity;
    void $error;
    if (shown && following) tick().then(() => logEl?.scrollTo({ top: logEl.scrollHeight }));
  });

  // Reopened (or changed shape): back at the place it was read to.
  $effect(() => {
    if (!shown) return;
    void mode;
    const top = savedTop;
    tick().then(() => {
      if (!logEl) return;
      logEl.scrollTop = following ? logEl.scrollHeight : top;
    });
  });

  const onLocked = () => {
    lock();
    aiDock.actions.lockChanged();
  };

  onMount(() => {
    const query = window.matchMedia('(min-width: 768px)');
    const measure = () => {
      wide = query.matches;
      viewport = { width: window.innerWidth, height: window.innerHeight };
    };
    measure();
    query.addEventListener('change', measure);
    window.addEventListener('resize', measure);
    const composeRoot = document.querySelector('#compose-root');
    const composeSeen = new MutationObserver(() => {
      composeCoversRail = Boolean(
        composeRoot?.querySelector('[data-fe-compose="full"], [data-fe-compose="centered"]'),
      );
    });
    if (composeRoot) {
      composeSeen.observe(composeRoot, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-fe-compose'],
      });
    }
    window.addEventListener('fe:vault-locked', onLocked);
    window.addEventListener('fe:lock-state-changed', aiDock.actions.lockChanged);
    return () => {
      composeSeen.disconnect();
      query.removeEventListener('change', measure);
      window.removeEventListener('resize', measure);
      window.removeEventListener('fe:vault-locked', onLocked);
      window.removeEventListener('fe:lock-state-changed', aiDock.actions.lockChanged);
    };
  });

  onDestroy(() => {
    dictation?.stop();
    stop();
  });

  // Opened by the user (not brought back by a reload): the box takes the
  // focus. Minimised from inside: the focus goes back to the button.
  let wasShown: boolean | null = null;
  $effect(() => {
    const now = shown;
    if (wasShown === null) {
      wasShown = now;
      return;
    }
    if (now === wasShown) return;
    wasShown = now;
    if (now) tick().then(() => inputEl?.focus());
  });

  const hide = async () => {
    const inside = Boolean(panelEl?.contains(document.activeElement));
    setOpen(false);
    dictation?.stop();
    confirmingClear = false;
    await tick();
    if (inside) document.querySelector<HTMLElement>('.fe-ai-launcher')?.focus();
  };

  const submit = () => {
    const question = $draft.trim();
    if (!question || $busy) return;
    draft.set('');
    following = true;
    ask(question);
  };

  const askAgain = () => {
    following = true;
    void again();
  };

  // Clearing asks first: a conversation cannot be brought back.
  let confirmingClear = $state(false);
  const clearNow = () => {
    confirmingClear = false;
    clear();
    inputEl?.focus();
  };

  // Another part of the app (the reader's summary, Catch me up) asks a question here.
  $effect(() => {
    const request = $aiChatRequest;
    if (!request || !enabled) return;
    aiChatRequest.set(null);
    setOpen(true);
    following = true;
    void tick().then(() => ask(request.question));
  });

  const dictate = () => {
    if (listening) {
      dictation?.stop();
      return;
    }
    const before = $draft.trim();
    dictation = startDictation({
      // The words go in the box to be read and sent by hand.
      onText: (heard) => {
        draft.set(before ? `${before} ${heard}` : heard);
      },
      onEnd: () => {
        listening = false;
        dictation = null;
        inputEl?.focus();
      },
    });
    listening = dictation !== null;
  };
</script>

{#if floatingButton}
  <AiLauncher placement="floating" />
{/if}
{#if shown}
  <div
    class="fe-ai-panel flex flex-col border border-border bg-background shadow-xl"
    class:fe-ai-moving={moving !== null || dockDrag !== null}
    data-mode={mode}
    data-over={mode === 'docked' && !canPush ? '' : undefined}
    data-place={mode === 'floating' && (box.x === null || box.y === null) ? 'default' : undefined}
    style={panelStyle}
    role="dialog"
    aria-label={$t('ui.cards.aiChat.dialogLabel')}
    tabindex="-1"
    bind:this={panelEl}
    onkeydown={(event) => {
      // (only with the focus in here: Escape elsewhere belongs to what has it)
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.stopPropagation();
        void hide();
      }
    }}
    data-testid="ai-chat-panel"
  >
    {#if mode === 'docked'}
      <div
        class="fe-ai-dock-resizer"
        class:fe-ai-dock-resizer-active={dockDrag !== null}
        role="separator"
        aria-orientation="vertical"
        aria-label={$t('ui.aiDock.resizeDock')}
        aria-valuenow={dockWidth}
        aria-valuemin={AI_DOCK_LIMITS.minWidth}
        aria-valuemax={dockMax}
        tabindex="0"
        onpointerdown={startDockResize}
        onkeydown={(event) => keyResize(event, 'dock')}
        ondblclick={() => setLayout({ dockWidth: AI_DOCK_DEFAULT.dockWidth })}
        data-testid="ai-dock-resizer"
      ></div>
    {/if}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <header
      class="fe-ai-header flex items-center gap-1 border-b border-border py-2 ps-3 pe-2"
      title={mode === 'floating' ? $t('ui.aiDock.dragHint') : undefined}
      onpointerdown={(event) => startMove(event, '')}
      ondblclick={(event) => {
        if (mode === 'sheet') return;
        if ((event.target as HTMLElement).closest('button')) return;
        resetPlace();
      }}
      data-testid="ai-chat-header"
    >
      <Sparkles class="h-4 w-4 shrink-0 text-primary" />
      <div class="min-w-0 flex-1 ps-1">
        <div class="text-sm font-medium">{$t('settingsNav.ai')}</div>
        <div class="truncate text-xs text-muted-foreground">{account}</div>
      </div>
      {#if mode !== 'sheet'}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <Button
                variant="ghost"
                size="icon"
                {...props}
                aria-label={$t('ui.aiDock.layout')}
                data-tooltip={$t('ui.aiDock.layout')}
                data-tooltip-position="bottom"
                data-testid="ai-dock-layout"
              >
                {#if mode === 'docked'}
                  <PanelRight class="h-4 w-4" />
                {:else}
                  <PictureInPicture2 class="h-4 w-4" />
                {/if}
              </Button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="z-[10005] w-56">
            <DropdownMenu.Item
              onclick={() => setMode('floating')}
              data-testid="ai-dock-mode-floating"
            >
              <PictureInPicture2 class="me-2 h-4 w-4" />
              <span class="flex-1">{$t('ui.aiDock.floating')}</span>
              {#if mode === 'floating'}<Check class="h-4 w-4" />{/if}
            </DropdownMenu.Item>
            <DropdownMenu.Item onclick={() => setMode('docked')} data-testid="ai-dock-mode-docked">
              <PanelRight class="me-2 h-4 w-4" />
              <span class="flex-1">{$t('ui.aiDock.docked')}</span>
              {#if mode === 'docked'}<Check class="h-4 w-4" />{/if}
            </DropdownMenu.Item>
            <DropdownMenu.Separator />
            <DropdownMenu.Item onclick={resetPlace} data-testid="ai-dock-reset">
              <RotateCcw class="me-2 h-4 w-4" />
              {$t('ui.aiDock.reset')}
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {/if}
      <Button
        variant="ghost"
        size="icon"
        aria-label={$t('ui.cards.aiChat.clear')}
        data-tooltip={$t('ui.cards.aiChat.clear')}
        data-tooltip-position="bottom"
        disabled={!$turns.length && !$busy}
        onclick={() => (confirmingClear = true)}
        data-testid="ai-chat-clear"
      >
        <Trash2 class="h-4 w-4" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        aria-label={mode === 'sheet' ? $t('ui.cards.aiChat.close') : $t('ui.aiDock.minimize')}
        data-tooltip={mode === 'sheet' ? undefined : $t('ui.aiDock.minimize')}
        data-tooltip-position="bottom"
        onclick={hide}
        data-testid="ai-chat-close"
      >
        {#if mode === 'sheet'}
          <X class="h-4 w-4" />
        {:else}
          <Minus class="h-4 w-4" />
        {/if}
      </Button>
    </header>

    {#if confirmingClear}
      <div
        class="flex flex-wrap items-center gap-2 border-b border-border bg-muted px-3 py-2 text-sm"
        role="alertdialog"
        aria-label={$t('ui.aiDock.clearConfirm')}
        data-testid="ai-chat-clear-confirm"
      >
        <span class="min-w-0 flex-1">{$t('ui.aiDock.clearConfirm')}</span>
        <Button size="sm" variant="destructive" onclick={clearNow} data-testid="ai-chat-clear-yes">
          {$t('ui.aiDock.clearYes')}
        </Button>
        <Button size="sm" variant="outline" onclick={() => (confirmingClear = false)}>
          {$t('common.cancel')}
        </Button>
      </div>
    {/if}

    <div class="relative flex min-h-0 flex-1 flex-col">
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
      <div
        class="flex-1 space-y-3 overflow-y-auto overscroll-contain px-3 py-3"
        role="log"
        aria-live="polite"
        aria-busy={$busy}
        onclick={onLogClick}
        onscroll={onLogScroll}
        bind:this={logEl}
        data-testid="ai-chat-log"
      >
        <p class="text-xs text-muted-foreground" data-testid="ai-chat-notice">
          {$t('ui.aiPanels.chat.notice', { account, destination })}
        </p>
        {#if !$turns.length && !$busy}
          <div class="flex flex-wrap gap-2" data-testid="ai-chat-suggestions">
            {#each suggestions as suggestion (suggestion.key)}
              <button
                type="button"
                class="border border-border bg-background px-3 py-1.5 text-start text-xs hover:bg-accent"
                onclick={() => ask(suggestion.question)}
              >
                {$t(suggestion.key)}
              </button>
            {/each}
          </div>
        {/if}
        {#each $turns as turn, index (index)}
          {#if turn.role === 'user'}
            <div
              class="ms-8 break-words bg-primary px-3 py-2 text-sm text-primary-foreground"
              data-testid="ai-chat-user"
            >
              <span class="sr-only">{$t('ui.cards.aiChat.you')}</span>
              <div class="whitespace-pre-wrap" dir="auto">{turn.content}</div>
            </div>
          {:else}
            <div class="me-8 flex flex-col gap-2">
              <div
                class="fe-ai-answer break-words bg-muted px-3 py-2 text-sm"
                data-testid="ai-chat-assistant"
              >
                <span class="sr-only">{$t('ui.cards.aiChat.assistant')}</span>
                <!-- (its own direction: an answer in English reads left to right
                     in an Arabic or Hebrew interface, and the other way round) -->
                <div dir="auto">{@html answerMarkup(turn.content, turn.sources, index)}</div>
              </div>
              <div class="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  class="fe-ai-turn-action"
                  onclick={() => copyText(turn.content, `turn-${index}`)}
                  data-testid="ai-chat-copy"
                >
                  {#if copied === `turn-${index}`}
                    <Check class="h-3.5 w-3.5" />{$t('ui.aiDock.copied')}
                  {:else}
                    <Copy class="h-3.5 w-3.5" />{$t('ui.aiDock.copy')}
                  {/if}
                </button>
                {#if $compose}
                  <button
                    type="button"
                    class="fe-ai-turn-action"
                    onclick={() => insertAnswer(turn.content, `insert-${index}`)}
                    data-testid="ai-chat-insert"
                  >
                    {#if copied === `insert-${index}`}
                      <Check class="h-3.5 w-3.5" />{$t('ui.aiDock.inserted')}
                    {:else}
                      <CornerDownLeft class="h-3.5 w-3.5" />{$t('ui.aiDock.insert')}
                    {/if}
                  </button>
                {/if}
                {#if index === $turns.length - 1 && !$busy}
                  <button
                    type="button"
                    class="fe-ai-turn-action"
                    onclick={askAgain}
                    data-testid="ai-chat-regenerate"
                  >
                    <RefreshCw class="h-3.5 w-3.5" />{$t('ui.aiDock.regenerate')}
                  </button>
                {/if}
              </div>
              {#if turn.sources?.length}
                <ul
                  class="flex flex-col gap-1"
                  aria-label={$t('ui.aiPanels.chat.sources')}
                  data-testid="ai-chat-sources"
                >
                  {#each turn.sources as source (source.ref)}
                    <li>
                      <button
                        type="button"
                        class="flex w-full items-start gap-2 border border-border bg-background px-2 py-1.5 text-start hover:border-ring"
                        onclick={() => openSource(source)}
                        data-testid="ai-chat-source"
                      >
                        <span class="fe-cite shrink-0" aria-hidden="true">{source.ref}</span>
                        <span class="flex min-w-0 flex-col">
                          <span class="truncate text-xs font-medium">
                            {source.from || $t('ui.messages.notifications.unknownSender')}
                          </span>
                          <span class="truncate text-xs text-muted-foreground">
                            {source.subject || $t('ui.aiPanels.common.noSubject')}{source.date
                              ? ` · ${shortDate(source.date)}`
                              : ''}
                          </span>
                        </span>
                      </button>
                    </li>
                  {/each}
                </ul>
              {/if}
              {#each turn.actions || [] as action (action.key)}
                <section
                  class="flex flex-col gap-2 border border-border bg-background p-3 text-sm"
                  aria-label={$t('ui.aiPanels.chat.suggestedChange')}
                  data-testid="ai-chat-action"
                >
                  <div class="font-medium">{actionTitle(action)}</div>
                  {#if action.reason}
                    <div class="text-xs text-muted-foreground">{action.reason}</div>
                  {/if}
                  <ul class="flex flex-col gap-0.5 text-xs text-muted-foreground">
                    {#each action.sample as item, sampleIndex (sampleIndex)}
                      <li class="truncate">
                        {item.from}: {item.subject || $t('ui.aiPanels.common.noSubject')}
                      </li>
                    {/each}
                    {#if action.ids.length > action.sample.length}
                      <li>
                        {$t('ui.aiPanels.chat.andMore', {
                          count: action.ids.length - action.sample.length,
                        })}
                      </li>
                    {/if}
                  </ul>
                  {#if action.status === 'pending'}
                    <div class="flex gap-2">
                      <Button
                        size="sm"
                        onclick={() => confirmAction(action.key)}
                        data-testid="ai-chat-action-confirm"
                      >
                        {actionConfirm(action)}
                      </Button>
                      <Button size="sm" variant="outline" onclick={() => cancelAction(action.key)}>
                        {$t('common.cancel')}
                      </Button>
                    </div>
                    <div class="text-xs text-muted-foreground">
                      {$t('ui.aiPanels.chat.nothingChangesUntil')}
                    </div>
                  {:else if action.status === 'running'}
                    <div class="text-xs text-muted-foreground" role="status">
                      {$t('ui.aiPanels.chat.working')}
                    </div>
                  {:else if action.status === 'cancelled'}
                    <div class="text-xs text-muted-foreground">
                      {$t('ui.aiPanels.chat.cancelled')}
                    </div>
                  {:else}
                    <div
                      class="text-xs {action.status === 'failed'
                        ? 'text-destructive'
                        : 'text-muted-foreground'}"
                      role="status"
                      data-testid="ai-chat-action-result"
                    >
                      {action.result}
                    </div>
                  {/if}
                </section>
              {/each}
            </div>
          {/if}
        {/each}
        {#if $busy}
          {#each $activity as step, index (index)}
            <p class="text-xs text-muted-foreground" data-testid="ai-chat-activity">{step}</p>
          {/each}
          <!-- Drawn as the finished answer will be, by the same reader. Until
               the first word of the answer (a model may think first) it says so. -->
          <div
            class="fe-ai-answer me-8 break-words bg-muted px-3 py-2 text-sm"
            data-testid="ai-chat-streaming"
          >
            {#if liveHtml}
              <div dir="auto">{@html liveHtml}</div>
            {:else}
              <span class="fe-ai-thinking" data-testid="ai-chat-thinking">
                {$t('ui.cards.aiChat.thinking')}
              </span>
            {/if}
          </div>
        {/if}
        {#if $error}
          <div
            class="flex flex-wrap items-center gap-2 border border-destructive/40 bg-destructive/10 px-3 py-2"
            role="alert"
          >
            <p class="min-w-0 flex-1 text-sm text-destructive" data-testid="ai-chat-error">
              {$error}
            </p>
            {#if $turns.some((turn) => turn.role === 'user')}
              <Button size="sm" variant="outline" onclick={askAgain} data-testid="ai-chat-retry">
                {$t('common.tryAgain')}
              </Button>
            {/if}
          </div>
        {/if}
      </div>
      {#if !following}
        <button type="button" class="fe-ai-latest" onclick={toLatest} data-testid="ai-chat-latest">
          <ArrowDown class="h-3.5 w-3.5" />{$t('ui.aiDock.latest')}
        </button>
      {/if}
    </div>

    {#if aboutOptions.length}
      <div
        class="flex flex-wrap items-center gap-1.5 border-t border-border px-2 pt-2 text-xs"
        data-testid="ai-chat-context"
      >
        {#if about}
          <span
            class="inline-flex min-w-0 items-center gap-1 bg-muted px-2 py-1"
            data-kind={about}
            data-testid="ai-chat-focus"
          >
            <span class="shrink-0 text-muted-foreground">{$t('ui.aiPanels.chat.about')}</span>
            <span class="truncate">{aboutLabel(about)}</span>
            <button
              type="button"
              class="ms-1 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={about === 'message'
                ? $t('ui.aiPanels.chat.removeFocus')
                : $t('ui.aiDock.dropAbout')}
              onclick={() => (aboutChoice = 'none')}
              data-testid="ai-chat-about-drop"
            >
              <X class="h-3 w-3" />
            </button>
          </span>
        {/if}
        <!-- What else is at hand to ask about: one press picks it instead. -->
        {#each aboutOptions.filter((kind) => kind !== about) as kind (kind)}
          <button
            type="button"
            class="inline-flex min-w-0 max-w-[12rem] items-center gap-1 border border-dashed border-border px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label={$t('ui.aiDock.askAbout', { what: aboutLabel(kind) })}
            onclick={() => (aboutChoice = kind)}
            data-testid="ai-chat-about-{kind}"
          >
            <span aria-hidden="true">+</span>
            <span class="truncate">{aboutLabel(kind)}</span>
          </button>
        {/each}
      </div>
    {/if}
    <form
      class="fe-ai-form flex items-end gap-2 border-t border-border p-2 {aboutOptions.length
        ? 'border-t-0'
        : ''}"
      onsubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Textarea
        rows={2}
        class="min-h-0 flex-1"
        placeholder={about === 'draft'
          ? $t('ui.aiDock.placeholderDraft')
          : focusShown
            ? $t('ui.aiPanels.chat.placeholderFocused')
            : $t('ui.cards.aiChat.placeholder')}
        aria-label={$t('ui.cards.aiChat.inputLabel')}
        bind:value={$draft}
        bind:ref={inputEl}
        onkeydown={(event) => {
          // (Enter that picks a word from an input method is not a send)
          if (
            event.key === 'Enter' &&
            !event.shiftKey &&
            !event.isComposing &&
            event.keyCode !== 229
          ) {
            event.preventDefault();
            submit();
          }
        }}
        data-testid="ai-chat-input"
      />
      {#if canDictate}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          class={listening ? 'bg-accent text-destructive' : ''}
          aria-label={listening
            ? $t('ui.cards.aiCompose.stopDictating')
            : $t('ui.cards.aiCompose.dictate')}
          aria-pressed={listening}
          onclick={dictate}
          data-testid="ai-chat-mic"
        >
          <Mic class="h-4 w-4" />
        </Button>
      {/if}
      {#if $busy}
        <!-- Named and in the warning colour, where Send was: a square alone
             did not read as the way to stop an answer that keeps going. -->
        <Button
          type="button"
          variant="destructive"
          class="gap-1.5 px-3"
          onclick={stop}
          data-testid="ai-chat-stop"
        >
          <Square class="h-3.5 w-3.5 fill-current" />
          {$t('ui.cards.aiChat.stop')}
        </Button>
      {:else}
        <Button
          type="submit"
          size="icon"
          aria-label={$t('compose.send')}
          disabled={!$draft.trim()}
          data-testid="ai-chat-send"
        >
          <Send class="h-4 w-4" />
        </Button>
      {/if}
    </form>
    {#if mode === 'floating'}
      {#each ['nw', 'se'] as const as corner (corner)}
        <div
          class="fe-ai-grip fe-ai-grip-{corner}"
          role="separator"
          aria-label={$t('ui.aiDock.resize')}
          tabindex="0"
          onpointerdown={(event) => startMove(event, corner)}
          onkeydown={(event) => keyResize(event, corner)}
          data-testid="ai-dock-grip-{corner}"
        ></div>
      {/each}
    {/if}
  </div>
{/if}

<style>
  .fe-ai-answer :global(p) {
    margin: 0 0 0.5rem;
  }
  .fe-ai-answer :global(:last-child) {
    margin-bottom: 0;
  }
  .fe-ai-answer :global(ul),
  .fe-ai-answer :global(ol) {
    margin: 0 0 0.5rem;
    padding-inline-start: 1.25rem;
  }
  .fe-ai-answer :global(ul) {
    list-style: disc;
  }
  .fe-ai-answer :global(ol) {
    list-style: decimal;
  }
  .fe-ai-answer :global(li p) {
    margin: 0;
  }
  .fe-ai-answer :global(:is(h1, h2, h3, h4, h5, h6)) {
    margin: 0.75rem 0 0.375rem;
    font-size: 0.9375rem;
    font-weight: 600;
    line-height: 1.3;
  }
  .fe-ai-answer :global(:is(h1, h2, h3, h4, h5, h6):first-child) {
    margin-top: 0;
  }
  .fe-ai-answer :global(a) {
    color: var(--fg-link, var(--primary));
    text-decoration: underline;
    overflow-wrap: anywhere;
  }
  .fe-ai-answer :global(blockquote) {
    margin: 0 0 0.5rem;
    padding-inline-start: 0.75rem;
    border-inline-start: 3px solid var(--border);
    color: var(--muted-foreground);
  }
  .fe-ai-answer :global(hr) {
    margin: 0.75rem 0;
    border-color: var(--border);
  }
  .fe-ai-answer :global(code) {
    padding: 0.05rem 0.25rem;
    background: var(--background);
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 0.8125rem;
  }
  .fe-ai-answer :global(.fe-ai-code) {
    position: relative;
    margin: 0 0 0.5rem;
  }
  .fe-ai-answer :global(pre) {
    overflow-x: auto;
    padding: 0.625rem 0.75rem;
    padding-top: 1.75rem;
    border: 1px solid var(--border);
    background: var(--background);
    /* Code reads left to right in every language. */
    direction: ltr;
    text-align: left;
  }
  .fe-ai-answer :global(pre code) {
    padding: 0;
    background: none;
    white-space: pre;
  }
  .fe-ai-answer :global(.fe-ai-copy) {
    position: absolute;
    top: 0.25rem;
    /* (code is left to right in every language, so its button is at the right) */
    right: 0.25rem;
    padding: 0.125rem 0.5rem;
    border: 1px solid var(--border);
    background: var(--muted);
    font-size: 0.6875rem;
    line-height: 1.25rem;
  }
  .fe-ai-answer :global(.fe-ai-copy:hover) {
    background: var(--accent);
  }
  /* A wide table scrolls inside the answer instead of widening the panel. */
  .fe-ai-answer :global(table) {
    display: block;
    max-width: 100%;
    overflow-x: auto;
    margin: 0 0 0.5rem;
    border-collapse: collapse;
    font-size: 0.8125rem;
  }
  .fe-ai-answer :global(:is(th, td)) {
    padding: 0.25rem 0.5rem;
    border: 1px solid var(--border);
    text-align: start;
    vertical-align: top;
  }
  .fe-ai-thinking {
    color: var(--muted-foreground);
    animation: fe-ai-thinking 1.4s ease-in-out infinite;
  }
  @keyframes fe-ai-thinking {
    50% {
      opacity: 0.45;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .fe-ai-thinking {
      animation: none;
    }
  }
  .fe-ai-turn-action {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.125rem 0.375rem;
    color: var(--muted-foreground);
    font-size: 0.75rem;
  }
  .fe-ai-turn-action:hover {
    color: var(--foreground);
    background: var(--accent);
  }
  .fe-ai-latest {
    position: absolute;
    bottom: 0.5rem;
    left: 50%;
    translate: -50% 0;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.25rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: 9999px;
    background: var(--background);
    box-shadow: 0 2px 8px rgb(0 0 0 / 0.15);
    font-size: 0.75rem;
    white-space: nowrap;
  }
  .fe-ai-latest:hover {
    background: var(--accent);
  }
</style>
