import { beforeAll, describe, expect, inject, it, vi } from 'vitest'
import type { EventTemplate } from '@shared/event-templates'
import { RADICALE_PASSWORD_8, RADICALE_USER_8 } from './radicale-server'

/** Event templates between two computers through a real Radicale (`npm run test:caldav`). */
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
const { SettingsRepo } = await import('../../src/main/db/repos/settings-repo')
const { SecureStore } = await import('../../src/main/secure-store')
const { CalDavSyncEngine } = await import('../../src/main/sync/caldav-sync-engine')
const { SharedTemplates } = await import('../../src/main/shared-templates')
const { parseEventTemplates } = await import('../../src/shared/event-templates')

// No slash at the end, as an address is typed.
const HOME = `${inject('radicaleUrl')}${RADICALE_USER_8}`
const authorization = `Basic ${Buffer.from(`${RADICALE_USER_8}:${RADICALE_PASSWORD_8}`).toString('base64')}`

function computer() {
  const db = createSqliteDriver(':memory:')
  runMigrations(db)
  seedDefaultData(db)
  new AccountsRepo(db).upsert({ id: 'acc_caldav_hana', type: 'caldav', name: 'Radicale', email: 'hana@example.org' })
  new SecureStore(db).storeToken('acc_caldav_hana', { url: HOME, username: RADICALE_USER_8, password: RADICALE_PASSWORD_8 })
  const engine = new CalDavSyncEngine(db)
  const templates = new SharedTemplates(db)
  return {
    templates,
    sync: async () => expect((await engine.syncAll()).accountErrors).toEqual({}),
    list: () => parseEventTemplates(new SettingsRepo(db).getSetting('eventTemplates'))
  }
}

const lunch: EventTemplate = {
  title: 'Ăn trưa <A&B>',
  allDay: false,
  minutes: 45,
  days: 1,
  startTime: '12:15',
  calendarId: `${HOME}/work/`,
  color: '#0b8043',
  location: 'Quán 5',
  reminders: [{ minutesBefore: 10 }]
}

describe('event templates on two computers', () => {
  beforeAll(async () => {
    const res = await fetch(`${HOME}/work/`, { method: 'MKCALENDAR', headers: { Authorization: authorization } })
    expect(res.status).toBe(201)
  })

  it('are the same on both, saved and deleted', async () => {
    const [one, two] = [computer(), computer()]
    one.templates.save(lunch)
    await one.sync()
    await two.sync()
    expect(two.list()).toEqual([lunch])

    two.templates.save({ ...lunch, title: 'Swim' })
    one.templates.save({ ...lunch, title: 'Read' })
    await two.sync()
    await one.sync()
    await two.sync()
    expect(one.list().map((t) => t.title).sort()).toEqual(['Read', 'Swim', lunch.title].sort())
    expect(two.list()).toEqual(one.list())

    two.templates.remove(lunch.title)
    await two.sync()
    await one.sync()
    expect(one.list().map((t) => t.title).sort()).toEqual(['Read', 'Swim'])
  })

  it('are written once, and again only when they change', async () => {
    const one = computer()
    await one.sync()
    one.templates.save(lunch)
    await one.sync()
    const fetched = vi.spyOn(globalThis, 'fetch')
    await one.sync()
    await one.sync()
    expect(fetched.mock.calls.map(([, init]) => init?.method)).not.toContain('PROPPATCH')
    fetched.mockRestore()
  })
})
