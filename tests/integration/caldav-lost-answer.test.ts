import { describe, it, expect, inject, beforeAll, afterEach, vi } from 'vitest'
import { RADICALE_PASSWORD_6, RADICALE_USER_6 } from './radicale-server'

/**
 * A PUT whose answer is lost, against a real Radicale (`npm run test:caldav`).
 * The server takes the edit, but the answer never reaches the laptop: it went
 * to sleep or quit mid-sync, or the server answered after the 30 s deadline.
 * The row keeps its old ETag, so the next sync's If-Match got 412, and the
 * edit showed as a conflict between two identical versions. Radicale writes
 * a resource back in its own order, so the copies are compared by what they
 * say, not as text. (An answer to dates of someone else's series is a PUT
 * too; Radicale will not store a resource without its series, so that one is
 * in caldav-standalone-occurrences.test.ts.)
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
const authorization = `Basic ${Buffer.from(`${RADICALE_USER_6}:${RADICALE_PASSWORD_6}`).toString('base64')}`
const HOME = `${base}${RADICALE_USER_6}/`
const WORK = `${HOME}work/`
const ACCOUNT = 'caldav-lost-answer'

function dav(method: string, url: string, body?: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { method, body, headers: { Authorization: authorization, ...headers } })
}

/** The iCalendar text the server holds at `href`, unfolded, with its etag. */
async function onServer(href: string): Promise<{ status: number; ics: string; etag: string | null }> {
  const res = await dav('GET', href)
  const ics = (await res.text()).replace(/\r?\n[ \t]/g, '')
  return { status: res.status, ics, etag: res.headers.get('etag') }
}

const realFetch = globalThis.fetch

/** The next PUT reaches the server, and its answer is lost on the way back. */
function loseNextPutAnswer(): void {
  let lost = false
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const res = await realFetch(input, init)
    if (!lost && init?.method === 'PUT') {
      lost = true
      expect(res.status).toBeLessThan(300)
      throw new TypeError('fetch failed')
    }
    return res
  })
}

