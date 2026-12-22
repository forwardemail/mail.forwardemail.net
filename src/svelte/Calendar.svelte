<script lang="ts">
  import { titlebarOverlay } from '../utils/titlebar';
  import { isEdgeSwipeStart } from '../utils/mobile-edge-swipe';
  import { onMount, onDestroy, tick } from 'svelte';
  import { get, type Readable, type Unsubscriber } from 'svelte/store';
  import { calendarDraft, takeCalendarDraft } from '../stores/calendarDraft';
  import { downloadFile } from '../utils/download';
  import { toDateKey } from '../utils/mini-month';
  import { pickFiles } from '../utils/file-picker';
  import { openNativePicker } from '../utils/native-picker';
  import { ScheduleXCalendar } from '@schedule-x/svelte';
  import {
    createCalendar,
    viewDay,
    viewWeek,
    viewMonthGrid,
    viewMonthAgenda,
  } from '@schedule-x/calendar';
  import '@schedule-x/theme-default/dist/index.css';
  import DOMPurify from 'dompurify';
  import { sanitizeQuotedHtml } from '../utils/sanitize.js';
  import { i18n, t } from '../utils/i18n';
  import { Local } from '../utils/storage';
  import { calendarBackendFor, type CalendarBackend } from '../backends/calendar';
  import { isDemoBlockedError } from '../utils/demo-mode';
  import { db } from '../utils/db';
  import { isValidEmail, normalizeEmail, recipientsToList } from '../utils/address';
  import { getContacts, getRecentRecipients, mergeRecipientSources } from '../utils/contact-cache';
  import { queueEmail } from '../utils/outbox-service';
  import { refreshTaskReminders } from '../utils/task-reminders';
  import { DARK_SURFACE, LIGHT_SURFACE } from '../utils/dark-surface';
  import {
    addDaysISO,
    buildAllDayRange,
    buildLocalDateTime,
    zonedWallClockToUTC,
    deviceWallClockToUTC,
    detectDeviceTimezone,
    parseAllDayFromIcal,
    localDateOf,
    buildVTimezone,
    ianaZone,
    tzidParam,
    zoneOffsetMinutes,
  } from '../utils/ical-datetime';
  import { parseCalendarHashTarget, consumedCalendarHash } from '../utils/calendar-hash';
  import { buildMonthAgendaContent } from '../utils/month-agenda-content';
  import { parseNaturalLanguage } from '../utils/calendar-nlp';
  import {
    expandRecurringEvents,
    getRecurrenceText,
    buildRrule,
    parseRrule,
    describeRecurrenceSpec,
    addExdateToMaster,
    endMasterBefore,
    shiftWeekdays,
    startSeriesAt,
    addOverrideToMaster,
    DEFAULT_RECURRENCE,
    type RecurrenceSpec,
  } from '../utils/recurrence';
  import {
    effectiveTheme,
    hideCompletedTodos,
    tasksSort,
    startWeekOnSunday,
    setSettingValue,
    type TasksSortKey,
  } from '../stores/settingsStore';
  import { currentAccount } from '../stores/mailboxActions';
  import { attendeesOfIcal, mergeEditedIcal, withoutMethod } from '../utils/ical-merge';
  import { parseIcs } from '../utils/ics-parser';
  import {
    applyPendingEventMutations as overlayPendingEventMutations,
    calendarIdOf,
    eventKey,
    fetchedUid,
    icalUid,
    isCalendarItem,
    pendingEventKey,
    swapCreatedEvent,
    type PendingEventMutation,
  } from '../utils/calendar-pending';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Textarea } from '$lib/components/ui/textarea';
  import { Label } from '$lib/components/ui/label';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { ChoiceChips } from '$lib/components/ui/choice-chips';
  import MiniMonth from './components/MiniMonth.svelte';
  import * as Dialog from '$lib/components/ui/dialog';
  import ConfirmRemoveDialog from './components/ConfirmRemoveDialog.svelte';
  import * as Alert from '$lib/components/ui/alert';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import * as Select from '$lib/components/ui/select';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import { Separator } from '$lib/components/ui/separator';
  import TasksList from './components/TasksList.svelte';
  import TasksCompact from './components/tasks/TasksCompact.svelte';
  import { watchCalendarWrites } from '../stores/tasksStore';
  import { DRAWER_MAX_WIDTH, getLayoutWidth } from '../utils/viewport-guard';
  import { isTauriMobile } from '../utils/platform.js';
  import TimezoneCombobox from './components/TimezoneCombobox.svelte';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Import from '@lucide/svelte/icons/import';
  import Copy from '@lucide/svelte/icons/copy';
  import Download from '@lucide/svelte/icons/download';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Info from '@lucide/svelte/icons/info';
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import CalendarIcon from '@lucide/svelte/icons/calendar';
  import Plus from '@lucide/svelte/icons/plus';
  import MoreVertical from '@lucide/svelte/icons/more-vertical';
  import Check from '@lucide/svelte/icons/check';
  import X from '@lucide/svelte/icons/x';
  import User from '@lucide/svelte/icons/user';

  interface ToastApi {
    show?: (message: string, type?: string) => void;
  }

  interface CalendarApi {
    open?: () => void;
    refresh?: () => void;
    reload?: () => void;
    prefillQuickEvent?: (email?: string) => void;
    applyRemoteChange?: (detail: { type?: string; payload?: unknown }) => void;
  }

  interface Props {
    navigate?: (path: string) => void;
    toasts?: ToastApi | null;
    registerApi?: (api: CalendarApi) => void;
    active?: boolean | Readable<boolean>;
  }

  let {
    navigate = () => {},
    toasts = null,
    registerApi = () => {},
    active = false,
  }: Props = $props();

  // Handle active as either a boolean or a store
  let isActive = $state(typeof active === 'boolean' ? active : false);
  let activeUnsub: Unsubscriber | null = null;
  let accountUnsub: Unsubscriber | null = null;

  onMount(() => {
    if (active && typeof active === 'object' && 'subscribe' in active) {
      activeUnsub = active.subscribe((val: boolean) => {
        isActive = val;
      });
    }

    const handleHashChange = () => {
      applyCalendarHashSelection();
    };
    window.addEventListener('hashchange', handleHashChange);
    // (when the calendars are already loaded; otherwise loading picks it up)
    const draftUnsub = calendarDraft.subscribe((draft) => {
      if (draft) queueMicrotask(applyEventDraft);
    });

    // Account change subscription (replaced $effect to avoid loops)
    accountUnsub = currentAccount.subscribe((acct) => {
      if (acct !== lastAccount) {
        lastAccount = acct || '';
        resetCalendarState();
        if (hasMounted && isActive) {
          load(true);
        }
      }
    });

    return () => {
      window.removeEventListener('hashchange', handleHashChange);
      draftUnsub();
    };
  });

  onDestroy(() => {
    activeUnsub?.();
    accountUnsub?.();
  });

  let loading = $state(false);
  let error = $state('');
  let calendars = $state<unknown[]>([]);
  let selectedCalendarIds = $state<string[]>([]);
  let activeCalendarId = $state('');
  // Calendar ids we've seen on the server before (persisted alongside the
  // selection). Lets reconcileCalendarSelection tell a genuinely new calendar
  // (default it to visible) apart from one the user deliberately hid (keep it
  // hidden). Without this, calendars created outside the app were never added
  // to the selected set, so their events fired notifications but were filtered
  // out of the calendar view.
  let knownCalendarIds: string[] = [];
  let events = $state<unknown[]>([]);
  let allEvents = $state<unknown[]>([]);
  let eventsScope = $state('none');
  let eventsScopeCalendarId = $state('');
  let calendarInstance = $state.raw<ReturnType<typeof createCalendar> | null>(null);
  let hasMounted = $state(false);
  let calendarsLoaded = $state(false);
  let lastAccount = Local.get('email') || '';
  let loadRequestId = 0;
  let prefersDark = $state(false);
  let viewportWidth = $state(typeof window !== 'undefined' ? window.innerWidth : 1024);

  const MOBILE_BREAKPOINT = 768;
  const getCalendarId = (cal: unknown) =>
    (cal as Record<string, unknown>)?.id ||
    (cal as Record<string, unknown>)?.calendar_id ||
    (cal as Record<string, unknown>)?.uid ||
    '';
  const isMobile = $derived(viewportWidth <= MOBILE_BREAKPOINT);
  // The left sidebar (new event, month grid, calendars) needs the width of a
  // laptop. Narrower desktops keep the calendars dropdown in the header.
  const SIDEBAR_MIN_WIDTH = 1024;
  const showSidebar = $derived(viewportWidth >= SIDEBAR_MIN_WIDTH);
  // On desktop and web the view is picked with chips above the calendar.
  // Phones keep Schedule-X's own menu, which offers only the small views.
  const showViewChips = $derived(!isMobile);
  // What Schedule-X is showing, mirrored from onRangeUpdate so the chips and
  // the month grid follow it however it moved.
  let scheduleView = $state('');
  let scheduleSelectedDay = $state(new Date());
  let scheduleRange = $state<{ start: Date; end: Date } | null>(null);
  // Where the Tasks page does not fit (main.ts sends /tasks here), the tasks
  // tab shows the same tasks in one column.
  const compactTasks = $derived(
    (void viewportWidth, isTauriMobile || getLayoutWidth() <= DRAWER_MAX_WIDTH),
  );
  // On mobile, show all calendars; on desktop, use the user's selection
  const effectiveSelectedCalendarIds = $derived(
    isMobile
      ? (calendars.map((c) => getCalendarId(c)).filter(Boolean) as string[])
      : selectedCalendarIds,
  );

  const theme = $derived($effectiveTheme || 'system');
  const calendarIsDark = $derived(theme === 'dark' || (theme === 'system' && prefersDark));
  const activeEmail = $derived($currentAccount || Local.get('email') || '');
  const calendarFilterLabel = $derived(
    calendars.length > 1
      ? $t('ui.calendar.filterLabel', {
          selected: selectedCalendarIds.length,
          total: calendars.length,
        })
      : $t('nav.calendar'),
  );

  const getAccountKey = () => $currentAccount || Local.get('email') || 'default';
  const getActiveFromAddress = () => {
    const aliasAuth = Local.get('alias_auth') || '';
    const aliasEmail = aliasAuth.includes(':') ? aliasAuth.split(':')[0] : aliasAuth;
    return aliasEmail || activeEmail || Local.get('email') || '';
  };
  const getCalendarsCacheKey = (accountKey: string) => `calendars_${accountKey}`;
  const getEventsCacheKey = (accountKey: string, calendarId: string) =>
    `calendar_events_${accountKey}_${calendarId}`;
  const getAllEventsCacheKey = (accountKey: string) => `calendar_events_${accountKey}_all`;
  const getCalendarPrefsKey = (accountKey: string) => `calendar_prefs_${accountKey}`;

  /**
   * Where this account's calendars are: the Forward Email API, or the
   * account's own CalDAV server (src/backends/calendar.ts). The Calendar tab
   * is only offered when there is one (capabilities.calendar).
   */
  // A task changed here is changed in the tasks view too (tasksStore.ts).
  const calendarBackend = (): CalendarBackend => {
    const backend = calendarBackendFor(getAccountKey());
    if (!backend) throw new Error(i18n.t('ui.calendar.errors.noCalendarAccount'));
    return watchCalendarWrites(backend);
  };

  const loadCalendarsList = async (requestId: number): Promise<unknown[] | null> => {
    const isCurrent = () => requestId === loadRequestId;
    const list = await calendarBackend().listCalendars({ isCurrent });
    return isCurrent() ? list : null;
  };

  const loadEventsList = async (
    requestId: number,
    calendarId: string | null,
  ): Promise<unknown[] | null> => {
    const isCurrent = () => requestId === loadRequestId;
    const list = await calendarBackend().listEvents(calendarId, { isCurrent });
    return isCurrent() ? list : null;
  };

  // Map Apple CalDAV internal constants to user-friendly display names
  // These are static variable names that Apple iOS/macOS CalDAV uses internally
  const mapCalendarDisplayName = (name: string): string => {
    if (!name) return i18n.t('nav.calendar');
    if (name === 'DEFAULT_TASK_CALENDAR_NAME') return i18n.t('nav.tasks');
    if (name === 'DEFAULT_CALENDAR_NAME') return i18n.t('nav.calendar');
    return name;
  };

  const getCalendarLabel = (cal: unknown) => {
    const rawName =
      (cal as Record<string, unknown>)?.name || (cal as Record<string, unknown>)?.displayName || '';
    return mapCalendarDisplayName(String(rawName)) || i18n.t('nav.calendar');
  };

  const normalizeHexColor = (value: unknown) => {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (!trimmed) return '';
    const lower = trimmed.toLowerCase();
    if (/^#[0-9a-f]{3}$/.test(lower)) {
      return `#${lower[1]}${lower[1]}${lower[2]}${lower[2]}${lower[3]}${lower[3]}`;
    }
    if (/^#[0-9a-f]{6}$/.test(lower)) return lower;
    if (/^[0-9a-f]{3}$/.test(lower)) {
      return `#${lower[0]}${lower[0]}${lower[1]}${lower[1]}${lower[2]}${lower[2]}`;
    }
    if (/^[0-9a-f]{6}$/.test(lower)) return `#${lower}`;
    return '';
  };

  const blendHex = (hex: string, targetHex: string, amount: number) => {
    const parse = (color: string) => ({
      r: parseInt(color.slice(1, 3), 16),
      g: parseInt(color.slice(3, 5), 16),
      b: parseInt(color.slice(5, 7), 16),
    });
    const clamp = (val: number) => Math.max(0, Math.min(255, val));
    const a = parse(hex);
    const b = parse(targetHex);
    const mix = (start: number, end: number) => Math.round(start + (end - start) * amount);
    const toHex = (val: number) => clamp(val).toString(16).padStart(2, '0');
    return `#${toHex(mix(a.r, b.r))}${toHex(mix(a.g, b.g))}${toHex(mix(a.b, b.b))}`;
  };

  /* Categorical identity colours, one per calendar. These are deliberately not
   * design tokens: their job is to tell calendars apart, the same role the
   * --chart-* ramp plays, so collapsing them onto brand hues would defeat
   * the point. */
  const calendarColorPalette = ['#1c7ed6', '#f59f00', '#d6336c', '#2f9e44', '#5f3dc4', '#0ca678'];
  const DEFAULT_CALENDAR_COLOR = calendarColorPalette[0];
  const resolveCalendarColor = (cal: unknown, index: number) =>
    normalizeHexColor((cal as Record<string, unknown>)?.color) ||
    calendarColorPalette[index % calendarColorPalette.length];

  /* schedule-x takes resolved colour strings in its config rather than reading
   * CSS, so these are computed from the surface palettes in dark-surface.ts.
   * The chip fill is the calendar's identity colour blended toward the panel
   * surface, and the label colour is that surface's text colour. */
  const buildCalendarColorEntry = (colorName: string, base: string) => ({
    colorName,
    lightColors: {
      main: base,
      container: blendHex(base, LIGHT_SURFACE.panel, 0.85),
      onContainer: LIGHT_SURFACE.text,
    },
    darkColors: {
      main: blendHex(base, DARK_SURFACE.text, 0.35),
      container: blendHex(base, DARK_SURFACE.panel, 0.7),
      onContainer: DARK_SURFACE.text,
    },
  });

  const ensureSafeMutationObserver = () => {
    if (typeof window === 'undefined' || typeof MutationObserver === 'undefined') return;
    if ((MutationObserver.prototype as Record<string, unknown>).__sxSafeObservePatched) return;
    const originalObserve = MutationObserver.prototype.observe;
    MutationObserver.prototype.observe = function (target, options) {
      if (typeof Node === 'undefined' || !(target instanceof Node)) return;
      return originalObserve.call(this, target, options);
    };
    (MutationObserver.prototype as Record<string, unknown>).__sxSafeObservePatched = true;
  };

  let newEventModal = $state(false);
  let editEventModal = $state(false);
  let showDeleteConfirm = $state(false);
  let optionalFieldsExpanded = $state(false);
  let filterMenuOpen = $state(false);
  let calendarsModalOpen = $state(false);
  let newCalendarModal = $state(false);
  let newCalendarName = $state('');
  let newCalendarColor = $state(DEFAULT_CALENDAR_COLOR);
  let savingCalendar = $state(false);
  let deleteCalendarModal = $state(false);
  let deleteCalendarId = $state('');
  let deleteCalendarLabel = $state('');
  let deleteCalendarConfirmName = $state('');
  let modalDirty = $state(false);
  let savingEvent = $state(false);
  let descriptionRef = $state<HTMLTextAreaElement | null>(null);
  let newEventModalRef = $state<HTMLDivElement | null>(null);
  let titleError = $state('');
  let lastDurationMinutes = 60;
  let modalAnnouncement = $state('');

  // The user's IANA timezone (e.g. "America/New_York"). Stamped onto every
  // new/edited event so downstream devices can reproduce the original wall
  // clock — see iCalendar TZID handling in generateICalEvent.
  // Empty when the runtime cannot be trusted to name its own zone (see
  // detectDeviceTimezone). An empty zone makes every save path below use
  // device-local instants and plain UTC DTSTART/DTEND values, which is always
  // correct for the device that typed the time. The old fallback of 'UTC'
  // stamped the typed wall-clock as a UTC instant, hours off for everyone.
  const getDefaultTimezone = () => detectDeviceTimezone();

  // Surface a hint when an event's stored TZID differs from the viewer's
  // local zone so users understand that the time fields shown are converted
  // to their local clock (standard calendar behavior).
  const viewerZone = getDefaultTimezone();
  const isForeignZone = (eventZone: string | undefined | null) =>
    !!eventZone && eventZone !== 'UTC' && ianaZone(eventZone) !== viewerZone;

  // VTIMEZONE synthesis lives in src/utils/ical-datetime.ts (buildVTimezone) so
  // it can be unit-tested against ical.js — the prior inline version emitted
  // no-RRULE transitions that resolved the wrong DST offset (1h drift).

  // Wall-clock formatter: produces YYYYMMDDTHHMMSS rendered in the given
  // IANA tz. Used with DTSTART;TZID=<tz>:<wallClock> instead of the legacy
  // DTSTART:<utc>Z, so events round-trip across devices without DST/TZ
  // drift. en-CA gives YYYY-MM-DD parts; hour12 false yields 00–23.
  const formatICalLocal = (iso: string | undefined, tzid: string): string => {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '';
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: ianaZone(tzid),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = fmt.formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
    // Intl can return "24" for midnight on some browsers — clamp to "00".
    const hour = get('hour') === '24' ? '00' : get('hour');
    return `${get('year')}${get('month')}${get('day')}T${hour}${get('minute')}${get('second')}`;
  };

  let newEvent = $state({
    calendarId: '',
    title: '',
    date: '',
    // Multi-day support: endDate defaults to date for single-day events.
    // Save flow uses (newEvent.endDate || newEvent.date) so empty == single-day.
    endDate: '',
    startTime: '',
    startMeridiem: 'AM',
    endTime: '',
    endMeridiem: 'AM',
    allDay: false,
    description: '',
    location: '',
    url: '',
    timezone: getDefaultTimezone(),
    attendees: '',
    notify: 0,
    componentType: 'VEVENT' as 'VEVENT' | 'VTODO',
    hasDate: true,
    hasTime: true,
    // Recurrence spec (VEVENT only — VTODO recurrence not yet supported).
    recurrence: { ...DEFAULT_RECURRENCE } as RecurrenceSpec,
    _editingRawDescription: false,
  });

  // The edit form as it opened, to tell what the user changed from what
  // the occurrence they opened already said (see updateEvent).
  let editEventOpened: typeof editEvent | null = $state.raw(null);
  let editEvent = $state({
    id: '',
    calendarId: '',
    title: '',
    date: '',
    endDate: '',
    startTime: '',
    startMeridiem: 'AM',
    endTime: '',
    endMeridiem: 'AM',
    allDay: false,
    description: '',
    location: '',
    url: '',
    timezone: getDefaultTimezone(),
    attendees: '',
    notify: 0,
    componentType: 'VEVENT',
    status: '',
    completedAt: '',
    percentComplete: 0,
    hasDate: true,
    hasTime: true,
    recurrence: { ...DEFAULT_RECURRENCE } as RecurrenceSpec,
    _editingRawDescription: false,
  });

  let newAttendeeDraft = $state('');
  let editAttendeeDraft = $state('');

  const parseAttendeeList = (s: string): string[] =>
    (s || '')
      .split(/[,;]/)
      .map((e) => e.trim())
      .filter(Boolean);

  let attendeeError = $state('');
  // People to suggest as attendees: Contacts and everyone mail was sent to,
  // the people written to most first. Shown by the browser's own list
  // (<datalist>), which stays clear of the on-screen keyboard.
  let attendeeOptions = $state<{ email: string; name: string }[]>([]);
  let attendeeOptionsLoadedAt = 0;

  const loadAttendeeOptions = async () => {
    if (Date.now() - attendeeOptionsLoadedAt < 60_000) return;
    attendeeOptionsLoadedAt = Date.now();
    try {
      let sentFolder: string | null = null;
      try {
        const { mailboxStore } = await import('../stores/mailboxStore');
        sentFolder = (mailboxStore.actions.getKnownSentFolderPath?.() as string) || null;
      } catch {
        sentFolder = null;
      }
      const [contacts, recents] = await Promise.all([
        getContacts().catch(() => []),
        getRecentRecipients({ sentFolder }).catch(() => []),
      ]);
      attendeeOptions = (
        mergeRecipientSources(contacts, recents) as {
          email: string;
          name: string;
          count: number;
          isContact: boolean;
        }[]
      )
        .sort((a, b) => b.count - a.count || Number(b.isContact) - Number(a.isContact))
        .slice(0, 500)
        .map(({ email, name }) => ({ email, name }));
    } catch {
      attendeeOptionsLoadedAt = 0;
    }
  };

  // A draft belongs to the dialog it was typed in: Save adds it, so one left
  // from a cancelled dialog must not reach the next event.
  $effect(() => {
    if (!newEventModal) newAttendeeDraft = '';
    if (!editEventModal) editAttendeeDraft = '';
    if (newEventModal || editEventModal) void loadAttendeeOptions();
    else attendeeError = '';
  });

  // Shows the attendee field (under More details) with its message.
  const showAttendeeProblem = async (id: string) => {
    optionalFieldsExpanded = true;
    await tick();
    document.getElementById(id)?.focus();
  };

  // Splits typed or pasted text into addresses: "a@x.com b@y.com",
  // "a@x.com; b@y.com" and "Jane Doe <jane@x.com>" all work.
  const splitAttendeeInput = (text: string) => {
    const valid: string[] = [];
    const invalid: string[] = [];
    for (const part of recipientsToList((text || '').replace(/;/g, ','))) {
      const value = String(part).trim();
      const words = value.includes('<') ? [value] : value.split(/\s+/);
      for (const word of words.filter(Boolean)) {
        if (isValidEmail(word)) valid.push(normalizeEmail(word));
        else invalid.push(word);
      }
    }
    return { valid, invalid };
  };

  // Adds what was typed to an attendee list (once each, in any letter case).
  // Anything that is not an address stays in the field with a message.
  const addAttendees = (draft: string, current: string) => {
    const { valid, invalid } = splitAttendeeInput(draft);
    const list = parseAttendeeList(current);
    const seen = new Set(list.map((email) => normalizeEmail(email)));
    for (const email of valid) {
      if (seen.has(email)) continue;
      seen.add(email);
      list.push(email);
    }
    attendeeError = invalid.length
      ? i18n.t('ui.calendar.errors.invalidAttendee', { emails: invalid.join(', ') })
      : '';
    return { attendees: list.join(', '), remaining: invalid.join(', ') };
  };

  /** Adds the typed attendees; false when something typed is not an address. */
  const addAttendeeToNewEvent = () => {
    if (!newAttendeeDraft.trim()) return true;
    const result = addAttendees(newAttendeeDraft, newEvent.attendees);
    if (result.attendees !== newEvent.attendees) {
      newEvent.attendees = result.attendees;
      modalDirty = true;
    }
    newAttendeeDraft = result.remaining;
    return !result.remaining;
  };

  // A comma or semicolon ends an address as it is typed, on keyboards that
  // send no key names for them (Android).
  const onAttendeeInput = (which: 'new' | 'edit', event: Event) => {
    attendeeError = '';
    const value = (event.target as HTMLInputElement)?.value || '';
    if (!/[,;]\s*$/.test(value)) return;
    if (which === 'new') addAttendeeToNewEvent();
    else addAttendeeToEditEvent();
  };

  const removeAttendeeFromNewEvent = (email: string) => {
    const list = parseAttendeeList(newEvent.attendees).filter((e) => e !== email);
    newEvent.attendees = list.join(', ');
    modalDirty = true;
  };

  const addAttendeeToEditEvent = () => {
    if (!editAttendeeDraft.trim()) return true;
    const result = addAttendees(editAttendeeDraft, editEvent.attendees);
    editEvent.attendees = result.attendees;
    editAttendeeDraft = result.remaining;
    return !result.remaining;
  };

  const removeAttendeeFromEditEvent = (email: string) => {
    editEvent.attendees = parseAttendeeList(editEvent.attendees)
      .filter((e) => e !== email)
      .join(', ');
  };

  const formatDateTimeLocal = (date: Date) => {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    const year = date.getFullYear();
    const month = pad(date.getMonth() + 1);
    const day = pad(date.getDate());
    const hour = pad(date.getHours());
    const minute = pad(date.getMinutes());
    return `${year}-${month}-${day}T${hour}:${minute}`;
  };

  const firstNonEmptyString = (...values: unknown[]) => {
    for (const value of values) {
      if (typeof value === 'string' && value.trim()) return value.trim();
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    }
    return '';
  };

  const getCalendarHashTarget = () => {
    if (typeof window === 'undefined') return null;
    return parseCalendarHashTarget(window.location.hash || '');
  };

  // Drop the #event= / #task= target once it has been opened. Every event
  // reload re-applies the hash, and the websocket echo of the user's own
  // save triggers a reload, so leaving the target in place reopened the
  // dialog right after Save closed it.
  const consumeCalendarHashTarget = () => {
    if (typeof window === 'undefined' || typeof history === 'undefined') return;
    if (!getCalendarHashTarget()) return;
    const section = currentSection === 'tasks' ? 'tasks' : 'calendar';
    try {
      history.replaceState(
        history.state,
        '',
        `${window.location.pathname}${window.location.search}${consumedCalendarHash(section)}`,
      );
    } catch {
      // Best effort. A blocked replaceState only means the old behaviour.
    }
  };

  const isTaskEvent = (event: Record<string, unknown> | undefined) =>
    firstNonEmptyString(
      event?.componentType,
      (event?.raw as Record<string, unknown> | undefined)?.componentType,
      (event?.raw as Record<string, unknown> | undefined)?.component_type,
    ).toUpperCase() === 'VTODO';

  const isCompletedTask = (event: Record<string, unknown> | undefined) => {
    if (!event || !isTaskEvent(event)) return false;
    const status = firstNonEmptyString(event.status).toUpperCase();
    const percentComplete = Number(event.percentComplete || 0);
    return status === 'COMPLETED' || percentComplete >= 100 || Boolean(event.completedAt);
  };

  // The calendar the open item is stored in, as last read: the one picked in
  // its form is where it goes when it is saved.
  const openedCalendarId = (): string => {
    const id = String(editEvent.id || '').split('::')[0];
    const opened = editEventOpened?.calendarId || editEvent.calendarId;
    const stored = allEvents.filter((ev) => isCalendarItem(ev, id));
    return stored.some((ev) => isCalendarItem(ev, id, opened))
      ? opened
      : calendarIdOf(stored[0]) || opened;
  };

  const findCalendarItemById = (id: string, calendarId = '') => {
    const targetId = String(id || '').trim();
    if (!targetId) return undefined;
    // Expanded recurring instances have ids like `${masterUid}::${occISO}`.
    // First try the exact id in the visible (post-expansion) list to keep
    // the instance's start/end. Fall back to allEvents (which holds the
    // master) so edits resolve correctly. The "this / all" prompt
    // distinguishes per-instance vs whole-series edits at save time.
    const fromExpanded = (events || []).find((ev) => isCalendarItem(ev, targetId, calendarId)) as
      Record<string, unknown> | undefined;
    if (fromExpanded) return fromExpanded;
    const masterId = targetId.includes('::') ? targetId.split('::')[0] : targetId;
    return allEvents.find((ev) => isCalendarItem(ev, masterId, calendarId)) as
      Record<string, unknown> | undefined;
  };

  // An event filled in elsewhere (stores/calendarDraft.ts), opened once a
  // calendar can take it.
  const applyEventDraft = () => {
    if (!get(calendarDraft) || !activeCalendar()) return false;
    const draft = takeCalendarDraft();
    if (!draft) return false;
    const start = new Date(draft.start);
    openNewEvent(Number.isNaN(start.getTime()) ? new Date() : start);
    if (!newEventModal) return false;
    newEvent = { ...newEvent, title: draft.title, description: draft.description };
    modalDirty = true;
    return true;
  };

  const applyCalendarHashSelection = () => {
    if (applyEventDraft()) return true;
    // #tasks / #calendar deep-link to the corresponding tab. The Tasks
    // and Calendar shortcut icons in Mailbox push these hashes; we
    // listen on hashchange so in-page nav (calendar ↔ tasks) toggles
    // the section without remount.
    if (typeof window !== 'undefined') {
      const hash = (window.location.hash || '').toLowerCase();
      if (hash === '#tasks' || hash === '#section=tasks') {
        currentSection = 'tasks';
        return true;
      }
      if (hash === '' || hash === '#' || hash === '#calendar' || hash === '#section=calendar') {
        currentSection = 'calendar';
        // Fall through so #event= / #task= targets still get picked up
        // when they're present alongside the section hash.
      }
    }
    const target = getCalendarHashTarget();
    if (!target?.id) return false;
    const match = findCalendarItemById(target.id);
    if (!match) return false;
    if (editEventModal && editEvent.id === String(match.id || '')) return true;
    openEditEvent({ id: match.id || match.uid || target.id, calendarId: calendarIdOf(match) });
    consumeCalendarHashTarget();
    return true;
  };

  const to12Hour = (hhmm: string) => {
    if (!hhmm) return { time: '', meridiem: 'AM' };
    const [hStr, m = '00'] = hhmm.split(':');
    let h = parseInt(hStr, 10);
    if (Number.isNaN(h)) return { time: '', meridiem: 'AM' };
    const meridiem = h >= 12 ? 'PM' : 'AM';
    h = h % 12;
    if (h === 0) h = 12;
    const time = `${String(h).padStart(2, '0')}:${m.padStart(2, '0')}`;
    return { time, meridiem };
  };

  const to24Hour = (hhmm: string, meridiem = 'AM') => {
    if (!hhmm) return '';
    const [hStr, m = '00'] = hhmm.split(':');
    let h = parseInt(hStr, 10);
    if (Number.isNaN(h)) return '';
    if (meridiem === 'PM' && h < 12) h += 12;
    if (meridiem === 'AM' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${m.padStart(2, '0')}`;
  };

  const isEndAfterStart = (
    startTime: string,
    startMeridiem: string,
    endTime: string,
    endMeridiem: string,
  ) => {
    const start24 = to24Hour(startTime, startMeridiem);
    const end24 = to24Hour(endTime, endMeridiem);
    if (!start24 || !end24) return true;
    const [sh, sm] = start24.split(':').map(Number);
    const [eh, em] = end24.split(':').map(Number);
    return eh * 60 + em > sh * 60 + sm;
  };

  const getDurationMinutes = (
    startTime: string,
    startMeridiem: string,
    endTime: string,
    endMeridiem: string,
  ) => {
    const start24 = to24Hour(startTime, startMeridiem);
    const end24 = to24Hour(endTime, endMeridiem);
    if (!start24 || !end24) return 60;

    const [sh, sm] = start24.split(':').map(Number);
    const [eh, em] = end24.split(':').map(Number);
    const startMins = sh * 60 + sm;
    let endMins = eh * 60 + em;

    if (endMins <= startMins) {
      endMins += 24 * 60;
    }

    return endMins - startMins;
  };

  const addMinutesToTime = (hhmm: string, meridiem: string, minutes: number) => {
    const time24 = to24Hour(hhmm, meridiem);
    if (!time24) return { time: hhmm, meridiem };

    const [h, m] = time24.split(':').map(Number);
    let totalMins = h * 60 + m + minutes;

    while (totalMins >= 24 * 60) totalMins -= 24 * 60;
    while (totalMins < 0) totalMins += 24 * 60;

    const newH = Math.floor(totalMins / 60);
    const newM = totalMins % 60;
    const newTime24 = `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}`;

    return to12Hour(newTime24);
  };

  // The date an event ends on when it starts at startTime on date and lasts
  // minutes: the next day once it runs past midnight. Without it an event
  // made after 11 PM (11:30 PM to 12:30 AM) ended "before" it started, and
  // Save refused it.
  const endDateAfter = (
    date: string,
    startTime: string,
    startMeridiem: string,
    minutes: number,
  ) => {
    const start24 = to24Hour(startTime, startMeridiem);
    const [y, mo, d] = (date || '').split('-').map(Number);
    if (!start24 || !y) return date;
    const [h, m] = start24.split(':').map(Number);
    const days = Math.floor((h * 60 + m + minutes) / (24 * 60));
    return days ? formatDateTimeLocal(new Date(y, mo - 1, d + days)).split('T')[0] : date;
  };

  // Repeats by a rule the form shows. Its End date is then when it stops.
  const repeatsSimply = (recurrence?: RecurrenceSpec) =>
    !!recurrence && recurrence.mode !== 'none' && recurrence.mode !== 'custom';

  // Keep a single-day or overnight event's end date in step with a new end
  // time. A recurring event's End date is its repeat-until, and a longer span
  // the user chose is left alone.
  const syncEndDate = (
    target: {
      date: string;
      endDate: string;
      startTime: string;
      startMeridiem: string;
      recurrence?: RecurrenceSpec;
    },
    minutes: number,
  ) => {
    if (repeatsSimply(target.recurrence)) return;
    const overnight = endDateAfter(target.date, '11:59', 'PM', 1);
    if (target.endDate && target.endDate !== target.date && target.endDate !== overnight) return;
    target.endDate = endDateAfter(target.date, target.startTime, target.startMeridiem, minutes);
  };

  const roundTime = (date: Date, intervalMins = 30) => {
    const minutes = date.getMinutes();
    const rounded = Math.round(minutes / intervalMins) * intervalMins;
    const newDate = new Date(date);
    newDate.setMinutes(rounded);
    newDate.setSeconds(0);
    newDate.setMilliseconds(0);
    return newDate;
  };

  const escapeHtml = (value: string) =>
    (value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  // (looked for up to the last `>`: one pattern for both ends takes seconds on
  // a long text of `<a<a<a`)
  const containsHtml = (value: string) =>
    /<[a-z]/i.test((value || '').slice(0, Math.max(0, (value || '').lastIndexOf('>'))));

  // An event's description comes from whoever sent the invitation and renders
  // in the app's own DOM, so after this pass it gets the same treatment as a
  // quoted message (sanitizeQuotedHtml): nothing remote is loaded unless the
  // user allows remote images, and nothing is positioned over the app (the
  // box it is in has contain: paint, for the app's own classes).
  // The calendar library knows some of the app's languages only (none of
  // Arabic, Finnish, Hebrew, Hungarian, Norwegian, Thai, Vietnamese). Where it
  // has no word for one of its buttons, ours is used.
  const CALENDAR_WORDS: Record<string, string> = {
    Today: 'today',
    Month: 'month',
    Week: 'week',
    Day: 'day',
    Date: 'date',
    'No events': 'noEvents',
    'Next period': 'nextPeriod',
    'Previous period': 'previousPeriod',
    'Choose Date': 'chooseDate',
    'Select View': 'selectView',
    'Next month': 'nextMonth',
    'Previous month': 'previousMonth',
    'Full day- and multiple day events': 'allDayEvents',
    'Link to {{n}} more events on {{date}}': 'moreEvents',
    'Link to 1 more event on {{date}}': 'oneMoreEvent',
    event: 'event',
    events: 'events',
    to: 'to',
  };
  const useOwnCalendarWords = (instance: unknown) => {
    const app = (instance as { $app?: { translate?: (k: string, v?: object) => string } })?.$app;
    const libraryWords = app?.translate;
    if (!app || typeof libraryWords !== 'function') return;
    // English, or a language the library has: its own words stay
    if (String(i18n.currentLocale || 'en').startsWith('en')) return;
    if (libraryWords('Today') !== 'Today') return;
    app.translate = (key, vars) => {
      const own = CALENDAR_WORDS[key];
      return own
        ? i18n.t(`ui.qa.calendar.${own}`, vars as Record<string, unknown>)
        : libraryWords(key, vars);
    };
  };

  const sanitizeDescription = (value: string) =>
    sanitizeQuotedHtml(
      DOMPurify.sanitize(value || '', {
        USE_PROFILES: { html: true },
        FORBID_TAGS: [
          'script',
          'style',
          'iframe',
          'object',
          'embed',
          'form',
          'input',
          'textarea',
          'select',
          'button',
        ],
        FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover'],
        ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i,
      }),
    );

  // Sanitize data for Web Worker postMessage (removes non-cloneable properties)
  const sanitizeForWorker = <T,>(data: T): T => {
    try {
      return JSON.parse(JSON.stringify(data));
    } catch {
      return data;
    }
  };

  const parseAttendeeEmails = (value: string) => {
    if (!value) return [];
    const rawList = value
      .split(/[,;]/)
      .map((item) => normalizeEmail(item))
      .filter(Boolean);
    return Array.from(new Set(rawList));
  };

  const toBase64 = (value: string) => {
    try {
      return btoa(unescape(encodeURIComponent(value)));
    } catch {
      return btoa(value);
    }
  };

  const formatInviteDateRange = (start: Date, end: Date, allDay = false, timezone = '') => {
    if (!(start instanceof Date) || Number.isNaN(start.getTime())) return '';
    if (allDay) {
      const day = (date: Date) =>
        date.toLocaleDateString(i18n.getFormattingLocale(), {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        });
      return end > start ? `${day(start)} - ${day(end)}` : day(start);
    }
    const format = (date: Date) =>
      date.toLocaleString(i18n.getFormattingLocale(), {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        // The zone the event is in, by name: the reader may be in another
        timeZone: ianaZone(timezone) || undefined,
        timeZoneName: 'short',
      });
    if (!(end instanceof Date) || Number.isNaN(end.getTime())) return format(start);
    return `${format(start)} - ${format(end)}`;
  };

  const buildInviteMessage = (eventDetails: {
    title?: string;
    start: Date;
    end: Date;
    allDay?: boolean;
    timezone?: string;
    location?: string;
    url?: string;
    description?: string;
    organizer?: string;
  }) => {
    const { title, start, end, allDay, timezone, location, url, description, organizer } =
      eventDetails;
    const dateRange = formatInviteDateRange(start, end, allDay, timezone);
    const safeDescription = (description || '').trim();
    const inviteText = (key: string) => i18n.t(`ui.late2.calendar.invite.${key}`);
    const eventTitle = title || i18n.t('ui.calendar.defaultEventTitle');
    const textLines = [
      `${inviteText('invitedTo')} ${eventTitle}`,
      '',
      `${inviteText('when')} ${dateRange}`,
    ];
    if (location) textLines.push(`${inviteText('where')} ${location}`);
    if (url) textLines.push(`URL: ${url}`);
    if (organizer) textLines.push(`${inviteText('organizer')} ${organizer}`);
    if (safeDescription) {
      textLines.push('', inviteText('notes'), safeDescription);
    }
    textLines.push('', inviteText('attachmentNote'));

    const htmlLines = [
      `<p>${escapeHtml(inviteText('invitedTo'))} <strong>${escapeHtml(eventTitle)}</strong></p>`,
      `<p><strong>${escapeHtml(inviteText('when'))}</strong> ${escapeHtml(dateRange)}</p>`,
    ];
    if (location)
      htmlLines.push(
        `<p><strong>${escapeHtml(inviteText('where'))}</strong> ${escapeHtml(location)}</p>`,
      );
    if (url) htmlLines.push(`<p><strong>URL:</strong> ${escapeHtml(url)}</p>`);
    if (organizer)
      htmlLines.push(
        `<p><strong>${escapeHtml(inviteText('organizer'))}</strong> ${escapeHtml(organizer)}</p>`,
      );
    if (safeDescription) {
      const notes = escapeHtml(safeDescription).replace(/\r?\n/g, '<br>');
      htmlLines.push(`<p><strong>${escapeHtml(inviteText('notes'))}</strong><br>${notes}</p>`);
    }
    htmlLines.push(`<p>${escapeHtml(inviteText('attachmentNote'))}</p>`);

    return {
      text: textLines.join('\n'),
      html: htmlLines.join(''),
    };
  };

  const focusTitleInput = () => {
    setTimeout(() => {
      const input = document.getElementById('event-title') as HTMLInputElement | null;
      input?.focus();
    }, 50);
  };

  const announceModal = (message: string) => {
    modalAnnouncement = message;
    setTimeout(() => {
      if (modalAnnouncement === message) modalAnnouncement = '';
    }, 1000);
  };

  const getFocusableElements = (container: HTMLElement | null) => {
    if (!container) return [];
    const focusables = container.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    return Array.from(focusables).filter(
      (el) =>
        !el.hasAttribute('aria-hidden') &&
        ((el as HTMLElement).offsetParent !== null || el === document.activeElement),
    );
  };

  const trapFocus = (event: KeyboardEvent, container: HTMLElement | null) => {
    if (event.key !== 'Tab') return;
    const focusables = getFocusableElements(container);
    if (focusables.length === 0) return;
    const first = focusables[0] as HTMLElement;
    const last = focusables[focusables.length - 1] as HTMLElement;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  // parseNaturalLanguage lives in src/utils/calendar-nlp.ts (unit-tested). It
  // only treats a number as a time when it carries a meridiem or a colon, so
  // titles starting with digits (years, counts, "1 on 1") aren't eaten.

  const applyParsedTitle = () => {
    if (!newEvent.title) return false;

    const parsed = parseNaturalLanguage(newEvent.title);
    if (!parsed) return false;

    const nextEvent = { ...newEvent };
    let updated = false;
    const parsedTitle = (parsed.title || '').trim();

    if (parsedTitle && parsedTitle !== newEvent.title) {
      nextEvent.title = parsedTitle;
      updated = true;
    }
    if (parsed.date && parsed.date !== newEvent.date) {
      applyStartDateChange(nextEvent, parsed.date);
      updated = true;
    }
    // A new task has no date or time until one is given
    if (nextEvent.componentType === 'VTODO' && (parsed.date || parsed.startTime)) {
      nextEvent.hasDate = true;
      if (parsed.startTime) nextEvent.hasTime = true;
      updated = true;
    }
    if (parsed.startTime) {
      nextEvent.startTime = parsed.startTime;
      nextEvent.startMeridiem = parsed.startMeridiem || nextEvent.startMeridiem;
      updated = true;
    }
    if (parsed.endTime) {
      nextEvent.endTime = parsed.endTime;
      nextEvent.endMeridiem = parsed.endMeridiem || nextEvent.endMeridiem;
      updated = true;
    }

    if (parsed.startTime && !parsed.endTime) {
      const startMeridiem = parsed.startMeridiem || nextEvent.startMeridiem;
      const newEnd = addMinutesToTime(parsed.startTime, startMeridiem, lastDurationMinutes || 60);
      nextEvent.endTime = newEnd.time;
      nextEvent.endMeridiem = newEnd.meridiem;
      updated = true;
    }

    if (parsed.startTime && parsed.endTime) {
      const startMeridiem = parsed.startMeridiem || nextEvent.startMeridiem;
      const endMeridiem = parsed.endMeridiem || nextEvent.endMeridiem;
      lastDurationMinutes = getDurationMinutes(
        parsed.startTime,
        startMeridiem,
        parsed.endTime,
        endMeridiem,
      );
    }
    if ((parsed.date || parsed.startTime) && !nextEvent.allDay) {
      syncEndDate(nextEvent, lastDurationMinutes || 60);
    }

    if (updated) {
      newEvent = nextEvent;
      modalDirty = true;
      if (titleError && newEvent.title?.trim()) titleError = '';
    }

    return updated;
  };

  const generateICalEvent = (
    event: {
      summary?: string;
      description?: string;
      location?: string;
      start?: string;
      end?: string;
      uid?: string;
      reminder?: number;
      url?: string;
      attendees?: string;
      timezone?: string;
      recurrence?: RecurrenceSpec;
      // All-day events are emitted as RFC 5545 VALUE=DATE (date-only, no TZID).
      allDay?: boolean;
      // Pre-computed iCal value to emit verbatim. For timed events this is the
      // literal wall-clock 'YYYYMMDDTHHMMSS' (device-tz independent); for all-day
      // it is the date 'YYYYMMDD'. Falls back to ISO conversion when omitted.
      startValue?: string;
      endValue?: string;
    },
    options: {
      method?: string;
      organizer?: string;
      attendeeEmails?: string[] | null;
      rsvp?: boolean;
    } = {},
  ) => {
    const {
      summary,
      description,
      location,
      start,
      end,
      uid,
      reminder,
      url,
      attendees,
      timezone,
      recurrence,
    } = event;
    const {
      method = 'PUBLISH',
      organizer = '',
      attendeeEmails = null,
      rsvp = false,
    } = options || {};
    const formatICalDate = (d: string | undefined) => {
      if (!d) return '';
      const date = new Date(d);
      return date.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
    };
    const dtstamp = formatICalDate(new Date().toISOString());
    const escape = (val: string) =>
      (val || '')
        .replace(/\\/g, '\\\\')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,')
        .replace(/\n/g, '\\n');
    // When a timezone is set, emit the wall-clock as DTSTART;TZID=<tz>:...
    // (no Z). This preserves the creator's intent — "3pm in NY" stays at
    // "3pm in NY" across DST and on devices in other zones. Falling back
    // to bare UTC zulu loses that wall-clock anchor and is the cause of
    // the cross-device time-drift bug.
    const allDay = Boolean(event.allDay);
    // A TZID is only usable with a VTIMEZONE we could actually build. If the
    // zone does not resolve, fall back to UTC instants from the ISO values
    // rather than emitting a TZID that parsers would read as floating/UTC.
    const tzLines =
      !allDay && Boolean(timezone) && timezone !== 'UTC' ? buildVTimezone(timezone as string) : [];
    const useTzid = tzLines.length > 0;
    const tzParam = useTzid ? tzidParam(timezone as string) : '';
    let dtstartLine: string;
    let dtendLine: string;
    // DTSTART's date or wall-clock time as written, for the rule's weekday.
    let startLiteral: string | undefined;
    if (allDay && event.startValue && event.endValue) {
      startLiteral = event.startValue;
      // RFC 5545 §3.8.2.4/§3.8.2.2: all-day events use date-only values and an
      // *exclusive* DTEND (the day after the last day). No TZID/VTIMEZONE.
      dtstartLine = `DTSTART;VALUE=DATE:${event.startValue}`;
      dtendLine = `DTEND;VALUE=DATE:${event.endValue}`;
    } else {
      // Timed. Prefer the literal wall-clock the caller computed straight from
      // the typed components — that is independent of the device zone, so the
      // time the user entered round-trips intact. Fall back to converting the
      // ISO instant for legacy callers that only pass start/end.
      const dtstart = useTzid
        ? event.startValue || formatICalLocal(start, timezone as string)
        : formatICalDate(start);
      const dtend = useTzid
        ? event.endValue || formatICalLocal(end, timezone as string)
        : formatICalDate(end);
      dtstartLine = `DTSTART${tzParam}:${dtstart}`;
      dtendLine = `DTEND${tzParam}:${dtend}`;
      if (useTzid) startLiteral = dtstart;
    }
    const eventUid = uid || `${Date.now()}@forwardemail.net`;
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Forward Email//Webmail//EN',
      'CALSCALE:GREGORIAN',
      `METHOD:${method}`,
    ];
    // RFC 5545 §3.6.5: any referenced TZID must be defined by a VTIMEZONE
    // component in the same calendar. Without this, strict CalDAV clients
    // (Apple, DAVx5) treat the TZID as opaque or fall back to UTC.
    if (useTzid) lines.push(...tzLines);

    lines.push(
      'BEGIN:VEVENT',
      `UID:${eventUid}`,
      `DTSTAMP:${dtstamp}`,
      dtstartLine,
      dtendLine,
      `SUMMARY:${escape(summary || i18n.t('ui.late2.calendar.untitledEvent'))}`,
    );
    if (description) lines.push(`DESCRIPTION:${escape(description)}`);
    if (location) lines.push(`LOCATION:${escape(location)}`);
    // (a URI, which unlike text has nothing escaped in it)
    if (url) lines.push(`URL:${url.replace(/[\r\n]+/g, '')}`);
    // Emit RRULE when the user picked a recurrence. buildRrule returns
    // '' for mode==='none' and the rawRrule verbatim for mode==='custom'
    // so unrecognized rules round-trip unchanged.
    if (recurrence && recurrence.mode !== 'none') {
      // An event kept in UTC ends, and falls on its weekday, in UTC, not
      // in the zone of the device it was saved on.
      const ruleZone = useTzid ? (timezone as string) : !allDay && timezone === 'UTC' ? 'UTC' : '';
      const rruleLine = buildRrule(recurrence, start ? new Date(start) : null, {
        allDay,
        timezone: ruleZone || undefined,
        startValue: startLiteral,
      });
      if (rruleLine) lines.push(rruleLine);
    }
    if (organizer) lines.push(`ORGANIZER;CN=${escape(organizer)}:mailto:${organizer}`);
    const attendeeList = attendeeEmails?.length
      ? attendeeEmails
      : attendees
        ? attendees
            .split(/[,;]/)
            .map((e) => e.trim())
            .filter(Boolean)
        : [];
    if (attendeeList.length) {
      attendeeList.forEach((email) => {
        const rsvpParams = rsvp ? ';ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE' : '';
        lines.push(`ATTENDEE;CN=${email}${rsvpParams}:mailto:${email}`);
      });
    }
    if (reminder && reminder > 0) {
      lines.push(
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${escape(summary || i18n.t('ui.late2.calendar.eventReminder'))}`,
        `TRIGGER:-PT${reminder}M`,
        'END:VALARM',
      );
    }
    lines.push('END:VEVENT', 'END:VCALENDAR');
    return lines.join('\r\n');
  };

  const generateICalTodo = (
    task: {
      summary?: string;
      description?: string;
      location?: string;
      start?: string;
      due?: string;
      uid?: string;
      url?: string;
      timezone?: string;
      status?: string;
      completedAt?: string;
      percentComplete?: number;
      reminder?: number;
      // Literal iCal wall-clock 'YYYYMMDDTHHMMSS' for DTSTART/DUE, computed from
      // the typed components (device-tz independent). Falls back to converting
      // the start/due ISO instant when omitted.
      startValue?: string;
      dueValue?: string;
    },
    options: { method?: string } = {},
  ) => {
    const {
      summary,
      description,
      location,
      start,
      due,
      uid,
      url,
      timezone,
      status,
      completedAt,
      percentComplete,
      reminder,
    } = task;
    const { method = 'PUBLISH' } = options;
    const formatICalDate = (d: string | undefined) => {
      if (!d) return '';
      const date = new Date(d);
      return Number.isFinite(date.getTime())
        ? date.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
        : '';
    };
    const escape = (val: string) =>
      (val || '')
        .replace(/\\/g, '\\\\')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,')
        .replace(/\n/g, '\\n');
    const todoUid = uid || `${Date.now()}@forwardemail.net`;
    // See generateICalEvent for the TZID rationale — same wall-clock anchor
    // applies to VTODO DTSTART/DUE.
    const tzLines =
      Boolean(timezone) && timezone !== 'UTC' ? buildVTimezone(timezone as string) : [];
    const useTzid = tzLines.length > 0;
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Forward Email//Webmail//EN',
      'CALSCALE:GREGORIAN',
      `METHOD:${method}`,
    ];
    if (useTzid) lines.push(...tzLines);

    lines.push(
      'BEGIN:VTODO',
      `UID:${todoUid}`,
      `DTSTAMP:${formatICalDate(new Date().toISOString())}`,
      `SUMMARY:${escape(summary || i18n.t('ui.late2.calendar.untitledTask'))}`,
    );
    const tzParam = useTzid ? tzidParam(timezone as string) : '';
    // Prefer the literal wall-clock from the typed components so the time the
    // user entered round-trips intact regardless of the device zone.
    const dtstart = useTzid
      ? task.startValue || formatICalLocal(start, timezone as string)
      : formatICalDate(start);
    const dueDate = useTzid
      ? task.dueValue || formatICalLocal(due, timezone as string)
      : formatICalDate(due);
    const completed = formatICalDate(completedAt);
    if (dtstart) lines.push(`DTSTART${tzParam}:${dtstart}`);
    if (dueDate) lines.push(`DUE${tzParam}:${dueDate}`);
    if (description) lines.push(`DESCRIPTION:${escape(description)}`);
    if (location) lines.push(`LOCATION:${escape(location)}`);
    // (a URI, which unlike text has nothing escaped in it)
    if (url) lines.push(`URL:${url.replace(/[\r\n]+/g, '')}`);
    if (status) lines.push(`STATUS:${escape(status.toUpperCase())}`);
    if (typeof percentComplete === 'number' && Number.isFinite(percentComplete)) {
      lines.push(`PERCENT-COMPLETE:${Math.max(0, Math.min(100, Math.round(percentComplete)))}`);
    }
    if (completed) lines.push(`COMPLETED:${completed}`);
    // VALARM for VTODO. Trigger is relative; backend's normalizeVAlarm
    // keeps it that way so future DUE changes auto-shift the alarm.
    // RELATED=END anchors the offset to DUE (vs DTSTART) per RFC 5545.
    if (typeof reminder === 'number' && reminder > 0 && Number.isFinite(reminder)) {
      const minutes = Math.max(1, Math.round(reminder));
      lines.push(
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${escape(summary || i18n.t('ui.late2.calendar.taskReminder'))}`,
        dueDate ? `TRIGGER;RELATED=END:-PT${minutes}M` : `TRIGGER:-PT${minutes}M`,
        'END:VALARM',
      );
    }
    lines.push('END:VTODO', 'END:VCALENDAR');
    return lines.join('\r\n');
  };

  // Parse the first VALARM TRIGGER from a VTODO/VEVENT ICS into
  // minutes-before-anchor. Handles the durations we emit
  // (-PT{N}M / -PT{N}H / -P{N}D / -P{N}DT{H}H{M}M). Backend normalizes
  // absolute triggers to relative durations, so this round-trips losslessly.
  const parseTaskReminderMinutes = (ical: unknown, kind: 'VTODO' | 'VEVENT' = 'VTODO'): number => {
    if (typeof ical !== 'string' || !ical) return 0;
    const re =
      kind === 'VEVENT' ? /BEGIN:VEVENT[\s\S]*?END:VEVENT/ : /BEGIN:VTODO[\s\S]*?END:VTODO/;
    const compMatch = ical.match(re);
    if (!compMatch) return 0;
    const triggerMatch = compMatch[0].match(/TRIGGER[^:\r\n]*:(-?P[^\r\n]+)/i);
    if (!triggerMatch) return 0;
    const dur = triggerMatch[1].toUpperCase();
    const negative = dur.startsWith('-');
    const body = dur.replace(/^[-+]?P/, '');
    const dayMatch = body.match(/(\d+)D/);
    const hourMatch = body.match(/(\d+)H/);
    const minMatch = body.match(/(\d+)M/);
    const total =
      (dayMatch ? Number(dayMatch[1]) * 1440 : 0) +
      (hourMatch ? Number(hourMatch[1]) * 60 : 0) +
      (minMatch ? Number(minMatch[1]) : 0);
    return negative ? total : 0;
  };

  // The file is the event as the server holds it, so a repeating event keeps
  // its rule and its changed or skipped days, and an all-day one stays all
  // day. One occurrence exports its whole series. Only an event with nothing
  // stored is written out again from what the list knows.
  const exportEventAsICS = async (event: Record<string, unknown> | undefined) => {
    if (!event) return;
    const seriesId = String(event.id || '').split('::')[0];
    const series = (allEvents || []).find((ev) =>
      isCalendarItem(ev, seriesId, calendarIdOf(event)),
    ) as Record<string, unknown> | undefined;
    const stored = storedIcalOf(series) || storedIcalOf(event);
    const icalContent = stored
      ? withoutMethod(stored)
      : isTaskEvent(event)
        ? generateICalTodo({
            summary: event.title as string,
            description: (event.description as string) || '',
            location: (event.location as string) || '',
            url: (event.url as string) || '',
            timezone: (event.timezone as string) || getDefaultTimezone(),
            start: event.start as string,
            due: (event.end as string) || (event.start as string),
            uid: event.id as string,
            status: (event.status as string) || '',
            completedAt: (event.completedAt as string) || '',
            percentComplete: Number(event.percentComplete) || 0,
          })
        : generateICalEvent({
            summary: event.title as string,
            description: (event.description as string) || '',
            location: (event.location as string) || '',
            url: (event.url as string) || '',
            timezone: (event.timezone as string) || getDefaultTimezone(),
            attendees: (event.attendees as string) || '',
            start: event.start as string,
            end: event.end as string,
            uid: event.id as string,
            reminder: Number(event.notify) || 0,
          });
    const filename = `${((event.title as string) || 'event').replace(/[^a-z0-9]/gi, '_')}.ics`;
    const saved = await downloadFile(icalContent, filename, 'text/calendar;charset=utf-8');
    if (!saved) {
      if (saved === false)
        toasts?.show?.(i18n.t('ui.messages.mailService.saveFailed', { filename }), 'error');
      return;
    }
    toasts?.show?.(
      isTaskEvent(event)
        ? i18n.t('ui.calendar.toasts.taskExported')
        : i18n.t('ui.calendar.toasts.eventExported'),
      'success',
    );
  };

  const queueEventInvites = async ({
    title,
    start,
    end,
    startValue,
    endValue,
    allDay,
    recurrence,
    description,
    location,
    url,
    timezone,
    attendees,
    uid,
  }: {
    title?: string;
    start: Date;
    end: Date;
    startValue?: string;
    endValue?: string;
    allDay?: boolean;
    recurrence?: RecurrenceSpec;
    description?: string;
    location?: string;
    url?: string;
    timezone?: string;
    attendees?: string;
    uid?: string;
  }) => {
    const attendeeEmails = parseAttendeeEmails(attendees || '');
    if (!attendeeEmails.length) return { queued: 0 };
    const organizer = getActiveFromAddress();
    if (!organizer) return { queued: 0 };

    const inviteTitle = title || i18n.t('ui.calendar.defaultEventTitle');
    const inviteUid = uid || `${Date.now()}@forwardemail.net`;
    const { text, html } = buildInviteMessage({
      title: inviteTitle,
      start,
      end,
      allDay,
      timezone,
      location,
      url,
      description,
      organizer,
    });
    const filename = inviteTitle.replace(/[^a-z0-9]/gi, '_') || 'event';

    await Promise.all(
      attendeeEmails.map(async (email) => {
        const icalContent = generateICalEvent(
          {
            summary: inviteTitle,
            description: description || '',
            location: location || '',
            url: url || '',
            timezone: timezone || getDefaultTimezone(),
            attendees: '',
            start: start?.toISOString?.() || '',
            end: end?.toISOString?.() || '',
            startValue,
            endValue,
            allDay,
            recurrence,
            uid: inviteUid,
          },
          {
            method: 'REQUEST',
            organizer,
            attendeeEmails: [email],
            rsvp: true,
          },
        );
        const payload = {
          from: organizer,
          to: [email],
          subject: i18n.t('ui.late2.calendar.invite.subject', { title: inviteTitle }),
          text,
          html,
          attachments: [
            {
              filename: `${filename}.ics`,
              contentType: 'text/calendar; method=REQUEST; charset=UTF-8',
              content: toBase64(icalContent),
              encoding: 'base64',
            },
          ],
          has_attachment: true,
          save_sent: true,
        };
        await queueEmail(payload);
      }),
    );

    return { queued: attendeeEmails.length };
  };

  const duplicateEvent = () => {
    const {
      title,
      date,
      startTime,
      startMeridiem,
      endTime,
      endMeridiem,
      description,
      location,
      url,
      timezone,
      attendees,
      notify,
      allDay,
      componentType,
      hasDate,
      hasTime,
    } = editEvent;
    lastDurationMinutes = getDurationMinutes(startTime, startMeridiem, endTime, endMeridiem);
    // The End date of a repeating event is when the series ends
    const repeats = !['none', 'custom'].includes(editEvent.recurrence.mode);
    const endDate = !repeats
      ? editEvent.endDate || date
      : allDay
        ? date
        : endDateAfter(date, startTime, startMeridiem, lastDurationMinutes);
    newEvent = {
      calendarId: editEvent.calendarId || resolveActiveCalendarId(),
      title: i18n.t('ui.late2.calendar.copyTitle', { title }),
      date,
      endDate,
      startTime,
      startMeridiem,
      endTime,
      endMeridiem,
      allDay,
      description,
      location,
      url,
      // The copied times are this device's (see editDeviceClock)
      timezone: editDeviceClock(editEvent) ? getDefaultTimezone() : timezone,
      attendees,
      notify,
      componentType: componentType === 'VTODO' ? 'VTODO' : 'VEVENT',
      hasDate,
      hasTime,
      // Don't carry recurrence forward on duplicate — copying a
      // recurring event into a non-recurring one is the safer default;
      // user can re-pick recurrence in the new event modal.
      recurrence: { ...DEFAULT_RECURRENCE },
      _editingRawDescription: false,
    };
    editEventModal = false;
    newEventModal = true;
    optionalFieldsExpanded = false;
    titleError = '';
    announceModal(
      componentType === 'VTODO'
        ? i18n.t('ui.calendar.a11y.newTaskDialog')
        : i18n.t('ui.calendar.a11y.newEventDialog'),
    );
    focusTitleInput();
  };

  const importICS = async (eventOrFiles: Event | File[]) => {
    let file: File | undefined;
    let target: HTMLInputElement | null = null;
    if (Array.isArray(eventOrFiles)) {
      file = eventOrFiles[0];
    } else {
      target = eventOrFiles.target as HTMLInputElement;
      file = target?.files?.[0];
    }
    if (!file) return;

    const maxSize = 5 * 1024 * 1024;
    if (file.size > maxSize) {
      toasts?.show?.(i18n.t('ui.calendar.toasts.fileTooLarge'), 'error');
      if (target) target.value = '';
      return;
    }

    try {
      const content = await file.text();
      const eventBlocks = content.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/gi) || [];

      let imported = 0;
      let updated = 0;
      let failed = 0;
      const calendar = activeCalendar();
      if (!calendar) {
        toasts?.show?.(i18n.t('ui.calendar.toasts.noCalendarSelected'), 'error');
        return;
      }
      const calendarId = getCalendarId(calendar);
      if (!eventBlocks.length) {
        toasts?.show?.(i18n.t('ui.calendar.toasts.noEventsInFile'), 'error');
        return;
      }
      const calendarShell = content.replace(/BEGIN:VEVENT[\s\S]*?END:VEVENT\r?\n?/gi, '');
      const endIndex = calendarShell.search(/END:VCALENDAR/i);
      const hasCalendarShell = /BEGIN:VCALENDAR/i.test(calendarShell) && endIndex !== -1;
      const calendarPrefix = hasCalendarShell ? calendarShell.slice(0, endIndex) : '';
      const calendarSuffix = hasCalendarShell ? calendarShell.slice(endIndex) : '';
      // A series and its changed dates are one event: they share a UID and go
      // to the server together.
      const blocksByUid = new Map<string, string[]>();
      eventBlocks.forEach((block, index) => {
        const uid = icalUid(block) || `no-uid-${index}`;
        blocksByUid.set(uid, [...(blocksByUid.get(uid) || []), block]);
      });
      const useRawContent =
        blocksByUid.size === 1 &&
        /BEGIN:VCALENDAR/i.test(content) &&
        /END:VCALENDAR/i.test(content);
      const buildIcalPayload = (eventBlock: string) => {
        if (useRawContent) return content;
        if (hasCalendarShell) return `${calendarPrefix}${eventBlock}\r\n${calendarSuffix}`;
        return [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'PRODID:-//Forward Email//Webmail//EN',
          'CALSCALE:GREGORIAN',
          'METHOD:PUBLISH',
          eventBlock,
          'END:VCALENDAR',
        ].join('\r\n');
      };
      // What this calendar already has, by UID. Asked for when the events on
      // screen are another calendar's.
      const requestId = loadRequestId;
      const loaded =
        eventsScope === 'all' ||
        (eventsScope === 'calendar' && eventsScopeCalendarId === String(calendarId));
      const held = loaded
        ? allEvents
        : mapCalendarEvents(
            (await loadEventsList(requestId, String(calendarId))) || [],
            String(calendarId),
          );
      if (requestId !== loadRequestId) return;
      const idsByUid = new Map<string, string>();
      for (const ev of held as Record<string, unknown>[]) {
        const uid = fetchedUid(ev);
        if (uid && ev.calendarId === calendarId) idsByUid.set(uid, String(ev.id));
      }
      for (const [uid, blocks] of blocksByUid) {
        const existingId = idsByUid.get(uid);
        const icalPayload = buildIcalPayload(blocks.join('\r\n'));
        try {
          if (!existingId) {
            await calendarBackend().createEvent(String(calendarId), icalPayload);
            imported++;
          } else if (blocks.every((block) => /^RECURRENCE-ID[;:]/im.test(block))) {
            // Only changed dates: written over the event, they would
            // replace the series they belong to.
            failed++;
          } else {
            await calendarBackend().updateEvent(existingId, String(calendarId), icalPayload);
            updated++;
          }
        } catch (err) {
          failed++;
          console.error('Failed to import event:', err);
        }
      }

      if (imported + updated > 0) {
        await loadEventsForSelection(true);
      }

      const msg =
        failed > 0 && imported + updated > 0
          ? i18n.t('ui.calendar.toasts.importedSome', { count: imported + updated, failed })
          : imported > 0 && updated > 0
            ? i18n.t('ui.calendar.toasts.importedAndUpdated', { imported, updated })
            : imported > 0
              ? imported > 1
                ? i18n.t('ui.calendar.toasts.importedMany', { count: imported })
                : i18n.t('ui.calendar.toasts.importedOne', { count: imported })
              : updated > 0
                ? updated > 1
                  ? i18n.t('ui.calendar.toasts.updatedMany', { count: updated })
                  : i18n.t('ui.calendar.toasts.updatedOne', { count: updated })
                : i18n.t('ui.calendar.toasts.noEventsImported');
      toasts?.show?.(msg, failed === 0 ? 'success' : imported + updated > 0 ? 'warning' : 'error');
    } catch (err) {
      toasts?.show?.(
        i18n.t('ui.calendar.toasts.importFailed', {
          error: (err as Error)?.message || i18n.t('ui.calendar.errors.unknown'),
        }),
        'error',
      );
    } finally {
      if (target) target.value = '';
    }
  };

  const setError = (msg: string) => {
    error = msg || '';
    if (msg) {
      setTimeout(() => {
        error = '';
      }, 5000);
    }
  };

  const setSuccess = (msg: string) => {
    if (msg) toasts?.show?.(msg, 'success');
  };

  const getNoCalendarMessage = () =>
    calendars.length > 0
      ? i18n.t('ui.calendar.errors.selectCalendarFirst')
      : i18n.t('ui.calendar.errors.createCalendarFirst');

  const ensureEventCalendarSelected = () => {
    const calendar = activeCalendar();
    if (calendar) return calendar;
    const message = getNoCalendarMessage();
    newEventModal = false;
    modalDirty = false;
    titleError = '';
    setError(message);
    toasts?.show?.(message, 'error');
    return null;
  };

  const resetCalendarState = () => {
    loadRequestId += 1;
    // Optimistic changes belong to the account they were made in. Left in
    // place, a pending create would be appended to the next account's list.
    // Clearing also tells their in-flight writes (which check that they still
    // own their entry) not to roll back or swap ids in the new account's view.
    pendingEventMutations.clear();
    calendars = [];
    selectedCalendarIds = [];
    activeCalendarId = '';
    events = [];
    allEvents = [];
    eventsScope = 'none';
    eventsScopeCalendarId = '';
    calendarInstance = null;
    lastEventSignature = null;
    calendarCreated = false;
    calendarsLoaded = false;
    loading = false;
    error = '';
    newEventModal = false;
    editEventModal = false;
    showDeleteConfirm = false;
    optionalFieldsExpanded = false;
    filterMenuOpen = false;
    modalDirty = false;
    savingEvent = false;
    titleError = '';
    modalAnnouncement = '';
  };

  const uniqueIds = (list: string[]) => Array.from(new Set((list || []).filter(Boolean)));

  const getCalendarById = (id: string) => calendars.find((c) => getCalendarId(c) === id);

  // A calendar the server lets this account read and not change: one
  // someone shared to look at, or a subscribed one (CalDAV accounts).
  const isReadOnlyCalendar = (cal: unknown) =>
    (cal as Record<string, unknown> | null)?.read_only === true;

  // What a calendar takes, where the server says: iCloud keeps tasks in
  // calendars of their own that refuse events (and the other way round).
  const calendarTakes = (cal: unknown, componentType: string) => {
    const list = (cal as Record<string, unknown> | null)?.components;
    return !Array.isArray(list) || !list.length || list.includes(componentType);
  };
  const cannotTake = (cal: unknown, componentType: string) =>
    isReadOnlyCalendar(cal) || !calendarTakes(cal, componentType);
  const calendarNote = (cal: unknown, componentType: string) =>
    isReadOnlyCalendar(cal)
      ? i18n.t('ui.calendar.calendarNote.readOnly')
      : calendarTakes(cal, componentType)
        ? ''
        : componentType === 'VTODO'
          ? i18n.t('ui.calendar.calendarNote.eventsOnly')
          : i18n.t('ui.calendar.calendarNote.tasksOnly');

  // Where a new event (or task) goes. Not a calendar that cannot take one,
  // while there is another that can.
  const resolveActiveCalendarId = (componentType = 'VEVENT') => {
    const wanted = activeCalendarId || selectedCalendarIds[0] || getCalendarId(calendars[0]) || '';
    if (!cannotTake(getCalendarById(wanted), componentType)) return wanted;
    const writable = calendars.find((cal) => !cannotTake(cal, componentType));
    return (writable && getCalendarId(writable)) || wanted;
  };

  const activeCalendar = () => getCalendarById(resolveActiveCalendarId());

  const parseCalendarPrefs = (
    value: unknown,
  ): { selectedIds: string[]; activeId: string; knownIds: string[] } | null => {
    if (!value) return null;
    if (typeof value === 'string') {
      try {
        return parseCalendarPrefs(JSON.parse(value));
      } catch {
        return null;
      }
    }
    if (typeof value !== 'object') return null;
    const v = value as Record<string, unknown>;
    const selectedIds = Array.isArray(v.selectedIds)
      ? (v.selectedIds as string[]).filter(Boolean)
      : Array.isArray(v.selectedCalendarIds)
        ? (v.selectedCalendarIds as string[]).filter(Boolean)
        : v.selectedCalendarId
          ? [v.selectedCalendarId as string]
          : [];
    const activeId =
      typeof v.activeId === 'string'
        ? v.activeId
        : typeof v.selectedCalendarId === 'string'
          ? v.selectedCalendarId
          : '';
    const knownIds = Array.isArray(v.knownIds) ? (v.knownIds as string[]).filter(Boolean) : [];
    return { selectedIds, activeId, knownIds };
  };

  const readCalendarPrefs = async (accountKey: string) => {
    const key = getCalendarPrefsKey(accountKey);
    const localPrefs = parseCalendarPrefs(Local.get(key));
    if (localPrefs) return localPrefs;
    try {
      const record = await db.meta.get(key);
      return parseCalendarPrefs(record?.value);
    } catch {
      return null;
    }
  };

  const persistCalendarPrefs = async (accountKey: string, selectedIds: string[]) => {
    const key = getCalendarPrefsKey(accountKey);
    const payload = {
      selectedIds: uniqueIds(selectedIds),
      // Persist the seen-set too, with the current selection as a floor so we
      // never lose track of which calendars already existed.
      knownIds: uniqueIds([...knownCalendarIds, ...selectedIds]),
    };
    try {
      Local.set(key, JSON.stringify(payload));
    } catch {
      // ignore local storage failures
    }
    try {
      await db.meta.put({ key, value: payload, updatedAt: Date.now() });
    } catch {
      // ignore meta persistence failures
    }
  };

  const reconcileCalendarSelection = (
    list: unknown[],
    prefs: { selectedIds: string[]; activeId: string } | null,
  ) => {
    const listIds = uniqueIds((list || []).map(getCalendarId) as string[]);
    const listSet = new Set(listIds);
    const knownSet = new Set(knownCalendarIds);
    // Keep the user's prior selection (dropping calendars that no longer
    // exist) and additionally default any calendar we've never seen before to
    // visible. A calendar created elsewhere (another CalDAV client, the web)
    // should show up without the user hunting for it; only calendars they
    // explicitly deselected — seen before, but not selected — stay hidden.
    const prevSelected = (prefs?.selectedIds || []).filter((id) => listSet.has(id));
    const newlySeen = listIds.filter((id) => !knownSet.has(id));
    let selectedIds = uniqueIds([...prevSelected, ...newlySeen]);
    if (!selectedIds.length && listIds.length) selectedIds = listIds;
    // Record everything currently on the server so the next reconcile can tell
    // new calendars apart from deselected ones.
    knownCalendarIds = uniqueIds([...knownCalendarIds, ...listIds]);
    // Always default to the "Calendar" calendar (not Tasks or other custom calendars)
    const defaultId = selectedIds.find((id) => {
      const cal = list.find((c) => getCalendarId(c) === id);
      // Compare the raw name, not the translated label.
      const raw = cal
        ? String(
            (cal as Record<string, unknown>)?.name ||
              (cal as Record<string, unknown>)?.displayName ||
              '',
          )
        : null;
      return raw !== null && (!raw || raw === 'Calendar' || raw === 'DEFAULT_CALENDAR_NAME');
    });
    const activeId = defaultId || selectedIds[0] || '';
    if (activeId && !selectedIds.includes(activeId))
      selectedIds = uniqueIds([...selectedIds, activeId]);
    selectedCalendarIds = selectedIds;
    activeCalendarId = activeId;
    return { selectedIds, activeId };
  };

  const isDesktopViewport = () => typeof window !== 'undefined' && window.innerWidth > 900;

  // Schedule-X flips into its small layout when the calendar element is
  // narrower than 700px and only offers views flagged for small screens
  // there (Day and Month agenda). Week and Month grid are hidden on phones,
  // so a phone default of Week used to be silently replaced by Day.
  const SCHEDULE_X_SMALL_BREAKPOINT = 700;
  const isPhoneViewport = () =>
    typeof window !== 'undefined' && window.innerWidth < SCHEDULE_X_SMALL_BREAKPOINT;

  const resolveDefaultView = () => {
    const view = isPhoneViewport()
      ? viewMonthAgenda
      : isDesktopViewport()
        ? viewMonthGrid
        : viewWeek;
    return (view as { name?: string })?.name || view;
  };

  const toDate = (input: unknown): Date | null => {
    if (!input) return null;
    if (input instanceof Date) return input;
    if (typeof input === 'object') {
      const o = input as Record<string, unknown>;
      const year = o?.year as number;
      const month = o?.month as number;
      const day = o?.day as number;
      if ([year, month, day].every((val) => Number.isFinite(val))) {
        return new Date(year, month - 1, day);
      }
    }
    if (typeof input === 'string') {
      // If the string ends with Z or has a timezone offset, parse using native Date
      // which correctly handles UTC/timezone conversion to local time
      if (input.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(input)) {
        const d = new Date(input);
        if (!Number.isNaN(d.getTime())) return d;
      }
      // Date-only strings: parse as local midnight
      const dateOnlyMatch = input.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (dateOnlyMatch) {
        const [, year, month, day] = dateOnlyMatch;
        return new Date(Number(year), Number(month) - 1, Number(day));
      }
      // Date-time strings without timezone: parse components as local time
      const dateTimeMatch = input.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
      if (dateTimeMatch) {
        const [, year, month, day, hour, minute, second = '0'] = dateTimeMatch;
        return new Date(
          Number(year),
          Number(month) - 1,
          Number(day),
          Number(hour),
          Number(minute),
          Number(second),
        );
      }
      const d = new Date(input);
      if (!Number.isNaN(d.getTime())) return d;
    }
    if (typeof input === 'object' && (input as { toString?: () => string })?.toString) {
      const d = new Date((input as { toString: () => string }).toString());
      if (!Number.isNaN(d.getTime())) return d;
    }
    return null;
  };

  // Expansion window for recurring events. Scoped to a generous range
  // around "now" so the user sees recurring instances when scrolling
  // through the next year. View-aware re-expansion (hook into Schedule-X's
  // range change) is a future improvement.
  const RECURRENCE_WINDOW_DAYS_BEFORE = 90;
  const RECURRENCE_WINDOW_DAYS_AFTER = 365;
  // The dates the calendar shows, from Schedule-X's onRangeUpdate. Series
  // are expanded around today, and around these when the user goes further
  // back or ahead, so a series shows for as long as it runs.
  let viewedRange: { start: Date; end: Date } | null = null;
  let expandedWindowKey = '';

  const getRecurrenceWindow = () => {
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const start = new Date(now);
    start.setDate(start.getDate() - RECURRENCE_WINDOW_DAYS_BEFORE);
    const end = new Date(now);
    end.setDate(end.getDate() + RECURRENCE_WINDOW_DAYS_AFTER);
    if (viewedRange && (viewedRange.start < start || viewedRange.end > end)) {
      const viewStart = new Date(viewedRange.start);
      viewStart.setDate(viewStart.getDate() - RECURRENCE_WINDOW_DAYS_BEFORE);
      const viewEnd = new Date(viewedRange.end);
      viewEnd.setDate(viewEnd.getDate() + RECURRENCE_WINDOW_DAYS_BEFORE);
      return { start: viewStart, end: viewEnd };
    }
    return { start, end };
  };

  // Schedule-X ranges look like "2026-10-01 00:00"
  // Week and Day open at the start of the working day, not at 1 AM with the
  // day's events out of sight. Only a grid not scrolled yet is moved.
  const DAY_STARTS_AT_HOUR = 7;
  const scrollToWorkingDay = (tries = 20) => {
    requestAnimationFrame(() => {
      const view = document.querySelector<HTMLElement>('.sx-wrapper .sx__view-container');
      const grid = view?.querySelector<HTMLElement>('.sx__week-grid');
      // (the grid is drawn a moment after the view changes)
      if (!grid?.offsetHeight) {
        if (tries > 0) scrollToWorkingDay(tries - 1);
        return;
      }
      if (!view || view.scrollTop > 0) return;
      view.style.scrollBehavior = 'auto';
      view.scrollTop = (grid.offsetHeight * DAY_STARTS_AT_HOUR) / 24;
      view.style.scrollBehavior = '';
    });
  };

  const handleRangeUpdate = (range: { start: string; end: string }) => {
    scrollToWorkingDay();
    const start = new Date(String(range?.start || '').replace(' ', 'T'));
    const end = new Date(String(range?.end || '').replace(' ', 'T'));
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return;
    viewedRange = { start, end };
    syncScheduleState({ start, end });
    const next = getRecurrenceWindow();
    if (`${next.start.getTime()}:${next.end.getTime()}` === expandedWindowKey) return;
    applySelectedEvents();
  };

  const getScheduleApp = () =>
    (calendarInstance as unknown as { $app?: Record<string, unknown> })?.$app;

  const syncScheduleState = (range?: { start: Date; end: Date }) => {
    if (range) scheduleRange = range;
    const view = getCurrentScheduleXView();
    if (view) scheduleView = view;
    const datePickerState = getScheduleApp()?.datePickerState as
      { selectedDate?: { value?: string } } | undefined;
    const picked = toDate(datePickerState?.selectedDate?.value);
    if (picked) scheduleSelectedDay = picked;
  };

  // The chips name the wide views. On a phone the month is month-agenda,
  // which is still the month chip.
  const scheduleViewChip = $derived(scheduleView === 'month-agenda' ? 'month-grid' : scheduleView);

  const setScheduleView = (view: string) => {
    const app = getScheduleApp();
    const calendarState = app?.calendarState as
      { setView?: (view: string, date: string) => void } | undefined;
    const datePickerState = app?.datePickerState as
      { selectedDate?: { value?: string } } | undefined;
    const date = datePickerState?.selectedDate?.value || toDateKey(scheduleSelectedDay);
    calendarState?.setView?.(view, date);
    scheduleView = view;
  };

  const goToScheduleDate = (date: Date) => {
    const app = getScheduleApp();
    const datePickerState = app?.datePickerState as
      { selectedDate?: { value: string } } | undefined;
    const calendarState = app?.calendarState as { setRange?: (date: string) => void } | undefined;
    const key = toDateKey(date);
    // Same path as the arrows: the date picker's effect moves the range.
    if (datePickerState?.selectedDate) {
      datePickerState.selectedDate.value = key;
    } else {
      calendarState?.setRange?.(key);
    }
    scheduleSelectedDay = date;
  };

  const applySelectedEvents = () => {
    const selectedSet = new Set(effectiveSelectedCalendarIds);
    if (!selectedSet.size) {
      events = [];
      return;
    }
    const filtered = (allEvents || []).filter((ev) => {
      const e = ev as Record<string, unknown>;
      return selectedSet.has(
        (e.calendarId ||
          e.calendar_id ||
          (e.raw as Record<string, unknown>)?.calendar_id) as string,
      );
    });
    // Expand recurring masters into concrete instances before handing
    // them to Schedule-X. Non-recurring events pass through.
    const { start: winStart, end: winEnd } = getRecurrenceWindow();
    expandedWindowKey = `${winStart.getTime()}:${winEnd.getTime()}`;
    events = expandRecurringEvents(filtered as Record<string, unknown>[], winStart, winEnd);
  };

  const hydrateEventsFromCache = async (
    requestId: number,
    accountKey: string,
    selectedIds: string[],
  ) => {
    if (!selectedIds?.length) return;
    if (selectedIds.length > 1) {
      const cached = await db.meta.get(getAllEventsCacheKey(accountKey));
      if (requestId !== loadRequestId) return;
      if (cached?.value) {
        allEvents = cached.value as unknown[];
        eventsScope = 'all';
        eventsScopeCalendarId = '';
        applySelectedEvents();
      }
      return;
    }
    const calendarId = selectedIds[0];
    const cached = await db.meta.get(getEventsCacheKey(accountKey, calendarId));
    if (requestId !== loadRequestId) return;
    if (cached?.value) {
      allEvents = cached.value as unknown[];
      eventsScope = 'calendar';
      eventsScopeCalendarId = calendarId;
      applySelectedEvents();
    }
  };

  // Parse time string and return as ISO string, preserving the intended time
  const normalizeEventTime = (timeValue: unknown): string => {
    if (!timeValue) return '';
    const str = String(timeValue);

    // If it's already an ISO string with Z (UTC), keep it as-is
    if (str.endsWith('Z')) return str;

    // If it has timezone offset like +00:00 or -08:00, parse and convert to ISO
    if (/[+-]\d{2}:\d{2}$/.test(str)) {
      const d = new Date(str);
      if (!isNaN(d.getTime())) return d.toISOString();
      return str;
    }

    // For any other format, just return as-is and let formatForScheduleX handle it
    // This preserves the original time value from the API
    return str;
  };

  const mapCalendarEvents = (list: unknown[], defaultCalendarId = '') =>
    (list || []).map((ev) => {
      const e = ev as Record<string, unknown>;
      const componentType = firstNonEmptyString(
        e.componentType,
        e.component_type,
        'VEVENT',
      ).toUpperCase();
      const start = normalizeEventTime(
        e.start ||
          e.start_date ||
          e.dtstart ||
          e.start_time ||
          e.due ||
          e.end ||
          e.dtend ||
          e.end_time,
      );
      const end = normalizeEventTime(
        e.end ||
          e.end_date ||
          e.dtend ||
          e.end_time ||
          e.due ||
          e.start ||
          e.dtstart ||
          e.start_time,
      );
      // Detect all-day from the raw ICS (DTSTART;VALUE=DATE). The literal date
      // strings let the renderer draw a date-only bar with no timezone day-shift,
      // instead of a midnight→next-midnight block that spills into a second day.
      const allDayInfo = parseAllDayFromIcal(e.ical);
      return {
        id: e.id || e.uid || e.event_id,
        title:
          e.summary ||
          e.title ||
          e.name ||
          (componentType === 'VTODO'
            ? i18n.t('ui.late2.calendar.defaultTaskTitle')
            : i18n.t('ui.calendar.defaultEventTitle')),
        start,
        end,
        calendarId: e.calendar_id || e.calendarId || defaultCalendarId,
        description: e.description || e.notes || '',
        location: e.location || '',
        url: e.url || '',
        timezone: e.timezone || getDefaultTimezone(),
        // A server that only hands over the iCalendar text (CalDAV) has the
        // attendees in it. Without them the form would open with none.
        attendees:
          e.attendees ||
          (typeof e.ical === 'string' && /^ATTENDEE/im.test(e.ical)
            ? attendeesOfIcal(e.ical).join(', ')
            : ''),
        notify: e.notify || e.reminder || 0,
        componentType,
        allDay: allDayInfo.allDay,
        allDayStart: allDayInfo.startDate || '',
        allDayEnd: allDayInfo.endDate || '',
        status: firstNonEmptyString(e.status, e.task_status),
        completedAt: firstNonEmptyString(e.completed, e.completed_at, e.completedAt),
        percentComplete: Number(e.percent_complete || e.percentComplete || 0),
        raw: ev,
      };
    });

  const fetchAllEvents = async (
    requestId: number,
    accountKey: string,
    attempt = 1,
  ): Promise<void> => {
    try {
      const list = await loadEventsList(requestId, null);
      if (!list || requestId !== loadRequestId) return;
      const mapped = applyPendingEventMutations(mapCalendarEvents(list));
      allEvents = mapped;
      eventsScope = 'all';
      eventsScopeCalendarId = '';
      await db.meta.put({
        key: getAllEventsCacheKey(accountKey),
        value: mapped,
        updatedAt: Date.now(),
      });
    } catch (err) {
      if (attempt < 3) {
        return fetchAllEvents(requestId, accountKey, attempt + 1);
      }
      if (requestId !== loadRequestId) return;
      setError((err as Error)?.message || i18n.t('ui.calendar.errors.loadEvents'));
      const cached = await db.meta.get(getAllEventsCacheKey(accountKey));
      if (requestId !== loadRequestId) return;
      if (cached?.value) {
        allEvents = cached.value as unknown[];
        eventsScope = 'all';
        eventsScopeCalendarId = '';
      }
    }
  };

  const fetchEventsForCalendar = async (
    requestId: number,
    accountKey: string,
    calendarId: string,
    attempt = 1,
  ): Promise<void> => {
    if (!calendarId) {
      events = [];
      return;
    }
    try {
      const list = await loadEventsList(requestId, calendarId);
      if (!list || requestId !== loadRequestId) return;
      const mapped = applyPendingEventMutations(mapCalendarEvents(list, calendarId));
      allEvents = mapped;
      eventsScope = 'calendar';
      eventsScopeCalendarId = calendarId;
      await db.meta.put({
        key: getEventsCacheKey(accountKey, calendarId),
        value: mapped,
        updatedAt: Date.now(),
      });
    } catch (err) {
      // Don't retry client errors (4xx) — they won't succeed on retry
      const status =
        (err as { status?: number })?.status || (err as { statusCode?: number })?.statusCode;
      const isClientError = typeof status === 'number' && status >= 400 && status < 500;
      if (!isClientError && attempt < 3) {
        return fetchEventsForCalendar(requestId, accountKey, calendarId, attempt + 1);
      }
      if (requestId !== loadRequestId) return;
      if (!isClientError) {
        setError((err as Error)?.message || i18n.t('ui.calendar.errors.loadEvents'));
      }
      const cached = await db.meta.get(getEventsCacheKey(accountKey, calendarId));
      if (requestId !== loadRequestId) return;
      if (cached?.value) {
        allEvents = cached.value as unknown[];
        eventsScope = 'calendar';
        eventsScopeCalendarId = calendarId;
      }
    }
  };

  const loadEventsForSelection = async (force = false) => {
    const requestId = loadRequestId;
    const accountKey = getAccountKey();
    const selectedIds = uniqueIds(effectiveSelectedCalendarIds);
    const hashTarget = getCalendarHashTarget();
    if (!selectedIds.length) {
      events = [];
      return;
    }

    if (hashTarget?.id) {
      await fetchAllEvents(requestId, accountKey);
      if (requestId !== loadRequestId) return;
      applySelectedEvents();
      applyCalendarHashSelection();
      return;
    }

    if (!force && eventsScope === 'all') {
      applySelectedEvents();
      applyEventDraft();
      return;
    }

    if (selectedIds.length > 1) {
      await fetchAllEvents(requestId, accountKey);
      if (requestId !== loadRequestId) return;
      applySelectedEvents();
      applyCalendarHashSelection();
      return;
    }

    const calendarId = selectedIds[0];
    if (!force && eventsScope === 'calendar' && eventsScopeCalendarId === calendarId) {
      applySelectedEvents();
      applyCalendarHashSelection();
      return;
    }
    await fetchEventsForCalendar(requestId, accountKey, calendarId);
    if (requestId !== loadRequestId) return;
    applySelectedEvents();
    applyCalendarHashSelection();
  };

  const openDeleteCalendarModal = (calendarIdParam?: string) => {
    const calendarId = calendarIdParam || resolveActiveCalendarId();
    const calendar = calendarIdParam ? getCalendarById(calendarIdParam) : activeCalendar();
    if (!calendar || !calendarId) {
      toasts?.show?.(i18n.t('ui.calendar.toasts.selectCalendarToDelete'), 'error');
      return;
    }

    deleteCalendarId = calendarId;
    deleteCalendarLabel = getCalendarLabel(calendar) || i18n.t('nav.calendar');
    deleteCalendarConfirmName = '';
    filterMenuOpen = false;
    deleteCalendarModal = true;
  };

  const createNewCalendar = async () => {
    const name = newCalendarName.trim();
    if (!name) return;
    savingCalendar = true;
    try {
      const createdResponse = await calendarBackend().createCalendar({
        name,
        color: newCalendarColor,
      });
      const createdCalendar =
        ((createdResponse as { Result?: unknown })?.Result as Record<string, unknown>) ||
        (createdResponse as Record<string, unknown>);
      const createdCalendarId = getCalendarId(createdCalendar);
      toasts?.show?.(i18n.t('ui.calendar.toasts.calendarCreated'), 'success');
      newCalendarModal = false;
      newCalendarName = '';
      newCalendarColor = DEFAULT_CALENDAR_COLOR;
      try {
        await fetchCalendars();
        if (createdCalendarId) {
          selectedCalendarIds = uniqueIds([...selectedCalendarIds, createdCalendarId]);
          activeCalendarId = createdCalendarId;
          await persistCalendarPrefs(getAccountKey(), selectedCalendarIds);
          await loadEventsForSelection(true);
        }
      } catch {
        // Refresh failed but calendar was created — user can reload
      }
    } catch (err: unknown) {
      if (isDemoBlockedError(err)) {
        newCalendarModal = false;
        return;
      }
      toasts?.show?.(
        (err as Error)?.message || i18n.t('ui.calendar.toasts.createCalendarFailed'),
        'error',
      );
    } finally {
      savingCalendar = false;
    }
  };

  const deleteCalendar = async () => {
    if (!deleteCalendarId) return;
    if (deleteCalendarConfirmName.trim() !== deleteCalendarLabel.trim()) {
      toasts?.show?.(i18n.t('ui.calendar.toasts.typeNameToConfirm'), 'error');
      return;
    }

    const removedCalendarId = deleteCalendarId;
    const wasSelected = selectedCalendarIds.includes(removedCalendarId);
    const wasActive = activeCalendarId === removedCalendarId;

    // Remove the calendar and its events locally and close the modal right
    // away. The server delete runs below; a failure refetches to restore
    // everything that was removed.
    calendars = calendars.filter((cal) => getCalendarId(cal) !== removedCalendarId);
    selectedCalendarIds = selectedCalendarIds.filter((id) => id !== removedCalendarId);
    if (wasActive) activeCalendarId = '';
    allEvents = allEvents.filter(
      (ev) =>
        ((ev as Record<string, unknown>).calendarId ||
          (ev as Record<string, unknown>).calendar_id) !== removedCalendarId,
    );
    applySelectedEvents();

    deleteCalendarModal = false;
    deleteCalendarId = '';
    deleteCalendarLabel = '';
    deleteCalendarConfirmName = '';
    toasts?.show?.(i18n.t('ui.calendar.toasts.calendarDeleted'), 'success');

    db.meta
      .put({ key: getCalendarsCacheKey(getAccountKey()), value: calendars, updatedAt: Date.now() })
      .catch((e: unknown) => console.warn('[Calendar] Failed to cache calendars:', e));
    db.meta.delete(getEventsCacheKey(getAccountKey(), removedCalendarId)).catch(() => {});
    persistEventsCache(removedCalendarId);
    persistCalendarPrefs(getAccountKey(), selectedCalendarIds).catch(() => {});

    try {
      await calendarBackend().deleteCalendar(removedCalendarId);
      // Reconcile with the server in the background.
      fetchCalendars().catch(() => {});
    } catch (err: unknown) {
      const httpStatus =
        (err as { status?: number })?.status || (err as { statusCode?: number })?.statusCode;
      // Already gone server side counts as a successful delete.
      if (httpStatus === 404) return;
      // Restore the previous selection, then refetch so the calendar and
      // its events come back.
      if (wasSelected && !selectedCalendarIds.includes(removedCalendarId)) {
        selectedCalendarIds = [...selectedCalendarIds, removedCalendarId];
      }
      if (wasActive && !activeCalendarId) activeCalendarId = removedCalendarId;
      await fetchCalendars();
      await loadEventsForSelection(true);
      if (!isDemoBlockedError(err)) {
        toasts?.show?.(
          (err as Error)?.message || i18n.t('ui.calendar.toasts.deleteCalendarFailed'),
          'error',
        );
      }
    }
  };

  const fetchCalendars = async (attempt = 1): Promise<void> => {
    const requestId = loadRequestId;
    const accountKey = getAccountKey();
    const calendarsCacheKey = getCalendarsCacheKey(accountKey);
    const storedPrefs = await readCalendarPrefs(accountKey);
    // Seed the seen-set from this account's stored prefs before reconciling so
    // new vs. deselected calendars can be distinguished (see reconcile).
    knownCalendarIds = uniqueIds(storedPrefs?.knownIds || []);

    const cached = await db.meta.get(calendarsCacheKey);
    if (requestId !== loadRequestId) return;
    if (cached?.value && (cached.value as unknown[])?.length) {
      calendars = cached.value as unknown[];
      const prefsSnapshot = selectedCalendarIds.length
        ? { selectedIds: selectedCalendarIds, activeId: activeCalendarId }
        : storedPrefs;
      const { selectedIds, activeId } = reconcileCalendarSelection(
        cached.value as unknown[],
        prefsSnapshot,
      );
      await hydrateEventsFromCache(requestId, accountKey, selectedIds);
      if (requestId !== loadRequestId) return;
      await persistCalendarPrefs(accountKey, selectedIds);
    }

    try {
      const list = await loadCalendarsList(requestId);
      if (!list || requestId !== loadRequestId) return;
      const finalList = Array.isArray(list) ? (list as unknown[]) : [];
      calendars = finalList;
      await db.meta.put({ key: calendarsCacheKey, value: finalList, updatedAt: Date.now() });
      if (requestId !== loadRequestId) return;
      if (!finalList.length) {
        // No calendars exist on the server — clear any stale selection and mounted
        // calendar instance so the empty state renders immediately without a refresh.
        selectedCalendarIds = [];
        activeCalendarId = '';
        events = [];
        allEvents = [];
        eventsScope = 'none';
        eventsScopeCalendarId = '';
        calendarInstance = null;
        lastEventSignature = null;
        calendarCreated = false;
        filterMenuOpen = false;
        await persistCalendarPrefs(accountKey, []);
        return;
      }
      const prefsSnapshot = selectedCalendarIds.length
        ? { selectedIds: selectedCalendarIds, activeId: activeCalendarId }
        : storedPrefs;
      const { selectedIds, activeId } = reconcileCalendarSelection(finalList, prefsSnapshot);
      await persistCalendarPrefs(accountKey, selectedIds);
      if (requestId !== loadRequestId) return;
      await loadEventsForSelection(true);
    } catch (err) {
      const status =
        (err as { status?: number })?.status || (err as { statusCode?: number })?.statusCode;
      const isClientError = typeof status === 'number' && status >= 400 && status < 500;
      if (!isClientError && attempt < 3) {
        return fetchCalendars(attempt + 1);
      }
      if (!isClientError) {
        setError((err as Error)?.message || i18n.t('ui.calendar.errors.loadCalendars'));
      }
      // Don't create a fake 'default' calendar — it doesn't exist on the server
      // and fetching events for it causes 400 errors. Show empty state instead.
      if (!calendars.length) {
        events = [];
        allEvents = [];
      }
    }
  };

  const setCalendarSelection = async (
    nextSelectedIds: string[],
    nextActiveId: string,
    options: { reloadEvents?: boolean } = {},
  ) => {
    const { reloadEvents = true } = options;
    const cleaned = uniqueIds(nextSelectedIds);
    if (!cleaned.length && calendars.length) {
      cleaned.push(getCalendarId(calendars[0]) as string);
    }
    const activeId = nextActiveId || cleaned[0] || '';
    const finalSelected =
      activeId && !cleaned.includes(activeId) ? uniqueIds([...cleaned, activeId]) : cleaned;
    selectedCalendarIds = finalSelected;
    activeCalendarId = activeId;
    await persistCalendarPrefs(getAccountKey(), selectedCalendarIds);
    if (reloadEvents) {
      await loadEventsForSelection();
    }
  };

  const toggleCalendarSelection = async (calendarId: string) => {
    if (!calendarId) return;
    const isSelected = selectedCalendarIds.includes(calendarId);
    const nextSelected = isSelected
      ? selectedCalendarIds.filter((id) => id !== calendarId)
      : [...selectedCalendarIds, calendarId];
    if (!nextSelected.length) {
      toasts?.show?.(i18n.t('ui.calendar.toasts.selectAtLeastOne'), 'error');
      return;
    }
    const nextActive = nextSelected.includes(activeCalendarId) ? activeCalendarId : nextSelected[0];
    if (newEventModal && newEvent.calendarId && !nextSelected.includes(newEvent.calendarId)) {
      newEvent = { ...newEvent, calendarId: nextActive };
    }
    if (editEventModal && editEvent.calendarId && !nextSelected.includes(editEvent.calendarId)) {
      editEvent = { ...editEvent, calendarId: nextActive };
    }
    await setCalendarSelection(nextSelected, nextActive);
  };

  const setActiveCalendarId = async (calendarId: string) => {
    if (!calendarId) return;
    const nextSelected = selectedCalendarIds.includes(calendarId)
      ? selectedCalendarIds
      : [...selectedCalendarIds, calendarId];
    await setCalendarSelection(nextSelected, calendarId, { reloadEvents: nextSelected.length > 1 });
  };

  const formatForScheduleX = (isoDate: string | undefined) => {
    if (!isoDate) return '';
    // Use toDate for robust parsing that handles UTC (Z suffix) and local times correctly
    const d = toDate(isoDate);
    if (!d || isNaN(d.getTime())) return '';
    // Schedule-X expects local time in format "YYYY-MM-DD HH:mm"
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    // Using space format as per Schedule-X documentation
    return `${year}-${month}-${day} ${hours}:${minutes}`;
  };

  // Map an event to Schedule-X start/end. All-day events are emitted as
  // date-only strings ("YYYY-MM-DD") which Schedule-X renders as an all-day bar
  // (end is INCLUSIVE here, unlike iCal's exclusive DTEND). Timed events keep
  // the "YYYY-MM-DD HH:mm" form. Without this, an all-day event came through as
  // a midnight→next-midnight timed block that visually spanned two days.
  const formatRangeForScheduleX = (e: Record<string, unknown>) => {
    if (e.allDay === true) {
      // The literal calendar dates parsed from the ICS (no tz day-shift). An
      // occurrence of a series carries its own (see expandRecurringEvents).
      let startDate = String(e.allDayStart || '');
      let endDate = String(e.allDayEnd || '');
      if (!startDate) {
        const sd = toDate((e.start || e.startDate || e.start_time) as string);
        if (sd && !isNaN(sd.getTime())) startDate = localDateOf(sd);
      }
      if (!endDate) {
        const ed = toDate((e.end || e.endDate || e.end_time) as string);
        if (ed && !isNaN(ed.getTime())) {
          // Step back a minute so an exclusive next-midnight end resolves to the
          // inclusive last day; clamp so we never end before we start.
          const inclusive = localDateOf(new Date(ed.getTime() - 60000));
          endDate = inclusive >= startDate ? inclusive : startDate;
        }
      }
      if (startDate) return { start: startDate, end: endDate || startDate };
    }
    return {
      start: formatForScheduleX((e.start || e.startDate || e.start_time) as string),
      end: formatForScheduleX((e.end || e.endDate || e.end_time) as string),
    };
  };

  const buildScheduleCalendars = (list: unknown[]) => {
    const entries: Record<string, unknown> = {};
    (list || []).forEach((cal, index) => {
      const id = getCalendarId(cal);
      if (!id) return;
      const base = resolveCalendarColor(cal, index);
      entries[id as string] = buildCalendarColorEntry(id as string, base);
    });
    if (!Object.keys(entries).length) {
      entries.default = buildCalendarColorEntry('default', DEFAULT_CALENDAR_COLOR);
    }
    return entries;
  };

  const visibleEvents = $derived(
    $hideCompletedTodos
      ? events.filter((ev) => !isCompletedTask(ev as Record<string, unknown>))
      : events,
  );

  let currentSection = $state<'calendar' | 'tasks'>('calendar');

  const taskTitleOf = (t: Record<string, unknown>) =>
    String(t.title || t.summary || t.name || '').toLowerCase();
  const taskCreatedAt = (t: Record<string, unknown>) => {
    const raw = (t.created || t.createdAt || t.dtstamp || t.start) as string | undefined;
    const ms = raw ? new Date(raw).getTime() : 0;
    return Number.isFinite(ms) ? ms : 0;
  };
  const taskDueMs = (t: Record<string, unknown>) => {
    const raw = (t.end || t.start) as string | undefined;
    const ms = raw ? new Date(raw).getTime() : NaN;
    return Number.isFinite(ms) ? ms : 0;
  };

  // Recurring VTODOs come in pre-expanded (one row per occurrence in the
  // recurrence window) because the calendar grid wants every instance.
  // The tasks list should show one entry per series, with its date set to
  // the nearest-upcoming occurrence — or the most recent past one when
  // every occurrence is already due. Non-recurring tasks pass through.
  const collapseRecurringTasks = (tasks: Record<string, unknown>[]) => {
    const now = Date.now();
    const picked = new Map<string, Record<string, unknown>>();
    const passthrough: Record<string, unknown>[] = [];
    const pickBetter = (cur: Record<string, unknown>, cand: Record<string, unknown>) => {
      const cMs = taskDueMs(cur);
      const nMs = taskDueMs(cand);
      const cUp = cMs >= now;
      const nUp = nMs >= now;
      if (nUp && !cUp) return cand;
      if (cUp && !nUp) return cur;
      // both upcoming → keep the earlier; both past → keep the later
      if (cUp ? nMs < cMs : nMs > cMs) return cand;
      return cur;
    };
    for (const t of tasks) {
      const masterId = t.recurrenceMasterId as string | undefined;
      if (!masterId) {
        passthrough.push(t);
        continue;
      }
      const cur = picked.get(masterId);
      picked.set(masterId, cur ? pickBetter(cur, t) : t);
    }
    return [...passthrough, ...picked.values()];
  };

  const tasksList = $derived.by(() => {
    const list = events.filter((ev) => {
      const task = ev as Record<string, unknown>;
      if (!isTaskEvent(task)) return false;
      if ($hideCompletedTodos && isCompletedTask(task)) return false;
      return true;
    });
    const collapsed = collapseRecurringTasks(list as Record<string, unknown>[]);
    const sortKey = $tasksSort;
    return collapsed.slice().sort((a, b) => {
      const ar = a as Record<string, unknown>;
      const br = b as Record<string, unknown>;
      const aDone = isCompletedTask(ar) ? 1 : 0;
      const bDone = isCompletedTask(br) ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;
      if (sortKey === 'title') {
        return taskTitleOf(ar).localeCompare(taskTitleOf(br));
      }
      if (sortKey === 'created') {
        // Newest first
        return taskCreatedAt(br) - taskCreatedAt(ar);
      }
      const aDue = (ar.end || ar.start) as string | undefined;
      const bDue = (br.end || br.start) as string | undefined;
      if (!aDue && !bDue) return 0;
      if (!aDue) return 1;
      if (!bDue) return -1;
      return new Date(aDue).getTime() - new Date(bDue).getTime();
    });
  });

  const TASK_SORT_OPTIONS: { value: TasksSortKey; label: string }[] = $derived([
    { value: 'due', label: $t('ui.tasks.sort.due') },
    { value: 'title', label: $t('ui.tasks.sort.title') },
    { value: 'created', label: $t('ui.tasks.sort.created') },
  ]);

  // Minutes before due. 0 = no reminder (no VALARM emitted).
  // Stored as VALARM TRIGGER;RELATED=END:-PT{N}M on the VTODO.
  const REMINDER_OPTIONS: { value: number; label: string }[] = $derived([
    { value: 0, label: $t('ui.tasks.reminder.none') },
    { value: 15, label: $t('ui.tasks.reminder.min15') },
    { value: 60, label: $t('ui.tasks.reminder.hour1') },
    { value: 1440, label: $t('ui.tasks.reminder.day1') },
  ]);
  const taskSortLabel = $derived(
    TASK_SORT_OPTIONS.find((o) => o.value === $tasksSort)?.label || $t('ui.tasks.sort.due'),
  );
  const handleTaskSortChange = (value: string | undefined) => {
    if (!value) return;
    void setSettingValue('tasks_sort', value);
  };

  const resolveTaskColor = (task: Record<string, unknown>) => {
    const calId = String(task.calendarId || task.calendar_id || '');
    const idx = calendars.findIndex((c) => getCalendarId(c) === calId);
    if (idx === -1) return calendarColorPalette[0];
    return resolveCalendarColor(calendars[idx], idx);
  };

  let lastEventSignature: string | null = null;
  let calendarCreated = false;
  // Refresh local task reminders whenever the events list changes.
  // Schedules setTimeout-driven notifications via notification-bridge
  // for each upcoming task with a VALARM. Future server-side push
  // dispatch would dedupe against this.
  $effect(() => {
    refreshTaskReminders(allEvents as Record<string, unknown>[]);
  });

  // Rebuild the calendar when the "start week on Sunday" preference changes.
  // schedule-x only reads firstDayOfWeek at creation, so we drop the instance
  // and let the create effect below re-run (it depends on calendarInstance).
  let lastWeekStartSunday: boolean | null = null;
  $effect(() => {
    const sunday = $startWeekOnSunday;
    if (lastWeekStartSunday === null) {
      lastWeekStartSunday = sunday;
      return;
    }
    if (sunday !== lastWeekStartSunday) {
      lastWeekStartSunday = sunday;
      calendarCreated = false;
      lastEventSignature = null;
      calendarInstance = null;
    }
  });

  $effect(() => {
    if (isActive && visibleEvents && calendars.length) {
      const mapped = visibleEvents
        .map((ev) => {
          const e = ev as Record<string, unknown>;
          const range = formatRangeForScheduleX(e);
          const title = e.title || e.summary || e.name || i18n.t('ui.calendar.defaultEventTitle');
          return {
            id: e.id || e.uid,
            title,
            start: range.start,
            end: range.end,
            calendarId: e.calendarId || e.calendar_id || 'default',
            // Schedule-X 1.x renders its own HTML time stamp as text in the
            // month-agenda view. Hand it ready-made markup instead.
            _customContent: {
              monthAgenda: buildMonthAgendaContent(
                { title, start: range.start, end: range.end },
                i18n.getShortFormattingLocale() || 'en-US',
              ),
            },
          };
        })
        .filter((ev) => ev.start && ev.end);
      const safeEvents = mapped.length ? mapped : [];
      // Fingerprint the full mapped payload rather than just the count. Both
      // create and edit patch allEvents in place: create swaps the temp id for
      // the server id, and edits merge title/time/calendar onto the existing
      // item. The array length never changes in either case, so a length-only
      // check skipped the push into schedule-x and left its internal list
      // stale. The rendered element kept the old id, so onEventClick resolved
      // to nothing and the edit modal silently failed to open for a new event,
      // and an edited title kept rendering its old value, until a reload
      // rebuilt the calendar. Stringify so every field schedule-x renders is
      // covered.
      const signature = JSON.stringify(safeEvents);
      if (signature === lastEventSignature && calendarCreated) return;
      lastEventSignature = signature;

      if (calendarInstance?.events) {
        try {
          calendarInstance.events.set(safeEvents);
        } catch (err) {
          console.warn('Failed to update calendar events:', err);
          // Let the next run retry rather than recording a failed push as
          // applied, otherwise an unchanged payload early-returns forever.
          lastEventSignature = null;
        }
      } else {
        ensureSafeMutationObserver();
        const isDark = calendarIsDark;
        // Schedule-X renders synchronously and throws on a malformed locale
        // (and potentially other invariants). An uncaught throw here reaches
        // the global error handler and blanks the entire app behind the fatal
        // overlay, so isolate it: a calendar that fails to build should not
        // take down the rest of webmail.
        try {
          calendarInstance = createCalendar({
            locale: i18n.getShortFormattingLocale() || 'en-US',
            // Month agenda is the small-screen month: a dot grid plus the
            // tapped day's events. It hides itself on wide layouts, where
            // the month grid takes over, and vice versa.
            views: [viewDay, viewWeek, viewMonthGrid, viewMonthAgenda],
            defaultView: resolveDefaultView(),
            // 0 = Sunday, 1 = Monday (schedule-x WeekDay). Read non-reactively;
            // the effect below rebuilds the calendar when this setting changes.
            firstDayOfWeek: get(startWeekOnSunday) ? 0 : 1,
            events: safeEvents,
            isDark,
            defaultCalendarId: resolveActiveCalendarId() || 'default',
            calendars: buildScheduleCalendars(calendars),
            callbacks: {
              onClickDate: (date: string) => {
                openNewEvent(date);
              },
              onClickDateTime: (dateTime: string) => {
                openNewEvent(dateTime);
              },
              onEventClick: (ev: unknown) => openEditEvent(ev),
              onRangeUpdate: handleRangeUpdate,
            },
          });
          useOwnCalendarWords(calendarInstance);
          calendarCreated = true;
          scheduleView = resolveDefaultView() as string;
          scheduleSelectedDay = new Date();
          scrollToWorkingDay();
        } catch (err) {
          console.error('Failed to create calendar:', err);
          calendarInstance = null;
        }
      }
    }
  });

  const load = async (force = false) => {
    if (loading) return;
    const requestId = loadRequestId;
    loading = true;
    error = '';
    try {
      if (!calendarsLoaded || force) {
        // First mount (or explicit force): fetchCalendars internally calls
        // loadEventsForSelection(true), so events come along for the ride.
        await fetchCalendars();
        if (requestId !== loadRequestId) return;
        calendarsLoaded = true;
      } else {
        // Subsequent load() (tab switch / route change re-activation):
        // calendars are already in memory so fetchCalendars is skipped, but
        // events created in another client/web UI since first mount would
        // otherwise stay invisible until the cache TTL expires. Force a
        // fresh event fetch for the active selection.
        await loadEventsForSelection(true);
        if (requestId !== loadRequestId) return;
      }
    } catch (err) {
      if (requestId !== loadRequestId) return;
      setError((err as Error)?.message || i18n.t('ui.calendar.errors.loadCalendar'));
    } finally {
      if (requestId === loadRequestId) {
        loading = false;
      }
    }
  };

  const ensureEndAfterStart = (
    date: string,
    startTime: string,
    startMeridiem: string,
    endTime: string,
    endMeridiem: string,
    endDate?: string,
  ) => {
    // Parse date components explicitly to avoid timezone parsing issues.
    // Multi-day support: endDate may differ from start date. Falls back to
    // the start date when omitted so single-day callers stay unchanged.
    const [sYear, sMonth, sDay] = date.split('-').map(Number);
    const finalEndDate = endDate && endDate.length ? endDate : date;
    const [eYear, eMonth, eDay] = finalEndDate.split('-').map(Number);
    const startTime24 = to24Hour(startTime, startMeridiem);
    const endTime24 = to24Hour(endTime, endMeridiem);
    if (!startTime24 || !endTime24) return null;

    const [startHour, startMin] = startTime24.split(':').map(Number);
    const [endHour, endMin] = endTime24.split(':').map(Number);

    // Create dates using local time components explicitly
    const start = new Date(sYear, sMonth - 1, sDay, startHour, startMin, 0, 0);
    const end = new Date(eYear, eMonth - 1, eDay, endHour, endMin, 0, 0);

    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
    if (end <= start) return null;
    return { start, end };
  };

  const openNewEvent = (dateInput: unknown, opts: { componentType?: 'VEVENT' | 'VTODO' } = {}) => {
    const calendar = ensureEventCalendarSelected();
    if (!calendar) return;

    const dateObj = toDate(dateInput) || new Date();
    const roundedStart = roundTime(dateObj, 30);
    const startLocal = formatDateTimeLocal(roundedStart);
    const datePart = startLocal.split('T')[0];
    const timePart = startLocal.split('T')[1];

    const endDate = new Date(roundedStart.getTime() + 60 * 60000);
    const [endDatePart, endTimePart] = formatDateTimeLocal(endDate).split('T');
    const startSplit = to12Hour(timePart);
    const endSplit = to12Hour(endTimePart);
    const componentType = opts.componentType || 'VEVENT';

    newEvent = {
      calendarId: cannotTake(calendar, componentType)
        ? resolveActiveCalendarId(componentType)
        : getCalendarId(calendar),
      title: '',
      date: datePart,
      endDate: endDatePart,
      startTime: startSplit.time,
      startMeridiem: startSplit.meridiem,
      endTime: endSplit.time,
      endMeridiem: endSplit.meridiem,
      allDay: false,
      description: '',
      location: '',
      url: '',
      timezone: getDefaultTimezone(),
      attendees: '',
      notify: 0,
      componentType,
      hasDate: componentType !== 'VTODO',
      hasTime: componentType !== 'VTODO',
      recurrence: { ...DEFAULT_RECURRENCE },
      _editingRawDescription: false,
    };
    optionalFieldsExpanded = false;
    modalDirty = false;
    savingEvent = false;
    newEventModal = true;
    optionalFieldsExpanded = false;
    modalDirty = false;
    lastDurationMinutes = 60;
    titleError = '';
    announceModal(
      componentType === 'VTODO'
        ? i18n.t('ui.calendar.a11y.newTaskDialog')
        : i18n.t('ui.calendar.a11y.newEventDialog'),
    );
    focusTitleInput();
  };

  const openNewTask = (dateInput: unknown) => openNewEvent(dateInput, { componentType: 'VTODO' });

  const handleTitleBlur = () => {
    applyParsedTitle();
  };

  const handleStartTimeChange = () => {
    if (!newEvent.startTime) return;

    const newEnd = addMinutesToTime(
      newEvent.startTime,
      newEvent.startMeridiem,
      lastDurationMinutes || 60,
    );
    newEvent.endTime = newEnd.time;
    newEvent.endMeridiem = newEnd.meridiem;
    syncEndDate(newEvent, lastDurationMinutes || 60);
    modalDirty = true;
  };

  const handleEndTimeChange = () => {
    if (!newEvent.startTime || !newEvent.endTime) return;

    // An end time before the start is taken as a mistake and reset, unless
    // the event already ends the next day (it runs past midnight). The form
    // of a repeating event has no end date, so there it means the next day
    // (an end time that is the start time is still a mistake).
    const overnight = repeatsSimply(newEvent.recurrence)
      ? newEvent.endTime !== newEvent.startTime || newEvent.endMeridiem !== newEvent.startMeridiem
      : newEvent.endDate === endDateAfter(newEvent.date, '11:59', 'PM', 1);
    if (
      !overnight &&
      !isEndAfterStart(
        newEvent.startTime,
        newEvent.startMeridiem,
        newEvent.endTime,
        newEvent.endMeridiem,
      )
    ) {
      const newEnd = addMinutesToTime(
        newEvent.startTime,
        newEvent.startMeridiem,
        lastDurationMinutes || 60,
      );
      newEvent.endTime = newEnd.time;
      newEvent.endMeridiem = newEnd.meridiem;
    } else {
      lastDurationMinutes = getDurationMinutes(
        newEvent.startTime,
        newEvent.startMeridiem,
        newEvent.endTime,
        newEvent.endMeridiem,
      );
    }
    syncEndDate(newEvent, lastDurationMinutes || 60);
    modalDirty = true;
  };

  const isNewEventValid = $derived.by(() => {
    const hasTitle = !!newEvent.title?.trim();
    if (newEvent.componentType === 'VTODO') return hasTitle;
    const hasDate = !!newEvent.date;
    const hasTimes = newEvent.allDay || (!!newEvent.startTime && !!newEvent.endTime);
    return hasTitle && hasDate && hasTimes;
  });

  // Editing a recurring instance routes through the "this / this and
  // following / all events" prompt at save time (see promptRecurrenceEdit).
  const isEditingRecurringEvent = $derived(
    String(editEvent.id || '').includes('::') ||
      Boolean((editEvent as Record<string, unknown>).recurrenceMasterId),
  );
  // "Custom" rules from other clients (BYSETPOS, ordinal weekdays, etc.)
  // can't be saved for the whole series. The chip composer can't represent
  // them, so that save would rewrite the rule. Anything that leaves the
  // rule alone still works: editing one occurrence (an override), deleting
  // one (an EXDATE), deleting it and the rest (an UNTIL), or the series.
  const isCustomRecurrence = $derived(editEvent.recurrence?.mode === 'custom');
  // Such a rule is written back as it came, though, so a whole-series edit
  // that leaves the date and time alone (a new title, place or note) is safe.
  // Moving the series would need the rule moved with it.
  const customSeriesUnmoved = $derived.by(() => {
    const opened = editEventOpened;
    if (!isCustomRecurrence || !opened || opened.id !== editEvent.id) return false;
    const fields = [
      'date',
      'endDate',
      'startTime',
      'startMeridiem',
      'endTime',
      'endMeridiem',
      'allDay',
      'timezone',
    ] as const;
    return fields.every((name) => opened[name] === editEvent[name]);
  });
  const seriesSaveBlocked = $derived(isCustomRecurrence && !customSeriesUnmoved);
  const editRecurrenceText = $derived.by(() => {
    if (!editEventModal || !isEditingRecurringEvent) return '';
    const masterId = String(editEvent.id || '').split('::')[0];
    const calendarId = openedCalendarId();
    const master = (allEvents || []).find((ev) => isCalendarItem(ev, masterId, calendarId));
    return master ? getRecurrenceText(master as Record<string, unknown>) : '';
  });

  // Live preview of the user's recurrence selection for the new-event
  // modal. Editor variant uses the editEvent state.
  const newRecurrenceDescription = $derived.by(() => {
    if (!newEvent.recurrence || newEvent.recurrence.mode === 'none') return '';
    const dt =
      newEvent.date && newEvent.startTime
        ? new Date(`${newEvent.date}T00:00:00`)
        : newEvent.date
          ? new Date(`${newEvent.date}T00:00:00`)
          : null;
    return describeRecurrenceSpec(newEvent.recurrence, dt, $t);
  });
  const editRecurrenceDescription = $derived.by(() => {
    if (!editEvent.recurrence || editEvent.recurrence.mode === 'none') return '';
    const dt = editEvent.date ? new Date(`${editEvent.date}T00:00:00`) : null;
    return describeRecurrenceSpec(editEvent.recurrence, dt, $t);
  });

  // Chip set covering ~95% of real recurring events. A future "Custom…"
  // dialog (BYDAY checkboxes, intervals, end conditions) would extend
  // this without changing the existing options.
  const RECURRENCE_OPTIONS: {
    value: 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly';
    label: string;
  }[] = $derived([
    { value: 'none', label: $t('ui.calendar.recurrence.none') },
    { value: 'daily', label: $t('ui.calendar.recurrence.daily') },
    { value: 'weekly', label: $t('ui.calendar.recurrence.weekly') },
    { value: 'monthly', label: $t('ui.calendar.recurrence.monthly') },
    { value: 'yearly', label: $t('ui.calendar.recurrence.yearly') },
  ]);

  // When the user clicks Save or Delete on an expanded recurring
  // instance, surface the 3-button choice (this / this and following /
  // all). See addExdateToMaster, addOverrideToMaster, endMasterBefore and
  // startSeriesAt in utils/recurrence.ts for the ICS changes behind each.
  let recurrenceEditPrompt = $state<{
    open: boolean;
    action: 'save' | 'delete' | null;
  }>({ open: false, action: null });

  const promptRecurrenceEdit = (action: 'save' | 'delete') => {
    if (action === 'save' && editEvent.componentType !== 'VTODO' && !addAttendeeToEditEvent()) {
      void showAttendeeProblem('edit-event-attendee-input');
      return;
    }
    if (!isEditingRecurringEvent) {
      if (action === 'save' && seriesSaveBlocked) return;
      if (action === 'save') updateEvent();
      else showDeleteConfirm = true;
      return;
    }
    recurrenceEditPrompt = { open: true, action };
  };

  // The End date input does double duty:
  //   - recurrence.mode === 'none'   → event's own end date (multi-day span)
  //   - recurrence.mode in {daily,…} → UNTIL anchor (recurrence stops here)
  // This helper keeps the recurrence spec's `until/ends` fields in sync
  // with whatever's typed into the End date input. Called from the chip
  // click handlers and the End date input's onchange so the live preview
  // and saved RRULE always agree.
  // Shared by the create and edit modals' Start date inputs. Writes the value
  // the DOM actually committed: Svelte's bind:value only syncs on the input
  // event, which Android's native date picker dialog does not reliably fire.
  const applyStartDateChange = (
    target: { date: string; endDate: string; recurrence: RecurrenceSpec },
    nextDate: string,
  ) => {
    const previousDate = target.date;
    target.date = nextDate;
    modalDirty = true;
    // While recurring, the End date input means UNTIL (when the series stops)
    // rather than the event's span, so mirroring start into it would move or
    // silently clear the recurrence end the user configured. Leave it alone.
    if (target.recurrence.mode !== 'none' && target.recurrence.mode !== 'custom') return;
    // Mirror start into end while the two are in sync (a single-day event, the
    // common case) so moving start does not silently stretch the event across
    // multiple days. Once the user has deliberately set a later end date, only
    // clamp end forward when start moves past it.
    if (!target.endDate || target.endDate === previousDate || target.endDate < nextDate) {
      target.endDate = nextDate;
    }
  };

  const syncRecurrenceUntilFromEndDate = (target: {
    date: string;
    endDate: string;
    recurrence: RecurrenceSpec;
  }) => {
    if (target.recurrence.mode === 'none' || target.recurrence.mode === 'custom') {
      // Not recurring, or custom rule we're preserving verbatim — leave
      // the spec's ends/until alone (custom rules round-trip rawRrule).
      return;
    }
    if (target.endDate && target.endDate !== target.date) {
      target.recurrence = {
        ...target.recurrence,
        ends: 'on',
        until: target.endDate,
      };
    } else {
      target.recurrence = {
        ...target.recurrence,
        ends: 'never',
        until: '',
      };
    }
  };

  const setRepeats = (
    target: Parameters<typeof syncEndDate>[0] & {
      allDay: boolean;
      endTime: string;
      endMeridiem: string;
      recurrence: RecurrenceSpec;
    },
    mode: RecurrenceSpec['mode'],
  ) => {
    const { startTime, startMeridiem, endTime, endMeridiem } = target;
    const minutes = getDurationMinutes(startTime, startMeridiem, endTime, endMeridiem);
    const didRepeat = repeatsSimply(target.recurrence);
    target.recurrence = { ...target.recurrence, mode };
    const repeats = repeatsSimply(target.recurrence);
    // When the series stopped is not when its one event ends.
    if (didRepeat && !repeats) target.endDate = target.date;
    if (!target.allDay) {
      // The next day an event past midnight ends on is not when a series
      // of it stops, and it is that day again once it does not repeat.
      if (didRepeat && !repeats) syncEndDate(target, minutes);
      else if (
        !didRepeat &&
        repeats &&
        target.endDate === endDateAfter(target.date, startTime, startMeridiem, minutes)
      ) {
        target.endDate = target.date;
      }
    }
    syncRecurrenceUntilFromEndDate(target);
    modalDirty = true;
  };

  const attemptSaveNewEvent = () => {
    titleError = '';
    // An attendee typed but not added yet is added now, not dropped.
    // Tasks have no attendees.
    if (newEvent.componentType !== 'VTODO' && !addAttendeeToNewEvent()) {
      void showAttendeeProblem('new-event-attendee-input');
      return;
    }
    if (!newEvent.title?.trim()) {
      titleError = i18n.t('ui.calendar.errors.titleRequired');
      const input = document.getElementById('event-title') as HTMLInputElement | null;
      input?.focus();
      return;
    }
    if (!isNewEventValid) return;
    saveNewEvent();
  };

  const prefillQuickEvent = (email?: string) => {
    const calendar = ensureEventCalendarSelected();
    if (!calendar) return;

    const startDate = new Date(Date.now() + 10 * 60 * 1000);
    const startLocal = formatDateTimeLocal(startDate);
    const datePart = startLocal.split('T')[0];
    const timePart = startLocal.split('T')[1];
    const endDate = new Date(startDate.getTime() + 60 * 60000);
    const [endDatePart, endTimePart] = formatDateTimeLocal(endDate).split('T');
    const startSplit = to12Hour(timePart);
    const endSplit = to12Hour(endTimePart);
    newEvent = {
      calendarId: getCalendarId(calendar),
      title: email
        ? i18n.t('ui.calendar.meetingWith', { email })
        : i18n.t('ui.calendar.defaultNewEventTitle'),
      date: datePart,
      endDate: endDatePart,
      startTime: startSplit.time,
      startMeridiem: startSplit.meridiem,
      endTime: endSplit.time,
      endMeridiem: endSplit.meridiem,
      allDay: false,
      description: email ? i18n.t('ui.calendar.followUpWith', { email }) : '',
      location: '',
      url: '',
      timezone: getDefaultTimezone(),
      attendees: '',
      notify: 0,
      componentType: 'VEVENT',
      hasDate: true,
      hasTime: true,
      recurrence: { ...DEFAULT_RECURRENCE },
      _editingRawDescription: false,
    };
    newEventModal = true;
    modalDirty = false;
    lastDurationMinutes = 60;
    titleError = '';
    announceModal(i18n.t('ui.calendar.a11y.newEventDialog'));
    focusTitleInput();
  };

  // Shared date/time computation for BOTH create (saveNewEvent) and edit
  // (updateEvent). Keeping it in one place is what prevents the two paths from
  // drifting — the original 1h-off + all-day bugs lived in this duplicated logic.
  // Anchors the wall-clock the user typed to the SELECTED timezone (never the
  // device zone) and emits RFC 5545 VALUE=DATE for all-day events.
  type EventDateForm = {
    componentType?: string;
    date: string;
    endDate?: string;
    startTime?: string;
    startMeridiem?: string;
    endTime?: string;
    endMeridiem?: string;
    allDay?: boolean;
    hasDate?: boolean;
    hasTime?: boolean;
    timezone?: string;
    recurrence?: RecurrenceSpec;
    // The date and time fields hold this device's clock, not the zone's.
    deviceClock?: boolean;
  };
  type EventDateValues = {
    range: { start: Date; end: Date } | null;
    startISO: string;
    endISO: string;
    // iCal DTSTART value + DTEND (event) / DUE (todo) value: a literal wall-clock
    // 'YYYYMMDDTHHMMSS' for timed, or a 'YYYYMMDD' date for all-day. Empty => let
    // the generator fall back to converting the ISO instant.
    startValue: string;
    endValue: string;
    allDay: boolean;
    allDayStartDate: string;
    allDayEndDate: string;
  };
  // The edit form opens with an event's times on this device's clock, whatever
  // zone the event is kept in, and they mean that until another zone is
  // picked in the form.
  const editDeviceClock = (form: { id: string; timezone: string }) =>
    editEventOpened?.id === form.id &&
    editEventOpened.timezone === form.timezone &&
    form.timezone !== getDefaultTimezone();
  const computeEditDateValues = (form: typeof editEvent) =>
    computeEventDateValues({ ...form, deviceClock: editDeviceClock(form) });
  // The day the form's start is on in the event's own zone, which its rule
  // counts weekdays in. It can be another day than the one shown here.
  const ruleDateOf = (form: typeof editEvent) => {
    const result = computeEditDateValues(form);
    const day = /^(\d{4})(\d{2})(\d{2})/.exec(result.ok ? result.values.startValue : '');
    return day ? day.slice(1).join('-') : form.date;
  };
  const computeEventDateValues = (
    form: EventDateForm,
  ): { ok: true; values: EventDateValues } | { ok: false; error: string } => {
    const isTodo = form.componentType === 'VTODO';
    const selTz = form.timezone || getDefaultTimezone();
    const instantOf = (date: string, time24: string) =>
      form.deviceClock
        ? deviceWallClockToUTC(date, time24)
        : zonedWallClockToUTC(date, time24, selTz);
    // (a zone the runtime does not know is written as the instant instead)
    const valueOf = (date: string, time24: string) => {
      const at = form.deviceClock ? instantOf(date, time24) : null;
      if (!at) return buildLocalDateTime(date, time24);
      return zoneOffsetMinutes(selTz, at) === null ? '' : formatICalLocal(at.toISOString(), selTz);
    };
    const blank: EventDateValues = {
      range: null,
      startISO: '',
      endISO: '',
      startValue: '',
      endValue: '',
      allDay: false,
      allDayStartDate: '',
      allDayEndDate: '',
    };

    if (isTodo) {
      // Tasks: date and time are both optional. No date => a floating task.
      if (!(form.hasDate && form.date)) return { ok: true, values: blank };
      if (form.hasTime && form.startTime && form.startMeridiem) {
        const t24 = to24Hour(form.startTime, form.startMeridiem);
        const startValue = valueOf(form.date, t24);
        const utc =
          instantOf(form.date, t24) ??
          deviceWallClockToUTC(form.date, t24) ??
          new Date(`${form.date}T${t24}:00`);
        const iso = utc.toISOString();
        return {
          ok: true,
          values: {
            ...blank,
            range: { start: utc, end: utc },
            startISO: iso,
            endISO: iso,
            startValue,
            endValue: startValue,
          },
        };
      }
      // Date-only task: keep the existing midnight-local behavior (the generator
      // converts the ISO instant); a wall-clock value isn't meaningful here.
      const dt = new Date(`${form.date}T00:00:00`);
      const iso = dt.toISOString();
      return {
        ok: true,
        values: { ...blank, range: { start: dt, end: dt }, startISO: iso, endISO: iso },
      };
    }

    // A repeating event's End date field is when the series ends (UNTIL),
    // not when an occurrence ends: each occurrence is one day long here (or
    // ends the next day, at a time not after its start), and the merge keeps
    // a longer stored length.
    const recurringSingleDay = repeatsSimply(form.recurrence);

    if (form.allDay) {
      const startDateStr = form.date;
      const endDateStr = recurringSingleDay ? form.date : form.endDate || form.date;
      // Plain 'YYYY-MM-DD' comparison — lexicographic order is chronological.
      if (endDateStr < startDateStr)
        return { ok: false, error: i18n.t('ui.calendar.errors.endDateBeforeStart') };
      const allDayRange = buildAllDayRange(startDateStr, endDateStr);
      if (!allDayRange) return { ok: false, error: i18n.t('ui.calendar.errors.invalidDate') };
      const [sY, sM, sD] = startDateStr.split('-').map(Number);
      const [eY, eM, eD] = endDateStr.split('-').map(Number);
      const startDate = new Date(sY, sM - 1, sD, 0, 0, 0, 0);
      const endDate = new Date(eY, eM - 1, eD, 0, 0, 0, 0);
      return {
        ok: true,
        values: {
          range: { start: startDate, end: endDate },
          startISO: startDate.toISOString(),
          endISO: endDate.toISOString(),
          startValue: allDayRange.dtstart,
          endValue: allDayRange.dtend,
          allDay: true,
          allDayStartDate: startDateStr,
          allDayEndDate: endDateStr,
        },
      };
    }

    // Timed event.
    const { date, endDate, startTime, startMeridiem, endTime, endMeridiem } = form;
    if (!date || !startTime || !endTime || !startMeridiem || !endMeridiem) {
      return { ok: false, error: i18n.t('ui.calendar.errors.timesRequired') };
    }
    // (see recurringSingleDay above)
    const endDateForEvent = !recurringSingleDay
      ? endDate || date
      : isEndAfterStart(startTime, startMeridiem, endTime, endMeridiem)
        ? date
        : addDaysISO(date, 1);
    const range = ensureEndAfterStart(
      date,
      startTime,
      startMeridiem,
      endTime,
      endMeridiem,
      endDateForEvent,
    );
    if (!range) return { ok: false, error: i18n.t('ui.calendar.errors.endAfterStart') };
    const start24 = to24Hour(startTime, startMeridiem);
    const end24 = to24Hour(endTime, endMeridiem);
    const startUtc = instantOf(date, start24);
    const endUtc = instantOf(endDateForEvent, end24);
    return {
      ok: true,
      values: {
        range,
        startISO: startUtc ? startUtc.toISOString() : range.start.toISOString(),
        endISO: endUtc ? endUtc.toISOString() : range.end.toISOString(),
        startValue: valueOf(date, start24),
        endValue: valueOf(endDateForEvent, end24),
        allDay: false,
        allDayStartDate: '',
        allDayEndDate: '',
      },
    };
  };

  const saveNewEvent = async () => {
    const isTodo = newEvent.componentType === 'VTODO';
    const title =
      newEvent.title?.trim() ||
      (isTodo
        ? i18n.t('ui.late2.calendar.defaultTaskTitle')
        : i18n.t('ui.calendar.defaultEventTitle'));

    const calendarId = newEvent.calendarId || resolveActiveCalendarId(isTodo ? 'VTODO' : 'VEVENT');
    const calendar = getCalendarById(calendarId);
    if (!calendarId || !calendar) {
      const message = getNoCalendarMessage();
      newEventModal = false;
      modalDirty = false;
      setError(message);
      toasts?.show?.(message, 'error');
      return;
    }

    if (!isTodo && !newEvent.date) {
      setError(i18n.t('ui.calendar.errors.dateRequired'));
      return;
    }

    savingEvent = true;
    const resolvedCalendarId = getCalendarId(calendar) as string;

    const dateResult = computeEventDateValues(newEvent);
    if (!dateResult.ok) {
      setError(dateResult.error);
      savingEvent = false;
      return;
    }
    const {
      range,
      startISO,
      endISO,
      startValue: icalStartValue,
      endValue: icalEndValue,
      allDayStartDate,
      allDayEndDate,
    } = dateResult.values;

    const { description, location, url, timezone, attendees, notify, allDay } = newEvent;

    let icalData: string;
    try {
      icalData = isTodo
        ? generateICalTodo({
            summary: title,
            description: description || '',
            location: location || '',
            url: url || '',
            timezone: timezone || getDefaultTimezone(),
            start: startISO,
            due: endISO,
            startValue: icalStartValue,
            dueValue: icalEndValue,
            status: 'NEEDS-ACTION',
            reminder: Number(notify) || 0,
          })
        : generateICalEvent({
            summary: title,
            description: description || '',
            location: location || '',
            url: url || '',
            timezone: timezone || getDefaultTimezone(),
            attendees: attendees || '',
            start: startISO,
            end: endISO,
            reminder: Number(notify) || 0,
            recurrence: newEvent.recurrence,
            allDay: newEvent.allDay,
            startValue: icalStartValue,
            endValue: icalEndValue,
          });
    } catch (err) {
      setError(
        (err as Error)?.message ||
          (isTodo
            ? i18n.t('ui.calendar.errors.createTask')
            : i18n.t('ui.calendar.errors.createEvent')),
      );
      savingEvent = false;
      return;
    }

    // Insert a provisional copy locally and close the modal right away. The
    // POST below swaps in the server id once it confirms. On failure the
    // copy is removed and the modal reopens with the draft intact.
    const tempId =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? `temp-${crypto.randomUUID()}`
        : `temp-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const optimisticEvent = {
      id: tempId,
      title,
      start: startISO,
      end: endISO,
      calendarId: resolvedCalendarId,
      description,
      location,
      url,
      timezone,
      attendees,
      notify: Number(notify) || 0,
      componentType: newEvent.componentType,
      ...(isTodo ? { status: 'NEEDS-ACTION', percentComplete: 0, completedAt: '' } : {}),
      ...(newEvent.allDay
        ? { allDay: true, allDayStart: allDayStartDate, allDayEnd: allDayEndDate }
        : {}),
      raw: null,
    };
    const draft = { ...newEvent };
    const token = ++pendingMutationToken;
    pendingEventMutations.set(tempId, {
      token,
      patch: optimisticEvent,
      insert: true,
      icalUid: icalUid(icalData),
    });
    allEvents = [...allEvents, optimisticEvent];
    applySelectedEvents();
    newEventModal = false;
    modalDirty = false;
    setError('');
    setSuccess(
      isTodo ? i18n.t('ui.calendar.toasts.taskCreated') : i18n.t('ui.calendar.toasts.eventCreated'),
    );
    persistEventsCache(resolvedCalendarId);
    savingEvent = false;

    const payload = { calendar_id: resolvedCalendarId, ical: icalData };
    let created: Record<string, unknown>;
    try {
      created = (await calendarBackend().createEvent(payload.calendar_id, payload.ical)) as Record<
        string,
        unknown
      >;
    } catch (err) {
      if (pendingEventMutations.get(tempId)?.token !== token) {
        // The account changed while the request was out (resetCalendarState
        // dropped the entry). Do not reopen the draft over the other account.
        return;
      }
      pendingEventMutations.delete(tempId);
      allEvents = allEvents.filter((ev) => (ev as Record<string, unknown>).id !== tempId);
      applySelectedEvents();
      persistEventsCache(resolvedCalendarId);
      // Bring the draft back so nothing the user typed is lost.
      newEvent = draft;
      modalDirty = true;
      newEventModal = true;
      if (!isDemoBlockedError(err)) {
        setError(
          (err as Error)?.message ||
            (isTodo
              ? i18n.t('ui.calendar.errors.createTask')
              : i18n.t('ui.calendar.errors.createEvent')),
        );
      }
      return;
    }

    // The account changed while the request was out. The event exists on
    // the server under the old account; nothing here belongs to this view,
    // and invites would go out from the wrong organizer.
    if (pendingEventMutations.get(tempId)?.token !== token) return;
    pendingEventMutations.delete(tempId);

    // Swap the provisional id for the server one. A refetch that landed while
    // the POST was out may already hold the server copy; then the provisional
    // copy is dropped rather than renamed into a duplicate.
    const realId = (created?.id || created?.uid || created?.event_id || tempId) as string;
    allEvents = swapCreatedEvent(
      allEvents,
      tempId,
      realId,
      created ? JSON.parse(JSON.stringify(created)) : null,
    );
    applySelectedEvents();
    if (editEvent.id === tempId) {
      editEvent = { ...editEvent, id: realId };
    }
    persistEventsCache(resolvedCalendarId);

    // Queue invites in background (events only — tasks have no attendees and may have no range)
    if (range && attendees && attendees.trim()) {
      queueEventInvites({
        title,
        start: new Date(startISO),
        end: new Date(endISO),
        startValue: icalStartValue,
        endValue: icalEndValue,
        allDay,
        recurrence: draft.recurrence,
        description,
        location,
        url,
        timezone,
        attendees,
        uid: (created?.uid || created?.id || created?.event_id || realId) as string,
      })
        .then((inviteResult) => {
          if (inviteResult?.queued) {
            const count = inviteResult.queued;
            toasts?.show?.(
              count === 1
                ? i18n.t('ui.calendar.toasts.inviteQueuedOne', { count })
                : i18n.t('ui.calendar.toasts.invitesQueuedMany', { count }),
              'success',
            );
          }
        })
        .catch((inviteErr) => {
          console.error('[Calendar] Failed to queue invites:', inviteErr);
          toasts?.show?.(i18n.t('ui.calendar.toasts.queueInvitesFailed'), 'warning');
        });
    }
  };

  const openEditEvent = (calendarEvent: unknown) => {
    const eventId = (calendarEvent as Record<string, unknown>)?.id;
    const fullEvent = findCalendarItemById(String(eventId || ''), calendarIdOf(calendarEvent));
    if (!fullEvent) return;
    const startDate = new Date(fullEvent.start as string);
    const endDate = new Date(fullEvent.end as string);
    const startLocal = formatDateTimeLocal(startDate);
    const endLocal = formatDateTimeLocal(endDate);
    const datePart = startLocal.split('T')[0];
    // Multi-day: capture the end's date separately. For single-day events
    // endDatePart === datePart and the UI behaves as before.
    let endDatePart = endLocal.split('T')[0] || datePart;
    const startSplit = to12Hour(startLocal.split('T')[1]);
    const endSplit = to12Hour(endLocal.split('T')[1]);
    const componentType = firstNonEmptyString(fullEvent.componentType, 'VEVENT').toUpperCase();
    const isTodo = componentType === 'VTODO';
    // Preserve all-day events on edit (mapCalendarEvents flags them from the
    // ICS): without this the modal reset allDay to false and saved them back as
    // a timed midnight→23:59 block.
    const isAllDay = !isTodo && (fullEvent as Record<string, unknown>).allDay === true;
    const hasValidDate = !!datePart && !Number.isNaN(startDate.getTime());
    const editHasDate = isTodo ? hasValidDate : true;
    const startHHMM = startLocal.split('T')[1] || '';
    const editHasTime = isTodo ? hasValidDate && startHHMM !== '00:00' : true;
    // Resolve recurrence from the master event (instances inherit RRULE
    // from the master, not from themselves).
    const masterId = String(fullEvent.id || '').includes('::')
      ? String(fullEvent.id).split('::')[0]
      : String(fullEvent.id || '');
    const recurrenceMaster =
      (allEvents || []).find((ev) => isCalendarItem(ev, masterId, calendarIdOf(fullEvent))) ||
      fullEvent;
    const editRecurrenceSpec = parseRrule(recurrenceMaster as Record<string, unknown>);
    // For recurring events, the End date input represents UNTIL (when
    // the series stops), not the per-occurrence end date. Surface the
    // spec's UNTIL so the user sees what they originally configured.
    if (
      editRecurrenceSpec.mode !== 'none' &&
      editRecurrenceSpec.mode !== 'custom' &&
      editRecurrenceSpec.ends === 'on' &&
      editRecurrenceSpec.until
    ) {
      endDatePart = editRecurrenceSpec.until;
    } else if (editRecurrenceSpec.mode !== 'none' && editRecurrenceSpec.mode !== 'custom') {
      // Recurring forever — clear the End date input so user knows.
      endDatePart = '';
    }
    editEvent = {
      id: fullEvent.id as string,
      calendarId: (fullEvent.calendarId ||
        fullEvent.calendar_id ||
        resolveActiveCalendarId()) as string,
      title: (fullEvent.title as string) || '',
      date: isAllDay && fullEvent.allDayStart ? (fullEvent.allDayStart as string) : datePart,
      endDate:
        isAllDay && fullEvent.allDayEnd && editRecurrenceSpec.mode === 'none'
          ? (fullEvent.allDayEnd as string)
          : endDatePart,
      startTime: startSplit.time,
      startMeridiem: startSplit.meridiem,
      endTime: endSplit.time,
      endMeridiem: endSplit.meridiem,
      allDay: isAllDay,
      description: (fullEvent.description as string) || '',
      location: (fullEvent.location as string) || '',
      url: (fullEvent.url as string) || '',
      timezone: (fullEvent.timezone as string) || getDefaultTimezone(),
      attendees: (fullEvent.attendees as string) || '',
      notify:
        (fullEvent.notify as number) ||
        parseTaskReminderMinutes(
          (fullEvent.raw as Record<string, unknown> | undefined)?.ical ||
            (fullEvent as Record<string, unknown>).ical,
          isTodo ? 'VTODO' : 'VEVENT',
        ) ||
        0,
      componentType,
      status: firstNonEmptyString(fullEvent.status),
      completedAt: firstNonEmptyString(fullEvent.completedAt),
      percentComplete: Number(fullEvent.percentComplete || 0),
      hasDate: editHasDate,
      hasTime: editHasTime,
      // Read RRULE back from the ICS so the composer chips preselect
      // correctly. Resolves through the master if this is an expanded
      // instance (the master holds the RRULE, not the instance).
      recurrence: editRecurrenceSpec,
      _editingRawDescription: false,
    };
    optionalFieldsExpanded = !!(
      fullEvent.location ||
      fullEvent.url ||
      fullEvent.timezone ||
      fullEvent.attendees
    );
    editEventOpened = $state.snapshot(editEvent) as typeof editEvent;
    editEventModal = true;
    modalDirty = false;
    showDeleteConfirm = false;
  };

  // The iCalendar text the server holds for an item, as last read or written.
  const storedIcalOf = (item: Record<string, unknown> | undefined): string => {
    const raw = item?.raw as Record<string, unknown> | undefined;
    if (typeof raw?.ical === 'string') return raw.ical;
    return typeof item?.ical === 'string' ? item.ical : '';
  };

  /** What the edit form would have written for event `id` had nothing been changed. */
  const openedEventIcal = (id: string): string | undefined => {
    const opened = editEventOpened;
    if (!opened || opened.id !== id) return undefined;
    const values = computeEditDateValues(opened);
    if (!values.ok) return undefined;
    try {
      // A task the same way updateEvent writes one, so the only difference
      // the merge sees is what the user changed.
      if (opened.componentType === 'VTODO') {
        return generateICalTodo({
          summary: opened.title,
          timezone: opened.timezone || getDefaultTimezone(),
          start: values.values.startISO,
          due: values.values.endISO,
          startValue: values.values.startValue,
          dueValue: values.values.endValue,
          uid: id.includes('::') ? id.split('::')[0] : id,
        });
      }
      return generateICalEvent({
        summary: opened.title,
        timezone: opened.timezone || getDefaultTimezone(),
        start: values.values.startISO,
        end: values.values.endISO,
        uid: id.includes('::') ? id.split('::')[0] : id,
        recurrence: opened.recurrence,
        allDay: opened.allDay,
        startValue: values.values.startValue,
        endValue: values.values.endValue,
      });
    } catch {
      return undefined;
    }
  };

  const updateEvent = async () => {
    const isTodo = editEvent.componentType === 'VTODO';
    const {
      id,
      calendarId,
      title,
      date,
      endDate,
      startTime,
      startMeridiem,
      endTime,
      endMeridiem,
      description,
      location,
      url,
      timezone,
      attendees,
      notify,
      status,
      completedAt,
      percentComplete,
    } = editEvent;
    if (!title) {
      setError(
        isTodo
          ? i18n.t('ui.calendar.errors.titleRequired')
          : i18n.t('ui.calendar.errors.titleDateTimesRequired'),
      );
      return;
    }
    const dateResult = computeEditDateValues(editEvent);
    if (!dateResult.ok) {
      setError(dateResult.error);
      return;
    }
    const {
      startISO,
      endISO,
      startValue: icalStartValue,
      endValue: icalEndValue,
      allDay: allDayResolved,
      allDayStartDate,
      allDayEndDate,
    } = dateResult.values;
    // One occurrence of a series has an id of its own ('master::occurrence').
    // What is saved here is the series, which is stored under the first part.
    const persistId = id.split('::')[0];
    const storedIn = openedCalendarId();
    const previousEvent = allEvents.find((ev) => isCalendarItem(ev, persistId, storedIn)) as
      Record<string, unknown> | undefined;
    const previousCalendarId = calendarIdOf(previousEvent);

    let icalData: string;
    try {
      icalData = isTodo
        ? generateICalTodo({
            summary: title,
            description: description || '',
            location: location || '',
            url: url || '',
            timezone: timezone || getDefaultTimezone(),
            start: startISO,
            due: endISO,
            startValue: icalStartValue,
            dueValue: icalEndValue,
            uid: id.includes('::') ? id.split('::')[0] : id,
            status: status || 'NEEDS-ACTION',
            completedAt: completedAt || '',
            percentComplete: Number(percentComplete) || 0,
            reminder: Number(notify) || 0,
          })
        : generateICalEvent({
            summary: title,
            description: description || '',
            location: location || '',
            url: url || '',
            timezone: timezone || getDefaultTimezone(),
            attendees: attendees || '',
            start: startISO,
            end: endISO,
            // Saving an expanded instance ('master::occISO' synthetic id)
            // updates the master — strip the occurrence suffix so the
            // UID and PUT path target the actual stored event.
            uid: id.includes('::') ? id.split('::')[0] : id,
            reminder: Number(notify) || 0,
            // A weekly series moved to another day of the week repeats on
            // that day, not on the one it was moved from.
            recurrence:
              editEventOpened && editEventOpened.id === id
                ? shiftWeekdays(
                    editEvent.recurrence,
                    ruleDateOf(editEventOpened),
                    ruleDateOf(editEvent),
                  )
                : editEvent.recurrence,
            allDay: editEvent.allDay,
            startValue: icalStartValue,
            endValue: icalEndValue,
          });
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.calendar.errors.updateEvent'));
      return;
    }

    // The form holds some of an event. The rest (its UID, the organizer,
    // each attendee's answer, exception dates, edited occurrences, what
    // another app added) is in the stored text, so the edit is written into
    // that and not sent in place of it.
    const storedIcal = storedIcalOf(previousEvent);
    if (storedIcal) {
      icalData = mergeEditedIcal(storedIcal, icalData, {
        attendeesBefore: parseAttendeeList((previousEvent?.attendees as string) || ''),
        // The form opened on one occurrence, with its date. For a series the
        // change is what the user did to that, not that occurrence's date.
        opened: openedEventIcal(id),
      });
    }

    // A series that no longer repeats is shown by its own start and end from
    // here on. Those are in what is saved, not in the form, which has the
    // dates of the occurrence it opened on.
    const single =
      !isTodo && id !== persistId && editEvent.recurrence.mode === 'none'
        ? parseIcs(icalData)
        : null;
    const singleDays = parseAllDayFromIcal(single?.raw);

    // Apply the edit locally and close the modal right away. The PUT runs
    // below and restores the previous version if it fails.
    const patch = {
      ...(storedIcal
        ? { raw: { ...((previousEvent?.raw as Record<string, unknown>) || {}), ical: icalData } }
        : {}),
      title,
      calendarId,
      description,
      location,
      url,
      timezone,
      attendees,
      notify: Number(notify) || 0,
      ...(isTodo
        ? {
            status: status || 'NEEDS-ACTION',
            completedAt: completedAt || '',
            percentComplete: Number(percentComplete) || 0,
          }
        : {}),
      // (the form's dates are one occurrence's, not the series')
      ...(id === persistId
        ? {
            start: startISO,
            end: endISO,
            ...(allDayResolved
              ? { allDay: true, allDayStart: allDayStartDate, allDayEnd: allDayEndDate }
              : { allDay: false }),
          }
        : {}),
      ...(single?.startDate
        ? {
            start: single.startDate.toISOString(),
            end: (single.endDate || single.startDate).toISOString(),
            allDay: singleDays.allDay,
            allDayStart: singleDays.startDate || '',
            allDayEnd: singleDays.endDate || '',
          }
        : {}),
    };
    const token = ++pendingMutationToken;
    const key = pendingEventKey(pendingEventMutations, persistId, previousCalendarId || calendarId);
    pendingEventMutations.set(key, { token, patch, at: eventKey(persistId, calendarId) });
    allEvents = allEvents
      // (moved to a calendar that has a copy of it, it takes that one's place)
      .filter(
        (ev) =>
          !previousCalendarId ||
          previousCalendarId === calendarId ||
          !isCalendarItem(ev, persistId, calendarId),
      )
      .map((ev) =>
        isCalendarItem(ev, persistId, previousCalendarId)
          ? { ...(ev as Record<string, unknown>), ...patch }
          : ev,
      );
    applySelectedEvents();
    setError('');
    setSuccess(
      isTodo ? i18n.t('ui.calendar.toasts.taskUpdated') : i18n.t('ui.calendar.toasts.eventUpdated'),
    );
    editEventModal = false;
    persistEventsCache(calendarId);
    if (previousCalendarId && previousCalendarId !== calendarId) {
      persistEventsCache(previousCalendarId);
    }

    try {
      await serializeEventWrite(persistId, () =>
        calendarBackend().updateEvent(persistId, calendarId, icalData),
      );
      if (pendingEventMutations.get(key)?.token === token) {
        pendingEventMutations.delete(key);
      }
    } catch (err) {
      // Roll back only if no newer change superseded this one. A later
      // write sends the full item state, so its outcome wins either way.
      if (pendingEventMutations.get(key)?.token === token) {
        pendingEventMutations.delete(key);
        if (previousEvent) {
          allEvents = allEvents.map((ev) =>
            isCalendarItem(ev, persistId, calendarId) ? previousEvent : ev,
          );
          applySelectedEvents();
          persistEventsCache(calendarId);
          if (previousCalendarId && previousCalendarId !== calendarId) {
            persistEventsCache(previousCalendarId);
          }
        }
      }
      if (!isDemoBlockedError(err)) {
        setError((err as Error)?.message || i18n.t('ui.calendar.errors.updateEvent'));
      }
    }
  };

  // Optimistic changes waiting on server confirmation (pendingEventKey).
  // Fetches that land while a write is in flight re-apply this overlay so
  // stale server data cannot undo what the user just did. A null patch
  // means the item is pending delete. The token lets a failed write know
  // whether a newer change already superseded it before rolling back.
  let pendingMutationToken = 0;
  const pendingEventMutations = new Map<string, PendingEventMutation>();

  const applyPendingEventMutations = (list: unknown[]): unknown[] =>
    overlayPendingEventMutations(list, pendingEventMutations);

  // Server writes for the same item run in order. Without this, rapid
  // toggles could race and the older PUT could arrive at the server last.
  const eventWriteChains = new Map<string, Promise<unknown>>();
  const serializeEventWrite = (id: string, run: () => Promise<unknown>): Promise<unknown> => {
    const prev = eventWriteChains.get(id) || Promise.resolve();
    const next = prev.then(run, run);
    const tail = next.catch(() => {});
    eventWriteChains.set(id, tail);
    tail.then(() => {
      if (eventWriteChains.get(id) === tail) eventWriteChains.delete(id);
    });
    return next;
  };

  // Persist in-memory events to the per-calendar cache, plus the all-events
  // cache when that scope is active. Fire and forget; a miss self-heals on
  // the next fetch.
  const persistEventsCache = (calendarId: string) => {
    db.meta
      .put({
        key: getEventsCacheKey(getAccountKey(), calendarId),
        value: sanitizeForWorker(
          allEvents.filter(
            (ev) =>
              ((ev as Record<string, unknown>).calendarId ||
                (ev as Record<string, unknown>).calendar_id) === calendarId,
          ),
        ),
        updatedAt: Date.now(),
      })
      .catch((e: unknown) => console.warn('[Calendar] Failed to cache events:', e));
    if (eventsScope === 'all') {
      db.meta
        .put({
          key: getAllEventsCacheKey(getAccountKey()),
          value: sanitizeForWorker(allEvents),
          updatedAt: Date.now(),
        })
        .catch((e: unknown) => console.warn('[Calendar] Failed to cache all events:', e));
    }
  };

  const setTaskCompletion = async (
    taskOverride: Record<string, unknown> | undefined,
    completed: boolean,
  ) => {
    const task = taskOverride || findCalendarItemById(editEvent.id, openedCalendarId());
    if (!task || !isTaskEvent(task)) {
      setError(i18n.t('ui.calendar.errors.noTaskSelected'));
      return;
    }
    const alreadyDone = isCompletedTask(task);
    if (completed && alreadyDone) return;
    if (!completed && !alreadyDone) return;
    const calendarId = (task.calendarId ||
      task.calendar_id ||
      (taskOverride ? '' : editEvent.calendarId) ||
      resolveActiveCalendarId()) as string;
    // (a repeating task is stored once, not per occurrence)
    const taskId = String(task.id || editEvent.id).split('::')[0];
    const completedAt = completed ? new Date().toISOString() : '';
    const status = completed ? 'COMPLETED' : 'NEEDS-ACTION';
    const percentComplete = completed ? 100 : 0;

    let icalData: string;
    try {
      icalData = generateICalTodo({
        summary: (task.title as string) || i18n.t('ui.late2.calendar.defaultTaskTitle'),
        description: (task.description as string) || '',
        location: (task.location as string) || '',
        url: (task.url as string) || '',
        timezone: (task.timezone as string) || getDefaultTimezone(),
        start: (task.start as string) || '',
        due: (task.end as string) || (task.start as string) || '',
        uid: taskId,
        status,
        completedAt,
        percentComplete,
      });
    } catch (err) {
      setError(
        (err as Error)?.message ||
          (completed
            ? i18n.t('ui.calendar.errors.completeTask')
            : i18n.t('ui.calendar.errors.reopenTask')),
      );
      return;
    }

    // Ticking a task off changes its status and nothing else: its alarms,
    // its recurrence and the rest of the stored text stay as they are.
    const storedIcal = storedIcalOf(task);
    if (storedIcal) {
      icalData = mergeEditedIcal(storedIcal, icalData, {
        only: ['STATUS', 'PERCENT-COMPLETE', 'COMPLETED'],
      });
    }

    // Apply the change locally first so the checkbox responds instantly.
    // The server write runs below and rolls this back if it fails.
    const previous = {
      status: (task.status as string) || '',
      completedAt: (task.completedAt as string) || '',
      percentComplete: Number(task.percentComplete || 0),
      ...(storedIcal ? { raw: task.raw } : {}),
    };
    const patch = {
      status,
      completedAt,
      percentComplete,
      ...(storedIcal
        ? { raw: { ...((task.raw as Record<string, unknown>) || {}), ical: icalData } }
        : {}),
    };
    const token = ++pendingMutationToken;
    const key = pendingEventKey(pendingEventMutations, taskId, calendarId);
    const at = eventKey(taskId, calendarId);
    pendingEventMutations.set(key, { token, patch, at });
    allEvents = allEvents.map((ev) =>
      isCalendarItem(ev, taskId, calendarId)
        ? { ...(ev as Record<string, unknown>), ...patch }
        : ev,
    );
    applySelectedEvents();
    if (editEvent.id.split('::')[0] === taskId) {
      editEvent = { ...editEvent, status, completedAt, percentComplete };
    }
    persistEventsCache(calendarId);
    setError('');
    toasts?.show?.(
      completed
        ? i18n.t('ui.calendar.toasts.taskCompleted')
        : i18n.t('ui.calendar.toasts.taskReopened'),
      'success',
    );

    try {
      await serializeEventWrite(taskId, () =>
        calendarBackend().updateEvent(taskId, calendarId, icalData),
      );
      if (pendingEventMutations.get(key)?.token === token) {
        pendingEventMutations.delete(key);
      }
    } catch (err) {
      // Roll back only if no newer change superseded this one. A later
      // write sends the full item state, so its outcome wins either way.
      if (pendingEventMutations.get(key)?.token === token) {
        pendingEventMutations.delete(key);
        allEvents = allEvents.map((ev) =>
          isCalendarItem(ev, taskId, calendarId)
            ? { ...(ev as Record<string, unknown>), ...previous }
            : ev,
        );
        applySelectedEvents();
        if (editEvent.id.split('::')[0] === taskId) {
          editEvent = {
            ...editEvent,
            status: previous.status,
            completedAt: previous.completedAt,
            percentComplete: previous.percentComplete,
          };
        }
        persistEventsCache(calendarId);
      }
      if (!isDemoBlockedError(err)) {
        setError(
          (err as Error)?.message ||
            (completed
              ? i18n.t('ui.calendar.errors.completeTask')
              : i18n.t('ui.calendar.errors.reopenTask')),
        );
      }
    }
  };

  const completeTask = (taskOverride?: Record<string, unknown>) =>
    setTaskCompletion(taskOverride, true);
  const uncompleteTask = (taskOverride?: Record<string, unknown>) =>
    setTaskCompletion(taskOverride, false);

  const deleteEvent = async () => {
    const { id } = editEvent;
    const calendarId = openedCalendarId();
    if (!id) {
      setError(i18n.t('ui.calendar.errors.noEventSelected'));
      return;
    }
    // The "all events" branch deletes the entire series. Strip the
    // synthetic occurrence suffix so the DELETE targets the master.
    // Per-instance deletes use deleteOccurrenceOnly (writes EXDATE).
    const persistId = id.includes('::') ? id.split('::')[0] : id;

    // Remove locally and close the modal right away. The server delete runs
    // below and restores the item if it fails.
    const removed = allEvents.find((ev) => isCalendarItem(ev, persistId, calendarId));
    const token = ++pendingMutationToken;
    const key = pendingEventKey(pendingEventMutations, persistId, calendarId);
    pendingEventMutations.set(key, { token, patch: null, at: eventKey(persistId, calendarId) });
    allEvents = allEvents.filter((ev) => !isCalendarItem(ev, persistId, calendarId));
    applySelectedEvents();
    setError('');
    setSuccess(i18n.t('ui.calendar.toasts.eventDeleted'));
    editEventModal = false;
    showDeleteConfirm = false;
    persistEventsCache(calendarId);

    try {
      await serializeEventWrite(persistId, () =>
        calendarBackend().deleteEvent(persistId, calendarId),
      );
      if (pendingEventMutations.get(key)?.token === token) {
        pendingEventMutations.delete(key);
      }
    } catch (err) {
      const httpStatus =
        (err as { status?: number })?.status || (err as { statusCode?: number })?.statusCode;
      const supersededByNewerWrite = pendingEventMutations.get(key)?.token !== token;
      if (!supersededByNewerWrite) {
        pendingEventMutations.delete(key);
      }
      // Already gone server side counts as a successful delete.
      if (httpStatus === 404) return;
      if (!supersededByNewerWrite && removed) {
        allEvents = [...allEvents, removed];
        applySelectedEvents();
        persistEventsCache(calendarId);
      }
      if (!isDemoBlockedError(err)) {
        setError((err as Error)?.message || i18n.t('ui.calendar.errors.deleteEvent'));
      }
    }
  };

  // ── Per-instance recurrence handlers ──────────────────────────────────────

  // Resolve the master event + occurrence date from an editEvent that
  // came from clicking an expanded instance. Returns null when the
  // information isn't recoverable (defensive — shouldn't fire in practice
  // because the prompt is gated on isEditingRecurringEvent).
  const resolveRecurrenceContext = () => {
    const id = String(editEvent.id || '');
    if (!id.includes('::')) return null;
    const [masterId, occISO] = id.split('::');
    const calendarId = openedCalendarId();
    const master = (allEvents || []).find((ev) => isCalendarItem(ev, masterId, calendarId)) as
      Record<string, unknown> | undefined;
    if (!master) return null;
    const occurrence = new Date(occISO);
    if (Number.isNaN(occurrence.getTime())) return null;
    const masterIcal =
      (typeof (master.raw as Record<string, unknown> | undefined)?.ical === 'string' &&
        ((master.raw as Record<string, unknown>).ical as string)) ||
      (typeof master.ical === 'string' && (master.ical as string)) ||
      '';
    if (!masterIcal) return null;
    const key = pendingEventKey(pendingEventMutations, masterId, calendarId);
    const at = eventKey(masterId, calendarId);
    return { masterId, occurrence, master, masterIcal, calendarId, key, at };
  };

  // "Delete this event" — adds an EXDATE to the master so the occurrence
  // is excluded from future expansions. Uses the same PUT path as
  // updateEvent so the master document is rewritten in place.
  const deleteOccurrenceOnly = async () => {
    const ctx = resolveRecurrenceContext();
    if (!ctx) {
      setError(i18n.t('ui.calendar.errors.recurringContext'));
      return;
    }
    let newIcal: string;
    try {
      newIcal = addExdateToMaster(ctx.masterIcal, ctx.occurrence);
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.calendar.errors.deleteOccurrence'));
      return;
    }
    await rewriteMaster(
      ctx,
      newIcal,
      i18n.t('ui.calendar.toasts.occurrenceDeleted'),
      i18n.t('ui.calendar.errors.deleteOccurrence'),
    );
  };

  // "Delete this and following events" ends the series before this
  // occurrence. From the first occurrence that is the whole series.
  const deleteOccurrenceAndFollowing = async () => {
    const ctx = resolveRecurrenceContext();
    if (!ctx) {
      setError(i18n.t('ui.calendar.errors.recurringContext'));
      return;
    }
    const newIcal = endMasterBefore(ctx.masterIcal, ctx.occurrence);
    if (!newIcal) {
      recurrenceEditPrompt = { open: false, action: null };
      return deleteEvent();
    }
    await rewriteMaster(
      ctx,
      newIcal,
      i18n.t('ui.calendar.toasts.eventsDeleted'),
      i18n.t('ui.calendar.errors.deleteEvents'),
    );
  };

  // "This and following events": the series ends before this occurrence and
  // the rest becomes a series of its own (a new UID), with the edit written
  // into it as into a whole series. The new series is created first and the
  // old one shortened after, so a failure in between never loses the
  // occurrences that follow: the new one is removed again.
  const saveOccurrenceAndFollowing = async () => {
    const ctx = resolveRecurrenceContext();
    if (!ctx) {
      setError(i18n.t('ui.calendar.errors.recurringContext'));
      return;
    }
    const id = String(editEvent.id || '');
    const head = endMasterBefore(ctx.masterIcal, ctx.occurrence);
    if (!head) {
      // The first occurrence: this and the following ones are all of them
      recurrenceEditPrompt = { open: false, action: null };
      return updateEvent();
    }
    if (!editEvent.title?.trim()) {
      setError(i18n.t('ui.calendar.errors.titleRequired'));
      return;
    }
    const dateResult = computeEditDateValues(editEvent);
    if (!dateResult.ok) {
      setError(dateResult.error);
      return;
    }
    const values = dateResult.values;
    const uid =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? `${crypto.randomUUID()}@forwardemail.net`
        : `${Date.now()}-${Math.random().toString(36).slice(2)}@forwardemail.net`;
    const tail = startSeriesAt(ctx.masterIcal, ctx.occurrence, uid);
    if (!tail) {
      setError(i18n.t('ui.calendar.errors.updateEvents'));
      return;
    }
    // The rule as the rest of the series has it (what is left of a COUNT),
    // unless the user changed it in the form.
    const opened = editEventOpened && editEventOpened.id === id ? editEventOpened : null;
    const ruleUnchanged =
      opened && JSON.stringify(opened.recurrence) === JSON.stringify(editEvent.recurrence);
    const left = parseRrule({ ical: tail });
    // A changed rule keeps what is left of the count, unless the count is
    // what the user changed.
    const countKept =
      editEvent.recurrence.ends === 'after' &&
      opened?.recurrence.ends === 'after' &&
      opened.recurrence.count === editEvent.recurrence.count &&
      left.ends === 'after';
    const recurrence = shiftWeekdays(
      ruleUnchanged
        ? left
        : countKept
          ? { ...editEvent.recurrence, count: left.count }
          : editEvent.recurrence,
      ruleDateOf(opened || editEvent),
      ruleDateOf(editEvent),
    );
    let rest: string;
    try {
      rest = mergeEditedIcal(
        tail,
        generateICalEvent({
          summary: editEvent.title.trim(),
          description: editEvent.description || '',
          location: editEvent.location || '',
          url: editEvent.url || '',
          timezone: editEvent.timezone || getDefaultTimezone(),
          attendees: editEvent.attendees || '',
          start: values.startISO,
          end: values.endISO,
          uid,
          reminder: Number(editEvent.notify) || 0,
          recurrence,
          allDay: editEvent.allDay,
          startValue: values.startValue,
          endValue: values.endValue,
        }),
        {
          attendeesBefore: parseAttendeeList((ctx.master.attendees as string) || ''),
          opened: openedEventIcal(id),
        },
      );
    } catch (err) {
      setError((err as Error)?.message || i18n.t('ui.calendar.errors.updateEvents'));
      return;
    }

    const calendarId = editEvent.calendarId || ctx.calendarId;
    const previousRaw = (ctx.master.raw as Record<string, unknown> | undefined) || {};
    const headRaw = { ...previousRaw, ical: head };
    const tempId = `temp-${uid}`;
    // The new series as the list holds one, from what it now says. Taken
    // from the old series, it showed the old description, place and people
    // until the next fetch, and an edit made meanwhile wrote them back.
    const restEntry = mapCalendarEvents(
      [
        {
          ...previousRaw,
          id: tempId,
          uid,
          calendar_id: calendarId,
          ical: rest,
          summary: editEvent.title.trim(),
          title: editEvent.title.trim(),
          description: editEvent.description || '',
          location: editEvent.location || '',
          url: editEvent.url || '',
          timezone: editEvent.timezone || getDefaultTimezone(),
          attendees: editEvent.attendees || '',
          notify: Number(editEvent.notify) || 0,
          reminder: Number(editEvent.notify) || 0,
          start: values.startISO,
          end: values.endISO,
          start_date: values.startISO,
          end_date: values.endISO,
          dtstart: values.startISO,
          dtend: values.endISO,
        },
      ],
      calendarId,
    )[0] as Record<string, unknown>;
    const token = ++pendingMutationToken;
    pendingEventMutations.set(ctx.key, { token, patch: { raw: headRaw }, at: ctx.at });
    pendingEventMutations.set(tempId, { token, patch: restEntry, insert: true, icalUid: uid });
    const showBefore = () => {
      pendingEventMutations.delete(ctx.key);
      pendingEventMutations.delete(tempId);
      allEvents = (allEvents || [])
        .filter((ev) => (ev as Record<string, unknown>).id !== tempId)
        .map((ev) => {
          const e = ev as Record<string, unknown>;
          return isCalendarItem(e, ctx.masterId, ctx.calendarId) ? { ...e, raw: previousRaw } : ev;
        });
      applySelectedEvents();
      persistEventsCache(ctx.calendarId);
    };
    allEvents = [
      ...(allEvents || []).map((ev) => {
        const e = ev as Record<string, unknown>;
        return isCalendarItem(e, ctx.masterId, ctx.calendarId) ? { ...e, raw: headRaw } : ev;
      }),
      restEntry,
    ];
    applySelectedEvents();
    setError('');
    editEventModal = false;
    recurrenceEditPrompt = { open: false, action: null };
    persistEventsCache(ctx.calendarId);

    let created: Record<string, unknown>;
    try {
      created = (await calendarBackend().createEvent(calendarId, rest)) as Record<string, unknown>;
    } catch (err) {
      if (pendingEventMutations.get(tempId)?.token === token) showBefore();
      if (!isDemoBlockedError(err)) {
        setError((err as Error)?.message || i18n.t('ui.calendar.errors.updateEvents'));
      }
      return;
    }
    // (the event itself, or wrapped as a list answer is)
    if (created?.Result && typeof created.Result === 'object') {
      created = created.Result as Record<string, unknown>;
    }
    const realId = String(created?.id || created?.uid || created?.event_id || tempId);
    try {
      await serializeEventWrite(ctx.masterId, () =>
        calendarBackend().updateEvent(ctx.masterId, ctx.calendarId, head),
      );
    } catch (err) {
      // The old series is as it was, so the new one would repeat its
      // occurrences: take it away again.
      await calendarBackend()
        .deleteEvent(realId, calendarId)
        .catch((cleanupErr) => console.warn('[Calendar] could not remove the split', cleanupErr));
      if (pendingEventMutations.get(tempId)?.token === token) showBefore();
      if (!isDemoBlockedError(err)) {
        setError((err as Error)?.message || i18n.t('ui.calendar.errors.updateEvents'));
      }
      return;
    }
    // The account changed while the requests were out
    if (pendingEventMutations.get(tempId)?.token !== token) return;
    pendingEventMutations.delete(ctx.key);
    pendingEventMutations.delete(tempId);
    allEvents = swapCreatedEvent(allEvents, tempId, realId, {
      ...(restEntry.raw as Record<string, unknown>),
      ...(created ? JSON.parse(JSON.stringify(created)) : {}),
      ical: rest,
    });
    applySelectedEvents();
    persistEventsCache(ctx.calendarId);
    if (calendarId !== ctx.calendarId) persistEventsCache(calendarId);
    setSuccess(i18n.t('ui.calendar.toasts.eventsUpdated'));
  };

  // Replace the master in allEvents with the updated ICS so re-expansion
  // sees the change, and close the dialogs right away. The server write
  // uses the same PUT as updateEvent and rolls back if it fails.
  const rewriteMaster = async (
    ctx: NonNullable<ReturnType<typeof resolveRecurrenceContext>>,
    newIcal: string,
    successMessage: string,
    errorMessage: string,
  ) => {
    const previousRaw = (ctx.master.raw as Record<string, unknown> | undefined) || {};
    const patchedRaw = { ...previousRaw, ical: newIcal };
    const token = ++pendingMutationToken;
    pendingEventMutations.set(ctx.key, { token, patch: { raw: patchedRaw }, at: ctx.at });
    allEvents = (allEvents || []).map((ev) => {
      const e = ev as Record<string, unknown>;
      if (!isCalendarItem(e, ctx.masterId, ctx.calendarId)) return ev;
      return { ...e, raw: patchedRaw };
    });
    applySelectedEvents();
    setError('');
    setSuccess(successMessage);
    editEventModal = false;
    showDeleteConfirm = false;
    recurrenceEditPrompt = { open: false, action: null };
    persistEventsCache(ctx.calendarId);

    try {
      await serializeEventWrite(ctx.masterId, () =>
        calendarBackend().updateEvent(ctx.masterId, ctx.calendarId, newIcal),
      );
      if (pendingEventMutations.get(ctx.key)?.token === token) {
        pendingEventMutations.delete(ctx.key);
      }
    } catch (err) {
      // Roll back only if no newer change superseded this one.
      if (pendingEventMutations.get(ctx.key)?.token === token) {
        pendingEventMutations.delete(ctx.key);
        allEvents = (allEvents || []).map((ev) => {
          const e = ev as Record<string, unknown>;
          if (!isCalendarItem(e, ctx.masterId, ctx.calendarId)) return ev;
          return { ...e, raw: previousRaw };
        });
        applySelectedEvents();
        persistEventsCache(ctx.calendarId);
      }
      if (!isDemoBlockedError(err)) {
        setError((err as Error)?.message || errorMessage);
      }
    }
  };

  // "Edit this event" — appends a RECURRENCE-ID override VEVENT to the
  // master's VCALENDAR carrying the user's edits. The original master's
  // RRULE/DTSTART are untouched, so siblings are unaffected.
  const saveOccurrenceOverride = async () => {
    const ctx = resolveRecurrenceContext();
    if (!ctx) {
      setError(i18n.t('ui.calendar.errors.recurringContext'));
      return;
    }
    const isTodo = editEvent.componentType === 'VTODO';
    if (isTodo) {
      // VTODO recurrence overrides aren't yet supported.
      setError(i18n.t('ui.calendar.errors.taskInstanceEdits'));
      return;
    }
    if (!editEvent.title?.trim()) {
      setError(i18n.t('ui.calendar.errors.titleRequired'));
      return;
    }
    // A day of an all-day series stays whole days, as long as it was (the End
    // date input is the series' end here, not this day's).
    let wholeDays: { start: string; end: string } | undefined;
    if (editEvent.allDay) {
      if (!editEvent.date) {
        setError(i18n.t('ui.calendar.errors.dateRequired'));
        return;
      }
      const span = (() => {
        const opened = editEventOpened;
        if (!opened?.allDay || !opened.date) return 0;
        const raw = (findCalendarItemById(String(editEvent.id || ''), openedCalendarId()) ||
          {}) as Record<string, unknown>;
        const first = String(raw.allDayStart || opened.date);
        const last = String(raw.allDayEnd || first);
        const days = Math.round((Date.parse(last) - Date.parse(first)) / 86400000);
        return Number.isFinite(days) && days > 0 ? days : 0;
      })();
      const [y, m, d] = editEvent.date.split('-').map(Number);
      const lastDay = new Date(Date.UTC(y, m - 1, d + span)).toISOString().slice(0, 10);
      const range = buildAllDayRange(editEvent.date, lastDay);
      if (!range) {
        setError(i18n.t('ui.calendar.errors.invalidDate'));
        return;
      }
      wholeDays = { start: range.dtstart, end: range.dtend };
    }
    // Otherwise the day keeps or gets times.
    let times: { start: Date; end: Date } | null = null;
    if (!wholeDays) {
      if (
        !editEvent.date ||
        !editEvent.startTime ||
        !editEvent.endTime ||
        !editEvent.startMeridiem ||
        !editEvent.endMeridiem
      ) {
        setError(i18n.t('ui.calendar.errors.dateTimesRequired'));
        return;
      }
      // The End date input is when the series stops, not this occurrence. It
      // ends the next day at a time not after its start, and stays as many
      // days longer as it was.
      const pastMidnight = (form: typeof editEvent) =>
        isEndAfterStart(form.startTime, form.startMeridiem, form.endTime, form.endMeridiem) ? 0 : 1;
      const item = findCalendarItemById(String(editEvent.id || ''), openedCalendarId());
      const dayOf = (at: unknown) => Date.parse(localDateOf(new Date(at as string)));
      const days =
        editEventOpened && !editEventOpened.allDay
          ? (dayOf(item?.end) - dayOf(item?.start)) / 86400000 - pastMidnight(editEventOpened)
          : 0;
      const endDate = addDaysISO(
        editEvent.date,
        (days > 0 ? Math.round(days) : 0) + pastMidnight(editEvent),
      );
      times = ensureEndAfterStart(
        editEvent.date,
        editEvent.startTime,
        editEvent.startMeridiem,
        editEvent.endTime,
        editEvent.endMeridiem,
        endDate,
      );
      if (!times) {
        setError(i18n.t('ui.calendar.errors.endTimeAfterStart'));
        return;
      }
      // An event with no length (days is then -1) that still has one time
      // keeps none.
      const noLength =
        days < 0 &&
        editEvent.startTime === editEvent.endTime &&
        editEvent.startMeridiem === editEvent.endMeridiem;
      // In the zone that was picked, if one was (see editDeviceClock)
      const zone = editEvent.timezone;
      if (zone && !editDeviceClock(editEvent)) {
        const instantOf = (date: string, time: string, meridiem: string) =>
          zonedWallClockToUTC(date, to24Hour(time, meridiem), zone);
        times = {
          start:
            instantOf(editEvent.date, editEvent.startTime, editEvent.startMeridiem) ?? times.start,
          end: instantOf(endDate, editEvent.endTime, editEvent.endMeridiem) ?? times.end,
        };
      }
      if (noLength) times = { start: times.start, end: times.start };
    }
    try {
      const newIcal = addOverrideToMaster(ctx.masterIcal, ctx.occurrence, {
        summary: editEvent.title.trim(),
        description: editEvent.description || '',
        location: editEvent.location || '',
        url: editEvent.url || '',
        start: times?.start ?? ctx.occurrence,
        end: times?.end ?? ctx.occurrence,
        allDay: wholeDays,
        attendees: parseAttendeeList(editEvent.attendees || ''),
        attendeesBefore: parseAttendeeList(editEventOpened?.attendees || ''),
        reminderMinutes: Number(editEvent.notify) || 0,
      });
      await calendarBackend().updateEvent(ctx.masterId, ctx.calendarId, newIcal);
      // The server has the override now, so close both dialogs before the
      // local re-expansion below. Anything that throws past this point must
      // not leave a stale dialog over a change that already went through.
      editEventModal = false;
      recurrenceEditPrompt = { open: false, action: null };
      // Update the master's stored ICS so re-expansion picks up the
      // override.
      allEvents = (allEvents || []).map((ev) => {
        const e = ev as Record<string, unknown>;
        if (!isCalendarItem(e, ctx.masterId, ctx.calendarId)) return ev;
        const raw = (e.raw as Record<string, unknown> | undefined) || {};
        return { ...e, raw: { ...raw, ical: newIcal } };
      });
      applySelectedEvents();
      setError('');
      setSuccess(i18n.t('ui.calendar.toasts.occurrenceUpdated'));
    } catch (err) {
      if (!isDemoBlockedError(err)) {
        setError((err as Error)?.message || i18n.t('ui.calendar.errors.updateOccurrence'));
      }
    }
  };

  // Route the user's choice from the prompt to the correct handler.
  const applyRecurrenceChoice = (choice: 'this' | 'following' | 'all') => {
    const action = recurrenceEditPrompt.action;
    if (choice === 'following') {
      if (action === 'delete') return deleteOccurrenceAndFollowing();
      if (action === 'save' && !isCustomRecurrence && editEvent.componentType !== 'VTODO') {
        return saveOccurrenceAndFollowing();
      }
      return;
    }
    if (action === 'save') {
      if (choice === 'this') return saveOccurrenceOverride();
      if (choice === 'all') {
        if (seriesSaveBlocked) return;
        recurrenceEditPrompt = { open: false, action: null };
        return updateEvent();
      }
    } else if (action === 'delete') {
      if (choice === 'this') return deleteOccurrenceOnly();
      if (choice === 'all') {
        recurrenceEditPrompt = { open: false, action: null };
        showDeleteConfirm = true;
        return;
      }
    }
  };

  let confirmingDiscard = $state(false);
  const closeModals = (force = false) => {
    if (!force && modalDirty) {
      confirmingDiscard = true;
      return;
    }

    newEventModal = false;
    editEventModal = false;
    showDeleteConfirm = false;
    modalDirty = false;
  };

  const handleModalKeydown = (e: KeyboardEvent) => {
    if (e.key === 'Tab') {
      trapFocus(e, newEventModalRef);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeModals();
    } else if (
      e.key === 'Enter' &&
      !e.shiftKey &&
      (e.target as HTMLElement).tagName !== 'TEXTAREA'
    ) {
      if ((e.target as HTMLElement).id === 'event-title') {
        e.preventDefault();
        applyParsedTitle();
        attemptSaveNewEvent();
      }
    }
  };

  const autoExpand = (textarea: HTMLTextAreaElement | null) => {
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = textarea.scrollHeight + 'px';
  };

  const getCurrentScheduleXView = (): string => {
    const app = (calendarInstance as unknown as { $app?: Record<string, unknown> })?.$app;
    const calendarState = app?.calendarState as { view?: { value?: string } } | undefined;
    return calendarState?.view?.value || '';
  };

  const getCurrentScheduleXRangeStart = (): Date | null => {
    const app = (calendarInstance as unknown as { $app?: Record<string, unknown> })?.$app;
    const calendarState = app?.calendarState as
      { range?: { value?: { start?: string } } } | undefined;
    const start = calendarState?.range?.value?.start;
    if (!start) return null;
    const datePart = String(start).split(' ')[0];
    const [y, m, d] = datePart.split('-').map(Number);
    if (!y || !m || !d) return null;
    return new Date(y, m - 1, d);
  };

  const navigateSchedulePeriod = (direction: 'prev' | 'next') => {
    const app = (calendarInstance as unknown as { $app?: Record<string, unknown> })?.$app;
    const calendarState = app?.calendarState as { setRange?: (date: string) => void } | undefined;
    const datePickerState = app?.datePickerState as
      { selectedDate?: { value: string } } | undefined;
    if (!calendarState?.setRange) return;
    const view = getCurrentScheduleXView();
    const anchor = getCurrentScheduleXRangeStart();
    if (!anchor) return;
    const sign = direction === 'next' ? 1 : -1;
    const target = new Date(anchor);
    if (view === 'day') {
      target.setDate(target.getDate() + sign);
    } else if (view === 'month-grid' || view === 'month-agenda') {
      // The phone's month (month-agenda) moved a week, still the same month.
      // And the range starts on the grid's first day, often in the month
      // before, so a month on from there could be the month on screen: step
      // from the 1st of the month the middle of the grid is in.
      target.setDate(target.getDate() + 14);
      target.setDate(1);
      target.setMonth(target.getMonth() + sign);
    } else {
      target.setDate(target.getDate() + 7 * sign);
    }
    const y = target.getFullYear();
    const m = String(target.getMonth() + 1).padStart(2, '0');
    const d = String(target.getDate()).padStart(2, '0');
    const next = `${y}-${m}-${d}`;
    // Update the date picker's selectedDate so the header dropdown stays in sync;
    // schedule-x's internal effect cascades this to calendarState.setRange.
    if (datePickerState?.selectedDate) {
      datePickerState.selectedDate.value = next;
    } else {
      calendarState.setRange(next);
    }
  };

  let swipeStartX = 0;
  let swipeStartY = 0;
  let swipeActive = false;
  const SWIPE_THRESHOLD_PX = 60;
  const SWIPE_HORIZONTAL_DEADZONE =
    '.sx__time-grid-event, .sx__month-grid-event, .sx__date-grid-event, ' +
    '.sx__month-agenda-event, ' +
    '.time-dropdown, [role="dialog"], [data-dropdown], input, select, button';

  const isCalendarModalOpen = () =>
    newEventModal || editEventModal || showDeleteConfirm || newCalendarModal || deleteCalendarModal;

  const onCalendarTouchStart = (e: TouchEvent) => {
    // (a touch that returns early below must not reuse the last one's start)
    swipeStartX = 0;
    swipeActive = false;
    if (isCalendarModalOpen()) return;
    if (!e.touches || e.touches.length !== 1) return;
    const target = e.target as HTMLElement | null;
    // (a day in the phone's month view is a button, and the days fill most
    // of the screen: a swipe across them moves the month, a tap picks a day)
    const own = target?.closest?.(SWIPE_HORIZONTAL_DEADZONE);
    if (own && !own.matches('.sx__month-agenda-day')) return;
    // A swipe from the left edge is the app's back gesture, not a move to the
    // previous period.
    if (isEdgeSwipeStart(e.touches[0].clientX)) return;
    swipeStartX = e.touches[0].clientX;
    swipeStartY = e.touches[0].clientY;
    swipeActive = false;
  };

  const onCalendarTouchMove = (e: TouchEvent) => {
    if (!e.touches || e.touches.length !== 1 || !swipeStartX) return;
    const dx = e.touches[0].clientX - swipeStartX;
    const dy = e.touches[0].clientY - swipeStartY;
    if (!swipeActive && Math.abs(dx) > 15 && Math.abs(dx) > Math.abs(dy) * 2) {
      swipeActive = true;
    }
  };

  // A touch the system takes (the home indicator, Control Center) ends in
  // touchcancel, and that swipe is dropped: ending it like touchend moved the
  // calendar a week or month while the user was leaving the app.
  const onCalendarTouchCancel = () => {
    swipeStartX = 0;
    swipeStartY = 0;
    swipeActive = false;
  };

  const onCalendarTouchEnd = (e: TouchEvent) => {
    if (!swipeActive || !swipeStartX) {
      swipeStartX = 0;
      swipeStartY = 0;
      swipeActive = false;
      return;
    }
    const touch = e.changedTouches?.[0];
    if (touch) {
      const dx = touch.clientX - swipeStartX;
      if (Math.abs(dx) > SWIPE_THRESHOLD_PX) {
        navigateSchedulePeriod(dx > 0 ? 'prev' : 'next');
      }
    }
    swipeStartX = 0;
    swipeStartY = 0;
    swipeActive = false;
  };

  onMount(() => {
    hasMounted = true;

    const handleResize = () => {
      viewportWidth = window.innerWidth;
    };
    window.addEventListener('resize', handleResize);

    // A change from the tasks view reloads only while Calendar is on screen:
    // a hidden Calendar loads again when it is next shown.
    let tasksChangeTimer: ReturnType<typeof setTimeout> | null = null;
    const handleExternalChange = (event: Event) => {
      if (!hasMounted) return;
      const source = (event as CustomEvent<{ source?: string }>).detail?.source;
      if (source === 'tasks') {
        if (!isActive) return;
        if (tasksChangeTimer) clearTimeout(tasksChangeTimer);
        tasksChangeTimer = setTimeout(() => {
          tasksChangeTimer = null;
          loadEventsForSelection(true).catch(() => {});
        }, 600);
        return;
      }
      loadEventsForSelection(true).catch(() => {});
    };
    window.addEventListener('webmail:calendar-events-changed', handleExternalChange);

    const mediaQuery =
      typeof window !== 'undefined' && window.matchMedia
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    const handleThemePreference = (event: MediaQueryListEvent | MediaQueryList) => {
      prefersDark = event?.matches ?? mediaQuery?.matches ?? false;
    };
    if (mediaQuery) {
      handleThemePreference(mediaQuery);
      if (mediaQuery.addEventListener) {
        mediaQuery.addEventListener('change', handleThemePreference);
      }
    }

    // Granular merge for remote (websocket-driven) calendar changes. DELETE
    // is the only one we can do without a server-side payload upgrade — the
    // event id is present in the WS notification, so we just remove it from
    // local state without a full re-fetch. CREATE / UPDATE re-fetch events
    // for the active selection (force=true bypasses the cached event list);
    // load() alone only loads the calendar list, not the events, which is
    // why events created outside the app didn't appear here even though
    // notifications fired for them.
    const applyRemoteChange = (detail: { type?: string; payload?: unknown }) => {
      const t = detail?.type;
      const data = detail?.payload as Record<string, unknown> | undefined;
      if (!t || !data) {
        loadEventsForSelection(true).catch(() => {});
        return;
      }
      if (t === 'calendarEventDeleted') {
        const id = (data.event_id || data.uid || data.id) as string | undefined;
        if (id) {
          const calendarId = calendarIdOf(data);
          allEvents = allEvents.filter((ev) => {
            const e = ev as Record<string, unknown>;
            if (calendarId && calendarIdOf(e) && calendarIdOf(e) !== calendarId) return true;
            return e.id !== id && e.uid !== id;
          });
          applySelectedEvents();
          return;
        }
      }
      loadEventsForSelection(true).catch(() => {});
    };

    registerApi?.({
      reload: load,
      prefillQuickEvent,
      applyRemoteChange,
    } as unknown as CalendarApi);
    if (isActive) {
      load();
    }

    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('webmail:calendar-events-changed', handleExternalChange);
      if (mediaQuery) {
        if (mediaQuery.removeEventListener) {
          mediaQuery.removeEventListener('change', handleThemePreference);
        }
      }
    };
  });

  let lastThemeSet = '';
  $effect(() => {
    if (calendarInstance) {
      const themeVal = calendarIsDark ? 'dark' : 'light';
      if (themeVal !== lastThemeSet) {
        lastThemeSet = themeVal;
        calendarInstance.setTheme(themeVal);
      }
    }
  });

  let initialLoadTriggered = false;
  $effect(() => {
    if (hasMounted && isActive && !loading && !calendarsLoaded && !initialLoadTriggered) {
      initialLoadTriggered = true;
      load();
    }
  });
