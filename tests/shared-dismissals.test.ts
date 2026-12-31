import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dismissalStart, readDismissals, writeDismissals, type Dismissal } from '../src/shared/dismissal-sync'

/** A reminder dismissed on the phone is gone here, and one dismissed here is told to the phone. */

const shown: { title: string; closed: boolean }[] = []

vi.mock('electron', async () => {
  const stub = await vi.importActual<Record<string, unknown>>('./stubs/electron')
  return {
    ...stub,
    Notification: class {
      static isSupported = () => true
      private entry: { title: string; closed: boolean }
      constructor(opts: { title: string }) {
        this.entry = { title: opts.title, closed: false }
      }
      on() {}
      show() {
        shown.push(this.entry)
      }
      close() {
        this.entry.closed = true
      }
    },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (text: string) => Buffer.from(text, 'utf8'),
      decryptString: (data: Buffer) => data.toString('utf8')
    }
  }
})

const { createSqliteDriver } = await import('../src/main/db/sqlite-driver')
const { runMigrations, seedDefaultData } = await import('../src/main/db/database')
const { AccountsRepo } = await import('../src/main/db/repos/accounts-repo')
const { EventsRepo } = await import('../src/main/db/repos/events-repo')
const { SecureStore } = await import('../src/main/secure-store')
const { sharedDismissals } = await import('../src/main/shared-dismissals')
const { ReminderScheduler } = await import('../src/main/notifications/reminder-scheduler')

const HOME = 'https://dav.example/alex/'
const WORK = `${HOME}work/`
const MIN = 60_000
const START = Date.parse('2026-04-01T09:00:00Z')

/** The calendar home's property, as the server keeps it. */
const server = {
  text: undefined as string | undefined,
  requests: [] as string[],
  /** How long an answer takes; Infinity: never. */
  delay: 0,
  down: false,
  refuses: false
}

