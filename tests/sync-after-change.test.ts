import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import type { SyncResult } from '../src/shared/event-model'

/**
 * A change saved here starts a sync, so the phone has it within seconds. One
 * saved while a sync was already running joined that round, which may have
 * sent its calendar already: the change then waited for the next poll - ten
 * minutes once the window was closed to the tray, which is what follows an
 * edit more often than not. It now gets one more round straight after.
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

const { initDatabase } = await import('../src/main/db/database')
const { CalDavSyncEngine } = await import('../src/main/sync/caldav-sync-engine')
const { SyncWorker } = await import('../src/main/sync/sync-worker')
const { registerAuthSyncIpcHandlers, getSyncWorker } = await import('../src/main/ipc/auth-sync-ipc')
const { registerCalendarIpcHandlers } = await import('../src/main/ipc/calendar-ipc')
const { IPC_CHANNELS } = await import('../src/shared/ipc-contract')

// No poll loop: each round here is started by the test.
vi.spyOn(SyncWorker.prototype, 'start').mockImplementation(() => undefined)

initDatabase(':memory:')

const round = (pulledCount: number): SyncResult => ({ success: true, pulledCount, pushedCount: 0, errorCount: 0 })

function heldRound(result: SyncResult): { promise: Promise<SyncResult>; finish: () => void } {
  let finish!: () => void
  const promise = new Promise<SyncResult>((resolve) => {
    finish = () => resolve(result)
  })
  return { promise, finish }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const createEvent = (title: string) =>
  handlers.get(IPC_CHANNELS.EVENT.CREATE)!({}, {
    calendarId: 'calendar-local-default',
    title,
    dtStartUtc: '2026-12-04T09:00:00.000Z',
    dtEndUtc: '2026-12-04T10:00:00.000Z'
  })

describe('a change saved while a sync is running', () => {
  beforeAll(() => {
    registerAuthSyncIpcHandlers()
    registerCalendarIpcHandlers()
  })

  let caldav: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    caldav = vi.spyOn(CalDavSyncEngine.prototype, 'syncAll')
  })

  afterEach(() => {
    caldav.mockRestore()
  })

  it('is synced by a round of its own once that one ends', async () => {
    const running = heldRound(round(0))
    caldav.mockImplementationOnce(() => running.promise).mockResolvedValue(round(0))

    void getSyncWorker()!.triggerSync()
    await settle()
    createEvent('Dentist')
    await settle()
    // Not a second round on top of the one running.
    expect(caldav).toHaveBeenCalledTimes(1)

    running.finish()
    await settle()
    await settle()
    expect(caldav).toHaveBeenCalledTimes(2)
    expect(getSyncWorker()!.getStatus().isSyncing).toBe(false)
  })

  it('takes one more round for every change saved meanwhile, not one each', async () => {
    const running = heldRound(round(0))
    caldav.mockImplementationOnce(() => running.promise).mockResolvedValue(round(0))

    void getSyncWorker()!.triggerSync()
    await settle()
    createEvent('Lunch')
    createEvent('Gym')
    createEvent('Call')
    running.finish()
    await settle()
    await settle()
    expect(caldav).toHaveBeenCalledTimes(2)
  })

  it('starts a round at once when none is running', async () => {
    caldav.mockResolvedValue(round(0))
    createEvent('Haircut')
    await settle()
    expect(caldav).toHaveBeenCalledTimes(1)
  })

  it('lets a poll during a round still share it', async () => {
    const running = heldRound(round(0))
    caldav.mockImplementationOnce(() => running.promise).mockResolvedValue(round(0))

    void getSyncWorker()!.triggerSync()
    void getSyncWorker()!.triggerSync()
    running.finish()
    await settle()
    await settle()
    expect(caldav).toHaveBeenCalledTimes(1)
  })
})

describe('a change saved while Sync now runs', () => {
  let caldav: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    caldav = vi.spyOn(CalDavSyncEngine.prototype, 'syncAll')
  })

  afterEach(() => {
    caldav.mockRestore()
  })

  it('gets the round after it, as during any other', async () => {
    const pressed = heldRound(round(0))
    caldav.mockImplementationOnce(() => pressed.promise).mockResolvedValue(round(0))

    const result = handlers.get(IPC_CHANNELS.SYNC.TRIGGER_NOW)!({}) as Promise<SyncResult>
    await settle()
    expect(caldav).toHaveBeenCalledTimes(1)
    createEvent('Plumber')
    pressed.finish()
    await result
    await settle()
    await settle()
    expect(caldav).toHaveBeenCalledTimes(2)
  })
})
