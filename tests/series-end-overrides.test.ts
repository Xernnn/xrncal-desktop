import { describe, it, expect, beforeEach } from 'vitest'
import { createSqliteDriver, type ISqliteDatabase } from '../src/main/db/sqlite-driver'
import { runMigrations, seedDefaultData } from '../src/main/db/database'
import { CalendarsRepo } from '../src/main/db/repos/calendars-repo'
import { EventsRepo } from '../src/main/db/repos/events-repo'
import { generateIcs } from '../src/main/ics/write-ics'
import { parseIcsContent } from '../src/main/ics/parse-ics'
import type { Calendar } from '../src/shared/event-model'

/**
 * A series ended early - "delete this and following", or an end date picked
 * in the editor - keeps here the dates it changed after its new end, hidden,
 * so an undo can bring them back. A CalDAV push sent them on as RECURRENCE-ID
 * components past the series' UNTIL, and a client that shows every override
 * where it says (the phone does, as RFC 5545 leaves it open) showed each one
 * as an event of its own: deleted here, still there on the phone.
 */
describe('a series ended early, as a CalDAV server gets it', () => {
  let db: ISqliteDatabase
  let repo: EventsRepo
  let calendar: Calendar

  beforeEach(() => {
    db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    repo = new EventsRepo(db)
    calendar = new CalendarsRepo(db).createCalendar({ name: 'Work', color: '#8b5cf6' })
  })

  const pushed = (id: string): string => {
    const found = repo.getEventById(id)!
    return generateIcs(calendar, [found.event], found.exceptions)
  }

  it('leaves out the dates changed after the end that "this and following" deleted', () => {
    // Every Monday 09:00 UTC from 3 August.
    const series = repo.createEvent({
      calendarId: calendar.id,
      title: 'Class',
      dtStartUtc: '2026-08-03T09:00:00.000Z',
      dtEndUtc: '2026-08-03T10:00:00.000Z',
      rrule: 'FREQ=WEEKLY;BYDAY=MO'
    }).id
    // 10 August renamed (before the cut), 24 August moved to Tuesday (after it).
    repo.updateRecurringScope({
      masterEventId: series,
      originalStartUtc: '2026-08-10T09:00:00.000Z',
      scope: 'this',
      updateInput: { title: 'Class (guest)' }
    })
    repo.updateRecurringScope({
      masterEventId: series,
      originalStartUtc: '2026-08-24T09:00:00.000Z',
      scope: 'this',
      updateInput: { dtStartUtc: '2026-08-25T09:00:00.000Z', dtEndUtc: '2026-08-25T10:00:00.000Z' }
    })
    // Delete 17 August and every week after it.
    repo.deleteRecurringScope({ masterEventId: series, originalStartUtc: '2026-08-17T09:00:00.000Z', scope: 'future' })

    const ics = pushed(series)
    expect(ics).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20260817T085959Z')
    expect(ics).toContain('RECURRENCE-ID:20260810T090000Z')
    expect(ics).not.toContain('20260824T090000Z')
    expect(ics).not.toContain('20260825T090000Z')
    // What another client reads: the series and its one change before the end.
    const read = parseIcsContent(ics, calendar.id)
    expect(read.events).toHaveLength(1)
    expect(read.exceptions.map((x) => x.originalStartUtc)).toEqual(['2026-08-10T09:00:00.000Z'])

    // Kept here, so taking the end back brings the moved week back with it.
    repo.updateEvent(series, { rrule: 'FREQ=WEEKLY;BYDAY=MO' })
    expect(pushed(series)).toContain('RECURRENCE-ID:20260824T090000Z')
  })

  it('leaves out a changed day of an all-day series past an end date', () => {
    const series = repo.createEvent({
      calendarId: calendar.id,
      title: 'Bin night',
      dtStartUtc: '2026-08-04T00:00:00.000Z',
      dtEndUtc: '2026-08-04T23:59:59.999Z',
      allDay: true,
      rrule: 'FREQ=WEEKLY;BYDAY=TU'
    }).id
    repo.updateRecurringScope({
      masterEventId: series,
      originalStartUtc: '2026-08-18T00:00:00.000Z',
      scope: 'this',
      updateInput: { title: 'Bin night (late)' }
    })
    repo.updateRecurringScope({
      masterEventId: series,
      originalStartUtc: '2026-09-01T00:00:00.000Z',
      scope: 'this',
      updateInput: { title: 'Bin night (moved)' }
    })
    // Ends on 18 August, its last week, as an all-day series' end is written by other apps.
    repo.updateEvent(series, { rrule: 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20260818' })

    const ics = pushed(series)
    expect(ics).toContain('RECURRENCE-ID;VALUE=DATE:20260818')
    expect(ics).not.toContain('RECURRENCE-ID;VALUE=DATE:20260901')
  })

  it('keeps every change of a series that runs on, or ends with a count', () => {
    const series = repo.createEvent({
      calendarId: calendar.id,
      title: 'Lesson',
      dtStartUtc: '2026-08-03T09:00:00.000Z',
      dtEndUtc: '2026-08-03T10:00:00.000Z',
      rrule: 'FREQ=WEEKLY;COUNT=10'
    }).id
    repo.updateRecurringScope({
      masterEventId: series,
      originalStartUtc: '2026-09-28T09:00:00.000Z',
      scope: 'this',
      updateInput: { title: 'Lesson (exam)' }
    })
    expect(pushed(series)).toContain('RECURRENCE-ID:20260928T090000Z')
  })
})
