import { describe, it, expect, beforeEach, vi } from 'vitest'

/** The dates every walk of a rule made. */
const made = vi.hoisted(() => ({ dates: 0 }))
vi.mock('../src/shared/bounded-rrule', async (original) => {
  const real = await original<typeof import('../src/shared/bounded-rrule')>()
  return {
    ...real,
    boundedBetween: (...args: Parameters<typeof real.boundedBetween>) => {
      const dates = real.boundedBetween(...args)
      made.dates += dates.length
      return dates
    }
  }
})

import { createSqliteDriver, type ISqliteDatabase } from '../src/main/db/sqlite-driver'
import { runMigrations, seedDefaultData } from '../src/main/db/database'
import { EventsRepo } from '../src/main/db/repos/events-repo'
import { expandOccurrences } from '../src/shared/expand-occurrences'

/**
 * Whether a series that ends with a COUNT is over is found by walking it. That
 * walk went on for two centuries with no allowance: a 200-byte event with
 * FREQ=DAILY;COUNT=99999 cost three seconds of the main process.
 */
describe('finding where counted series end', () => {
  let db: ISqliteDatabase
  let repo: EventsRepo

  beforeEach(() => {
    db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    repo = new EventsRepo(db)
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO calendars (id, account_id, name, color, is_visible, is_read_only, is_default, created_at, updated_at)
       VALUES ('cal', 'account-local-primary', 'cal', '#000', 1, 0, 0, ?, ?)`
    ).run(now, now)
  })

  const series = (start: string, rrule: string) =>
    repo.createEvent({
      calendarId: 'cal',
      title: rrule,
      dtStartUtc: `${start}T09:00:00.000Z`,
      dtEndUtc: `${start}T10:00:00.000Z`,
      tzid: 'Asia/Ho_Chi_Minh',
      rrule
    })
  const week = (monday: string) => {
    const from = Date.parse(`${monday}T00:00:00.000Z`)
    return [new Date(from).toISOString(), new Date(from + 7 * 86_400_000 - 1).toISOString()] as const
  }
  const shown = (monday: string) => repo.queryEventsByRange(['cal'], ...week(monday)).map((o) => o.id)

  it('walks them no further than the view needs, and once', () => {
    for (let i = 0; i < 3; i++) series('2020-01-01', 'FREQ=DAILY;COUNT=99999')
    made.dates = 0
    expect(shown('2026-10-05')).toHaveLength(21)
    // Seven years of days and one ahead for each, not two hundred.
    expect(made.dates).toBeLessThan(3 * 366 * 8 + 100)
    made.dates = 0
    expect(shown('2026-10-12')).toHaveLength(21)
    expect(made.dates).toBeLessThan(100)
  }, 60_000)

  it('spends one allowance on all of a calendar, and still shows every date', () => {
    const all = Array.from({ length: 24 }, (_, hour) => hour).join(',')
    for (let i = 0; i < 4; i++) series('2020-01-01', `FREQ=DAILY;BYHOUR=${all};COUNT=80000`)
    made.dates = 0
    // The hour that ends as the week begins touches it.
    expect(shown('2026-10-05')).toHaveLength(4 * (7 * 24 + 1))
    expect(made.dates).toBeLessThan(25_000)
  }, 60_000)

  it('shows the same dates as each series on its own, however the view moves', () => {
    const all = [
      series('2025-01-06', 'FREQ=WEEKLY;COUNT=10'),
      series('2025-01-08', 'FREQ=WEEKLY;COUNT=92'),
      series('2025-01-07', 'FREQ=WEEKLY;BYDAY=TU,TH;COUNT=300'),
      series('2024-02-29', 'FREQ=YEARLY;COUNT=3'),
      series('2026-10-06', 'FREQ=DAILY;COUNT=2'),
      series('2031-01-01', 'FREQ=DAILY;COUNT=5')
    ]
    for (const monday of ['2026-10-05', '2026-10-12', '2025-03-10', '2027-11-22', '2027-11-29', '2032-02-23', '2030-12-30', '2026-10-05']) {
      const expected = all.flatMap((event) => expandOccurrences(event, [], ...week(monday))).map((o) => o.id)
      expect(shown(monday).sort(), monday).toEqual(expected.sort())
    }
  })
})
