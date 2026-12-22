import { DateTime } from 'luxon'
import { boundedBetween, type ExpansionBudget } from './bounded-rrule'
import type { CalendarEvent, EventException, ExpandedOccurrence } from './event-model'
import { resolveLunarOccurrence } from './lunar-vietnam'
import { ianaZoneFor } from './windows-time-zones'

/** The instant of an ISO text, or NaN. As the app stores them (…Z) without Luxon,
 *  whose parsing was most of the cost of reading a week. */
function instantOf(iso: string): number {
  if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(iso)) return Date.parse(iso)
  return DateTime.fromISO(iso, { zone: 'utc' }).toMillis()
}

/**
 * Expand a master calendar event and its exceptions into concrete occurrences
 * within a requested UTC date-time window [rangeStartUtc, rangeEndUtc].
 *
 * `coveredYears` lists Gregorian years for which a lunar master already has a
 * materialized standalone instance; those years are skipped so nothing draws twice.
 * `budget` is shared by the series of one calendar in one query (see bounded-rrule.ts).
 */
export function expandOccurrences(
  event: CalendarEvent,
  exceptions: EventException[] = [],
  rangeStartUtc: string,
  rangeEndUtc: string,
  coveredYears?: Set<number>,
  budget?: ExpansionBudget
): ExpandedOccurrence[] {
  if (event.isDeleted) {
    return []
  }

  // One event on one date first: nearly all of them, and two numbers settle it.
  if (!event.rrule && !event.lunarRule) return singleOccurrence(event, instantOf(rangeStartUtc), instantOf(rangeEndUtc))

  const rangeStart = DateTime.fromISO(rangeStartUtc, { zone: 'utc' })
  const rangeEnd = DateTime.fromISO(rangeEndUtc, { zone: 'utc' })

  if (!rangeStart.isValid || !rangeEnd.isValid) {
    throw new Error(`Invalid range parameters: ${rangeStartUtc}, ${rangeEndUtc}`)
  }

  // Yearly lunar-date recurrence (âm lịch anniversaries / giỗ)
  if (event.lunarRule) {
    return expandLunarOccurrences(event, exceptions, rangeStart, rangeEnd, coveredYears)
  }

  return expandRruleOccurrences(event, exceptions, rangeStart, rangeEnd, budget)
}

/** An event that does not repeat, if it overlaps the range. */
function singleOccurrence(event: CalendarEvent, rangeStart: number, rangeEnd: number): ExpandedOccurrence[] {
  if (Number.isNaN(rangeStart) || Number.isNaN(rangeEnd)) throw new Error('Invalid range parameters')
  if (!(instantOf(event.dtStartUtc) <= rangeEnd && instantOf(event.dtEndUtc) >= rangeStart)) return []
  return [
    {
      id: `${event.id}_${event.dtStartUtc}`,
      eventId: event.id,
      calendarId: event.calendarId,
      title: event.title,
      notes: event.notes,
      location: event.location,
      startUtc: event.dtStartUtc,
      endUtc: event.dtEndUtc,
      tzid: event.tzid,
      allDay: event.allDay,
      color: event.color,
      meetingUrl: event.meetingUrl,
      isRecurring: false,
      isException: false,
      originalStartUtc: event.dtStartUtc
    }
  ]
}

/**
 * Expand a lunar-recurring master into one all-day occurrence per Gregorian year
 * within the range. Honors EXDATE cancellations and per-year exception overrides,
 * both keyed on the occurrence's ISO date.
 */
