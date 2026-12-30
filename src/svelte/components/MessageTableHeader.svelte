<script lang="ts">
  /**
   * The header of the message list's table view, as in Thunderbird's thread
   * pane: a click on a column sorts by it (a second click reverses it, and
   * the arrow says which way), a drag moves it, its edge resizes it, and the
   * button at the start picks which columns show.
   *
   * From the keyboard: Enter sorts, Alt+Shift+Left/Right moves the column,
   * and Left/Right on a column's edge resizes it.
   */
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Columns3 from '@lucide/svelte/icons/columns-3';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import Check from '@lucide/svelte/icons/check';
  import Star from '@lucide/svelte/icons/star';
  import Paperclip from '@lucide/svelte/icons/paperclip';
  import Reply from '@lucide/svelte/icons/reply';
  import { t } from '../../utils/i18n';
  import { floatingMenu } from '../../utils/floating-menu';
  import { parseSortOrder, startsDescending } from '../../utils/sort-order';
  import type { SortField } from '../../utils/sort-order';
  import {
    COLUMN_DEFS,
    DEFAULT_COLUMNS,
    columnDef,
    columnWidth,
    gridTemplate,
    moveColumn,
    resizeColumn,
    toggleColumn,
    addHeaderColumn,
    isHeaderName,
    MAX_HEADER_COLUMNS,
    headerColumnNames,
    type ColumnDef,
    type ColumnId,
    type ColumnState,
  } from '../../utils/message-columns';

  interface Props {
    columns: ColumnState[];
    sortOrder: string;
    onSort: (field: SortField) => void;
    onColumnsChange: (columns: ColumnState[]) => void;
  }

  let { columns, sortOrder, onSort, onColumnsChange }: Props = $props();

  const sort = $derived(parseSortOrder(sortOrder));
  const shown = $derived(new Set(columns.map((column) => column.id)));
  // The picker lists the columns that show, in their order, then the rest.
  const pickerList = $derived([
    ...columns.map((column) => columnDef(column.id)),
    ...COLUMN_DEFS.filter((def) => !shown.has(def.id)),
  ]);

  let pickerOpen = $state(false);
  let dragging = $state<ColumnId | null>(null);
  let dropBefore = $state<ColumnId | null | undefined>(undefined);
  let headerEl = $state<HTMLElement | null>(null);

  const isRtl = () => !!headerEl && getComputedStyle(headerEl).direction === 'rtl';

  const sortState = (field: SortField | undefined): 'ascending' | 'descending' | 'none' =>
    field && sort?.field === field ? (sort.desc ? 'descending' : 'ascending') : 'none';
  const labelOf = (def: ColumnDef) => (def.custom ? def.label : $t(def.label));

  // A column for any header, named in the picker.
  let headerName = $state('');
  const headerNameValid = $derived(isHeaderName(headerName.trim().replace(/:$/, '')));
  const addHeader = () => {
    const next = addHeaderColumn(columns, headerName);
    if (next !== columns) onColumnsChange(next);
    headerName = '';
  };

  // Right-click on the header: Thunderbird's column menu, at the pointer.
  let menuAt = $state<{ x: number; y: number; id: ColumnId } | null>(null);
  const openMenu = (event: MouseEvent, id: ColumnId) => {
    event.preventDefault();
    pickerOpen = false;
    menuAt = {
      x: Math.min(event.clientX, window.innerWidth - 240),
      y: Math.min(event.clientY, window.innerHeight - 320),
      id,
    };
  };
  // Drawn over the page, so no pane clips it.
  const overPage = (node: HTMLElement) => {
    document.body.appendChild(node);
    const away = (event: Event) => {
      if (!node.contains(event.target as Node)) menuAt = null;
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') menuAt = null;
    };
    const resized = () => (menuAt = null);
    // Escape works at once; the outside click waits a turn, so the
    // right-click that opened the menu does not close it. A menu closed
    // before that turn must not start listening: nothing would stop it, and
    // it would close every later menu as soon as that one is pressed.
    document.addEventListener('keydown', key, true);
    const nextTurn = setTimeout(() => {
      document.addEventListener('pointerdown', away, true);
      window.addEventListener('resize', resized);
    });
    node.querySelector<HTMLElement>('button')?.focus();
    return {
      destroy() {
        clearTimeout(nextTurn);
        document.removeEventListener('pointerdown', away, true);
        document.removeEventListener('keydown', key, true);
        window.removeEventListener('resize', resized);
        node.remove();
      },
    };
  };
  const sortBy = (field: SortField, desc: boolean) => {
    // onSort toggles: ask once or twice to land on the direction wanted.
    const now = sortState(field);
    const want = desc ? 'descending' : 'ascending';
    if (now === want) return;
    onSort(field);
    if (now !== 'none' || startsDescending(field) !== desc) {
      queueMicrotask(() => {
        if (sortState(field) !== want) onSort(field);
      });
    }
  };

  const reorder = (id: ColumnId, delta: number) => {
    const next = moveColumn(columns, id, isRtl() ? -delta : delta);
    if (next !== columns) onColumnsChange(next);
  };

  const onHeaderKeydown = (event: KeyboardEvent, id: ColumnId) => {
    if (!event.altKey || !event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    reorder(id, event.key === 'ArrowLeft' ? -1 : 1);
    // Keep the moved column's button focused.
    queueMicrotask(() =>
      headerEl?.querySelector<HTMLElement>(`[data-column="${id}"] [data-sort-button]`)?.focus(),
    );
  };

  // Drag to reorder.
  const onDragStart = (event: DragEvent, id: ColumnId) => {
    dragging = id;
    event.dataTransfer?.setData('text/x-fe-column', id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  };
  const onDragOver = (event: DragEvent, id: ColumnId) => {
    if (!dragging) return;
    event.preventDefault();
    const cell = event.currentTarget as HTMLElement;
    const box = cell.getBoundingClientRect();
    const after = isRtl()
      ? event.clientX < box.left + box.width / 2
      : event.clientX > box.left + box.width / 2;
    if (!after) {
      dropBefore = id;
      return;
    }
    const index = columns.findIndex((column) => column.id === id);
    dropBefore = columns[index + 1]?.id ?? null;
  };
  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    if (dragging && dropBefore !== undefined && dropBefore !== dragging) {
      onColumnsChange(moveColumn(columns, dragging, 0, dropBefore));
    }
    dragging = null;
    dropBefore = undefined;
  };
  const onDragEnd = () => {
    dragging = null;
    dropBefore = undefined;
  };

  // Resize from a column's edge.
  const startResize = (event: PointerEvent, column: ColumnState) => {
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture?.(event.pointerId);
    const startX = event.clientX;
    const startWidth =
      handle.parentElement?.getBoundingClientRect().width || columnWidth(column) || 0;
    const sign = isRtl() ? -1 : 1;
    let latest = columns;
    const move = (e: PointerEvent) => {
      latest = resizeColumn(columns, column.id, startWidth + sign * (e.clientX - startX));
      onColumnsChange(latest);
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };
  const onResizeKeydown = (event: KeyboardEvent, column: ColumnState) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const wider = event.key === (isRtl() ? 'ArrowLeft' : 'ArrowRight');
    onColumnsChange(
      resizeColumn(columns, column.id, (columnWidth(column) || 0) + (wider ? 16 : -16)),
    );
  };
  const resetWidth = (column: ColumnState) => {
    onColumnsChange(columns.map((c) => (c.id === column.id ? { id: c.id } : c)));
  };
</script>

<div
  class="fe-table-header flex items-stretch gap-3 px-3 border-b border-border bg-muted/30 text-[length:calc(12px*var(--fe-text-scale,1))] text-muted-foreground select-none"
  role="row"
  data-testid="message-table-header"
  bind:this={headerEl}
>
  <div class="relative w-8 shrink-0 flex items-center justify-center">
    <button
      type="button"
      class="inline-flex items-center justify-center h-7 w-7 hover:bg-accent hover:text-accent-foreground"
      aria-label={$t('columns.choose')}
      aria-expanded={pickerOpen}
      data-tooltip={$t('columns.choose')}
      data-tooltip-position="right"
      data-testid="column-picker"
      onclick={() => (pickerOpen = !pickerOpen)}
    >
      <Columns3 class="h-4 w-4" />
    </button>
    {#if pickerOpen}
      <div
        class="min-w-[220px] border border-border bg-popover p-1 shadow-md text-sm text-foreground"
        role="menu"
        data-testid="column-picker-menu"
        use:floatingMenu={{ close: () => (pickerOpen = false) }}
      >
        <div class="px-2 py-1 text-xs font-medium text-muted-foreground uppercase tracking-wider">
          {$t('columns.title')}
        </div>
        {#each pickerList as def (def.id)}
          {@const on = shown.has(def.id)}
          <div class="flex items-center gap-1" data-picker-column={def.id}>
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={on}
              disabled={def.id === 'subject'}
              class="flex flex-1 items-center gap-2 px-2 py-1.5 text-left hover:bg-accent disabled:opacity-60 disabled:hover:bg-transparent"
              onclick={() => onColumnsChange(toggleColumn(columns, def.id))}
            >
              <span class="inline-flex h-4 w-4 items-center justify-center">
                {#if on}<Check class="h-4 w-4" />{/if}
              </span>
              <span>{labelOf(def)}</span>
            </button>
            {#if on}
              <button
                type="button"
                class="inline-flex h-7 w-7 items-center justify-center hover:bg-accent"
                aria-label={`${$t('columns.moveLeft')}: ${labelOf(def)}`}
                data-tooltip={$t('columns.moveLeft')}
                data-tooltip-position="left"
                onclick={() => reorder(def.id, -1)}
              >
                <ArrowLeft class="h-3.5 w-3.5 rtl:-scale-x-100" />
              </button>
              <button
                type="button"
                class="inline-flex h-7 w-7 items-center justify-center hover:bg-accent"
                aria-label={`${$t('columns.moveRight')}: ${labelOf(def)}`}
                data-tooltip={$t('columns.moveRight')}
                data-tooltip-position="left"
                onclick={() => reorder(def.id, 1)}
              >
                <ArrowRight class="h-3.5 w-3.5 rtl:-scale-x-100" />
              </button>
            {/if}
          </div>
        {/each}
        <div class="my-1 h-px bg-border"></div>
        <form
          class="flex items-center gap-1 px-2 py-1"
          data-testid="column-add-header"
          onsubmit={(e) => {
            e.preventDefault();
            addHeader();
          }}
        >
          <input
            class="h-8 min-w-0 flex-1 border border-border bg-background px-2 text-sm"
            placeholder={$t('columns.headerPlaceholder')}
            aria-label={$t('columns.addHeader')}
            bind:value={headerName}
            disabled={headerColumnNames(columns).length >= MAX_HEADER_COLUMNS}
          />
          <button
            type="submit"
            class="h-8 px-2 text-sm hover:bg-accent disabled:opacity-50"
            disabled={!headerNameValid}
          >
            {$t('columns.add')}
          </button>
        </form>
        <div class="my-1 h-px bg-border"></div>
        <button
          type="button"
          role="menuitem"
          class="flex w-full items-center px-3 py-1.5 text-muted-foreground hover:bg-accent"
          data-testid="column-picker-reset"
          onclick={() => onColumnsChange(DEFAULT_COLUMNS.map((column) => ({ ...column })))}
        >
          {$t('columns.reset')}
        </button>
      </div>
    {/if}
  </div>
  <div
    class="fe-table-grid grid flex-1 min-w-0 items-stretch"
    style:grid-template-columns={gridTemplate(columns)}
    role="presentation"
    ondragover={(e) => dragging && e.preventDefault()}
    ondrop={onDrop}
  >
    {#each columns as column (column.id)}
      {@const def = columnDef(column.id)}
      {@const state = sortState(def.sort)}
      <div
        class="relative flex min-w-0 items-center"
        class:fe-drop-before={dragging && dropBefore === column.id}
        class:fe-drop-after={dragging &&
          dropBefore === null &&
          columns[columns.length - 1]?.id === column.id}
        class:opacity-50={dragging === column.id}
        role="columnheader"
        aria-sort={state}
        data-column={column.id}
        draggable="true"
        ondragstart={(e) => onDragStart(e, column.id)}
        ondragover={(e) => onDragOver(e, column.id)}
        ondragend={onDragEnd}
        oncontextmenu={(e) => openMenu(e, column.id)}
      >
        <button
          type="button"
          class={`flex h-8 w-full min-w-0 items-center gap-1 px-1.5 hover:bg-accent hover:text-accent-foreground ${def.icon ? 'justify-center' : ''} ${def.align === 'end' ? 'justify-end' : ''} ${state !== 'none' ? 'text-foreground font-medium' : ''}`}
          data-sort-button
          aria-label={labelOf(def)}
          data-tooltip={def.icon ? labelOf(def) : undefined}
          data-tooltip-position="bottom"
          aria-disabled={def.sort ? undefined : 'true'}
          onclick={() => def.sort && onSort(def.sort)}
          onkeydown={(e) => onHeaderKeydown(e, column.id)}
        >
          {#if def.id === 'star'}
            <Star class="h-3.5 w-3.5 shrink-0" />
          {:else if def.id === 'attachment'}
            <Paperclip class="h-3.5 w-3.5 shrink-0" />
          {:else if def.id === 'answered'}
            <Reply class="h-3.5 w-3.5 shrink-0" />
          {:else if def.id === 'unread'}
            <span class="h-2 w-2 shrink-0 rounded-full border border-current"></span>
          {:else}
            <span class="truncate">{labelOf(def)}</span>
          {/if}
          {#if state !== 'none' && !def.icon}
            <span class="shrink-0" data-sort-indicator={state}>
              {#if state === 'ascending'}
                <ChevronUp class="h-3.5 w-3.5" aria-hidden="true" />
              {:else}
                <ChevronDown class="h-3.5 w-3.5" aria-hidden="true" />
              {/if}
            </span>
          {/if}
        </button>
        {#if state !== 'none' && def.icon}
          <!-- Icon columns are narrow: the arrow sits under the icon. -->
          <span
            class="pointer-events-none absolute bottom-0 left-1/2 -translate-x-1/2 text-foreground"
            data-sort-indicator={state}
          >
            {#if state === 'ascending'}
              <ChevronUp class="h-2.5 w-2.5" aria-hidden="true" />
            {:else}
              <ChevronDown class="h-2.5 w-2.5" aria-hidden="true" />
            {/if}
          </span>
        {/if}
        {#if !def.icon && def.width}
          <span
            class="fe-col-resize absolute inset-y-1 z-10 w-2 cursor-col-resize touch-none"
            style="inset-inline-end: -5px"
            role="separator"
            aria-orientation="vertical"
            aria-label={`${$t('columns.resize')}: ${labelOf(def)}`}
            aria-valuenow={columnWidth(column)}
            tabindex="0"
            data-testid="column-resize"
            onpointerdown={(e) => startResize(e, column)}
            onkeydown={(e) => onResizeKeydown(e, column)}
            ondblclick={() => resetWidth(column)}
            draggable="false"
            ondragstart={(e) => e.preventDefault()}
          >
            <span class="absolute inset-y-0 left-1/2 w-px bg-border"></span>
          </span>
        {/if}
      </div>
    {/each}
  </div>
</div>

{#if menuAt}
  {@const def = columnDef(menuAt.id)}
  <div
    class="fixed z-[10005] min-w-[220px] border border-border bg-popover p-1 text-sm text-foreground shadow-md"
    style:left={`${menuAt.x}px`}
    style:top={`${menuAt.y}px`}
    role="menu"
    data-testid="column-menu"
    use:overPage
  >
    {#if def.sort}
      <button
        type="button"
        role="menuitem"
        class="flex w-full items-center gap-2 px-3 py-1.5 hover:bg-accent"
        onclick={() => {
          sortBy(def.sort!, false);
          menuAt = null;
        }}
      >
        <ChevronUp class="h-4 w-4" />
        {$t('columns.sortAscending')}
      </button>
      <button
        type="button"
        role="menuitem"
        class="flex w-full items-center gap-2 px-3 py-1.5 hover:bg-accent"
        onclick={() => {
          sortBy(def.sort!, true);
          menuAt = null;
        }}
      >
        <ChevronDown class="h-4 w-4" />
        {$t('columns.sortDescending')}
      </button>
      <div class="my-1 h-px bg-border"></div>
    {/if}
    {#if def.id !== 'subject'}
      <button
        type="button"
        role="menuitem"
        class="flex w-full items-center px-3 py-1.5 hover:bg-accent"
        data-testid="column-menu-hide"
        onclick={() => {
          onColumnsChange(toggleColumn(columns, def.id));
          menuAt = null;
        }}
      >
        {$t('columns.hide', { column: labelOf(def) })}
      </button>
    {/if}
    <button
      type="button"
      role="menuitem"
      class="flex w-full items-center px-3 py-1.5 hover:bg-accent"
      data-testid="column-menu-choose"
      onclick={() => {
        menuAt = null;
        pickerOpen = true;
      }}
    >
      {$t('columns.choose')}…
    </button>
    <button
      type="button"
      role="menuitem"
      class="flex w-full items-center px-3 py-1.5 text-muted-foreground hover:bg-accent"
      onclick={() => {
        onColumnsChange(DEFAULT_COLUMNS.map((column) => ({ ...column })));
        menuAt = null;
      }}
    >
      {$t('columns.reset')}
    </button>
  </div>
{/if}

<style>
  .fe-drop-before {
    box-shadow: inset 2px 0 0 var(--primary);
  }
  .fe-drop-after {
    box-shadow: inset -2px 0 0 var(--primary);
  }
  :global([dir='rtl']) .fe-drop-before {
    box-shadow: inset -2px 0 0 var(--primary);
  }
  :global([dir='rtl']) .fe-drop-after {
    box-shadow: inset 2px 0 0 var(--primary);
  }
</style>
