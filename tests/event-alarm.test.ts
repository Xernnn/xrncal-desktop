import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { Calendar, CalendarEvent, EventException } from '@shared/event-model'
import { parseAlarmColumn, serializeAlarm } from '@shared/event-alarm'
import { closeDatabase, initDatabase, runMigrations } from '@main/db/database'
import { CalendarsRepo } from '@main/db/repos/calendars-repo'
import { EventsRepo } from '@main/db/repos/events-repo'
import { generateIcs } from '@main/ics/write-ics'
import { parseForeignIcs, parseIcsContent } from '@main/ics/parse-ics'
import { mergeServerCopy } from '@main/ics/merge-ics'

const calendar = { id: 'c', name: 'Work' } as Calendar
const lecture: CalendarEvent = {
  id: 'e', calendarId: 'c', uid: 'e@example.com', title: 'Lecture',
  dtStartUtc: '2026-12-14T02:00:00.000Z', dtEndUtc: '2026-12-14T03:00:00.000Z', tzid: 'UTC', allDay: false,
  rrule: 'FREQ=WEEKLY', dirty: false, isDeleted: false, createdAt: '', updatedAt: ''
}
const moved: EventException = {
  id: 'x', masterEventId: 'e', originalStartUtc: '2026-12-21T02:00:00.000Z', isCancelled: false,
  dtStartUtc: '2026-12-21T01:00:00.000Z', dtEndUtc: '2026-12-21T02:00:00.000Z', createdAt: '', updatedAt: ''
}
const hour = { minutesBefore: 60, place: 'phone' } as const
const early = { minutesBefore: 75, place: 'both' } as const

describe("an event's alarm in iCalendar", () => {
  it("is written as the phone writes it, and read back from the phone's own line", () => {
    const ics = generateIcs(calendar, [{ ...lecture, alarm: early }])
    expect(ics).toContain('X-XRNCAL-ALARM;X-RINGS=BOTH:-PT1H15M')
    expect(parseIcsContent(ics, 'c').events[0].alarm).toEqual(early)
    const atStart = generateIcs(calendar, [{ ...lecture, alarm: { minutesBefore: 0, place: 'watch' } }])
    expect(parseIcsContent(atStart, 'c').events[0].alarm).toEqual({ minutesBefore: 0, place: 'watch' })
  })

  it('is never a VALARM, and an all-day event has none', () => {
    expect(generateIcs(calendar, [{ ...lecture, alarm: hour }])).not.toContain('VALARM')
    expect(generateIcs(calendar, [{ ...lecture, allDay: true, alarm: hour }])).not.toContain('X-XRNCAL-ALARM')
  })

  it('reads an alarm after the start, or one it cannot make out, as none', () => {
    const ics = generateIcs(calendar, [{ ...lecture, alarm: hour }])
    expect(parseIcsContent(ics.replace(':-PT1H', ':PT1H'), 'c').events[0].alarm).toBeNull()
    expect(parseIcsContent(ics.replace(':-PT1H', ':soon'), 'c').events[0].alarm).toBeNull()
  })

  it("gives a changed date its own alarm, else the series'", () => {
    const follows = parseIcsContent(generateIcs(calendar, [{ ...lecture, alarm: hour }], [moved]), 'c')
    expect(follows.exceptions[0].alarm).toEqual(hour)
    const own = parseIcsContent(generateIcs(calendar, [{ ...lecture, alarm: hour }], [{ ...moved, alarm: null }]), 'c')
    expect(own.exceptions[0].alarm).toBeNull()
  })

  it('is left out of a file or feed from someone else', () => {
    const ics = generateIcs(calendar, [{ ...lecture, alarm: hour }], [{ ...moved, alarm: early }])
    const { events, exceptions } = parseForeignIcs(ics, 'c')
    expect([events[0].alarm, exceptions[0].alarm]).toEqual([undefined, undefined])
  })

  it("keeps the server's while it is not known here, and takes it off once it is none", () => {
    const server = generateIcs(calendar, [{ ...lecture, alarm: early }])
    const unknown = mergeServerCopy(generateIcs(calendar, [lecture]), server, { alarmKnown: false })
    expect(parseIcsContent(unknown, 'c').events[0].alarm).toEqual(early)
    const none = mergeServerCopy(generateIcs(calendar, [{ ...lecture, alarm: null }]), server, { alarmKnown: true })
    expect(parseIcsContent(none, 'c').events[0].alarm).toBeNull()
  })
})