</script>

<Tooltip.Provider>
  <div class="calendar-page flex flex-col h-full">
    <div
      class="flex h-14 items-center justify-between gap-3 px-4 shrink-0"
      data-fe-page-header
      data-tauri-drag-region={$titlebarOverlay ? '' : undefined}
      style="padding-top: env(safe-area-inset-top, 0px); box-sizing: content-box;"
    >
      <div class="flex items-center gap-3 min-w-0">
        <Button
          variant="ghost"
          size="icon"
          onclick={() => navigate?.('/mailbox')}
          aria-label={$t('common.back')}
          data-fe-back
        >
          <ChevronLeft class="h-5 w-5" />
        </Button>
        <div class="min-w-0">
          <h1 class="text-lg font-semibold truncate" data-testid="calendar-header">
            {$t('nav.calendar')}
          </h1>
          <span
            class="text-xs text-muted-foreground truncate block"
            title={$t('ui.calendar.storedPrivately')}
          >
            {activeEmail || getCalendarLabel(activeCalendar())}
          </span>
        </div>
      </div>
      <div class="flex items-center gap-2">
        {#if !isMobile && !showSidebar && calendars.length > 0}
          <DropdownMenu.Root bind:open={filterMenuOpen}>
            <DropdownMenu.Trigger>
              {#snippet child({ props })}
                <Button variant="ghost" class="calendar-filter gap-1.5" {...props}>
                  <span>{calendarFilterLabel}</span>
                  <ChevronDown class="h-4 w-4" />
                </Button>
              {/snippet}
            </DropdownMenu.Trigger>
            <DropdownMenu.Content align="end" class="min-w-[260px] max-h-[320px] overflow-y-auto">
              {#each calendars as cal, index}
                {@const calId = getCalendarId(cal)}
                {#if calId}
                  <DropdownMenu.CheckboxItem
                    checked={selectedCalendarIds.includes(calId as string)}
                    onCheckedChange={() => toggleCalendarSelection(calId as string)}
                    closeOnSelect={false}
                    class="pe-1"
                  >
                    <span
                      class="mr-2 h-2.5 w-2.5 shrink-0 rounded-full"
                      style="background: {resolveCalendarColor(cal, index)}"
                    ></span>
                    <span class="truncate flex-1">{getCalendarLabel(cal)}</span>
                    <button
                      type="button"
                      class="ml-2 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                      aria-label={$t('ui.calendar.deleteCalendarNamed', {
                        name: getCalendarLabel(cal),
                      })}
                      onpointerdown={(e) => e.stopPropagation()}
                      onclick={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        openDeleteCalendarModal(calId as string);
                      }}
                    >
                      <Trash2 class="h-3.5 w-3.5" />
                    </button>
                  </DropdownMenu.CheckboxItem>
                {/if}
              {/each}
            </DropdownMenu.Content>
          </DropdownMenu.Root>
        {/if}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <Button
                variant="ghost"
                size="icon"
                aria-label={$t('ui.calendar.menu.label')}
                {...props}
                data-tooltip={$t('ui.calendar.menu.label')}
                data-tooltip-position="bottom"
              >
                <MoreVertical class="h-5 w-5" />
              </Button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="min-w-[200px]">
            <DropdownMenu.Item
              disabled={!activeCalendar()}
              onclick={() => openNewEvent(new Date())}
            >
              <Plus class="mr-2 h-4 w-4" />
              <span>{$t('ui.calendar.menu.newEvent')}</span>
            </DropdownMenu.Item>
            {#if isMobile && calendars.length > 0}
              <DropdownMenu.Item onclick={() => (calendarsModalOpen = true)}>
                <CalendarIcon class="mr-2 h-4 w-4" />
                <span>{$t('ui.calendar.calendars')}</span>
              </DropdownMenu.Item>
            {/if}
            <DropdownMenu.Item
              onclick={() => {
                filterMenuOpen = false;
                newCalendarModal = true;
              }}
            >
              <CalendarIcon class="mr-2 h-4 w-4" />
              <span>{$t('ui.calendar.createCalendar')}</span>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              onclick={async () => {
                const files = await pickFiles({ accept: '.ics,text/calendar' }).catch((err) => {
                  // The native macOS picker can return nil (see file-picker.ts).
                  // Surface a toast and do NOT fall through to the HTML <input>
                  // below — on Tauri that can SIGABRT the WKWebView the same way.
                  toasts?.show?.(i18n.t('ui.calendar.filePickerFailed'), 'error');
                  console.error('[calendar] ICS picker failed', err);
                  return 'picker-error' as const;
                });
                if (files === 'picker-error') return;
                if (files) {
                  importICS(files);
                  return;
                }
                document.getElementById('import-ics-input')?.click();
              }}
            >
              <Import class="mr-2 h-4 w-4" />
              <span>{$t('ui.calendar.menu.importCalendar')}</span>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
        <input
          id="import-ics-input"
          type="file"
          accept=".ics,text/calendar"
          onchange={importICS}
          class="hidden"
        />
      </div>
    </div>

    {#if error}
      <Alert.Root variant="destructive" class="mx-4 mt-3">
        <AlertTriangle class="h-4 w-4" />
        <Alert.Description>{error}</Alert.Description>
      </Alert.Root>
    {/if}

    <div class="flex items-center gap-1 border-b border-border px-4 pt-1 shrink-0">
      <button
        type="button"
        class="px-3 py-2 text-sm font-medium border-b-2 transition-colors
          {currentSection === 'calendar'
          ? 'border-primary text-foreground'
          : 'border-transparent text-muted-foreground hover:text-foreground'}"
        onclick={() => (currentSection = 'calendar')}
      >
        {$t('nav.calendar')}
      </button>
      <button
        type="button"
        class="px-3 py-2 text-sm font-medium border-b-2 transition-colors
          {currentSection === 'tasks'
          ? 'border-primary text-foreground'
          : 'border-transparent text-muted-foreground hover:text-foreground'}"
        onclick={() => (currentSection = 'tasks')}
      >
        {$t('nav.tasks')}
      </button>
      {#if showViewChips && currentSection === 'calendar' && calendarInstance}
        <ChoiceChips
          name="calendar-view"
          label={$t('ui.calendar.views.label')}
          class="ml-auto pb-1"
          value={scheduleViewChip}
          onchange={setScheduleView}
          options={[
            { value: 'day', label: $t('ui.calendar.views.day') },
            { value: 'week', label: $t('ui.calendar.views.week') },
            { value: 'month-grid', label: $t('ui.calendar.views.month') },
          ].map((option) => ({
            ...option,
            attrs: { 'data-testid': `calendar-view-${option.value}` },
          }))}
        />
      {/if}
    </div>

    <div class="flex flex-1 min-h-0">
      {#if showSidebar && currentSection === 'calendar'}
        <aside class="calendar-sidebar" data-testid="calendar-sidebar">
          <Button
            class="calendar-sidebar-new w-full gap-2"
            data-testid="calendar-sidebar-new-event"
            disabled={!activeCalendar()}
            onclick={() => openNewEvent(new Date())}
          >
            <Plus class="h-4 w-4" />
            <span>{$t('ui.calendar.menu.newEvent')}</span>
          </Button>

          <MiniMonth
            selected={scheduleSelectedDay}
            rangeStart={scheduleView === 'day' ? null : scheduleRange?.start}
            rangeEnd={scheduleView === 'day' ? null : scheduleRange?.end}
            firstDayOfWeek={$startWeekOnSunday ? 0 : 1}
            locale={i18n.getShortFormattingLocale() || 'en-US'}
            previousLabel={$t('ui.calendar.views.previousMonth')}
            nextLabel={$t('ui.calendar.views.nextMonth')}
            onSelect={goToScheduleDate}
          />

          <div class="calendar-sidebar-heading">
            <span>{$t('ui.calendar.calendars')}</span>
            <button
              type="button"
              aria-label={$t('ui.calendar.createCalendar')}
              data-tooltip={$t('ui.calendar.createCalendar')}
              data-tooltip-position="left"
              data-testid="calendar-sidebar-new-calendar"
              onclick={() => (newCalendarModal = true)}
            >
              <Plus class="h-3.5 w-3.5" />
            </button>
          </div>
          <ul
            class="calendar-sidebar-list"
            aria-label={$t('ui.calendar.calendars')}
            data-testid="calendar-sidebar-calendars"
          >
            {#each calendars as cal, index}
              {@const calId = getCalendarId(cal) as string}
              {#if calId}
                {@const checked = selectedCalendarIds.includes(calId)}
                {@const color = resolveCalendarColor(cal, index)}
                <li>
                  <button
                    type="button"
                    class="calendar-sidebar-item"
                    role="checkbox"
                    aria-checked={checked}
                    onclick={() => toggleCalendarSelection(calId)}
                  >
                    <span
                      class="calendar-sidebar-check"
                      style={checked
                        ? `background:${color};border-color:${color}`
                        : `border-color:${color}`}
                      aria-hidden="true"
                    >
                      {#if checked}
                        <Check class="size-3" strokeWidth={3.5} />
                      {/if}
                    </span>
                    <span class="truncate">{getCalendarLabel(cal)}</span>
                  </button>
                  <button
                    type="button"
                    class="calendar-sidebar-delete"
                    aria-label={$t('ui.calendar.deleteCalendarNamed', {
                      name: getCalendarLabel(cal),
                    })}
                    data-tooltip={$t('ui.calendar.deleteCalendar.confirm')}
                    data-tooltip-position="left"
                    onclick={() => openDeleteCalendarModal(calId)}
                  >
                    <Trash2 class="h-3.5 w-3.5" />
                  </button>
                </li>
              {/if}
            {/each}
          </ul>
        </aside>
      {/if}
      <div
        class="calendar-content fe-mobile-page-scroll fe-above-footer flex-1 flex flex-col p-4 min-h-0 min-w-0"
      >
        {#if currentSection === 'tasks' && compactTasks}
          <TasksCompact active={isActive} {navigate} {toasts} />
        {:else if loading}
          <div class="flex items-center justify-center h-64 text-muted-foreground">
            {$t('ui.calendar.loading')}
          </div>
        {:else if currentSection === 'tasks'}
          <div class="flex items-center justify-between gap-2 pb-3 shrink-0">
            <Select.Root
              type="single"
              value={$tasksSort}
              onValueChange={(v) => handleTaskSortChange(v)}
            >
              <Select.Trigger class="h-8 w-[180px] text-xs" aria-label={$t('ui.tasks.sortLabel')}>
                <span class="truncate">{$t('ui.tasks.sortValue', { label: taskSortLabel })}</span>
              </Select.Trigger>
              <Select.Content>
                {#each TASK_SORT_OPTIONS as opt}
                  <Select.Item value={opt.value}>{opt.label}</Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
            <Button
              size="sm"
              variant="outline"
              onclick={() => openNewTask(new Date())}
              disabled={!activeCalendar()}
            >
              <Plus class="h-4 w-4 mr-1" />
              {$t('ui.tasks.newTask')}
            </Button>
          </div>
          <div
            class="fe-mobile-page-scroll fe-above-footer flex-1 overflow-y-auto"
            data-testid="tasks-list"
          >
            <TasksList
              tasks={tasksList as Record[]}
              onSelect={(task) => openEditEvent(task)}
              onToggleComplete={(task) => setTaskCompletion(task, !isCompletedTask(task))}
              {resolveTaskColor}
              isCompleted={(task) => isCompletedTask(task)}
            />
          </div>
        {:else if calendarInstance}
          <div
            class="sx-wrapper"
            class:is-dark={calendarIsDark}
            class:hide-view-selection={showViewChips}
            data-testid="calendar-ready"
            ontouchstart={onCalendarTouchStart}
            ontouchmove={onCalendarTouchMove}
            ontouchend={onCalendarTouchEnd}
            ontouchcancel={onCalendarTouchCancel}
          >
            <ScheduleXCalendar calendarApp={calendarInstance} />
          </div>
        {:else if calendarsLoaded && !calendars.length}
          <div class="flex flex-col items-center justify-center h-64 text-muted-foreground gap-3">
            <CalendarIcon class="h-10 w-10 opacity-50" />
            <p class="text-sm">{$t('ui.calendar.empty.title')}</p>
            <p class="text-xs">
              {$t('ui.calendar.empty.hint')}
            </p>
            <Button
              variant="outline"
              onclick={() => {
                newCalendarModal = true;
              }}
            >
              <Plus class="mr-2 h-4 w-4" />
              {$t('ui.calendar.createCalendar')}
            </Button>
          </div>
        {:else}
          <div class="flex items-center justify-center h-64 text-muted-foreground">
            {$t('ui.calendar.initializing')}
          </div>
        {/if}
      </div>
    </div>
    <!-- Keeps the line above the home indicator in the installed web app on
         iPhone and iPad; the native apps inset the web view, so this adds 0 there. -->
    <div
      class="flex items-center gap-2 border-t border-border bg-muted/50 px-4 py-2 text-xs text-muted-foreground shrink-0"
      style="padding-bottom: calc(0.5rem + var(--sai-bottom, env(safe-area-inset-bottom, 0px)))"
    >
      <Info class="h-3.5 w-3.5 shrink-0" />
      <span>{$t('ui.calendar.privacyNote')}</span>
    </div>
  </div>
  <datalist id="attendee-suggestions">
    {#each attendeeOptions as option (option.email)}
      <option value={option.email} label={option.name || option.email}></option>
    {/each}
  </datalist>

  <Dialog.Root bind:open={() => newEventModal, () => closeModals()}>
    <!-- The fields scroll; the title and Save stay on screen. -->
    <Dialog.Content
      class="fe-event-dialog sm:max-w-[520px] overflow-x-hidden [&>*]:min-w-0"
      onkeydown={handleModalKeydown}
      escapeKeydownBehavior="ignore"
    >
      <div class="sr-only" aria-live="polite" aria-atomic="true">{modalAnnouncement}</div>
      <Dialog.Header>
        <Dialog.Title>
          {newEvent.componentType === 'VTODO'
            ? $t('ui.calendar.modal.newTask')
            : $t('ui.calendar.modal.newEvent')}
        </Dialog.Title>
      </Dialog.Header>
      <div class="fe-event-dialog-body space-y-4 py-4" bind:this={newEventModalRef}>
        {#if calendars.length > 1}
          <div class="space-y-2">
            <Label>{$t('nav.calendar')}</Label>
            <Select.Root
              type="single"
              value={newEvent.calendarId}
              onValueChange={(v) => {
                if (v) {
                  newEvent.calendarId = v;
                  modalDirty = true;
                  setActiveCalendarId(v);
                }
              }}
            >
              <Select.Trigger class="w-full">
                {getCalendarLabel(getCalendarById(newEvent.calendarId)) ||
                  $t('ui.calendar.modal.selectCalendar')}
              </Select.Trigger>
              <Select.Content>
                {#each calendars as cal}
                  {@const calId = getCalendarId(cal)}
                  {#if calId}
                    <Select.Item
                      value={calId as string}
                      disabled={cannotTake(cal, newEvent.componentType)}
                    >
                      {getCalendarLabel(cal)}{calendarNote(cal, newEvent.componentType)}
                    </Select.Item>
                  {/if}
                {/each}
              </Select.Content>
            </Select.Root>
          </div>
        {/if}
        <div class="space-y-2">
          <Label for="event-title">{$t('ui.calendar.modal.title')}</Label>
          <Input
            id="event-title"
            type="text"
            placeholder={$t('ui.calendar.modal.titlePlaceholder')}
            bind:value={newEvent.title}
            onblur={handleTitleBlur}
            oninput={() => {
              modalDirty = true;
              if (titleError) titleError = '';
            }}
            autocomplete="off"
            aria-invalid={!!titleError}
          />
          {#if titleError}
            <p class="text-xs text-destructive">{titleError}</p>
          {/if}
        </div>
        {#if newEvent.componentType === 'VTODO'}
          {#if !newEvent.hasDate}
            <button
              type="button"
              class="text-sm font-medium text-muted-foreground hover:text-foreground"
              onclick={() => {
                newEvent.hasDate = true;
                modalDirty = true;
              }}
            >
              {$t('ui.calendar.modal.addDueDate')}
            </button>
          {:else}
            <div class="space-y-2">
              <Label for="event-date">{$t('ui.calendar.modal.dueDate')}</Label>
              <div class="flex items-center gap-2">
                <Input
                  id="event-date"
                  type="date"
                  data-native-picker
                  onclick={openNativePicker}
                  class="flex-1"
                  bind:value={newEvent.date}
                  onchange={(e) => {
                    newEvent.date = e.currentTarget.value;
                    modalDirty = true;
                  }}
                />
                <button
                  type="button"
                  class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                  aria-label={$t('ui.calendar.modal.removeDueDate')}
                  onclick={() => {
                    newEvent.hasDate = false;
                    newEvent.hasTime = false;
                    modalDirty = true;
                  }}
                  data-tooltip={$t('ui.calendar.modal.removeDueDate')}
                >
                  <X class="h-4 w-4" />
                </button>
              </div>
            </div>
            {#if !newEvent.hasTime}
              <button
                type="button"
                class="text-sm font-medium text-muted-foreground hover:text-foreground"
                onclick={() => {
                  newEvent.hasTime = true;
                  modalDirty = true;
                }}
              >
                {$t('ui.calendar.modal.addTime')}
              </button>
            {/if}
          {/if}
        {:else}
          <div class="grid grid-cols-2 gap-4">
            <div class="space-y-2">
              <Label for="event-date">{$t('ui.calendar.modal.startDate')}</Label>
              <Input
                id="event-date"
                type="date"
                data-native-picker
                onclick={openNativePicker}
                bind:value={newEvent.date}
                onchange={(e) => applyStartDateChange(newEvent, e.currentTarget.value)}
              />
            </div>
            <div class="space-y-2">
              <Label for="event-end-date">
                {newEvent.recurrence.mode !== 'none' && newEvent.recurrence.mode !== 'custom'
                  ? $t('ui.calendar.modal.repeatUntil')
                  : $t('ui.calendar.modal.endDate')}
              </Label>
              <Input
                id="event-end-date"
                type="date"
                data-native-picker
                onclick={openNativePicker}
                min={newEvent.date}
                bind:value={newEvent.endDate}
                onchange={(e) => {
                  newEvent.endDate = e.currentTarget.value;
                  modalDirty = true;
                  // When recurring, the End date input means UNTIL (the
                  // recurrence stops here). Sync the spec so buildRrule
                  // emits UNTIL, and the live preview reflects it.
                  syncRecurrenceUntilFromEndDate(newEvent);
                }}
              />
            </div>
          </div>
          <label class="flex items-center gap-2 cursor-pointer text-sm">
            <Checkbox
              checked={newEvent.allDay}
              onCheckedChange={(v) => {
                newEvent.allDay = !!v;
                modalDirty = true;
              }}
            />
            <span>{$t('ui.calendar.modal.allDay')}</span>
          </label>
        {/if}
        {#if newEvent.componentType === 'VTODO' && newEvent.hasDate && newEvent.hasTime}
          <div class="space-y-2">
            <Label>{$t('common.time')}</Label>
            <div class="flex items-center gap-2">
              <Input
                type="time"
                data-native-picker
                onclick={openNativePicker}
                class="flex-1"
                value={to24Hour(newEvent.startTime, newEvent.startMeridiem)}
                oninput={(e) => {
                  const v = (e.target as HTMLInputElement).value;
                  const { time, meridiem } = to12Hour(v);
                  newEvent = { ...newEvent, startTime: time, startMeridiem: meridiem };
                  modalDirty = true;
                }}
              />
              <button
                type="button"
                class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label={$t('ui.calendar.modal.removeTime')}
                onclick={() => {
                  newEvent.hasTime = false;
                  modalDirty = true;
                }}
                data-tooltip={$t('ui.calendar.modal.removeTime')}
              >
                <X class="h-4 w-4" />
              </button>
            </div>
          </div>
        {/if}
        {#if newEvent.componentType === 'VTODO' && newEvent.hasDate}
          <div class="space-y-2">
            <Label>{$t('ui.calendar.modal.remindMe')}</Label>
            <div class="flex flex-wrap gap-1.5">
              {#each REMINDER_OPTIONS as opt (opt.value)}
                <button
                  type="button"
                  class={`inline-flex h-8 items-center px-3 text-xs rounded-full border transition-colors ${
                    Number(newEvent.notify || 0) === opt.value
                      ? 'bg-primary text-primary-foreground border-primary'
                      : 'bg-background text-muted-foreground border-border hover:bg-accent hover:text-foreground'
                  }`}
                  onclick={() => {
                    newEvent.notify = opt.value;
                    modalDirty = true;
                  }}
                >
                  {opt.label}
                </button>
              {/each}
            </div>
          </div>
        {/if}
        {#if newEvent.componentType !== 'VTODO' && !newEvent.allDay}
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div class="space-y-2">
              <Label>{$t('ui.calendar.modal.startTime')}</Label>
              <Input
                type="time"
                data-native-picker
                onclick={openNativePicker}
                value={to24Hour(newEvent.startTime, newEvent.startMeridiem)}
                oninput={(e) => {
                  const v = (e.target as HTMLInputElement).value;
                  const { time, meridiem } = to12Hour(v);
                  newEvent = { ...newEvent, startTime: time, startMeridiem: meridiem };
                  modalDirty = true;
                  handleStartTimeChange();
                }}
              />
            </div>
            <div class="space-y-2">
              <Label>{$t('ui.calendar.modal.endTime')}</Label>
              <Input
                type="time"
                data-native-picker
                onclick={openNativePicker}
                value={to24Hour(newEvent.endTime, newEvent.endMeridiem)}
                oninput={(e) => {
                  const v = (e.target as HTMLInputElement).value;
                  const { time, meridiem } = to12Hour(v);
                  newEvent = { ...newEvent, endTime: time, endMeridiem: meridiem };
                  modalDirty = true;
                  handleEndTimeChange();
                }}
              />
            </div>
          </div>
        {/if}
        {#if newEvent.componentType !== 'VTODO' && newEvent.date}
          <div class="space-y-2">
            <Label>{$t('ui.calendar.modal.repeats')}</Label>
            <div class="flex flex-wrap gap-1.5">
              {#each RECURRENCE_OPTIONS as opt (opt.value)}
                <button
                  type="button"
                  class={`inline-flex h-8 items-center px-3 text-xs rounded-full border transition-colors ${
                    newEvent.recurrence.mode === opt.value
                      ? 'bg-primary text-primary-foreground border-primary'
                      : 'bg-background text-muted-foreground border-border hover:bg-accent hover:text-foreground'
                  }`}
                  onclick={() => {
                    // Re-interpret End date for the new mode: when
                    // recurring, End date means UNTIL (the recurrence
                    // stops here); when 'none' it's the event's span.
                    setRepeats(newEvent, opt.value);
                  }}
                >
                  {opt.label}
                </button>
              {/each}
            </div>
            {#if newRecurrenceDescription}
              <p class="text-xs text-muted-foreground">{newRecurrenceDescription}</p>
            {/if}
          </div>
          <div class="space-y-2">
            <Label>{$t('ui.calendar.modal.remindMe')}</Label>
            <div class="flex flex-wrap gap-1.5">
              {#each REMINDER_OPTIONS as opt (opt.value)}
                <button
                  type="button"
                  class={`inline-flex h-8 items-center px-3 text-xs rounded-full border transition-colors ${
                    Number(newEvent.notify || 0) === opt.value
                      ? 'bg-primary text-primary-foreground border-primary'
                      : 'bg-background text-muted-foreground border-border hover:bg-accent hover:text-foreground'
                  }`}
                  onclick={() => {
                    newEvent.notify = opt.value;
                    modalDirty = true;
                  }}
                >
                  {opt.label}
                </button>
              {/each}
            </div>
          </div>
        {/if}
        <div class="space-y-2">
          <Label for="event-description">{$t('ui.calendar.modal.description')}</Label>
          {#if containsHtml(newEvent.description) && !newEvent._editingRawDescription}
            <div
              class="prose prose-sm dark:prose-invert max-w-none min-w-0 p-3 border border-border rounded-md bg-muted/30 max-h-[200px] overflow-y-auto overflow-x-hidden [contain:paint] break-words wrap-anywhere [overflow-wrap:anywhere] [&_pre]:whitespace-pre-wrap [&_pre]:break-all [&_img]:max-w-full [&_table]:block [&_table]:overflow-x-auto"
            >
              {@html sanitizeDescription(newEvent.description)}
            </div>
            <button
              type="button"
              class="text-xs text-muted-foreground hover:text-foreground"
              onclick={() => {
                newEvent._editingRawDescription = true;
              }}
            >
              {$t('ui.calendar.modal.editSource')}
            </button>
          {:else}
            <Textarea
              id="event-description"
              rows={3}
              placeholder={$t('ui.calendar.modal.descriptionPlaceholder')}
              bind:value={newEvent.description}
              bind:this={descriptionRef}
              oninput={(e) => {
                autoExpand(e.currentTarget as HTMLTextAreaElement);
                modalDirty = true;
              }}
              class="min-h-[60px] max-h-[200px] resize-none"
            />
          {/if}
        </div>

        {#if newEvent.componentType !== 'VTODO'}
          <Separator />

          <button
            type="button"
            class="flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors"
            onclick={() => (optionalFieldsExpanded = !optionalFieldsExpanded)}
          >
            {#if optionalFieldsExpanded}
              <ChevronDown class="h-4 w-4" />
            {:else}
              <ChevronRight class="h-4 w-4" />
            {/if}
            <span>{$t('ui.calendar.modal.moreDetails')}</span>
            {#if !optionalFieldsExpanded && (newEvent.location || newEvent.url || newEvent.timezone || newEvent.attendees)}
              <span class="ml-1 text-fg-link">•</span>
            {/if}
          </button>

          {#if optionalFieldsExpanded}
            <div class="space-y-4 pl-6">
              <div class="space-y-2">
                <Label>{$t('ui.calendar.modal.location')}</Label>
                <Input
                  type="text"
                  placeholder={$t('ui.calendar.modal.locationPlaceholder')}
                  bind:value={newEvent.location}
                  oninput={() => (modalDirty = true)}
                />
              </div>
              <div class="space-y-2">
                <Label>{$t('ui.calendar.modal.url')}</Label>
                <Input
                  type="url"
                  placeholder="https://"
                  bind:value={newEvent.url}
                  oninput={() => (modalDirty = true)}
                />
              </div>
              <div class="space-y-2">
                <Label for="new-event-timezone">{$t('ui.calendar.modal.timezone')}</Label>
                <TimezoneCombobox
                  id="new-event-timezone"
                  bind:value={newEvent.timezone}
                  onChange={() => (modalDirty = true)}
                />
              </div>
              <div class="space-y-2">
                <Label for="new-event-attendee-input">{$t('ui.calendar.modal.attendees')}</Label>
                <div class="flex gap-2">
                  <Input
                    id="new-event-attendee-input"
                    type="text"
                    inputmode="email"
                    autocapitalize="off"
                    autocorrect="off"
                    spellcheck="false"
                    autocomplete="off"
                    list="attendee-suggestions"
                    placeholder="email@example.com"
                    aria-invalid={attendeeError ? 'true' : undefined}
                    aria-describedby={attendeeError ? 'new-event-attendee-input-error' : undefined}
                    bind:value={newAttendeeDraft}
                    oninput={(e) => onAttendeeInput('new', e)}
                    onkeydown={(e) => {
                      if (e.key === 'Enter' && !e.isComposing) {
                        e.preventDefault();
                        addAttendeeToNewEvent();
                      }
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!newAttendeeDraft.trim()}
                    onclick={addAttendeeToNewEvent}
                    aria-label={$t('ui.calendar.modal.addAttendee')}
                    data-tooltip={$t('ui.calendar.modal.addAttendee')}
                  >
                    <Plus class="h-4 w-4" />
                  </Button>
                </div>
                {#if attendeeError}
                  <p
                    id="new-event-attendee-input-error"
                    class="text-sm text-destructive"
                    role="alert"
                  >
                    {attendeeError}
                  </p>
                {/if}
                {#each parseAttendeeList(newEvent.attendees) as email (email)}
                  <div class="flex items-center justify-between border border-border p-2">
                    <div class="flex min-w-0 items-center gap-2">
                      <User class="h-4 w-4 shrink-0 text-muted-foreground" />
                      <span class="truncate text-sm">{email}</span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onclick={() => removeAttendeeFromNewEvent(email)}
                      aria-label={$t('ui.calendar.modal.removeAttendee', { email })}
                      data-tooltip={$t('ui.calendar.modal.removeAttendee', { email })}
                    >
                      <X class="h-4 w-4" />
                    </Button>
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        {/if}
      </div>
      <Dialog.Footer>
        <Button variant="ghost" onclick={() => closeModals()} disabled={savingEvent}>
          {$t('common.cancel')}
        </Button>
        <Button onclick={attemptSaveNewEvent} disabled={!isNewEventValid || savingEvent}>
          {savingEvent ? $t('ui.calendar.modal.saving') : $t('ui.calendar.modal.save')}
        </Button>
      </Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>

  <ConfirmRemoveDialog
    bind:open={confirmingDiscard}
    title={$t('ui.calendar.confirmDiscard')}
    note=""
    confirmLabel={$t('compose.discard')}
    onConfirm={() => closeModals(true)}
  />

  <Dialog.Root bind:open={() => editEventModal, () => closeModals()}>
    <Dialog.Content class="fe-event-dialog sm:max-w-[520px] overflow-x-hidden [&>*]:min-w-0">
      <Dialog.Header>
        <Dialog.Title>
          {editEvent.componentType === 'VTODO'
            ? $t('ui.calendar.modal.editTask')
            : $t('ui.calendar.modal.editEvent')}
        </Dialog.Title>
      </Dialog.Header>

      <div class="fe-event-dialog-body space-y-4 py-4" oninput={() => (modalDirty = true)}>
        {#if isEditingRecurringEvent}
          <div
            class="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
          >
            <div class="flex items-center gap-1.5 font-medium text-foreground">
              <span aria-hidden="true">↻</span>
              <span>
                {$t('ui.calendar.modal.recurringEvent')}{editRecurrenceText
                  ? ` · ${editRecurrenceText}`
                  : ''}
              </span>
            </div>
            <div class="mt-1">
              {#if isCustomRecurrence}
                {$t('ui.calendar.modal.customRuleNote')}
              {:else}
                {$t('ui.calendar.modal.savingAsksNote')}
              {/if}
            </div>
          </div>
        {/if}
        {#if calendars.length > 1}
          <div class="space-y-2">
            <Label>{$t('nav.calendar')}</Label>
            <Select.Root
              type="single"
              value={editEvent.calendarId}
              onValueChange={(v) => {
                if (v) {
                  editEvent.calendarId = v;
                  modalDirty = true;
                  setActiveCalendarId(v);
                }
              }}
            >
              <Select.Trigger class="w-full">
                {getCalendarLabel(getCalendarById(editEvent.calendarId)) ||
                  $t('ui.calendar.modal.selectCalendar')}
              </Select.Trigger>
              <Select.Content>
                {#each calendars as cal}
                  {@const calId = getCalendarId(cal)}
                  {#if calId}
                    <Select.Item
                      value={calId as string}
                      disabled={cannotTake(cal, editEvent.componentType || 'VEVENT')}
                    >
                      {getCalendarLabel(cal)}{calendarNote(
                        cal,
                        editEvent.componentType || 'VEVENT',
                      )}
                    </Select.Item>
                  {/if}
                {/each}
              </Select.Content>
            </Select.Root>
          </div>
        {/if}
        <div class="space-y-2">
          <Label>{$t('ui.calendar.modal.title')}</Label>
          <Input type="text" bind:value={editEvent.title} />
        </div>
        {#if editEvent.componentType === 'VTODO'}
          {#if !editEvent.hasDate}
            <button
              type="button"
              class="text-sm font-medium text-muted-foreground hover:text-foreground"
              onclick={() => {
                editEvent.hasDate = true;
                modalDirty = true;
              }}
            >
              {$t('ui.calendar.modal.addDueDate')}
            </button>
          {:else}
            <div class="space-y-2">
              <Label>{$t('ui.calendar.modal.dueDate')}</Label>
              <div class="flex items-center gap-2">
                <Input
                  type="date"
                  data-native-picker
                  onclick={openNativePicker}
                  class="flex-1"
                  bind:value={editEvent.date}
                  onchange={(e) => {
                    editEvent.date = e.currentTarget.value;
                    modalDirty = true;
                  }}
                />
                <button
                  type="button"
                  class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                  aria-label={$t('ui.calendar.modal.removeDueDate')}
                  onclick={() => {
                    editEvent.hasDate = false;
                    editEvent.hasTime = false;
                    modalDirty = true;
                  }}
                  data-tooltip={$t('ui.calendar.modal.removeDueDate')}
                >
                  <X class="h-4 w-4" />
                </button>
              </div>
            </div>
            {#if !editEvent.hasTime}
              <button
                type="button"
                class="text-sm font-medium text-muted-foreground hover:text-foreground"
                onclick={() => {
                  editEvent.hasTime = true;
                  modalDirty = true;
                }}
              >
                {$t('ui.calendar.modal.addTime')}
              </button>
            {:else}
              <div class="space-y-2">
                <Label>{$t('common.time')}</Label>
                <div class="flex items-center gap-2">
                  <Input
                    type="time"
                    data-native-picker
                    onclick={openNativePicker}
                    class="flex-1"
                    value={to24Hour(editEvent.startTime, editEvent.startMeridiem)}
                    oninput={(e) => {
                      const v = (e.target as HTMLInputElement).value;
                      const { time, meridiem } = to12Hour(v);
                      editEvent = {
                        ...editEvent,
                        startTime: time,
                        startMeridiem: meridiem,
                      };
                      modalDirty = true;
                    }}
                  />
                  <button
                    type="button"
                    class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                    aria-label={$t('ui.calendar.modal.removeTime')}
                    onclick={() => {
                      editEvent.hasTime = false;
                      modalDirty = true;
                    }}
                    data-tooltip={$t('ui.calendar.modal.removeTime')}
                  >
                    <X class="h-4 w-4" />
                  </button>
                </div>
              </div>
            {/if}
          {/if}
          {#if editEvent.hasDate}
            <div class="space-y-2">
              <Label>{$t('ui.calendar.modal.remindMe')}</Label>
              <div class="flex flex-wrap gap-1.5">
                {#each REMINDER_OPTIONS as opt (opt.value)}
                  <button
                    type="button"
                    class={`inline-flex h-8 items-center px-3 text-xs rounded-full border transition-colors ${
                      Number(editEvent.notify || 0) === opt.value
                        ? 'bg-primary text-primary-foreground border-primary'
                        : 'bg-background text-muted-foreground border-border hover:bg-accent hover:text-foreground'
                    }`}
                    onclick={() => {
                      editEvent.notify = opt.value;
                      modalDirty = true;
                    }}
                  >
                    {opt.label}
                  </button>
                {/each}
              </div>
            </div>
          {/if}
        {:else}
          {#if editDeviceClock(editEvent) && isForeignZone(editEvent.timezone)}
            <div
              class="rounded-md border border-state-caution/30 bg-state-caution/10 px-3 py-2 text-xs text-state-caution"
            >
              {$t('ui.calendar.tzNotice.before')}<span class="font-mono">{viewerZone}</span>{$t(
                'ui.calendar.tzNotice.middle',
              )}<span class="font-mono">{editEvent.timezone}</span>{$t(
                'ui.calendar.tzNotice.after',
              )}
            </div>
          {/if}
          <div class="grid grid-cols-2 gap-4">
            <div class="space-y-2">
              <Label>{$t('ui.calendar.modal.startDate')}</Label>
              <Input
                type="date"
                data-native-picker
                onclick={openNativePicker}
                bind:value={editEvent.date}
                onchange={(e) => applyStartDateChange(editEvent, e.currentTarget.value)}
              />
            </div>
            <div class="space-y-2">
              <Label>
                {editEvent.recurrence.mode !== 'none' && editEvent.recurrence.mode !== 'custom'
                  ? $t('ui.calendar.modal.repeatUntil')
                  : $t('ui.calendar.modal.endDate')}
              </Label>
              <Input
                type="date"
                data-native-picker
                onclick={openNativePicker}
                min={editEvent.date}
                bind:value={editEvent.endDate}
                onchange={(e) => {
                  editEvent.endDate = e.currentTarget.value;
                  modalDirty = true;
                  syncRecurrenceUntilFromEndDate(editEvent);
                }}
              />
            </div>
          </div>
          <label class="flex items-center gap-2 cursor-pointer text-sm">
            <Checkbox
              checked={editEvent.allDay}
              onCheckedChange={(v) => {
                editEvent.allDay = !!v;
                modalDirty = true;
              }}
            />
            <span>{$t('ui.calendar.modal.allDay')}</span>
          </label>
          {#if !editEvent.allDay}
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div class="space-y-2">
                <Label>{$t('ui.calendar.modal.startTime')}</Label>
                <Input
                  type="time"
                  data-native-picker
                  onclick={openNativePicker}
                  value={to24Hour(editEvent.startTime, editEvent.startMeridiem)}
                  oninput={(e) => {
                    const v = (e.target as HTMLInputElement).value;
                    const { time, meridiem } = to12Hour(v);
                    editEvent = { ...editEvent, startTime: time, startMeridiem: meridiem };
                    modalDirty = true;
                  }}
                />
              </div>
              <div class="space-y-2">
                <Label>{$t('ui.calendar.modal.endTime')}</Label>
                <Input
                  type="time"
                  data-native-picker
                  onclick={openNativePicker}
                  value={to24Hour(editEvent.endTime, editEvent.endMeridiem)}
                  oninput={(e) => {
                    const v = (e.target as HTMLInputElement).value;
                    const { time, meridiem } = to12Hour(v);
                    editEvent = { ...editEvent, endTime: time, endMeridiem: meridiem };
                    modalDirty = true;
                  }}
                />
              </div>
            </div>
          {/if}
        {/if}
        {#if editEvent.componentType !== 'VTODO' && editEvent.date}
          <div class="space-y-2">
            <Label>{$t('ui.calendar.modal.repeats')}</Label>
            <div class="flex flex-wrap gap-1.5">
              {#each RECURRENCE_OPTIONS as opt (opt.value)}
                <button
                  type="button"
                  disabled={isCustomRecurrence}
                  class={`inline-flex h-8 items-center px-3 text-xs rounded-full border transition-colors ${
                    editEvent.recurrence.mode === opt.value
                      ? 'bg-primary text-primary-foreground border-primary'
                      : 'bg-background text-muted-foreground border-border hover:bg-accent hover:text-foreground'
                  } ${isCustomRecurrence ? 'opacity-50 cursor-not-allowed' : ''}`}
                  onclick={() => setRepeats(editEvent, opt.value)}
                >
                  {opt.label}
                </button>
              {/each}
              {#if isCustomRecurrence}
                <span
                  class="inline-flex h-8 items-center px-3 text-xs rounded-full border border-border bg-muted text-muted-foreground"
                >
                  {$t('ui.calendar.modal.customReadOnly')}
                </span>
              {/if}
            </div>
            {#if editRecurrenceDescription}
              <p class="text-xs text-muted-foreground">{editRecurrenceDescription}</p>
            {/if}
          </div>
          <div class="space-y-2">
            <Label>{$t('ui.calendar.modal.remindMe')}</Label>
            <div class="flex flex-wrap gap-1.5">
              {#each REMINDER_OPTIONS as opt (opt.value)}
                <button
                  type="button"
                  class={`inline-flex h-8 items-center px-3 text-xs rounded-full border transition-colors ${
                    Number(editEvent.notify || 0) === opt.value
                      ? 'bg-primary text-primary-foreground border-primary'
                      : 'bg-background text-muted-foreground border-border hover:bg-accent hover:text-foreground'
                  }`}
                  onclick={() => {
                    editEvent.notify = opt.value;
                    modalDirty = true;
                  }}
                >
                  {opt.label}
                </button>
              {/each}
            </div>
          </div>
        {/if}
        <div class="space-y-2">
          <Label>{$t('ui.calendar.modal.description')}</Label>
          {#if containsHtml(editEvent.description) && !editEvent._editingRawDescription}
            <div
              class="prose prose-sm dark:prose-invert max-w-none min-w-0 p-3 border border-border rounded-md bg-muted/30 max-h-[200px] overflow-y-auto overflow-x-hidden [contain:paint] break-words wrap-anywhere [overflow-wrap:anywhere] [&_pre]:whitespace-pre-wrap [&_pre]:break-all [&_img]:max-w-full [&_table]:block [&_table]:overflow-x-auto"
            >
              {@html sanitizeDescription(editEvent.description)}
            </div>
            <button
              type="button"
              class="text-xs text-muted-foreground hover:text-foreground"
              onclick={() => {
                editEvent._editingRawDescription = true;
              }}
            >
              {$t('ui.calendar.modal.editSource')}
            </button>
          {:else}
            <Textarea rows={5} bind:value={editEvent.description} />
          {/if}
        </div>

        {#if editEvent.componentType !== 'VTODO'}
          <Separator />

          <button
            type="button"
            class="flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors"
            onclick={() => (optionalFieldsExpanded = !optionalFieldsExpanded)}
          >
            {#if optionalFieldsExpanded}
              <ChevronDown class="h-4 w-4" />
            {:else}
              <ChevronRight class="h-4 w-4" />
            {/if}
            <span>{$t('ui.calendar.modal.moreDetails')}</span>
            {#if !optionalFieldsExpanded && (editEvent.location || editEvent.url || editEvent.timezone || editEvent.attendees)}
              <span class="ml-1 text-fg-link">•</span>
            {/if}
          </button>

          {#if optionalFieldsExpanded}
            <div class="space-y-4 pl-6">
              <div class="space-y-2">
                <Label>{$t('ui.calendar.modal.location')}</Label>
                <Input
                  type="text"
                  placeholder={$t('ui.calendar.modal.locationPlaceholder')}
                  bind:value={editEvent.location}
                />
              </div>
              <div class="space-y-2">
                <Label>{$t('ui.calendar.modal.url')}</Label>
                <Input type="url" placeholder="https://" bind:value={editEvent.url} />
              </div>
              <div class="space-y-2">
                <Label for="edit-event-timezone">{$t('ui.calendar.modal.timezone')}</Label>
                <TimezoneCombobox
                  id="edit-event-timezone"
                  bind:value={editEvent.timezone}
                  onChange={() => (modalDirty = true)}
                />
              </div>
              <div class="space-y-2">
                <Label for="edit-event-attendee-input">{$t('ui.calendar.modal.attendees')}</Label>
                <div class="flex gap-2">
                  <Input
                    id="edit-event-attendee-input"
                    type="text"
                    inputmode="email"
                    autocapitalize="off"
                    autocorrect="off"
                    spellcheck="false"
                    autocomplete="off"
                    list="attendee-suggestions"
                    placeholder="email@example.com"
                    aria-invalid={attendeeError ? 'true' : undefined}
                    aria-describedby={attendeeError ? 'edit-event-attendee-input-error' : undefined}
                    bind:value={editAttendeeDraft}
                    oninput={(e) => onAttendeeInput('edit', e)}
                    onkeydown={(e) => {
                      if (e.key === 'Enter' && !e.isComposing) {
                        e.preventDefault();
                        addAttendeeToEditEvent();
                      }
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!editAttendeeDraft.trim()}
                    onclick={addAttendeeToEditEvent}
                    aria-label={$t('ui.calendar.modal.addAttendee')}
                    data-tooltip={$t('ui.calendar.modal.addAttendee')}
                  >
                    <Plus class="h-4 w-4" />
                  </Button>
                </div>
                {#if attendeeError}
                  <p
                    id="edit-event-attendee-input-error"
                    class="text-sm text-destructive"
                    role="alert"
                  >
                    {attendeeError}
                  </p>
                {/if}
                {#each parseAttendeeList(editEvent.attendees) as email (email)}
                  <div class="flex items-center justify-between border border-border p-2">
                    <div class="flex min-w-0 items-center gap-2">
                      <User class="h-4 w-4 shrink-0 text-muted-foreground" />
                      <span class="truncate text-sm">{email}</span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onclick={() => removeAttendeeFromEditEvent(email)}
                      aria-label={$t('ui.calendar.modal.removeAttendee', { email })}
                      data-tooltip={$t('ui.calendar.modal.removeAttendee', { email })}
                    >
                      <X class="h-4 w-4" />
                    </Button>
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        {/if}
      </div>
      <Dialog.Footer class="flex-col sm:flex-row gap-2">
        <div class="flex gap-2 sm:mr-auto">
          <Tooltip.Root>
            <Tooltip.Trigger>
              <Button
                variant="outline"
                size="icon"
                aria-label={$t('ui.calendar.modal.duplicate')}
                onclick={() => duplicateEvent()}
              >
                <Copy class="h-4 w-4" />
              </Button>
            </Tooltip.Trigger>
            <Tooltip.Content>
              <p>{$t('ui.calendar.modal.duplicate')}</p>
            </Tooltip.Content>
          </Tooltip.Root>
          {#if editEvent.componentType !== 'VTODO'}
            <Tooltip.Root>
              <Tooltip.Trigger>
                <Button
                  variant="outline"
                  size="icon"
                  aria-label={$t('ui.calendar.modal.exportIcs')}
                  onclick={() =>
                    exportEventAsICS(findCalendarItemById(editEvent.id, openedCalendarId()))}
                >
                  <Download class="h-4 w-4" />
                </Button>
              </Tooltip.Trigger>
              <Tooltip.Content>
                <p>{$t('ui.calendar.modal.exportIcs')}</p>
              </Tooltip.Content>
            </Tooltip.Root>
          {/if}
          <Tooltip.Root>
            <Tooltip.Trigger>
              <Button
                variant="outline"
                size="icon"
                class="text-destructive hover:text-destructive"
                aria-label={$t('actions.delete')}
                onclick={() => promptRecurrenceEdit('delete')}
              >
                <Trash2 class="h-4 w-4" />
              </Button>
            </Tooltip.Trigger>
            <Tooltip.Content>
              <p>
                {isEditingRecurringEvent
                  ? $t('ui.calendar.modal.deleteChoose')
                  : $t('actions.delete')}
              </p>
            </Tooltip.Content>
          </Tooltip.Root>
        </div>
        <div class="flex gap-2">
          <Button variant="ghost" onclick={() => closeModals()}>{$t('common.cancel')}</Button>
          {#if editEvent.componentType === 'VTODO'}
            {#if editEvent.status?.toUpperCase?.() === 'COMPLETED' || editEvent.completedAt || Number(editEvent.percentComplete || 0) >= 100}
              <Button variant="outline" onclick={() => uncompleteTask()}>
                {$t('ui.calendar.modal.markIncomplete')}
              </Button>
            {:else}
              <Button variant="outline" onclick={() => completeTask()}>
                {$t('ui.calendar.modal.complete')}
              </Button>
            {/if}
            <Button
              onclick={() => promptRecurrenceEdit('save')}
              disabled={seriesSaveBlocked && !isEditingRecurringEvent}
            >
              {$t('ui.calendar.modal.update')}
            </Button>
          {:else}
            <Button
              onclick={() => promptRecurrenceEdit('save')}
              disabled={seriesSaveBlocked && !isEditingRecurringEvent}
            >
              {$t('ui.calendar.modal.update')}
            </Button>
          {/if}
        </div>
      </Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>

  <Dialog.Root bind:open={showDeleteConfirm}>
    <Dialog.Content class="sm:max-w-[400px]">
      <Dialog.Header>
        <Dialog.Title class="text-destructive">{$t('ui.calendar.deleteEvent.title')}</Dialog.Title>
      </Dialog.Header>
      <p class="text-sm text-muted-foreground py-4">
        {$t('ui.calendar.deleteEvent.body')}
      </p>
      <Dialog.Footer>
        <Button variant="ghost" onclick={() => (showDeleteConfirm = false)}>
          {$t('common.cancel')}
        </Button>
        <Button variant="destructive" onclick={deleteEvent}>{$t('actions.delete')}</Button>
      </Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>

  <!-- Per-instance edit/delete prompt for recurring events -->
  <Dialog.Root
    open={recurrenceEditPrompt.open}
    onOpenChange={(open) => {
      if (!open) recurrenceEditPrompt = { open: false, action: null };
    }}
  >
    <Dialog.Content class="sm:max-w-[440px]">
      <Dialog.Header>
        <Dialog.Title>
          {recurrenceEditPrompt.action === 'delete'
            ? $t('ui.calendar.recurringPrompt.deleteTitle')
            : $t('ui.calendar.recurringPrompt.editTitle')}
        </Dialog.Title>
      </Dialog.Header>
      <p class="text-sm text-muted-foreground py-3">
        {recurrenceEditPrompt.action === 'delete'
          ? $t('ui.calendar.recurringPrompt.deleteQuestion')
          : $t('ui.calendar.recurringPrompt.changeQuestion')}
      </p>
      <div class="flex flex-col gap-2 pb-2">
        <Button variant="outline" onclick={() => applyRecurrenceChoice('this')}>
          {recurrenceEditPrompt.action === 'delete'
            ? $t('ui.calendar.recurringPrompt.onlyThis')
            : $t('ui.calendar.recurringPrompt.this')}
        </Button>
        {#if recurrenceEditPrompt.action === 'delete' || (!isCustomRecurrence && editEvent.componentType !== 'VTODO')}
          <Button variant="outline" onclick={() => applyRecurrenceChoice('following')}>
            {$t('ui.calendar.recurringPrompt.following')}
          </Button>
        {:else}
          <Tooltip.Root>
            <Tooltip.Trigger tabindex={0} class="w-full">
              <Button variant="outline" disabled class="w-full">
                {$t('ui.calendar.recurringPrompt.following')}
              </Button>
            </Tooltip.Trigger>
            <Tooltip.Content>
              <p>
                {isCustomRecurrence
                  ? $t('ui.calendar.recurringPrompt.customRuleTip')
                  : $t('ui.calendar.recurringPrompt.taskTip')}
              </p>
            </Tooltip.Content>
          </Tooltip.Root>
        {/if}
        {#if recurrenceEditPrompt.action === 'save' && seriesSaveBlocked}
          <Tooltip.Root>
            <Tooltip.Trigger tabindex={0} class="w-full">
              <Button disabled class="w-full">{$t('ui.calendar.recurringPrompt.all')}</Button>
            </Tooltip.Trigger>
            <Tooltip.Content>
              <p>
                {$t('ui.calendar.recurringPrompt.seriesBlockedTip')}
              </p>
            </Tooltip.Content>
          </Tooltip.Root>
        {:else}
          <Button
            variant={recurrenceEditPrompt.action === 'delete' ? 'destructive' : 'default'}
            onclick={() => applyRecurrenceChoice('all')}
          >
            {$t('ui.calendar.recurringPrompt.all')}
          </Button>
        {/if}
      </div>
      <Dialog.Footer>
        <Button
          variant="ghost"
          onclick={() => (recurrenceEditPrompt = { open: false, action: null })}
        >
          {$t('common.cancel')}
        </Button>
      </Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>

  <Dialog.Root bind:open={deleteCalendarModal}>
    <Dialog.Content class="sm:max-w-[420px]">
      <Dialog.Header>
        <Dialog.Title class="text-destructive">
          {$t('ui.calendar.deleteCalendar.title')}
        </Dialog.Title>
      </Dialog.Header>
      <div class="space-y-4 py-2">
        <p class="text-sm text-muted-foreground">
          {$t('ui.calendar.deleteCalendar.before')}
          <span class="font-medium text-foreground">{deleteCalendarLabel}</span>{$t(
            'ui.calendar.deleteCalendar.after',
          )}
        </p>
        <div class="space-y-2">
          <Label for="delete-calendar-confirm-name">
            {$t('ui.calendar.deleteCalendar.nameLabel')}
          </Label>
          <Input
            id="delete-calendar-confirm-name"
            bind:value={deleteCalendarConfirmName}
            placeholder={deleteCalendarLabel || $t('ui.calendar.deleteCalendar.nameLabel')}
            autocapitalize="off"
            autocomplete="off"
            autocorrect="off"
            spellcheck={false}
          />
        </div>
      </div>
      <Dialog.Footer>
        <Button
          variant="ghost"
          onclick={() => {
            deleteCalendarModal = false;
            deleteCalendarId = '';
            deleteCalendarLabel = '';
            deleteCalendarConfirmName = '';
          }}
        >
          {$t('common.cancel')}
        </Button>
        <Button
          variant="destructive"
          disabled={deleteCalendarConfirmName.trim() !== deleteCalendarLabel.trim()}
          onclick={deleteCalendar}
        >
          {$t('ui.calendar.deleteCalendar.confirm')}
        </Button>
      </Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>

  <!-- Calendars (mobile filter) -->
  <Dialog.Root bind:open={calendarsModalOpen}>
    <Dialog.Content class="sm:max-w-[420px]">
      <Dialog.Header>
        <Dialog.Title>{$t('ui.calendar.calendars')}</Dialog.Title>
      </Dialog.Header>
      <div class="space-y-1 py-2 max-h-[60vh] overflow-y-auto">
        {#each calendars as cal, index}
          {@const calId = getCalendarId(cal)}
          {#if calId}
            {@const checked = selectedCalendarIds.includes(calId as string)}
            <div class="flex items-center gap-3 px-2 py-2 rounded-md hover:bg-accent/50">
              <button
                type="button"
                class="flex flex-1 items-center gap-3 min-w-0 text-left"
                aria-pressed={checked}
                onclick={() => toggleCalendarSelection(calId as string)}
              >
                <span
                  class="h-5 w-5 shrink-0 inline-flex items-center justify-center rounded-[4px] border-2 transition-colors
                    {checked
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-muted-foreground/50 bg-transparent'}"
                  aria-hidden="true"
                >
                  {#if checked}
                    <Check class="size-3.5" strokeWidth={3} />
                  {/if}
                </span>
                <span
                  class="h-2.5 w-2.5 shrink-0 rounded-full"
                  style="background: {resolveCalendarColor(cal, index)}"
                  aria-hidden="true"
                ></span>
                <span class="truncate">{getCalendarLabel(cal)}</span>
              </button>
              <button
                type="button"
                class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                aria-label={$t('ui.calendar.deleteCalendarNamed', { name: getCalendarLabel(cal) })}
                onclick={() => {
                  calendarsModalOpen = false;
                  openDeleteCalendarModal(calId as string);
                }}
              >
                <Trash2 class="h-4 w-4" />
              </button>
            </div>
          {/if}
        {/each}
      </div>
      <Dialog.Footer>
        <Button variant="ghost" onclick={() => (calendarsModalOpen = false)}>
          {$t('ui.calendar.done')}
        </Button>
      </Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>

  <!-- New Calendar Modal -->
  <Dialog.Root bind:open={newCalendarModal}>
    <Dialog.Content class="sm:max-w-[400px]">
      <Dialog.Header>
        <Dialog.Title>{$t('ui.calendar.createCalendar')}</Dialog.Title>
      </Dialog.Header>
      <div class="space-y-4 py-4">
        <div class="space-y-2">
          <Label for="new-cal-name">{$t('ui.calendar.newCalendar.name')}</Label>
          <Input
            id="new-cal-name"
            placeholder={$t('ui.calendar.newCalendar.namePlaceholder')}
            bind:value={newCalendarName}
            onkeydown={(e: KeyboardEvent) => {
              if (e.key === 'Enter' && newCalendarName.trim()) createNewCalendar();
            }}
          />
        </div>
        <div class="space-y-2">
          <Label for="new-cal-color">{$t('ui.calendar.newCalendar.color')}</Label>
          <div class="flex items-center gap-3">
            <input
              id="new-cal-color"
              type="color"
              bind:value={newCalendarColor}
              class="h-9 w-9 cursor-pointer rounded border border-border bg-transparent p-0.5"
            />
            <div class="flex gap-1.5">
              {#each calendarColorPalette as color}
                <button
                  type="button"
                  class="h-6 w-6 rounded-full border-2 transition-all {newCalendarColor === color
                    ? 'border-foreground scale-110'
                    : 'border-transparent hover:border-muted-foreground/50'}"
                  style="background: {color}"
                  onclick={() => {
                    newCalendarColor = color;
                  }}
                  aria-label={$t('ui.calendar.newCalendar.selectColor', { color })}
                ></button>
              {/each}
            </div>
          </div>
        </div>
      </div>
      <Dialog.Footer>
        <Button
          variant="ghost"
          onclick={() => {
            newCalendarModal = false;
          }}
        >
          {$t('common.cancel')}
        </Button>
        <Button disabled={!newCalendarName.trim() || savingCalendar} onclick={createNewCalendar}>
          {savingCalendar
            ? $t('ui.calendar.newCalendar.creating')
            : $t('ui.calendar.createCalendar')}
        </Button>
      </Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>
</Tooltip.Provider>

<style>
  /* The event dialogs: on a short window the fields scroll between the
     title and the buttons, so Save is always on screen. */
  :global(div.fe-event-dialog) {
    display: flex;
    flex-direction: column;
  }
  :global(div.fe-event-dialog > *) {
    flex-shrink: 0;
  }
  :global(div.fe-event-dialog > .fe-event-dialog-body) {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    /* room for the fields' focus rings */
    margin-inline: -0.25rem;
    padding-inline: 0.25rem;
  }

  .calendar-page {
    height: 100%;
    min-height: 0;
    overflow: hidden;
  }

  .sx-wrapper {
    width: 100%;
    max-width: 100%;
    /* Explicit height calculation: viewport - header (65px) - padding (32px) - privacy notice (~52px) */
    height: calc(100vh - 150px);
    height: calc(100dvh - 150px);
    min-height: 400px;
    overflow: visible; /* Allow dropdown menus to overlay outside the wrapper */
    /* The calendar orders its own header and dropdowns with large z-index
       values (below). They are kept to the calendar: the "Today" bar lay
       over the account menu that opens from the rail beside the page. */
    isolation: isolate;
  }

  /* The ScheduleXCalendar component adds an extra div wrapper */
  .sx-wrapper > :global(div) {
    height: 100% !important;
  }

  /* Make all schedule-x containers fill available height */
  .sx-wrapper :global(.sx-svelte-calendar-wrapper) {
    height: 100% !important;
    overflow: visible !important;
  }

  .sx-wrapper :global(.sx__calendar-wrapper) {
    height: 100% !important;
    overflow: visible !important;
  }

  .sx-wrapper :global(.sx__calendar) {
    height: 100% !important;
    display: flex;
    flex-direction: column;
    overflow: visible !important;
  }

  .sx-wrapper :global(.sx__calendar-header) {
    flex-shrink: 0;
    position: relative;
    z-index: 20;
    overflow: visible;
  }

  .sx-wrapper :global(.sx__view-container) {
    flex: 1 1 0% !important;
    min-height: 0 !important;
    overflow-y: auto !important;
    overflow-x: hidden !important;
    /* The day headers are drawn just after Week and Day scroll to the start
       of the working day; without this the browser sometimes moved the
       hours down by the headers' height, to 8 AM. */
    overflow-anchor: none;
  }

  /* Month view - make weeks fill the grid evenly */
  .sx-wrapper :global(.sx__month-grid-wrapper) {
    height: 100% !important;
    display: flex;
    flex-direction: column;
  }

  .sx-wrapper :global(.sx__month-grid-week) {
    flex: 1;
    min-height: 0;
  }

  .sx-wrapper :global(.sx__month-grid-day) {
    height: 100% !important;
  }

  /* Week and Day views - set CSS variables for proper height */
  .sx-wrapper :global(.sx__week-wrapper),
  .sx-wrapper :global(.sx__day-wrapper) {
    --sx-week-grid-hour-height: 60px !important;
    --sx-week-grid-height: 1440px !important; /* 24 hours * 60px */
    position: relative !important;
  }

  .sx-wrapper :global(.sx__week-header),
  .sx-wrapper :global(.sx__week-grid__date-axis) {
    position: sticky !important;
    top: 0 !important;
    z-index: 10 !important;
    background: inherit !important;
  }

  /* Week grid - needs explicit height for content */
  .sx-wrapper :global(.sx__week-grid) {
    height: var(--sx-week-grid-height, 1440px) !important;
    min-height: 1440px !important;
    overflow: visible !important;
  }

  /* Time axis styling */
  .sx-wrapper :global(.sx__week-grid__time-axis) {
    height: var(--sx-week-grid-height, 1440px) !important;
  }

  .sx-wrapper :global(.sx__week-grid__hour) {
    height: var(--sx-week-grid-hour-height, 60px) !important;
  }

  /* Time grid day columns */
  .sx-wrapper :global(.sx__time-grid-day) {
    height: var(--sx-week-grid-height, 1440px) !important;
    min-height: 1440px !important;
  }

  /* All-day events section should not grow */
  .sx-wrapper :global(.sx__all-day-wrapper) {
    flex-shrink: 0 !important;
    max-height: 100px;
    overflow-y: auto;
  }

  /* schedule-x reads its own --sx-color-* custom properties, so it can be
   * themed by handing it our tokens. is-dark is derived from the same theme
   * setting as html.dark, so the tokens flip on their own wherever both themes
   * were previously spelled out, and those .is-dark duplicates are gone. */
  .sx-wrapper {
    --sx-color-primary: var(--action-primary-bg) !important;
    --sx-color-on-primary: var(--action-primary-fg) !important;
  }

  .sx-wrapper :global(.sx__time-grid-event),
  .sx-wrapper :global(.sx__month-grid-event),
  .sx-wrapper :global(.sx__month-agenda-event) {
    --sx-color-primary: var(--action-primary-bg) !important;
    /* Event chip fill: a primary wash over the raised surface, which lands
     * pale on light and deep on dark from a single declaration. */
    --sx-color-primary-container: color-mix(
      in srgb,
      var(--action-primary-bg) 18%,
      var(--surface-raised)
    ) !important;
    --sx-color-on-primary-container: var(--fg-primary) !important;
  }

  /* Dark mode calendar background and text colors */
  /* The date field and the phone's agenda under the month were the library's
     near-black (it sets the colour again on its own .is-dark element), not
     the app's surface */
  .sx-wrapper.is-dark :global(.is-dark) {
    --sx-color-background: var(--surface-canvas) !important;
    /* (and its lilac primary: today and the chosen day in the app's blue,
       as in light mode and the sidebar's month) */
    --sx-color-primary: var(--action-primary-bg) !important;
    --sx-color-on-primary: var(--action-primary-fg) !important;
  }

  .sx-wrapper.is-dark {
    --sx-color-background: var(--surface-canvas) !important;
    --sx-color-surface: var(--surface-canvas) !important;
    --sx-color-on-surface: var(--fg-primary) !important;
    --sx-color-surface-container-low: var(--surface-raised) !important;
    --sx-color-on-surface-variant: var(--fg-secondary) !important;
    --sx-color-outline: var(--border-default) !important;
    --sx-color-outline-variant: var(--border-default) !important;
    background: var(--surface-canvas) !important;
    color: var(--fg-primary) !important;
  }

  .sx-wrapper.is-dark :global(.sx__calendar-wrapper),
  .sx-wrapper.is-dark :global(.sx__month-grid-wrapper),
  .sx-wrapper.is-dark :global(.sx__month-agenda-wrapper),
  .sx-wrapper.is-dark :global(.sx__week-grid),
  .sx-wrapper.is-dark :global(.sx__time-grid-wrapper) {
    background: var(--surface-canvas) !important;
  }

  .sx-wrapper.is-dark :global(.sx__calendar-header),
  .sx-wrapper.is-dark :global(.sx__date-grid-wrapper) {
    background: var(--surface-raised) !important;
    border-color: var(--border-default) !important;
  }

  .sx-wrapper.is-dark :global(.sx__month-grid-day),
  .sx-wrapper.is-dark :global(.sx__time-grid-day) {
    border-color: var(--border-default) !important;
  }

  .sx-wrapper.is-dark :global(.sx__month-grid-cell) {
    border-color: var(--border-default) !important;
  }

  .sx-wrapper.is-dark :global(button),
  .sx-wrapper.is-dark :global(.sx__date-grid-day) {
    color: var(--fg-primary) !important;
  }

  .sx-wrapper.is-dark :global(.sx__time-grid-event),
  .sx-wrapper.is-dark :global(.sx__month-grid-event) {
    color: var(--fg-primary) !important;
  }

  /* Calendar Grid Hover States */
  .sx-wrapper :global(.sx__time-grid-day:hover) {
    background: color-mix(in srgb, var(--action-primary-bg) 6%, transparent);
    transition: background 0.15s ease;
  }

  .sx-wrapper :global(.sx__month-grid-cell:hover) {
    background: color-mix(in srgb, var(--action-primary-bg) 6%, transparent);
    transition: background 0.15s ease;
    cursor: pointer;
  }

  .sx-wrapper :global(.sx__time-grid-event),
  .sx-wrapper :global(.sx__month-grid-event),
  .sx-wrapper :global(.sx__month-agenda-event) {
    border-radius: 6px;
    transition:
      transform 0.15s ease,
      box-shadow 0.15s ease;
  }

  .sx-wrapper :global(.sx__time-grid-event:hover),
  .sx-wrapper :global(.sx__month-grid-event:hover) {
    transform: translateY(-1px);
    box-shadow: var(--elev-2);
    cursor: pointer;
  }

  .sx-wrapper :global(.sx__date-grid-cell.sx__is-today) {
    font-weight: 700;
  }

  .sx-wrapper :global(.sx__date-grid-cell.sx__is-today) {
    color: var(--fg-link) !important;
  }

  .sx-wrapper :global(.sx__month-grid-cell:focus-visible) {
    outline: 2px solid var(--focus-ring);
    outline-offset: -2px;
    background: color-mix(in srgb, var(--focus-ring) 12%, transparent);
  }

  /* Fix view selector dropdown z-index - needs to be above sticky headers */
  /* Left sidebar: new event, month grid, calendars. Rows follow the mailbox
   * sidebar's labels so the two pages read as one app. */
  .calendar-sidebar {
    display: flex;
    flex-direction: column;
    gap: 12px;
    width: 248px;
    flex: none;
    min-height: 0;
    overflow-y: auto;
    padding: 12px 8px;
    border-right: 1px solid var(--border-default, var(--color-border));
    background: var(--lp-sidebar, var(--surface-sunken, transparent));
  }

  .calendar-sidebar :global(.calendar-sidebar-new) {
    height: 34px;
    border-radius: 8px;
    margin: 0 4px;
    width: calc(100% - 8px);
  }

  .calendar-sidebar-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 26px;
    padding: 0 4px 0 10px;
    font-size: var(--text-xs);
    font-weight: 600;
    color: var(--fg-secondary, inherit);
  }

  .calendar-sidebar-heading button {
    width: 22px;
    height: 22px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 5px;
    color: var(--fg-secondary, inherit);
  }

  .calendar-sidebar-heading button:hover,
  .calendar-sidebar-delete:hover {
    background: var(--lp-hover, color-mix(in srgb, currentColor 6%, transparent));
    color: var(--fg-primary, inherit);
  }

  .calendar-sidebar-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: -8px 0 0;
    padding: 0;
    list-style: none;
  }

  .calendar-sidebar-list li {
    position: relative;
    border-radius: var(--lp-radius-control, 7px);
  }

  .calendar-sidebar-list li:hover {
    background: var(--lp-hover, color-mix(in srgb, currentColor 6%, transparent));
  }

  .calendar-sidebar-item {
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    min-height: 32px;
    padding: 5px 34px 5px 10px;
    border-radius: var(--lp-radius-control, 7px);
    font-size: var(--text-sm);
    text-align: left;
  }

  .calendar-sidebar-item:focus-visible,
  .calendar-sidebar-delete:focus-visible {
    outline: 2px solid var(--action-primary-bg, currentColor);
    outline-offset: -2px;
  }

  /* A checkbox in the calendar's own colour, in the 16px slot a folder icon
   * takes in the mailbox sidebar. */
  .calendar-sidebar-check {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    margin: 0 1px;
    border: 2px solid;
    border-radius: 4px;
    color: #fff;
  }

  .calendar-sidebar-delete {
    position: absolute;
    top: 5px;
    right: 5px;
    width: 22px;
    height: 22px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 5px;
    color: var(--fg-secondary, inherit);
    opacity: 0;
  }

  .calendar-sidebar-list li:hover .calendar-sidebar-delete,
  .calendar-sidebar-delete:focus-visible {
    opacity: 1;
  }

  .sx-wrapper :global(.sx__view-selection) {
    z-index: 100 !important;
    position: relative;
  }

  .sx-wrapper :global(.sx__view-selection-items) {
    z-index: 200 !important;
    position: absolute !important;
    top: 100% !important;
    right: 0;
    border-radius: 0.375rem;
    box-shadow: var(--elev-2);
  }

  /* Desktop and web pick the view with the chips above the calendar. */
  .sx-wrapper.hide-view-selection :global(.sx__view-selection.sx__view-selection) {
    display: none;
  }

  .sx-wrapper :global(.sx__range-heading),
  .sx-wrapper :global([class*='view-selection']) {
    z-index: 100 !important;
    position: relative;
  }

  .sx-wrapper :global(.sx__calendar-header) {
    z-index: 50 !important;
    position: relative;
    overflow: visible !important;
  }

  /* Date picker popup fixes — remove extra padding, fix overflow scrollbar, dark mode border */
  .sx-wrapper :global(.sx__date-picker-popup) {
    overflow: hidden !important;
    border-radius: 0.5rem;
    border: 1px solid var(--sx-color-outline-variant);
    padding: 12px !important;
    width: auto !important;
    min-width: 18rem;
    max-width: 22rem;
  }
  .sx-wrapper.is-dark :global(.sx__date-picker-popup) {
    border-color: var(--border-default) !important;
    background-color: var(--surface-overlay) !important;
  }
  /* Today circle. Was violet in both themes; violet is --state-encrypted in
   * this system and would misread as an encryption cue, so today takes the
   * primary accent instead. */
  .sx-wrapper :global(.sx__date-picker__day.sx__date-picker__day--today) {
    background-color: var(--action-primary-bg) !important;
    color: var(--action-primary-fg) !important;
  }
  /* Remove bottom margin on last week row to prevent extra space */
  .sx-wrapper :global(.sx__date-picker__week:last-child) {
    margin-bottom: 0 !important;
  }
</style>
