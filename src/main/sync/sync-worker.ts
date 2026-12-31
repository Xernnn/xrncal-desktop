import type { ISqliteDatabase } from '../db/sqlite-driver'
import { AccountsRepo } from '../db/repos/accounts-repo'
import { SyncStateRepo } from '../db/repos/sync-state-repo'
import { GoogleSyncEngine } from './google-sync-engine'
import { MicrosoftSyncEngine } from './microsoft-sync-engine'
import { CalDavSyncEngine } from './caldav-sync-engine'
import { refreshAllSubscriptions, refreshDueSubscriptions } from '../subscriptions/ics-subscription'
import { settleDefaultCalendar } from '../db/repos/default-calendar'
import type { SyncStatus, SyncResult } from '@shared/event-model'
import type { OAuthClient } from '@shared/oauth-client'
import { mt } from '../i18n-main'
import { BrowserWindow } from 'electron'
import { IPC_CHANNELS } from '@shared/ipc-contract'
import { log, type LogLevel } from '../log'
import { describeError } from './http'
import { keyring } from '../keyring'
import { SecureStore } from '../secure-store'

/**
 * What changed in the accounts' sync errors since the last round, as log
 * lines: an account that started failing, failed differently, or recovered.
 * Polls run every 20 s, so an account that stays offline is logged once, not
 * thrice a minute.
 */
export function accountErrorChanges(
  before: Record<string, string>,
  after: Record<string, string>
): { level: LogLevel; message: string }[] {
  const lines: { level: LogLevel; message: string }[] = []
  for (const [accountId, error] of Object.entries(after)) {
    if (before[accountId] !== error) lines.push({ level: 'warn', message: `Sync: ${accountId} failed: ${error}` })
  }
  for (const accountId of Object.keys(before)) {
    if (!(accountId in after)) lines.push({ level: 'info', message: `Sync: ${accountId} no longer failing` })
  }
  return lines
}

export interface SyncOAuthClients {
  google: OAuthClient | null
  microsoft: OAuthClient | null
}

/**
 * How often the providers are asked for changes while one of the app's windows
 * has focus: near-instant pulls without hammering provider APIs (true push
 * would need a public HTTPS webhook, which a desktop app doesn't have).
 */
export const FOCUSED_POLL_MS = 20 * 1000

/**
 * ...and while none has: the window closed to the tray, minimised or behind
 * another app. Every poll costs the server something even when nothing has
 * changed - a CalDAV server works out each calendar's ctag from every event in
 * it, about 1.6 s of a small home server's CPU for 8,000 events - and nobody is
 * looking. Coming back to the window syncs at once.
 */
export const BACKGROUND_POLL_MS = 10 * 60 * 1000

/** Whether one of the app's windows has focus now. */
function anyWindowFocused(): boolean {
  return BrowserWindow.getFocusedWindow() !== null
}

export class SyncWorker {
  private googleEngine: GoogleSyncEngine
  private microsoftEngine: MicrosoftSyncEngine
  private caldavEngine: CalDavSyncEngine
  private timer: NodeJS.Timeout | null = null
  /** Kick-off timer from start(); tracked so stop() can cancel it before it
   *  fires a sync against a database the app is in the middle of closing. */
  private startupTimer: NodeJS.Timeout | null = null
  /** The round running now, if any. */
  private running: Promise<SyncResult> | null = null
  /** A Sync now waiting for `running` to end, or running: presses meanwhile share it. */
  private manual: Promise<SyncResult> | null = null
  /** The round after `running` that changes saved during it wait for, if any. */
  private followUp: Promise<SyncResult> | null = null
  /** When the last sync began (ms), so a focus soon after one does not start another. */
  private lastStartedAt = 0
  private lastSyncTime?: string
  private lastError?: string
  /** Accounts the last sync could not reach, by id, and why. */
  private accountErrors: Record<string, string> = {}
  /** A provider's whole sync that threw this round, by provider. */
  private engineErrors: Record<string, string> = {}
  /** The failures last written to the log, so each is logged when it starts,
   *  changes or ends rather than on every poll. */
  private loggedFailures: Record<string, string> = {}

  private currentIntervalMs = BACKGROUND_POLL_MS

  /**
   * `oauthClients` is asked on every sync, so details saved in the app apply
   * without a restart. `hasFocus` is asked before each poll is timed.
   */
  constructor(
    private db: ISqliteDatabase,
    private oauthClients: () => SyncOAuthClients,
    private hasFocus: () => boolean = anyWindowFocused
  ) {
    this.googleEngine = new GoogleSyncEngine(db)
    this.microsoftEngine = new MicrosoftSyncEngine(db)
    this.caldavEngine = new CalDavSyncEngine(db)
    // A keyring refused at first and opened later: the accounts can sync now.
    keyring.onOpened(() => {
      if (this.timer) this.triggerSync().catch(() => {})
    })
  }

