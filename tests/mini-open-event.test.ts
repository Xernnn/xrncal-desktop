import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A click on an event in the mini window brought the main window up and left
 * the event to be found again. It opens that event now, the way an xrncal: link
 * does: held in main until the window, which may still have to load, takes it.
 */

const handlers = new Map<string, (...args: unknown[]) => unknown>()

vi.mock('electron', async () => {
  const stub = await vi.importActual<Record<string, unknown>>('./stubs/electron')
  return {
    ...stub,
    ipcMain: {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn),
      on: () => undefined,
      removeHandler: () => undefined
    }
  }
})

const { initDatabase, closeDatabase } = await import('../src/main/db/database')
const { EventsRepo } = await import('../src/main/db/repos/events-repo')
const { CalendarsRepo } = await import('../src/main/db/repos/calendars-repo')
const { registerMiniIpcHandlers } = await import('../src/main/mini-window')
const { registerCalendarIpcHandlers } = await import('../src/main/ipc/calendar-ipc')
const { setLinkNotifier } = await import('../src/main/app-links')
const { IPC_CHANNELS } = await import('../src/shared/ipc-contract')

const CALENDAR = 'calendar-local-default'

describe('an event picked in the mini window', () => {
  let repo: InstanceType<typeof EventsRepo>
  let calls: string[]

  const pick = (...args: unknown[]) => handlers.get(IPC_CHANNELS.MINI.OPEN_EVENT)!({}, ...args)
  const take = () =>
    handlers.get(IPC_CHANNELS.LINK.TAKE)!({}) as { day: string; occurrence?: { eventId: string; startUtc: string } } | null
  const add = (uid: string, start: string, end: string, more: Record<string, unknown> = {}): string =>
    repo.createEvent({ calendarId: CALENDAR, uid, title: uid, dtStartUtc: start, dtEndUtc: end, tzid: 'UTC', ...more }).id

  beforeEach(() => {
    repo = new EventsRepo(initDatabase(':memory:'))
    calls = []
    registerCalendarIpcHandlers()
    registerMiniIpcHandlers(() => calls.push('window'))
    setLinkNotifier(() => calls.push('told'))
  })
  afterEach(() => {
    take()
    setLinkNotifier(() => undefined)
    closeDatabase()
  })

  it('opens in the main window, brought up first, and waits there until it is taken', () => {
    const id = add('dent@example.com', '2026-12-16T12:00:00.000Z', '2026-12-16T13:00:00.000Z')
    pick(id, '2026-12-16T12:00:00.000Z')
    expect(calls).toEqual(['window', 'told'])
    expect(take()?.occurrence).toMatchObject({ eventId: id, startUtc: '2026-12-16T12:00:00.000Z' })
    expect(take()).toBeNull()
  })

  it('is the date picked of a repeating event, a moved one where it was moved to', () => {
    const id = add('standup', '2026-11-02T09:00:00.000Z', '2026-11-02T09:15:00.000Z', { rrule: 'FREQ=DAILY' })
    repo.upsertException({
      masterEventId: id,
      originalStartUtc: '2026-12-15T09:00:00.000Z',
      isCancelled: false,
      dtStartUtc: '2026-12-15T14:00:00.000Z',
      dtEndUtc: '2026-12-15T14:15:00.000Z'
    })
    pick(id, '2026-12-16T09:00:00.000Z')
    expect(take()?.occurrence).toMatchObject({ eventId: id, startUtc: '2026-12-16T09:00:00.000Z', isRecurring: true })
    pick(id, '2026-12-15T14:00:00.000Z')
    expect(take()?.occurrence).toMatchObject({ startUtc: '2026-12-15T14:00:00.000Z', isException: true })
  })

  it('is the row picked when the same invitation is in two calendars', () => {
    const other = new CalendarsRepo(repo['db']).createCalendar({ name: 'Other', color: '#000000' }).id
    const [start, end] = ['2026-12-16T12:00:00.000Z', '2026-12-16T13:00:00.000Z']
    const ids = [add('same', start, end), add('same', start, end, { calendarId: other })]
    for (const id of ids) {
      pick(id, start)
      expect(take()?.occurrence?.eventId).toBe(id)
    }
  })

  it('is the calendar alone when it was deleted meanwhile, and refused when it names nothing', () => {
    const id = add('gone', '2026-12-16T12:00:00.000Z', '2026-12-16T13:00:00.000Z')
    repo.deleteEvent(id)
    pick(id, '2026-12-16T12:00:00.000Z')
    expect(calls).toEqual(['window'])
    expect(take()).toBeNull()
    for (const args of [[], [id], [id, 'soon'], [{ id }, '2026-12-16T12:00:00.000Z'], [id, 5]]) {
      expect(() => pick(...args)).toThrow('Which event?')
    }
    expect(calls).toEqual(['window'])
  })
})
