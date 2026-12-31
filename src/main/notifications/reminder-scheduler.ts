import { Notification, BrowserWindow } from 'electron'
import { DateTime } from 'luxon'
import type { ISqliteDatabase } from '../db/sqlite-driver'
import { EventsRepo } from '../db/repos/events-repo'
import { CalendarsRepo } from '../db/repos/calendars-repo'
import { SettingsRepo } from '../db/repos/settings-repo'
import { ReminderLogRepo, ReminderStateRepo } from '../db/repos/reminder-log-repo'
import { mt, getMainLocale } from '../i18n-main'
import { IPC_CHANNELS, type ActiveReminder } from '@shared/ipc-contract'
import type { ExpandedOccurrence } from '@shared/event-model'
import { effectiveReminders, reminderAnchorMs, dueReminders, describeReminderWhen, type DueReminder } from '@shared/reminders'
import { dismissalKey, dismissalStart } from '@shared/dismissal-sync'
import { snoozeStartMs, type SnoozeLength } from '@shared/snooze'
import { formatClockTime } from '@shared/time-format'
import { sharedDismissals, type SharedDismissals } from '../shared-dismissals'

const TICK_MS = 30_000
/** How long past its fire time an at-start reminder may still ring. Longer
 *  than a tick, so one late timer never swallows it. */
const GRACE_MS = 2 * 60_000
const DAY_MS = 24 * 60 * 60_000
/** How long one reading of the calendars serves the ticks, while nothing in the database changes. */
const KEPT_MS = 10 * 60_000
/** How long a reminder due now waits to hear whether the phone has dismissed it. */
const ASK_MS = 3000
/** How often that is asked again while a card shows. */
const ASK_AGAIN_MS = 60_000
/** How many rounds a reminder long due waits for a server out of reach, before it rings all the same. */
const ROUNDS_HELD = 3
/** One whose event starts within this waits for nothing. */
const SOON_MS = 2 * 60_000
/** Notifications kept alive at most: past that the oldest go, clickable or not. */
const MAX_KEPT_NOTIFICATIONS = 50

/** The calendars' part of a look. */
interface Reading {
  calendars: ReturnType<CalendarsRepo['listCalendars']>
  occurrences: ExpandedOccurrence[]
  /** Those, by id. */
  current: Map<string, ExpandedOccurrence>
  sources: ReturnType<EventsRepo['getReminderSources']>
}

/** What there is to remind of, as a tick sees it. */
interface Look extends Reading {
  /** The account whose events the phone rings too, and when each date of them was dismissed there or here. */
  sharedAccount?: string
  dismissedAt: Map<string, number>
}

/**
 * Rings event reminders and keeps the ones that have rung until the user deals
 * with them.
 *
 * It used to give every timed event a single notification ten minutes before,
 * ignore all-day events entirely, and focus `BrowserWindow.getAllWindows()[0]`
 * when a notification was clicked - which, once the main window had been
 * closed to the tray, was the hidden mini window or nothing at all.
 *
 * An event rings with its own reminders (effectiveReminders), as in One
 * Calendar. The default reminders in Settings are what a new event starts
 * with, and are saved with it; they used to ring for every event of the
 * user's calendars that had none.
 *
 * Native notifications cannot carry buttons on Linux, so snooze and "join"
 * live in the app: every reminder that rings also goes into an active list the
 * renderer shows, and clicking the notification opens the window onto it.
 *
 * What has rung is kept in `reminder_log`, since a reminder stays due until its
 * event starts and a restart would otherwise ring it again. The cards on screen
 * and the snoozed reminders are kept in `reminder_state`, so a restart brings
 * them back as they were (without ringing the cards again).
 *
 * The phone rings for the same CalDAV events, and one dismissed there is done
 * with here too, as the other way round (SharedDismissals): before such a
 * reminder rings, and every minute while its card shows, the server is asked.
 * It is waited for briefly at most, so a slow one makes no reminder late.
 *
 * One that came due while the computer slept or was off is late already, and
 * the phone has rung for it. It waits for a sync (`catchUp`), for up to
 * ROUNDS_HELD rounds while the network is still coming up: it may have been
 * dismissed there, or its event moved or deleted.
 */
