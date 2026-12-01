import { describe, it, expect, inject, beforeAll, vi } from 'vitest'
import { RADICALE_PASSWORD_5, RADICALE_USER_5 } from './radicale-server'
import type { SyncResult } from '../../src/shared/event-model'

/**
 * Sync now pressed while a background sync is running, against a real
 * Radicale (`npm run test:caldav`). It got "Sync already in progress" back as
 * a failure and synced nothing; it now waits for that round and runs its
 * own, so what reached the server meanwhile is here once it answers.
 */

const handlers = new Map<string, (...args: unknown[]) => unknown>()

vi.mock('electron', async () => {
  const stub = await vi.importActual<Record<string, unknown>>('../stubs/electron')
  return {
    ...stub,
    // A keyring that works: the connect handler refuses to store a password without one.
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (text: string) => Buffer.from(`enc:${text}`, 'utf8'),
      decryptString: (data: Buffer) => data.toString('utf8').slice(4)
    },
    ipcMain: {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn),
      on: () => undefined,
      removeHandler: () => undefined
    }
  }
})

const { initDatabase } = await import('../../src/main/db/database')
const { AccountsRepo } = await import('../../src/main/db/repos/accounts-repo')
const { SecureStore } = await import('../../src/main/secure-store')
const { CalDavSyncEngine } = await import('../../src/main/sync/caldav-sync-engine')
const { SyncWorker } = await import('../../src/main/sync/sync-worker')
const { registerAuthSyncIpcHandlers, getSyncWorker } = await import('../../src/main/ipc/auth-sync-ipc')
const { IPC_CHANNELS } = await import('../../src/shared/ipc-contract')

// No poll loop: the background rounds here are started by the test.
vi.spyOn(SyncWorker.prototype, 'start').mockImplementation(() => undefined)

const base = inject('radicaleUrl')
const authorization = `Basic ${Buffer.from(`${RADICALE_USER_5}:${RADICALE_PASSWORD_5}`).toString('base64')}`
const HOME = `${base}${RADICALE_USER_5}/`
const PERSONAL = `${HOME}personal/`

function dav(method: string, url: string, body?: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { method, body, headers: { Authorization: authorization, ...headers } })
}

const vevent = (uid: string, summary: string, start: string): string =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//another client//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20261101T000000Z',
    `DTSTART:${start}`,
    `DTEND:${start.replace(/T(\d\d)/, (_m, h: string) => `T${String(Number(h) + 1).padStart(2, '0')}`)}`,
    `SUMMARY:${summary}`,
    'END:VEVENT',
    'END:VCALENDAR',
    ''
  ].join('\r\n')

async function putEvent(uid: string, summary: string, start: string): Promise<void> {
  const res = await dav('PUT', `${PERSONAL}${uid}.ics`, vevent(uid, summary, start), {
    'Content-Type': 'text/calendar; charset=utf-8'
  })
  expect(res.status).toBe(201)
}

const pressSyncNow = () => handlers.get(IPC_CHANNELS.SYNC.TRIGGER_NOW)!({}) as Promise<SyncResult>

describe('Sync now during a background sync, against Radicale', () => {
  const db = initDatabase(':memory:')
  const caldav = vi.spyOn(CalDavSyncEngine.prototype, 'syncAll')
  let accountId = ''
  const worker = () => getSyncWorker()!
  const titles = () =>
    db
      .prepare('SELECT title FROM events WHERE calendar_id = ? AND is_deleted = 0 ORDER BY title')
      .all<{ title: string }>(PERSONAL)
      .map((e) => e.title)

  beforeAll(async () => {
    const made = await dav(
      'MKCALENDAR',
      PERSONAL,
      `<?xml version="1.0" encoding="utf-8"?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:set><D:prop>
    <D:displayname>Personal</D:displayname>
    <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
  </D:prop></D:set>
</C:mkcalendar>`,
      { 'Content-Type': 'application/xml; charset=utf-8' }
    )
    expect(made.status).toBe(201)
    await putEvent('standup', 'Standup', '20261203T020000Z')

    registerAuthSyncIpcHandlers()
    const connect = handlers.get(IPC_CHANNELS.AUTH.CONNECT_CALDAV)!
    const result = (await connect({}, {
      provider: 'generic',
      serverUrl: base,
      username: RADICALE_USER_5,
      password: RADICALE_PASSWORD_5
    })) as { success: boolean; message?: string; account?: { id: string } }
    expect(result.message).toBeUndefined()
    accountId = result.account!.id
    // Connecting starts a background round.
    while (worker().getStatus().isSyncing) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(titles()).toEqual(['Standup'])
  })

  it('waits for the round running, then syncs again and reports that', async () => {
    caldav.mockClear()
    const poll = worker().triggerSync()
    expect(worker().getStatus().isSyncing).toBe(true)
    // Made on the phone while the poll is under way.
    await putEvent('dentist', 'Dentist', '20261204T010000Z')

    const result = await pressSyncNow()

    expect(result.message).not.toMatch(/in progress/)
    expect(result).toMatchObject({ success: true, errorCount: 0 })
    expect(caldav).toHaveBeenCalledTimes(2)
    expect(titles()).toEqual(['Dentist', 'Standup'])
    await poll
    expect(worker().getStatus().isSyncing).toBe(false)
  })

  it('reports a round the server refused as a failure, naming the account', async () => {
    const store = new SecureStore(db)
    const creds = store.getToken<{ url: string; username: string; password: string }>(accountId)!
    store.storeToken(accountId, { ...creds, password: 'not-the-password' })
    try {
      const result = await pressSyncNow()

      const name = new AccountsRepo(db).list().find((a) => a.id === accountId)!.name
      expect(result.success).toBe(false)
      expect(result.message).toMatch(new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: .*401`))
    } finally {
      store.storeToken(accountId, creds)
    }
    expect(await pressSyncNow()).toMatchObject({ success: true })
  })
})