describe('a PUT whose answer was lost, against Radicale', () => {
  const db = initDatabase(':memory:')
  const events = new EventsRepo(db)
  const engine = new CalDavSyncEngine(db)

  const row = (id: string) =>
    db
      .prepare('SELECT title, dirty, has_conflict, provider_event_id, etag FROM events WHERE id = ?')
      .get<{ title: string; dirty: number; has_conflict: number; provider_event_id: string | null; etag: string | null }>(id)!

  /** A sync that has to go through. */
  const sync = async () => {
    const result = await engine.syncAll()
    expect(result.accountErrors ?? {}, JSON.stringify(result)).toEqual({})
    return result
  }

  /** A sync whose push loses its answer: it fails, and the server has the change all the same. */
  const syncLosingTheAnswer = async () => {
    loseNextPutAnswer()
    const result = await engine.syncAll()
    vi.restoreAllMocks()
    expect(result.accountErrors?.[ACCOUNT]).toBeTruthy()
    return result
  }

  afterEach(() => vi.restoreAllMocks())

  beforeAll(async () => {
    const res = await dav(
      'MKCALENDAR',
      WORK,
      `<?xml version="1.0" encoding="utf-8"?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:set><D:prop>
    <D:displayname>Work</D:displayname>
    <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
  </D:prop></D:set>
</C:mkcalendar>`,
      { 'Content-Type': 'application/xml; charset=utf-8' }
    )
    expect(res.status, await res.text()).toBe(201)
    new AccountsRepo(db).upsert({ id: ACCOUNT, type: 'caldav', name: 'Radicale', email: 'fran@example.org' })
    new SecureStore(db).storeToken(ACCOUNT, { url: HOME, username: RADICALE_USER_6, password: RADICALE_PASSWORD_6 })
    await sync()
  })

  it('takes an edit as sent when the server holds it', async () => {
    const id = events.createEvent({
      calendarId: WORK,
      title: 'Dentist',
      notes: 'Bring the referral',
      location: '12 Example Street',
      dtStartUtc: '2026-12-10T02:00:00.000Z',
      dtEndUtc: '2026-12-10T03:00:00.000Z',
      tzid: 'Asia/Ho_Chi_Minh',
      reminders: [{ minutesBefore: 30 }]
    }).id
    await sync()
    const before = row(id)

    events.updateEvent(id, {
      title: 'Dentist (moved)',
      dtStartUtc: '2026-12-11T07:00:00.000Z',
      dtEndUtc: '2026-12-11T08:00:00.000Z',
      reminders: [{ minutesBefore: 10 }, { minutesBefore: 60 }]
    })
    await syncLosingTheAnswer()
    const server = await onServer(before.provider_event_id!)
    expect(server.ics).toContain('SUMMARY:Dentist (moved)')
    expect(server.etag).not.toBe(before.etag)
    expect(row(id)).toMatchObject({ dirty: 1, has_conflict: 0, etag: before.etag })

    await sync()
    expect(row(id)).toMatchObject({ title: 'Dentist (moved)', dirty: 0, has_conflict: 0, etag: server.etag })

    // The ETag taken is the server's: the next edit goes through on it.
    events.updateEvent(id, { title: 'Dentist (moved again)' })
    expect((await sync()).pushedCount).toBe(1)
    expect((await onServer(before.provider_event_id!)).ics).toContain('SUMMARY:Dentist (moved again)')
    expect(row(id)).toMatchObject({ dirty: 0, has_conflict: 0 })
  })

  it("takes a series' edit as sent, with its moved and cancelled dates", async () => {
    const id = events.createEvent({
      calendarId: WORK,
      title: 'Standup',
      dtStartUtc: '2026-12-07T02:00:00.000Z',
      dtEndUtc: '2026-12-07T02:15:00.000Z',
      tzid: 'Asia/Ho_Chi_Minh',
      rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=6'
    }).id
    await sync()

    events.updateRecurringScope({
      masterEventId: id,
      originalStartUtc: '2026-12-14T02:00:00.000Z',
      scope: 'this',
      updateInput: { title: 'Standup (moved)', dtStartUtc: '2026-12-15T04:00:00.000Z', dtEndUtc: '2026-12-15T04:15:00.000Z' }
    })
    events.deleteRecurringScope({ masterEventId: id, originalStartUtc: '2026-12-21T02:00:00.000Z', scope: 'this' })
    events.updateEvent(id, { location: 'Room 4' })
    await syncLosingTheAnswer()
    const server = await onServer(row(id).provider_event_id!)
    expect(server.ics).toMatch(/RECURRENCE-ID;TZID=Asia\/Ho_Chi_Minh:20261214T090000/)
    expect(server.ics).toMatch(/EXDATE;TZID=Asia\/Ho_Chi_Minh:20261221T090000/)

    await sync()
    expect(row(id)).toMatchObject({ dirty: 0, has_conflict: 0, etag: server.etag })
    const dirtyDates = db
      .prepare('SELECT COUNT(*) AS n FROM event_exceptions WHERE master_event_id = ? AND dirty = 1')
      .get<{ n: number }>(id)!.n
    expect(dirtyDates).toBe(0)
  })

  it('still makes it a conflict when the server holds something else', async () => {
    const id = events.createEvent({
      calendarId: WORK,
      title: 'Budget review',
      dtStartUtc: '2026-12-16T02:00:00.000Z',
      dtEndUtc: '2026-12-16T03:00:00.000Z'
    }).id
    await sync()
    const href = row(id).provider_event_id!

    events.updateEvent(id, { title: 'Budget review (mine)' })
    await syncLosingTheAnswer()
    // Another client changes it after the lost PUT landed.
    const landed = await onServer(href)
    const put = await dav('PUT', href, landed.ics.replace('SUMMARY:Budget review (mine)', 'SUMMARY:Budget review (theirs)'), {
      'Content-Type': 'text/calendar; charset=utf-8',
      'If-Match': landed.etag!
    })
    expect(put.status).toBeLessThan(300)

    await engine.syncAll()
    expect(row(id)).toMatchObject({ title: 'Budget review (mine)', dirty: 1, has_conflict: 1 })
    expect((await onServer(href)).ics).toContain('SUMMARY:Budget review (theirs)')
  })
})
