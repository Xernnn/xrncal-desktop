import {
  addDismissal,
  dismissalKey,
  exchangeDismissals,
  mergeDismissals,
  readDismissals,
  writeDismissals,
  type Dismissal
} from '@shared/dismissal-sync'
import { AccountsRepo } from './db/repos/accounts-repo'
import { DismissalsRepo } from './db/repos/reminder-log-repo'
import type { ISqliteDatabase } from './db/sqlite-driver'
import { keyring } from './keyring'
import { log } from './log'
import { SecureStore } from './secure-store'
import { CalDavAdapter, type CalDavCredentials } from './sync/caldav-adapter'
import { describeError } from './sync/http'

/** How long a read of the server's list may take before it is given up. */
const READ_TIMEOUT_MS = 10_000

/**
 * The reminders dismissed here and on the phone, brought together through the
 * calendar server (dismissal-sync.ts): by every sync, and between syncs by
 * `refresh`, which reads that one property and no calendar.
 *
 * As with the templates, the first CalDAV account holds them, and nothing that
 * goes wrong is anybody's failure: what was not sent goes with the next sync.
 */
export class SharedDismissals {
  private repo: DismissalsRepo
  private secureStore: SecureStore
  private listeners = new Set<() => void>()
  /** The server that will not keep them, asked once a run. */
  private refused?: string
  private sent?: string
  private running: Promise<void> | null = null
  /** The refresh after `running`, for what was dismissed during it. */
  private followUp: Promise<void> | null = null

  constructor(private db: ISqliteDatabase) {
    this.repo = new DismissalsRepo(db)
    this.secureStore = new SecureStore(db)
  }

  /** The account whose events' dismissals are shared. */
  accountId(): string | undefined {
    return new AccountsRepo(this.db).listActive('caldav')[0]?.id
  }

  /** When each date was dismissed, by dismissalKey. */
  times(): Map<string, number> {
    return new Map(this.repo.load().map((d) => [dismissalKey(d), d.at]))
  }

  /** Called when a dismissal made elsewhere has come in. Returns what ends that. */
  onHeard(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Dismissed here: kept, and sent now. */
  dismiss(uid: string, start: string, at: number): void {
    this.store(addDismissal(this.repo.load(), uid, start, at))
    if (this.running) this.followUp ??= this.running.then(() => this.refresh())
    else void this.refresh()
  }

  /** Take in what the server holds (`onServer`), and send it what it lacks. */
  async exchange(adapter: CalDavAdapter, url: string, onServer: string | undefined): Promise<void> {
    const there = readDismissals(onServer)
    if (!there) return
    const { kept, wanted } = exchangeDismissals(this.repo.load(), there, Date.now())
    if (this.store(kept)) for (const listener of this.listeners) listener()
    if (!wanted || this.refused === url) return
    // It said yes and then had nothing: it does not keep them.
    if (!onServer && wanted === this.sent) return
    try {
      if ((await adapter.saveDismissals(wanted)) === 'refused') this.refused = url
      else this.sent = wanted
    } catch (err) {
      log('warn', `Dismissed reminders not sent: ${describeError(err)}`)
    }
  }

  /** `exchange` with the server's list as it is now. Never fails; one at a time. */
  refresh(): Promise<void> {
    this.running ??= this.readAndExchange()
      // Out of reach, or the app is quitting: the next sync does it.
      .catch(() => {})
      .finally(() => {
        this.running = null
        this.followUp = null
      })
    return this.running
  }

  /** `refresh`, waited for no longer than `ms`; it goes on by itself after that. */
  async refreshWithin(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([this.refresh(), new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))])
    clearTimeout(timer)
  }

  private async readAndExchange(): Promise<void> {
    const accountId = this.accountId()
    if (!accountId) return
    // The password is behind the keyring, whose prompt must not be waited for in a read (keyring.ts).
    await keyring.ready()
    const creds = keyring.readable() ? this.secureStore.getToken<CalDavCredentials>(accountId) : null
    if (!creds || this.refused === creds.url) return
    const adapter = new CalDavAdapter(creds)
    await this.exchange(adapter, creds.url, await adapter.readDismissals(READ_TIMEOUT_MS))
  }

  /** Whether that changed anything. */
  private store(list: Dismissal[]): boolean {
    if (writeDismissals(list) === writeDismissals(mergeDismissals(this.repo.load()))) return false
    this.repo.replace(list)
    return true
  }
}

const byDatabase = new WeakMap<ISqliteDatabase, SharedDismissals>()

/** The one for this database: the sync and the reminders share it, so that each hears what the other brings in. */
export function sharedDismissals(db: ISqliteDatabase): SharedDismissals {
  let shared = byDatabase.get(db)
  if (!shared) byDatabase.set(db, (shared = new SharedDismissals(db)))
  return shared
}