export class ReminderScheduler {
  private eventsRepo: EventsRepo
  private calendarsRepo: CalendarsRepo
  private settingsRepo: SettingsRepo
  private reminderLog: ReminderLogRepo
  private timer: NodeJS.Timeout | null = null
  /** `${occurrenceId}|${minutesBefore}` -> the occurrence's anchor, so entries
   *  can be dropped once they can no longer come due. Mirrors `reminder_log`. */
  private fired: Map<string, number>
  private active = new Map<string, ActiveReminder>()
  /** Occurrence id -> when its snooze is up. */
  private snoozed: Map<string, number>
  /** Occurrence id, on screen or snoozed -> what a dismissal has to be as late as to settle it:
   *  the time its reminder was due, or the time it was snoozed. */
  private due: Map<string, number>
  private state: ReminderStateRepo
  /** Cards on screen at the last quit, put back by the first tick that finds their occurrences. */
  private toRestore: string[]
  /**
   * The notifications shown and not yet clicked or closed. Electron drops a
   * notification's click handler with the object once it is collected, and
   * none was kept: a reminder clicked a while after it rang opened nothing.
   */
  private onScreen = new Map<Notification, string>()
  /** Waiting to hear from the server before ringing. */
  private asking = false
  private askedAt = 0
  private stopHearing: (() => void) | null = null
  /** Rounds in a row that found a reminder long due and did not reach the server. */
  private unheard = 0
  /** Whether those wait for now (isLate). */
  private holding = false
  /** The last reading, when it was made, and the database's count of changes then. */
  private kept: { reading: Reading; atMs: number; changes: number } | null = null

  constructor(
    private db: ISqliteDatabase,
    private showMainWindow: () => void,
    private dismissals: SharedDismissals = sharedDismissals(db),
    /** Bring the events and dismissals of that account up to date; whether its server was reached. */
    private catchUp: (accountId: string) => Promise<boolean> = () => dismissals.refresh().then(() => true)
  ) {
    this.eventsRepo = new EventsRepo(db)
    this.calendarsRepo = new CalendarsRepo(db)
    this.settingsRepo = new SettingsRepo(db)
    this.reminderLog = new ReminderLogRepo(db)
    this.fired = this.reminderLog.load()
    this.state = new ReminderStateRepo(db)
    const saved = this.state.load()
    this.snoozed = saved.snoozed
    this.due = saved.due
    this.toRestore = saved.showing
  }

  start(): void {
    this.stop()
    this.timer = setInterval(() => void this.round(), TICK_MS)
    this.stopHearing = this.dismissals.onHeard(() => this.safeTick())
    void this.round()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.stopHearing?.()
    this.stopHearing = null
  }

  listActive(): ActiveReminder[] {
    return [...this.active.values()].sort((a, b) =>
      a.occurrence.startUtc.localeCompare(b.occurrence.startUtc)
    )
  }

  dismiss(key: string, nowMs = Date.now()): void {
    const entry = this.active.get(key)
    this.forget(key)
    if (!entry) return
    this.active.delete(key)
    this.broadcast()
    const { occurrence: occ } = entry
    const account = this.dismissals.accountId()
    const uid = this.eventsRepo.getReminderSources([occ.eventId]).get(occ.eventId)?.uid
    if (!uid || !account || this.calendarsRepo.listCalendars().find((c) => c.id === occ.calendarId)?.accountId !== account) return
    this.dismissals.dismiss(uid, dismissalStart(occ.startUtc, occ.allDay), nowMs)
  }

