import { beforeEach, describe, expect, it } from 'vitest'
import { createSqliteDriver, type ISqliteDatabase } from '../src/main/db/sqlite-driver'
import { runMigrations, seedDefaultData } from '../src/main/db/database'
import { EventsRepo } from '../src/main/db/repos/events-repo'
import { CalendarsRepo } from '../src/main/db/repos/calendars-repo'
import { savedWithUndo } from '../src/shared/save-undo'
import type { RecurringEditScope, UpdateEventInput } from '../src/shared/event-model'

/**
 * Ctrl+Z after a save in the editor. Only moves, copies and deletes could be
 * undone, so a wrong time saved over the right one had to be typed again.
 */
const CAL = 'calendar-local-default'

describe('undoing a save', () => {
  let db: ISqliteDatabase
  let repo: EventsRepo

  beforeEach(() => {
    db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    repo = new EventsRepo(db)
  })

  /** The repo as the renderer reaches it. */
  const events = {
    getById: async (id: string) => repo.getEventById(id),
    undoSave: async (saved: Parameters<EventsRepo['undoSave']>[0]) => repo.undoSave(saved)
  }
  const update = (id: string, input: UpdateEventInput) =>
    savedWithUndo(events, id, async () => {
      repo.updateEvent(id, input)
      return {}
    })
  const updateScope = (masterEventId: string, originalStartUtc: string, scope: RecurringEditScope, updateInput: UpdateEventInput) =>
    savedWithUndo(events, masterEventId, async () =>
      repo.updateRecurringScope({ masterEventId, originalStartUtc, scope, updateInput })
    )

  const single = () =>
    repo.createEvent({
      calendarId: CAL,
      title: 'Dentist',
      location: 'Main St',
      dtStartUtc: '2026-04-01T09:00:00.000Z',
      dtEndUtc: '2026-04-01T10:00:00.000Z',
      reminders: [{ minutesBefore: 15 }]
    })
  const weekly = () =>
    repo.createEvent({
      calendarId: CAL,
      title: 'Standup',
      dtStartUtc: '2026-04-01T09:00:00.000Z',
      dtEndUtc: '2026-04-01T09:30:00.000Z',
      rrule: 'FREQ=WEEKLY;COUNT=6'
    })
  const shown = () =>
    repo
      .queryEventsByRange([CAL], '2026-03-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z')
      .map((o) => [o.title, o.startUtc, o.endUtc, o.location])
  const asProvider = (type: string) => {
    db.prepare("UPDATE accounts SET type = ? WHERE id = (SELECT account_id FROM calendars WHERE id = ?)").run(type, CAL)
  }

  it('puts back every field the save changed', async () => {
    const evt = single()
    const undo = await update(evt.id, {
      title: 'Dentist (moved)',
      location: '',
      notes: 'Bring the card',
      color: '#0b8043',
      meetingUrl: 'https://meet.example.com/a',
      dtStartUtc: '2026-04-02T11:00:00.000Z',
      dtEndUtc: '2026-04-02T12:00:00.000Z',
      rrule: 'FREQ=DAILY',
      reminders: [],
      attendees: [{ email: 'alex@example.com' }]
    })
    await undo!()

    const back = repo.getEventById(evt.id)!.event
    expect({ ...back, updatedAt: '', attendees: [] }).toEqual({ ...evt, updatedAt: '', attendees: [] })
    expect(back.attendees).toEqual([])
    expect(back.dirty).toBe(true)
  })

  it('leaves what came in since for a field the save did not touch', async () => {
    const evt = single()
    const undo = await update(evt.id, { title: 'Wrong' })
    db.prepare("UPDATE events SET location = 'Side St' WHERE id = ?").run(evt.id)
    await undo!()
    expect(repo.getEventById(evt.id)!.event).toMatchObject({ title: 'Dentist', location: 'Side St' })
  })

  it('has nothing to undo after a save that changed nothing', async () => {
    const evt = single()
    expect(await update(evt.id, { title: 'Dentist' })).toBeUndefined()
  })

  it('takes an event back to the calendar it was in', async () => {
    const other = new CalendarsRepo(db).createCalendar({ name: 'Work', color: '#8b5cf6' })
    const evt = single()
    const undo = await update(evt.id, { calendarId: other.id })
    await undo!()
    expect(repo.getEventById(evt.id)!.event.calendarId).toBe(CAL)
  })

  it('puts a whole series back on its dates, the changed and deleted ones too', async () => {
    const evt = weekly()
    repo.upsertException({ masterEventId: evt.id, originalStartUtc: '2026-04-08T09:00:00.000Z', isCancelled: true })
    repo.upsertException({
      masterEventId: evt.id,
      originalStartUtc: '2026-04-15T09:00:00.000Z',
      isCancelled: false,
      title: 'Demo',
      dtStartUtc: '2026-04-16T13:00:00.000Z',
      dtEndUtc: '2026-04-16T14:00:00.000Z'
    })
    const before = shown()
    const undo = await updateScope(evt.id, evt.dtStartUtc, 'all', {
      dtStartUtc: '2026-04-02T15:00:00.000Z',
      dtEndUtc: '2026-04-02T16:00:00.000Z'
    })
    expect(shown()).not.toEqual(before)
    await undo!()
    expect(shown()).toEqual(before)
    expect(repo.getEventById(evt.id)!.exceptions.map((ex) => ex.originalStartUtc)).toEqual([
      '2026-04-08T09:00:00.000Z',
      '2026-04-15T09:00:00.000Z'
    ])
  })

  it('joins a series that "this and following" split', async () => {
    const evt = weekly()
    repo.upsertException({
      masterEventId: evt.id,
      originalStartUtc: '2026-04-29T09:00:00.000Z',
      isCancelled: false,
      title: 'Demo'
    })
    const before = shown()
    const undo = await updateScope(evt.id, '2026-04-15T09:00:00.000Z', 'future', {
      title: 'Sync',
      dtStartUtc: '2026-04-15T10:00:00.000Z',
      dtEndUtc: '2026-04-15T10:30:00.000Z'
    })
    expect(shown().filter(([title]) => title === 'Sync')).toHaveLength(3)
    await undo!()
    expect(shown()).toEqual(before)
    expect(repo.getEventById(evt.id)!.event.rrule).toBe('FREQ=WEEKLY;COUNT=6')
  })

  describe('of one date', () => {
    const DATE = '2026-04-15T09:00:00.000Z'
    const later = { title: 'Late', dtStartUtc: '2026-04-15T12:00:00.000Z', dtEndUtc: '2026-04-15T12:30:00.000Z' }

    it('returns it to the series, which CalDAV gets again without it', async () => {
      asProvider('caldav')
      const evt = weekly()
      const before = shown()
      const undo = await updateScope(evt.id, DATE, 'this', later)
      db.prepare('UPDATE event_exceptions SET dirty = 0').run()
      db.prepare('UPDATE events SET dirty = 0').run()
      await undo!()
      expect(shown()).toEqual(before)
      expect(repo.getEventById(evt.id)).toMatchObject({ exceptions: [], event: { dirty: true } })
    })

    it('sends Google the date as the series has it', async () => {
      asProvider('google')
      const evt = weekly()
      const before = shown()
      const undo = await updateScope(evt.id, DATE, 'this', later)
      db.prepare('UPDATE event_exceptions SET dirty = 0').run()
      await undo!()
      expect(shown()).toEqual(before)
      expect(db.prepare('SELECT title, dirty FROM event_exceptions').all()).toEqual([{ title: null, dirty: 1 }])
    })

    it('goes back to the change it had before', async () => {
      const evt = weekly()
      await updateScope(evt.id, DATE, 'this', later)
      const before = shown()
      const undo = await updateScope(evt.id, DATE, 'this', { title: 'Later still' })
      await undo!()
      expect(shown()).toEqual(before)
    })

    it('comes back from the calendar it was put in', async () => {
      const other = new CalendarsRepo(db).createCalendar({ name: 'Work', color: '#8b5cf6' })
      const evt = weekly()
      const before = shown()
      const undo = await updateScope(evt.id, DATE, 'this', { ...later, calendarId: other.id })
      expect(shown()).toHaveLength(before.length - 1)
      await undo!()
      expect(shown()).toEqual(before)
      expect(repo.queryEventsByCalendar(other.id).filter((e) => !e.isDeleted)).toEqual([])
    })
  })

  it('says so when the event has gone since', async () => {
    const evt = single()
    const undo = await update(evt.id, { title: 'Wrong' })
    db.prepare('DELETE FROM events WHERE id = ?').run(evt.id)
    await expect(undo!()).rejects.toThrow(/Event not found/)
  })
})
