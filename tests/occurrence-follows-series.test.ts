import { describe, it, expect, beforeEach } from 'vitest'
import { DateTime } from 'luxon'
import { createSqliteDriver, type ISqliteDatabase } from '../src/main/db/sqlite-driver'
import { runMigrations, seedDefaultData } from '../src/main/db/database'
import { CalendarsRepo } from '../src/main/db/repos/calendars-repo'
import { EventsRepo } from '../src/main/db/repos/events-repo'
import type { UpdateEventInput } from '../src/shared/event-model'

/**
 * One occurrence changed on its own keeps of the series only what it was not
 * given. The editor sends every occurrence's title, and a drag its notes and
 * place as well - the series' own, unchanged - and the override stored them,
 * so renaming the series afterwards skipped that date. A drag sends no
 * colour, and the override's own colour was cleared by it.
 */
describe('an occurrence changed on its own', () => {
  let db: ISqliteDatabase
  let repo: EventsRepo
  let cal: string

  beforeEach(() => {
    db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    repo = new EventsRepo(db)
    cal = new CalendarsRepo(db).createCalendar({ name: 'Work', color: '#8b5cf6' }).id
  })

  /** Mondays at 09:00 UTC from 5 October, in blue. */
  const standup = (extra: { allDay?: boolean; dtEndUtc?: string } = {}): string =>
    repo.createEvent({
      calendarId: cal,
      title: 'Standup',
      notes: 'Agenda',
      location: 'Room 1',
      color: '#4f46e5',
      dtStartUtc: '2026-10-05T09:00:00.000Z',
      dtEndUtc: '2026-10-05T09:30:00.000Z',
      rrule: 'FREQ=WEEKLY',
      ...extra
    }).id

  const twelfth = (id: string, updateInput: UpdateEventInput): void => {
    repo.updateRecurringScope({ masterEventId: id, originalStartUtc: '2026-10-12T09:00:00.000Z', scope: 'this', updateInput })
  }

  const october = (): string[] =>
    repo
      .queryEventsByRange([cal], '2026-10-01T00:00:00.000Z', '2026-10-20T00:00:00.000Z')
      .map(
        (o) =>
          `${DateTime.fromISO(o.startUtc, { zone: 'utc' }).toFormat(o.allDay ? 'dd' : 'dd HH:mm')} ${o.title} [${o.notes ?? ''}|${o.location ?? ''}|${o.color ?? ''}]`
      )

  it('takes up a later rename of the series when it was moved from the editor', () => {
    const id = standup()
    // What the editor sends for an occurrence moved to 10:00: its text and colour as they were.
    twelfth(id, {
      title: 'Standup',
      notes: 'Agenda',
      location: 'Room 1',
      color: '#4f46e5',
      dtStartUtc: '2026-10-12T10:00:00.000Z',
      dtEndUtc: '2026-10-12T10:30:00.000Z',
      tzid: 'UTC',
      allDay: false
    })

    repo.updateRecurringScope({
      masterEventId: id,
      originalStartUtc: '2026-10-05T09:00:00.000Z',
      scope: 'all',
      updateInput: { title: 'Daily standup', notes: 'New agenda', location: 'Room 2', color: '#e11d48' }
    })

    expect(october()).toEqual([
      '05 09:00 Daily standup [New agenda|Room 2|#e11d48]',
      '12 10:00 Daily standup [New agenda|Room 2|#e11d48]',
      '19 09:00 Daily standup [New agenda|Room 2|#e11d48]'
    ])
  })

  it('takes up a later rename of the series when it was dragged', () => {
    const id = standup()
    // What a drag sends (use-event-commands): the occurrence's text, its new times, no colour.
    twelfth(id, {
      title: 'Standup',
      notes: 'Agenda',
      location: 'Room 1',
      dtStartUtc: '2026-10-13T09:00:00.000Z',
      dtEndUtc: '2026-10-13T09:30:00.000Z',
      tzid: 'UTC',
      allDay: false
    })

    repo.updateEvent(id, { title: 'Daily standup', location: 'Room 2' })

    expect(october()).toEqual([
      '05 09:00 Daily standup [Agenda|Room 2|#4f46e5]',
      '13 09:00 Daily standup [Agenda|Room 2|#4f46e5]',
      '19 09:00 Daily standup [Agenda|Room 2|#4f46e5]'
    ])
  })

  it('keeps its own colour when it is dragged', () => {
    const id = standup()
    twelfth(id, { title: 'Standup', color: '#e11d48', dtStartUtc: '2026-10-12T09:00:00.000Z', dtEndUtc: '2026-10-12T09:30:00.000Z' })

    twelfth(id, {
      title: 'Standup',
      notes: 'Agenda',
      location: 'Room 1',
      dtStartUtc: '2026-10-12T11:00:00.000Z',
      dtEndUtc: '2026-10-12T11:30:00.000Z',
      tzid: 'UTC',
      allDay: false
    })

    expect(october()[1]).toBe('12 11:00 Standup [Agenda|Room 1|#e11d48]')
  })

  it('keeps its own text, times and all-day flag when a save does not send them', () => {
    const id = standup({ allDay: true, dtEndUtc: '2026-10-05T23:59:59.999Z' })
    // One week of the all-day series dropped onto the grid at 14:00, and renamed.
    twelfth(id, {
      title: 'Offsite',
      dtStartUtc: '2026-10-12T14:00:00.000Z',
      dtEndUtc: '2026-10-12T15:00:00.000Z',
      tzid: 'UTC',
      allDay: false
    })

    twelfth(id, { notes: 'Bring laptops' })

    expect(october()).toEqual([
      '05 Standup [Agenda|Room 1|#4f46e5]',
      '12 14:00 Offsite [Bring laptops|Room 1|#4f46e5]',
      '19 Standup [Agenda|Room 1|#4f46e5]'
    ])
    // And its own title stays its own through a rename of the series.
    repo.updateEvent(id, { title: 'Daily standup' })
    expect(october()[1]).toBe('12 14:00 Offsite [Bring laptops|Room 1|#4f46e5]')
  })

  it('stores nothing of the series that it was sent unchanged', () => {
    const id = standup()
    twelfth(id, {
      title: 'Standup',
      notes: 'Agenda',
      location: 'Room 1',
      color: '#4F46E5',
      dtStartUtc: '2026-10-12T10:00:00.000Z',
      dtEndUtc: '2026-10-12T10:30:00.000Z'
    })

    expect(
      db.prepare('SELECT title, notes, location, color FROM event_exceptions WHERE master_event_id = ?').get(id)
    ).toEqual({ title: null, notes: null, location: null, color: null })
  })
})