  snooze(key: string, length: SnoozeLength, nowMs = Date.now()): void {
    const entry = this.active.get(key)
    if (!entry) return
    const untilMs = length === 'start' ? snoozeStartMs(entry.occurrence, nowMs) : nowMs + length * 60_000
    if (untilMs === null || !(untilMs > nowMs)) return
    this.active.delete(key)
    this.snoozed.set(key, untilMs)
    this.due.set(key, nowMs)
    this.state.save(key, untilMs, nowMs)
    this.broadcast()
  }

  /** No longer on screen or snoozed. */
  private forget(key: string): void {
    this.due.delete(key)
    this.state.remove(key)
  }

  /**
   * A tick, once the server has said whether what is about to ring was
   * dismissed on the phone - or has not in ASK_MS, out of reach say, and it
   * rings all the same: should the answer come later, the card goes again.
   */
  private async round(): Promise<void> {
    if (this.asking) return
    this.asking = true
    try {
      const nowMs = Date.now()
      const look = this.look(nowMs)
      const shared = [...this.sharedRings(look, nowMs)]
      const late = shared.some(({ occ, dueMs }) => this.isLate(look, occ, dueMs, nowMs))
      this.holding = late && this.unheard < ROUNDS_HELD
      if (shared.length > 0) this.askedAt = nowMs
      if (late) {
        // Held until it is heard, should that take longer than this waits.
        const heard = await within(ASK_MS, this.catchUp(look.sharedAccount!).catch(() => false))
        this.unheard = heard ? 0 : this.unheard + 1
        if (heard) this.holding = false
      } else {
        this.unheard = 0
        if (shared.length > 0) await this.dismissals.refreshWithin(ASK_MS)
      }
    } catch {
      // As in safeTick.
    } finally {
      this.asking = false
    }
    if (!this.timer) return // stopped meanwhile
    this.safeTick()
    this.askWhileShowing()
  }

  /** Whether a card is up that the phone shows too: then hear, now and then, whether it was dismissed there. */
  private askWhileShowing(): void {
    // Either way, for a clock set back.
    if (this.active.size === 0 || Math.abs(Date.now() - this.askedAt) < ASK_AGAIN_MS - 1000) return
    const account = this.dismissals.accountId()
    const shared = new Set(this.calendarsRepo.listCalendars().filter((c) => c.accountId === account).map((c) => c.id))
    if (![...this.active.values()].some((entry) => shared.has(entry.occurrence.calendarId))) return
    this.askedAt = Date.now()
    void this.dismissals.refresh()
  }

  /** A tick that throws (say, the database closing under it at quit) must not
   *  take the interval with it. */
  private safeTick(): void {
    try {
      this.tick()
    } catch {
      // Next tick tries again.
    }
  }

  private look(nowMs: number): Look {
    return { ...this.reading(nowMs), sharedAccount: this.dismissals.accountId(), dismissedAt: this.dismissals.times() }
  }

  /**
   * The calendars, and what is in reach of a reminder. Read again when the
   * database has changed or KEPT_MS have gone by, and not on every tick: with
   * 8,000 events a reading is 25 to 45 ms of work, and a tick made two, day
   * and night in the tray.
   */
  private reading(nowMs: number): Reading {
    const changes = this.db.prepare('SELECT total_changes() AS n').get<{ n: number }>()!.n
    const kept = this.kept
    // Not one from later than now either: the clock can be set back.
    if (kept && kept.changes === changes && nowMs >= kept.atMs && nowMs - kept.atMs < KEPT_MS) return kept.reading
    const reading = this.read(nowMs)
    this.kept = { reading, atMs: nowMs, changes }
    return reading
  }

