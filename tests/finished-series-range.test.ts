import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * Every view, and the reminder check every 30 seconds, loads every series
 * that started before the range and walks its rule - including the many that
 * ended years ago. About half a millisecond each: a calendar's history of a
 * few hundred series cost tens of milliseconds of the main process on every
 * query, for dates that were never there. A series whose last date (by its
 * UNTIL, or its COUNT walked once) ends before the range is now passed over
 * without a walk, unless one of its dates was moved into reach.
 */

const expand = vi.hoisted(() => ({ calls: [] as string[] }))

vi.mock('../src/shared/expand-occurrences', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/expand-occurrences')>()
  return {
    ...actual,
    expandOccurrences: (...args: Parameters<typeof actual.expandOccurrences>) => {
      expand.calls.push(args[0].title)
      return actual.expandOccurrences(...args)
    }
  }
})

const { createSqliteDriver } = await import('../src/main/db/sqlite-driver')
const { runMigrations, seedDefaultData } = await import('../src/main/db/database')
const { CalendarsRepo } = await import('../src/main/db/repos/calendars-repo')
const { EventsRepo } = await import('../src/main/db/repos/events-repo')

describe('a range query and the series that ended before it', () => {
  let repo: InstanceType<typeof EventsRepo>
  let cal: string

  beforeEach(() => {
    const db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    repo = new EventsRepo(db)
    cal = new CalendarsRepo(db).createCalendar({ name: 'History', color: '#8b5cf6' }).id
    expand.calls.length = 0
  })

  const series = (title: string, rrule: string, start = '2024-03-04T23:00:00.000Z', allDay = false): string =>
    repo.createEvent({
      calendarId: cal,
      title,
      dtStartUtc: start,
      dtEndUtc: allDay ? `${start.slice(0, 10)}T23:59:59.999Z` : new Date(Date.parse(start) + 3_600_000).toISOString(),
      tzid: allDay ? 'UTC' : 'Australia/Sydney',
      allDay,
      rrule
    }).id

  const week = (): string[] =>
    repo.queryEventsByRange([cal], '2026-11-29T13:00:00.000Z', '2026-12-06T12:59:59.999Z').map((o) => o.title)

  it('does not walk a series that ended with an UNTIL years ago', () => {
    series('Term 1 2024', 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20240601T000000Z')
    series('Term 2 2024', 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20240901')
    series('Running on', 'FREQ=WEEKLY;BYDAY=TU')
    expect(week()).toEqual(['Running on'])
    expect(expand.calls).toEqual(['Running on'])
  })

  it('does not walk a series that ended with a COUNT, once its end is known', () => {
    series('Course', 'FREQ=WEEKLY;COUNT=10')
    week()
    expand.calls.length = 0
    expect(week()).toEqual([])
    expect(week()).toEqual([])
    expect(expand.calls).toEqual([])
  })

  it('still shows a date of a finished series moved into the range', () => {
    const id = series('Term 1 2024', 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20240601T000000Z')
    // Its last Tuesday, 28 May 2024 (10:00 Sydney, UTC+10 then), moved on to 1 December 2026.
    repo.updateRecurringScope({
      masterEventId: id,
      originalStartUtc: '2024-05-28T00:00:00.000Z',
      scope: 'this',
      updateInput: { dtStartUtc: '2026-11-30T23:00:00.000Z', dtEndUtc: '2026-12-01T00:00:00.000Z' }
    })
    expect(week()).toEqual(['Term 1 2024'])
  })

  it('shows the last dates of a series that ends inside the range, of every kind of UNTIL', () => {
    // Tuesday 1 December 2026, 10:00 Sydney, is the last date of each.
    series('UTC end', 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20261130T230000Z')
    series('Floating end', 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20261201T100000')
    series('Date end', 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20261201')
    series('All-day end', 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20261201', '2024-03-05T00:00:00.000Z', true)
    series('Counted', 'FREQ=WEEKLY;COUNT=144')
    expect(week().sort()).toEqual(['All-day end', 'Counted', 'Date end', 'Floating end', 'UTC end'])
  })

  it('walks a counted series again once it is changed', () => {
    const id = series('Course', 'FREQ=WEEKLY;COUNT=10')
    expect(week()).toEqual([])
    repo.updateEvent(id, { rrule: 'FREQ=WEEKLY;COUNT=200' })
    expect(week()).toEqual(['Course'])
  })
})
