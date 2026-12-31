import { randomUUID } from 'node:crypto'
import type { ISqliteDatabase } from '../sqlite-driver'
import type {
  CalendarEvent,
  EventException,
  EventSnapshot,
  RecurringSaveResult,
  SavedChange,
  EventSearchResult,
  ExpandedOccurrence,
  Attendee,
  CreateEventInput,
  UpdateEventInput,
  MoveEventInput,
  CopyEventInput,
  UpdateRecurringScopeInput,
  DeleteRecurringScopeInput,
  LunarRecurrenceSpec,
  MaterializeLunarInput,
  DetachLunarInput,
  SyncConflict,
  RsvpResponse,
  CalendarMoveBlock
} from '@shared/event-model'
import { calendarMoveBlock, invitationSelf } from '@shared/event-model'
import type { TitleSample } from '@shared/title-suggestions'
import type { LocationSample } from '@shared/location-suggestions'
import { alarmsEqual, parseAlarmColumn, serializeAlarm, type EventAlarm } from '@shared/event-alarm'
import { parseRemindersJson, serializeReminders, type EventReminder } from '@shared/reminders'
import { resolveLunarOccurrence } from '@shared/lunar-vietnam'
import { expandOccurrences } from '@shared/expand-occurrences'
import { nearestOccurrence } from '@shared/nearest-occurrence'
import { CALENDAR_MAX_OCCURRENCES, calendarExpansionBudget, type ExpansionBudget } from '@shared/bounded-rrule'
import {
  namedDays,
  ownColorOfSeries,
  ownOfSeries,
  ruleForMovedStart,
  seriesDatesMove,
  seriesEndMs,
  seriesZone,
  untilForMovedStart,
  untilOf,
  wallTime
} from '@shared/series-update'
import { DateTime } from 'luxon'
import { log } from '../../log'

export class ReadOnlyCalendarError extends Error {
  constructor(calendarId: string) {
    super(`Cannot modify events in read-only calendar: ${calendarId}`)
    this.name = 'ReadOnlyCalendarError'
  }
}

/** What a move the provider cannot make is refused with (see calendarMoveBlock). */
const MOVE_REFUSED: Record<CalendarMoveBlock, string> = {
  otherAccount:
    "This event is already on its account's server, so it can only move to another calendar of the same account. Copy it to the other calendar instead, then delete it here.",
  invitation: 'An invitation stays in the calendar it was sent to.',
  meeting:
    'Only Google can move a meeting with guests to another calendar: Outlook and CalDAV servers would cancel it for every guest and invite them all again.'
}

/** A row of `events`, as `SELECT *` reads it. */
export interface EventRow {
  id: string
  calendar_id: string
  provider_event_id: string | null
  uid: string
  title: string
  notes: string | null
  location: string | null
  dtstart_utc: string
  dtend_utc: string
  tzid: string
  all_day: number
  rrule: string | null
  rdate: string | null
  exdate: string | null
  lunar_rule: string | null
  lunar_source_event_id: string | null
  color: string | null
  meeting_url: string | null
  reminders: string | null
  /** JSON, 'none', or NULL while not known (event-alarm.ts). */
  alarm: string | null
  etag: string | null
  dirty: number
  has_conflict: number
  is_deleted: number
  /** 1 once the guest list has been read from the provider (migration 016). */
  attendees_synced: number
  /** A reply to an invitation waiting to be sent. */
  rsvp_pending: string | null
  /** The calendar the event was moved out of here, until the move reaches the provider. */
  moved_from_calendar_id: string | null
  /** 1 when a conflict was resolved as "keep mine": the next push goes without
   *  If-Match, over whatever the provider has now (migration 023). */
  keep_mine: number
  /** The date of someone else's series this event stands for, when that
   *  series is not here (a CalDAV invitation to some of its dates, migration 025). */
  recurrence_id: string | null
  /** The id this event's create goes out with until the provider has it
   *  (migration 028; see assignCreateId). */
  create_id: string | null
  created_at: string
  updated_at: string
}

function parseLunarRule(raw: string | null): LunarRecurrenceSpec | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed.day === 'number' &&
      typeof parsed.month === 'number' &&
      typeof parsed.leap === 'boolean'
    ) {
      return { day: parsed.day, month: parsed.month, leap: parsed.leap }
    }
  } catch {
    // Ignore malformed spec
  }
  return undefined
}

interface ExceptionRow {
  id: string
  master_event_id: string
  original_start_utc: string
  is_cancelled: number
  title: string | null
  notes: string | null
  location: string | null
  dtstart_utc: string | null
  dtend_utc: string | null
  tzid: string | null
  all_day: number | null
  color: string | null
  /** NULL: the series'. */
  alarm: string | null
  dirty: number
  etag: string | null
  provider_instance_id: string | null
  created_at: string
  updated_at: string
}

/** One occurrence of a series as the provider has it, to store as an exception. */
export interface PulledOccurrenceOverride {
  originalStartUtc: string
  isCancelled: boolean
  title?: string
  notes?: string
  location?: string
  dtStartUtc?: string
  dtEndUtc?: string
  tzid?: string
  allDay?: boolean
  /** The provider's id for the occurrence, which a push of an edit to it targets. */
  providerInstanceId?: string
}