  private read(nowMs: number): Reading {
    // Every calendar rings, shown or hidden, as in One Calendar: hiding one
    // (by hand, or with a calendar set's Alt+1) changes what is drawn, not
    // what reminds you.
    const calendars = this.calendarsRepo.listCalendars()
    const calendarIds = calendars.map((c) => c.id)
    // A day either side: an all-day event's anchor is local midnight, which
    // can sit up to fourteen hours away from the UTC midnight it is stored at.
    // The range query returns what overlaps it, so anything still under way is
    // in it too. And what comes into reach while this reading is kept.
    const occurrences =
      calendarIds.length === 0
        ? []
        : this.eventsRepo.queryEventsByRange(
            calendarIds,
            new Date(nowMs - DAY_MS).toISOString(),
            new Date(nowMs + this.maxLeadMinutes() * 60_000 + DAY_MS + KEPT_MS).toISOString()
          )
    return {
      calendars,
      occurrences,
      current: new Map(occurrences.map((o) => [o.id, o])),
      sources: this.eventsRepo.getReminderSources(occurrences.map((o) => o.eventId))
    }
  }

  /** Whether the phone rings for `occ` too: an event of the account the dismissals are shared through. */
  private isShared(look: Look, occ: ExpandedOccurrence): boolean {
    return look.sharedAccount !== undefined && look.calendars.find((c) => c.id === occ.calendarId)?.accountId === look.sharedAccount
  }

  /** Whether `occ` was dismissed at `sinceMs` or later, which settles what was due by then. */
  private settled(look: Look, occ: ExpandedOccurrence, sinceMs: number): boolean {
    const uid = look.sources.get(occ.eventId)?.uid
    if (!uid || look.dismissedAt.size === 0 || !this.isShared(look, occ)) return false
    const at = look.dismissedAt.get(dismissalKey({ uid, start: dismissalStart(occ.startUtc, occ.allDay) }))
    return at !== undefined && at >= sinceMs
  }

  /** Each occurrence with a reminder due now, whether or not it has rung. */
  private *dueNow(look: Look, nowMs: number): Generator<{ occ: ExpandedOccurrence; anchorMs: number; ring: DueReminder; handled: DueReminder[]; isNew: boolean }> {
    const calendarDefaults = new Map(look.calendars.map((c) => [c.id, c.defaultReminders]))
    for (const occ of look.occurrences) {
      const source = look.sources.get(occ.eventId)
      // An invitation the user turned down is not something to be reminded of.
      if (source?.declined) continue
      const reminders = effectiveReminders(source?.reminders, occ.allDay, calendarDefaults.get(occ.calendarId))
      if (reminders.length === 0) continue

      const anchorMs = reminderAnchorMs(occ.startUtc, occ.allDay)
      const { ring, handled } = dueReminders(anchorMs, reminders, nowMs, GRACE_MS)
      if (ring) yield { occ, anchorMs, ring, handled, isNew: !this.fired.has(`${occ.id}|${ring.minutesBefore}`) }
    }
  }

  /** What a tick now would ring that the phone may have dismissed, and when each came due. */
  private *sharedRings(look: Look, nowMs: number): Generator<{ occ: ExpandedOccurrence; dueMs: number }> {
    for (const [key, untilMs] of this.snoozed) {
      const occ = look.current.get(key)
      if (untilMs <= nowMs && occ && endMs(occ) > nowMs && this.isShared(look, occ)) yield { occ, dueMs: untilMs }
    }
    for (const { occ, ring, isNew } of this.dueNow(look, nowMs)) {
      if (isNew && !this.snoozed.has(occ.id) && this.isShared(look, occ) && !this.settled(look, occ, ring.fireAtMs)) {
        yield { occ, dueMs: ring.fireAtMs }
      }
    }
  }

  /** Whether a reminder due at `dueMs` came due while the computer slept or was off, the phone
   *  rang for it, and there is time to ask what became of it. */
  private isLate(look: Look, occ: ExpandedOccurrence, dueMs: number, nowMs: number): boolean {
    const untilStart = reminderAnchorMs(occ.startUtc, occ.allDay) - nowMs
    return nowMs - dueMs > GRACE_MS && (untilStart <= 0 || untilStart > SOON_MS) && this.isShared(look, occ)
  }

