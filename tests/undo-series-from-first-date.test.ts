import { describe, it, expect, vi } from 'vitest'
import { undoForScopedDelete } from '../src/renderer/src/hooks/use-event-commands'
import type { XrncalAPI } from '../src/shared/ipc-contract'
import type { CalendarEvent } from '../src/shared/event-model'

/**
 * Undo of "delete this and following". From a series' first date that
 * deleted the whole series (EventsRepo.deleteRecurringScope), so the undo
 * brings the series back as the undo of "delete all" does; an update of its
 * rule, as from a later date, failed on a series no longer there.
 */
const SERIES: CalendarEvent = {
  id: 'series',
  calendarId: 'cal',
  uid: 'series@example.com',
  title: 'Standup',
  dtStartUtc: '2026-08-03T09:00:00.000Z',
  dtEndUtc: '2026-08-03T09:30:00.000Z',
  tzid: 'UTC',
  allDay: false,
  rrule: 'FREQ=WEEKLY;BYDAY=MO',
  dirty: false,
  isDeleted: false,
  createdAt: '',
  updatedAt: ''
}

describe('undoing "delete this and following"', () => {
  const api = () => {
    const restore = vi.fn(async () => SERIES)
    const update = vi.fn(async () => SERIES)
    return { restore, update, events: { restore, update } as unknown as XrncalAPI['events'] }
  }
  const snapshot = { event: SERIES, exceptions: [] }

  it('brings the series back when it was deleted from its first date', async () => {
    const { events, restore, update } = api()
    await undoForScopedDelete(events, snapshot, SERIES.dtStartUtc, 'future')()
    expect(restore).toHaveBeenCalledWith(snapshot)
    expect(update).not.toHaveBeenCalled()
  })

  it('gives the series its old rule back when it was ended at a later date', async () => {
    const { events, restore, update } = api()
    await undoForScopedDelete(events, snapshot, '2026-08-17T09:00:00.000Z', 'future')()
    expect(update).toHaveBeenCalledWith('series', { rrule: 'FREQ=WEEKLY;BYDAY=MO' })
    expect(restore).not.toHaveBeenCalled()
  })
})