function mapRowToEvent(row: EventRow): CalendarEvent {
  return {
    providerEventId: row.provider_event_id ?? undefined,
    id: row.id,
    calendarId: row.calendar_id,
    uid: row.uid,
    title: row.title,
    notes: row.notes || undefined,
    location: row.location || undefined,
    dtStartUtc: row.dtstart_utc,
    dtEndUtc: row.dtend_utc,
    tzid: row.tzid,
    allDay: row.all_day === 1,
    rrule: row.rrule || undefined,
    rdate: row.rdate || undefined,
    exdate: row.exdate || undefined,
    lunarRule: parseLunarRule(row.lunar_rule),
    lunarSourceEventId: row.lunar_source_event_id || undefined,
    color: row.color || undefined,
    meetingUrl: row.meeting_url || undefined,
    reminders: parseRemindersJson(row.reminders),
    alarm: parseAlarmColumn(row.alarm),
    etag: row.etag || undefined,
    dirty: row.dirty === 1,
    hasConflict: row.has_conflict === 1,
    isDeleted: row.is_deleted === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function mapRowToException(row: ExceptionRow): EventException {
  return {
    id: row.id,
    masterEventId: row.master_event_id,
    originalStartUtc: row.original_start_utc,
    isCancelled: row.is_cancelled === 1,
    title: row.title || undefined,
    // NULL is the series' text; '' is none, removed from this occurrence alone.
    notes: row.notes ?? undefined,
    location: row.location ?? undefined,
    dtStartUtc: row.dtstart_utc || undefined,
    dtEndUtc: row.dtend_utc || undefined,
    tzid: row.tzid || undefined,
    // NULL means "inherit the master's all-day flag".
    allDay: row.all_day === null ? undefined : row.all_day === 1,
    color: row.color || undefined,
    alarm: parseAlarmColumn(row.alarm),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/**
 * The rule of a series' dates from `splitUtc` on, for "this and following".
 * A COUNT counts the dates the rule makes from the series' first, deleted
 * ones included (RFC 5545), so the rest gets what is left of it after the
 * dates before the split. An UNTIL stays as it is.
 */
function remainingRule(series: CalendarEvent, splitUtc: number): string | undefined {
  const rule = series.rrule
  const count = rule ? /(^|;)COUNT=(\d+)/i.exec(rule) : null
  if (!rule || !count) return rule
  const before = expandOccurrences(
    { ...series, exdate: undefined },
    [],
    series.dtStartUtc,
    new Date(splitUtc - 1).toISOString()
  ).filter((o) => Date.parse(o.originalStartUtc) < splitUtc).length
  return rule.replace(/(^|;)COUNT=\d+/i, `$1COUNT=${Math.max(1, Number(count[2]) - before)}`)
}

/**
 * The rule of a series whose first date moved from `from` to `to` (clock
 * readings, see wallTime). One that still names the days the series' rule
 * `stored` named - left alone by the edit, or rebuilt by the editor from them -
 * moves to the new start's days (ruleForMovedStart). Days the user picked
 * differently in the editor are theirs.
 */
function ruleFollowingStart<T extends string | null | undefined>(
  rule: T,
  stored: string | undefined,
  from: DateTime,
  to: DateTime
): T | string {
  if (!rule || !stored || namedDays(rule) !== namedDays(stored)) return rule
  return ruleForMovedStart(rule, from, to)
}

/**
 * Where a date of a series lands once the series' dates moved on the clock as
 * `place` says (seriesDatesMove), out of `fromZone` into the zone `series` now
 * repeats in - or null when that is no date of `series`, which can happen where
 * its days did not follow the move. Only the series' own rule is consulted.
 */
function occurrenceMover(
  series: CalendarEvent,
  fromZone: string,
  place: ((date: DateTime) => DateTime) | null
): (isoUtc: string) => string | null {
  const zone = seriesZone(series.allDay, series.tzid)
  const plain = { ...series, exdate: undefined, isDeleted: false }
  return (isoUtc) => {
    const was = wallTime(isoUtc, fromZone)
    const moved = (place && was.isValid ? place(was) : was).setZone(zone, { keepLocalTime: true }).toUTC()
    if (!moved.isValid) return null
    const at = moved.toMillis()
    const around = expandOccurrences(plain, [], new Date(at - 1000).toISOString(), new Date(at + 1000).toISOString())
    return around.some((o) => Date.parse(o.originalStartUtc) === at) ? moved.toISO() : null
  }
}

/** A comma-separated list of dates (EXDATE), moved; the ones that land on no date go. */
function moveDates(list: string, move: (isoUtc: string) => string | null): string {
  return list
    .split(',')
    .map((d) => d.trim())
    .filter(Boolean)
    .map(move)
    .filter((d): d is string => d !== null)
    .join(',')
}

/**
 * Whether a "this and following" starts at the series' first date, and so is
 * the whole series, as Google Calendar treats it. Ended the second before its
 * first date, the series kept no date at all: an event with none, sent to the
 * server as a series whose UNTIL is before its start, and an edit made a
 * second series for the rest beside it.
 */
export function fromFirstDate(series: CalendarEvent, request: { scope: string; originalStartUtc: string }): boolean {
  return request.scope === 'future' && Date.parse(request.originalStartUtc) <= Date.parse(series.dtStartUtc)
}

/** How far back a series' dates are looked for before a range (expandOccurrences' MAX_LOOK_BACK_MS). */
const LOOK_BACK_MS = 366 * 86_400_000

/** What is known of where a counted series ends. */
interface CountedEnd {
  /** When its last date starts; null while no walk has come to it. */
  last: number | null
  /** The walk got this far without coming to it. */
  runsPast: number
}

/** By series and version, so a series is walked once and not on every query. Oldest used first. */
const countedEnds = new Map<string, CountedEnd>()
const COUNTED_ENDS_KEPT = 20_000

/** How far past the range asked about a counted series is walked, so that
 *  neither the next month nor the next reminder check walks it again. */
const COUNTED_WALK_AHEAD_MS = 366 * 86_400_000

/** What one query may spend on finding where a calendar's counted series end
 *  (see bounded-rrule.ts for the units): some thousand ordinary ones. The
 *  others are taken as still running, which is only slower, and are walked by
 *  the queries after it. */
const countedEndsBudget = (): ExpansionBudget => ({ remaining: 1_000_000, occurrencesLeft: 20_000 })

/**
 * Whether the last date the rule itself gives starts before `beforeMs`: by its
 * UNTIL, or for one that ends with a COUNT, by walking it.
 *
 * Only as far as the range, on an allowance the calendar's series share. The
 * walk went on for two centuries and nothing metered it, so one 200-byte event
 * (FREQ=DAILY;COUNT=99999) froze the app for three seconds, one with a time for
 * every hour for half a minute, and a feed of them at every launch.
 */
function ruleEndsBefore(series: CalendarEvent, beforeMs: number, budget: ExpansionBudget): boolean {
  const rule = series.rrule
  if (!rule) return false
  const until = seriesEndMs(rule, series.allDay)
  if (until !== null) return until < beforeMs
  const count = /(?:^|;)COUNT=(\d+)/i.exec(rule)
  if (!count || !(Date.parse(series.dtStartUtc) < beforeMs)) return false

  const key = `${series.id}|${series.updatedAt}|${series.dtStartUtc}|${rule}`
  const known = countedEnds.get(key)
  if (known) {
    countedEnds.delete(key)
    countedEnds.set(key, known)
    if (known.last !== null) return known.last < beforeMs
    if (beforeMs <= known.runsPast) return false
  }
  if (budget.remaining <= 0 || budget.occurrencesLeft! <= 0) return false
  const runsPast = beforeMs + COUNTED_WALK_AHEAD_MS
  const dates = expandOccurrences(
    { ...series, exdate: undefined },
    [],
    series.dtStartUtc,
    new Date(runsPast).toISOString(),
    undefined,
    budget
  )
  // Fewer: it runs on, or the walk was cut short and cannot say.
  const last = dates.length === Number(count[1]) ? Date.parse(dates[dates.length - 1].originalStartUtc) : null
  if (!known && countedEnds.size >= COUNTED_ENDS_KEPT) countedEnds.delete(countedEnds.keys().next().value!)
  countedEnds.set(key, { last, runsPast })
  return last !== null && last < beforeMs
}

/**
 * Whether one of a series' dates was moved to where it ends at `fromMs` or
 * later: what a series that is over can still show.
 */
function movedPast(series: CalendarEvent, exceptions: readonly EventException[], fromMs: number): boolean {
  const lengthMs = seriesLengthMs(series)
  return exceptions.some(
    (ex) => !ex.isCancelled && ex.dtStartUtc !== undefined && Date.parse(ex.dtEndUtc ?? ex.dtStartUtc) + lengthMs >= fromMs
  )
}

const seriesLengthMs = (series: CalendarEvent): number =>
  Math.min(Math.max(0, Date.parse(series.dtEndUtc) - Date.parse(series.dtStartUtc)), LOOK_BACK_MS)

/**
 * Whether the last date the rule itself gives ended before `fromMs`. Most of a
 * calendar's history is series like that, and each cost a walk of its rule on
 * every query - the views and the reminder check every 30 seconds.
 */
function ruleOverBefore(series: CalendarEvent, fromMs: number, budget: ExpansionBudget): boolean {
  return ruleEndsBefore(series, fromMs - seriesLengthMs(series), budget)
}

/** Calendars whose series have filled a query's share of dates (see
 *  CALENDAR_MAX_OCCURRENCES) since the app started: logged once each, as the
 *  same views are queried again and again. */
const cappedCalendars = new Set<string>()

function reportCappedCalendar(calendarId: string): void {
  if (cappedCalendars.has(calendarId)) return
  cappedCalendars.add(calendarId)
  log(
    'warn',
    `Calendar ${calendarId} has more than ${CALENDAR_MAX_OCCURRENCES} repeating dates in one view; the rest of its series are not shown`
  )
}

/** A guest list compared for change: who, in what role, with what answer. */
function guestListKey(attendees: readonly Attendee[] | undefined): string {
  return JSON.stringify(
    (attendees || [])
      .map((a) => [a.email.toLowerCase(), a.role ?? '', a.responseStatus ?? 'needsAction', a.displayName ?? ''])
      .sort((x, y) => x[0].localeCompare(y[0]))
  )
}

/** A date's own alarm as stored: NULL where it is the series', which it then follows. */
export function ownAlarmOfSeries(own: EventAlarm | null | undefined, series: EventAlarm | null | undefined): string | null {
  return own === undefined || alarmsEqual(own, series) ? null : serializeAlarm(own)
}

export class EventsRepo {
  constructor(private db: ISqliteDatabase) {}

  private checkReadOnlyCalendar(calendarId: string, allowReadOnly = false): void {
    if (allowReadOnly) return
    const row = this.db
      .prepare('SELECT is_read_only FROM calendars WHERE id = ?')
      .get<{ is_read_only: number }>(calendarId)
    if (row && row.is_read_only === 1) {
      throw new ReadOnlyCalendarError(calendarId)
    }
  }

  private getAttendeesForEvent(eventId: string): Attendee[] {
    try {
      const rows = this.db
        .prepare(
          'SELECT email, display_name, response_status, is_organizer, is_self, role FROM attendees WHERE event_id = ?'
        )
        .all<{
          email: string
          display_name: string | null
          response_status: Attendee['responseStatus']
          is_organizer: number
          is_self: number
          role: Attendee['role'] | null
        }>(eventId)

      return rows.map((r) => ({
        email: r.email,
        displayName: r.display_name || undefined,
        responseStatus: r.response_status,
        isOrganizer: r.is_organizer === 1,
        isSelf: r.is_self === 1,
        role: r.role || undefined
      }))
    } catch {
      return []
    }
  }

  /** The guest lists of several events, by event id. */
  private getAttendeesForEvents(eventIds: string[]): Map<string, Attendee[]> {
    const byEvent = new Map<string, Attendee[]>()
    for (const ids of EventsRepo.chunk(eventIds)) {
      const rows = this.db
        .prepare(
          `SELECT event_id, email, display_name, response_status, is_organizer, is_self, role
           FROM attendees WHERE event_id IN (${ids.map(() => '?').join(',')})`
        )
        .all<{
          event_id: string
          email: string
          display_name: string | null
          response_status: Attendee['responseStatus']
          is_organizer: number
          is_self: number
          role: Attendee['role'] | null
        }>(...ids)
      for (const r of rows) {
        const list = byEvent.get(r.event_id) ?? []
        list.push({
          email: r.email,
          displayName: r.display_name || undefined,
          responseStatus: r.response_status,
          isOrganizer: r.is_organizer === 1,
          isSelf: r.is_self === 1,
          role: r.role || undefined
        })
        byEvent.set(r.event_id, list)
      }
    }
    return byEvent
  }

  /** Replace an event's guest list. Also how the sync engines store the list
   *  a provider sent. */
  replaceAttendees(eventId: string, attendees?: Attendee[]): void {
    try {
      this.db.prepare('DELETE FROM attendees WHERE event_id = ?').run(eventId)
      if (!attendees || attendees.length === 0) return

      const now = new Date().toISOString()
      const insertStmt = this.db.prepare(
        `INSERT INTO attendees (id, event_id, email, display_name, response_status, is_organizer, is_self, role, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )

      for (const att of attendees) {
        const attId = `att_${Math.random().toString(36).slice(2, 11)}`
        insertStmt.run(
          attId,
          eventId,
          att.email,
          att.displayName || null,
          att.responseStatus || 'needsAction',
          att.isOrganizer ? 1 : 0,
          att.isSelf ? 1 : 0,
          att.role || null,
          now
        )
      }
    } catch {
      // Attendees are best-effort: the event itself is already saved.
    }
  }

  private saveAttendees(eventId: string, attendees?: Attendee[]): void {
    this.replaceAttendees(eventId, attendees)
  }

  /**
   * Answer an invitation. The reply goes on the account's own attendee row at
   * once, so the editor and the reminders reflect it, and waits in
   * `rsvp_pending` for the next sync to deliver it.
   */
  respondToInvite(eventId: string, response: RsvpResponse): CalendarEvent {
    const found = this.getEventById(eventId)
    if (!found) throw new Error(`Event not found: ${eventId}`)
    this.checkReadOnlyCalendar(found.event.calendarId)
    if (!invitationSelf(found.event.attendees)) {
      throw new Error('This event is not an invitation to you.')
    }

    const now = new Date().toISOString()
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE attendees SET response_status = ? WHERE event_id = ? AND is_self = 1')
        .run(response, eventId)
      this.db
        .prepare('UPDATE events SET rsvp_pending = ?, updated_at = ? WHERE id = ?')
        .run(response, now, eventId)
    })()
    return this.getEventById(eventId)!.event
  }

  /** Replies in a calendar that the provider has not been told about yet. */
  listPendingRsvps(calendarId: string): { event: CalendarEvent; response: RsvpResponse }[] {
    const rows = this.db
      .prepare(
        `SELECT id, rsvp_pending FROM events
         WHERE calendar_id = ? AND rsvp_pending IS NOT NULL AND is_deleted = 0`
      )
      .all<{ id: string; rsvp_pending: RsvpResponse }>(calendarId)
    const out: { event: CalendarEvent; response: RsvpResponse }[] = []
    for (const row of rows) {
      const found = this.getEventById(row.id)
      if (found) out.push({ event: found.event, response: row.rsvp_pending })
    }
    return out
  }

  /** The provider has the reply. A newer etag, when it sent one, keeps the
   *  next update's If-Match from failing on a change that was our own. */
  markRsvpSent(eventId: string, etag?: string | null): void {
    this.db
      .prepare('UPDATE events SET rsvp_pending = NULL, etag = COALESCE(?, etag) WHERE id = ?')
      .run(etag ?? null, eventId)
  }

  getEventById(id: string): { event: CalendarEvent; exceptions: EventException[] } | null {
    const row = this.db
      .prepare('SELECT * FROM events WHERE id = ? AND is_deleted = 0')
      .get<EventRow>(id)
    if (!row) {
      return null
    }

    const event = mapRowToEvent(row)
    event.attendees = this.getAttendeesForEvent(id)
    const exceptions = this.getExceptionsForEvent(id)
    return { event, exceptions }
  }

  getExceptionsForEvent(masterEventId: string): EventException[] {
    const rows = this.db
      .prepare('SELECT * FROM event_exceptions WHERE master_event_id = ? ORDER BY original_start_utc ASC')
      .all<ExceptionRow>(masterEventId)
    return rows.map(mapRowToException)
  }

  /** `options.id` fixes the new row's id - a refreshed feed keeps each event's
   *  id, so selection and fired reminders survive the refresh. */
  createEvent(input: CreateEventInput, options?: { allowReadOnly?: boolean; id?: string }): CalendarEvent {
    this.checkReadOnlyCalendar(input.calendarId, options?.allowReadOnly === true)

    const now = new Date().toISOString()
    const id = options?.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const uid = input.uid || `${id}@xrncal.calendar`
    const tzid = input.tzid || 'UTC'
    const allDay = input.allDay ? 1 : 0
    const dirty = 1
    const isDeleted = 0

    this.db
      .prepare(
        `INSERT INTO events (
          id, calendar_id, uid, title, notes, location,
          dtstart_utc, dtend_utc, tzid, all_day, rrule, exdate,
          lunar_rule, lunar_source_event_id,
          color, meeting_url, reminders, alarm, dirty, is_deleted, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.calendarId,
        uid,
        input.title,
        input.notes || null,
        input.location || null,
        input.dtStartUtc,
        input.dtEndUtc,
        tzid,
        allDay,
        input.rrule || null,
        input.exdate || null,
        input.lunarRule ? JSON.stringify(input.lunarRule) : null,
        input.lunarSourceEventId || null,
        input.color || null,
        input.meetingUrl || null,
        serializeReminders(input.reminders),
        serializeAlarm(input.alarm),
        dirty,
        isDeleted,
        now,
        now
      )

    if (input.attendees) {
      this.saveAttendees(id, input.attendees)
    }

    const created = this.getEventById(id)
    if (!created) {
      throw new Error(`Failed to create event ${id}`)
    }
    return created.event
  }

  updateEvent(id: string, input: UpdateEventInput): CalendarEvent {
    const existingResult = this.getEventById(id)
    if (!existingResult) {
      throw new Error(`Event not found: ${id}`)
    }
    const existing = existingResult.event
    this.checkReadOnlyCalendar(existing.calendarId)

    const calendarId = input.calendarId ?? existing.calendarId
    if (calendarId !== existing.calendarId) {
      this.checkReadOnlyCalendar(calendarId)
      this.checkCalendarMove(existing, calendarId)
    }

    const now = new Date().toISOString()
    const title = input.title ?? existing.title
    const notes = input.notes !== undefined ? input.notes : (existing.notes || null)
    const location = input.location !== undefined ? input.location : (existing.location || null)
    const dtStartUtc = input.dtStartUtc ?? existing.dtStartUtc
    const dtEndUtc = input.dtEndUtc ?? existing.dtEndUtc
    const tzid = input.tzid ?? existing.tzid
    const allDay = (input.allDay !== undefined ? input.allDay : existing.allDay) ? 1 : 0
    const fromZone = seriesZone(existing.allDay, existing.tzid)
    const toZone = seriesZone(allDay === 1, tzid)
    const from = wallTime(existing.dtStartUtc, fromZone)
    const to = wallTime(dtStartUtc, toZone)
    // '' removes the rule and is stored as NULL, which is how a one-off event is told from a series.
    const followed = ruleFollowingStart(
      input.rrule !== undefined ? input.rrule || null : (existing.rrule || null),
      existing.rrule,
      from,
      to
    )
    // The series' end moves with its dates, unless this save picked one.
    const rrule =
      followed && existing.rrule && untilOf(followed) && untilOf(followed) === untilOf(existing.rrule)
        ? untilForMovedStart(followed, from, to, fromZone, toZone, existing.rrule)
        : followed
    // A series' deleted and changed dates are keyed by the dates it gave them,
    // so they move with its dates (see seriesDatesMove). Left where they were,
    // nothing matched them any more: a deleted date came back at the new time.
    const place = existing.rrule && rrule ? seriesDatesMove(existing.rrule, rrule, from, to) : null
    const move =
      existing.rrule && rrule && (place || fromZone !== toZone)
        ? occurrenceMover({ ...existing, dtStartUtc, dtEndUtc, tzid, allDay: allDay === 1, rrule }, fromZone, place)
        : undefined
    const exdate =
      input.exdate !== undefined
        ? input.exdate || null
        : move && existing.exdate
          ? moveDates(existing.exdate, move) || null
          : (existing.exdate || null)
    const lunarRule =
      input.lunarRule !== undefined
        ? input.lunarRule
          ? JSON.stringify(input.lunarRule)
          : null
        : existing.lunarRule
          ? JSON.stringify(existing.lunarRule)
          : null
    const color = input.color !== undefined ? input.color : (existing.color || null)
    const meetingUrl = input.meetingUrl !== undefined ? input.meetingUrl : (existing.meetingUrl || null)
    const reminders = serializeReminders(input.reminders !== undefined ? input.reminders : existing.reminders)
    const alarm = serializeAlarm(input.alarm !== undefined ? input.alarm : existing.alarm)
    const isDeleted = (input.isDeleted !== undefined ? input.isDeleted : existing.isDeleted) ? 1 : 0

    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE events SET
            calendar_id = ?,
            title = ?, notes = ?, location = ?, dtstart_utc = ?, dtend_utc = ?,
            tzid = ?, all_day = ?, rrule = ?, exdate = ?, lunar_rule = ?, color = ?,
            meeting_url = ?, reminders = ?, alarm = ?, dirty = 1, is_deleted = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          calendarId,
          title,
          notes,
          location,
          dtStartUtc,
          dtEndUtc,
          tzid,
          allDay,
          rrule,
          exdate,
          lunarRule,
          color,
          meetingUrl,
          reminders,
          alarm,
          isDeleted,
          now,
          id
        )
      if (move) {
        this.moveExceptions(id, existingResult.exceptions, move, {
          from: Date.parse(existing.dtEndUtc) - Date.parse(existing.dtStartUtc),
          to: Date.parse(dtEndUtc) - Date.parse(dtStartUtc)
        })
      }
    })()

    this.recordCalendarMove(id, existing.calendarId, calendarId)

    if (input.attendees !== undefined) {
      this.saveAttendees(id, input.attendees)
    }

    const updated = this.getEventById(id)
    return updated!.event
  }

  /**
   * Put a series' deleted and changed occurrences on the dates they moved to
   * (`move`, see occurrenceMover), as rows of `seriesId`. They are written as
   * new rows, so each goes to the provider again, against the occurrence it is
   * on now. One that lands on no date of the series is dropped: nothing would
   * show it, and a provider would be asked on every sync for an occurrence
   * it does not have.
   *
   * A change made to an occurrence left at the series' time goes with the
   * series - to its new time, and to its new length if it had the old one.
   * One moved on its own stays where it was put.
   */
  private moveExceptions(
    seriesId: string,
    exceptions: EventException[],
    move: (isoUtc: string) => string | null,
    lengthMs: { from: number; to: number }
  ): void {
    for (const ex of exceptions) this.db.prepare('DELETE FROM event_exceptions WHERE id = ?').run(ex.id)
    for (const ex of exceptions) {
      const key = move(ex.originalStartUtc)
      if (!key) continue
      const atSeriesTime =
        ex.dtStartUtc !== undefined && Math.abs(Date.parse(ex.dtStartUtc) - Date.parse(ex.originalStartUtc)) < 1000
      const ownLength = ex.dtStartUtc && ex.dtEndUtc ? Date.parse(ex.dtEndUtc) - Date.parse(ex.dtStartUtc) : lengthMs.from
      this.upsertException({
        masterEventId: seriesId,
        originalStartUtc: key,
        isCancelled: ex.isCancelled,
        title: ex.title,
        notes: ex.notes,
        location: ex.location,
        dtStartUtc: atSeriesTime ? key : ex.dtStartUtc,
        dtEndUtc:
          atSeriesTime && ex.dtEndUtc
            ? new Date(Date.parse(key) + (ownLength === lengthMs.from ? lengthMs.to : ownLength)).toISOString()
            : ex.dtEndUtc,
        tzid: ex.tzid,
        allDay: ex.allDay,
        color: ex.color,
        alarm: ex.alarm
      })
    }
  }

  deleteEvent(id: string): boolean {
    const existing = this.getEventById(id)
    if (!existing) {
      return false
    }
    this.checkReadOnlyCalendar(existing.event.calendarId)

    // A lunar master owns its materialized instances — remove them too.
    if (existing.event.lunarRule) {
      this.detachLunarMaterialized({ masterEventId: id })
    }

    const now = new Date().toISOString()
    // Soft delete with dirty flag set for cloud synchronization
    const result = this.db
      .prepare('UPDATE events SET is_deleted = 1, dirty = 1, updated_at = ? WHERE id = ?')
      .run(now, id)
    return result.changes > 0
  }

  /**
   * Undo a delete. A row still here (soft-deleted, the deletion not yet
   * pushed) is simply brought back, and its push becomes an update. One that is
   * gone - the provider already has the deletion - is recreated from the
   * snapshot taken before the delete, as a new event with its exceptions.
   *
   * A recreated invitation from someone else comes back without its guest
   * list: re-adding the guests would make this account the organizer of a copy
   * and, on Microsoft, send every one of them a fresh invitation.
   */
  restoreEvent(snapshot: { event: CalendarEvent; exceptions: EventException[] }): CalendarEvent {
    const src = snapshot.event
    const row = this.db
      .prepare('SELECT is_deleted, calendar_id FROM events WHERE id = ?')
      .get<{ is_deleted: number; calendar_id: string }>(src.id)
    if (row) {
      this.checkReadOnlyCalendar(row.calendar_id)
      if (row.is_deleted === 1) {
        this.db
          .prepare('UPDATE events SET is_deleted = 0, dirty = 1, updated_at = ? WHERE id = ?')
          .run(new Date().toISOString(), src.id)
      }
      return this.getEventById(src.id)!.event
    }

    const created = this.createEvent({
      calendarId: src.calendarId,
      title: src.title,
      notes: src.notes,
      location: src.location,
      dtStartUtc: src.dtStartUtc,
      dtEndUtc: src.dtEndUtc,
      tzid: src.tzid,
      allDay: src.allDay,
      rrule: src.rrule,
      exdate: src.exdate,
      lunarRule: src.lunarRule ?? null,
      color: src.color,
      meetingUrl: src.meetingUrl,
      reminders: src.reminders ?? null,
      alarm: src.alarm,
      attendees: invitationSelf(src.attendees)
        ? undefined
        : src.attendees?.map((a) => ({ ...a, isSelf: false }))
    })
    for (const ex of snapshot.exceptions) {
      this.upsertException({
        masterEventId: created.id,
        originalStartUtc: ex.originalStartUtc,
        isCancelled: ex.isCancelled,
        title: ex.title,
        notes: ex.notes,
        location: ex.location,
        dtStartUtc: ex.dtStartUtc,
        dtEndUtc: ex.dtEndUtc,
        tzid: ex.tzid,
        allDay: ex.allDay,
        color: ex.color,
        alarm: ex.alarm
      })
    }
    return this.getEventById(created.id)!.event
  }

  /**
   * Undo deleting one occurrence of a series. `previous` is the override it
   * had before, if any (from the snapshot taken before the delete).
   *
   * A cancellation that has not been pushed is simply dropped - or the old
   * override put back - and the provider never hears of it. One that has
   * been pushed has to be reversed there: Google takes the instance back
   * (the override is sent with status confirmed) and CalDAV re-PUTs the
   * series, but Outlook cannot restore a deleted occurrence at all, so that
   * case is refused rather than left to fail on every sync.
   */
  restoreOccurrence(masterEventId: string, originalStartUtc: string, previous?: EventException): void {
    const master = this.getEventById(masterEventId)
    if (!master) throw new Error(`Master event not found: ${masterEventId}`)
    this.checkReadOnlyCalendar(master.event.calendarId)

    const row = this.db
      .prepare(
        'SELECT id, is_cancelled, dirty FROM event_exceptions WHERE master_event_id = ? AND original_start_utc = ?'
      )
      .get<{ id: string; is_cancelled: number; dirty: number }>(masterEventId, originalStartUtc)
    const override = previous && !previous.isCancelled ? previous : undefined

    // A cancellation pushed to CalDAV goes up as an EXDATE on the series, and
    // the pull straight after reads it back that way, dropping the exception
    // row: bringing the occurrence back then means taking the date out again.
    if (!row) {
      const exdate = master.event.exdate
      if (!exdate) return
      const at = Date.parse(originalStartUtc)
      const kept = exdate
        .split(',')
        .map((d) => d.trim())
        .filter((d) => d && (master.event.allDay ? d.slice(0, 10) !== originalStartUtc.slice(0, 10) : Date.parse(d) !== at))
      if (kept.length === exdate.split(',').filter((d) => d.trim()).length) return
      this.updateEvent(masterEventId, { exdate: kept.join(',') })
      if (override) this.upsertException({ ...override, isCancelled: false })
      return
    }
    // Already back, or changed since: nothing left to undo.
    if (row.is_cancelled !== 1) return

    if (row.dirty === 1 && !override) {
      this.db.prepare('DELETE FROM event_exceptions WHERE id = ?').run(row.id)
      return
    }

    if (row.dirty === 0) {
      const provider = this.db
        .prepare('SELECT a.type FROM calendars c JOIN accounts a ON a.id = c.account_id WHERE c.id = ?')
        .get<{ type: string }>(master.event.calendarId)?.type
      if (provider === 'graph') {
        throw new Error('Outlook has already removed this occurrence, and it cannot be brought back.')
      }
    }

    const durationMs = Date.parse(master.event.dtEndUtc) - Date.parse(master.event.dtStartUtc)
    this.upsertException(
      override
        ? { ...override, isCancelled: false }
        : {
            masterEventId,
            originalStartUtc,
            isCancelled: false,
            title: master.event.title,
            dtStartUtc: originalStartUtc,
            dtEndUtc: new Date(Date.parse(originalStartUtc) + durationMs).toISOString(),
            tzid: master.event.tzid,
            allDay: master.event.allDay
          }
    )
  }

  /**
   * Take back a save made in the editor: `before` and `after` are the event as
   * it was just before the save and just after, `createdId` the event the save
   * split off a series, which goes again.
   *
   * Only what the save changed is put back, so what a sync brought in since
   * for another field stays. It is written as it was rather than through
   * updateEvent(), whose rule, end and deleted dates follow a moved start:
   * here each of them has its old value to go back to.
   */
  undoSave({ before, after, createdId }: SavedChange): CalendarEvent {
    const id = before.event.id
    const current = this.getEventById(id)
    if (!current) throw new Error(`Event not found: ${id}`)
    this.checkReadOnlyCalendar(current.event.calendarId)
    const was = before.event
    const columnsOf = (e: CalendarEvent): Record<string, string | number | null> => ({
      calendar_id: e.calendarId,
      title: e.title,
      notes: e.notes ?? null,
      location: e.location ?? null,
      dtstart_utc: e.dtStartUtc,
      dtend_utc: e.dtEndUtc,
      tzid: e.tzid,
      all_day: e.allDay ? 1 : 0,
      rrule: e.rrule ?? null,
      exdate: e.exdate ?? null,
      lunar_rule: e.lunarRule ? JSON.stringify(e.lunarRule) : null,
      color: e.color ?? null,
      meeting_url: e.meetingUrl ?? null,
      reminders: serializeReminders(e.reminders),
      alarm: serializeAlarm(e.alarm)
    })
    const old = columnsOf(was)
    const saved = columnsOf(after.event)
    const changed = Object.keys(old).filter((column) => old[column] !== saved[column])
    const datesChanged = ['dtstart_utc', 'tzid', 'all_day', 'rrule'].some((column) => changed.includes(column))
    if (datesChanged && !changed.includes('exdate')) changed.push('exdate')

    if (was.calendarId !== current.event.calendarId && changed.includes('calendar_id')) {
      this.checkReadOnlyCalendar(was.calendarId)
      this.checkCalendarMove(current.event, was.calendarId)
    }

    const guestsChanged = guestListKey(was.attendees) !== guestListKey(after.event.attendees)

    this.db.transaction(() => {
      if (createdId) this.deleteEvent(createdId)
      if (changed.length > 0 || guestsChanged) {
        this.db
          .prepare(`UPDATE events SET ${changed.map((column) => `${column} = ?, `).join('')}dirty = 1, updated_at = ? WHERE id = ?`)
          .run(...changed.map((column) => old[column]), new Date().toISOString(), id)
      }
      if (changed.includes('calendar_id')) this.recordCalendarMove(id, current.event.calendarId, was.calendarId)
      if (guestsChanged) this.saveAttendees(id, was.attendees)
      this.undoSavedExceptions(before, after, datesChanged)
    })()
    return this.getEventById(id)!.event
  }

  /** The part of undoSave for a series' changed and deleted dates; the series itself is back already. */
  private undoSavedExceptions(before: EventSnapshot, after: EventSnapshot, datesChanged: boolean): void {
    const series = before.event
    const byDate = (list: EventException[]): Map<string, EventException> => new Map(list.map((ex) => [ex.originalStartUtc, ex]))
    const old = byDate(before.exceptions)
    const saved = byDate(after.exceptions)
    const content = (ex: EventException | undefined): string =>
      JSON.stringify(ex && { ...ex, id: '', createdAt: '', updatedAt: '' })
    const provider = this.db
      .prepare('SELECT a.type FROM calendars c JOIN accounts a ON a.id = c.account_id WHERE c.id = ?')
      .get<{ type: string }>(series.calendarId)?.type

    for (const date of new Set([...old.keys(), ...saved.keys()])) {
      const was = old.get(date)
      const now = saved.get(date)
      if (content(was) === content(now)) continue
      if (now?.isCancelled && !was?.isCancelled && !datesChanged) {
        this.restoreOccurrence(series.id, date, was)
      } else if (was) {
        this.upsertException(was)
      } else if (!datesChanged && (provider === 'google' || provider === 'graph')) {
        // They hold each changed date as an event of its own, which only
        // another change to it can put back to what the series says.
        this.upsertException({
          masterEventId: series.id,
          originalStartUtc: date,
          isCancelled: false,
          dtStartUtc: date,
          dtEndUtc: new Date(Date.parse(date) + Date.parse(series.dtEndUtc) - Date.parse(series.dtStartUtc)).toISOString(),
          tzid: series.tzid,
          allDay: series.allDay
        })
      } else {
        // CalDAV holds the series as one file, sent again without this date's
        // part; and a date only the saved times had is none of the series'.
        this.db.prepare('DELETE FROM event_exceptions WHERE master_event_id = ? AND original_start_utc = ?').run(series.id, date)
        this.db.prepare('UPDATE events SET dirty = 1, updated_at = ? WHERE id = ?').run(new Date().toISOString(), series.id)
      }
    }
  }

  upsertException(
    exception: Omit<EventException, 'id' | 'createdAt' | 'updatedAt'>,
    options?: { allowReadOnly?: boolean }
  ): EventException {
    const master = this.getEventById(exception.masterEventId)
    if (!master) {
      throw new Error(`Master event not found: ${exception.masterEventId}`)
    }
    this.checkReadOnlyCalendar(master.event.calendarId, options?.allowReadOnly === true)

    const now = new Date().toISOString()
    const existing = this.db
      .prepare(
        'SELECT id FROM event_exceptions WHERE master_event_id = ? AND original_start_utc = ?'
      )
      .get<{ id: string }>(exception.masterEventId, exception.originalStartUtc)

    const id = existing?.id || `ex_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const isCancelled = exception.isCancelled ? 1 : 0
    // Text and a colour the series has as well are the series': stored, they
    // held the occurrence to what the series was that day (see ownOfSeries).
    const series = master.event
    const title = ownOfSeries(exception.title, series.title)
    const notes = ownOfSeries(exception.notes, series.notes)
    const location = ownOfSeries(exception.location, series.location)
    const color = ownColorOfSeries(exception.color, series.color)
    const alarm = ownAlarmOfSeries(exception.alarm, series.alarm)

    if (existing) {
      this.db
        .prepare(
          `UPDATE event_exceptions SET
            is_cancelled = ?, title = ?, notes = ?, location = ?,
            dtstart_utc = ?, dtend_utc = ?, tzid = ?, all_day = ?, color = ?, alarm = ?, updated_at = ?,
            dirty = 1
           WHERE id = ?`
        )
        .run(
          isCancelled,
          title || null,
          notes ?? null,
          location ?? null,
          exception.dtStartUtc || null,
          exception.dtEndUtc || null,
          exception.tzid || null,
          exception.allDay === undefined ? null : exception.allDay ? 1 : 0,
          color || null,
          alarm,
          now,
          id
        )
    } else {
      this.db
        .prepare(
          `INSERT INTO event_exceptions (
            id, master_event_id, original_start_utc, is_cancelled,
            title, notes, location, dtstart_utc, dtend_utc, tzid, all_day, color, alarm,
            created_at, updated_at, dirty
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
        )
        .run(
          id,
          exception.masterEventId,
          exception.originalStartUtc,
          isCancelled,
          title || null,
          notes ?? null,
          location ?? null,
          exception.dtStartUtc || null,
          exception.dtEndUtc || null,
          exception.tzid || null,
          exception.allDay === undefined ? null : exception.allDay ? 1 : 0,
          color || null,
          alarm,
          now,
          now
        )
    }

    const row = this.db.prepare('SELECT * FROM event_exceptions WHERE id = ?').get<ExceptionRow>(id)
    return mapRowToException(row!)
  }

  /**
   * Occurrence exceptions in a calendar that still need pushing, with the master
   * they belong to. Masters that have never been pushed (no etag) are skipped:
   * there is no remote series to attach an instance override to yet, and the
   * master's own push will carry the series on the next cycle.
   */
  listDirtyExceptions(calendarId: string): {
    exception: EventException
    master: CalendarEvent
    providerInstanceId: string | null
  }[] {
    const rows = this.db
      .prepare(
        `SELECT x.* FROM event_exceptions x
         JOIN events e ON e.id = x.master_event_id
         WHERE e.calendar_id = ? AND x.dirty = 1 AND e.has_conflict = 0 AND e.is_deleted = 0
           AND e.etag IS NOT NULL`
      )
      .all<ExceptionRow>(calendarId)

    const out: {
      exception: EventException
      master: CalendarEvent
      providerInstanceId: string | null
    }[] = []
    for (const row of rows) {
      const master = this.getEventById(row.master_event_id)
      if (!master) continue
      out.push({
        exception: mapRowToException(row),
        master: master.event,
        providerInstanceId: row.provider_instance_id ?? null
      })
    }
    return out
  }

  /** Master events whose series has a pending occurrence override or cancellation. */
  listMastersWithDirtyExceptions(calendarId: string): CalendarEvent[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT e.id FROM events e
         JOIN event_exceptions x ON x.master_event_id = e.id
         WHERE e.calendar_id = ? AND x.dirty = 1 AND e.has_conflict = 0 AND e.is_deleted = 0`
      )
      .all<{ id: string }>(calendarId)

    const out: CalendarEvent[] = []
    for (const row of rows) {
      const found = this.getEventById(row.id)
      if (found) out.push(found.event)
    }
    return out
  }

  /**
   * Record that a push of this event landed. The provider's id and etag are
   * kept either way - the server now holds what was sent - but the row is only
   * marked clean while it is still the version that was sent: `sentUpdatedAt`
   * is its updated_at when the push read it. An edit made while the request
   * was in flight (drag, then resize before the PUT came back) used to be
   * marked clean with it, so it was never sent and the next pull could
   * overwrite it. Returns whether the row was marked clean; false means a
   * newer local edit is still waiting to go. A "keep mine" is done either way:
   * the provider now has this version, so later edits check against it.
   *
   * `calendarId` is the calendar the push went to, which is where the provider
   * holds the event from now on. The row's calendar can be another by the time
   * the request is back: the calendar picked for a new event, corrected a
   * moment after saving it, while its first upload was still out. The row then
   * had nothing of the provider's, so the change was not recorded as a move
   * (recordCalendarMove), and once the upload landed the event was sent as an
   * edit to the copy in the calendar it had just left, for ever. It showed in
   * the old calendar, in both, or in the new one until the next sync took it
   * away again. Now the calendar the provider has it in is recorded here, as
   * the one to move it from.
   */
  markEventPushed(
    id: string,
    push: {
      providerEventId: string | null
      etag: string | null
      sentUpdatedAt: string
      /** The calendar the event was pushed to. */
      calendarId: string
      clearRsvp?: boolean
    }
  ): boolean {
    const now = new Date().toISOString()
    return this.db.transaction(() => {
      // An address a moved event left behind, being used again: nothing is left there to delete.
      if (push.providerEventId) {
        this.db
          .prepare(
            `DELETE FROM events
             WHERE calendar_id = ? AND provider_event_id = ? AND is_deleted = 1 AND recurrence_id IS NULL AND id <> ?`
          )
          .run(push.calendarId, push.providerEventId, id)
      }
      // The provider has the event now: a later create of this row (after a
      // move, or an undone delete) is a new one, with an id of its own.
      this.db
        .prepare(
          'UPDATE events SET provider_event_id = ?, etag = ?, has_conflict = 0, keep_mine = 0, create_id = NULL WHERE id = ?'
        )
        .run(push.providerEventId, push.etag, id)
      const clean =
        this.db
          .prepare(
            `UPDATE events SET dirty = 0, updated_at = ?${push.clearRsvp ? ', rsvp_pending = NULL' : ''}
             WHERE id = ? AND updated_at = ?`
          )
          .run(now, id, push.sentUpdatedAt).changes > 0
      return this.recordWhereProviderHasIt(id, push.calendarId) && clean
    })()
  }

  /**
   * The UID event `id` is written to a CalDAV calendar with as a resource of its
   * own: the one it has, unless another event there has it too - the same file
   * imported a second time, a meeting kept in two calendars that became one.
   * A server holds one resource for a UID, so the second event went over the
   * first one's, its address could not be stored for both, and every sync
   * wrote it again; it gets a UID of its own instead, and both are kept.
   */
  uidForNewResource(id: string, calendarId: string, uid: string): string {
    const taken = this.db
      .prepare(
        `SELECT 1 AS found FROM events
         WHERE uid = ? AND calendar_id = ? AND provider_event_id IS NOT NULL AND is_deleted = 0 AND id <> ? LIMIT 1`
      )
      .get<{ found: number }>(uid, calendarId, id)
    if (!taken) return uid
    const own = randomUUID()
    this.db.prepare('UPDATE events SET uid = ? WHERE id = ?').run(own, id)
    return own
  }

  /**
   * The id the create of event `id` goes out with - Google's event id, Outlook's
   * transactionId - made by `make` and stored before the first try, and the
   * same on every retry until the provider has the event (markEventPushed).
   * Without it, a create that reached the provider but whose answer was lost
   * was read back in as a second event by the pull and made again by the next
   * push.
   */
  assignCreateId(id: string, make: () => string): string {
    this.db.prepare('UPDATE events SET create_id = ? WHERE id = ? AND create_id IS NULL').run(make(), id)
    return this.db.prepare('SELECT create_id FROM events WHERE id = ?').get<{ create_id: string }>(id)!.create_id
  }

  /**
   * A pull came on the provider's copy of an event created here whose create
   * answer never came back: the row it was made from takes the provider's id
   * and etag, so the copy is not read in as a second event and the row's edits
   * go out as an update. The row keeps what it holds - it is still to be
   * pushed. Returns whether such a row was there.
   */
  bindPendingCreate(calendarId: string, createId: string, providerEventId: string, etag: string | null): boolean {
    return (
      this.db
        .prepare(
          `UPDATE events SET provider_event_id = ?, etag = ?, create_id = NULL
           WHERE calendar_id = ? AND create_id = ? AND provider_event_id IS NULL`
        )
        .run(providerEventId, etag, calendarId, createId).changes > 0
    )
  }

  /**
   * After a push into `pushedCalendarId`: say where the provider has the event,
   * if the row is no longer in that calendar (see markEventPushed). In another
   * calendar of the same account it is a move still to make. In another
   * account's, or a calendar kept on this computer only, the row is a new event
   * there - that account cannot reach this copy - and the copy just uploaded is
   * left behind to be deleted. Returns whether the row is where the provider
   * has it; if not, it is still to be pushed.
   */
  private recordWhereProviderHasIt(id: string, pushedCalendarId: string): boolean {
    const row = this.db.prepare('SELECT calendar_id FROM events WHERE id = ?').get<{ calendar_id: string }>(id)
    if (!row) return false
    if (row.calendar_id === pushedCalendarId) {
      this.db.prepare('UPDATE events SET moved_from_calendar_id = NULL WHERE id = ?').run(id)
      return true
    }
    const accountOf = (calendarId: string): string | undefined =>
      this.db.prepare('SELECT account_id FROM calendars WHERE id = ?').get<{ account_id: string }>(calendarId)?.account_id
    if (accountOf(row.calendar_id) === accountOf(pushedCalendarId)) {
      this.db.prepare('UPDATE events SET moved_from_calendar_id = ?, dirty = 1 WHERE id = ?').run(pushedCalendarId, id)
      return false
    }
    const copy = this.db
      .prepare('SELECT provider_event_id, etag FROM events WHERE id = ?')
      .get<{ provider_event_id: string | null; etag: string | null }>(id)
    if (copy?.provider_event_id) {
      this.leaveBehind(id, pushedCalendarId, { providerEventId: copy.provider_event_id, etag: copy.etag })
    }
    this.db
      .prepare(
        'UPDATE events SET provider_event_id = NULL, etag = NULL, moved_from_calendar_id = NULL, keep_mine = 0, dirty = 1 WHERE id = ?'
      )
      .run(id)
    this.db
      .prepare('UPDATE event_exceptions SET provider_instance_id = NULL, etag = NULL, dirty = 1 WHERE master_event_id = ?')
      .run(id)
    return false
  }

  /**
   * Keep `copy`, a copy of event `id` that the provider holds in `calendarId`,
   * as a deleted event of that calendar, still to be pushed: the copy an event
   * has moved away from. The row is what tells the pull not to read the copy
   * back in as a new event while it is still listed, and what the push
   * deletes, on this pass or a later one. The event's own row must name
   * another copy, or none, by now. Returns the new row's id, or undefined if
   * one is already kept for that address.
   */
  leaveBehind(id: string, calendarId: string, copy: { providerEventId: string; etag: string | null }): string | undefined {
    const kept = this.db
      .prepare('SELECT id FROM events WHERE calendar_id = ? AND provider_event_id = ? AND recurrence_id IS NULL')
      .get<{ id: string }>(calendarId, copy.providerEventId)
    if (kept) return undefined
    const leftId = `evt_left_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const now = new Date().toISOString()
    const added = this.db
      .prepare(
        `INSERT INTO events (
           id, provider_event_id, calendar_id, uid, title, dtstart_utc, dtend_utc, tzid, all_day,
           etag, dirty, is_deleted, created_at, updated_at
         )
         SELECT ?, ?, ?, uid, title, dtstart_utc, dtend_utc, tzid, all_day, ?, 1, 1, ?, ?
         FROM events WHERE id = ?`
      )
      .run(leftId, copy.providerEventId, calendarId, copy.etag, now, now, id)
    return added.changes > 0 ? leftId : undefined
  }

  /**
   * Forget an event whose delete reached the provider - unless it was brought
   * back (undo) while the request was in flight. Then the provider no longer
   * has it, so it is a new event there: its provider id and etag go, and the
   * next push creates it again. Returns whether it was forgotten.
   */
  forgetPushedDelete(id: string, sentUpdatedAt: string): boolean {
    return this.db.transaction(() => {
      const gone =
        this.db.prepare('DELETE FROM events WHERE id = ? AND updated_at = ?').run(id, sentUpdatedAt).changes > 0
      if (!gone) {
        this.db.prepare('UPDATE events SET provider_event_id = NULL, etag = NULL, keep_mine = 0 WHERE id = ?').run(id)
      }
      return gone
    })()
  }

  /** Record a pushed occurrence override; clean only if unchanged since it was
   *  read for the push (see markEventPushed). */
  markExceptionSynced(
    id: string,
    providerInstanceId: string | null | undefined,
    etag: string | null | undefined,
    sentUpdatedAt: string
  ): void {
    this.db
      .prepare(
        `UPDATE event_exceptions
         SET dirty = CASE WHEN updated_at = ? THEN 0 ELSE dirty END,
             provider_instance_id = COALESCE(?, provider_instance_id),
             etag = COALESCE(?, etag)
         WHERE id = ?`
      )
      .run(sentUpdatedAt, providerInstanceId ?? null, etag ?? null, id)
  }

  /** An override's provider instance id that no longer names anything: the
   *  next push looks the instance up again. */
  forgetExceptionInstance(id: string): void {
    this.db.prepare('UPDATE event_exceptions SET provider_instance_id = NULL WHERE id = ?').run(id)
  }

  /** Clear the dirty flag on the exceptions a series push carried (CalDAV pushes
   *  the whole series as one resource, so they land together) - each only if
   *  it is unchanged since then, so one edited mid-push still goes next time. */
  markExceptionsSyncedForMaster(
    masterEventId: string,
    sent: readonly Pick<EventException, 'id' | 'updatedAt'>[]
  ): void {
    const clear = this.db.prepare(
      'UPDATE event_exceptions SET dirty = 0 WHERE id = ? AND master_event_id = ? AND updated_at = ? AND dirty = 1'
    )
    this.db.transaction(() => {
      for (const ex of sent) clear.run(ex.id, masterEventId, ex.updatedAt)
    })()
  }

  /** The calendar's series that are on the provider (lunar masters are local). */
  listSyncedSeriesIds(calendarId: string): string[] {
    return this.db
      .prepare(
        `SELECT id FROM events
         WHERE calendar_id = ? AND rrule IS NOT NULL AND is_deleted = 0 AND lunar_rule IS NULL
           AND (etag IS NOT NULL OR provider_event_id IS NOT NULL)
         ORDER BY dtstart_utc DESC`
      )
      .all<{ id: string }>(calendarId)
      .map((row) => row.id)
  }

  /**
   * Make a series' exceptions what the provider says they are: `overrides` is
   * every changed and cancelled occurrence it has. An exception with an unsent
   * edit here is left alone, and so is the whole series while the master has
   * one. One the provider no longer has goes - except its colour, which only
   * this app keeps (Graph has none): that stays, on an otherwise plain
   * occurrence. Returns how many exceptions changed, so an unchanged series
   * reads as nothing pulled.
   */
  applyPulledOverrides(masterEventId: string, overrides: readonly PulledOccurrenceOverride[], now = new Date().toISOString()): number {
    const master = this.db
      .prepare('SELECT title, notes, location, dirty, has_conflict FROM events WHERE id = ?')
      .get<{ title: string; notes: string | null; location: string | null; dirty: number; has_conflict: number }>(
        masterEventId
      )
    if (!master || master.dirty === 1 || master.has_conflict === 1) return 0

    const existing = new Map(
      this.db
        .prepare('SELECT * FROM event_exceptions WHERE master_event_id = ?')
        .all<ExceptionRow>(masterEventId)
        .map((row) => [row.original_start_utc, row])
    )
    let changed = 0

    this.db.transaction(() => {
      for (const o of overrides) {
        // What only repeats the series is the series' (see ownOfSeries).
        const values = {
          is_cancelled: o.isCancelled ? 1 : 0,
          title: ownOfSeries(o.title, master.title) ?? null,
          notes: ownOfSeries(o.notes, master.notes) ?? null,
          location: ownOfSeries(o.location, master.location) ?? null,
          dtstart_utc: o.dtStartUtc ?? null,
          dtend_utc: o.dtEndUtc ?? null,
          tzid: o.tzid ?? null,
          all_day: o.allDay === undefined ? null : o.allDay ? 1 : 0
        }
        const row = existing.get(o.originalStartUtc)
        if (row?.dirty === 1) continue
        const same =
          row !== undefined && (Object.keys(values) as (keyof typeof values)[]).every((key) => row[key] === values[key])
        if (same) {
          if (o.providerInstanceId && row.provider_instance_id !== o.providerInstanceId) {
            this.db
              .prepare('UPDATE event_exceptions SET provider_instance_id = ? WHERE id = ?')
              .run(o.providerInstanceId, row.id)
          }
          continue
        }
        this.db
          .prepare(
            `INSERT INTO event_exceptions (
              id, master_event_id, original_start_utc, is_cancelled,
              title, notes, location, dtstart_utc, dtend_utc, tzid, all_day,
              provider_instance_id, dirty, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
            ON CONFLICT(master_event_id, original_start_utc) DO UPDATE SET
              is_cancelled = excluded.is_cancelled,
              title = excluded.title,
              notes = excluded.notes,
              location = excluded.location,
              dtstart_utc = excluded.dtstart_utc,
              dtend_utc = excluded.dtend_utc,
              tzid = excluded.tzid,
              all_day = excluded.all_day,
              provider_instance_id = COALESCE(excluded.provider_instance_id, event_exceptions.provider_instance_id),
              updated_at = excluded.updated_at
            WHERE event_exceptions.dirty = 0`
          )
          .run(
            `exc_${masterEventId}_${o.originalStartUtc.replace(/[:.]/g, '')}`,
            masterEventId,
            o.originalStartUtc,
            values.is_cancelled,
            values.title,
            values.notes,
            values.location,
            values.dtstart_utc,
            values.dtend_utc,
            values.tzid,
            values.all_day,
            o.providerInstanceId ?? null,
            now,
            now
          )
        changed++
      }

      const kept = new Set(overrides.map((o) => o.originalStartUtc))
      for (const row of existing.values()) {
        if (row.dirty === 1 || kept.has(row.original_start_utc)) continue
        if (row.color) {
          const plain =
            row.is_cancelled === 0 && row.title === null && row.notes === null && row.location === null &&
            row.dtstart_utc === null && row.dtend_utc === null && row.tzid === null && row.all_day === null
          if (plain) continue
          this.db
            .prepare(
              `UPDATE event_exceptions SET
                 is_cancelled = 0, title = NULL, notes = NULL, location = NULL, dtstart_utc = NULL,
                 dtend_utc = NULL, tzid = NULL, all_day = NULL, updated_at = ?
               WHERE id = ?`
            )
            .run(now, row.id)
        } else {
          this.db.prepare('DELETE FROM event_exceptions WHERE id = ?').run(row.id)
        }
        changed++
      }
    })()
    return changed
  }

  /** SQLite's default parameter ceiling is 999; stay well inside it. */
  private static readonly ID_CHUNK = 500

  private static chunk<T>(items: T[], size = EventsRepo.ID_CHUNK): T[][] {
    const out: T[][] = []
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
    return out
  }

  /** All exceptions for the given masters, grouped by master id. */
  private getExceptionsForEvents(masterIds: string[], movedOnly = false): Map<string, EventException[]> {
    const byMaster = new Map<string, EventException[]>()
    if (masterIds.length === 0) return byMaster

    for (const ids of EventsRepo.chunk(masterIds)) {
      const placeholders = ids.map(() => '?').join(',')
      const rows = this.db
        .prepare(
          `SELECT * FROM event_exceptions
           WHERE master_event_id IN (${placeholders})
             ${movedOnly ? 'AND is_cancelled = 0 AND dtstart_utc IS NOT NULL' : ''}
           ORDER BY original_start_utc ASC`
        )
        .all<ExceptionRow>(...ids)
      for (const row of rows) {
        const list = byMaster.get(row.master_event_id)
        if (list) list.push(mapRowToException(row))
        else byMaster.set(row.master_event_id, [mapRowToException(row)])
      }
    }
    return byMaster
  }

  /** Gregorian years already materialized, grouped by lunar master id. */
  private getMaterializedYearsFor(masterIds: string[]): Map<string, Set<number>> {
    const byMaster = new Map<string, Set<number>>()
    if (masterIds.length === 0) return byMaster

    for (const ids of EventsRepo.chunk(masterIds)) {
      const placeholders = ids.map(() => '?').join(',')
      const rows = this.db
        .prepare(
          `SELECT lunar_source_event_id AS master_id, dtstart_utc
           FROM events
           WHERE lunar_source_event_id IN (${placeholders}) AND is_deleted = 0`
        )
        .all<{ master_id: string; dtstart_utc: string }>(...ids)
      for (const row of rows) {
        const year = Number(row.dtstart_utc.slice(0, 4))
        if (!Number.isFinite(year)) continue
        const set = byMaster.get(row.master_id)
        if (set) set.add(year)
        else byMaster.set(row.master_id, new Set([year]))
      }
    }
    return byMaster
  }

  queryEventsByRange(
    calendarIds: string[],
    startUtc: string,
    endUtc: string
  ): ExpandedOccurrence[] {
    if (calendarIds.length === 0) {
      return []
    }

    const placeholders = calendarIds.map(() => '?').join(',')

    // 1. Non-recurring events overlapping the range (includes materialized lunar instances)
    // 2. All RRULE masters for the calendars
    // 3. All lunar-recurring masters for the calendars
    //
    // A recurrence cannot produce an occurrence before its own DTSTART, so
    // series starting after the window are skipped rather than loaded and
    // expanded to nothing. (An UNTIL/COUNT bound lives inside the RRULE text
    // and can't be filtered in SQL; ruleOverBefore handles that.)
    //
    // Each half has an index made for it (migration 037). The + keeps SQLite
    // from going by calendar instead, which walks every event in it.
    const sql = `
      SELECT *, rowid AS made FROM events INDEXED BY idx_events_single_range
      WHERE rrule IS NULL AND lunar_rule IS NULL AND is_deleted = 0
        AND dtend_utc >= ? AND dtstart_utc <= ? AND +calendar_id IN (${placeholders})
      UNION ALL
      SELECT *, rowid AS made FROM events INDEXED BY idx_events_series
      WHERE (rrule IS NOT NULL OR lunar_rule IS NOT NULL) AND is_deleted = 0
        AND calendar_id IN (${placeholders}) AND (lunar_rule IS NOT NULL OR dtstart_utc <= ?)
      ORDER BY calendar_id, dtstart_utc, dtend_utc, made
    `

    const rows = this.db
      .prepare(sql)
      .all<EventRow>(startUtc, endUtc, ...calendarIds, ...calendarIds, endUtc)

    const occurrences: ExpandedOccurrence[] = []

    // Exceptions and materialized-lunar years used to be fetched per master
    // inside the loop below. With a few hundred recurring series that is a few
    // hundred round trips for a view that may show a dozen occurrences - a plain
    // week query measured 201 prepared statements. Both are now loaded in one
    // query each and grouped in memory.
    const fromMs = Date.parse(startUtc)
    const events = rows.map(mapRowToEvent)
    // Most series are over, with years of changed dates behind them. Of those
    // only a date moved into reach could still show; the rest are not loaded.
    const endsBudgets = new Map<string, ExpansionBudget>()
    const endsBudget = (calendarId: string): ExpansionBudget => {
      const budget = endsBudgets.get(calendarId) ?? countedEndsBudget()
      endsBudgets.set(calendarId, budget)
      return budget
    }
    const over = new Set(
      events.filter((e) => e.rrule && !e.lunarRule && ruleOverBefore(e, fromMs, endsBudget(e.calendarId))).map((e) => e.id)
    )
    const running = events.filter((e) => (e.rrule || e.lunarRule) && !over.has(e.id)).map((e) => e.id)
    const exceptionsByMaster = this.getExceptionsForEvents(running)
    const movedByMaster = this.getExceptionsForEvents([...over], true)
    const inReach = events
      .filter((e) => over.has(e.id) && movedPast(e, movedByMaster.get(e.id) ?? [], fromMs))
      .map((e) => e.id)
    for (const [id, all] of this.getExceptionsForEvents(inReach)) exceptionsByMaster.set(id, all)
    const shownAfterAll = new Set(inReach)
    const lunarIds = rows.filter((row) => row.lunar_rule !== null).map((row) => row.id)
    const coveredYearsByMaster = this.getMaterializedYearsFor(lunarIds)
    const noExceptions: EventException[] = []
    // Each calendar has its own allowance for expanding its series, so a feed
    // full of costly rules can slow only itself - not freeze the app, and not
    // starve the user's own calendars of theirs.
    const budgets = new Map<string, ExpansionBudget>()

    for (const event of events) {
      if (over.has(event.id) && !shownAfterAll.has(event.id)) continue
      const exceptions = exceptionsByMaster.get(event.id) ?? noExceptions
      if (event.lunarRule) {
        const coveredYears = coveredYearsByMaster.get(event.id) ?? new Set<number>()
        occurrences.push(
          ...expandOccurrences(event, exceptions, startUtc, endUtc, coveredYears)
        )
        continue
      }
      let budget = budgets.get(event.calendarId)
      if (!budget) {
        budget = calendarExpansionBudget(startUtc, endUtc)
        budgets.set(event.calendarId, budget)
      }
      occurrences.push(...expandOccurrences(event, exceptions, startUtc, endUtc, undefined, budget))
    }
    for (const [calendarId, budget] of budgets) {
      if (budget.capped) reportCappedCalendar(calendarId)
    }

    // Sort chronologically by startUtc
    return occurrences.sort((a, b) => a.startUtc.localeCompare(b.startUtc))
  }

  /** Each event's own reminder list (undefined where it names none) and
   *  calendar, for the reminder scheduler. */
  getReminderSources(
    eventIds: string[]
  ): Map<string, { uid: string; reminders: EventReminder[] | undefined; calendarId: string; declined: boolean }> {
    const out = new Map<string, { uid: string; reminders: EventReminder[] | undefined; calendarId: string; declined: boolean }>()
    for (const ids of EventsRepo.chunk([...new Set(eventIds)])) {
      const placeholders = ids.map(() => '?').join(',')
      const rows = this.db
        .prepare(
          `SELECT e.id, e.uid, e.calendar_id, e.reminders,
             EXISTS (SELECT 1 FROM attendees a
                     WHERE a.event_id = e.id AND a.is_self = 1 AND a.response_status = 'declined') AS declined
           FROM events e WHERE e.id IN (${placeholders})`
        )
        .all<{ id: string; uid: string; calendar_id: string; reminders: string | null; declined: number }>(...ids)
      for (const row of rows) {
        out.set(row.id, {
          uid: row.uid,
          reminders: parseRemindersJson(row.reminders),
          calendarId: row.calendar_id,
          declined: row.declined === 1
        })
      }
    }
    return out
  }

  /** Every distinct reminder list in use - events' own and calendars'
   *  defaults - so the scheduler can look far enough ahead. A handful of rows
   *  however many events there are. */
  listReminderListsInUse(): EventReminder[][] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT reminders AS list FROM events WHERE reminders IS NOT NULL AND is_deleted = 0
         UNION
         SELECT DISTINCT default_reminders AS list FROM calendars WHERE default_reminders IS NOT NULL`
      )
      .all<{ list: string }>()
    return rows.map((row) => parseRemindersJson(row.list) ?? [])
  }

  /** Gregorian years for which a lunar master already has a materialized instance. */
  private getMaterializedYears(masterEventId: string): Set<number> {
    const rows = this.db
      .prepare(
        'SELECT dtstart_utc FROM events WHERE lunar_source_event_id = ? AND is_deleted = 0'
      )
      .all<{ dtstart_utc: string }>(masterEventId)
    const years = new Set<number>()
    for (const r of rows) {
      const year = Number(r.dtstart_utc.slice(0, 4))
      if (Number.isFinite(year)) years.add(year)
    }
    return years
  }

  /**
   * Generate concrete, standalone all-day events for a lunar master, one per
   * Gregorian year from the current year through `throughYear`, into the target
   * calendar. These carry `dirty = 1` so the normal sync push uploads them to the
   * provider as ordinary events. Re-running only fills gaps (idempotent per year).
   */
  materializeLunarEvent(input: MaterializeLunarInput): { count: number } {
    const master = this.getEventById(input.masterEventId)
    if (!master) {
      throw new Error(`Lunar master not found: ${input.masterEventId}`)
    }
    if (!master.event.lunarRule) {
      throw new Error(`Event ${input.masterEventId} is not a lunar-recurring event`)
    }
    this.checkReadOnlyCalendar(input.targetCalendarId)

    const spec = master.event.lunarRule
    const src = master.event
    const fromYear = new Date().getUTCFullYear()
    const alreadyDone = this.getMaterializedYears(input.masterEventId)
    const now = new Date().toISOString()

    let count = 0
    const insert = this.db.prepare(
      `INSERT INTO events (
        id, calendar_id, uid, title, notes, location,
        dtstart_utc, dtend_utc, tzid, all_day, rrule, exdate,
        lunar_rule, lunar_source_event_id,
        color, meeting_url, reminders, dirty, is_deleted, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, ?, ?, ?, ?, 1, 0, ?, ?)`
    )

    this.db.transaction(() => {
      for (let year = fromYear; year <= input.throughYear; year++) {
        if (alreadyDone.has(year)) continue
        const isoDate = resolveLunarOccurrence(spec, year)
        if (!isoDate) continue

        const id = `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${year}`
        const uid = `${id}@xrncal.calendar`
        insert.run(
          id,
          input.targetCalendarId,
          uid,
          src.title,
          src.notes || null,
          src.location || null,
          `${isoDate}T00:00:00.000Z`,
          `${isoDate}T23:59:59.999Z`,
          src.tzid,
          input.masterEventId,
          src.color || null,
          src.meetingUrl || null,
          // A synced copy rings like the anniversary it came from - on the
          // phone as well, once it is pushed.
          serializeReminders(src.reminders),
          now,
          now
        )
        count++
      }
    })()

    return { count }
  }

  /**
   * Remove the materialized instances of a lunar master. Instances that were
   * already pushed to a provider (they have an etag) are soft-deleted with
   * `dirty = 1` so the deletion propagates; never-synced ones are hard-deleted.
   */
  detachLunarMaterialized(input: DetachLunarInput): { count: number } {
    const master = this.getEventById(input.masterEventId)
    if (master) this.checkReadOnlyCalendar(master.event.calendarId)

    const children = this.db
      .prepare(
        'SELECT id, etag FROM events WHERE lunar_source_event_id = ? AND is_deleted = 0'
      )
      .all<{ id: string; etag: string | null }>(input.masterEventId)

    const now = new Date().toISOString()
    let count = 0
    this.db.transaction(() => {
      for (const child of children) {
        if (child.etag) {
          this.db
            .prepare('UPDATE events SET is_deleted = 1, dirty = 1, updated_at = ? WHERE id = ?')
            .run(now, child.id)
        } else {
          this.db.prepare('DELETE FROM events WHERE id = ?').run(child.id)
        }
        count++
      }
    })()
    return { count }
  }

  moveEvent(input: MoveEventInput): CalendarEvent {
    const existing = this.getEventById(input.eventId)
    if (!existing) {
      throw new Error(`Event not found: ${input.eventId}`)
    }
    this.checkReadOnlyCalendar(existing.event.calendarId)
    if (input.targetCalendarId && input.targetCalendarId !== existing.event.calendarId) {
      this.checkReadOnlyCalendar(input.targetCalendarId)
      this.checkCalendarMove(existing.event, input.targetCalendarId)
    }

    const now = new Date().toISOString()
    const targetCalendarId = input.targetCalendarId || existing.event.calendarId

    this.db
      .prepare(
        `UPDATE events SET
          calendar_id = ?, dtstart_utc = ?, dtend_utc = ?, all_day = ?,
          dirty = 1, updated_at = ?
         WHERE id = ?`
      )
      .run(
        targetCalendarId,
        input.dtStartUtc,
        input.dtEndUtc,
        // Dropping onto the hourly grid turns an all-day event into a timed one;
        // an unspecified allDay leaves the existing flag alone.
        input.allDay === undefined ? (existing.event.allDay ? 1 : 0) : input.allDay ? 1 : 0,
        now,
        input.eventId
      )

    this.recordCalendarMove(input.eventId, existing.event.calendarId, targetCalendarId)

    const updated = this.getEventById(input.eventId)
    return updated!.event
  }

  /** Refuse, before anything is written, a move the provider cannot make (see calendarMoveBlock). */
  private checkCalendarMove(event: CalendarEvent, toCalendarId: string): void {
    const accountOf = (calendarId: string) =>
      this.db
        .prepare('SELECT c.account_id, a.type FROM calendars c JOIN accounts a ON a.id = c.account_id WHERE c.id = ?')
        .get<{ account_id: string; type: string }>(calendarId)
    const from = accountOf(event.calendarId)
    const to = accountOf(toCalendarId)
    if (!from || !to) return
    // A date of someone else's series kept on its own lives in the organizer's
    // resource, with the invitation's other dates.
    const ofSomeoneElsesSeries = this.db
      .prepare('SELECT 1 AS found FROM events WHERE id = ? AND recurrence_id IS NOT NULL')
      .get<{ found: number }>(event.id)
    const block = ofSomeoneElsesSeries
      ? 'invitation'
      : calendarMoveBlock(event, { accountId: from.account_id, provider: from.type }, { accountId: to.account_id })
    if (block) throw new Error(MOVE_REFUSED[block])
  }

  /**
   * The old copy of a moved event is gone from the provider - Outlook moves an
   * event as a delete there and a create in the new calendar. The row is a new
   * event in its calendar from here, and its occurrence overrides wait for the
   * new series, to be put on it the way an edit to one is.
   */
  forgetMovedCopy(id: string): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          'UPDATE events SET provider_event_id = NULL, etag = NULL, moved_from_calendar_id = NULL, keep_mine = 0 WHERE id = ?'
        )
        .run(id)
      this.db
        .prepare('UPDATE event_exceptions SET provider_instance_id = NULL, etag = NULL, dirty = 1 WHERE master_event_id = ?')
        .run(id)
    })()
  }

  /**
   * Remember which calendar the provider still holds this event in.
   *
   * At the provider an event lives *in* a calendar, so a local calendar change
   * cannot be pushed as a field update - the id does not exist in the
   * destination and the PUT 404s. Google has a move endpoint that takes the
   * origin, and by the time the push runs the local row has already been
   * overwritten with the destination, so the origin has to be kept here.
   *
   * Only for events the provider has actually seen - an etag, or an id it gave
   * (a CalDAV server need not send an etag back); a row that has never synced
   * just gets created in the right place. And only when the column is still
   * empty, so moving A -> B -> C before the next poll still names A, which is
   * where the event really is. Each engine makes the move its own way: Google
   * moves the event, CalDAV and Outlook copy it over and delete the old one.
   */
  private recordCalendarMove(eventId: string, fromCalendarId: string, toCalendarId: string): void {
    if (fromCalendarId === toCalendarId) return
    this.db
      .prepare(
        `UPDATE events
         SET moved_from_calendar_id = ?
         WHERE id = ? AND (etag IS NOT NULL OR provider_event_id IS NOT NULL) AND moved_from_calendar_id IS NULL`
      )
      .run(fromCalendarId, eventId)
    // Moving back where it came from is not a move at all.
    this.db
      .prepare(
        'UPDATE events SET moved_from_calendar_id = NULL WHERE id = ? AND moved_from_calendar_id = ?'
      )
      .run(eventId, toCalendarId)
  }

  copyEvent(input: CopyEventInput): CalendarEvent {
    const existing = this.getEventById(input.sourceEventId)
    if (!existing) {
      throw new Error(`Source event not found: ${input.sourceEventId}`)
    }
    const targetCalendarId = input.targetCalendarId || existing.event.calendarId
    this.checkReadOnlyCalendar(targetCalendarId)

    // Generate new ID and new unique UID for the copied event
    const now = new Date().toISOString()
    const newId = `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const newUid = `${newId}@xrncal.calendar`

    // When copyInstanceOnly is true, create a single standalone event without rrule
    const rrule = input.copyInstanceOnly ? null : (existing.event.rrule || null)
    const exdate = input.copyInstanceOnly ? null : (existing.event.exdate || null)

    // A bare copy is a new event that happens to share a name, not a duplicate.
    // Carrying the original's location, notes and meeting link into a slot the
    // user picked by dragging is usually wrong - the details belonged to the
    // occasion, not to the title.
    const notes = input.bare ? null : existing.event.notes || null
    const location = input.bare ? null : existing.event.location || null
    const color = input.bare ? null : existing.event.color || null
    const meetingUrl = input.bare ? null : existing.event.meetingUrl || null
    const reminders = input.bare ? null : serializeReminders(existing.event.reminders)
    const alarm = input.bare ? null : serializeAlarm(existing.event.alarm)

    this.db
      .prepare(
        `INSERT INTO events (
          id, calendar_id, uid, title, notes, location,
          dtstart_utc, dtend_utc, tzid, all_day, rrule, exdate,
          color, meeting_url, reminders, alarm, dirty, is_deleted, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`
      )
      .run(
        newId,
        targetCalendarId,
        newUid,
        existing.event.title,
        notes,
        location,
        input.dtStartUtc,
        input.dtEndUtc,
        existing.event.tzid,
        (input.allDay ?? existing.event.allDay) ? 1 : 0,
        rrule,
        exdate,
        color,
        meetingUrl,
        reminders,
        alarm,
        now,
        now
      )

    const copied = this.getEventById(newId)
    return copied!.event
  }

  updateRecurringScope(request: UpdateRecurringScopeInput): RecurringSaveResult {
    const master = this.getEventById(request.masterEventId)
    if (!master) {
      throw new Error(`Master event not found: ${request.masterEventId}`)
    }
    this.checkReadOnlyCalendar(master.event.calendarId)
    const input = fromFirstDate(master.event, request) ? { ...request, scope: 'all' as const } : request

    // A calendar lives on the event row, and one occurrence is an exception
    // row of its series: there is nowhere to record "this date belongs to
    // another calendar", and no provider has such a thing either. This used to
    // be refused with an error, and before that dropped without a word; but
    // "this one goes in another calendar" has a plain meaning. The date leaves
    // the series and becomes an event of its own in that calendar, and "this
    // and following" starts the rest of the series there.
    const toCalendarId =
      input.scope !== 'all' && input.updateInput.calendarId && input.updateInput.calendarId !== master.event.calendarId
        ? input.updateInput.calendarId
        : undefined
    if (toCalendarId) {
      this.checkReadOnlyCalendar(toCalendarId)
      // Someone else's meeting: its dates are theirs, in the calendar they were sent to.
      if (invitationSelf(master.event.attendees)) throw new Error(MOVE_REFUSED.invitation)
    }

    if (toCalendarId && input.scope === 'this') {
      const update = input.updateInput
      const own = master.exceptions.find((ex) => ex.originalStartUtc === input.originalStartUtc && !ex.isCancelled)
      const durationMs = Date.parse(master.event.dtEndUtc) - Date.parse(master.event.dtStartUtc)
      const createdId = this.db.transaction(() => {
        const moved = this.createEvent({
          calendarId: toCalendarId,
          title: update.title ?? own?.title ?? master.event.title,
          notes: update.notes ?? own?.notes ?? master.event.notes,
          location: update.location ?? own?.location ?? master.event.location,
          dtStartUtc: update.dtStartUtc ?? own?.dtStartUtc ?? input.originalStartUtc,
          dtEndUtc:
            update.dtEndUtc ??
            own?.dtEndUtc ??
            new Date(Date.parse(input.originalStartUtc) + durationMs).toISOString(),
          tzid: update.tzid ?? own?.tzid ?? master.event.tzid,
          allDay: update.allDay ?? own?.allDay ?? master.event.allDay,
          color: update.color ?? own?.color ?? master.event.color,
          meetingUrl: update.meetingUrl ?? master.event.meetingUrl,
          reminders: update.reminders !== undefined ? update.reminders : master.event.reminders,
          alarm: [update.alarm, own?.alarm, master.event.alarm].find((a) => a !== undefined),
          // Its guests go with it, as with the rest of a series split off below.
          attendees: (update.attendees ?? master.event.attendees)?.map((a) => ({ ...a }))
        })
        this.upsertException({
          masterEventId: input.masterEventId,
          originalStartUtc: input.originalStartUtc,
          isCancelled: true
        })
        return moved.id
      })()
      return { createdId }
    }

    if (input.scope === 'all') {
      this.updateEvent(input.masterEventId, input.updateInput)
      return {}
    }

    if (input.scope === 'this') {
      // An occurrence override has nowhere to keep reminders, and no provider
      // here syncs them per occurrence, so a reminder change made while editing
      // one occurrence is a change to the series.
      if (
        input.updateInput.reminders !== undefined &&
        serializeReminders(input.updateInput.reminders) !== serializeReminders(master.event.reminders)
      ) {
        this.updateEvent(input.masterEventId, { reminders: input.updateInput.reminders })
      }
      // Guests likewise: the editor shows the series' list, and an override has
      // no list of its own, so a change to it is a change to the series.
      if (
        input.updateInput.attendees !== undefined &&
        guestListKey(input.updateInput.attendees) !== guestListKey(master.event.attendees)
      ) {
        this.updateEvent(input.masterEventId, { attendees: input.updateInput.attendees })
      }
      // What a save leaves out, the occurrence keeps as it was: the editor
      // leaves out a text field that was empty when it opened and still is (on
      // an occurrence that had it removed, it stays removed), and a drag sends
      // no colour, which used to clear the occurrence's own.
      const own = master.exceptions.find((ex) => ex.originalStartUtc === input.originalStartUtc)
      const update = input.updateInput
      this.upsertException({
        masterEventId: input.masterEventId,
        originalStartUtc: input.originalStartUtc,
        isCancelled: false,
        title: update.title ?? own?.title,
        notes: update.notes ?? own?.notes,
        location: update.location ?? own?.location,
        dtStartUtc: update.dtStartUtc ?? own?.dtStartUtc,
        dtEndUtc: update.dtEndUtc ?? own?.dtEndUtc,
        tzid: update.tzid ?? own?.tzid,
        // Dropping one occurrence of an all-day series onto the time grid (or
        // vice versa) changes only that occurrence's all-day-ness.
        allDay: update.allDay ?? own?.allDay,
        // '' takes the occurrence's own colour off.
        color: update.color !== undefined ? update.color || undefined : own?.color,
        // Kept per date, as on the phone: an early start on one morning rings on that one.
        alarm: update.alarm !== undefined ? update.alarm : own?.alarm
      })
      return {}
    }

    if (input.scope === 'future') {
      const createdId = this.db.transaction(() => {
        const split = Date.parse(input.originalStartUtc)
        const after = (iso: string): boolean => Date.parse(iso) > split

        // 1. Cap master event with UNTIL right before this occurrence
        const occDt = DateTime.fromISO(input.originalStartUtc, { zone: 'utc' })
        const untilUtc = occDt.minus({ seconds: 1 }).toFormat("yyyyMMdd'T'HHmmss'Z'")

        let cleanRrule = master.event.rrule || ''
        cleanRrule = cleanRrule.replace(/;?UNTIL=[^;]+/gi, '').replace(/;?COUNT=\d+/gi, '')
        const cappedRrule = `${cleanRrule};UNTIL=${untilUtc}`

        // The dates deleted from the rest of the series, and the ones changed on
        // their own, go with it; the occurrence this was opened on is what the
        // new series starts with.
        const exdates = (master.event.exdate || '').split(',').map((d) => d.trim()).filter(Boolean)
        const laterExdates = exdates.filter(after)
        const laterExceptions = master.exceptions.filter((ex) => after(ex.originalStartUtc))
        this.db
          .prepare('DELETE FROM event_exceptions WHERE master_event_id = ? AND original_start_utc = ?')
          .run(input.masterEventId, input.originalStartUtc)

        this.updateEvent(input.masterEventId, {
          rrule: cappedRrule,
          ...(laterExdates.length > 0 ? { exdate: exdates.filter((d) => !after(d)).join(',') } : {})
        })

        // 2. Create new recurring event starting from this occurrence
        const dtStartUtc = input.updateInput.dtStartUtc ?? input.originalStartUtc
        const tzid = input.updateInput.tzid ?? master.event.tzid
        const allDay = input.updateInput.allDay ?? master.event.allDay
        const fromZone = seriesZone(master.event.allDay, master.event.tzid)
        const from = wallTime(input.originalStartUtc, fromZone)
        const to = wallTime(dtStartUtc, seriesZone(allDay, tzid))
        // A rule picked in the editor is the new series' own. Otherwise it
        // repeats as the series did: to the same end date, or for as many
        // dates as the series had left - not for ever, which is what
        // dropping the COUNT and UNTIL with the cap above used to give it.
        // Either way, days named after the occurrence's move with it.
        const rrule = ruleFollowingStart(
          input.updateInput.rrule ?? remainingRule(master.event, split),
          master.event.rrule,
          from,
          to
        )
        const tail = this.createEvent({
          calendarId: toCalendarId ?? master.event.calendarId,
          title: input.updateInput.title ?? master.event.title,
          notes: input.updateInput.notes ?? master.event.notes,
          location: input.updateInput.location ?? master.event.location,
          dtStartUtc,
          dtEndUtc: input.updateInput.dtEndUtc ?? master.event.dtEndUtc,
          tzid,
          allDay,
          rrule,
          color: input.updateInput.color ?? master.event.color,
          meetingUrl: input.updateInput.meetingUrl ?? master.event.meetingUrl,
          reminders:
            input.updateInput.reminders !== undefined ? input.updateInput.reminders : master.event.reminders,
          alarm: input.updateInput.alarm !== undefined ? input.updateInput.alarm : master.event.alarm,
          // The rest of the series is a new event, so its guests go with it -
          // otherwise they are uninvited from every remaining date. Not on
          // someone else's invitation: that would make a copy with this account
          // as organizer and, on Microsoft, invite everyone again.
          attendees: invitationSelf(master.event.attendees)
            ? undefined
            : (input.updateInput.attendees ?? master.event.attendees)?.map((a) => ({ ...a }))
        })
        // On the new series' dates: moved as the occurrence was, if it was.
        const move =
          master.event.rrule && rrule
            ? occurrenceMover(tail, fromZone, seriesDatesMove(master.event.rrule, rrule, from, to))
            : () => null
        this.moveExceptions(tail.id, laterExceptions, move, {
          from: Date.parse(master.event.dtEndUtc) - Date.parse(master.event.dtStartUtc),
          to: Date.parse(tail.dtEndUtc) - Date.parse(tail.dtStartUtc)
        })
        if (laterExdates.length > 0) this.updateEvent(tail.id, { exdate: moveDates(laterExdates.join(','), move) })
        return tail.id
      })()

      return { createdId }
    }

    return {}
  }

  deleteRecurringScope(request: DeleteRecurringScopeInput): boolean {
    const master = this.getEventById(request.masterEventId)
    if (!master) {
      throw new Error(`Master event not found: ${request.masterEventId}`)
    }
    this.checkReadOnlyCalendar(master.event.calendarId)
    const input = fromFirstDate(master.event, request) ? { ...request, scope: 'all' as const } : request

    if (input.scope === 'all') {
      return this.deleteEvent(input.masterEventId)
    }

    if (input.scope === 'this') {
      this.upsertException({
        masterEventId: input.masterEventId,
        originalStartUtc: input.originalStartUtc,
        isCancelled: true
      })
      return true
    }

    if (input.scope === 'future') {
      const occDt = DateTime.fromISO(input.originalStartUtc, { zone: 'utc' })
      const untilUtc = occDt.minus({ seconds: 1 }).toFormat("yyyyMMdd'T'HHmmss'Z'")

      let cleanRrule = master.event.rrule || ''
      cleanRrule = cleanRrule.replace(/;?UNTIL=[^;]+/gi, '').replace(/;?COUNT=\d+/gi, '')
      const cappedRrule = `${cleanRrule};UNTIL=${untilUtc}`

      this.updateEvent(input.masterEventId, { rrule: cappedRrule })
      return true
    }

    return false
  }

  /**
   * Events whose title, notes or location match, newest first. The full-text
   * index finds words by how they start, with diacritics folded ("gio" finds
   * "Giỗ"); LIKE adds matches inside a word ("ntist"), which the index cannot.
   *
   * A series is dated by its date nearest to now (`occurrence`), which the
   * result shows and opens: by its first date, a weekly meeting begun in 2023
   * opened in 2023 and ranked below every newer one-off, past the limit and
   * out of the list. Series are fetched apart from one-off events for that.
   */
  searchEvents(query: string, limit = 50, now = new Date()): EventSearchResult[] {
    const trimmed = query.trim()
    if (!trimmed) return []

    // `%` and `_` typed are themselves: "30%" used to match every text with a
    // "30" in it, and "a_b" any "a", one character, "b".
    const pattern = `%${trimmed.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    const ftsQuery = trimmed
      .replace(/[^\w\sÀ-ỹ]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => `"${w}"*`)
      .join(' ')

    const find = (kind: string): EventRow[] => {
      if (ftsQuery) {
        try {
          return this.db
            .prepare(
              `SELECT * FROM events
               WHERE is_deleted = 0 AND ${kind}
                 AND (rowid IN (SELECT rowid FROM events_fts WHERE events_fts MATCH ?)
                      OR title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\' OR location LIKE ? ESCAPE '\\')
               ORDER BY dtstart_utc DESC LIMIT ?`
            )
            .all<EventRow>(ftsQuery, pattern, pattern, pattern, limit)
        } catch {
          // A query the index will not parse still gets the plain match below.
        }
      }
      return this.db
        .prepare(
          `SELECT * FROM events
           WHERE is_deleted = 0 AND ${kind}
             AND (title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\' OR location LIKE ? ESCAPE '\\')
           ORDER BY dtstart_utc DESC LIMIT ?`
        )
        .all<EventRow>(pattern, pattern, pattern, limit)
    }

    const oneOffs = find('rrule IS NULL AND lunar_rule IS NULL')
    const series = find('(rrule IS NOT NULL OR lunar_rule IS NOT NULL)')
    const exceptionsByMaster = this.getExceptionsForEvents(series.map((r) => r.id))
    const coveredYearsByMaster = this.getMaterializedYearsFor(
      series.filter((r) => r.lunar_rule !== null).map((r) => r.id)
    )

    const found: { result: EventSearchResult; when: string }[] = oneOffs.map((r) => ({
      result: mapRowToEvent(r),
      when: r.dtstart_utc
    }))
    for (const r of series) {
      const result: EventSearchResult = mapRowToEvent(r)
      const occurrence = nearestOccurrence(result, exceptionsByMaster.get(r.id) ?? [], now.getTime(), coveredYearsByMaster.get(r.id))
      if (occurrence) result.occurrence = occurrence
      found.push({ result, when: occurrence?.startUtc ?? r.dtstart_utc })
    }

    const results = found
      .sort((a, b) => b.when.localeCompare(a.when))
      .slice(0, limit)
      .map(({ result }) => result)
    // In one query, not one per result.
    const attendees = this.getAttendeesForEvents(results.map((r) => r.id))
    for (const result of results) result.attendees = attendees.get(result.id) ?? []
    return results
  }

  /**
   * The date of the event a link names by its UID: the one starting at `at`
   * (a moment, or a day for an all-day event), else the one nearest to it - the
   * event may have moved since the link was made - or to now without one.
   *
   * A UID is an event's own, not a row's: the same invitation in two calendars
   * is two rows, and one date of a series kept by itself shares its series'.
   * `id` says which of them is meant, when that is known.
   */
  findOccurrence(uid: string, at: string | null, now = new Date(), id?: string): ExpandedOccurrence | null {
    const rows = this.db
      .prepare(
        `SELECT e.* FROM events e JOIN calendars c ON c.id = e.calendar_id
         WHERE e.uid = ? AND e.is_deleted = 0${id === undefined ? '' : ' AND e.id = ?'}
         ORDER BY c.is_visible DESC, e.dtstart_utc DESC LIMIT 20`
      )
      .all<EventRow>(...(id === undefined ? [uid] : [uid, id]))
    const ids = rows.map((r) => r.id)
    const exceptionsByMaster = this.getExceptionsForEvents(ids)
    const coveredYearsByMaster = this.getMaterializedYearsFor(ids)
    const wanted = at === null ? now.getTime() : Date.parse(at)

    let best: ExpandedOccurrence | null = null
    const awayFrom = (o: ExpandedOccurrence): number => Math.abs(Date.parse(o.startUtc) - wanted)
    for (const row of rows) {
      const event = mapRowToEvent(row)
      const repeats = Boolean(event.rrule || event.lunarRule)
      const occurrence = repeats
        ? nearestOccurrence(event, exceptionsByMaster.get(row.id) ?? [], wanted, coveredYearsByMaster.get(row.id))
        : expandOccurrences(event, [], event.dtStartUtc, event.dtEndUtc)[0]
      if (occurrence && (!best || awayFrom(occurrence) < awayFrom(best))) best = occurrence
    }
    return best
  }

  /**
   * Recent events flattened for the title autocomplete.
   *
   * Read-only calendars are left out: a suggestion carries the calendar to
   * create on, and nothing can be created on a holiday subscription.
   *
   * Recurring masters deliberately skip the date window. A weekly standup that
   * started two years ago is the single most relevant thing this list can
   * offer, and its `dtstart_utc` sits outside every window worth using -
   * filtering on it would hide exactly the habits the feature exists to learn.
   */
  listTitleSamples(windowStartUtc: string, windowEndUtc: string, limit = 1500): TitleSample[] {
    const rows = this.db
      .prepare(
        `SELECT e.title, e.calendar_id, e.dtstart_utc, e.dtend_utc, e.all_day, e.location, e.rrule
         FROM events e
         JOIN calendars c ON c.id = e.calendar_id
         WHERE e.is_deleted = 0
           AND c.is_read_only = 0
           AND TRIM(e.title) <> ''
           AND (e.rrule IS NOT NULL OR (e.dtstart_utc >= ? AND e.dtstart_utc <= ?))
         ORDER BY e.dtstart_utc DESC
         LIMIT ?`
      )
      .all<{
        title: string
        calendar_id: string
        dtstart_utc: string
        dtend_utc: string
        all_day: number
        location: string | null
        rrule: string | null
      }>(windowStartUtc, windowEndUtc, limit)

    return rows.map((r) => ({
      title: r.title,
      calendarId: r.calendar_id,
      startUtc: r.dtstart_utc,
      endUtc: r.dtend_utc,
      allDay: r.all_day === 1,
      location: r.location,
      rrule: r.rrule
    }))
  }

  /**
   * The places of recent events, for the Location field's autocomplete: every
   * event with one, newest first, the same way as the title samples above -
   * series whatever their start, and nothing from a read-only calendar, whose
   * places (a holiday feed's, a subscribed fixture list's) the user never
   * typed.
   */
  listLocationSamples(windowStartUtc: string, windowEndUtc: string, limit = 1500): LocationSample[] {
    const rows = this.db
      .prepare(
        `SELECT e.location, e.dtstart_utc, e.rrule
         FROM events e
         JOIN calendars c ON c.id = e.calendar_id
         WHERE e.is_deleted = 0
           AND c.is_read_only = 0
           AND TRIM(COALESCE(e.location, '')) <> ''
           AND (e.rrule IS NOT NULL OR (e.dtstart_utc >= ? AND e.dtstart_utc <= ?))
         ORDER BY e.dtstart_utc DESC
         LIMIT ?`
      )
      .all<{ location: string; dtstart_utc: string; rrule: string | null }>(windowStartUtc, windowEndUtc, limit)

    return rows.map((r) => ({ location: r.location, startUtc: r.dtstart_utc, rrule: r.rrule }))
  }

  /** Whether this profile holds any event at all (deleted ones aside). */
  hasAnyEvents(): boolean {
    return Boolean(this.db.prepare('SELECT 1 AS present FROM events WHERE is_deleted = 0 LIMIT 1').get())
  }

  queryEventsByCalendar(calendarId: string): CalendarEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE calendar_id = ? AND is_deleted = 0')
      .all<EventRow>(calendarId)
    return rows.map(mapRowToEvent)
  }

  deleteEventsByCalendar(calendarId: string): number {
    const result = this.db
      .prepare('DELETE FROM events WHERE calendar_id = ?')
      .run(calendarId)
    return result.changes
  }

  /**
   * Events where the last push hit a 412 (someone else changed it first) and
   * still need a resolution - deletes included. Those used to be left out, and
   * as neither push nor pull touches a parked row, a delete that met a change
   * on the server vanished here while the event stayed there for everyone else.
   */
  listConflicts(): SyncConflict[] {
    const rows = this.db
      .prepare(
        `SELECT e.id as event_id, e.calendar_id, c.name as calendar_name, e.title, e.updated_at, e.is_deleted
         FROM events e
         JOIN calendars c ON c.id = e.calendar_id
         WHERE e.has_conflict = 1`
      )
      .all<{
        event_id: string
        calendar_id: string
        calendar_name: string
        title: string
        updated_at: string
        is_deleted: number
      }>()

    return rows.map((r) => ({
      eventId: r.event_id,
      calendarId: r.calendar_id,
      calendarName: r.calendar_name,
      title: r.title,
      updatedAt: r.updated_at,
      deletedHere: r.is_deleted === 1
    }))
  }

  /**
   * Resolve a sync conflict:
   * - 'keepMine' marks the row so its next push goes without If-Match, overwriting
   *   whatever's on the server. The etag stays: clearing it, as this used to,
   *   made the row read as never pushed, so Google and Outlook created the event
   *   again beside the original, and its guest list went out as if complete.
   * - 'keepTheirs' drops the local edit (dirty=0) and clears the calendar's sync token
   *   where one exists, forcing a full resync that pulls the server's version back in -
   *   CalDAV already does a full pull every cycle, so no token to clear there.
   *   A delete is undone with it: the event is the server's again.
   */
  resolveConflict(eventId: string, resolution: 'keepMine' | 'keepTheirs'): boolean {
    const row = this.db
      .prepare('SELECT calendar_id, moved_from_calendar_id, provider_event_id FROM events WHERE id = ? AND has_conflict = 1')
      .get<{ calendar_id: string; moved_from_calendar_id: string | null; provider_event_id: string | null }>(eventId)
    if (!row) return false
    // 'keepMine' re-arms a push, so it is a write to the calendar like any other.
    this.checkReadOnlyCalendar(row.calendar_id)

    if (resolution === 'keepMine') {
      this.db
        .prepare('UPDATE events SET keep_mine = 1, has_conflict = 0, dirty = 1 WHERE id = ?')
        .run(eventId)
    } else {
      this.db
        .prepare('UPDATE events SET dirty = 0, has_conflict = 0, keep_mine = 0, is_deleted = 0 WHERE id = ?')
        .run(eventId)
      this.db
        .prepare('UPDATE sync_state SET sync_token = NULL WHERE calendar_id = ?')
        .run(row.calendar_id)
      // A move the provider refused (Outlook deletes the old copy first, and
      // that met a change): the event goes back to the calendar the provider
      // has it in - or, where an older pull already put the server's copy
      // there, that copy is the one kept.
      const origin = row.moved_from_calendar_id
      if (origin) {
        const twin =
          row.provider_event_id &&
          this.db
            .prepare('SELECT 1 AS found FROM events WHERE calendar_id = ? AND provider_event_id = ?')
            .get<{ found: number }>(origin, row.provider_event_id)
        if (twin) {
          this.db.prepare('DELETE FROM events WHERE id = ?').run(eventId)
        } else {
          this.db
            .prepare('UPDATE events SET calendar_id = ?, moved_from_calendar_id = NULL WHERE id = ?')
            .run(origin, eventId)
        }
        this.db.prepare('UPDATE sync_state SET sync_token = NULL WHERE calendar_id = ?').run(origin)
      }
    }
    return true
  }
}
