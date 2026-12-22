import { afterEach, describe, expect, it } from 'vitest'
import { closeDatabase, initDatabase } from '@main/db/database'
import { CalendarsRepo } from '@main/db/repos/calendars-repo'
import { EventsRepo } from '@main/db/repos/events-repo'

/** A view's read used to walk every event of its calendars, on each page turned. */
describe('reading a range', () => {
  afterEach(() => closeDatabase())

  it('finds single events and series together, those at one time in the order they were made', () => {
    closeDatabase()
    const db = initDatabase(':memory:')
    const calendarId = new CalendarsRepo(db).createCalendar({ name: 'Work', color: '#7c9cbf' }).id
    const other = new CalendarsRepo(db).createCalendar({ name: 'Home', color: '#7c9cbf' }).id
    const repo = new EventsRepo(db)
    const make = (title: string, day: string, rrule?: string, cal = calendarId) =>
      repo.createEvent({ calendarId: cal, title, dtStartUtc: `${day}T02:00:00.000Z`, dtEndUtc: `${day}T03:00:00.000Z`, rrule })
    make('Standup', '2026-12-14', 'FREQ=WEEKLY')
    make('Lecture', '2026-12-14')
    make('Choir', '2026-12-14', 'FREQ=WEEKLY')
    make('Dentist', '2026-12-16')
    make('Next week', '2026-12-22')
    make('Last week', '2026-12-08')
    make('Elsewhere', '2026-12-15', undefined, other)
    repo.deleteEvent(make('Deleted', '2026-12-15').id)
    const titles = repo.queryEventsByRange([calendarId], '2026-12-14T00:00:00.000Z', '2026-12-20T00:00:00.000Z').map((o) => o.title)
    expect(titles).toEqual(['Standup', 'Lecture', 'Choir', 'Dentist'])
  })
})
