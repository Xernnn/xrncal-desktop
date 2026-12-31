import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import type { SyncResult } from '../src/shared/event-model'

/**
 * "Sync now" (the accounts page's button, an account's own, the R key) while
 * a background sync was running got `{ success: false, message: 'Sync already
 * in progress' }` back, and nothing synced: the R key showed it as "Sync
 * complete", the accounts page as "Sync failed". A press now waits for that
 * round and runs one of its own, which is what it reports - and it fetches
 * every subscribed calendar, not only those due.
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
const { AccountsRepo } = await import('../src/main/db/repos/accounts-repo')
const { CalDavSyncEngine } = await import('../src/main/sync/caldav-sync-engine')
const { SyncWorker } = await import('../src/main/sync/sync-worker')
const { registerAuthSyncIpcHandlers, getSyncWorker } = await import('../src/main/ipc/auth-sync-ipc')
const { addSubscription } = await import('../src/main/subscriptions/ics-subscription')
const { IPC_CHANNELS } = await import('../src/shared/ipc-contract')

// No poll loop: each round here is started by the test.
vi.spyOn(SyncWorker.prototype, 'start').mockImplementation(() => undefined)

const db = initDatabase(':memory:')

const round = (pulledCount: number, accountErrors: Record<string, string> = {}): SyncResult => {
  const errorCount = Object.keys(accountErrors).length
  return { success: errorCount === 0, pulledCount, pushedCount: 0, errorCount, accountErrors }
}

/** A CalDAV round that runs until the test lets it finish. */
function heldRound(result: SyncResult): { promise: Promise<SyncResult>; finish: () => void } {
  let finish!: () => void
  const promise = new Promise<SyncResult>((resolve) => {
    finish = () => resolve(result)
  })
  return { promise, finish }
}

/** Let every promise that can settle now do so. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const pressSyncNow = () => handlers.get(IPC_CHANNELS.SYNC.TRIGGER_NOW)!({}) as Promise<SyncResult>
const worker = () => getSyncWorker()!

describe('Sync now', () => {
  beforeAll(() => {
    registerAuthSyncIpcHandlers()
  })

  let caldav: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    caldav = vi.spyOn(CalDavSyncEngine.prototype, 'syncAll')
  })

  afterEach(() => {
    caldav.mockRestore()
    vi.unstubAllGlobals()
  })

  it('waits for a background sync to end, then reports a round of its own', async () => {
    const background = heldRound(round(0))
    caldav.mockImplementationOnce(() => background.promise).mockResolvedValueOnce(round(2))

    const poll = worker().triggerSync()
    const pressed = pressSyncNow()
    await settle()
    // Not a second round on top of the one running.
    expect(caldav).toHaveBeenCalledTimes(1)
    expect(worker().getStatus().isSyncing).toBe(true)

    background.finish()
    const result = await pressed

    expect(caldav).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ success: true, pulledCount: 2, errorCount: 0 })
    expect(result.message).not.toMatch(/in progress/)
    await poll
    expect(worker().getStatus().isSyncing).toBe(false)
  })

  it('runs one round for presses that come while it waits', async () => {
    const background = heldRound(round(0))
    caldav.mockImplementationOnce(() => background.promise).mockResolvedValue(round(1))

    void worker().triggerSync()
    const first = pressSyncNow()
    const second = pressSyncNow()
    background.finish()

    expect(await first).toMatchObject({ success: true, pulledCount: 1 })
    expect(await second).toMatchObject({ success: true, pulledCount: 1 })
    expect(caldav).toHaveBeenCalledTimes(2)
  })

  it('lets a poll that comes during a round share it', async () => {
    const running = heldRound(round(3))
    caldav.mockImplementationOnce(() => running.promise)

    const first = worker().triggerSync()
    const second = worker().triggerSync()
    running.finish()

    expect(await second).toEqual(await first)
    expect(await second).toMatchObject({ success: true, pulledCount: 3 })
    expect(caldav).toHaveBeenCalledTimes(1)
  })

  it('reports a round that failed as a failure, naming the account and why', async () => {
    const account = new AccountsRepo(db).upsert({ id: 'caldav_home', type: 'caldav', name: 'Home', email: 'alex' })
    caldav.mockResolvedValueOnce(round(0, { [account.id]: 'HTTP 503 Service Unavailable' }))

    const result = await pressSyncNow()

    expect(result.success).toBe(false)
    // Not "Sync complete: pulled 0, pushed 0" under a "Sync failed" title.
    expect(result.message).toBe('Home: HTTP 503 Service Unavailable')
    new AccountsRepo(db).deactivate(account.id)
  })

  it('fetches every subscribed calendar, not only those due', async () => {
    caldav.mockResolvedValue(round(0))
    const feed = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'X-WR-CALNAME:Fixtures',
      'BEGIN:VEVENT',
      'UID:match-1',
      'DTSTART:20261205T180000Z',
      'DTEND:20261205T200000Z',
      'SUMMARY:Match 1',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n')
    const fetchMock = vi.fn(async () => new Response(feed, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await addSubscription(db, 'https://example.com/fixtures.ics')
    fetchMock.mockClear()

    // Just added: a background sync leaves it for six hours.
    await worker().triggerSync()
    expect(fetchMock).not.toHaveBeenCalled()

    const result = await pressSyncNow()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.success).toBe(true)
  })

  // What a reminder that came due while the computer slept waits for.
  it('says of a catch-up whether that account was reached, whatever else went wrong', async () => {
    caldav.mockResolvedValueOnce(round(0, { other: 'HTTP 503' }))
    await expect(worker().catchUp('home')).resolves.toBe(true)
    caldav.mockResolvedValueOnce(round(0, { home: 'fetch failed' }))
    await expect(worker().catchUp('home')).resolves.toBe(false)
    caldav.mockResolvedValueOnce(round(2))
    await expect(worker().catchUp('home')).resolves.toBe(true)
  })
})
