/**
 * Dates on the Tasks page: which group a task is in, how its due date reads,
 * the words of the quick-add field, and a deadline written in an email.
 *
 * Everything works in the device's own days. A due day ('YYYY-MM-DD') is a
 * day on the wall calendar, never shifted by a time zone; a due time is an
 * instant.
 */
import type { TaskItem, TaskPriority } from './task-model';

export type TaskBucket = 'overdue' | 'today' | 'tomorrow' | 'week' | 'later' | 'none';

const pad = (n: number) => String(n).padStart(2, '0');

/** The device's calendar day of an instant, as 'YYYY-MM-DD'. */
export const dayOf = (date: Date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

export const addDays = (date: Date, days: number) => {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
};

/** Midnight at the start of a 'YYYY-MM-DD' day, on this device. */
export const dateOfDay = (day: string) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d);
};

type Due = Pick<TaskItem, 'due' | 'dueHasTime' | 'nextDue'>;

/** When a task is due: for a repeating one, the next time. */
const dueOf = (task: Due) => task.nextDue || task.due;

/** The day a task is due on, on this device. */
export const dueDay = (task: Due) => {
  const due = dueOf(task);
  return !due ? null : task.dueHasTime ? dayOf(new Date(due)) : due.slice(0, 10);
};

export function bucketOf(task: Due, now = new Date()): TaskBucket {
  const day = dueDay(task);
  if (!day) return 'none';
  const today = dayOf(now);
  if (day < today) return 'overdue';
  // A time earlier today has passed.
  if (day === today) return task.dueHasTime && new Date(dueOf(task)!) < now ? 'overdue' : 'today';
  if (day === dayOf(addDays(now, 1))) return 'tomorrow';
  if (day <= dayOf(addDays(now, 7))) return 'week';
  return 'later';
}

export const BUCKET_LABELS: Record<TaskBucket, string> = {
  overdue: 'Overdue',
  today: 'Today',
  tomorrow: 'Tomorrow',
  week: 'Next 7 days',
  later: 'Later',
  none: 'No date',
};

const time = (date: Date) =>
  date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** "Today", "Tomorrow, 3:00 PM", "Mon, Dec 21", "Dec 21, 2027". */
export function dueLabel(task: Due, now = new Date()): string {
  const day = dueDay(task);
  if (!day) return '';
  const date = dateOfDay(day);
  const today = dayOf(now);
  let label: string;
  if (day === today) label = 'Today';
  else if (day === dayOf(addDays(now, 1))) label = 'Tomorrow';
  else if (day === dayOf(addDays(now, -1))) label = 'Yesterday';
  else if (date.getFullYear() !== now.getFullYear())
    label = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  else
    label = date.toLocaleDateString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    });
  return task.dueHasTime ? `${label}, ${time(new Date(dueOf(task)!))}` : label;
}

/** Earliest due first, then higher priority, then the ones without a date. */
export function compareTasks(a: TaskItem, b: TaskItem): number {
  const rank: Record<TaskPriority, number> = { high: 0, medium: 1, low: 2, none: 3 };
  const at = (t: TaskItem) => {
    const due = dueOf(t);
    if (!due) return Number.POSITIVE_INFINITY;
    return t.dueHasTime ? new Date(due).getTime() : dateOfDay(due).getTime() + 86_399_000;
  };
  return (
    at(a) - at(b) ||
    rank[a.priority] - rank[b.priority] ||
    String(a.created || '').localeCompare(String(b.created || '')) ||
    a.title.localeCompare(b.title)
  );
}

// ---------------------------------------------------------------------------
// The quick-add field

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

const AMBIGUOUS_DAYS = new Set(['sun', 'sat', 'wed']);
const MONTH_WORDS =
  '(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)';

const weekdayIndex = (word: string) => {
  const w = word.toLowerCase().replace(/\.$/, '');
  if (w.length < 3) return -1;
  return WEEKDAYS.findIndex((d) => d.startsWith(w) && (w.length >= 3 || d === w));
};

const monthIndex = (word: string) => {
  const w = word.toLowerCase().replace(/\.$/, '');
  if (w.length < 3) return -1;
  return MONTHS.findIndex((m) => m.startsWith(w));
};

/** The next such weekday after today (a week ahead when it is today). */
export const nextWeekday = (now: Date, index: number) => {
  const ahead = (index - now.getDay() + 7) % 7 || 7;
  return addDays(now, ahead);
};

