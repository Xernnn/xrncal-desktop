import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const shown: string[] = []
vi.mock('electron', () => ({
  Notification: class {
    static isSupported = () => true
    constructor(private opts: { title: string; body: string }) {}
    on() {}
    close() {}
    show() {
      shown.push(`${this.opts.title}: ${this.opts.body}`)
    }
  },
  BrowserWindow: { getAllWindows: () => [] }
}))

const { createSqliteDriver } = await import('../src/main/db/sqlite-driver')
const { runMigrations, seedDefaultData } = await import('../src/main/db/database')
const { EventsRepo } = await import('../src/main/db/repos/events-repo')
const { ReminderScheduler } = await import('../src/main/notifications/reminder-scheduler')

const MIN = 60_000
const TICK = 30_000

/**
 * The reminder check runs every 30 seconds for as long as the app is in the
 * tray. It read every calendar for each, twice; now a reading is kept while
 * nothing in the database changes.
 */
describe('the reminder check at rest', () => {
  beforeEach(() => void (shown.length = 0))
  afterEach(() => void vi.restoreAllMocks())

  const computer = () => {
    const db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    return { db, events: new EventsRepo(db), scheduler: new ReminderScheduler(db, () => undefined) }
  }
  const at = (ms: number, minutes = 60) => ({
    calendarId: 'calendar-local-default',
    dtStartUtc: new Date(ms).toISOString(),
    dtEndUtc: new Date(ms + minutes * MIN).toISOString()
  })
  const noon = Date.parse('2026-10-05T12:00:00Z')

  it('reads the calendars once in ten minutes, and at once when they change', () => {
    const { events, scheduler } = computer()
    events.createEvent({ ...at(noon + 5 * 60 * MIN), title: 'Later', reminders: [{ minutesBefore: 10 }] })
    const reads = vi.spyOn(EventsRepo.prototype, 'queryEventsByRange')

    for (let t = noon; t < noon + 10 * MIN; t += TICK) scheduler.tick(t)
    expect(reads).toHaveBeenCalledTimes(1)
    scheduler.tick(noon + 10 * MIN)
    expect(reads).toHaveBeenCalledTimes(2)

    // Made two minutes before it rings, by hand or by a sync.
    events.createEvent({ ...at(noon + 22 * MIN), title: 'Just made', reminders: [{ minutesBefore: 10 }] })
    scheduler.tick(noon + 12 * MIN)
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatch(/^Just made/)

    // The clock set back by an hour.
    scheduler.tick(noon + 13 * MIN)
    reads.mockClear()
    scheduler.tick(noon - 47 * MIN)
    expect(reads).toHaveBeenCalledTimes(1)
  })

  it('rings the same, at the same tick, as one that reads every time', () => {
    let seed = 7
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n
    const [kept, fresh] = [computer(), computer()]
    const leads = [0, 5, 10, 60, 1440, 10_080]
    for (let i = 0; i < 60; i++) {
      const allDay = i % 8 === 0
      const start = allDay
        ? Date.UTC(2026, 9, 4 + random(9))
        : noon - 24 * 60 * MIN + random(3 * 24 * 60) * MIN
      const event = {
        ...at(start, allDay ? 24 * 60 - 1 : 15 + random(180)),
        title: `Event ${i}`,
        allDay,
        rrule: i % 5 === 0 ? ['FREQ=DAILY', 'FREQ=DAILY;COUNT=2', 'FREQ=WEEKLY;BYDAY=MO,TU,WE'][random(3)] : undefined,
        reminders: [{ minutesBefore: leads[random(leads.length)] }, { minutesBefore: random(200) }]
      }
      for (const c of [kept, fresh]) c.events.createEvent({ ...event, uid: `uid-${i}` }, { id: `evt-${i}` })
    }

    const rung = (c: typeof kept, t: number): string[] => {
      shown.length = 0
      c.scheduler.tick(t)
      return [...shown].sort()
    }
    const touch = fresh.db.prepare("UPDATE calendars SET updated_at = updated_at WHERE id = 'calendar-local-default'")
    let total = 0
    // A day, with the laptop asleep for the night.
    for (let t = noon; t < noon + 24 * 60 * MIN; t += t === noon + 8 * 60 * MIN ? 10 * 60 * MIN : 2 * TICK) {
      touch.run()
      const expected = rung(fresh, t)
      expect(rung(kept, t), new Date(t).toISOString()).toEqual(expected)
      expect(kept.scheduler.listActive().map((r) => r.key), new Date(t).toISOString()).toEqual(
        fresh.scheduler.listActive().map((r) => r.key)
      )
      total += expected.length
    }
    expect(total).toBeGreaterThan(20)
  }, 120_000)
})