  tick(nowMs = Date.now()): void {
    const look = this.look(nowMs)
    const { current } = look

    let changed = this.prune(nowMs, current)

    // Back on screen as they were at the last quit; they have rung already.
    for (const key of this.toRestore) {
      const occ = current.get(key)
      if (occ && endMs(occ) > nowMs) {
        this.active.set(key, { key, occurrence: occ })
        changed = true
      } else {
        this.forget(key)
      }
    }
    this.toRestore = []

    // Dismissed on the phone: off the screen, and out of the notification list.
    for (const [key, { occurrence }] of this.active) {
      if (!this.settled(look, occurrence, this.due.get(key) ?? 0)) continue
      this.active.delete(key)
      this.forget(key)
      for (const [notification, of] of this.onScreen) {
        if (of !== key) continue
        this.onScreen.delete(notification)
        notification.close()
      }
      changed = true
    }

    // Rung in this tick because its snooze was up.
    const back = new Set<string>()
    for (const [key, untilMs] of this.snoozed) {
      const occ = current.get(key)
      const sinceMs = this.due.get(key) ?? 0
      const dismissed = occ !== undefined && this.settled(look, occ, sinceMs)
      if (untilMs > nowMs && !dismissed) continue
      if (this.holding && occ && !dismissed && this.isLate(look, occ, untilMs, nowMs)) continue
      this.snoozed.delete(key)
      this.forget(key)
      // Over by the time the snooze is up: nothing left to remind of.
      if (!occ || dismissed || endMs(occ) <= nowMs) continue
      this.ring(occ, nowMs, sinceMs)
      back.add(key)
      changed = true
    }

    const newlyFired: { key: string; anchorMs: number }[] = []

    for (const { occ, anchorMs, ring, handled, isNew } of this.dueNow(look, nowMs)) {
      if (
        this.holding && isNew && !this.snoozed.has(occ.id) &&
        !this.settled(look, occ, ring.fireAtMs) && this.isLate(look, occ, ring.fireAtMs, nowMs)
      ) continue
      for (const d of handled) {
        const key = `${occ.id}|${d.minutesBefore}`
        if (this.fired.has(key)) continue
        this.fired.set(key, anchorMs)
        newlyFired.push({ key, anchorMs })
      }
      if (!isNew) continue
      // A snoozed reminder rings when its snooze is up, not before. It stands
      // for this one from now on: only a dismissal later than both ends it.
      const untilMs = this.snoozed.get(occ.id)
      if (untilMs !== undefined) {
        const dueMs = Math.max(this.due.get(occ.id) ?? 0, ring.fireAtMs)
        this.due.set(occ.id, dueMs)
        this.state.save(occ.id, untilMs, dueMs)
        continue
      }
      if (this.settled(look, occ, ring.fireAtMs)) continue
      // Snoozed until the event starts, with a reminder at the start as well:
      // the two are one notification.
      if (back.has(occ.id)) {
        const dueMs = Math.max(this.due.get(occ.id) ?? 0, ring.fireAtMs)
        this.due.set(occ.id, dueMs)
        this.state.save(occ.id, null, dueMs)
        continue
      }

      this.ring(occ, nowMs, ring.fireAtMs)
      changed = true
    }

    this.reminderLog.add(newlyFired)
    if (changed) this.broadcast()
  }

  private ring(occurrence: ExpandedOccurrence, nowMs: number, dueMs: number): void {
    this.active.set(occurrence.id, { key: occurrence.id, occurrence })
    this.due.set(occurrence.id, dueMs)
    this.state.save(occurrence.id, null, dueMs)
    this.notify(occurrence, nowMs)
  }

