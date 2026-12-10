import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appLinkIn, queueLink, readAppLink, setLinkNotifier, takeLink } from '../src/main/app-links'
import { closeDatabase, initDatabase } from '../src/main/db/database'
import type { ISqliteDatabase } from '../src/main/db/sqlite-driver'
import { EventsRepo } from '../src/main/db/repos/events-repo'
import { CalendarsRepo } from '../src/main/db/repos/calendars-repo'

const CALENDAR = 'calendar-local-default'

describe('reading an xrncal: link', () => {
  it('takes an event by its UID and start, and a day', () => {
    expect(readAppLink('xrncal://event/dent%40example.com?at=2026-12-16T09%3A00%3A00%2B11%3A00')).toEqual({
      kind: 'event', uid: 'dent@example.com', at: '2026-12-16T09:00:00+11:00'
    })
    expect(readAppLink('xrncal://event/urn%3Auuid%3A1%2F2%3F?at=2026-12-16')).toEqual({ kind: 'event', uid: 'urn:uuid:1/2?', at: '2026-12-16' })
    expect(readAppLink('xrncal://event/a')).toEqual({ kind: 'event', uid: 'a', at: null })
    expect(readAppLink('xrncal://day/2026-12-16')).toEqual({ kind: 'day', day: '2026-12-16' })
  })

  it('takes nothing else, whatever it asks for', () => {
    for (const link of [
      'xrncal:', 'xrncal://', 'xrncal://day', 'xrncal://day/', 'xrncal://day/today', 'xrncal://day/2026-02-30', 'xrncal://day/9999-01-01', 'xrncal://day/0000-01-01',
      'xrncal://day/2026-12-16/delete', 'xrncal://event', 'xrncal://event/', 'xrncal://event/a/b', 'xrncal://event/a%0Ab', 'xrncal://event/a%zz',
      `xrncal://event/${'a'.repeat(256)}`, `xrncal://event/a?x=${'a'.repeat(5000)}`, 'xrncal://event/a?at=', 'xrncal://event/a?at=soon', 'xrncal://event/a?at=2026-12-16T09:00:00',
      'xrncal://event/a?at=2026-12-16T29:00:00Z', 'xrncal://new/lunch', 'xrncal://delete/a', 'xrncal://alex:pw@day/2026-12-16', 'xrncal://day:99/2026-12-16',
      'xrncal:day/2026-12-16', 'xrncal:///day/2026-12-16', 'https://day/2026-12-16', 'file:///day/2026-12-16', 'javascript:alert(1)', 'not a link'
    ]) {
      expect(readAppLink(link), link).toBeNull()
    }
  })

  it('is found on a command line by its scheme alone', () => {
    expect(appLinkIn(['xrncal', '--appimage-extract-and-run', 'XRNCAL://day/2026-12-16'])).toBe('XRNCAL://day/2026-12-16')
    expect(appLinkIn(['xrncal', 'invite.ics', 'webcal://x.example', '--x=xrncal://day/2026-12-16'])).toBeUndefined()
  })
})

describe('what a link shows', () => {
  let db: ISqliteDatabase
  let repo: EventsRepo
  const event = (uid: string, start: string, end: string, more: Record<string, unknown> = {}): string =>
    repo.createEvent({ calendarId: CALENDAR, uid, title: uid, dtStartUtc: start, dtEndUtc: end, tzid: 'UTC', ...more }).id
  const show = (link: string): ReturnType<typeof takeLink> => {
    queueLink(link)
    return takeLink((uid, at) => repo.findOccurrence(uid, at, new Date('2026-12-10T00:00:00Z')))
  }

  beforeEach(() => {
    db = initDatabase(':memory:')
    repo = new EventsRepo(db)
  })
  afterEach(() => {
    setLinkNotifier(() => {})
    closeDatabase()
  })

  it('is taken once, the last one opened, and the window is told', () => {
    const told: string[] = []
    setLinkNotifier(() => told.push('link'))
    queueLink(undefined)
    queueLink('xrncal://delete/a')
    expect(told).toEqual([])
    queueLink('xrncal://day/2026-12-16')
    queueLink('xrncal://day/2026-12-17')
    expect(told).toHaveLength(2)
    expect(takeLink(() => null)).toEqual({ day: '2026-12-17' })
    expect(takeLink(() => null)).toBeNull()
  })

  it('is the event on its day, even one that has moved since', () => {
    const id = event('dent@example.com', '2026-12-16T01:00:00.000Z', '2026-12-16T02:00:00.000Z')
    for (const at of ['?at=2026-12-16T12:00:00%2B11:00', '?at=2026-12-09T12:00:00Z', '']) {
      const shown = show(`xrncal://event/dent%40example.com${at}`)
      expect(shown?.occurrence).toMatchObject({ eventId: id, startUtc: '2026-12-16T01:00:00.000Z', isRecurring: false })
      const start = new Date('2026-12-16T01:00:00.000Z')
      expect(shown?.day).toBe(`2026-12-${start.getDate()}`)
    }
  })

  it('is the date of a series it was made for, and an all-day event on its own date', () => {
    event('standup', '2026-11-02T09:00:00.000Z', '2026-11-02T09:15:00.000Z', { rrule: 'FREQ=WEEKLY' })
    expect(show('xrncal://event/standup?at=2026-11-23T20:00:00%2B11:00')?.occurrence).toMatchObject({ startUtc: '2026-11-23T09:00:00.000Z', isRecurring: true })
    // The one nearest to now without a date.
    expect(show('xrncal://event/standup')?.occurrence?.startUtc).toBe('2026-12-07T09:00:00.000Z')
    event('trip', '2026-12-20T00:00:00.000Z', '2026-12-21T00:00:00.000Z', { allDay: true })
    expect(show('xrncal://event/trip?at=2026-12-20')).toMatchObject({ day: '2026-12-20', occurrence: { allDay: true } })
  })

  it('is the row starting then when two share the UID, and the shown calendar’s when both do', () => {
    const calendars = new CalendarsRepo(db)
    const hidden = calendars.createCalendar({ name: 'Hidden', color: '#000000' }).id
    calendars.updateCalendar(hidden, { isVisible: false })
    const [start, end] = ['2026-12-16T01:00:00.000Z', '2026-12-16T02:00:00.000Z']
    event('same', start, end, { calendarId: hidden })
    const first = event('same', start, end)
    event('same', start, end, { calendarId: hidden })
    const second = event('same', '2026-12-18T01:00:00.000Z', '2026-12-18T02:00:00.000Z')
    expect(show('xrncal://event/same?at=2026-12-16T01:00:00Z')?.occurrence?.eventId).toBe(first)
    expect(show('xrncal://event/same?at=2026-12-18T01:00:00Z')?.occurrence?.eventId).toBe(second)
  })

  it('is the day alone for an event that is not here, and nothing without one', () => {
    const id = event('gone', '2026-12-16T12:00:00.000Z', '2026-12-16T13:00:00.000Z')
    repo.deleteEvent(id)
    expect(show('xrncal://event/gone?at=2026-12-16')).toEqual({ day: '2026-12-16' })
    expect(show("xrncal://event/'%20OR%201%3D1%20--?at=2026-12-16")).toEqual({ day: '2026-12-16' })
    expect(show('xrncal://event/gone')).toBeNull()
  })
})
