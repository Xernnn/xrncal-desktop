import { describe, it, expect, vi } from 'vitest'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

/**
 * A reminder's notification opens the window when it is clicked - but only
 * while its Notification object lives: Electron drops the click handler with
 * an object the garbage collector took, and the scheduler kept none. A
 * reminder clicked a while after it rang, once the main process had collected
 * it, opened nothing. Each one is now kept until it is clicked or closed.
 */

setFlagsFromString('--expose-gc')
const collectGarbage = runInNewContext('gc') as () => void

const made: WeakRef<object>[] = []

vi.mock('electron', () => ({
  Notification: class {
    static isSupported = () => true
    constructor() {
      made.push(new WeakRef(this))
    }
    on() {}
    show() {}
  },
  BrowserWindow: { getAllWindows: () => [] }
}))

const { createSqliteDriver } = await import('../src/main/db/sqlite-driver')
const { runMigrations, seedDefaultData } = await import('../src/main/db/database')
const { EventsRepo } = await import('../src/main/db/repos/events-repo')
const { ReminderScheduler } = await import('../src/main/notifications/reminder-scheduler')

describe("a reminder's notification", () => {
  it('lives until it is clicked or closed, so its click still opens the window', async () => {
    const db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    new EventsRepo(db).createEvent({
      calendarId: 'calendar-local-default',
      title: 'Dentist',
      dtStartUtc: '2026-04-01T09:00:00.000Z',
      dtEndUtc: '2026-04-01T10:00:00.000Z',
      reminders: [{ minutesBefore: 10 }]
    })
    const scheduler = new ReminderScheduler(db, () => {})
    scheduler.tick(Date.parse('2026-04-01T08:50:00Z'))
    expect(made).toHaveLength(1)

    await new Promise((resolve) => setTimeout(resolve, 0))
    collectGarbage()
    expect(made[0].deref() !== undefined).toBe(true)
  })
})
