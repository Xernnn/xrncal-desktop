import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createSqliteDriver, type ISqliteDatabase } from '../src/main/db/sqlite-driver'
import { runMigrations, seedDefaultData } from '../src/main/db/database'
import { EventsRepo } from '../src/main/db/repos/events-repo'
import { GoogleSyncEngine } from '../src/main/sync/google-sync-engine'
import type { GoogleCalendarApiEvent } from '../src/main/sync/google-event-mapper'
import { MicrosoftSyncEngine } from '../src/main/sync/microsoft-sync-engine'
import { graphOccurrenceOverrides } from '../src/main/sync/microsoft-event-mapper'

/**
 * A provider sends a moved occurrence whole, with the series' title, notes,
 * place and colour in it. The pull stored them as the occurrence's own, so the
 * moved week kept the series' text of that day: renaming the series here
 * skipped it. What only repeats the series is now left to the series.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) } as Response
}

function calendar(db: ISqliteDatabase, id: string): void {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO calendars (id, account_id, name, color, is_visible, is_read_only, is_default, created_at, updated_at)
     VALUES (?, 'account-local-primary', 'Work', '#000000', 1, 0, 0, ?, ?)`
  ).run(id, now, now)
}

describe('a Google occurrence that repeats its series', () => {
  const CAL = 'alex@example.com'
  let db: ISqliteDatabase
  let repo: EventsRepo

  beforeEach(() => {
    db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    calendar(db, CAL)
    repo = new EventsRepo(db)
  })

  afterEach(() => vi.unstubAllGlobals())

  const text = { summary: 'Weekly review', description: 'Agenda', location: 'Room 1', colorId: '11' }

  it('follows a later rename of the series here', async () => {
    const items: GoogleCalendarApiEvent[] = [
      {
        id: 'review',
        status: 'confirmed',
        ...text,
        start: { dateTime: '2026-04-01T09:00:00Z' },
        end: { dateTime: '2026-04-01T10:00:00Z' },
        recurrence: ['RRULE:FREQ=WEEKLY'],
        etag: '"s"'
      },
      {
        id: 'review_20260408T090000Z',
        recurringEventId: 'review',
        originalStartTime: { dateTime: '2026-04-08T09:00:00Z' },
        status: 'confirmed',
        ...text,
        start: { dateTime: '2026-04-08T11:00:00Z' },
        end: { dateTime: '2026-04-08T12:00:00Z' },
        etag: '"o"'
      }
    ]
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ items, nextSyncToken: 'next' })))
    await new GoogleSyncEngine(db).pullCalendarEvents(CAL, 'token')

    repo.updateEvent('review', { title: 'Planning', notes: 'New agenda', location: 'Room 2', color: '#33b679' })

    const [moved] = repo.queryEventsByRange([CAL], '2026-04-08T00:00:00.000Z', '2026-04-08T23:59:59.999Z')
    expect([moved.startUtc, moved.title, moved.notes, moved.location, moved.color]).toEqual([
      '2026-04-08T11:00:00.000Z',
      'Planning',
      'New agenda',
      'Room 2',
      '#33b679'
    ])
  })
})

describe('an Outlook occurrence that repeats its series', () => {
  const CAL = 'cal_graph'
  let db: ISqliteDatabase
  let repo: EventsRepo

  const series = {
    id: 'standup',
    type: 'seriesMaster',
    subject: 'Standup',
    location: { displayName: 'Room 1' },
    start: { dateTime: '2026-10-05T02:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-10-05T02:15:00.0000000', timeZone: 'UTC' },
    originalStartTimeZone: 'UTC',
    recurrence: {
      pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday'], firstDayOfWeek: 'sunday' },
      range: { type: 'noEnd', startDate: '2026-10-05' }
    },
    '@odata.etag': 'W/"1"',
    lastModifiedDateTime: '2026-10-01T00:00:00Z'
  }
  const occurrences = {
    exceptionOccurrences: [
      {
        id: 'instance-19',
        occurrenceId: 'OID.standup.2026-10-19',
        originalStart: '2026-10-19T02:00:00Z',
        subject: 'Standup',
        location: { displayName: 'Room 1' },
        start: { dateTime: '2026-10-19T04:00:00.0000000', timeZone: 'UTC' },
        end: { dateTime: '2026-10-19T04:15:00.0000000', timeZone: 'UTC' }
      }
    ]
  }

  beforeEach(() => {
    db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    calendar(db, CAL)
    repo = new EventsRepo(db)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => jsonResponse(url.includes('/calendars/') ? { value: [series] } : occurrences))
    )
  })

  afterEach(() => vi.unstubAllGlobals())

  it('follows a later rename of the series here', async () => {
    await new MicrosoftSyncEngine(db).pullCalendarEvents(CAL, 'token')

    repo.updateEvent('standup', { title: 'Daily standup', location: 'Room 2' })

    const [moved] = repo.queryEventsByRange([CAL], '2026-10-19T00:00:00.000Z', '2026-10-19T23:59:59.999Z')
    expect([moved.startUtc, moved.title, moved.location]).toEqual(['2026-10-19T04:00:00.000Z', 'Daily standup', 'Room 2'])
  })

  it('follows it too when the occurrence comes in the calendar listing', async () => {
    const listed = {
      ...occurrences.exceptionOccurrences[0],
      type: 'exception',
      seriesMasterId: 'standup',
      originalStartTimeZone: 'UTC'
    }
    // The series itself cannot be read this time, so the listing is all there is.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url.includes('/calendars/') ? jsonResponse({ value: [series, listed] }) : jsonResponse({}, 503)))
    )
    await new MicrosoftSyncEngine(db).pullCalendarEvents(CAL, 'token')

    repo.updateEvent('standup', { title: 'Daily standup' })

    const [moved] = repo.queryEventsByRange([CAL], '2026-10-19T00:00:00.000Z', '2026-10-19T23:59:59.999Z')
    expect([moved.startUtc, moved.title]).toEqual(['2026-10-19T04:00:00.000Z', 'Daily standup'])
  })

  it('reads an unchanged series again as nothing changed', async () => {
    await new MicrosoftSyncEngine(db).pullCalendarEvents(CAL, 'token')
    const master = repo.getEventById('standup')!.event

    expect(repo.applyPulledOverrides('standup', graphOccurrenceOverrides(master, occurrences))).toBe(0)
  })
})
