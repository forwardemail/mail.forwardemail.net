<script lang="ts">
  import { onDestroy } from 'svelte';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import { buildMonthGrid, isSameDay, toDateKey } from '../../utils/mini-month';

  let {
    selected,
    rangeStart = null,
    rangeEnd = null,
    firstDayOfWeek = 1,
    locale = 'en-US',
    previousLabel,
    nextLabel,
    onSelect,
  }: {
    // The day the calendar is on.
    selected: Date;
    // The days the calendar shows, shaded here so a week or month view can be
    // seen in the small grid. End is exclusive of the next day.
    rangeStart?: Date | null;
    rangeEnd?: Date | null;
    firstDayOfWeek?: number;
    locale?: string;
    previousLabel: string;
    nextLabel: string;
    onSelect: (date: Date) => void;
  } = $props();

  // The month on screen. It follows the calendar when the calendar moves, and
  // can be paged on its own without moving the calendar.
  let shown = $state(new Date());
  let followedKey = '';
  $effect(() => {
    const key = toDateKey(selected);
    if (key === followedKey) return;
    followedKey = key;
    shown = new Date(selected.getFullYear(), selected.getMonth(), 1);
  });

  // The calendar stays open overnight, so the day is looked up again.
  let today = $state(new Date());
  const clock = setInterval(() => {
    const now = new Date();
    if (!isSameDay(now, today)) today = now;
  }, 30_000);
  onDestroy(() => clearInterval(clock));

  const weeks = $derived(buildMonthGrid(shown, firstDayOfWeek));

  const monthTitle = $derived(
    new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }).format(shown),
  );

  const weekdayNames = $derived.by(() => {
    const narrow = new Intl.DateTimeFormat(locale, { weekday: 'narrow' });
    const long = new Intl.DateTimeFormat(locale, { weekday: 'long' });
    return weeks[0].map((day) => ({ narrow: narrow.format(day), long: long.format(day) }));
  });

  const dayLabel = $derived(new Intl.DateTimeFormat(locale, { dateStyle: 'full' }));

  const inRange = (day: Date) => !!rangeStart && !!rangeEnd && day >= rangeStart && day < rangeEnd;

  const page = (step: number) => {
    shown = new Date(shown.getFullYear(), shown.getMonth() + step, 1);
  };
</script>

<div class="mini-month" data-testid="calendar-mini-month">
  <div class="mini-month-header">
    <span class="mini-month-title" aria-live="polite">{monthTitle}</span>
    <div class="flex items-center">
      <button
        type="button"
        class="mini-month-nav"
        aria-label={previousLabel}
        data-testid="mini-month-previous"
        onclick={() => page(-1)}
      >
        <ChevronLeft class="h-4 w-4" />
      </button>
      <button
        type="button"
        class="mini-month-nav"
        aria-label={nextLabel}
        data-testid="mini-month-next"
        onclick={() => page(1)}
      >
        <ChevronRight class="h-4 w-4" />
      </button>
    </div>
  </div>
  <table class="mini-month-grid" role="grid" aria-label={monthTitle}>
    <thead>
      <tr>
        {#each weekdayNames as name (name.long)}
          <th scope="col" abbr={name.long}>{name.narrow}</th>
        {/each}
      </tr>
    </thead>
    <tbody>
      {#each weeks as week (toDateKey(week[0]))}
        <tr>
          {#each week as day (toDateKey(day))}
            {@const isToday = isSameDay(day, today)}
            {@const isSelected = isSameDay(day, selected)}
            <td>
              <button
                type="button"
                class="mini-month-day"
                class:is-outside={day.getMonth() !== shown.getMonth()}
                class:is-range={inRange(day)}
                class:is-today={isToday}
                class:is-selected={isSelected && !isToday}
                aria-label={dayLabel.format(day)}
                aria-current={isToday ? 'date' : undefined}
                aria-pressed={isSelected}
                data-date={toDateKey(day)}
                onclick={() => onSelect(day)}
              >
                {day.getDate()}
              </button>
            </td>
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
</div>

<style>
  .mini-month {
    padding: 4px 2px;
  }

  .mini-month-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 2px 4px 8px;
  }

  .mini-month-title {
    font-size: var(--text-sm);
    font-weight: 600;
  }

  .mini-month-nav {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border-radius: 6px;
    color: var(--fg-secondary, currentColor);
  }

  .mini-month-nav:hover {
    background: color-mix(in srgb, var(--fg-primary, currentColor) 6%, transparent);
    color: var(--fg-primary, currentColor);
  }

  .mini-month-grid {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }

  .mini-month-grid th {
    padding-bottom: 2px;
    font-size: calc(11px * var(--fe-text-scale, 1));
    font-weight: 500;
    color: var(--fg-muted, currentColor);
    text-align: center;
  }

  .mini-month-grid td {
    padding: 1px 0;
    text-align: center;
  }

  .mini-month-day {
    width: 28px;
    height: 28px;
    border-radius: 50%;
    font-size: calc(12px * var(--fe-text-scale, 1));
    font-variant-numeric: tabular-nums;
    color: var(--fg-primary, currentColor);
  }

  .mini-month-day:hover {
    background: color-mix(in srgb, var(--fg-primary, currentColor) 8%, transparent);
  }

  .mini-month-day.is-outside {
    color: var(--fg-muted, currentColor);
  }

  .mini-month-day.is-range {
    background: color-mix(in srgb, var(--action-primary-bg, #3b82f6) 12%, transparent);
  }

  .mini-month-day.is-selected {
    background: color-mix(in srgb, var(--action-primary-bg, #3b82f6) 28%, transparent);
    font-weight: 600;
  }

  .mini-month-day.is-today {
    background: var(--action-primary-bg, #3b82f6);
    color: var(--action-primary-fg, #fff);
    font-weight: 600;
  }

  .mini-month-day:focus-visible,
  .mini-month-nav:focus-visible {
    outline: 2px solid var(--action-primary-bg, #3b82f6);
    outline-offset: 1px;
  }
</style>
