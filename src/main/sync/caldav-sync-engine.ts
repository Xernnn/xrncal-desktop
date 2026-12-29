import type { ISqliteDatabase } from '../db/sqlite-driver'
import { SecureStore } from '../secure-store'
import { CalDavAdapter, type CalDavCredentials, type CalDavItem } from './caldav-adapter'
import { mayCarryCredentials } from './caldav-discover'
import { LOCAL_ACCOUNT_ID } from '../db/repos/detach-account'
import { describeError } from './http'
import { log } from '../log'
import { sharedDismissals, type SharedDismissals } from '../shared-dismissals'
import { SharedTemplates } from '../shared-templates'
import { serverOrigin } from '@shared/template-sync'
import { parseIcsContent } from '../ics/parse-ics'
import { answerOccurrences } from '../ics/merge-ics'
import { AccountsRepo } from '../db/repos/accounts-repo'
import { EventsRepo, ownAlarmOfSeries, type EventRow } from '../db/repos/events-repo'
import { CalendarsRepo } from '../db/repos/calendars-repo'
import { SyncStateRepo } from '../db/repos/sync-state-repo'
import { removeCalendar } from '../db/repos/remove-calendar'
import type { Attendee, AttendeeResponseStatus, SyncResult } from '@shared/event-model'
import { markSelfAttendee } from '@shared/event-model'
import { parseAlarmColumn, serializeAlarm } from '@shared/event-alarm'
import { mergePulledReminders, parseRemindersJson, serializeReminders } from '@shared/reminders'
import { ownOfSeries } from '@shared/series-update'

/**
 * Changed resources fetched by name (calendar-multiget) up to this many; past
 * it one full query costs less than the batches would.
 */
const MULTIGET_MAX = 500

/** Stored as the pull state of a calendar whose server reports no ctag. */
const PULLED_WITHOUT_CTAG = 'pulled'

/** The failure kept on a calendar the server no longer lists, held for its unsent changes. */
const CALENDAR_GONE = 'Not on the server'

export class CalDavSyncEngine {
  private secureStore: SecureStore
  private eventsRepo: EventsRepo
  private syncStateRepo: SyncStateRepo

  private dismissals: SharedDismissals
  private templates: SharedTemplates
  /** The server that will not keep templates, asked once a run. */
  private templatesRefused?: string
  private templatesSent?: string

  constructor(private db: ISqliteDatabase) {
    this.secureStore = new SecureStore(db)
    this.eventsRepo = new EventsRepo(db)
    this.syncStateRepo = new SyncStateRepo(db)
    this.dismissals = sharedDismissals(db)
    this.templates = new SharedTemplates(db)
  }

