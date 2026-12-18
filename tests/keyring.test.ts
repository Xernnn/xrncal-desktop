import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Keyring, parseLocked, LOOK_AGAIN_MS, RECHECK_MS, keyring, type KeyringDesk } from '../src/main/keyring'
import { SecureStore } from '../src/main/secure-store'
import { initDatabase } from '../src/main/db/database'
import { CalDavSyncEngine } from '../src/main/sync/caldav-sync-engine'
import { SyncWorker } from '../src/main/sync/sync-worker'

/**
 * Started with the session, xrncal read its saved passwords while the keyring
 * was still locked, and stood still until somebody answered the prompt.
 * Hyprland offered to end the window as not responding, and the reminders
 * went with it. Reading now waits for the prompt without stopping the app.
 */

/** A keyring whose prompt the test answers. */
function fakeDesk(locked = true): KeyringDesk & { asked: number; answer: (opens: boolean) => void; isLocked: boolean | undefined } {
  let answered!: () => void
  const desk = {
    asked: 0,
    isLocked: locked as boolean | undefined,
    canBeLocked: () => true,
    ask: () => {
      desk.asked++
      return desk.isLocked ? new Promise<void>((resolve) => (answered = resolve)) : Promise.resolve()
    },
    locked: async () => desk.isLocked,
    answer: (opens: boolean) => {
      if (opens) desk.isLocked = false
      answered()
    }
  }
  return desk
}

describe('the system keyring', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('is not read while its prompt is open, and is once it has been opened', async () => {
    const desk = fakeDesk()
    const ring = new Keyring(desk)
    const ready = ring.ready()
    expect(ring.readable()).toBe(false)
    desk.answer(true)
    await ready
    expect(ring.readable()).toBe(true)
  })

  it('is asked for once, however many accounts wait for it', async () => {
    const desk = fakeDesk()
    const ring = new Keyring(desk)
    const all = Promise.all([ring.ready(), ring.ready(), ring.readyForPerson()])
    desk.answer(true)
    await all
    await ring.ready()
    expect(desk.asked).toBe(1)
  })

  it('counts as refused while it is locked, whatever Electron says after the prompt', async () => {
    const desk = fakeDesk()
    const ring = new Keyring(desk)
    const ready = ring.ready()
    desk.answer(false) // resolves, as Electron's does after a refusal
    await ready
    expect(ring.readable()).toBe(false)
  })

  it('says so when something else opens it after a refusal', async () => {
    const desk = fakeDesk()
    const ring = new Keyring(desk)
    const opened = vi.fn()
    ring.onOpened(opened)
    const ready = ring.ready()
    desk.answer(false)
    await ready

    await vi.advanceTimersByTimeAsync(LOOK_AGAIN_MS)
    expect(opened).not.toHaveBeenCalled()
    desk.isLocked = false
    await vi.advanceTimersByTimeAsync(LOOK_AGAIN_MS)
    expect(opened).toHaveBeenCalledTimes(1)
    expect(ring.readable()).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('asks a person who refused it once more when they press Sync now, and only then', async () => {
    const desk = fakeDesk()
    const ring = new Keyring(desk)
    const ready = ring.ready()
    desk.answer(false)
    await ready

    await ring.ready() // a poll
    expect(ring.readable()).toBe(false)
    await ring.readyForPerson()
    expect(ring.readable()).toBe(true) // the read that follows raises the prompt
    await vi.advanceTimersByTimeAsync(RECHECK_MS) // refused again
    expect(ring.readable()).toBe(false)
  })

  it('goes ahead where there is no such keyring, or its lock cannot be told', async () => {
    const none = { ...fakeDesk(), canBeLocked: () => false, ask: vi.fn() }
    const ring = new Keyring(none)
    await ring.ready()
    expect(none.ask).not.toHaveBeenCalled()
    expect(ring.readable()).toBe(true)

    const silent = { canBeLocked: () => true, ask: () => Promise.reject(new Error('no bus')), locked: async () => undefined }
    const other = new Keyring(silent)
    await other.ready()
    expect(other.readable()).toBe(true)
  })

  it("reads gdbus's answer", () => {
    expect(parseLocked('(<true>,)\n')).toBe(true)
    expect(parseLocked('(<false>,)\n')).toBe(false)
    expect(parseLocked('')).toBeUndefined()
  })
})

describe('with the keyring still locked', () => {
  afterEach(() => void vi.restoreAllMocks())

  it('a saved password is not asked of it', async () => {
    const { safeStorage } = await import('electron')
    const asked = vi.spyOn(safeStorage, 'isEncryptionAvailable')
    vi.spyOn(keyring, 'readable').mockReturnValue(false)
    expect(new SecureStore().isAvailable()).toBe(false)
    expect(asked).not.toHaveBeenCalled()
  })

  it('a sync waits for it when an account has a password saved, and not otherwise', async () => {
    const db = initDatabase(':memory:')
    const caldav = vi
      .spyOn(CalDavSyncEngine.prototype, 'syncAll')
      .mockResolvedValue({ success: true, pulledCount: 0, pushedCount: 0, errorCount: 0 })
    let open!: () => void
    const ready = vi.spyOn(keyring, 'ready').mockReturnValue(new Promise<void>((resolve) => (open = resolve)))
    const worker = new SyncWorker(db, () => ({ google: null, microsoft: null }))

    await worker.triggerSync()
    expect(caldav).toHaveBeenCalledTimes(1)
    expect(ready).not.toHaveBeenCalled()

    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('token:caldav_home', 'c2VhbGVk', '')").run()
    const round = worker.triggerSync()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(caldav).toHaveBeenCalledTimes(1)
    open()
    await round
    expect(caldav).toHaveBeenCalledTimes(2)
  })
})
