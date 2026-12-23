import { describe, it, expect, inject, beforeAll, afterEach, vi } from 'vitest'
import { RADICALE_PASSWORD_7, RADICALE_USER_7 } from './radicale-server'

/**
 * Migration 035's clean-up, against a real Radicale (`npm run test:caldav`).
 * Until 1.2.4, a series ended on the laptop ("delete this and following", or
 * an end date picked in the editor) went to the server with the changed dates
 * it kept past its end, and the phone shows each of them as an event of its
 * own. The resources here are as such a push left them. Once, at the next sync
 * after the upgrade, those dates come out of the server's copy - only those,
 * only of the series that have them, and only in the version just read.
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

const { createSqliteDriver } = await import('../../src/main/db/sqlite-driver')
const { runMigrations, seedDefaultData } = await import('../../src/main/db/database')
const { EventsRepo } = await import('../../src/main/db/repos/events-repo')
const { AccountsRepo } = await import('../../src/main/db/repos/accounts-repo')
const { SecureStore } = await import('../../src/main/secure-store')
const { CalDavSyncEngine } = await import('../../src/main/sync/caldav-sync-engine')

const base = inject('radicaleUrl')
const authorization = `Basic ${Buffer.from(`${RADICALE_USER_7}:${RADICALE_PASSWORD_7}`).toString('base64')}`
const HOME = `${base}${RADICALE_USER_7}/`
const CLASSES = `${HOME}classes/`
const ACCOUNT = 'caldav-series-end'

const realFetch = globalThis.fetch

/** A request to the server as another client (the phone) would make it; not one of the app's. */
function dav(method: string, url: string, body?: string, headers: Record<string, string> = {}): Promise<Response> {
  return realFetch(url, { method, body, headers: { Authorization: authorization, ...headers } })
}

/** The iCalendar text the server holds at `href`, unfolded, with its etag. */
async function onServer(href: string): Promise<{ status: number; ics: string; etag: string | null }> {
  const res = await dav('GET', href)
  const ics = (await res.text()).replace(/\r?\n[ \t]/g, '')
  return { status: res.status, ics, etag: res.headers.get('etag') }
}

async function put(href: string, ics: string, etag?: string): Promise<void> {
  const res = await dav('PUT', href, ics, { 'Content-Type': 'text/calendar; charset=utf-8', ...(etag ? { 'If-Match': etag } : {}) })
  expect(res.status, await res.text()).toBeLessThan(300)
}

const ZONE = [
  'BEGIN:VTIMEZONE',
  'TZID:Asia/Ho_Chi_Minh',
  'BEGIN:STANDARD',
  'DTSTART:19700101T000000',
  'TZOFFSETFROM:+0700',
  'TZOFFSETTO:+0700',
  'TZNAME:+07',
  'END:STANDARD',
  'END:VTIMEZONE'
]