  /**
   * Sync calendar list from CalDAV server. Returns each calendar with its ctag,
   * which changes whenever anything in the calendar does.
   *
   * A listing that names none of the calendars this account holds is refused
   * before anything is written: an empty one, or one of other calendars only,
   * is also what a server answers when it has lost its folder or its rights
   * (a restore into the wrong place lists the principal and nothing else), and
   * read as it stands it would remove every calendar here (dropGoneCalendars).
   */
  async syncCalendarList(
    accountId: string,
    creds: CalDavCredentials
  ): Promise<{ id: string; ctag?: string }[]> {
    const adapter = new CalDavAdapter(creds)
    const { calendars: descriptors, templates, dismissals } = await adapter.listHome()
    const listed = new Set(descriptors.map((d) => d.href))
    const held = this.db.prepare('SELECT id FROM calendars WHERE account_id = ?').all<{ id: string }>(accountId)
    if (held.length > 0 && !held.some((c) => listed.has(c.id))) {
      throw new Error("The server's calendar list names none of this account's calendars")
    }
    const now = new Date().toISOString()
    const syncedCalendars: { id: string; ctag?: string }[] = []

    for (const desc of descriptors) {
      const calId = desc.href
      const name = desc.displayName || 'CalDAV Calendar'
      const color = desc.color || '#10b981'
      const isReadOnly = desc.isReadOnly === true

      // The id is the href the server names, so a server could name any
      // calendar here: `calendar-local-default`, a Google calendar's address.
      // A CalDAV calendar is a URL its password may be sent to (the same host
      // or domain); nothing else of this server's is a calendar it can sync,
      // and no other provider's or the app's own ids are such URLs.
      if (!mayCarryCredentials(creds.url, calId)) continue

      const existing = this.db
        .prepare('SELECT id, account_id FROM calendars WHERE id = ?')
        .get<{ id: string; account_id: string }>(calId)

      // Only this account's calendar, or one detached from it onto the local
      // account (a URL id there can only be that), is its to rename and sync.
      // Another CalDAV account signed in to the same calendar (the same user
      // added twice under the old account ids) would sync it a second time,
      // with its own copy of every push. Connecting decides which account holds
      // it (resolveCalDavAccount()); the other one leaves it alone.
      if (existing && existing.account_id !== accountId && existing.account_id !== LOCAL_ACCOUNT_ID) continue

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO calendars (id, account_id, name, color, is_visible, is_read_only, is_default, created_at, updated_at)
             VALUES (?, ?, ?, ?, 1, ?, 0, ?, ?)`
          )
          .run(calId, accountId, name, color, isReadOnly ? 1 : 0, now, now)
      } else {
        // A calendar that can be written to takes the server's colour, so one
        // changed on another device shows here too - unless a colour picked
        // here is on its way there (calendar_color_push) or stays here
        // (color_is_custom: the server would not take it). A read-only
        // calendar keeps the colour it was first seen with, or one picked here.
        // Written only when something of it changed: this runs on every poll.
        const serverColor = !isReadOnly && desc.color ? desc.color : null
        this.db
          .prepare(
            `UPDATE calendars
             SET name = ?, is_read_only = ?, updated_at = ?,
                 color = CASE
                   WHEN ? IS NOT NULL AND color_is_custom = 0
                     AND id NOT IN (SELECT calendar_id FROM calendar_color_push)
                   THEN ? ELSE color END
             WHERE id = ?
               AND (name IS NOT ? OR is_read_only IS NOT ?
                 OR (? IS NOT NULL AND color IS NOT ? AND color_is_custom = 0
                   AND id NOT IN (SELECT calendar_id FROM calendar_color_push)))`
          )
          .run(
            name, isReadOnly ? 1 : 0, now, serverColor, serverColor,
            calId, name, isReadOnly ? 1 : 0, serverColor, serverColor
          )
      }

      syncedCalendars.push({ id: calId, ctag: desc.ctag })
    }

    if (this.dismissals.accountId() === accountId) await this.dismissals.exchange(adapter, creds.url, dismissals)
    await this.syncTemplates(accountId, adapter, creds, templates)
    return syncedCalendars
  }

  /**
   * Bring the event templates here and on the server together (template-sync.ts).
   * The first CalDAV account holds them: with two, one's place and calendar
   * names are not the other server's business. Whatever goes wrong is left for
   * the next sync, and is never the account's failure - its events come first.
   */
  private async syncTemplates(
    accountId: string,
    adapter: CalDavAdapter,
    creds: CalDavCredentials,
    onServer: string | undefined
  ): Promise<void> {
    if (new AccountsRepo(this.db).listActive('caldav')[0]?.id !== accountId) return
    const wanted = this.templates.merge(onServer, serverOrigin(creds.url))
    if (!wanted || this.templatesRefused === creds.url) return
    // It said yes and then had nothing: it does not keep them.
    if (!onServer && wanted === this.templatesSent) return
    try {
      if ((await adapter.saveTemplates(wanted)) === 'refused') this.templatesRefused = creds.url
      else this.templatesSent = wanted
    } catch (err) {
      log('warn', `Templates not sent: ${describeError(err)}`)
    }
  }

  /**
   * Remove this account's calendars that the calendar list (`listed`, as
   * syncCalendarList returned it) no longer names: deleted on the server, from
   * another device or the server's own page. They used to stay here for good,
   * events and all, while the phone dropped them.
   *
   * One holding a change not yet sent - an edit, a conflict, an answer to an
   * invitation, a changed date of a series - stays, marked as not on the
   * server, and is returned: removing it would lose the change unseen. It goes
   * at the first listing after the change is settled here (the event deleted,
   * or moved to another calendar). Only a real listing gets here: the list is
   * read from a complete multistatus (discoverCalendars), and one naming none
   * of the account's calendars has already failed the sync.
   */
  private dropGoneCalendars(accountId: string, listed: ReadonlySet<string>): { removed: number; kept: string[] } {
    const gone = this.db
      .prepare('SELECT id, name FROM calendars WHERE account_id = ? ORDER BY name')
      .all<{ id: string; name: string }>(accountId)
      .filter((c) => !listed.has(c.id))
    let removed = 0
    const kept: string[] = []
    for (const cal of gone) {
      if (this.holdsUnsentChanges(cal.id)) {
        this.syncStateRepo.recordFailure(cal.id, CALENDAR_GONE)
        kept.push(cal.name)
      } else if (removeCalendar(this.db, cal.id)) {
        removed++
      }
    }
    return { removed, kept }
  }

  /** Whether a calendar holds anything of this computer's that its server has not had yet. */
  private holdsUnsentChanges(calendarId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 AS found FROM events
           WHERE calendar_id = ? AND (has_conflict = 1 OR (is_deleted = 0 AND (dirty = 1 OR rsvp_pending IS NOT NULL)))
           UNION ALL
           SELECT 1 FROM event_exceptions x JOIN events e ON e.id = x.master_event_id
           WHERE e.calendar_id = ? AND e.is_deleted = 0 AND x.dirty = 1
           LIMIT 1`
        )
        .get<{ found: number }>(calendarId, calendarId)
    )
  }

  /**
   * Send the colours picked here for this account's calendars
   * (calendar_color_push) to the server, as calendar-color. A server that will
   * not take one leaves it on this computer (color_is_custom), where syncs
   * keep it; any other failure leaves it waiting, to be sent at the next sync,
   * and is returned. A colour picked again while one was on its way is sent
   * next time.
   */
  async pushCalendarColors(accountId: string, creds: CalDavCredentials): Promise<{ lastError?: string }> {
    const waiting = this.db
      .prepare(
        `SELECT p.calendar_id AS id, p.color FROM calendar_color_push p
         JOIN calendars c ON c.id = p.calendar_id WHERE c.account_id = ?`
      )
      .all<{ id: string; color: string }>(accountId)
    if (waiting.length === 0) return {}

    const adapter = new CalDavAdapter(creds)
    let lastError: string | undefined
    for (const cal of waiting) {
      try {
        // As in syncCalendarList: only a URL this account's password may go to.
        const outcome = mayCarryCredentials(creds.url, cal.id) ? await adapter.setCalendarColor(cal.id, cal.color) : 'refused'
        this.db.transaction(() => {
          const sent = this.db
            .prepare('DELETE FROM calendar_color_push WHERE calendar_id = ? AND color = ?')
            .run(cal.id, cal.color).changes
          if (sent > 0 && outcome === 'refused') {
            this.db
              .prepare('UPDATE calendars SET color_is_custom = 1, updated_at = ? WHERE id = ?')
              .run(new Date().toISOString(), cal.id)
          }
        })()
      } catch (err) {
        lastError = describeError(err)
      }
    }
    return { lastError }
  }

  /**
   * Pull events from a CalDAV calendar collection.
   *
   * The listing is the whole calendar, so it also says what is gone: a row that
   * has been on the server and is no longer listed was deleted elsewhere (OneCal,
   * another client) and is deleted here too.
   */
  async pullCalendarEvents(
    calendarId: string,
    creds: CalDavCredentials,
    /** The account's address, to find its own entry in each guest list. */
    selfEmail?: string
  ): Promise<{ pulledCount: number }> {
    const adapter = new CalDavAdapter(creds)
    const { items: rawIcsList, unchanged, missing } = await this.downloadChanged(adapter, calendarId)
    let pulledCount = 0

    // An event created here keeps its own id, and one pulled before its href was
    // recorded is keyed by its UID, so looking a pulled event up by id alone
    // missed every event xrncal had pushed and inserted a second copy. Prefer the
    // href, then the locally created row, which exceptions and lunar links name.
    // Two lookups, not one with an OR: that could use neither index and scanned
    // the calendar for every event, which on a whole-calendar pull is n². An
    // event moved out of this calendar here is still in it on the server until
    // the move is pushed, under its old href; read as new, it was pulled back
    // in, a second copy beside the moved one. A date of someone else's series
    // kept on its own shares its resource's href, and is never the one meant.
    const movingOut = new Map(
      this.db
        .prepare('SELECT provider_event_id, id FROM events WHERE moved_from_calendar_id = ? AND provider_event_id IS NOT NULL')
        .all<{ provider_event_id: string; id: string }>(calendarId)
        .map((r) => [r.provider_event_id, r.id])
    )
    const findLocalId = (href: string, uid: string): string | undefined =>
      this.db
        .prepare('SELECT id FROM events WHERE calendar_id = ? AND provider_event_id = ? AND recurrence_id IS NULL')
        .get<{ id: string }>(calendarId, href)?.id ??
      movingOut.get(href) ??
      this.db
        .prepare(
          'SELECT id FROM events WHERE calendar_id = ? AND uid = ? AND recurrence_id IS NULL ORDER BY (id <> uid) DESC LIMIT 1'
        )
        .get<{ id: string }>(calendarId, uid)?.id

    // A new event is keyed by its UID, but ids span every calendar and a UID
    // only has to be unique within one: the same event can sit in two calendars
    // (an invitation copied across). Upserting onto the other calendar's row
    // would have overwritten it, so that case gets an id of its own.
    const newLocalId = (uid: string): string =>
      this.db.prepare('SELECT 1 AS taken FROM events WHERE id = ?').get<{ taken: number }>(uid)
        ? `evt_${Math.random().toString(36).slice(2, 10)}`
        : uid

    this.db.transaction(() => {
      const listedIds = new Set<string>()
      // A resource that went between the listing and the download proves nothing either way.
      let unreadable = missing

      // Resources listed with the etag they were last read at are left as they are.
      if (unchanged.size > 0) {
        const known = this.db
          .prepare('SELECT id, provider_event_id FROM events WHERE calendar_id = ? AND provider_event_id IS NOT NULL')
          .all<{ id: string; provider_event_id: string }>(calendarId)
        for (const row of known) {
          if (unchanged.has(row.provider_event_id)) listedIds.add(row.id)
        }
      }

      for (const item of rawIcsList) {
        try {
          const parsed = parseIcsContent(item.ics ?? '', calendarId)
          // A VEVENT the reader had to leave out could be any of the resource's.
          // Read as all there is, the resource lost it here: its row was deleted
          // as gone from the server, and never came back, its etag matching
          // nothing stored. Unreadable instead, so what is stored stays.
          if (parsed.skipped > 0) throw new Error(`${item.href} holds a VEVENT that could not be read`)
          const now = new Date().toISOString()

          const idByUid = new Map<string, string>()
          for (const evt of parsed.events) {
            const uid = evt.uid || `evt_${Math.random().toString(36).slice(2, 10)}`
            const eventId = findLocalId(item.href, uid) ?? newLocalId(uid)
            listedIds.add(eventId)
            idByUid.set(uid, eventId)
            const stored = this.db
              .prepare('SELECT reminders, rsvp_pending FROM events WHERE id = ?')
              .get<{ reminders: string | null; rsvp_pending: string | null }>(eventId)
            const reminders = mergePulledReminders(
              'caldav',
              stored ? parseRemindersJson(stored.reminders) : undefined,
              evt.reminders ?? undefined
            )
            const applied = this.db
              .prepare(
                `INSERT INTO events (
                  id, provider_event_id, calendar_id, uid, title, notes, location,
                  dtstart_utc, dtend_utc, tzid, all_day, rrule, exdate, color,
                  meeting_url, reminders, alarm, etag, dirty, is_deleted, attendees_synced, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  provider_event_id = excluded.provider_event_id,
                  uid = excluded.uid,
                  title = excluded.title,
                  notes = excluded.notes,
                  location = excluded.location,
                  dtstart_utc = excluded.dtstart_utc,
                  dtend_utc = excluded.dtend_utc,
                  tzid = excluded.tzid,
                  all_day = excluded.all_day,
                  rrule = excluded.rrule,
                  exdate = excluded.exdate,
                  color = excluded.color,
                  meeting_url = excluded.meeting_url,
                  reminders = excluded.reminders,
                  alarm = excluded.alarm,
                  etag = excluded.etag,
                  dirty = 0,
                  is_deleted = 0,
                  attendees_synced = 1,
                  updated_at = excluded.updated_at
                WHERE events.dirty = 0 AND events.has_conflict = 0`
              )
              .run(
                eventId,
                item.href,
                calendarId,
                uid,
                evt.title,
                evt.notes || null,
                evt.location || null,
                evt.dtStartUtc,
                evt.dtEndUtc,
                evt.tzid || 'UTC',
                evt.allDay ? 1 : 0,
                evt.rrule || null,
                evt.exdate || null,
                evt.color || null,
                evt.meetingUrl || null,
                serializeReminders(reminders),
                serializeAlarm(evt.alarm),
                item.etag || null,
                now,
                now
              )
            // A reply still on its way would be overwritten by the old answer.
            if (applied.changes > 0 && !stored?.rsvp_pending) {
              this.eventsRepo.replaceAttendees(eventId, markSelfAttendee(evt.attendees ?? [], selfEmail))
            }
            // What an edit here has to keep of what other clients stored.
            if (applied.changes > 0) this.saveServerCopy(eventId, item.ics ?? '')
            pulledCount++
          }

          pulledCount += this.pullStandaloneOccurrences(
            calendarId,
            item,
            parsed.exceptions.filter((x) => !x.masterUid || !idByUid.has(x.masterUid)),
            listedIds,
            selfEmail,
            now
          )
          this.pullOccurrenceExceptions(parsed.exceptions, parsed.events, idByUid, now)
        } catch {
          // An item that will not parse is skipped; the rest of the calendar still syncs.
          unreadable++
        }
      }

      // Unsent edits and conflicts stay, as does anything that has never reached
      // the server, and lunar masters, which never leave this machine. An item
      // that would not parse could be any row, so then nothing is removed.
      if (unreadable === 0) {
        const synced = this.db
          .prepare(
            `SELECT id FROM events
             WHERE calendar_id = ? AND dirty = 0 AND has_conflict = 0 AND lunar_rule IS NULL
               AND (etag IS NOT NULL OR provider_event_id IS NOT NULL)`
          )
          .all<{ id: string }>(calendarId)
        for (const row of synced) {
          if (listedIds.has(row.id)) continue
          this.db.prepare('DELETE FROM events WHERE id = ?').run(row.id)
          pulledCount++
        }
      }
    })()

    return { pulledCount }
  }

  /**
   * The resources to write, and the hrefs listed with the etag they were last
   * read at.
   *
   * One event edited on the phone changes the calendar's ctag, and the pull used
   * to download every event and rewrite every row for it: ~3.7 s of FTS
   * re-indexing on ~8,000 events, with the main process blocked throughout. Now
   * the etags are listed first and only resources whose etag differs from the
   * stored one are downloaded. A calendar with no pull state - its first sync,
   * or a migration cleared `sync_token` so stored rows are read again - is
   * downloaded and written whole.
   */
  private async downloadChanged(
    adapter: CalDavAdapter,
    calendarId: string
  ): Promise<{ items: CalDavItem[]; unchanged: Set<string>; missing: number }> {
    if (this.syncStateRepo.getSyncToken(calendarId) === null) {
      const whole = await adapter.pullCalendarEvents(calendarId)
      return { items: whole.rawIcsList, unchanged: new Set(), missing: whole.withoutData }
    }

    const stored = new Map<string, string | null>()
    // With the rows moved out of this calendar whose move is still to be pushed.
    const rows = this.db
      .prepare(
        `SELECT provider_event_id, etag FROM events
         WHERE (calendar_id = ? OR moved_from_calendar_id = ?) AND provider_event_id IS NOT NULL`
      )
      .all<{ provider_event_id: string; etag: string | null }>(calendarId, calendarId)
    for (const { provider_event_id: href, etag } of rows) {
      // Rows read from one resource that disagree get it read again.
      stored.set(href, stored.has(href) && stored.get(href) !== etag ? null : etag)
    }
    const isUnchanged = (item: { href: string; etag?: string }): boolean =>
      Boolean(item.etag) && stored.get(item.href) === item.etag

    const listing = await adapter.listEventEtags(calendarId)
    const unchanged = new Set(listing.filter(isUnchanged).map((l) => l.href))
    const changed = listing.filter((l) => !unchanged.has(l.href)).map((l) => l.href)
    if (changed.length === 0) return { items: [], unchanged, missing: 0 }

    const fetched = changed.length <= MULTIGET_MAX ? await adapter.fetchEvents(calendarId, changed) : null
    if (fetched) {
      const got = new Set(fetched.map((i) => i.href))
      return { items: fetched, unchanged, missing: changed.filter((href) => !got.has(href)).length }
    }

    // Too many to name one by one, or a server without multiget: the whole
    // calendar, written only where it changed.
    const whole = await adapter.pullCalendarEvents(calendarId)
    const all = whole.rawIcsList
    return {
      items: all.filter((i) => !isUnchanged(i)),
      unchanged: new Set(all.filter(isUnchanged).map((i) => i.href)),
      missing: whole.withoutData
    }
  }

  /**
   * The dates a resource holds of a series it does not have: an invitation to
   * one or a few dates of someone else's series, which a scheduling server
   * delivers without the series. They used to be dropped, with no series to go
   * on, and the invitation never showed. Each is now an event of its own that
   * keeps its RECURRENCE-ID (`recurrence_id`), so a push answers it inside the
   * server's copy (pushOccurrenceAnswers). A date the resource no longer holds
   * on its own - withdrawn, or on its series now that the resource has that -
   * goes, unless it has an unsent answer, which its push then finds nothing for.
   */
  private pullStandaloneOccurrences(
    calendarId: string,
    item: CalDavItem,
    occurrences: ReturnType<typeof parseIcsContent>['exceptions'],
    listedIds: Set<string>,
    selfEmail: string | undefined,
    now: string
  ): number {
    let pulled = 0
    const kept = new Set<string>()
    for (const occ of occurrences) {
      // A date cancelled outright has nothing to show.
      if (occ.isCancelled || !occ.dtStartUtc || !occ.dtEndUtc) continue
      const stored = this.db
        .prepare(
          'SELECT id, reminders, rsvp_pending FROM events WHERE calendar_id = ? AND provider_event_id = ? AND recurrence_id = ?'
        )
        .get<{ id: string; reminders: string | null; rsvp_pending: string | null }>(
          calendarId,
          item.href,
          occ.originalStartUtc
        )
      const id = stored?.id ?? `evt_${Math.random().toString(36).slice(2, 10)}`
      kept.add(id)
      listedIds.add(id)
      const reminders = mergePulledReminders(
        'caldav',
        stored ? parseRemindersJson(stored.reminders) : undefined,
        occ.reminders ?? undefined
      )
      const applied = this.db
        .prepare(
          `INSERT INTO events (
            id, provider_event_id, recurrence_id, calendar_id, uid, title, notes, location,
            dtstart_utc, dtend_utc, tzid, all_day, meeting_url, reminders, alarm, etag,
            dirty, is_deleted, attendees_synced, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            uid = excluded.uid,
            title = excluded.title,
            notes = excluded.notes,
            location = excluded.location,
            dtstart_utc = excluded.dtstart_utc,
            dtend_utc = excluded.dtend_utc,
            tzid = excluded.tzid,
            all_day = excluded.all_day,
            meeting_url = excluded.meeting_url,
            reminders = excluded.reminders,
            alarm = excluded.alarm,
            etag = excluded.etag,
            dirty = 0,
            is_deleted = 0,
            attendees_synced = 1,
            updated_at = excluded.updated_at
          WHERE events.dirty = 0 AND events.has_conflict = 0`
        )
        .run(
          id,
          item.href,
          occ.originalStartUtc,
          calendarId,
          occ.masterUid || id,
          occ.title || 'Untitled Event',
          occ.notes || null,
          occ.location || null,
          occ.dtStartUtc,
          occ.dtEndUtc,
          occ.tzid || 'UTC',
          occ.allDay ? 1 : 0,
          occ.meetingUrl || null,
          serializeReminders(reminders),
          serializeAlarm(occ.alarm),
          item.etag || null,
          now,
          now
        )
      // A reply still on its way would be overwritten by the old answer.
      if (applied.changes > 0 && !stored?.rsvp_pending) {
        this.eventsRepo.replaceAttendees(id, markSelfAttendee(occ.attendees ?? [], selfEmail))
      }
      if (applied.changes > 0) this.saveServerCopy(id, item.ics ?? '')
      pulled++
    }

    const before = this.db
      .prepare(
        `SELECT id FROM events
         WHERE calendar_id = ? AND provider_event_id = ? AND recurrence_id IS NOT NULL AND dirty = 0 AND has_conflict = 0`
      )
      .all<{ id: string }>(calendarId, item.href)
    for (const row of before) {
      if (kept.has(row.id)) continue
      this.db.prepare('DELETE FROM events WHERE id = ?').run(row.id)
      pulled++
    }
    return pulled
  }

  /**
   * A series' changed and cancelled occurrences are RECURRENCE-ID components in
   * the same resource as its master. The pull used to drop them, so a moved
   * occurrence showed at its old time - and the next push of that series from
   * here re-PUT it without them, erasing them on the server for every client.
   * Overrides the server no longer has are dropped too, unless they or their
   * series have unsent edits.
   */
  private pullOccurrenceExceptions(
    exceptions: ReturnType<typeof parseIcsContent>['exceptions'],
    masters: ReturnType<typeof parseIcsContent>['events'],
    idByUid: Map<string, string>,
    now: string
  ): void {
    const listed = new Map<string, Set<string>>()

    for (const exc of exceptions) {
      const masterId = exc.masterUid ? idByUid.get(exc.masterUid) : undefined
      if (!masterId) continue
      if (!listed.has(masterId)) listed.set(masterId, new Set())
      listed.get(masterId)!.add(exc.originalStartUtc)
      // An override is a whole event, so it carries the series' text. What it
      // only repeats is the series' (NULL), as an edit here stores it
      // (ownOfSeries): stored as the override's own, it held the moved week to
      // the series' text of that day, and a rename here skipped it - in what
      // was sent back to the server too. One without the DESCRIPTION or
      // LOCATION its series has has none ('', removed from that occurrence
      // alone); stored as NULL, it took the series' text back on every pull.
      // The series is the server's, in the same resource: one with an edit
      // here still to send is not what the override was written against.
      const series = masters.find((m) => m.uid === exc.masterUid)
      const own = (text: string | undefined, seriesText: string | undefined): string | null =>
        ownOfSeries(text ?? '', seriesText) ?? null

      this.db
        .prepare(
          `INSERT INTO event_exceptions (
            id, master_event_id, original_start_utc, is_cancelled,
            title, notes, location, dtstart_utc, dtend_utc, tzid, all_day, color, alarm,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(master_event_id, original_start_utc) DO UPDATE SET
            is_cancelled = excluded.is_cancelled,
            title = excluded.title,
            notes = excluded.notes,
            location = excluded.location,
            dtstart_utc = excluded.dtstart_utc,
            dtend_utc = excluded.dtend_utc,
            tzid = excluded.tzid,
            all_day = excluded.all_day,
            color = excluded.color,
            alarm = excluded.alarm,
            updated_at = excluded.updated_at
          WHERE event_exceptions.dirty = 0`
        )
        .run(
          `exc_${masterId}_${exc.originalStartUtc.replace(/[:.]/g, '')}`,
          masterId,
          exc.originalStartUtc,
          exc.isCancelled ? 1 : 0,
          ownOfSeries(exc.title, series?.title) || null,
          exc.isCancelled ? null : own(exc.notes, series?.notes),
          exc.isCancelled ? null : own(exc.location, series?.location),
          exc.dtStartUtc || null,
          exc.dtEndUtc || null,
          exc.tzid || null,
          exc.allDay === undefined ? null : exc.allDay ? 1 : 0,
          exc.color || null,
          exc.isCancelled ? null : ownAlarmOfSeries(exc.alarm, series?.alarm),
          now,
          now
        )
    }

    for (const masterId of new Set(idByUid.values())) {
      const keep = listed.get(masterId)
      const stale = this.db
        .prepare(
          `SELECT x.id, x.original_start_utc FROM event_exceptions x
           JOIN events e ON e.id = x.master_event_id
           WHERE x.master_event_id = ? AND x.dirty = 0 AND e.dirty = 0`
        )
        .all<{ id: string; original_start_utc: string }>(masterId)
      for (const row of stale) {
        if (!keep?.has(row.original_start_utc)) {
          this.db.prepare('DELETE FROM event_exceptions WHERE id = ?').run(row.id)
        }
      }
    }
  }

  /**
   * Push local dirty modifications to CalDAV server
   */
  async pushDirtyEvents(
    calendarId: string,
    creds: CalDavCredentials,
    /** The account's address: the ORGANIZER of guests added here. */
    selfEmail?: string
  ): Promise<{ pushedCount: number; errorCount: number; lastError?: string }> {
    const adapter = new CalDavAdapter(creds)
    const calendar = new CalendarsRepo(this.db).getCalendarById(calendarId)
    if (!calendar) return { pushedCount: 0, errorCount: 0 }

    // A reply to an invitation is a PUT like any edit here: the server reads
    // the new PARTSTAT and passes it on to the organizer.
    const dirtyRows = this.db
      .prepare(
        `SELECT * FROM events
         WHERE calendar_id = ? AND (dirty = 1 OR rsvp_pending IS NOT NULL) AND has_conflict = 0`
      )
      .all<EventRow>(calendarId)

    // A series whose master is clean but which has a pending occurrence override
    // or cancellation still needs re-PUTting: CalDAV keeps the whole series in
    // one resource, so the exception rides along with the master.
    const dirtyIds = new Set(dirtyRows.map((r) => r.id))
    for (const master of this.eventsRepo.listMastersWithDirtyExceptions(calendarId)) {
      if (dirtyIds.has(master.id)) continue
      const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get<EventRow>(master.id)
      if (row) dirtyRows.push(row)
    }

    // Deletes go first. One of them can be the copy a moved event left behind
    // (EventsRepo.leaveBehind), at the very address an event moved back in this
    // pass is about to be written to.
    dirtyRows.sort((a, b) => b.is_deleted - a.is_deleted)

    let pushedCount = 0
    let errorCount = 0
    /** Why the last push failed; conflicts are left out, as they have their own way out. */
    let lastError: string | undefined
    /** Resources of dates standing on their own, already sent this pass. */
    const answered = new Set<string>()

    for (const row of dirtyRows) {
      try {
        // A date of someone else's series kept on its own (see
        // pullStandaloneOccurrences): the resource is the organizer's, and its
        // dates go back together, answered inside the server's copy.
        if (row.recurrence_id !== null) {
          const href = row.provider_event_id ?? ''
          if (answered.has(href)) continue
          answered.add(href)
          const outcome = await this.pushOccurrenceAnswers(adapter, calendarId, href)
          if (outcome === 'conflict') errorCount++
          if (outcome === 'pushed') pushedCount++
          continue
        }

        const isDeleted = row.is_deleted === 1

        if (isDeleted) {
          // The resource is an event's again: one moved away and back was
          // written to it after this row was read. There is nothing to delete.
          if (row.provider_event_id && this.isLiveCopy(row.provider_event_id, row.id)) {
            this.db.prepare('DELETE FROM events WHERE id = ? AND is_deleted = 1').run(row.id)
            continue
          }
          // From where the server has it, which a move not yet pushed has not changed.
          // Only the version read here: an edit made on another device since is
          // the user's to weigh (as on Google and Outlook), not to delete unseen -
          // unless they chose this version over the server's ("keep mine").
          const holder = row.moved_from_calendar_id || calendarId
          const ok = await adapter.deleteEvent(
            holder,
            row.uid || row.id,
            row.provider_event_id || undefined,
            row.keep_mine === 1 ? undefined : row.etag ?? undefined
          )
          if (ok === 'conflict') {
            this.db.prepare('UPDATE events SET has_conflict = 1 WHERE id = ?').run(row.id)
            errorCount++
          } else if (ok) {
            this.eventsRepo.forgetPushedDelete(row.id, row.updated_at)
            pushedCount++
          } else {
            lastError = 'The server refused to delete an event'
            errorCount++
          }
        } else {
          const serverCopy = this.db
            .prepare('SELECT ics FROM event_sources WHERE event_id = ?')
            .get<{ ics: string }>(row.id)?.ics
          const sendsGuests = row.attendees_synced === 1 || !row.etag
          // What this PUT carries, so only that is marked as landed.
          const sentExceptions = this.eventsRepo.getExceptionsForEvent(row.id)
          // A move from another calendar of this account (see recordCalendarMove).
          // The PUT used to go to the old href - back into the old calendar - and
          // the next pulls undid the move. Now the resource is PUT into this
          // calendar as a new one and only then deleted from the old, so the
          // server never goes without it.
          const movedFrom =
            row.moved_from_calendar_id && row.moved_from_calendar_id !== calendarId ? row.moved_from_calendar_id : null
          const providerEventId = movedFrom ? undefined : row.provider_event_id || undefined
          const uid = providerEventId ? row.uid : this.eventsRepo.uidForNewResource(row.id, calendarId, row.uid)
          const pushRes = await adapter.pushEvent(
            calendar,
            {
              id: row.id,
              providerEventId,
              calendarId: row.calendar_id,
              uid,
              title: row.title,
              notes: row.notes ?? undefined,
              location: row.location ?? undefined,
              dtStartUtc: row.dtstart_utc,
              dtEndUtc: row.dtend_utc,
              tzid: row.tzid,
              allDay: row.all_day === 1,
              rrule: row.rrule ?? undefined,
              exdate: row.exdate ?? undefined,
              color: row.color ?? undefined,
              meetingUrl: row.meeting_url ?? undefined,
              reminders: parseRemindersJson(row.reminders),
              alarm: parseAlarmColumn(row.alarm),
              // An unknown guest list is not sent; the server's copy keeps its
              // guests when there is one, and without it the PUT has none.
              attendees: sendsGuests
                ? withOrganizer(this.eventsRepo.getEventById(row.id)?.event.attendees ?? [], selfEmail)
                : undefined,
              // The precondition: none for a new resource, or once the user has
              // chosen this version over the server's ("keep mine" on a conflict).
              etag: movedFrom || row.keep_mine === 1 ? undefined : row.etag ?? undefined,
              dirty: false,
              isDeleted: false,
              createdAt: row.created_at,
              updatedAt: row.updated_at
            },
            sentExceptions,
            serverCopy ? { ics: serverCopy, keepAttendees: !sendsGuests } : undefined
          )

          if (pushRes.success) {
            // The row is the new resource from here, and the old one a deleted
            // event of the calendar it is in, in one step. The old href used to
            // stay on the row until its delete had landed, so nothing recorded
            // the new copy: a calendar picked again before then - the delete
            // refused, or the request still out - moved the event from the old
            // address once more and left this copy on the server, to be read
            // back in as a second event.
            const newHref = pushRes.href || row.provider_event_id
            const oldHref = movedFrom && row.provider_event_id !== newHref ? row.provider_event_id : null
            let leftBehind: string | undefined
            this.db.transaction(() => {
              this.eventsRepo.markEventPushed(row.id, {
                providerEventId: newHref,
                // A server that sends no ETag back leaves the version unknown
                // until the next pull reads it. Keeping the old one made the
                // next edit's PUT (and delete) fail as a conflict nobody caused.
                etag: pushRes.etag || null,
                sentUpdatedAt: row.updated_at,
                calendarId,
                clearRsvp: true
              })
              if (movedFrom && oldHref) {
                leftBehind = this.eventsRepo.leaveBehind(row.id, movedFrom, { providerEventId: oldHref, etag: row.etag })
              }
              // The server now holds the list this PUT carried. For a new event
              // nothing else would say so: the next pull skips the resource as
              // unchanged, and without the flag every later push went without
              // guests, replacing the meeting with one that had none.
              if (sendsGuests) this.db.prepare('UPDATE events SET attendees_synced = 1 WHERE id = ?').run(row.id)
            })()
            // Now, not when the old calendar is next pushed: until it is gone,
            // every other device shows the event in both calendars.
            if (leftBehind && movedFrom && oldHref) {
              if (await adapter.deleteEvent(movedFrom, row.uid || row.id, oldHref)) {
                this.db.prepare('DELETE FROM events WHERE id = ? AND is_deleted = 1').run(leftBehind)
              } else {
                lastError = 'The server refused to delete a moved event from the calendar it was moved out of'
                errorCount++
              }
            }
            if (serverCopy && pushRes.body) this.saveServerCopy(row.id, pushRes.body)
            this.eventsRepo.markExceptionsSyncedForMaster(row.id, sentExceptions)
            pushedCount++
          } else if (pushRes.conflict) {
            this.db.prepare('UPDATE events SET has_conflict = 1 WHERE id = ?').run(row.id)
            errorCount++
          } else {
            errorCount++
          }
        }
      } catch (err) {
        lastError = describeError(err)
        errorCount++
      }
    }

    return { pushedCount, errorCount, lastError }
  }

  /** Whether an event that is not deleted is kept at `href` - by a row other than `exceptId`. */
  private isLiveCopy(href: string, exceptId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          'SELECT 1 AS found FROM events WHERE provider_event_id = ? AND is_deleted = 0 AND recurrence_id IS NULL AND id <> ? LIMIT 1'
        )
        .get<{ found: number }>(href, exceptId)
    )
  }

  /**
   * The one clean-up migration 035 asked for: the changed dates past a
   * series' end, which a push from here no longer sends, taken out of the
   * series' resource on the server too, so the phone stops showing them.
   *
   * It goes by the server's copy, read just before and written back only if
   * it is still that version (CalDavAdapter.dropChangesPastEnd), with nothing
   * else in it changed; the pull that follows reads it back here. A series with
   * an edit or a conflict here waits: that push writes it whole, without them.
   * A series is done once its resource has none (or is gone, or the server
   * will not have it); one changed between the read and the write, or out of
   * reach, is tried again at the next sync. Returns how many were written.
   */
  private async cleanSeriesEnds(calendarId: string, creds: CalDavCredentials): Promise<number> {
    const series = this.db
      .prepare(
        `SELECT e.id, e.provider_event_id, e.dirty, e.has_conflict, e.is_deleted
         FROM series_end_cleanup s JOIN events e ON e.id = s.event_id
         WHERE e.calendar_id = ?`
      )
      .all<{ id: string; provider_event_id: string | null; dirty: number; has_conflict: number; is_deleted: number }>(calendarId)
    if (series.length === 0) return 0

    const adapter = new CalDavAdapter(creds)
    const done = this.db.prepare('DELETE FROM series_end_cleanup WHERE event_id = ?')
    let cleaned = 0
    for (const row of series) {
      if (row.dirty === 1 || row.has_conflict === 1 || row.is_deleted === 1) continue
      let outcome: Awaited<ReturnType<CalDavAdapter['dropChangesPastEnd']>> = 'nothing'
      if (row.provider_event_id) {
        try {
          outcome = await adapter.dropChangesPastEnd(row.provider_event_id)
        } catch {
          // Out of reach: the rest would be too. Next sync.
          break
        }
      }
      if (outcome === 'changed') continue
      done.run(row.id)
      if (outcome === 'cleaned') cleaned++
    }
    return cleaned
  }

  /**
   * Sync all connected CalDAV accounts
   */
  async syncAll(): Promise<SyncResult> {
    const activeAccounts = new AccountsRepo(this.db).listActive('caldav')

    if (activeAccounts.length === 0) {
      return { success: true, pulledCount: 0, pushedCount: 0, errorCount: 0, message: 'No CalDAV accounts connected' }
    }

    let totalPulled = 0
    let totalPushed = 0
    let totalErrors = 0
    const accountErrors: Record<string, string> = {}

    for (const acc of activeAccounts) {
      try {
        const creds = this.secureStore.getToken<CalDavCredentials>(acc.id)
        if (!creds) {
          // Skipping it quietly left "connected" showing on an account that had
          // not synced since the keyring went away.
          throw new Error('The saved password could not be read: the system keyring is locked or unavailable')
        }

        // Before the list is read, so it reads back what was sent.
        const colors = await this.pushCalendarColors(acc.id, creds)
        const calendars = await this.syncCalendarList(acc.id, creds)
        let firstFailure: string | undefined = colors.lastError
        const gone = this.dropGoneCalendars(acc.id, new Set(calendars.map((c) => c.id)))
        // Their events went with them: the window has to read again.
        totalPulled += gone.removed
        if (gone.kept.length > 0) firstFailure ??= `${CALENDAR_GONE}: ${gone.kept.join(', ')}`
        for (const { id: calId, ctag } of calendars) {
          // One calendar failing - a server error on one collection - no longer
          // skips the calendars after it.
          try {
            // Not the user's edits, so not counted among them; the pull below reads them back.
            const cleaned = await this.cleanSeriesEnds(calId, creds)
            const pushRes = await this.pushDirtyEvents(calId, creds, acc.email || creds.username)
            totalPushed += pushRes.pushedCount
            totalErrors += pushRes.errorCount
            // Edits that cannot reach the server matter as much as a failed pull.
            if (pushRes.lastError) firstFailure ??= pushRes.lastError
            const wrote = pushRes.pushedCount > 0 || cleaned > 0

            // A pull downloads the whole calendar, and polls run every 20 s. An
            // unchanged ctag, with nothing pushed since it was read, means the
            // server has nothing new. The ctag stored is the one read before the
            // pull, so a change landing mid-pull is fetched again next time.
            if (ctag && !wrote && ctag === this.syncStateRepo.getSyncToken(calId)) {
              this.recordOutcome(calId, pushRes, 0)
              continue
            }

            // A push changes the ctag read above, so storing that one made the
            // next poll list every etag again for nothing. The ctag after the
            // push, read before the pull: a change landing after it still
            // differs next time.
            let pulledAt = ctag
            if (ctag && wrote) {
              pulledAt = (await new CalDavAdapter(creds).readCtag(calId).catch(() => undefined)) ?? ctag
            }

            const pullRes = await this.pullCalendarEvents(calId, creds, acc.email || creds.username)
            totalPulled += pullRes.pulledCount
            // Without a ctag every poll pulls, but the stored state still lets
            // that pull download only what changed.
            this.syncStateRepo.saveSyncToken(calId, pulledAt ?? PULLED_WITHOUT_CTAG)
            this.recordOutcome(calId, pushRes, pullRes.pulledCount)
          } catch (calErr) {
            this.syncStateRepo.recordFailure(calId, describeError(calErr))
            firstFailure ??= describeError(calErr)
            totalErrors++
          }
        }
        if (firstFailure) accountErrors[acc.id] = firstFailure
      } catch (err) {
        accountErrors[acc.id] = describeError(err)
        totalErrors++
      }
    }

    return {
      success: totalErrors === 0,
      pulledCount: totalPulled,
      pushedCount: totalPushed,
      errorCount: totalErrors,
      message: `CalDAV sync finished: pulled ${totalPulled}, pushed ${totalPushed}`,
      accountErrors
    }
  }

  /**
   * Send what changed on the dates a resource holds of someone else's series:
   * this account's answers, and the dates taken off the calendar here - the
   * last one takes the resource with it. A guest's other edits are not sent;
   * there is nowhere in the organizer's resource for them to go.
   */
  private async pushOccurrenceAnswers(
    adapter: CalDavAdapter,
    calendarId: string,
    href: string
  ): Promise<'pushed' | 'conflict' | 'unchanged'> {
    const dates = this.db
      .prepare('SELECT * FROM events WHERE calendar_id = ? AND provider_event_id = ? AND recurrence_id IS NOT NULL')
      .all<EventRow>(calendarId, href)
    const pending = dates.filter((r) => (r.dirty === 1 || r.rsvp_pending !== null) && r.has_conflict === 0)
    if (pending.length === 0) return 'unchanged'
    const serverCopy = this.db
      .prepare('SELECT ics FROM event_sources WHERE event_id = ?')
      .get<{ ics: string }>(pending[0].id)?.ics
    if (!serverCopy) throw new Error('There is no copy of this invitation to answer in')

    const answer = answerOccurrences(
      serverCopy,
      pending.map((r) => {
        const self = this.db
          .prepare('SELECT email, response_status FROM attendees WHERE event_id = ? AND is_self = 1')
          .get<{ email: string; response_status: AttendeeResponseStatus }>(r.id)
        return { recurrenceId: r.recurrence_id!, removed: r.is_deleted === 1, selfEmail: self?.email, response: self?.response_status }
      })
    )

    let etag = pending[0].etag
    if (answer.changed && answer.ics === null) {
      if (!(await adapter.deleteEvent(calendarId, pending[0].uid, href))) {
        throw new Error('The server refused to delete an invitation')
      }
    } else if (answer.changed && answer.ics !== null) {
      const res = await adapter.putIcs(href, answer.ics, pending.some((r) => r.keep_mine === 1) ? undefined : etag ?? undefined)
      if (res.conflict) {
        for (const r of pending) this.db.prepare('UPDATE events SET has_conflict = 1 WHERE id = ?').run(r.id)
        return 'conflict'
      }
      etag = res.etag ?? null
    }

    // The resource as it is now, for every date in it, and each date sent
    // marked done - only while unchanged since it was read here, so one
    // answered again meanwhile goes next time.
    const written = answer.changed ? answer.ics : null
    this.db.transaction(() => {
      if (written !== null) {
        for (const r of dates) if (r.is_deleted !== 1) this.saveServerCopy(r.id, written)
        this.db
          .prepare(
            'UPDATE events SET etag = ?, keep_mine = 0 WHERE calendar_id = ? AND provider_event_id = ? AND recurrence_id IS NOT NULL'
          )
          .run(etag, calendarId, href)
      }
      for (const r of pending) {
        if (r.is_deleted === 1) {
          this.db.prepare('DELETE FROM events WHERE id = ? AND updated_at = ?').run(r.id, r.updated_at)
        } else {
          this.db
            .prepare('UPDATE events SET dirty = 0, rsvp_pending = NULL WHERE id = ? AND updated_at = ?')
            .run(r.id, r.updated_at)
        }
      }
    })()
    return answer.changed ? 'pushed' : 'unchanged'
  }

  private saveServerCopy(eventId: string, ics: string): void {
    this.db
      .prepare(
        `INSERT INTO event_sources (event_id, ics) VALUES (?, ?)
         ON CONFLICT(event_id) DO UPDATE SET ics = excluded.ics`
      )
      .run(eventId, ics)
  }

  /** A calendar that pulled but could not push is not "ok". */
  private recordOutcome(calendarId: string, pushRes: { errorCount: number; lastError?: string }, pulled: number): void {
    if (pushRes.errorCount > 0) {
      this.syncStateRepo.recordFailure(
        calendarId,
        `push failed for ${pushRes.errorCount} event(s): ${pushRes.lastError ?? 'changed on the server meanwhile'}`
      )
    } else {
      this.syncStateRepo.recordSuccess(calendarId, pulled)
    }
  }
}

/**
 * iCalendar requires an ORGANIZER wherever there are ATTENDEEs, and a server
 * that schedules (iCloud, Nextcloud, Fastmail) works out from it who sends the
 * invitations. Guests added here come with no organizer entry, so the account
 * is named - when its address is known; a bare username is not an address.
 */
function withOrganizer(attendees: Attendee[], selfEmail: string | undefined): Attendee[] {
  const email = selfEmail?.trim()
  if (attendees.length === 0 || attendees.some((a) => a.isOrganizer) || !email?.includes('@')) return attendees
  const own = attendees.find((a) => a.email.toLowerCase() === email.toLowerCase())
  return own
    ? attendees.map((a) => (a === own ? { ...a, isOrganizer: true, isSelf: true } : a))
    : [{ email, responseStatus: 'accepted', isOrganizer: true, isSelf: true }, ...attendees]
}