async function answer(_url: string, init: RequestInit): Promise<Response> {
  server.requests.push(init.method!)
  if (server.down) throw new TypeError('fetch failed')
  if (server.delay > 0) await new Promise((resolve) => server.delay < Infinity && setTimeout(resolve, server.delay))
  const body = String(init.body)
  if (init.method === 'PROPPATCH') {
    if (server.refuses) return new Response('', { status: 403 })
    server.text = /<X:dismissed-reminders>([^]*)<\/X:dismissed-reminders>/.exec(body)![1]
  } else {
    expect(new Headers(init.headers).get('Depth')).toBe('0')
  }
  return new Response(
    `<multistatus xmlns="DAV:" xmlns:X="https://github.com/Xernnn/xrncal"><response><href>/alex/</href><propstat><prop><X:dismissed-reminders>${server.text ?? ''}</X:dismissed-reminders></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
    { status: 207 }
  )
}

describe('reminders dismissed on the other device', () => {
  let db: ReturnType<typeof createSqliteDriver>
  let events: InstanceType<typeof EventsRepo>
  let scheduler: InstanceType<typeof ReminderScheduler>

  beforeEach(() => {
    shown.length = 0
    Object.assign(server, { text: undefined, requests: [], delay: 0, down: false, refuses: false })
    vi.stubGlobal('fetch', vi.fn(answer))
    vi.useFakeTimers({ now: START - 30 * MIN })
    db = createSqliteDriver(':memory:')
    runMigrations(db)
    seedDefaultData(db)
    new AccountsRepo(db).upsert({ id: 'acc', type: 'caldav', name: 'Home' })
    new SecureStore(db).storeToken('acc', { url: HOME, username: 'alex', password: 'pw' })
    const at = new Date().toISOString()
    db.prepare(
      `INSERT INTO calendars (id, account_id, name, color, is_visible, is_read_only, is_default, created_at, updated_at)
       VALUES (?, 'acc', 'Work', '#0b8043', 1, 0, 0, ?, ?)`
    ).run(WORK, at, at)
    events = new EventsRepo(db)
    scheduler = new ReminderScheduler(db, () => {})
  })

  afterEach(() => {
    scheduler.stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const event = (uid: string, minutes: number[], more: { calendarId?: string; startMs?: number } = {}) => {
    const startMs = more.startMs ?? START
    return events.createEvent({
      calendarId: more.calendarId ?? WORK,
      uid,
      title: uid,
      dtStartUtc: new Date(startMs).toISOString(),
      dtEndUtc: new Date(startMs + 60 * MIN).toISOString(),
      reminders: minutes.map((minutesBefore) => ({ minutesBefore }))
    })
  }
  /** The phone dismissed it `minutes` before nine. */
  const phone = (uid: string, minutes: number, startMs = START) => {
    const there = readDismissals(server.text)!
    server.text = writeDismissals([...there, { uid, start: String(startMs), at: START - minutes * MIN }])
  }
  const until = (minutes: number) => vi.advanceTimersByTimeAsync(START - minutes * MIN - Date.now())
  const cards = () => scheduler.listActive().map((r) => r.occurrence.title)
  const onServer = (): Dismissal[] => readDismissals(server.text)!

  it('do not ring here', async () => {
    event('Gym', [10])
    scheduler.start()
    await until(11)
    // Dismissed there seconds after it rang, before this computer's tick (or while it slept).
    phone('Gym', 10)
    await until(5)
    expect(shown).toHaveLength(0)
    expect(cards()).toEqual([])
    // Nor after a restart, with no answer to be had.
    server.down = true
    scheduler.stop()
    scheduler = new ReminderScheduler(db, () => {})
    scheduler.start()
    await until(4)
    expect(shown).toHaveLength(0)
  })

  it('leave the screen and the notification list within a minute or so, and stay gone after a restart', async () => {
    event('Gym', [10])
    event('Dentist', [10])
    scheduler.start()
    await until(9)
    expect(cards()).toEqual(['Gym', 'Dentist'])
    phone('Gym', 9)
    await until(7)
    expect(cards()).toEqual(['Dentist'])
    expect(shown).toEqual([
      { title: 'Gym', closed: true },
      { title: 'Dentist', closed: false }
    ])
    scheduler.stop()
    scheduler = new ReminderScheduler(db, () => {})
    scheduler.start()
    await until(6)
    expect(cards()).toEqual(['Dentist'])
    expect(shown).toHaveLength(2)
  })

  it('settle what was due by then, and nothing due later', async () => {
    event('Trip', [20, 5])
    scheduler.start()
    await until(19.5)
    expect(cards()).toEqual(['Trip'])
    phone('Trip', 19.5)
    await until(6)
    expect(shown).toHaveLength(1)
    expect(cards()).toEqual([])
    await until(4)
    expect(shown).toHaveLength(2)
    expect(cards()).toEqual(['Trip'])
  })

  it('ring again once their event is moved', async () => {
    const gym = event('Gym', [10])
    phone('Gym', 10)
    scheduler.start()
    await until(9)
    expect(shown).toHaveLength(0)
    const later = START + 5 * MIN
    events.updateEvent(gym.id, { dtStartUtc: new Date(later).toISOString(), dtEndUtc: new Date(later + 60 * MIN).toISOString() })
    await until(4)
    expect(cards()).toEqual(['Gym'])
  })

  it('make no reminder late: a slow server is given three seconds, one out of reach none', async () => {
    event('Gym', [10])
    server.delay = 5000
    phone('Gym', 10)
    scheduler.start()
    await until(10)
    await vi.advanceTimersByTimeAsync(2900)
    expect(shown).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(200)
    expect(cards()).toEqual(['Gym'])
    // The answer came after all.
    await vi.advanceTimersByTimeAsync(2000)
    expect(cards()).toEqual([])
    expect(shown).toEqual([{ title: 'Gym', closed: true }])

    server.down = true
    event('Call', [5])
    await until(5)
    await vi.advanceTimersByTimeAsync(10)
    expect(cards()).toEqual(['Call'])
  })

  it('never keep a reminder from ringing, even when the server never answers', async () => {
    event('Gym', [10])
    event('Call', [8])
    server.delay = Infinity
    scheduler.start()
    await until(9.9)
    expect(cards()).toEqual(['Gym'])
    await until(7.9)
    expect(cards()).toEqual(['Gym', 'Call'])
  })

  it('end a snooze set before them, not one set after', async () => {
    event('Early', [10])
    event('Late', [10])
    scheduler.start()
    await until(9)
    const key = (title: string) => scheduler.listActive().find((r) => r.occurrence.title === title)!.key
    scheduler.snooze(key('Early'), 5)
    scheduler.snooze(key('Late'), 5)
    phone('Early', 8.5)
    phone('Late', 9.5)
    // The snoozes and what they are measured by are kept.
    scheduler.stop()
    scheduler = new ReminderScheduler(db, () => {})
    scheduler.start()
    await until(3)
    expect(cards()).toEqual(['Late'])
    expect(shown.filter((n) => n.title === 'Early')).toHaveLength(1)
    // The card is the snooze's: the dismissal from before it does not take it away.
    await until(1)
    expect(cards()).toEqual(['Late'])
    phone('Late', 0.9)
    await until(-1)
    expect(cards()).toEqual([])
  })

  it('leave a snooze that has since taken in a later reminder', async () => {
    event('Gym', [20, 10])
    scheduler.start()
    await until(19)
    scheduler.snooze(scheduler.listActive()[0].key, 15)
    phone('Gym', 18)
    server.down = true // heard only once the second was due
    await until(9)
    server.down = false
    await until(3)
    expect(cards()).toEqual(['Gym'])
  })

  it('are sent at once, all of them, when dismissed here', async () => {
    event('Gym', [10])
    event('Dentist', [10])
    event('Call', [10])
    phone('Swim', 25)
    scheduler.start()
    await until(9)
    server.requests = []
    for (const r of scheduler.listActive()) scheduler.dismiss(r.key)
    await vi.advanceTimersByTimeAsync(10)
    expect(onServer().map((d) => d.uid).sort()).toEqual(['Call', 'Dentist', 'Gym', 'Swim'])
    expect(onServer().find((d) => d.uid === 'Gym')).toEqual({ uid: 'Gym', start: dismissalStart(new Date(START).toISOString(), false), at: START - 9 * MIN })
    expect(server.requests.length).toBeLessThanOrEqual(4)
    // Nothing on screen: nothing asked.
    server.requests = []
    await until(-20)
    expect(server.requests).toEqual([])
  })

  it('are not of events the phone has from elsewhere, or not at all', async () => {
    event('Private', [10], { calendarId: 'calendar-local-default' })
    phone('Private', 10)
    scheduler.start()
    await until(5)
    expect(cards()).toEqual(['Private'])
    scheduler.dismiss(scheduler.listActive()[0].key)
    await until(0)
    expect(server.requests).toEqual([])
    expect(sharedDismissals(db).times().size).toBe(0)
  })

  it('stay here when the server will not keep them, which is asked once, or holds a later version', async () => {
    event('Gym', [10])
    event('Call', [5])
    server.refuses = true
    scheduler.start()
    await until(9)
    scheduler.dismiss(scheduler.listActive()[0].key)
    await until(4)
    scheduler.dismiss(scheduler.listActive()[0].key)
    await until(0)
    expect(cards()).toEqual([])
    expect(server.requests.filter((m) => m === 'PROPPATCH')).toHaveLength(1)

    const other = sharedDismissals(createOther())
    server.refuses = false
    server.text = '2\nwhatever'
    other.dismiss('Gym', String(START), Date.now())
    await vi.advanceTimersByTimeAsync(10)
    expect(server.text).toBe('2\nwhatever')
  })

  describe('while this computer slept', () => {
    /** Asleep until `minutes` after nine, for an event at two with a reminder at half past nine. */
    const sleep = (minutes: number) => vi.setSystemTime(START + minutes * MIN)
    const trip = (more: { calendarId?: string } = {}) => event('Trip', [270], { startMs: START + 300 * MIN, ...more })
    const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000)
    /** A sync, as far as these go: it may bring in more than the dismissals. */
    let onSync: () => void
    const sync = async () => {
      if (server.down) return false
      onSync()
      await sharedDismissals(db).refresh()
      return true
    }

    beforeEach(() => {
      onSync = () => {}
      scheduler = new ReminderScheduler(db, () => {}, undefined, sync)
      scheduler.start()
    })

    it('are asked for once the network is back, before anything rings', async () => {
      trip()
      phone('Trip', -31, START + 300 * MIN)
      server.down = true
      sleep(120)
      await seconds(45)
      expect(shown).toHaveLength(0)
      server.down = false
      await seconds(300)
      expect(shown).toHaveLength(0)
      expect(cards()).toEqual([])
    })

    it('leave a reminder that was not among them to ring as soon as the server has answered', async () => {
      trip()
      server.down = true
      sleep(120)
      await seconds(45)
      expect(shown).toHaveLength(0)
      server.down = false
      await seconds(31)
      expect(cards()).toEqual(['Trip'])
    })

    it('are not waited for longer than two minutes with no network', async () => {
      trip()
      server.down = true
      sleep(120)
      await seconds(120)
      expect(shown).toHaveLength(1)
      await seconds(300)
      expect(shown).toHaveLength(1)
      // The next sleep waits anew.
      event('Call', [60], { startMs: START + 400 * MIN })
      sleep(350)
      await seconds(45)
      expect(shown).toHaveLength(1)
    })

    it('hold back nothing that is due now, about to start, or only on this computer', async () => {
      trip()
      event('Now', [10], { startMs: START + 130.5 * MIN })
      event('Soon', [60], { startMs: START + 121.5 * MIN })
      event('Private', [270], { startMs: START + 300 * MIN, calendarId: 'calendar-local-default' })
      server.down = true
      sleep(120)
      await seconds(35)
      expect(cards().sort()).toEqual(['Now', 'Private', 'Soon'])
    })

    it('are heard with what else happened to the event: one deleted or moved on the phone stays silent', async () => {
      const gone = trip()
      const moved = event('Moved', [270], { startMs: START + 300 * MIN })
      onSync = () => {
        events.deleteEvent(gone.id)
        events.updateEvent(moved.id, {
          dtStartUtc: new Date(START + 900 * MIN).toISOString(),
          dtEndUtc: new Date(START + 960 * MIN).toISOString()
        })
        onSync = () => {}
      }
      sleep(120)
      await seconds(300)
      expect(shown).toHaveLength(0)
    })

    it('hold a snooze that ran out meanwhile too', async () => {
      trip()
      await until(-31)
      scheduler.snooze(scheduler.listActive()[0].key, 15)
      phone('Trip', -40, START + 300 * MIN)
      server.down = true
      sleep(120)
      await seconds(45)
      expect(shown).toHaveLength(1)
      server.down = false
      await seconds(60)
      expect(shown).toHaveLength(1)
      expect(cards()).toEqual([])
    })
  })

  /** A second computer with the same account. */
  function createOther() {
    const other = createSqliteDriver(':memory:')
    runMigrations(other)
    seedDefaultData(other)
    new AccountsRepo(other).upsert({ id: 'acc', type: 'caldav', name: 'Home' })
    new SecureStore(other).storeToken('acc', { url: HOME, username: 'alex', password: 'pw' })
    return other
  }
})
