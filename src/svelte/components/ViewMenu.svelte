<script lang="ts">
  /**
   * The View menu of a message list: how the messages are shown (cards,
   * single lines or a table) and where the reading pane is (beside the list,
   * under it, or off). One menu for the mailbox and for All inboxes, so both
   * offer the same choices in the same place.
   */
  import Check from '@lucide/svelte/icons/check';
  import LayoutList from '@lucide/svelte/icons/layout-list';
  import Maximize from '@lucide/svelte/icons/maximize';
  import PanelBottom from '@lucide/svelte/icons/panel-bottom';
  import PanelRight from '@lucide/svelte/icons/panel-right';
  import Rows3 from '@lucide/svelte/icons/rows-3';
  import Table2 from '@lucide/svelte/icons/table-2';
  import { floatingMenu } from '../../utils/floating-menu';
  import { t } from '../../utils/i18n';

  type ListStyle = 'cards' | 'lines' | 'table';
  type ReaderPane = 'right' | 'below' | 'off';

  interface Props {
    listStyle: ListStyle;
    /** The list styles this list has (All inboxes has no single lines). */
    styles?: ListStyle[];
    readerPane: ReaderPane;
    onListStyle: (style: ListStyle) => void;
    onReaderPane: (place: ReaderPane) => void;
    /** The button's classes and its icon's, to match the toolbar it is in. */
    buttonClass?: string;
    iconClass?: string;
  }

  let {
    listStyle,
    styles = ['cards', 'lines', 'table'],
    readerPane,
    onListStyle,
    onReaderPane,
    buttonClass = '',
    iconClass = 'h-5 w-5',
  }: Props = $props();

  let open = $state(false);

  const STYLE = {
    cards: { label: 'view.cards', icon: LayoutList },
    lines: { label: 'view.lines', icon: Rows3 },
    table: { label: 'view.table', icon: Table2 },
  };
  const PANE = {
    right: { label: 'view.readerRight', icon: PanelRight },
    below: { label: 'view.readerBelow', icon: PanelBottom },
    off: { label: 'view.readerOff', icon: Maximize },
  };
  const ButtonIcon = $derived(STYLE[listStyle].icon);
  const item = (on: boolean) =>
    `flex items-center gap-2 w-full px-3 py-2 text-sm ${on ? 'bg-accent text-accent-foreground' : 'hover:bg-accent'}`;
</script>

<div class="relative" data-view-toggle>
  <button
    class={buttonClass}
    type="button"
    data-tooltip={$t('view.title')}
    data-tooltip-position="bottom"
    aria-label={$t('view.title')}
    aria-haspopup="menu"
    aria-expanded={open}
    data-testid="view-menu-toggle"
    onclick={() => (open = !open)}
  >
    <ButtonIcon class={iconClass} />
  </button>
  {#if open}
    <div
      class="min-w-[240px] border border-border bg-popover p-1 text-popover-foreground shadow-md"
      role="menu"
      data-testid="view-menu"
      use:floatingMenu={{ close: () => (open = false) }}
    >
      <div class="px-2 py-1 text-xs font-medium text-muted-foreground uppercase tracking-wider">
        {$t('view.list')}
      </div>
      {#each styles as style (style)}
        {@const Icon = STYLE[style].icon}
        <button
          type="button"
          role="menuitemradio"
          aria-checked={listStyle === style}
          data-list-style={style}
          class={item(listStyle === style)}
          onclick={() => {
            onListStyle(style);
            open = false;
          }}
        >
          <Icon class="h-4 w-4 shrink-0" />
          <span>{$t(STYLE[style].label)}</span>
          {#if listStyle === style}<Check class="ml-auto h-4 w-4" />{/if}
        </button>
      {/each}
      <div class="my-1 h-px bg-border"></div>
      <div class="px-2 py-1 text-xs font-medium text-muted-foreground uppercase tracking-wider">
        {$t('view.reader')}
      </div>
      {#each ['right', 'below', 'off'] as const as place (place)}
        {@const Icon = PANE[place].icon}
        <button
          type="button"
          role="menuitemradio"
          aria-checked={readerPane === place}
          data-reader-pane={place}
          class={item(readerPane === place)}
          onclick={() => {
            onReaderPane(place);
            open = false;
          }}
        >
          <Icon class="h-4 w-4 shrink-0" />
          <span>{$t(PANE[place].label)}</span>
          {#if readerPane === place}<Check class="ml-auto h-4 w-4" />{/if}
        </button>
      {/each}
    </div>
  {/if}
</div>
