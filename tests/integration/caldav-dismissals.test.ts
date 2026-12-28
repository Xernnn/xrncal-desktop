import { beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { dismissalKey, dismissalStart } from '@shared/dismissal-sync'
import { RADICALE_PASSWORD_9, RADICALE_USER_9 } from './radicale-server'

/** Reminders dismissed on one of two computers, through a real Radicale (`npm run test:caldav`). */
vi.mock('electron', async () => {
  const stub = await vi.importActual<Record<string, unknown>>('../stubs/electron')
  return {
    ...stub,
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (text: string) => Buffer.from(`enc:${text}`, 'utf8'),
      decryptString: (data: Buffer) => data.toString('utf8').slice(4)
    }
  }
})

const { createSqliteDriver } = await import('../../src/main/db/sqlite-driver')
const { runMigrations, seedDefaultData } = await import('../../src/main/db/database')
const { AccountsRepo } = await import('../../src/main/db/repos/accounts-repo')
const { EventsRepo } = await import('../../src/main/db/repos/events-repo')
const { SettingsRepo } = await import('../../src/main/db/repos/settings-repo')
const { SecureStore } = await import('../../src/main/secure-store')
const { CalDavSyncEngine } = await import('../../src/main/sync/caldav-sync-engine')
const { SharedTemplates } = await import('../../src/main/shared-templates')
const { sharedDismissals } = await import('../../src/main/shared-dismissals')
const { ReminderScheduler } = await import('../../src/main/notifications/reminder-scheduler')
const { parseEventTemplates } = await import('../../src/shared/event-templates')

// No slash at the end, as an address is typed.
const HOME = `${inject('radicaleUrl')}${RADICALE_USER_9}`
const authorization = `Basic ${Buffer.from(`${RADICALE_USER_9}:${RADICALE_PASSWORD_9}`).toString('base64')}`
const MIN = 60_000

function computer() {
  const db = createSqliteDriver(':memory:')
  runMigrations(db)
  seedDefaultData(db)
  new AccountsRepo(db).upsert({ id: 'acc_caldav_ivy', type: 'caldav', name: 'Radicale', email: 'ivy@example.org' })
  new SecureStore(db).storeToken('acc_caldav_ivy', { url: HOME, username: RADICALE_USER_9, password: RADICALE_PASSWORD_9 })
  const engine = new CalDavSyncEngine(db)
  return {
    db,
    events: new EventsRepo(db),
    dismissals: sharedDismissals(db),
    templates: new SharedTemplates(db),
    reminders: new ReminderScheduler(db, () => {}),
    sync: async () => expect((await engine.syncAll()).accountErrors).toEqual({})
  }
}

describe('reminders dismissed on two computers', () => {
  beforeAll(async () => {
    const res = await fetch(`${HOME}/work/`, { method: 'MKCALENDAR', headers: { Authorization: authorization } })
    expect(res.status).toBe(201)
  })

  it('are dismissed on both, a date of a series, an all-day event and any UID included', async () => {
    const [one, two] = [computer(), computer()]
    one.templates.save({ title: 'Lunch', allDay: false, minutes: 45, days: 1 })
    await one.sync()
    const soon = Math.ceil(Date.now() / MIN) * MIN + 5 * MIN
    const day = new Date()
    const today = new Date(Date.UTC(day.getFullYear(), day.getMonth(), day.getDate())).toISOString().slice(0, 10)
    const timed = {
      calendarId: `${HOME}/work/`,
      dtStartUtc: new Date(soon).toISOString(),
      dtEndUtc: new Date(soon + 60 * MIN).toISOString(),
      reminders: [{ minutesBefore: 10 }]
    }
    one.events.createEvent({ ...timed, title: 'Họp', uid: 'họp <1> | A&B' })
    one.events.createEvent({ ...timed, title: 'Standup', uid: 'standup', rrule: 'FREQ=DAILY' })
    one.events.createEvent({ ...timed, title: 'Stays', uid: 'stays' })
    await one.sync()
    await two.sync()

    for (const c of [one, two]) c.reminders.tick()
    const cards = (c: typeof one): string[] => c.reminders.listActive().map((r) => r.occurrence.title).sort()
    expect(cards(two)).toEqual(['Họp', 'Standup', 'Stays'])
    for (const r of one.reminders.listActive()) if (r.occurrence.title !== 'Stays') one.reminders.dismiss(r.key)
    one.dismissals.dismiss('trip', dismissalStart(`${today}T00:00:00.000Z`, true), Date.now())
    // Sent by itself, without a sync.
    await vi.waitFor(async () => {
      await two.dismissals.refresh()
      expect(two.dismissals.times().size).toBe(3)
    }, 20_000)
    expect(two.dismissals.times()).toEqual(one.dismissals.times())
    expect([...two.dismissals.times().keys()]).toContain(dismissalKey({ uid: 'trip', start: today.replace(/-/g, '') }))
    two.reminders.tick()
    expect(cards(two)).toEqual(['Stays'])

    // It outlives the templates' own writes, and those outlive it; a third computer has both from its first sync.
    two.templates.save({ title: 'Swim', allDay: false, minutes: 60, days: 1 })
    await two.sync()
    const three = computer()
    await three.sync()
    expect(three.dismissals.times()).toEqual(one.dismissals.times())
    const titles = parseEventTemplates(new SettingsRepo(three.db).getSetting('eventTemplates')).map((t) => t.title)
    expect(titles.sort()).toEqual(['Lunch', 'Swim'])
    three.reminders.tick()
    expect(cards(three)).toEqual(['Stays'])
  })

  it('are written once, and again only when there is another', async () => {
    const one = computer()
    one.dismissals.dismiss('gym', String(Date.now()), Date.now())
    await one.dismissals.refresh()
    await one.sync()
    const fetched = vi.spyOn(globalThis, 'fetch')
    await one.sync()
    await one.dismissals.refresh()
    expect(fetched.mock.calls.map(([, init]) => init?.method)).not.toContain('PROPPATCH')
    fetched.mockRestore()
  })
})