function expandLunarOccurrences(
  event: CalendarEvent,
  exceptions: EventException[],
  rangeStart: DateTime,
  rangeEnd: DateTime,
  coveredYears?: Set<number>
): ExpandedOccurrence[] {
  const spec = event.lunarRule!
  const results: ExpandedOccurrence[] = []

  const exdateSet = new Set<string>()
  if (event.exdate) {
    event.exdate
      .split(',')
      .map((d) => d.trim())
      .filter(Boolean)
      .forEach((d) => {
        const dt = DateTime.fromISO(d, { zone: 'utc' })
        if (dt.isValid) exdateSet.add(dt.toISODate() || d.slice(0, 10))
      })
  }

  const exceptionsByDate = new Map<string, EventException>()
  for (const ex of exceptions) {
    const dt = DateTime.fromISO(ex.originalStartUtc, { zone: 'utc' })
    if (dt.isValid) exceptionsByDate.set(dt.toISODate() || ex.originalStartUtc.slice(0, 10), ex)
  }

  for (let year = rangeStart.year - 1; year <= rangeEnd.year + 1; year++) {
    if (coveredYears?.has(year)) continue

    const isoDate = resolveLunarOccurrence(spec, year)
    if (!isoDate) continue

    const occStart = DateTime.fromISO(`${isoDate}T00:00:00.000Z`, { zone: 'utc' })
    const occEnd = DateTime.fromISO(`${isoDate}T23:59:59.999Z`, { zone: 'utc' })
    if (occStart > rangeEnd || occEnd < rangeStart) continue
    if (exdateSet.has(isoDate)) continue

    const originalIso = occStart.toISO() || `${isoDate}T00:00:00.000Z`
    const ex = exceptionsByDate.get(isoDate)
    if (ex?.isCancelled) continue

    results.push({
      id: `${event.id}_${originalIso}`,
      eventId: event.id,
      calendarId: event.calendarId,
      title: ex?.title !== undefined ? ex.title : event.title,
      notes: ex?.notes !== undefined ? ex.notes : event.notes,
      location: ex?.location !== undefined ? ex.location : event.location,
      startUtc: ex?.dtStartUtc || originalIso,
      endUtc: ex?.dtEndUtc || occEnd.toISO() || `${isoDate}T23:59:59.999Z`,
      tzid: ex?.tzid || event.tzid,
      allDay: true,
      color: ex?.color || event.color,
      meetingUrl: event.meetingUrl,
      isRecurring: true,
      isException: Boolean(ex),
      isLunar: true,
      originalStartUtc: originalIso
    })
  }

  return results
}

/**
 * How far before the range a series is searched for dates still running into
 * it. The search went back as far as one date lasts, and that length is input
 * like the rule is: a daily series from a feed with DTSTART in 1900 and DTEND
 * in 2100 put every date since 1900 into every query - 46,000 occurrences and
 * most of a second for one event, on each view and each reminder check, which
 * bounded-rrule.ts's meter allows because the walk is that long. No real series
 * has dates longer than a year; of one that does, the last year's show.
 */
const MAX_LOOK_BACK_MS = 366 * 86_400_000