/** A day and month, this year or, once it has passed, next year. */
const upcomingDate = (now: Date, month: number, day: number) => {
  const candidate = new Date(now.getFullYear(), month, day);
  if (candidate.getMonth() !== month) return null;
  return dayOf(candidate) < dayOf(now) ? new Date(now.getFullYear() + 1, month, day) : candidate;
};

const parseClock = (word: string): { hour: number; minute: number } | null => {
  const m = /^(\d{1,2})(?::(\d{2}))?(am|pm|a|p)$/i.exec(word) || /^(\d{1,2}):(\d{2})$/.exec(word);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2] || 0);
  const meridiem = (m[3] || '').toLowerCase();
  if (minute > 59 || hour > 23 || (meridiem && (hour < 1 || hour > 12))) return null;
  if (meridiem.startsWith('p') && hour < 12) hour += 12;
  if (meridiem.startsWith('a') && hour === 12) hour = 0;
  return { hour, minute };
};

export interface QuickTask {
  title: string;
  due: string | null;
  dueHasTime: boolean;
  /** The word after #, to match against list names. */
  list: string;
  priority: TaskPriority;
  /** What was understood, to show as chips. */
  understood: { kind: 'due' | 'list' | 'priority'; text: string }[];
}

/**
 * "Call Sam tomorrow 3pm #offsite !high" → title "Call Sam", due tomorrow at
 * 15:00, list "offsite", high priority. Words that are not understood stay
 * in the title, so nothing typed is lost.
 */
export function parseQuickTask(input: string, now = new Date()): QuickTask {
  const words = String(input || '')
    .split(/\s+/)
    .filter(Boolean);
  const title: string[] = [];
  let day: Date | null = null;
  let clock: { hour: number; minute: number } | null = null;
  let list = '';
  let priority: TaskPriority = 'none';
  const understood: QuickTask['understood'] = [];

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const lower = word.toLowerCase();
    const next = (words[i + 1] || '').toLowerCase();
    if (/^#[\p{L}\p{N}_-]+$/u.test(word)) {
      list = word.slice(1);
      continue;
    }
    if (/^!(high|h|1|!)$/i.test(word) || word === '!') {
      priority = 'high';
      continue;
    }
    if (/^!(medium|med|m|2)$/i.test(word)) {
      priority = 'medium';
      continue;
    }
    if (/^!(low|l|3)$/i.test(word)) {
      priority = 'low';
      continue;
    }
    if (!day && (lower === 'today' || lower === 'tonight')) {
      day = now;
      if (lower === 'tonight' && !clock) clock = { hour: 19, minute: 0 };
      continue;
    }
    if (!day && (lower === 'tomorrow' || lower === 'tmrw' || lower === 'tmr')) {
      day = addDays(now, 1);
      continue;
    }
    if (!day && lower === 'next' && next === 'week') {
      day = nextWeekday(now, 1);
      i += 1;
      continue;
    }
    if (!day && (lower === 'next' || lower === 'on') && weekdayIndex(next) !== -1) {
      day = nextWeekday(now, weekdayIndex(next));
      i += 1;
      continue;
    }
    // ("sun", "sat" and "wed" alone are words too: they count after "on" or "next")
    if (!day && weekdayIndex(lower) !== -1 && !AMBIGUOUS_DAYS.has(lower.replace(/\.$/, ''))) {
      day = nextWeekday(now, weekdayIndex(lower));
      continue;
    }
    if (
      !day &&
      lower === 'in' &&
      /^\d{1,3}$/.test(next) &&
      /^(day|days|week|weeks)$/.test(words[i + 2]?.toLowerCase() || '')
    ) {
      const n = Number(next) * (/^week/.test(words[i + 2].toLowerCase()) ? 7 : 1);
      day = addDays(now, n);
      i += 2;
      continue;
    }
    // "dec 20" and "20 dec"
    if (!day && monthIndex(lower) !== -1 && /^\d{1,2}(st|nd|rd|th)?,?$/.test(next)) {
      day = upcomingDate(now, monthIndex(lower), parseInt(next, 10));
      if (day) {
        i += 1;
        continue;
      }
    }
    if (!day && /^\d{1,2}(st|nd|rd|th)?$/.test(lower) && monthIndex(next) !== -1) {
      day = upcomingDate(now, monthIndex(next), parseInt(lower, 10));
      if (day) {
        i += 1;
        continue;
      }
    }
    if (!clock && (lower === 'at' || lower === '@') && parseClock(next)) {
      clock = parseClock(next);
      i += 1;
      continue;
    }
    if (!clock && parseClock(lower)) {
      clock = parseClock(lower);
      continue;
    }
    title.push(word);
  }

  // A time alone is today's, or tomorrow's once it has passed.
  if (clock && !day) {
    const at = new Date(now);
    at.setHours(clock.hour, clock.minute, 0, 0);
    day = at < now ? addDays(now, 1) : now;
  }

  let due: string | null = null;
  let dueHasTime = false;
  if (day) {
    if (clock) {
      const at = new Date(day);
      at.setHours(clock.hour, clock.minute, 0, 0);
      due = at.toISOString();
      dueHasTime = true;
    } else {
      due = dayOf(day);
    }
    understood.push({ kind: 'due', text: dueLabel({ due, dueHasTime }, now) });
  }
  if (list) understood.push({ kind: 'list', text: list });
  if (priority !== 'none') {
    understood.push({
      kind: 'priority',
      text: `${priority[0].toUpperCase()}${priority.slice(1)} priority`,
    });
  }
  return { title: title.join(' '), due, dueHasTime, list, priority, understood };
}

