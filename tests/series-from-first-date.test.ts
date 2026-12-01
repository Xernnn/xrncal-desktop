import { describe, it, expect, beforeEach } from 'vitest'
import { createSqliteDriver, type ISqliteDatabase } from '../src/main/db/sqlite-driver'
import { runMigrations, seedDefaultData } from '../src/main/db/database'
import { CalendarsRepo } from '../src/main/db/repos/calendars-repo'
import { EventsRepo } from '../src/main/db/repos/events-repo'

/**
 * "This and following" picked on a series' first date. The series was ended
 * the second before that date, which left it no date at all, and kept: an
 * event with none, sent to the server as a series whose UNTIL is before its
 * start, which RFC 5545 leaves to each reader. An edit then made a second
 * series for the rest beside it. From the first date it is the whole series,
 * as Google Calendar treats it.
 */
describe('"this and following" from the first date of a series', () => {
  let db: ISqliteDatabase
  let repo: EventsRepo
  let cal: string
  let series: string

  const FIRST = '2026-08-03T09:00:00.000Z'

  beforeEach(() => {
    db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    repo = new EventsRepo(db)
    cal = new CalendarsRepo(db).createCalendar({ name: 'Work', color: '#8b5cf6' }).id
    series = repo.createEvent({
      calendarId: cal,
      title: 'Standup',
      dtStartUtc: FIRST,
      dtEndUtc: '2026-08-03T09:30:00.000Z',
      rrule: 'FREQ=WEEKLY;BYDAY=MO'
    }).id
  })

  const rows = (): { title: string; rrule: string | null }[] =>
    db
      .prepare('SELECT title, rrule FROM events WHERE calendar_id = ? AND is_deleted = 0 ORDER BY created_at')
      .all<{ title: string; rrule: string | null }>(cal)

  it('changes the series itself, and makes no second one', () => {
    repo.updateRecurringScope({
      masterEventId: series,
      originalStartUtc: FIRST,
      scope: 'future',
      updateInput: { title: 'Daily', dtStartUtc: '2026-08-03T10:00:00.000Z', dtEndUtc: '2026-08-03T10:30:00.000Z' }
    })
    expect(rows()).toEqual([{ title: 'Daily', rrule: 'FREQ=WEEKLY;BYDAY=MO' }])
    const dates = repo.queryEventsByRange([cal], '2026-08-01T00:00:00.000Z', '2026-08-18T00:00:00.000Z')
    expect(dates.map((o) => o.startUtc)).toEqual(['2026-08-03T10:00:00.000Z', '2026-08-10T10:00:00.000Z', '2026-08-17T10:00:00.000Z'])
  })

  it('deletes the series, rather than keep it with no date', () => {
    repo.deleteRecurringScope({ masterEventId: series, originalStartUtc: FIRST, scope: 'future' })
    expect(rows()).toEqual([])
    expect(repo.getEventById(series)).toBeNull()
  })

  it('still ends the series before a later date', () => {
    repo.deleteRecurringScope({ masterEventId: series, originalStartUtc: '2026-08-17T09:00:00.000Z', scope: 'future' })
    expect(rows()).toEqual([{ title: 'Standup', rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20260817T085959Z' }])
  })
})