  /**
   * Drop what can no longer matter, and catch up with edits: a reminder whose
   * event is over, deleted, moved (an occurrence's id carries its start) or
   * hidden goes, and one whose event was renamed shows the new name. Fired
   * markers go once their occurrence is long past. Returns whether the active
   * list changed.
   */
  private prune(nowMs: number, current: Map<string, ExpandedOccurrence>): boolean {
    let forgot = false
    for (const [key, anchorMs] of this.fired) {
      if (anchorMs >= nowMs - DAY_MS) continue
      this.fired.delete(key)
      forgot = true
    }
    if (forgot) this.reminderLog.pruneBefore(nowMs - DAY_MS)

    let changed = false
    for (const [key, entry] of this.active) {
      const fresh = current.get(key)
      if (!fresh || endMs(fresh) <= nowMs) {
        this.active.delete(key)
        this.forget(key)
        changed = true
      } else if (JSON.stringify(fresh) !== JSON.stringify(entry.occurrence)) {
        this.active.set(key, { key, occurrence: fresh })
        changed = true
      }
    }
    for (const key of this.snoozed.keys()) {
      if (current.has(key)) continue
      this.snoozed.delete(key)
      this.forget(key)
    }
    return changed
  }

  /** The longest lead any reminder in use has, so the query window reaches
   *  every occurrence that could come due. */
  private maxLeadMinutes(): number {
    let max = 0
    for (const list of this.eventsRepo.listReminderListsInUse()) {
      for (const r of list) max = Math.max(max, r.minutesBefore)
    }
    return max
  }

  private notify(occ: ExpandedOccurrence, nowMs: number): void {
    if (!Notification.isSupported()) return
    const location = occ.location ? ` · ${occ.location}` : ''
    const body = `${this.describeWhen(occ, nowMs)}${location}`
    const notification = new Notification({
      title: occ.title,
      // Linux notification servers read the body as markup - links, images -
      // and a place comes from whoever sent the invitation.
      body: process.platform === 'linux' ? escapeNotificationMarkup(body) : body,
      silent: false
    })
    this.onScreen.set(notification, occ.id)
    if (this.onScreen.size > MAX_KEPT_NOTIFICATIONS) this.onScreen.delete(this.onScreen.keys().next().value!)
    notification.on('click', () => {
      this.onScreen.delete(notification)
      this.showMainWindow()
    })
    notification.on('close', () => this.onScreen.delete(notification))
    notification.show()
  }

  private describeWhen(occ: ExpandedOccurrence, nowMs: number): string {
    const when = describeReminderWhen(occ.startUtc, occ.allDay, nowMs)
    if (when.kind === 'now') return mt('notify.now')
    const timeFormat = this.settingsRepo.getSetting('timeFormat')
    const time = formatClockTime(when.start, timeFormat)
    const date = when.start.setLocale(getMainLocale()).toFormat('ccc d LLL')
    switch (when.kind) {
      case 'inMinutes':
        return mt('notify.inMinutes', { n: when.minutes, time })
      case 'todayAt':
        return mt('notify.todayAt', { time })
      case 'tomorrowAt':
        return mt('notify.tomorrowAt', { time })
      case 'onDateAt':
        return mt('notify.onDateAt', { date, time })
      case 'today':
        return mt('notify.today')
      case 'tomorrow':
        return mt('notify.tomorrow')
      case 'onDate':
        return mt('notify.onDate', { date })
    }
  }

  private broadcast(): void {
    const active = this.listActive()
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC_CHANNELS.REMINDERS.CHANGED, active)
    }
  }
}

/** When a reminder stops being worth showing: the event's end, or for an
 *  all-day event the end of its last local day. */
function endMs(occ: ExpandedOccurrence): number {
  if (!occ.allDay) return DateTime.fromISO(occ.endUtc, { zone: 'utc' }).toMillis()
  return DateTime.fromISO(occ.endUtc.slice(0, 10), { zone: 'local' }).endOf('day').toMillis()
}

/** What `answer` says, or false once `ms` have gone by; it goes on by itself after that. */
async function within(ms: number, answer: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const heard = await Promise.race([answer, new Promise<boolean>((resolve) => (timer = setTimeout(resolve, ms, false)))])
  clearTimeout(timer)
  return heard
}

/** `&`, `<` and `>` as entities, which every notification server shows as text. */
export function escapeNotificationMarkup(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
