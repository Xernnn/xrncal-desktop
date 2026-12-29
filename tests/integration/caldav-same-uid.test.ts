import { describe, it, expect, inject, beforeAll, vi } from 'vitest'
import { RADICALE_PASSWORD_10, RADICALE_USER_10 } from './radicale-server'

/**
 * Two events with one UID in a calendar, against a real Radicale
 * (`npm run test:caldav`): a file imported twice, or a meeting kept in two
 * calendars that end up as one. A resource is addressed by its UID, so the
 * second was written over the first one's, could not be recorded as being
 * there too, and was written again by every sync from then on.
 */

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

const { initDatabase } = await import('../../src/main/db/database')
const { EventsRepo } = await import('../../src/main/db/repos/events-repo')
const { AccountsRepo } = await import('../../src/main/db/repos/accounts-repo')
const { SecureStore } = await import('../../src/main/secure-store')
const { CalDavSyncEngine } = await import('../../src/main/sync/caldav-sync-engine')

const base = inject('radicaleUrl')
const authorization = `Basic ${Buffer.from(`${RADICALE_USER_10}:${RADICALE_PASSWORD_10}`).toString('base64')}`
const HOME = `${base}${RADICALE_USER_10}/`
const WORK = `${HOME}work/`

function dav(method: string, url: string, body?: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { method, body, headers: { Authorization: authorization, ...headers } })
}

/** The titles in the calendar on the server. */
async function onServer(): Promise<string[]> {
  const ics = await (await dav('GET', WORK)).text()
  return [...ics.matchAll(/^SUMMARY:(.*?)\r?$/gm)].map((m) => m[1]).sort()
}

describe('two events with one UID, against Radicale', () => {
  const db = initDatabase(':memory:')
  const events = new EventsRepo(db)
  const engine = new CalDavSyncEngine(db)
  const here = (): string[] =>
    db.prepare('SELECT title FROM events WHERE calendar_id = ? AND is_deleted = 0 ORDER BY title').all<{ title: string }>(WORK).map((r) => r.title)

  const at = (day: string) => ({
    calendarId: WORK,
    dtStartUtc: `2026-10-${day}T01:00:00.000Z`,
    dtEndUtc: `2026-10-${day}T02:00:00.000Z`,
    tzid: 'Asia/Ho_Chi_Minh'
  })

  beforeAll(async () => {
    const res = await dav(
      'MKCALENDAR',
      WORK,
      `<?xml version="1.0" encoding="utf-8"?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:set><D:prop><D:displayname>Work</D:displayname></D:prop></D:set>
</C:mkcalendar>`,
      { 'Content-Type': 'application/xml; charset=utf-8' }
    )
    expect(res.status, await res.text()).toBe(201)
    new AccountsRepo(db).upsert({ id: 'caldav-same-uid', type: 'caldav', name: 'Radicale', email: 'jo@example.org' })
    new SecureStore(db).storeToken('caldav-same-uid', { url: HOME, username: RADICALE_USER_10, password: RADICALE_PASSWORD_10 })
    await engine.syncAll()
  })

  /** Sync until there is nothing to say, which has to be the second time at the latest. */
  const settle = async (): Promise<void> => {
    const first = await engine.syncAll()
    expect(first.accountErrors ?? {}, JSON.stringify(first)).toEqual({})
    const puts = vi.spyOn(globalThis, 'fetch')
    const second = await engine.syncAll()
    const written = puts.mock.calls.filter(([, init]) => init?.method === 'PUT').length
    puts.mockRestore()
    expect([second.pulledCount, second.pushedCount, second.errorCount, written]).toEqual([0, 0, 0, 0])
  }

  it('keeps both when a file is imported a second time', async () => {
    events.createEvent({ ...at('05'), title: 'Lecture', uid: 'lecture@example.org' })
    await settle()
    events.createEvent({ ...at('06'), title: 'Lecture moved', uid: 'lecture@example.org' })
    await settle()
    expect(await onServer()).toEqual(['Lecture', 'Lecture moved'])
    expect(here()).toEqual(['Lecture', 'Lecture moved'])
  })

  it('keeps both when neither has been sent yet', async () => {
    events.createEvent({ ...at('07'), title: 'Tutorial A', uid: 'tutorial@example.org' })
    events.createEvent({ ...at('08'), title: 'Tutorial B', uid: 'tutorial@example.org' })
    await settle()
    expect(await onServer()).toEqual(['Lecture', 'Lecture moved', 'Tutorial A', 'Tutorial B'])
  })

  it('keeps both beside one another device wrote at an address of its own', async () => {
    const theirs = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//phone//EN', 'BEGIN:VEVENT', 'UID:exam@example.org',
      'DTSTAMP:20261001T000000Z', 'DTSTART:20261009T010000Z', 'DTEND:20261009T020000Z', 'SUMMARY:Exam', 'END:VEVENT', 'END:VCALENDAR', ''
    ].join('\r\n')
    expect((await dav('PUT', `${WORK}written-elsewhere.ics`, theirs, { 'Content-Type': 'text/calendar' })).status).toBe(201)
    await engine.syncAll()
    events.createEvent({ ...at('10'), title: 'Exam copy', uid: 'exam@example.org' })
    await settle()
    expect(await onServer()).toEqual(['Exam', 'Exam copy', 'Lecture', 'Lecture moved', 'Tutorial A', 'Tutorial B'])
  })
})
