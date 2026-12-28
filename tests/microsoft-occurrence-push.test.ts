import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createSqliteDriver, type ISqliteDatabase } from '../src/main/db/sqlite-driver'
import { runMigrations, seedDefaultData } from '../src/main/db/database'
import { EventsRepo } from '../src/main/db/repos/events-repo'
import { MicrosoftSyncEngine } from '../src/main/sync/microsoft-sync-engine'

/**
 * A changed or cancelled occurrence goes onto its own instance in Outlook,
 * looked for by its date. When none of those listed had that date, the first
 * one was taken: with the wanted one gone and its neighbour moved into the
 * slot, cancelling the 8th deleted the 15th. The Google engine had the same
 * (google-occurrence-push.test.ts).
 */

const CAL = 'cal_outlook'
const WANTED = '2026-04-08T09:00:00.000Z'

describe('pushing one occurrence to Outlook', () => {
  let db: ISqliteDatabase
  let repo: EventsRepo
  let masterId: string
  let calls: { method: string; id: string }[]

  beforeEach(() => {
    db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    repo = new EventsRepo(db)
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO calendars (id, account_id, name, color, is_visible, is_read_only, is_default, created_at, updated_at)
       VALUES (?, 'account-local-primary', 'Work', '#000', 1, 0, 0, ?, ?)`
    ).run(CAL, now, now)
    masterId = repo.createEvent({
      calendarId: CAL,
      title: 'Review',
      dtStartUtc: '2026-04-01T09:00:00.000Z',
      dtEndUtc: '2026-04-01T10:00:00.000Z',
      rrule: 'FREQ=WEEKLY'
    }).id
    db.prepare("UPDATE events SET provider_event_id = 'series1', etag = 'e1', dirty = 0 WHERE id = ?").run(masterId)
  })

  afterEach(() => vi.unstubAllGlobals())

  /** Outlook, with these instances at the time asked about. */
  function outlook(instances: unknown[]) {
    calls = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET'
        if (url.includes('/instances?')) return new Response(JSON.stringify({ value: instances }))
        calls.push({ method, id: decodeURIComponent(url.split('/me/events/')[1]) })
        return method === 'DELETE' ? new Response(null, { status: 204 }) : new Response('{}')
      })
    )
  }
  const push = () => new MicrosoftSyncEngine(db).pushDirtyEvents(CAL, 'token')

  // The 15th's, moved onto the 8th's time.
  const neighbour = {
    id: 'instance-15th',
    originalStart: '2026-04-15T09:00:00Z',
    start: { dateTime: '2026-04-08T09:00:00.0000000', timeZone: 'UTC' }
  }
  // One still under way when the 8th's begins.
  const longOne = { id: 'instance-1st', start: { dateTime: '2026-04-01T09:00:00.0000000', timeZone: 'UTC' } }
  const wanted = { id: 'instance-8th', start: { dateTime: '2026-04-08T09:00:00.0000000', timeZone: 'UTC' } }

  it.each([
    ['cancelling', true],
    ['editing', false]
  ])('%s one Outlook no longer has at that time leaves the others alone', async (_what, isCancelled) => {
    repo.upsertException({ masterEventId: masterId, originalStartUtc: WANTED, isCancelled, title: 'Review (room 4)' })
    for (const others of [[neighbour], [longOne], [longOne, neighbour]]) {
      outlook(others)
      const result = await push()
      expect(calls).toEqual([])
      expect(result.errorCount).toBe(1)
      expect(repo.listDirtyExceptions(CAL)).toHaveLength(1)
    }
  })

  it('takes the one with that date, wherever it stands in the list', async () => {
    repo.upsertException({ masterEventId: masterId, originalStartUtc: WANTED, isCancelled: true })
    outlook([longOne, neighbour, wanted])
    const result = await push()
    expect(calls).toEqual([{ method: 'DELETE', id: 'instance-8th' }])
    expect(result.errorCount).toBe(0)
    expect(repo.listDirtyExceptions(CAL)).toEqual([])
  })
})