const resource = (...parts: string[][]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//xrncal//EN', ...parts.flat(), 'END:VCALENDAR', ''].join('\r\n')

/** A weekly series at 09:00 in Ho Chi Minh City from Monday 2 November. */
const weekly = (uid: string, title: string, rule: string, extra: string[] = []): string[] => [
  'BEGIN:VEVENT',
  `UID:${uid}`,
  'DTSTAMP:20261101T000000Z',
  'DTSTART;TZID=Asia/Ho_Chi_Minh:20261102T090000',
  'DTEND;TZID=Asia/Ho_Chi_Minh:20261102T100000',
  `RRULE:${rule}`,
  `SUMMARY:${title}`,
  ...extra,
  'END:VEVENT'
]

/** The week of `day` (a Monday in November) moved to the Tuesday after it. */
const movedWeek = (uid: string, title: string, day: number): string[] => [
  'BEGIN:VEVENT',
  `UID:${uid}`,
  'DTSTAMP:20261101T000000Z',
  `RECURRENCE-ID;TZID=Asia/Ho_Chi_Minh:202611${String(day).padStart(2, '0')}T090000`,
  `DTSTART;TZID=Asia/Ho_Chi_Minh:202611${String(day + 1).padStart(2, '0')}T090000`,
  `DTEND;TZID=Asia/Ho_Chi_Minh:202611${String(day + 1).padStart(2, '0')}T100000`,
  `SUMMARY:${title}`,
  'END:VEVENT'
]

/** Ended after 16 November, its 16th moved (kept: the end's own date) and its 23rd (past the end). */
const ENDED = 'FREQ=WEEKLY;UNTIL=20261116T020000Z'
const endedSeries = (uid: string, title: string, extra: string[] = []): string =>
  resource(ZONE, weekly(uid, title, ENDED, extra), movedWeek(uid, title, 16), movedWeek(uid, title, 23))

const href = (name: string) => `${CLASSES}${name}.ics`

describe("a series' changed dates past its end, cleaned off Radicale once", () => {
  const db = createSqliteDriver(':memory:')
  runMigrations(db)
  seedDefaultData(db)
  const events = new EventsRepo(db)
  const engine = new CalDavSyncEngine(db)
  const requests: string[] = []

  const sync = async () => {
    const result = await engine.syncAll()
    expect(result.accountErrors ?? {}, JSON.stringify(result)).toEqual({})
    return result
  }
  const idOf = (name: string) =>
    db.prepare('SELECT id FROM events WHERE provider_event_id = ?').get<{ id: string }>(href(name))!.id
  const flagged = () =>
    db
      .prepare('SELECT e.provider_event_id AS href FROM series_end_cleanup s JOIN events e ON e.id = s.event_id ORDER BY href')
      .all<{ href: string }>()
      .map((r) => r.href.slice(CLASSES.length, -'.ics'.length))
  /** Records each request the app makes, as `METHOD name`; `onGet` runs once a GET has its answer. */
  const watch = (onGet?: (url: string) => Promise<void>) =>
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      requests.push(`${method} ${url.startsWith(CLASSES) ? url.slice(CLASSES.length) : url}`)
      const res = await realFetch(input, init)
      if (method === 'GET' && onGet) await onGet(url)
      return res
    })

  afterEach(() => {
    vi.restoreAllMocks()
    requests.length = 0
  })

  beforeAll(async () => {
    const made = await dav(
      'MKCALENDAR',
      CLASSES,
      `<?xml version="1.0" encoding="utf-8"?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:set><D:prop>
    <D:displayname>Classes</D:displayname>
    <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
  </D:prop></D:set>
</C:mkcalendar>`,
      { 'Content-Type': 'application/xml; charset=utf-8' }
    )
    expect(made.status, await made.text()).toBe(201)

    // What the old push left: series ended with their later changed dates still in.
    await put(href('piano'), endedSeries('piano@example.org', 'Piano', ['CATEGORIES:Music', 'X-OTHER-CLIENT:kept']))
    await put(href('tennis'), endedSeries('tennis@example.org', 'Tennis'))
    await put(href('book-club'), endedSeries('book-club@example.org', 'Book club'))
    await put(href('cello'), endedSeries('cello@example.org', 'Cello'))
    // An all-day series ended on 11 November, its 18th moved to the 19th.
    await put(
      href('choir'),
      resource(
        [
          'BEGIN:VEVENT',
          'UID:choir@example.org',
          'DTSTAMP:20261101T000000Z',
          'DTSTART;VALUE=DATE:20261104',
          'DTEND;VALUE=DATE:20261105',
          'RRULE:FREQ=WEEKLY;UNTIL=20261111',
          'SUMMARY:Choir',
          'END:VEVENT',
          'BEGIN:VEVENT',
          'UID:choir@example.org',
          'DTSTAMP:20261101T000000Z',
          'RECURRENCE-ID;VALUE=DATE:20261118',
          'DTSTART;VALUE=DATE:20261119',
          'DTEND;VALUE=DATE:20261120',
          'SUMMARY:Choir',
          'END:VEVENT'
        ]
      )
    )
    // Changed dates only before the end, and a series ended by a COUNT: nothing to do.
    await put(href('swim'), resource(ZONE, weekly('swim@example.org', 'Swim', 'FREQ=WEEKLY;UNTIL=20261130T020000Z'), movedWeek('swim@example.org', 'Swim', 9)))
    await put(href('yoga'), resource(ZONE, weekly('yoga@example.org', 'Yoga', 'FREQ=WEEKLY;COUNT=3'), movedWeek('yoga@example.org', 'Yoga', 23)))

    new AccountsRepo(db).upsert({ id: ACCOUNT, type: 'caldav', name: 'Radicale', email: 'gil@example.org' })
    new SecureStore(db).storeToken(ACCOUNT, { url: HOME, username: RADICALE_USER_7, password: RADICALE_PASSWORD_7 })
    // The laptop as it was before the upgrade: in step with the server.
    await sync()
    expect(flagged()).toEqual([])
  })

  it('puts down only the series with a changed date on or after their end, at the upgrade', () => {
    db.exec(`DELETE FROM schema_migrations WHERE version >= 35; DROP TABLE series_end_cleanup;
      ALTER TABLE events DROP COLUMN alarm; ALTER TABLE event_exceptions DROP COLUMN alarm; ALTER TABLE reminder_state DROP COLUMN due_at;`)
    runMigrations(db)
    expect(flagged()).toEqual(['book-club', 'cello', 'choir', 'piano', 'tennis'])
  })

  it('takes those dates out of the server copies at the next sync, and nothing else', async () => {
    // Since the laptop last read them, Tennis was renamed here and Book club on the phone.
    events.updateEvent(idOf('tennis'), { title: 'Tennis (doubles)' })
    const read = await onServer(href('book-club'))
    await put(href('book-club'), read.ics.replace(/SUMMARY:Book club/g, 'SUMMARY:Book club (new venue)'), read.etag!)
    // And Cello is changed on the phone between the clean-up's read and its write.
    let raced = false
    watch(async (url) => {
      if (raced || url !== href('cello')) return
      raced = true
      const cello = await onServer(href('cello'))
      await put(href('cello'), cello.ics.replace('SUMMARY:Cello\r\n', 'SUMMARY:Cello (room 2)\r\n'), cello.etag!)
    })

    await sync()

    const piano = (await onServer(href('piano'))).ics
    expect(piano).not.toContain('RECURRENCE-ID;TZID=Asia/Ho_Chi_Minh:20261123T090000')
    // The date on the end stays, as does all else in it.
    expect(piano).toContain('RECURRENCE-ID;TZID=Asia/Ho_Chi_Minh:20261116T090000')
    expect(piano).toContain('RRULE:FREQ=WEEKLY;UNTIL=20261116T020000Z')
    expect(piano).toContain('CATEGORIES:Music')
    expect(piano).toContain('X-OTHER-CLIENT:kept')
    expect(piano).toContain('BEGIN:VTIMEZONE')

    const choir = (await onServer(href('choir'))).ics
    expect(choir).not.toContain('RECURRENCE-ID')
    expect(choir).toContain('RRULE:FREQ=WEEKLY;UNTIL=20261111')

    // Read from the server, so the phone's rename stays.
    const club = (await onServer(href('book-club'))).ics
    expect(club).not.toContain('20261123T090000')
    expect(club).toContain('SUMMARY:Book club (new venue)')

    // Tennis went with its own push, which leaves those dates out.
    const tennis = (await onServer(href('tennis'))).ics
    expect(tennis).toContain('SUMMARY:Tennis (doubles)')
    expect(tennis).not.toContain('RECURRENCE-ID;TZID=Asia/Ho_Chi_Minh:20261123T090000')

    // Cello changed between the read and the write: the write was refused (If-Match), and nothing was lost.
    const cello = (await onServer(href('cello'))).ics
    expect(cello).toContain('SUMMARY:Cello (room 2)')
    expect(cello).toContain('20261123T090000')

    // Series with nothing past their end were never read for this.
    expect(requests.filter((r) => /^(GET|PUT) (swim|yoga)\.ics$/.test(r))).toEqual([])
    expect((await onServer(href('swim'))).ics).toContain('RECURRENCE-ID')
    expect((await onServer(href('yoga'))).ics).toContain('RECURRENCE-ID')

    // The pull read the clean copies back here.
    expect(db.prepare('SELECT title FROM events WHERE id = ?').get<{ title: string }>(idOf('book-club'))!.title).toBe('Book club (new venue)')
    const pianoDates = db
      .prepare('SELECT original_start_utc FROM event_exceptions WHERE master_event_id = ? ORDER BY original_start_utc')
      .all<{ original_start_utc: string }>(idOf('piano'))
      .map((r) => r.original_start_utc)
    expect(pianoDates).toEqual(['2026-11-16T02:00:00.000Z'])

    // Cello waits for the next sync; Tennis is checked once more on the server.
    expect(flagged()).toEqual(['cello', 'tennis'])
  })

  it('finishes at the next sync and then asks the server nothing more', async () => {
    watch()
    await sync()
    const cello = (await onServer(href('cello'))).ics
    expect(cello).not.toContain('20261123T090000')
    expect(cello).toContain('SUMMARY:Cello (room 2)')
    expect(flagged()).toEqual([])
    expect(requests.filter((r) => r.startsWith('PUT'))).toEqual(['PUT cello.ics'])

    requests.length = 0
    await sync()
    expect(requests).toEqual([`PROPFIND ${HOME}`])

    // Recorded as done: starting again puts nothing down.
    runMigrations(db)
    expect(flagged()).toEqual([])
  })
})