function expandRruleOccurrences(
  event: CalendarEvent,
  exceptions: EventException[],
  rangeStart: DateTime,
  rangeEnd: DateTime,
  budget?: ExpansionBudget
): ExpandedOccurrence[] {
  const rrule = event.rrule
  if (!rrule) return []

  // Recurring Event: Parse master start/end and duration
  const masterStart = DateTime.fromISO(event.dtStartUtc, { zone: 'utc' })
  const masterEnd = DateTime.fromISO(event.dtEndUtc, { zone: 'utc' })
  const durationMillis = masterEnd.diff(masterStart).milliseconds

  // Parse EXDATE set
  /** Dates taken out, and dates changed, by the instant they started at. */
  const exdates = new Set<number>()
  if (event.exdate) {
    event.exdate
      .split(',')
      .map((d) => d.trim())
      .filter(Boolean)
      .forEach((d) => {
        const at = instantOf(d)
        if (!Number.isNaN(at)) exdates.add(at)
      })
  }

  const exceptionsByOriginal = new Map<number, EventException>()
  for (const ex of exceptions) {
    const at = instantOf(ex.originalStartUtc)
    if (!Number.isNaN(at)) exceptionsByOriginal.set(at, ex)
  }

  const results: ExpandedOccurrence[] = []

  // Construct RRULE
  try {
    // Expand against the event's own zone, not UTC.
    //
    // A weekly 09:00 meeting is 09:00 every week *where it lives*. Expanding the
    // rule in UTC pins it to a fixed offset instead, so the moment that zone
    // changes offset the whole series slides: a 09:00 Sydney standup started in
    // September became 10:00 from October onwards, for half the year, silently.
    //
    // rrule.js has no timezone of its own, so the trick is to hand it wall-clock
    // times dressed as UTC, let it do the calendar arithmetic, then read each
    // result's fields back as wall-clock in the real zone. Luxon resolves the
    // offset per occurrence, which is what makes the series hold its clock time.
    //
    // All-day dates are floating, parked at UTC midnight, so they repeat on the
    // UTC calendar. A zone Luxon cannot resolve - an .ics date reads back as
    // 'floating' - made every date invalid, the rule threw, and the series fell
    // back to its first occurrence alone: every all-day series pulled over
    // CalDAV (birthdays, payments) showed once. A timed series in such a zone
    // was read in this computer's zone, so that is where it repeats; one with
    // no zone at all repeats in UTC, as it always has.
    //
    // Exchange and Outlook name zones the Windows way ("W. Europe Standard
    // Time"), which is no IANA zone; read in this computer's zone, a Berlin
    // meeting viewed from Vietnam sat an hour off for half the year. Those
    // names are translated first.
    const zone = event.allDay || !event.tzid ? 'utc' : (ianaZoneFor(event.tzid) ?? 'local')
    const toWallClockUtc = (dt: DateTime): Date =>
      new Date(
        Date.UTC(
          dt.year,
          dt.month - 1,
          dt.day,
          dt.hour,
          dt.minute,
          dt.second,
          dt.millisecond
        )
      )
    const fromWallClockUtc = (d: Date): DateTime =>
      DateTime.fromObject(
        {
          year: d.getUTCFullYear(),
          month: d.getUTCMonth() + 1,
          day: d.getUTCDate(),
          hour: d.getUTCHours(),
          minute: d.getUTCMinutes(),
          second: d.getUTCSeconds(),
          millisecond: d.getUTCMilliseconds()
        },
        { zone }
      ).toUTC()

    const masterLocal = masterStart.setZone(zone)
    const dtstartWall = toWallClockUtc(masterLocal)
    const wallStamp = (d: Date): string =>
      DateTime.fromJSDate(d, { zone: 'utc' }).toFormat("yyyyMMdd'T'HHmmss'Z'")

    // UNTIL is the one part of a rule that is a real instant: RFC 5545 makes it
    // UTC whenever the start has a zone, and "this and following" writes it as
    // the second before the cut. Everything else here is wall clock dressed as
    // UTC, so UNTIL moves into the same space. Left as it was, a New York series
    // cut at 08:59:59 local (12:59:59Z) still showed its 09:00 that day, and a
    // Ho Chi Minh series ending at its last 09:00 (02:00Z) lost that occurrence.
    //
    // A timed series ended with a bare date (which RFC 5545 does not allow, but
    // some clients write) runs to the end of that day, as the editor shows it
    // and the phone repeats it; read as that day's midnight, it lost its last.
    const inWallClock = (rule: string): string =>
      rule
        .replace(/UNTIL=(\d{8}T\d{6})Z/gi, (whole, stamp: string) => {
          const until = DateTime.fromFormat(stamp, "yyyyMMdd'T'HHmmss", { zone: 'utc' })
          return until.isValid ? `UNTIL=${wallStamp(toWallClockUtc(until.setZone(zone)))}` : whole
        })
        .replace(/UNTIL=(\d{8})(?=;|$|\s)/gi, (whole, date: string) => (event.allDay ? whole : `UNTIL=${date}T235959Z`))

    const ruleString = inWallClock(
      rrule.includes('DTSTART') ? rrule : `DTSTART:${wallStamp(dtstartWall)}\nRRULE:${rrule}`
    )

    // Expand between rangeStart and rangeEnd, in the same wall-clock space.
    // Expand a bit earlier/later to account for duration overlap.
    const searchStart = toWallClockUtc(
      rangeStart.minus({ milliseconds: Math.min(Math.max(0, durationMillis), MAX_LOOK_BACK_MS) }).setZone(zone)
    )
    const searchEnd = toWallClockUtc(rangeEnd.setZone(zone))

    // Not rrule's own between(): a rule can cost hours or never finish there.
    const dates = boundedBetween(ruleString, dtstartWall, searchStart, searchEnd, budget).map(fromWallClockUtc)
    /** The series' dates looked at here, so a changed one is not shown twice below. */
    const seen = new Set<number>()

    for (const occurrenceStart of dates) {
      const originalIso = occurrenceStart.toISO()!
      const at = occurrenceStart.toMillis()
      seen.add(at)

      // 1. Check EXDATE
      if (exdates.has(at)) {
        continue
      }

      // 2. Check Event Exceptions
      const exception = exceptionsByOriginal.get(at)
      if (exception) {
        if (exception.isCancelled) {
          // Cancelled occurrence
          continue
        }

        // Modified occurrence
        const changed = changedOccurrence(event, exception, originalIso, durationMillis, rangeStart, rangeEnd)
        if (changed) results.push(changed)
      } else {
        // Standard recurrence occurrence
        const occurrenceEnd = occurrenceStart.plus({ milliseconds: durationMillis })
        const endIso = occurrenceEnd.toISO() || ''

        if (occurrenceStart <= rangeEnd && occurrenceEnd >= rangeStart) {
          results.push({
            id: `${event.id}_${originalIso}`,
            eventId: event.id,
            calendarId: event.calendarId,
            title: event.title,
            notes: event.notes,
            location: event.location,
            startUtc: originalIso,
            endUtc: endIso,
            tzid: event.tzid,
            allDay: event.allDay,
            color: event.color,
            meetingUrl: event.meetingUrl,
            isRecurring: true,
            isException: false,
            originalStartUtc: originalIso
          })
        }
      }
    }

    // A date changed to another day can land in the range from a date outside
    // it: Monday's meeting moved to Wednesday, seen in Wednesday's Day view, or
    // Friday's moved to the next Monday, seen in that week. Expanding the range
    // never reaches the date it came from, so it showed nowhere - not on its old
    // day and not on its new one - and its reminder never rang. Each such
    // change is shown where it is now, if the series still has the date it came
    // from: not deleted (EXDATE), and one the rule makes (a change left past the
    // series' end belongs to no date of it).
    const fromMs = rangeStart.toMillis()
    const toMs = rangeEnd.toMillis()
    for (const exception of exceptions) {
      if (exception.isCancelled || !exception.dtStartUtc) continue
      // Most changes are nowhere near the range: kept to plain numbers until one is.
      const startMs = Date.parse(exception.dtStartUtc)
      const endMs = exception.dtEndUtc ? Date.parse(exception.dtEndUtc) : startMs + durationMillis
      if (!(startMs <= toMs && endMs >= fromMs)) continue
      const original = DateTime.fromISO(exception.originalStartUtc, { zone: 'utc' })
      if (!original.isValid || seen.has(original.toMillis())) continue
      const originalIso = original.toISO()!
      if (exdates.has(original.toMillis())) continue
      const changed = changedOccurrence(event, exception, originalIso, durationMillis, rangeStart, rangeEnd)
      if (!changed) continue
      const at = toWallClockUtc(original.setZone(zone))
      const madeByRule = boundedBetween(ruleString, dtstartWall, new Date(at.getTime() - 1000), new Date(at.getTime() + 1000), budget)
        .some((d) => fromWallClockUtc(d).toMillis() === original.toMillis())
      if (madeByRule) results.push(changed)
    }
  } catch {
    // Fallback - a rule rrule cannot parse, or one bounded-rrule.ts will not
    // expand (sub-daily, too long): the master instance alone, if it overlaps.
    if (masterStart <= rangeEnd && masterEnd >= rangeStart) {
      results.push({
        id: `${event.id}_${event.dtStartUtc}`,
        eventId: event.id,
        calendarId: event.calendarId,
        title: event.title,
        notes: event.notes,
        location: event.location,
        startUtc: event.dtStartUtc,
        endUtc: event.dtEndUtc,
        tzid: event.tzid,
        allDay: event.allDay,
        color: event.color,
        meetingUrl: event.meetingUrl,
        isRecurring: true,
        isException: false,
        originalStartUtc: event.dtStartUtc
      })
    }
  }

  return results
}