describe("an event's alarm in the database", () => {
  let repo: EventsRepo
  let calendarId: string
  beforeEach(() => {
    closeDatabase()
    const db = initDatabase(':memory:')
    repo = new EventsRepo(db)
    calendarId = new CalendarsRepo(db).createCalendar({ name: 'Work', color: '#7c9cbf' }).id
  })
  afterEach(() => closeDatabase())
  const create = (alarm?: typeof hour | typeof early | null) => {
    const { calendarId: _c, ...rest } = lecture
    return repo.createEvent({ ...rest, uid: undefined, calendarId, alarm })
  }

  it('tells none from not known', () => {
    expect(parseAlarmColumn(serializeAlarm(null))).toBeNull()
    expect(parseAlarmColumn(serializeAlarm(undefined))).toBeUndefined()
    expect(create().alarm).toBeUndefined()
    expect(create(null).alarm).toBeNull()
  })

  it('stays through an edit that does not touch it', () => {
    const e = create(hour)
    expect(repo.updateEvent(e.id, { title: 'Lab' }).alarm).toEqual(hour)
    expect(repo.updateEvent(e.id, { alarm: null }).alarm).toBeNull()
  })

  it('set on one date rings on that date alone, and the others follow the series', () => {
    const e = create(hour)
    const date = moved.originalStartUtc
    repo.updateRecurringScope({ masterEventId: e.id, originalStartUtc: date, scope: 'this', updateInput: { alarm: early } })
    expect(repo.getEventById(e.id)!.event.alarm).toEqual(hour)
    expect(repo.getEventById(e.id)!.exceptions[0].alarm).toEqual(early)
    // Moving it later leaves its alarm; one the same as the series' follows it.
    repo.updateRecurringScope({ masterEventId: e.id, originalStartUtc: date, scope: 'this', updateInput: { title: 'Lab' } })
    expect(repo.getEventById(e.id)!.exceptions[0].alarm).toEqual(early)
    repo.updateRecurringScope({ masterEventId: e.id, originalStartUtc: date, scope: 'this', updateInput: { alarm: hour } })
    expect(repo.getEventById(e.id)!.exceptions[0].alarm).toBeUndefined()
  })

  it('goes with the rest of a series split off, a copy, and an event brought back', () => {
    const e = create(hour)
    const copy = repo.copyEvent({ sourceEventId: e.id, dtStartUtc: e.dtStartUtc, dtEndUtc: e.dtEndUtc })
    expect(copy.alarm).toEqual(hour)
    expect(repo.restoreEvent({ event: { ...e, id: 'gone' }, exceptions: [{ ...moved, alarm: null }] }).alarm).toEqual(hour)
    repo.updateRecurringScope({ masterEventId: e.id, originalStartUtc: moved.originalStartUtc, scope: 'future', updateInput: { title: 'Lab' } })
    const tail = repo.queryEventsByCalendar(calendarId).find((x) => x.title === 'Lab')!
    expect(tail.alarm).toEqual(hour)
  })
})

describe('the upgrade', () => {
  afterEach(() => closeDatabase())
  it('reads again only the calendars whose stored copies hold an alarm', () => {
    closeDatabase()
    const db = initDatabase(':memory:')
    const calendars = new CalendarsRepo(db)
    const repo = new EventsRepo(db)
    const ids = [generateIcs(calendar, [{ ...lecture, alarm: hour }]), generateIcs(calendar, [lecture])].map((ics) => {
      const id = calendars.createCalendar({ name: 'Work', color: '#7c9cbf' }).id
      const e = repo.createEvent({ calendarId: id, title: 'Lecture', dtStartUtc: lecture.dtStartUtc, dtEndUtc: lecture.dtEndUtc })
      db.prepare('INSERT INTO event_sources (event_id, ics) VALUES (?, ?)').run(e.id, ics)
      db.prepare("INSERT OR REPLACE INTO sync_state (calendar_id, sync_token) VALUES (?, 'token')").run(id)
      return id
    })
    db.exec('ALTER TABLE events DROP COLUMN alarm; ALTER TABLE event_exceptions DROP COLUMN alarm; ALTER TABLE reminder_state DROP COLUMN due_at')
    db.prepare('DELETE FROM schema_migrations WHERE version >= 36').run()
    runMigrations(db)
    const token = (id: string) => db.prepare('SELECT sync_token AS t FROM sync_state WHERE calendar_id = ?').get<{ t: string | null }>(id)!.t
    expect(ids.map(token)).toEqual([null, 'token'])
  })
})
