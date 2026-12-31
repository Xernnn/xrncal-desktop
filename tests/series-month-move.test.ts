import { beforeEach, describe, expect, it } from 'vitest'
import { createSqliteDriver, type ISqliteDatabase } from '../src/main/db/sqlite-driver'
import { runMigrations, seedDefaultData } from '../src/main/db/database'
import { CalendarsRepo } from '../src/main/db/repos/calendars-repo'
import { EventsRepo } from '../src/main/db/repos/events-repo'
import { seriesWideUpdate } from '../src/shared/series-update'

/**
 * "All events" for a monthly or yearly series dropped over a month's end: the
 * 28th of December put on 2 January. The first date went as many days on, and
 * months differ in length: from 28 June five days on is 3 July, so the series
 * went on with the 3rd, a day off the date it was dropped on.
 */
describe('a monthly or yearly series moved over a month\'s end', () => {
  let db: ISqliteDatabase
  let repo: EventsRepo
  let cal: string

  beforeEach(() => {
    db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    repo = new EventsRepo(db)
    cal = new CalendarsRepo(db).createCalendar({ name: 'Home', color: '#8b5cf6' }).id
  })

  const allDay = (day: string) => ({ dtStartUtc: `${day}T00:00:00.000Z`, dtEndUtc: `${day}T23:59:59.999Z` })
  const series = (first: string, rrule: string): string =>
    repo.createEvent({ calendarId: cal, title: 'Rent', ...allDay(first), allDay: true, rrule }).id
  const move = (id: string, from: string, to: string, more: object = {}): void => {
    const originalStartUtc = `${from}T00:00:00.000Z`
    repo.updateRecurringScope({
      masterEventId: id,
      originalStartUtc,
      scope: 'all',
      updateInput: seriesWideUpdate({ ...allDay(to), ...more }, originalStartUtc, repo.getEventById(id)!)
    })
  }
  const days = (from: string, to: string): string[] =>
    repo.queryEventsByRange([cal], `${from}T00:00:00.000Z`, `${to}T23:59:59.999Z`).map((o) => o.startUtc.slice(0, 10))

  it.each(['FREQ=MONTHLY', 'FREQ=MONTHLY;BYMONTHDAY=28'])('goes on with the day it was put on (%s)', (rrule) => {
    const id = series('2026-06-28', rrule)
    move(id, '2026-12-28', '2027-01-02')
    expect(days('2026-06-01', '2026-09-30')).toEqual(['2026-07-02', '2026-08-02', '2026-09-02'])
    expect(days('2026-12-20', '2027-03-31')).toEqual(['2027-01-02', '2027-02-02', '2027-03-02'])
  })

  it('goes back over one too, and to a day not every month has', () => {
    const id = series('2026-07-02', 'FREQ=MONTHLY')
    move(id, '2027-01-02', '2026-12-31')
    expect(days('2026-05-01', '2026-12-31')).toEqual(['2026-07-31', '2026-08-31', '2026-10-31', '2026-12-31'])
  })

  it('takes its deleted and changed dates to theirs, however long the month', () => {
    const id = series('2026-06-28', 'FREQ=MONTHLY')
    const at = (day: string) => `${day}T00:00:00.000Z`
    repo.deleteRecurringScope({ masterEventId: id, originalStartUtc: at('2026-09-28'), scope: 'this' })
    repo.deleteRecurringScope({ masterEventId: id, originalStartUtc: at('2027-02-28'), scope: 'this' })
    repo.updateRecurringScope({ masterEventId: id, originalStartUtc: at('2026-10-28'), scope: 'this', updateInput: { title: 'Rent and gas' } })
    move(id, '2026-12-28', '2027-01-02')
    expect(days('2026-09-10', '2027-04-30')).toEqual(['2026-11-02', '2026-12-02', '2027-01-02', '2027-02-02', '2027-04-02'])
    expect(repo.queryEventsByRange([cal], at('2026-11-01'), at('2026-11-05')).map((o) => o.title)).toEqual(['Rent and gas'])
  })

  it('keeps its last date and gains none', () => {
    const id = series('2026-06-28', 'FREQ=MONTHLY;UNTIL=20270328')
    move(id, '2026-12-28', '2027-01-02')
    expect(days('2026-06-01', '2028-01-01').slice(-2)).toEqual(['2027-03-02', '2027-04-02'])
    // April had no 31st, so May has no 1st.
    const other = series('2026-01-31', 'FREQ=MONTHLY;UNTIL=20260430')
    move(other, '2026-03-31', '2026-04-01')
    expect(days('2026-01-01', '2026-05-31')).toEqual(['2026-02-01', '2026-03-01', '2026-04-01'])
  })

  it('a yearly date over New Year, or in a leap year, is that date every year', () => {
    const id = series('2020-12-28', 'FREQ=YEARLY')
    repo.deleteRecurringScope({ masterEventId: id, originalStartUtc: '2025-12-28T00:00:00.000Z', scope: 'this' })
    move(id, '2026-12-28', '2027-01-02')
    expect(days('2020-01-01', '2028-06-01')).toEqual([
      '2021-01-02', '2022-01-02', '2023-01-02', '2024-01-02', '2025-01-02', '2027-01-02', '2028-01-02'
    ])
    const leap = series('2023-02-28', 'FREQ=YEARLY')
    move(leap, '2024-02-28', '2024-03-01')
    expect(days('2023-02-01', '2026-04-01').filter((d) => d.includes('-03-'))).toEqual(['2023-03-01', '2024-03-01', '2025-03-01', '2026-03-01'])
  })

  it('every third month keeps to its months, and its deleted date goes with them', () => {
    const id = series('2026-06-28', 'FREQ=MONTHLY;INTERVAL=3')
    repo.deleteRecurringScope({ masterEventId: id, originalStartUtc: '2026-09-28T00:00:00.000Z', scope: 'this' })
    move(id, '2026-12-28', '2027-01-02')
    expect(days('2026-06-01', '2027-07-31')).toEqual(['2026-07-02', '2027-01-02', '2027-04-02', '2027-07-02'])
  })

  // As on the phone. The rule stayed on its Tuesdays: nothing moved but the first date, which was lost.
  it('"the second Tuesday" dropped on another day is the nth of that weekday', () => {
    const id = series('2026-10-13', 'FREQ=MONTHLY;BYDAY=2TU')
    repo.deleteRecurringScope({ masterEventId: id, originalStartUtc: '2026-11-10T00:00:00.000Z', scope: 'this' })
    // Monday the 7th is December's first; from 13 October a day back is the second.
    move(id, '2026-12-08', '2026-12-07')
    expect(repo.getEventById(id)!.event.rrule).toBe('FREQ=MONTHLY;BYDAY=1MO')
    expect(days('2026-09-01', '2027-02-28')).toEqual(['2026-10-05', '2026-12-07', '2027-01-04', '2027-02-01'])
  })

  it('"the last Friday" moved over the month\'s end is the first of its weekday', () => {
    const id = series('2026-06-26', 'FREQ=MONTHLY;BYDAY=-1FR')
    move(id, '2026-12-25', '2027-01-02')
    expect(days('2026-06-01', '2027-03-31').slice(0, 2)).toEqual(['2026-07-04', '2026-08-01'])
    expect(days('2027-01-01', '2027-03-31')).toEqual(['2027-01-02', '2027-02-06', '2027-03-06'])
  })

  it('moves as before within a month, and from a date moved on its own', () => {
    const id = series('2026-06-10', 'FREQ=MONTHLY')
    move(id, '2026-12-10', '2026-12-12')
    expect(days('2026-06-01', '2026-08-31')).toEqual(['2026-06-12', '2026-07-12', '2026-08-12'])
    repo.updateRecurringScope({
      masterEventId: id, originalStartUtc: '2026-09-12T00:00:00.000Z', scope: 'this', updateInput: allDay('2026-09-14')
    })
    move(id, '2026-09-12', '2026-09-15')
    expect(days('2026-06-01', '2026-08-31')).toEqual(['2026-06-13', '2026-07-13', '2026-08-13'])
  })
})
