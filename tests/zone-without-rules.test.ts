import { describe, it, expect } from 'vitest'
import ICAL from 'ical.js'
import { parseIcsContent } from '../src/main/ics/parse-ics'
import { mergeServerCopy } from '../src/main/ics/merge-ics'
import { generateIcs } from '../src/main/ics/write-ics'
import { createSqliteDriver } from '../src/main/db/sqlite-driver'
import { runMigrations, seedDefaultData, MIGRATION_034_SQL } from '../src/main/db/database'
import { SyncStateRepo } from '../src/main/db/repos/sync-state-repo'
import type { Calendar, CalendarEvent, EventException } from '../src/shared/event-model'

/**
 * A VTIMEZONE that names its zone and holds no STANDARD or DAYLIGHT rule -
 * some servers and clients write one so. ical.js reads a zone without rules
 * as UTC, so 18:00 Shanghai was stored as 18:00Z, eight hours late; and an
 * edit here put the server's empty block back in place of the generated one,
 * so every other reader went on reading the times as UTC.
 */

const NAME_ONLY = ['BEGIN:VTIMEZONE', 'TZID:Asia/Shanghai', 'END:VTIMEZONE']

/** A weekly dinner at 18:00 Shanghai time: one week left out, Christmas Eve an hour later. */
function dinner(zone: string[] = NAME_ONLY, tzid = 'Asia/Shanghai'): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//another client//EN',
    ...zone,
    'BEGIN:VEVENT',
    'UID:dinner-1',
    'DTSTAMP:20261101T000000Z',
    `DTSTART;TZID=${tzid}:20261210T180000`,
    `DTEND;TZID=${tzid}:20261210T200000`,
    'RRULE:FREQ=WEEKLY;COUNT=4',
    `EXDATE;TZID=${tzid}:20261217T180000`,
    'SUMMARY:Dinner',
    'CATEGORIES:Family',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:dinner-1',
    'DTSTAMP:20261101T000000Z',
    `RECURRENCE-ID;TZID=${tzid}:20261224T180000`,
    `DTSTART;TZID=${tzid}:20261224T190000`,
    `DTEND;TZID=${tzid}:20261224T210000`,
    'SUMMARY:Christmas Eve dinner',
    'X-SEATING:long table',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n')
}

const CALENDAR: Calendar = {
  id: 'https://dav.example/alex/family/',
  accountId: 'acc',
  name: 'Family',
  color: '#000000',
  isVisible: true,
  isReadOnly: false,
  isDefault: false,
  createdAt: '',
  updatedAt: ''
}

