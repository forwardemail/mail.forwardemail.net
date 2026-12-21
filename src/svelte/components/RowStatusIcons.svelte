<script lang="ts">
  /**
   * Status icons at the end of a message list row: replied, attachments, a
   * task made from the message, and the star toggle.
   *
   * Labels use the data-tooltip CSS tooltips (no component per icon, which
   * matters in a long list). A touch screen has no hover, so there a tap on
   * a status icon shows its label for a moment and does not open the message.
   */
  import { onDestroy } from 'svelte';
  import Star from '@lucide/svelte/icons/star';
  import StarOff from '@lucide/svelte/icons/star-off';
  import { isTerminalClient } from '../../stores/settingsStore';
  import { t } from '../../utils/i18n';

  interface Props {
    replied?: boolean;
    attachments?: boolean;
    /** A task made from the message: still to do, or done. */
    task?: 'open' | 'done' | null;
    starred?: boolean;
    onToggleStar: () => void;
    iconClass?: string;
    /** Show an unstarred message as an empty star, not a struck-through one. */
    plainOff?: boolean;
  }

  let {
    replied = false,
    attachments = false,
    task = null,
    starred = false,
    onToggleStar,
    iconClass = 'h-3 w-3',
    plainOff = false,
  }: Props = $props();

  const TAP_TOOLTIP_MS = 1500;
  let openTip = $state('');
  let tipTimer: ReturnType<typeof setTimeout> | null = null;

  const showTip = (event: MouseEvent, tip: string) => {
    // With a mouse the label shows on hover, and a click on the icon opens or
    // selects the row like a click anywhere else in it.
    if (!globalThis.matchMedia?.('(hover: none)').matches) return;
    event.stopPropagation();
    openTip = tip;
    if (tipTimer) clearTimeout(tipTimer);
    tipTimer = setTimeout(() => {
      openTip = '';
      tipTimer = null;
    }, TAP_TOOLTIP_MS);
  };

  onDestroy(() => {
    if (tipTimer) clearTimeout(tipTimer);
  });

  // The tooltip says what the star means, the label what a click does.
  const starTip = $derived(
    starred ? $t('ui.mail.rowStatus.starred') : $t('ui.mail.rowStatus.notStarred'),
  );
  const starLabel = $derived(starred ? $t('reader.unstar') : $t('reader.star'));
  // The terminal draws no SVG: there the star is Lucide's, which it shows as
  // a glyph (★ or ☆).
  const terminal = isTerminalClient();
</script>

{#if replied}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <span
    class="shrink-0 inline-flex text-muted-foreground transition-colors hover:text-foreground"
    role="img"
    aria-label={$t('ui.mail.rowStatus.repliedTo')}
    data-tooltip={$t('ui.mail.rowStatus.repliedTo')}
    data-tooltip-position="left"
    data-tooltip-open={openTip === 'replied' ? '' : undefined}
    onclick={(e) => showTip(e, 'replied')}
  >
    <svg viewBox="0 0 24 24" class={iconClass} aria-hidden="true">
      <path
        d="M9 17l-5-5 5-5"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      ></path>
      <path
        d="M20 18v-2a4 4 0 0 0-4-4H4"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      ></path>
    </svg>
  </span>
{/if}
{#if attachments}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <span
    class="shrink-0 inline-flex text-muted-foreground transition-colors hover:text-foreground"
    role="img"
    aria-label={$t('ui.mail.rowStatus.hasAttachments')}
    data-tooltip={$t('ui.mail.rowStatus.hasAttachments')}
    data-tooltip-position="left"
    data-tooltip-open={openTip === 'attachments' ? '' : undefined}
    onclick={(e) => showTip(e, 'attachments')}
  >
    <svg viewBox="0 0 24 24" class={iconClass} aria-hidden="true">
      <path
        d="M21.44 11.05l-8.49 8.49a5 5 0 0 1-7.07-7.07l9.19-9.19a3 3 0 1 1 4.24 4.24l-9.19 9.19a1 1 0 1 1-1.41-1.41l8.49-8.49"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      ></path>
    </svg>
  </span>
{/if}
{#if task}
  {@const tip =
    task === 'done' ? $t('ui.mail.rowStatus.taskDone') : $t('ui.mail.rowStatus.taskOpen')}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <span
    class="shrink-0 inline-flex transition-colors hover:text-foreground {task === 'open'
      ? 'text-primary'
      : 'text-muted-foreground'}"
    role="img"
    aria-label={tip}
    data-tooltip={tip}
    data-tooltip-position="left"
    data-tooltip-open={openTip === 'task' ? '' : undefined}
    data-testid="row-task"
    data-task-state={task}
    onclick={(e) => showTip(e, 'task')}
  >
    <svg viewBox="0 0 24 24" class={iconClass} aria-hidden="true">
      <rect
        x="3"
        y="3"
        width="18"
        height="18"
        rx="4"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
      ></rect>
      <path
        d="M8 12l3 3 5-6"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      ></path>
    </svg>
  </span>
{/if}
<button
  type="button"
  class="shrink-0 inline-flex rounded-sm text-muted-foreground transition hover:text-foreground active:scale-90 active:opacity-70"
  aria-label={starLabel}
  data-starred={starred ? 'true' : 'false'}
  data-tooltip={starTip}
  data-tooltip-position="left"
  onclick={(e) => {
    e.stopPropagation();
    onToggleStar();
  }}
>
  {#if terminal}
    {#if starred}
      <Star class="{iconClass} fill-state-starred text-state-starred" />
    {:else if plainOff}
      <Star class={iconClass} />
    {:else}
      <StarOff class={iconClass} />
    {/if}
  {:else}
    <!-- Drawn inline (lucide's star and star-off), like the icons above: an
       icon component on every row was much of what a long list cost. -->
    <svg
      viewBox="0 0 24 24"
      class={starred
        ? `${iconClass} lucide-star fill-state-starred text-state-starred`
        : `${iconClass} lucide-star`}
      fill={starred ? 'currentColor' : 'none'}
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <!-- (all paths always there: starring adds and removes no nodes) -->
      <path
        display={starred || plainOff ? undefined : 'none'}
        d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"
      />
      <path
        display={starred || plainOff ? 'none' : undefined}
        d="m10.344 4.688 1.181-2.393a.53.53 0 0 1 .95 0l2.31 4.679a2.12 2.12 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.237 3.152"
      />
      <path
        display={starred || plainOff ? 'none' : undefined}
        d="m17.945 17.945.43 2.505a.53.53 0 0 1-.771.56l-4.618-2.428a2.12 2.12 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.12 2.12 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a8 8 0 0 0 .4-.099"
      />
      <path d="m2 2 20 20" display={starred || plainOff ? 'none' : undefined} />
    </svg>
  {/if}
</button>
