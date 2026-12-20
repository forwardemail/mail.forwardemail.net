// Date helpers for the small month grid in the calendar sidebar. All dates are
// local midnight; nothing here looks at time zones.

export const toDateKey = (date: Date): string => {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

export const isSameDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/**
 * The weeks that show a month, each starting on firstDayOfWeek (0 = Sunday).
 * Always six weeks, so the grid keeps its height from month to month.
 */
export const buildMonthGrid = (month: Date, firstDayOfWeek = 1): Date[][] => {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const lead = (first.getDay() - firstDayOfWeek + 7) % 7;
  const start = new Date(first.getFullYear(), first.getMonth(), 1 - lead);
  return Array.from({ length: 6 }, (_, week) =>
    Array.from(
      { length: 7 },
      (_, day) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + week * 7 + day),
    ),
  );
};
