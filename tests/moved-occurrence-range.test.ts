import { describe, it, expect, beforeEach } from 'vitest'
import { createSqliteDriver, type ISqliteDatabase } from '../src/main/db/sqlite-driver'
import { runMigrations, seedDefaultData } from '../src/main/db/database'
import { CalendarsRepo } from '../src/main/db/repos/calendars-repo'
import { EventsRepo } from '../src/main/db/repos/events-repo'
import { ReminderScheduler } from '../src/main/notifications/reminder-scheduler'

/**
 * One date of a weekly series moved to another day. A view finds a series'
 * dates by expanding its rule over the range asked for, so a date moved out of
 * that range - Monday's meeting moved to Wednesday, seen in Wednesday's Day
 * view, or Friday's moved to the next Monday, seen in that week - showed in
 * neither place: not on its old day, where it no longer is, and not on its
 * new one, whose range does not hold the date it came from.
 */
describe('a date of a series moved away from its own day', () => {
  let db: ISqliteDatabase
  let repo: EventsRepo
  let cal: string
  let series: string

  beforeEach(() => {
    db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    repo = new EventsRepo(db)
    cal = new CalendarsRepo(db).createCalendar({ name: 'Work', color: '#8b5cf6' }).id
    // Every Monday and Friday, 10:00-11:00 Sydney (23:00-00:00 UTC the day before).
    series = repo.createEvent({
      calendarId: cal,
      title: 'Planning',
      dtStartUtc: '2026-11-29T23:00:00.000Z',
      dtEndUtc: '2026-11-30T00:00:00.000Z',
      tzid: 'Australia/Sydney',
      rrule: 'FREQ=WEEKLY;BYDAY=MO,FR'
    }).id
  })

  const titlesIn = (startUtc: string, endUtc: string): string[] =>
    repo.queryEventsByRange([cal], startUtc, endUtc).map((o) => `${o.title} ${o.startUtc}`)

  it("shows Monday's date moved to Wednesday in Wednesday's Day view", () => {
    // Monday 7 December moved to Wednesday 9 December, 14:00 Sydney.
    repo.updateRecurringScope({
      masterEventId: series,
      originalStartUtc: '2026-12-06T23:00:00.000Z',
      scope: 'this',
      updateInput: { dtStartUtc: '2026-12-09T03:00:00.000Z', dtEndUtc: '2026-12-09T04:00:00.000Z' }
    })
    // Wednesday 9 December in Sydney.
    expect(titlesIn('2026-12-08T13:00:00.000Z', '2026-12-09T12:59:59.999Z')).toEqual([
      'Planning 2026-12-09T03:00:00.000Z'
    ])
    // Monday 7 December no longer has it.
    expect(titlesIn('2026-12-06T13:00:00.000Z', '2026-12-07T12:59:59.999Z')).toEqual([])
  })

  it("shows Friday's date moved to the next Monday in that week, and not in its own", () => {
    // Friday 11 December moved to Monday 14 December, 15:00 Sydney.
    repo.updateRecurringScope({
      masterEventId: series,
      originalStartUtc: '2026-12-10T23:00:00.000Z',
      scope: 'this',
      updateInput: { dtStartUtc: '2026-12-14T04:00:00.000Z', dtEndUtc: '2026-12-14T05:00:00.000Z' }
    })
    // The week of 14 December (Monday to Sunday, Sydney): Monday's own date and the moved one.
    expect(titlesIn('2026-12-13T13:00:00.000Z', '2026-12-20T12:59:59.999Z')).toEqual([
      'Planning 2026-12-13T23:00:00.000Z',
      'Planning 2026-12-14T04:00:00.000Z',
      'Planning 2026-12-17T23:00:00.000Z'
    ])
    // The week of 7 December keeps Monday 7th and loses Friday 11th.
    expect(titlesIn('2026-12-06T13:00:00.000Z', '2026-12-13T12:59:59.999Z')).toEqual([
      'Planning 2026-12-06T23:00:00.000Z'
    ])
  })

  it('shows it once in a range that holds both the date it came from and the one it went to', () => {
    repo.updateRecurringScope({
      masterEventId: series,
      originalStartUtc: '2026-12-06T23:00:00.000Z',
      scope: 'this',
      updateInput: { dtStartUtc: '2026-12-09T03:00:00.000Z', dtEndUtc: '2026-12-09T04:00:00.000Z' }
    })
    const week = repo.queryEventsByRange([cal], '2026-12-06T13:00:00.000Z', '2026-12-13T12:59:59.999Z')
    expect(week.filter((o) => o.originalStartUtc === '2026-12-06T23:00:00.000Z')).toHaveLength(1)
  })

  it('leaves out a moved date the series no longer has: deleted, or past its end', () => {
    repo.updateRecurringScope({
      masterEventId: series,
      originalStartUtc: '2026-12-06T23:00:00.000Z',
      scope: 'this',
      updateInput: { dtStartUtc: '2026-12-09T03:00:00.000Z', dtEndUtc: '2026-12-09T04:00:00.000Z' }
    })
    const wednesday = (): string[] => titlesIn('2026-12-08T13:00:00.000Z', '2026-12-09T12:59:59.999Z')

    // Its original date taken out of the series as an EXDATE (another client's delete).
    repo.updateEvent(series, { exdate: '2026-12-06T23:00:00.000Z' })
    expect(wednesday()).toEqual([])

    // The series ended before it.
    repo.updateEvent(series, { exdate: '', rrule: 'FREQ=WEEKLY;BYDAY=MO,FR;UNTIL=20261205T000000Z' })
    expect(wednesday()).toEqual([])
  })

  it('rings its reminder at its new time, days after the date it came from', () => {
    repo.updateEvent(series, { reminders: [{ minutesBefore: 10 }] })
    // Monday 30 November moved to Thursday 3 December, 10:00 Sydney.
    repo.updateRecurringScope({
      masterEventId: series,
      originalStartUtc: '2026-11-29T23:00:00.000Z',
      scope: 'this',
      updateInput: { dtStartUtc: '2026-12-02T23:00:00.000Z', dtEndUtc: '2026-12-03T00:00:00.000Z' }
    })
    const scheduler = new ReminderScheduler(db, () => {})
    // 09:52 Sydney on Thursday: eight minutes before, inside the ten.
    scheduler.tick(Date.parse('2026-12-02T22:52:00.000Z'))
    expect(scheduler.listActive().map((r) => r.occurrence.startUtc)).toEqual(['2026-12-02T23:00:00.000Z'])
  })
})