  /**
   * Start periodic background sync: a first sync shortly after launch, then
   * polls at the rate that goes with focus (FOCUSED_POLL_MS, BACKGROUND_POLL_MS).
   */
  start(): void {
    // Initial sync
    if (this.startupTimer) clearTimeout(this.startupTimer)
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null
      this.triggerSync().catch(() => {})
    }, 3000)

    this.schedule(this.pollIntervalNow(), true)
  }

  /**
   * A window gained or lost focus, or closed: poll at the rate that goes with
   * it from now on.
   *
   * The rate used to follow these calls alone, so a blur that never came left
   * the app polling every 20 s for as long as it ran: a focused window closed
   * to the tray is destroyed, and nothing promises a blur on the way out. A
   * home server's calendar was asked for its ctags three times a minute, day
   * and night, at about 7.5 % of a core. Each poll now also asks which window
   * has focus before timing the next one.
   */
  setFocusState(isFocused: boolean): void {
    this.schedule(isFocused ? FOCUSED_POLL_MS : BACKGROUND_POLL_MS)
  }

  /**
   * Sync because the user came back to a window - unless a sync began less
   * than a focused poll ago. Each switch back to the window used to sync, so
   * moving between windows asked the servers again every few seconds.
   */
  syncOnFocus(): void {
    if (Date.now() - this.lastStartedAt < FOCUSED_POLL_MS) return
    this.triggerSync().catch(() => {})
  }

  private pollIntervalNow(): number {
    return this.hasFocus() ? FOCUSED_POLL_MS : BACKGROUND_POLL_MS
  }

  /** Time the next poll `intervalMs` from now, unless one is already timed at that rate. */
  private schedule(intervalMs: number, restart = false): void {
    if (!restart && !this.timer) return // not started, or stopped
    if (!restart && intervalMs === this.currentIntervalMs) return
    if (this.timer) clearTimeout(this.timer)
    this.currentIntervalMs = intervalMs
    this.timer = setTimeout(() => {
      // The next one first, so nothing a sync does can end the polling.
      this.schedule(this.pollIntervalNow(), true)
      this.triggerSync().catch(() => {})
    }, intervalMs)
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
  }

  /** Contain an engine-level throw so one provider cannot cancel the others. */
  private engineFailure(provider: string, err: unknown): SyncResult {
    const reason = describeError(err)
    const message = `${provider} sync failed: ${reason}`
    this.engineErrors[`${provider} engine`] = reason
    return { success: false, pulledCount: 0, pushedCount: 0, errorCount: 1, message }
  }

  /**
   * Sync in the background: the poll, a window coming back, a change just
   * saved, an account just connected. One that comes while a round runs
   * shares that round rather than starting another on top.
   */
  triggerSync(): Promise<SyncResult> {
    return this.running ?? this.startRound(false)
  }

  /** Sync, and say whether that account's server was reached: for a reminder that waits to hear from it. */
  async catchUp(accountId: string): Promise<boolean> {
    await this.triggerSync()
    return this.accountErrors[accountId] === undefined
  }

  /**
   * Sync because something was saved here: an event, a calendar's colour, an
   * account just connected. A round running now may have sent that calendar
   * already, so the change gets one more round straight after it; it used to
   * join the round and wait for the next poll, ten minutes once the window was
   * closed to the tray. Changes saved meanwhile share that one round.
   */
  syncChange(): Promise<SyncResult> {
    if (!this.running) return this.startRound(false)
    this.followUp ??= this.afterRunning(false).finally(() => {
      this.followUp = null
    })
    return this.followUp
  }

  /**
   * Sync because the user asked to: Sync now, or R.
   *
   * During a background round this answered "Sync already in progress" as a
   * failed result and synced nothing; the R key showed that as "Sync complete",
   * the accounts page as "Sync failed". It now waits for that round to end and
   * runs one of its own, which is what it reports: an edit made on the phone a
   * moment ago is in it. It fetches every subscribed calendar too, not only
   * those due (SUBSCRIPTION_REFRESH_MS).
   */
  syncNow(): Promise<SyncResult> {
    this.manual ??= this.afterRunning(true).finally(() => {
      this.manual = null
    })
    return this.manual
  }

  private async afterRunning(byPerson: boolean): Promise<SyncResult> {
    while (this.running) await this.running.catch(() => undefined)
    return this.startRound(byPerson)
  }

  private startRound(byPerson: boolean): Promise<SyncResult> {
    const round = this.syncRound(byPerson).finally(() => {
      this.running = null
    })
    this.running = round
    return round
  }

  /** One two-way sync of every Google, Microsoft and CalDAV account, and the subscribed
   *  calendars. `byPerson` when somebody pressed for it: Sync now, or R. */
  private async syncRound(byPerson: boolean): Promise<SyncResult> {
    this.lastStartedAt = Date.now()
    this.engineErrors = {}
    try {
      // The saved passwords are behind the system keyring, which may be waiting
      // to be opened. Not asked for when no account has one saved.
      if (new SecureStore(this.db).hasSecrets()) await (byPerson ? keyring.readyForPerson() : keyring.ready())

      // Run the three providers concurrently and settle independently: in
      // sequence, a slow provider delays the other two and a throw from the
      // first skips the rest entirely.
      const { google, microsoft } = this.oauthClients()
      const [googleRes, msRes, caldavRes, feedsRes] = await Promise.all([
        this.googleEngine
          .syncAll(google?.clientId, google?.clientSecret)
          .catch((err) => this.engineFailure('Google', err)),
        this.microsoftEngine
          .syncAll(microsoft?.clientId, microsoft?.clientSecret)
          .catch((err) => this.engineFailure('Microsoft', err)),
        this.caldavEngine.syncAll().catch((err) => this.engineFailure('CalDAV', err)),
        // Calendars subscribed to by link; each is fetched only when it is due,
        // unless the user asked for this sync.
        (byPerson ? refreshAllSubscriptions(this.db) : refreshDueSubscriptions(this.db)).catch((err) => ({
          pulledCount: 0,
          errorCount: 1,
          problems: [describeError(err)]
        }))
      ])

      const totalPulled = googleRes.pulledCount + msRes.pulledCount + caldavRes.pulledCount + feedsRes.pulledCount
      const totalPushed = googleRes.pushedCount + msRes.pushedCount + caldavRes.pushedCount
      const totalErrors = googleRes.errorCount + msRes.errorCount + caldavRes.errorCount + feedsRes.errorCount

      this.lastSyncTime = new Date().toISOString()
      this.lastError = totalErrors > 0 ? `Sync completed with ${totalErrors} errors` : undefined
      this.accountErrors = { ...googleRes.accountErrors, ...msRes.accountErrors, ...caldavRes.accountErrors }
      const failures = { ...this.accountErrors, ...this.engineErrors }
      for (const line of accountErrorChanges(this.loggedFailures, failures)) log(line.level, line.message)
      this.loggedFailures = failures

      // An account's first sync brings in its calendars, and a sync can find
      // a calendar gone from the provider: either can leave the default on a
      // calendar here, or on none.
      const defaultMoved = settleDefaultCalendar(this.db)

      // Tell the renderer its copy of the data is out of date. This matters more
      // than "the view is a few minutes stale": a successful push re-keys the
      // local row to the id the provider assigned, so an occurrence the renderer
      // is still holding by its old `evt_...` id no longer resolves, and the next
      // move or resize of it fails with "Event not found".
      if (totalPulled > 0 || totalPushed > 0 || defaultMoved) {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send(IPC_CHANNELS.SYNC.CHANGED)
        }
      }

      return {
        success: totalErrors === 0,
        pulledCount: totalPulled,
        pushedCount: totalPushed,
        errorCount: totalErrors,
        message:
          totalErrors > 0
            ? this.failureMessage(failures, feedsRes.problems, totalErrors)
            : mt('sync.done', { pulled: totalPulled, pushed: totalPushed })
      }
    } catch (err) {
      this.lastError = describeError(err)
      log('error', `Sync failed: ${describeError(err)}`)
      return { success: false, pulledCount: 0, pushedCount: 0, errorCount: 1, message: this.lastError }
    }
  }

  /**
   * What a round that went wrong says: each account, provider or subscribed
   * calendar that failed, and why ("Home: HTTP 503 Service Unavailable"). It
   * said "Sync complete: pulled 0, pushed 0", under a "Sync failed" title.
   */
  private failureMessage(failures: Record<string, string>, feedProblems: string[], errorCount: number): string {
    const names = new Map(new AccountsRepo(this.db).list().map((a) => [a.id, a.name]))
    const problems = [
      ...Object.entries(failures).map(([id, reason]) => `${names.get(id) ?? id}: ${reason}`),
      ...feedProblems
    ]
    return problems.length > 0 ? problems.join('; ') : mt('sync.failed', { count: errorCount })
  }

  /**
   * Query current sync status
   */
  getStatus(): SyncStatus {
    const accounts = new AccountsRepo(this.db).listActive()

    return {
      lastSyncTime: this.lastSyncTime,
      isSyncing: this.running !== null,
      lastError: this.lastError,
      pendingPushesCount: new SyncStateRepo(this.db).countPendingPushes(),
      connectedAccounts: accounts,
      accountErrors: this.accountErrors
    }
  }
}
