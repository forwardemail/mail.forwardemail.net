/**
 * A new event to open in Calendar, filled in from somewhere else in the app
 * (the AI summary's "Add to calendar"). Kept in memory only, never in the
 * URL, so text from an email does not end up in the address bar or history.
 * Calendar takes it once its calendars are loaded and opens the new-event
 * dialog with it, for the user to check and save; a draft left untaken for
 * a minute is dropped.
 */
import { get, writable } from 'svelte/store';

export interface CalendarDraft {
  title: string;
  /** ISO date or date-time. */
  start: string;
  description: string;
  at: number;
}

const DRAFT_KEPT_MS = 60_000;

export const calendarDraft = writable<CalendarDraft | null>(null);

/** The waiting draft, taken: it is opened once. */
export function takeCalendarDraft(now = Date.now()): CalendarDraft | null {
  const draft = get(calendarDraft);
  if (!draft) return null;
  calendarDraft.set(null);
  return now - draft.at <= DRAFT_KEPT_MS ? draft : null;
}
