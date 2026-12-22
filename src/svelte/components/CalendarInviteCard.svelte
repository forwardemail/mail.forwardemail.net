<script lang="ts">
  import * as Card from '$lib/components/ui/card';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import CalendarIcon from '@lucide/svelte/icons/calendar';
  import Clock from '@lucide/svelte/icons/clock';
  import MapPin from '@lucide/svelte/icons/map-pin';
  import Users from '@lucide/svelte/icons/users';
  import CheckCircle2 from '@lucide/svelte/icons/check-circle-2';
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import { onMount } from 'svelte';
  import {
    calendarBackendFor,
    forwardEmailCalendar,
    type CalendarBackend,
  } from '../../backends/calendar';
  import { activeAccount, isActiveAccount } from '../../utils/account-scope';
  import { isDemoBlockedError } from '../../utils/demo-mode';
  import { Local } from '../../utils/storage';
  import { db } from '../../utils/db';
  import { queueEmail } from '../../utils/outbox-service';
  import { downloadFile } from '../../utils/download';
  import { i18n, t } from '../../utils/i18n';
  import {
    applyOccurrenceInvite,
    describeRecurrenceSpec,
    parseRrule,
  } from '../../utils/recurrence';
  import { escapeHtml } from '../../utils/templates';
  import {
    normalizeIcsForCalendar,
    buildReplyIcs,
    mergeReplyIntoIcs,
    findMatchingCachedEvent,
    findConflictingEvents,
    type ParsedInvite,
    type RsvpStatus,
  } from '../../utils/ics-parser';

  interface Props {
    invite: ParsedInvite;
    // address of the message the invite came with
    sender?: string;
    onAdded?: () => void;
    // False for an account with no calendar here (a custom mail server). The
    // card then shows the event and the RSVP buttons, and offers the event
    // as a file for the user's own calendar app. It asks no server anything.
    calendar?: boolean;
    // The account the invite was sent to. All inboxes shows messages of
    // accounts other than the one on screen.
    account?: string;
  }

  let {
    invite,
    sender = '',
    onAdded,
    calendar: accountHasCalendar = true,
    account = '',
  }: Props = $props();

  const onScreen = $derived(!account || isActiveAccount(account));
  // The Forward Email API answers for the account on screen only, so an
  // invite sent to another one is offered as a file.
  const calendar = $derived(
    accountHasCalendar && (onScreen || calendarBackendFor(account) !== forwardEmailCalendar),
  );

  let saving = $state(false);
  let added = $state(false);
  let updated = $state(false);
  let removed = $state(false);
  let rsvpSending = $state<RsvpStatus | null>(null);
  let rsvpSent = $state<RsvpStatus | null>(null);
  let error = $state('');
  let cachedEventMatch = $state<Record<string, unknown> | null>(null);
  let conflicts = $state<Array<Record<string, unknown>>>([]);
  let calendarList = $state<Array<Record<string, unknown>>>([]);
  let selectedCalendarId = $state('');
  let calendarPicked = false;

  const isCancel = $derived(invite.method === 'CANCEL');

  const userEmail = $derived.by(() => {
    if (!onScreen) return account.toLowerCase();
    const aliasAuth = Local.get('alias_auth') || '';
    const aliasEmail = aliasAuth.includes(':') ? aliasAuth.split(':')[0] : aliasAuth;
    return (aliasEmail || Local.get('email') || '').toLowerCase();
  });

  const userIsOrganizer = $derived(
    !!(invite.organizer?.email && invite.organizer.email.toLowerCase() === userEmail),
  );

  const acceptedCount = $derived(
    invite.attendees.filter((a) => (a.partstat || '').toUpperCase() === 'ACCEPTED').length,
  );

  const partstatLabel = (p?: string): string => {
    switch ((p || '').toUpperCase()) {
      case 'ACCEPTED':
        return i18n.t('ui.calendar.invite.yes');
      case 'DECLINED':
        return i18n.t('ui.calendar.invite.no');
      case 'TENTATIVE':
        return i18n.t('ui.calendar.invite.maybe');
      case 'NEEDS-ACTION':
        return i18n.t('ui.calendar.invite.pending');
      default:
        return p || '';
    }
  };

  const titleText = $derived((invite.summary || 'Event').replace(/\s+/g, ' ').trim());

  const formatRange = (start: Date | null, end: Date | null, allDay: boolean): string => {
    if (!start) return '';
    const dateOpts: Intl.DateTimeFormatOptions = {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    };
    const timeOpts: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
    if (allDay || !end) {
      const first = start.toLocaleDateString(undefined, dateOpts);
      if (!end) return first;
      // The end of whole days is the day after the last one.
      const lastDay = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 1);
      return lastDay > start
        ? `${first} – ${lastDay.toLocaleDateString(undefined, dateOpts)}`
        : first;
    }
    const sameDay = start.toDateString() === end.toDateString();
    const startStr = `${start.toLocaleDateString(undefined, dateOpts)} · ${start.toLocaleTimeString(undefined, timeOpts)}`;
    if (sameDay) {
      return `${startStr} – ${end.toLocaleTimeString(undefined, timeOpts)}`;
    }
    return `${startStr} – ${end.toLocaleDateString(undefined, dateOpts)} ${end.toLocaleTimeString(undefined, timeOpts)}`;
  };

  const getCalId = (cal: unknown): string =>
    ((cal as Record<string, unknown>)?.id ||
      (cal as Record<string, unknown>)?.calendar_id ||
      (cal as Record<string, unknown>)?.uid ||
      '') as string;

  const getCalLabel = (cal: unknown): string =>
    ((cal as Record<string, unknown>)?.summary ||
      (cal as Record<string, unknown>)?.name ||
      (cal as Record<string, unknown>)?.label ||
      '') as string;

  // The server auto-imports incoming text/calendar invites, so a cache-only
  // lookup misses the freshly-imported event and would create a duplicate.
  const fetchEventByUid = (uid: string): Promise<Record<string, unknown> | null> =>
    calendarBackend().findEventByUid(uid);

  const accountKey = (): string => (onScreen ? activeAccount() : account);

  // The Forward Email API, or the account's own CalDAV server. The card is
  // only given calendar={true} when there is one.
  const calendarBackend = (): CalendarBackend => {
    const backend = calendarBackendFor(accountKey());
    if (!backend) throw new Error(i18n.t('ui.calendar.invite.noCalendarAccount'));
    return backend;
  };

  const defaultCalendarKey = (): string => `default_calendar_id_${accountKey()}`;

  // The calendars an event can go on: not one shared to look at, nor one that
  // takes only tasks.
  const listEventCalendars = async (): Promise<Array<Record<string, unknown>>> => {
    const list = ((await calendarBackend().listCalendars()) || []) as Array<
      Record<string, unknown>
    >;
    return list.filter(({ read_only, components }) => {
      const takes = Array.isArray(components) ? components : [];
      return read_only !== true && (!takes.length || takes.includes('VEVENT'));
    });
  };

  // Selection precedence: user's saved default → calendar literally named
  // "Calendar" → first in server-returned list. Falling back to list[0] is
  // why invites previously appeared to land on a random calendar when the
  // primary wasn't named "Calendar".
  const pickCalendarId = (list: unknown[]): string => {
    if (!Array.isArray(list) || list.length === 0) return '';
    const saved = (Local.get(defaultCalendarKey()) as string) || '';
    if (saved && list.some((c) => getCalId(c) === saved)) return saved;
    const preferred = list.find((c) => getCalLabel(c) === 'Calendar');
    return getCalId(preferred || list[0]);
  };

  const calendarIdOf = (ev: Record<string, unknown> | null | undefined): string =>
    ((ev?.calendarId || ev?.calendar_id || '') as string) || '';

  const icalOf = (ev: Record<string, unknown> | null | undefined): string =>
    (ev?.ical as string) ||
    ((ev?.raw as Record<string, unknown> | undefined)?.ical as string) ||
    '';

  const saveIcs = async () => {
    const name = (invite.summary || 'invite').replace(/[^a-z0-9]/gi, '_') || 'invite';
    if ((await downloadFile(invite.raw, `${name}.ics`, 'text/calendar')) === false) {
      error = i18n.t('ui.calendar.invite.saveFileFailed');
    }
  };

  onMount(async () => {
    if (!calendar) return;
    try {
      const all = await db.meta.get(`calendar_events_${accountKey()}_all`);
      const events = (all?.value as Array<Record<string, unknown>>) || [];
      cachedEventMatch = findMatchingCachedEvent(invite, events);
      conflicts = findConflictingEvents(invite, events);
    } catch {
      // cache miss is fine — Phase 1 still works
    }

    // Eagerly fetch the calendar list so the picker is populated before the
    // user clicks Add. Failures fall back to the on-demand fetch in handleAdd.
    try {
      const list = await listEventCalendars();
      calendarList = list;
      const current = calendarIdOf(cachedEventMatch);
      selectedCalendarId = list.some((c) => getCalId(c) === current)
        ? current
        : pickCalendarId(list);
    } catch {
      // ignore — handleAdd will retry
    }
  });

  const dispatchCalendarChange = (action: 'created' | 'updated' | 'deleted') => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(
      new CustomEvent('webmail:calendar-events-changed', {
        detail: { uid: invite.uid, action },
      }),
    );
  };

  const persistAddedToCache = async (calendarId: string, response: Record<string, unknown>) => {
    try {
      const cacheKey = `calendar_events_${accountKey()}_all`;
      const cached = await db.meta.get(cacheKey);
      const list = ((cached?.value as Array<Record<string, unknown>>) || []).filter(
        (ev) => String(ev.uid || ev.id || '') !== invite.uid,
      );
      const newId =
        (response?.id as string) ||
        (response?.uid as string) ||
        (response?.event_id as string) ||
        invite.uid;
      const newEntry: Record<string, unknown> = {
        id: newId,
        uid: invite.uid,
        title: invite.summary,
        start: invite.startDate?.toISOString() || '',
        end: invite.endDate?.toISOString() || '',
        calendarId,
        location: invite.location,
        url: invite.url,
        raw: response || { uid: invite.uid },
      };
      await db.meta.put({
        key: cacheKey,
        value: [...list, newEntry],
        updatedAt: Date.now(),
      });
      cachedEventMatch = newEntry;
    } catch {
      // cache write failures don't break the flow
    }
  };

  // The series on this device after some of its occurrences changed.
  const persistSeriesToCache = async (id: string, ical: string) => {
    try {
      const cacheKey = `calendar_events_${accountKey()}_all`;
      const cached = await db.meta.get(cacheKey);
      const list = (cached?.value as Array<Record<string, unknown>>) || [];
      await db.meta.put({
        key: cacheKey,
        value: list.map((ev) =>
          String(ev.id || '') === id || String(ev.uid || '') === invite.uid
            ? { ...ev, raw: { ...((ev.raw as Record<string, unknown>) || {}), ical } }
            : ev,
        ),
        updatedAt: Date.now(),
      });
    } catch {
      // cache write failures don't break the flow
    }
  };

  const handleAdd = async () => {
    if (saving || added) return;
    saving = true;
    error = '';
    try {
      let list = calendarList;
      if (!list?.length) {
        list = await listEventCalendars();
        calendarList = list;
      }
      // Authoritative server-side UID check: catches both a stale local cache
      // and the server's own auto-import of incoming invites. Without this,
      // clicking "Add" after the server has already imported produces a duplicate.
      const remoteMatch = await fetchEventByUid(invite.uid);
      const matchId =
        (remoteMatch?.id as string) ||
        (remoteMatch?.uid as string) ||
        (cachedEventMatch?.id as string) ||
        '';
      const wasUpdate = !!matchId;
      // An event already on a calendar stays on it unless the user picked another.
      const calendarId =
        (wasUpdate &&
          !calendarPicked &&
          (calendarIdOf(remoteMatch) || calendarIdOf(cachedEventMatch))) ||
        selectedCalendarId ||
        pickCalendarId(list);
      if (!calendarId) {
        error = i18n.t('ui.calendar.invite.noCalendarFound');
        return;
      }
      const existingIcal = icalOf(remoteMatch) || icalOf(cachedEventMatch);
      if (remoteMatch) cachedEventMatch = remoteMatch;

      // A reply invite (an attendee's RSVP) only carries the organizer plus
      // that one attendee. Merge its PARTSTAT into the existing event's full
      // attendee list instead of overwriting the event with the truncated
      // reply, which would drop every other attendee.
      //
      // An emailed copy that names the user as organizer never schedules:
      // the user's own event is already on the calendar (and is left as it
      // is), and anyone can send one naming the user to have invitations
      // sent from the user's address.  A reply only updates the answer of
      // the attendee who sent it.
      //
      const noScheduling = { noSchedulingFor: userEmail };
      let ical = '';
      if (invite.method === 'REPLY' && wasUpdate) {
        ical = existingIcal
          ? normalizeIcsForCalendar(mergeReplyIntoIcs(existingIcal, invite.raw, sender))
          : normalizeIcsForCalendar(invite.raw, noScheduling);
      } else if (!(userIsOrganizer && wasUpdate)) {
        ical = normalizeIcsForCalendar(invite.raw, noScheduling);
        // One occurrence of a series on the calendar: the rest stays.
        if (invite.occurrenceOnly && wasUpdate) {
          if (!existingIcal) throw new Error(i18n.t('ui.calendar.invite.addFailed'));
          ical = applyOccurrenceInvite(existingIcal, ical, false);
        }
      }

      let response: Record<string, unknown> = {};
      if (!ical) {
        response = remoteMatch || cachedEventMatch || {};
      } else if (wasUpdate) {
        response =
          ((await calendarBackend().updateEvent(String(matchId), calendarId, ical)) as Record<
            string,
            unknown
          >) || {};
      } else {
        response =
          ((await calendarBackend().createEvent(calendarId, ical)) as Record<string, unknown>) ||
          {};
        // Persist the user's choice as the default for future invites.
        Local.set(defaultCalendarKey(), calendarId);
      }
      if (invite.occurrenceOnly && wasUpdate) {
        if (ical) await persistSeriesToCache(String(matchId), ical);
      } else await persistAddedToCache(calendarId, response);
      dispatchCalendarChange(wasUpdate ? 'updated' : 'created');
      updated = wasUpdate;
      added = true;
      onAdded?.();
    } catch (err) {
      if (!isDemoBlockedError(err)) {
        error = (err as Error)?.message || i18n.t('ui.calendar.invite.addFailed');
      }
    } finally {
      saving = false;
    }
  };

  const handleRemove = async () => {
    if (saving || removed) return;
    if (!cachedEventMatch?.id) {
      error = i18n.t('ui.calendar.invite.noMatchingEvent');
      return;
    }
    const target = cachedEventMatch;
    const persistId = String(target.id);
    const calendarId = calendarIdOf(target);
    const cacheKey = `calendar_events_${accountKey()}_all`;

    // Only some occurrences were cancelled: the series stays without them.
    // (nothing left means the calendar held only those occurrences)
    if (invite.occurrenceOnly) {
      saving = true;
      error = '';
      try {
        const stored = icalOf(await fetchEventByUid(invite.uid)) || icalOf(target);
        if (!stored) throw new Error(i18n.t('ui.calendar.invite.removeFailed'));
        const ical = applyOccurrenceInvite(stored, invite.raw, true);
        if (ical) {
          await calendarBackend().updateEvent(persistId, calendarId, ical);
          await persistSeriesToCache(persistId, ical);
          dispatchCalendarChange('updated');
          removed = true;
          return;
        }
      } catch (err) {
        if (!isDemoBlockedError(err)) {
          error = (err as Error)?.message || i18n.t('ui.calendar.invite.removeFailed');
        }
        return;
      } finally {
        saving = false;
      }
    }

    // Flip the card and prune the cache right away. The server delete runs
    // below and reverts both if it fails.
    error = '';
    cachedEventMatch = null;
    removed = true;
    let previousCache: Array<Record<string, unknown>> | null = null;
    try {
      const cached = await db.meta.get(cacheKey);
      previousCache = (cached?.value as Array<Record<string, unknown>>) || [];
      const list = previousCache.filter(
        (ev) => String(ev.id || '') !== persistId && String(ev.uid || '') !== invite.uid,
      );
      await db.meta.put({ key: cacheKey, value: list, updatedAt: Date.now() });
    } catch {
      // cache update failure is non-fatal
    }

    try {
      await calendarBackend().deleteEvent(String(persistId), calendarId);
      // Notify the calendar view only after the server confirms, so a
      // triggered refetch cannot re-surface the not-yet-deleted event.
      dispatchCalendarChange('deleted');
    } catch (err) {
      const httpStatus =
        (err as { status?: number })?.status || (err as { statusCode?: number })?.statusCode;
      // Already gone server side counts as a successful delete.
      if (httpStatus === 404) {
        dispatchCalendarChange('deleted');
        return;
      }
      removed = false;
      cachedEventMatch = target;
      if (previousCache) {
        db.meta.put({ key: cacheKey, value: previousCache, updatedAt: Date.now() }).catch(() => {});
      }
      if (!isDemoBlockedError(err)) {
        error = (err as Error)?.message || i18n.t('ui.calendar.invite.removeFailed');
      }
    }
  };

  const sendRsvp = async (partstat: RsvpStatus) => {
    if (rsvpSending || rsvpSent) return;
    if (!userEmail || !invite.organizer?.email) {
      error = i18n.t('ui.calendar.invite.rsvpMissingEmail');
      return;
    }
    rsvpSending = partstat;
    error = '';
    try {
      const replyIcs = buildReplyIcs(invite, userEmail, partstat);
      if (!replyIcs) {
        error = i18n.t('ui.calendar.invite.rsvpBuildFailed');
        rsvpSending = null;
        return;
      }
      const verb =
        partstat === 'ACCEPTED' ? 'Accepted' : partstat === 'DECLINED' ? 'Declined' : 'Tentative';
      const subject = `${verb}: ${titleText}`;
      const text = `${verb} the invitation: ${titleText}.`;
      const html = `<p>${verb} the invitation: <strong>${escapeHtml(titleText)}</strong>.</p>`;
      const filename = (invite.summary || 'invite').replace(/[^a-z0-9]/gi, '_') || 'invite';
      const base64 = btoa(unescape(encodeURIComponent(replyIcs)));
      const email = {
        from: userEmail,
        to: [invite.organizer.email],
        subject,
        text,
        html,
        attachments: [
          {
            filename: `${filename}.ics`,
            contentType: 'text/calendar; method=REPLY; charset=UTF-8',
            content: base64,
            encoding: 'base64',
          },
        ],
        has_attachment: true,
        save_sent: true,
      };
      await queueEmail(email, { sendAs: onScreen ? null : account });
      rsvpSent = partstat;
    } catch (err) {
      if (!isDemoBlockedError(err)) {
        error = (err as Error)?.message || i18n.t('ui.calendar.invite.rsvpSendFailed');
      }
    } finally {
      rsvpSending = null;
    }
  };