/** A changed date of a series where it is now, if that overlaps the range. */
function changedOccurrence(
  event: CalendarEvent,
  exception: EventException,
  originalIso: string,
  durationMillis: number,
  rangeStart: DateTime,
  rangeEnd: DateTime
): ExpandedOccurrence | null {
  const effectiveStartIso = exception.dtStartUtc || originalIso
  const effectiveStart = DateTime.fromISO(effectiveStartIso, { zone: 'utc' })
  const effectiveEndIso = exception.dtEndUtc || effectiveStart.plus({ milliseconds: durationMillis }).toISO() || ''
  const effectiveEnd = DateTime.fromISO(effectiveEndIso, { zone: 'utc' })
  if (!(effectiveStart <= rangeEnd && effectiveEnd >= rangeStart)) return null
  return {
    id: `${event.id}_${originalIso}`,
    eventId: event.id,
    calendarId: event.calendarId,
    title: exception.title !== undefined ? exception.title : event.title,
    notes: exception.notes !== undefined ? exception.notes : event.notes,
    location: exception.location !== undefined ? exception.location : event.location,
    startUtc: effectiveStartIso,
    endUtc: effectiveEndIso,
    tzid: exception.tzid || event.tzid,
    // An override may flip all-day-ness for this occurrence alone -
    // Google and Outlook both allow converting a single occurrence of an
    // all-day series into a timed one. undefined inherits the master.
    allDay: exception.allDay !== undefined ? exception.allDay : event.allDay,
    color: exception.color || event.color,
    meetingUrl: event.meetingUrl,
    isRecurring: true,
    isException: true,
    originalStartUtc: originalIso
  }
}