// ---------------------------------------------------------------------------
// A deadline in an email

export interface SuggestedDue {
  due: string;
  /** The words it was read from, to show the user why. */
  phrase: string;
}

/**
 * The first deadline an email states ("by end of day", "by Friday", "due
 * December 20"), as a day. Only phrases that name a deadline count: a date
 * in passing ("we met on Monday") is not one.
 */
export function suggestDueFromText(text: string, now = new Date()): SuggestedDue | null {
  const body = String(text || '').slice(0, 5000);
  const lead = '(?:by|before|until|due|no later than|deadline(?: is)?:?)';
  const rules: [RegExp, (m: RegExpExecArray) => Date | null][] = [
    [/\b(?:by |before )?(?:the )?(?:end of (?:the )?day|eod|close of business|cob)\b/i, () => now],
    [new RegExp(`\\b${lead}\\s+(?:today|tonight)\\b`, 'i'), () => now],
    [new RegExp(`\\b${lead}\\s+tomorrow\\b`, 'i'), () => addDays(now, 1)],
    [
      new RegExp(
        `\\b${lead}\\s+(?:this |next )?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\b`,
        'i',
      ),
      (m) => {
        const index = WEEKDAYS.indexOf(m[1].toLowerCase());
        const nextWeek = /\bnext\s/i.test(m[0]);
        const day = nextWeekday(now, index);
        return nextWeek && day.getTime() - now.getTime() < 7 * 86_400_000 ? addDays(day, 7) : day;
      },
    ],
    [
      new RegExp(`\\b${lead}\\s+(?:the )?end of (?:the |this )?week\\b`, 'i'),
      () => nextWeekday(addDays(now, -1), 5),
    ],
    [new RegExp(`\\b${lead}\\s+next week\\b`, 'i'), () => nextWeekday(now, 1)],
    [
      new RegExp(`\\b${lead}\\s+${MONTH_WORDS}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'i'),
      (m) => upcomingDate(now, monthIndex(m[1]), Number(m[2])),
    ],
    [
      new RegExp(
        `\\b${lead}\\s+(?:the )?(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_WORDS}\\b`,
        'i',
      ),
      (m) => upcomingDate(now, monthIndex(m[2]), Number(m[1])),
    ],
  ];
  let best: { index: number; date: Date; phrase: string } | null = null;
  for (const [re, toDate] of rules) {
    const m = re.exec(body);
    if (!m) continue;
    const date = toDate(m);
    if (!date) continue;
    if (!best || m.index < best.index) best = { index: m.index, date, phrase: m[0].trim() };
  }
  return best ? { due: dayOf(best.date), phrase: best.phrase } : null;
}

/** A task title from a subject: without Re:, Fwd: and the like. */
export const titleFromSubject = (subject: string) =>
  String(subject || '')
    .replace(/^\s*((re|fwd?|aw|wg|sv|vs|tr|rif|antw)\s*(\[\d+\])?\s*:\s*)+/i, '')
    .trim();