</script>

<Card.Root class={isCancel ? 'border-destructive/50' : 'border-primary/40'}>
  <Card.Header class="pb-3">
    <div class="flex items-start gap-3">
      <CalendarIcon
        class="mt-0.5 h-5 w-5 shrink-0 {isCancel ? 'text-destructive' : 'text-fg-link'}"
      />
      <div class="min-w-0 flex-1">
        <Card.Title class="truncate text-base">
          {#if isCancel}{$t('ui.calendar.invite.cancelledPrefix')}
          {/if}{invite.summary || $t('ui.calendar.invite.defaultTitle')}
        </Card.Title>
        {#if invite.organizer?.email}
          <Card.Description class="truncate">
            {$t('ui.calendar.invite.from', {
              name: invite.organizer.name || invite.organizer.email,
            })}
          </Card.Description>
        {/if}
      </div>
      {#if invite.method && invite.method !== 'PUBLISH'}
        <Badge variant={isCancel ? 'destructive' : 'secondary'} class="shrink-0 text-xs">
          {invite.method}
        </Badge>
      {/if}
    </div>
  </Card.Header>

  <Card.Content class="space-y-2 text-sm">
    {#if invite.startDate}
      <div class="flex items-start gap-2">
        <Clock class="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <span>{formatRange(invite.startDate, invite.endDate, invite.allDay)}</span>
      </div>
    {/if}
    {#if invite.location}
      <div class="flex items-start gap-2">
        <MapPin class="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <span class="break-words">{invite.location}</span>
      </div>
    {/if}
    {#if invite.attendees.length}
      <div class="flex items-start gap-2">
        <Users class="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <span class="text-muted-foreground">
          {invite.attendees.length === 1
            ? $t('ui.calendar.invite.oneAttendee', { count: 1 })
            : $t('ui.calendar.invite.manyAttendees', { count: invite.attendees.length })}
          {#if acceptedCount > 0}
            · {$t('ui.calendar.invite.accepted', { count: acceptedCount })}
          {/if}
        </span>
      </div>
    {/if}
    {#if invite.recurrence}
      <div class="text-xs text-muted-foreground">
        {$t('ui.calendar.invite.recurring', {
          rule: describeRecurrenceSpec(parseRrule({ ical: invite.raw }), invite.startDate, $t),
        })}
      </div>
    {/if}
    {#if conflicts.length > 0 && !isCancel}
      <div
        class="flex items-start gap-2 rounded border border-state-caution/40 bg-state-caution/10 p-2 text-xs text-state-caution"
      >
        <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>
          {conflicts.length === 1
            ? $t('ui.calendar.invite.oneConflict', { count: 1 })
            : $t('ui.calendar.invite.manyConflicts', { count: conflicts.length })}
        </span>
      </div>
    {/if}
  </Card.Content>

  <Card.Footer class="flex flex-col gap-3 pt-3">
    {#if isCancel}
      {#if !calendar}
        <span class="text-xs text-muted-foreground">
          {$t('ui.calendar.invite.cancelledByOrganizer')}
        </span>
      {:else if removed}
        <div class="flex w-full items-center gap-2 text-sm text-muted-foreground">
          <CheckCircle2 class="h-4 w-4" />
          {$t('ui.calendar.invite.removed')}
        </div>
      {:else if cachedEventMatch}
        <Button
          variant="destructive"
          onclick={handleRemove}
          disabled={saving}
          class="w-full sm:w-auto"
        >
          {saving ? $t('ui.calendar.invite.removing') : $t('ui.calendar.invite.remove')}
        </Button>
      {:else}
        <span class="text-xs text-muted-foreground">
          {$t('ui.calendar.invite.cancelledByOrganizer')}
        </span>
      {/if}
    {:else}
      <div class="flex w-full flex-wrap items-center gap-2">
        {#if !calendar}
          <Button variant="outline" onclick={saveIcs} class="flex-1 sm:flex-none">
            {$t('ui.calendar.invite.saveFile')}
          </Button>
          <span class="text-xs text-muted-foreground">{$t('ui.calendar.invite.saveFileHint')}</span>
        {:else if added}
          <span class="flex items-center gap-2 text-sm text-state-success">
            <CheckCircle2 class="h-4 w-4" />
            {updated
              ? $t('ui.calendar.invite.updatedOnCalendar')
              : $t('ui.calendar.invite.addedToCalendar')}
          </span>
        {:else}
          <Button onclick={handleAdd} disabled={saving} class="flex-1 sm:flex-none">
            {#if saving}
              {cachedEventMatch
                ? $t('ui.calendar.invite.updating')
                : $t('ui.calendar.invite.adding')}
            {:else}
              {cachedEventMatch
                ? $t('ui.calendar.invite.updateEvent')
                : $t('ui.calendar.invite.addToCalendar')}
            {/if}
          </Button>
          {#if calendarList.length > 1}
            <select
              bind:value={selectedCalendarId}
              onchange={() => (calendarPicked = true)}
              disabled={saving}
              class="h-9 border border-input bg-surface-sunken pl-3 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
              aria-label={$t('ui.calendar.invite.calendarPicker')}
            >
              {#each calendarList as cal (getCalId(cal))}
                <option value={getCalId(cal)}>{getCalLabel(cal) || getCalId(cal)}</option>
              {/each}
            </select>
          {/if}
        {/if}
      </div>

      {#if !userIsOrganizer && invite.organizer?.email && userEmail}
        <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
          <span class="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            {$t('ui.calendar.invite.rsvp')}
          </span>
          <div class="flex flex-wrap gap-2">
            <Button
              variant={rsvpSent === 'ACCEPTED' ? 'default' : 'outline'}
              size="sm"
              disabled={!!rsvpSent || !!rsvpSending}
              onclick={() => sendRsvp('ACCEPTED')}
            >
              {rsvpSending === 'ACCEPTED'
                ? $t('ui.calendar.invite.sending')
                : $t('ui.calendar.invite.yes')}
            </Button>
            <Button
              variant={rsvpSent === 'TENTATIVE' ? 'default' : 'outline'}
              size="sm"
              disabled={!!rsvpSent || !!rsvpSending}
              onclick={() => sendRsvp('TENTATIVE')}
            >
              {rsvpSending === 'TENTATIVE'
                ? $t('ui.calendar.invite.sending')
                : $t('ui.calendar.invite.maybe')}
            </Button>
            <Button
              variant={rsvpSent === 'DECLINED' ? 'default' : 'outline'}
              size="sm"
              disabled={!!rsvpSent || !!rsvpSending}
              onclick={() => sendRsvp('DECLINED')}
            >
              {rsvpSending === 'DECLINED'
                ? $t('ui.calendar.invite.sending')
                : $t('ui.calendar.invite.no')}
            </Button>
          </div>
          {#if rsvpSent}
            <span class="text-xs text-muted-foreground">
              {$t('ui.calendar.invite.replyQueued', { status: partstatLabel(rsvpSent) })}
            </span>
          {/if}
        </div>
      {/if}
    {/if}

    {#if error}
      <p class="text-xs text-destructive">{error}</p>
    {/if}
  </Card.Footer>
</Card.Root>