describe('a zone sent by name alone', () => {
  it('is read at its real time, by the name', () => {
    const { events, exceptions } = parseIcsContent(dinner(), CALENDAR.id)

    expect(events[0]).toMatchObject({
      dtStartUtc: '2026-12-10T10:00:00.000Z',
      dtEndUtc: '2026-12-10T12:00:00.000Z',
      tzid: 'Asia/Shanghai',
      exdate: '2026-12-17T10:00:00.000Z'
    })
    expect(exceptions[0]).toMatchObject({
      originalStartUtc: '2026-12-24T10:00:00.000Z',
      dtStartUtc: '2026-12-24T11:00:00.000Z',
      dtEndUtc: '2026-12-24T13:00:00.000Z'
    })
  })

  it('is read as if the block were left out when the name is no zone Luxon knows', () => {
    const named = parseIcsContent(dinner(['BEGIN:VTIMEZONE', 'TZID:Dinner time', 'END:VTIMEZONE'], 'Dinner time'), CALENDAR.id)
    const left = parseIcsContent(dinner([], 'Dinner time'), CALENDAR.id)

    expect(named.events[0].dtStartUtc).toBe(left.events[0].dtStartUtc)
    expect(named.exceptions[0].originalStartUtc).toBe(left.exceptions[0].originalStartUtc)
  })

  it.each([[[]], [['DTSTART:19700101T000000']], [['TZOFFSETFROM:+0800', 'TZOFFSETTO:+0800']]])(
    'is read by the name too when its one rule lacks its start or an offset (%j)',
    (rule) => {
      const block = ['BEGIN:VTIMEZONE', 'TZID:Asia/Shanghai', 'BEGIN:STANDARD', ...rule, 'END:STANDARD', 'END:VTIMEZONE']
      expect(parseIcsContent(dinner(block), CALENDAR.id).events[0].dtStartUtc).toBe('2026-12-10T10:00:00.000Z')
    }
  )

  it('still yields to rules the block does give', () => {
    // Shanghai has kept +08:00 since 1991; a block that says +09:00 is the file's word.
    const ruled = ['BEGIN:VTIMEZONE', 'TZID:Asia/Shanghai', 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0900', 'TZOFFSETTO:+0900', 'END:STANDARD', 'END:VTIMEZONE']

    expect(parseIcsContent(dinner(ruled), CALENDAR.id).events[0].dtStartUtc).toBe('2026-12-10T09:00:00.000Z')
  })

  it("goes back to the server with xrncal's definition of the zone, not the empty one", () => {
    const parsed = parseIcsContent(dinner(), CALENDAR.id)
    const e = parsed.events[0]
    const event: CalendarEvent = {
      id: 'dinner-1',
      calendarId: CALENDAR.id,
      uid: 'dinner-1',
      title: 'Family dinner',
      dtStartUtc: e.dtStartUtc,
      dtEndUtc: e.dtEndUtc,
      tzid: e.tzid ?? 'UTC',
      allDay: false,
      rrule: e.rrule,
      exdate: e.exdate,
      dirty: true,
      isDeleted: false,
      createdAt: '',
      updatedAt: ''
    }
    const exceptions = parsed.exceptions.map((x) => ({ ...x, id: 'x1', masterEventId: 'dinner-1', createdAt: '', updatedAt: '' })) as EventException[]

    const out = mergeServerCopy(generateIcs(CALENDAR, [event], exceptions), dinner(), { tzid: event.tzid })
    const root = new ICAL.Component(ICAL.parse(out))
    const [master, override] = root.getAllSubcomponents('vevent')
    const zones = root.getAllSubcomponents('vtimezone')

    expect(master.getFirstProperty('dtstart')!.toICALString()).toBe('DTSTART;TZID=Asia/Shanghai:20261210T180000')
    expect(zones).toHaveLength(1)
    expect(zones[0].getAllSubcomponents('standard').length + zones[0].getAllSubcomponents('daylight').length).toBeGreaterThan(0)
    // The rest of the server's copy rides along, the override matched across the two definitions.
    expect(master.getFirstPropertyValue('categories')).toBe('Family')
    expect(override.getFirstPropertyValue('x-seating')).toBe('long table')
    // Only the title changed: the times are the same instants, so guests are not told of a move.
    expect(master.getFirstPropertyValue('sequence')).toBeNull()

    const reread = parseIcsContent(out, CALENDAR.id)
    expect(reread.events[0]).toMatchObject({ dtStartUtc: '2026-12-10T10:00:00.000Z', exdate: '2026-12-17T10:00:00.000Z' })
    expect(reread.exceptions[0]).toMatchObject({ originalStartUtc: '2026-12-24T10:00:00.000Z', dtStartUtc: '2026-12-24T11:00:00.000Z' })
  })
})

describe('migration 034', () => {
  it('reads every CalDAV calendar and subscription again once, and leaves the rest', () => {
    const db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO accounts (id, type, name, created_at, updated_at)
       VALUES ('acc_d', 'caldav', 'D', ?, ?), ('acc_g', 'google', 'G', ?, ?), ('acc_l', 'local', 'L', ?, ?)`
    ).run(now, now, now, now, now, now)
    const calendar = db.prepare(
      `INSERT INTO calendars (id, account_id, name, color, is_visible, is_read_only, is_default, subscription_url, subscription_refreshed_at, created_at, updated_at)
       VALUES (?, ?, ?, '#000', 1, ?, 0, ?, ?, ?, ?)`
    )
    calendar.run('https://dav.example/alex/family/', 'acc_d', 'Family', 0, null, null, now, now)
    calendar.run('google-cal', 'acc_g', 'Google', 0, null, null, now, now)
    calendar.run('feed-cal', 'acc_l', 'Fixtures', 1, 'https://feeds.example/fixtures.ics', now, now, now)
    const tokens = new SyncStateRepo(db)
    tokens.saveSyncToken('https://dav.example/alex/family/', 'ctag-1')
    tokens.saveSyncToken('google-cal', 'google-token')
    tokens.saveSyncToken('feed-cal', 'feed-hash')

    db.exec(MIGRATION_034_SQL)

    expect(tokens.getSyncToken('https://dav.example/alex/family/')).toBeNull()
    expect(tokens.getSyncToken('feed-cal')).toBeNull()
    // Due at the next sync, not six hours on.
    expect(db.prepare("SELECT subscription_refreshed_at FROM calendars WHERE id = 'feed-cal'").get()).toEqual({
      subscription_refreshed_at: null
    })
    expect(tokens.getSyncToken('google-cal')).toBe('google-token')
  })
})
