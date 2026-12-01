import { randomUUID } from 'node:crypto'
import { fetchWithTimeout, describeError, describeHttpFailure, isRetryableStatus } from './http'
import type { ISqliteDatabase } from '../db/sqlite-driver'
import { GoogleOAuthManager } from '../oauth/google-oauth'
import {
  mapGoogleEventToDomain,
  mapDomainEventToGoogle,
  googleOverridesToDomain,
  googleAttendeesToDomain,
  domainAttendeesToGoogle,
  type GoogleCalendarApiEvent
} from './google-event-mapper'
import { mergePulledReminders, parseRemindersJson, serializeReminders } from '@shared/reminders'
import { ownColorOfSeries, ownOfSeries } from '@shared/series-update'
import { AccountsRepo } from '../db/repos/accounts-repo'
import { EventsRepo, type EventRow } from '../db/repos/events-repo'
import { SyncStateRepo } from '../db/repos/sync-state-repo'
import type { CalendarEvent, EventException, SyncResult } from '@shared/event-model'

/**
 * Start/end payload for an occurrence override, falling back to the master's
 * shape when the override only changes text.
 */
function buildInstanceTimes(
  exception: EventException,
  master: CalendarEvent
): Record<string, unknown> {
  const startIso = exception.dtStartUtc || exception.originalStartUtc
  const endIso = exception.dtEndUtc || master.dtEndUtc
  // The override decides: converting one occurrence of an all-day series to a
  // timed one (or back) must reach Google as that shape, not the series'.
  const allDay = exception.allDay !== undefined ? exception.allDay : master.allDay
  if (allDay) {
    return {
      start: { date: startIso.split('T')[0] },
      end: { date: endIso.split('T')[0] }
    }
  }
  const tz = exception.tzid || master.tzid || 'UTC'
  return {
    start: { dateTime: startIso, timeZone: tz },
    end: { dateTime: endIso, timeZone: tz }
  }
}

const GOOGLE_API_BASE = 'https://www.googleapis.com/calendar/v3'
/** Events requested per page; Google's own maximum for events.list. */
const PAGE_SIZE = 250
/** Safety stop so a pathological calendar cannot spin forever. */
const MAX_SYNC_PAGES = 200

/** One page of an events listing; the sync token comes on the last. */
interface GoogleEventsPage {
  items?: GoogleCalendarApiEvent[]
  nextPageToken?: string
  nextSyncToken?: string
}

/** What a pull carries from one page of a listing to the next. */
interface GoogleListing {
  /** Made without a sync token, so it names every event the calendar has. */
  full: boolean
  /** The rows it named (see applyPulledPage). */
  listed: Set<string>
  /** Overrides whose series the calendar did not have when their page came. */
  orphans: GoogleCalendarApiEvent[]
}

/** An occurrence override: its series is named by recurringEventId. */
const isOverride = (gEvent: GoogleCalendarApiEvent): boolean =>
  Boolean(gEvent.recurringEventId && gEvent.originalStartTime)

export class GoogleSyncEngine {
  private oauthManager: GoogleOAuthManager
  private eventsRepo: EventsRepo
  private syncStateRepo: SyncStateRepo

  constructor(private db: ISqliteDatabase) {
    this.oauthManager = new GoogleOAuthManager(db)
    this.eventsRepo = new EventsRepo(db)
    this.syncStateRepo = new SyncStateRepo(db)
  }

  /**
   * Sync calendar list from Google
   */
  async syncCalendarList(accountId: string, accessToken: string): Promise<string[]> {
    const res = await fetchWithTimeout(`${GOOGLE_API_BASE}/users/me/calendarList`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    })

    if (!res.ok) {
      throw new Error(`Failed to fetch Google calendars: ${await res.text()}`)
    }

    const data = await res.json()
    const items = data.items || []
    const now = new Date().toISOString()
    const syncedCalIds: string[] = []

    for (const item of items) {
      const isReadOnly = item.accessRole === 'reader' || item.accessRole === 'freeBusyReader'
      const isPrimary = item.primary === true
      const color = item.backgroundColor || '#4285f4'
      const name = item.summary || 'Google Calendar'
      // What an event set to "use default" rings with. Absent on calendars the
      // account only reads, where the app setting applies instead.
      const defaultReminders = Array.isArray(item.defaultReminders)
        ? serializeReminders(googleOverridesToDomain(item.defaultReminders))
        : null

      const existingCal = this.db
        .prepare('SELECT id FROM calendars WHERE id = ?')
        .get<{ id: string }>(item.id)

      if (!existingCal) {
        this.db
          .prepare(
            `INSERT INTO calendars (id, account_id, name, color, is_visible, is_read_only, is_default, default_reminders, created_at, updated_at)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`
          )
          .run(item.id, accountId, name, color, isReadOnly ? 1 : 0, isPrimary ? 1 : 0, defaultReminders, now, now)
      } else {
        this.db
          .prepare(
            // Colour is local-only: the provider seeds it when the calendar is
            // first discovered and never overwrites it again, so what you pick
            // here stays picked.
            `UPDATE calendars
             SET name = ?, is_read_only = ?, default_reminders = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(name, isReadOnly ? 1 : 0, defaultReminders, now, item.id)
      }

      syncedCalIds.push(item.id)
    }

    return syncedCalIds
  }

  /**
   * Pull incremental events for a calendar using syncToken
   */
  async pullCalendarEvents(
    calendarId: string,
    accessToken: string
  ): Promise<{ pulledCount: number }> {
    const storedToken = this.syncStateRepo.getSyncToken(calendarId)

    const baseUrl = `${GOOGLE_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events?singleEvents=false&maxResults=${PAGE_SIZE}`
    let queryUrl = storedToken ? `${baseUrl}&syncToken=${encodeURIComponent(storedToken)}` : baseUrl

    let pageToken: string | undefined
    let pulledCount = 0
    let pages = 0
    let resyncedAfterGone = false
    const listing: GoogleListing = { full: !storedToken, listed: new Set(), orphans: [] }

    // Walk every page. Google caps a response at maxResults and hands back a
    // nextPageToken; it only emits nextSyncToken on the FINAL page. Reading one
    // page and stopping therefore capped a calendar at maxResults events AND
    // never stored a sync token, so each poll refetched the same first page
    // forever and the rest of the calendar never arrived.
    for (;;) {
      const pageUrl = pageToken
        ? `${queryUrl}&pageToken=${encodeURIComponent(pageToken)}`
        : queryUrl

      const res = await fetchWithTimeout(pageUrl, {
        headers: { Authorization: `Bearer ${accessToken}` }
      })

      // 410 Gone: the stored syncToken is no longer valid. Drop it and restart
      // from the first page of a full listing (once - a second 410 is a real error).
      if (res.status === 410 && !resyncedAfterGone) {
        resyncedAfterGone = true
        this.syncStateRepo.clearSyncToken(calendarId)
        queryUrl = baseUrl
        pageToken = undefined
        pulledCount = 0
        listing.full = true
        listing.listed.clear()
        listing.orphans = []
        continue
      }

      if (!res.ok) {
        throw new Error(`Google event pull failed for ${calendarId}: ${await res.text()}`)
      }

      const data: GoogleEventsPage = await res.json()
      pulledCount += this.applyPulledPage(calendarId, data, listing)

      pageToken = data.nextPageToken
      if (!pageToken) break
      if (++pages >= MAX_SYNC_PAGES) break
    }

    return { pulledCount }
  }

  /**
   * Apply one page of listing results. Returns how many rows it touched.
   *
   * An occurrence override is stored on its series, which Google names by
   * `recurringEventId` whether or not this calendar has it. When it did not,
   * the insert broke the foreign key and rolled the whole page back - on every
   * poll, as the sync token only comes after the last page. Google lists in no
   * particular order, so such an override waits for the end of the listing,
   * which may still bring its series. One whose series never comes is an
   * occurrence on its own - an invitation to one occurrence of someone else's
   * series - and is kept as an event of its own, under the instance's id,
   * which an edit or a reply to it addresses.
   *
   * A listing made without a sync token - the first, the one after "keep
   * theirs", the restart after a 410 - leaves deleted events out rather than
   * reporting them cancelled, as an incremental one does. So once one has come
   * to its last page, a stored row it did not name was deleted on Google
   * meanwhile, and goes - unless it has unsent edits or a conflict, has never
   * reached Google, or is a lunar master, which never does.
   */
  private applyPulledPage(calendarId: string, data: GoogleEventsPage, listing: GoogleListing): number {
    const items = data.items || []
    let pulledCount = 0

    // Database transaction to apply batch updates
    this.db.transaction(() => {
      // This calendar's row for one of Google's events. A locally created event
      // keeps its own id, so the provider's id no longer finds it by primary
      // key - without this the next pull would not recognise the event it had
      // just accepted and would insert a second copy - while a row synced
      // before the two were separated is keyed by Google's id. Never another
      // calendar's: Google gives a meeting the same id in every calendar it is
      // in, and looking it up by id alone put the second copy on the first
      // one's row, swapping their data and etags on every poll. An event moved
      // out of this calendar here is still this calendar's on Google until the
      // move is pushed; without it a copy would be pulled back in meanwhile.
      const movingOut = new Map(
        this.db
          .prepare('SELECT id, COALESCE(provider_event_id, id) AS remote FROM events WHERE moved_from_calendar_id = ?')
          .all<{ id: string; remote: string }>(calendarId)
          .map((r) => [r.remote, r.id])
      )
      const findLocalId = (providerId: string): string | undefined =>
        this.db
          .prepare('SELECT id FROM events WHERE calendar_id = ? AND provider_event_id = ?')
          .get<{ id: string }>(calendarId, providerId)?.id ??
        this.db
          .prepare('SELECT id FROM events WHERE id = ? AND calendar_id = ?')
          .get<{ id: string }>(providerId, calendarId)?.id ??
        movingOut.get(providerId)
      // A new event is keyed by Google's id, unless another calendar's copy of
      // it already is.
      const newLocalId = (providerId: string): string =>
        this.db.prepare('SELECT 1 AS taken FROM events WHERE id = ?').get<{ taken: number }>(providerId)
          ? `evt_${Math.random().toString(36).slice(2, 10)}`
          : providerId

      /** Store an override on its series; false when the calendar has no such series. */
      const applyOverride = (gEvent: GoogleCalendarApiEvent): boolean => {
        const now = new Date().toISOString()
        const exc = mapGoogleEventToDomain(gEvent, calendarId).exception!
        // `recurringEventId` names the master the provider's way. In a full
        // listing the series counts once the listing has named it: a stored
        // one it leaves out is gone from Google, and goes at the end.
        const masterLocalId = findLocalId(exc.masterEventId)
        if (!masterLocalId || (listing.full && !listing.listed.has(masterLocalId))) return false
        const excId = `exc_${masterLocalId}_${exc.originalStartUtc.replace(/[:.]/g, '')}`
        // Google sends an occurrence whole, with its series' text and colour in
        // it. What only repeats the series is the series' (NULL, ownOfSeries):
        // stored as the occurrence's own, a rename of the series here skipped it.
        const series = this.db
          .prepare('SELECT title, notes, location, color FROM events WHERE id = ?')
          .get<{ title: string; notes: string | null; location: string | null; color: string | null }>(masterLocalId)

        this.db
          .prepare(
            `INSERT INTO event_exceptions (
              id, master_event_id, original_start_utc, is_cancelled,
              title, notes, location, dtstart_utc, dtend_utc, tzid, all_day, color,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
              updated_at = excluded.updated_at
            WHERE event_exceptions.dirty = 0`
          )
          .run(
            excId,
            masterLocalId,
            exc.originalStartUtc,
            exc.isCancelled ? 1 : 0,
            ownOfSeries(exc.title, series?.title) || null,
            ownOfSeries(exc.notes, series?.notes) || null,
            ownOfSeries(exc.location, series?.location) || null,
            exc.dtStartUtc || null,
            exc.dtEndUtc || null,
            exc.tzid || null,
            exc.allDay === undefined ? null : exc.allDay ? 1 : 0,
            ownColorOfSeries(exc.color, series?.color) || null,
            now,
            now
          )
        // Kept on its own until now (see above): its series has it from here.
        this.db
          .prepare(
            `DELETE FROM events
             WHERE calendar_id = ? AND provider_event_id = ? AND rrule IS NULL AND dirty = 0 AND rsvp_pending IS NULL`
          )
          .run(calendarId, gEvent.id)
        return true
      }

      /** Store a series, a single event or an occurrence on its own; false when there was nothing to store. */
      const applyEvent = (gEvent: GoogleCalendarApiEvent): boolean => {
        const evt = mapGoogleEventToDomain(gEvent, calendarId).event!
        const now = new Date().toISOString()
        // An event created here whose create answer was lost: Google has it
        // under the id the create went out with (see pushDirtyEvents).
        this.eventsRepo.bindPendingCreate(calendarId, evt.id, evt.id, evt.etag || null)
        const found = findLocalId(evt.id)
        // A cancellation of an event this calendar never had is nothing to
        // store (an event moved out, or taken off a calendar shared with us).
        if (!found && evt.isDeleted) return false
        const localId = found ?? newLocalId(evt.id)
        listing.listed.add(localId)
        const stored = this.db
          .prepare('SELECT reminders, rsvp_pending FROM events WHERE id = ?')
          .get<{ reminders: string | null; rsvp_pending: string | null }>(localId)
        const reminders = mergePulledReminders(
          'google',
          stored ? parseRemindersJson(stored.reminders) : undefined,
          evt.reminders ?? undefined
        )

        const upsert = this.db
          .prepare(
            `INSERT INTO events (
              id, provider_event_id, calendar_id, uid, title, notes, location,
              dtstart_utc, dtend_utc, tzid, all_day, rrule, exdate, rdate, color,
              meeting_url, reminders, etag, dirty, is_deleted, attendees_synced, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 1, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              provider_event_id = excluded.provider_event_id,
              title = excluded.title,
              notes = excluded.notes,
              location = excluded.location,
              dtstart_utc = excluded.dtstart_utc,
              dtend_utc = excluded.dtend_utc,
              tzid = excluded.tzid,
              all_day = excluded.all_day,
              rrule = excluded.rrule,
              exdate = excluded.exdate,
              rdate = excluded.rdate,
              color = excluded.color,
              meeting_url = excluded.meeting_url,
              reminders = excluded.reminders,
              etag = excluded.etag,
              dirty = 0,
              is_deleted = excluded.is_deleted,
              attendees_synced = 1,
              updated_at = excluded.updated_at
            WHERE events.dirty = 0 AND events.has_conflict = 0`
          )
        const applied = upsert.run(
          localId,
          evt.id,
          evt.calendarId,
          evt.uid || `${evt.id}@google.com`,
          evt.title,
          evt.notes || null,
          evt.location || null,
          evt.dtStartUtc,
          evt.dtEndUtc,
          evt.tzid || 'UTC',
          evt.allDay ? 1 : 0,
          evt.rrule || null,
          evt.exdate || null,
          evt.rdate || null,
          evt.color || null,
          evt.meetingUrl || null,
          serializeReminders(reminders),
          evt.etag || null,
          evt.isDeleted ? 1 : 0,
          now,
          now
        )
        // A reply still on its way would be overwritten by the old answer.
        if (applied.changes > 0 && !stored?.rsvp_pending) {
          this.eventsRepo.replaceAttendees(localId, evt.attendees)
        }
        return true
      }

      for (const gEvent of items) {
        if (!isOverride(gEvent)) {
          if (applyEvent(gEvent)) pulledCount++
        } else if (applyOverride(gEvent)) {
          pulledCount++
        } else {
          listing.orphans.push(gEvent)
        }
      }

      // The last page: every series the listing had is stored by now.
      if (!data.nextPageToken) {
        for (const gEvent of listing.orphans.splice(0)) {
          if (applyOverride(gEvent) || applyEvent({ ...gEvent, recurringEventId: undefined })) pulledCount++
        }
        if (listing.full) pulledCount += this.removeUnlisted(calendarId, listing.listed)
      }
    })()

    // Only the final page carries a sync token; store it outside the row loop.
    if (data.nextSyncToken) {
      this.syncStateRepo.saveSyncToken(calendarId, data.nextSyncToken)
    }

    return pulledCount
  }

  /** Delete the calendar's rows Google has, and a full listing did not name. */
  private removeUnlisted(calendarId: string, listed: Set<string>): number {
    const synced = this.db
      .prepare(
        `SELECT id FROM events
         WHERE calendar_id = ? AND dirty = 0 AND has_conflict = 0 AND lunar_rule IS NULL
           AND (etag IS NOT NULL OR provider_event_id IS NOT NULL)`
      )
      .all<{ id: string }>(calendarId)
    let removed = 0
    for (const row of synced) {
      if (listed.has(row.id)) continue
      this.db.prepare('DELETE FROM events WHERE id = ?').run(row.id)
      removed++
    }
    return removed
  }

  /**
   * Push local dirty modifications to Google Calendar
   */
  async pushDirtyEvents(
    calendarId: string,
    accessToken: string
  ): Promise<{ pushedCount: number; errorCount: number; lastError: string | null }> {
    const dirtyRows = this.db
      .prepare('SELECT * FROM events WHERE calendar_id = ? AND dirty = 1 AND has_conflict = 0')
      .all<EventRow>(calendarId)

    let pushedCount = 0
    let errorCount = 0
    let lastError: string | null = null

    for (const row of dirtyRows) {
      try {
        const isDeleted = row.is_deleted === 1
        // Ours is `evt_...` until the first push; the provider's is what every
        // URL below needs. They are the same string only for rows that synced
        // before the two were separated. A create still unanswered went out
        // with an id of its own, which Google may have.
        let googleEventId = row.provider_event_id || row.create_id || row.id
        let etag = row.etag
        // The precondition every write carries - none once the user has chosen
        // this version over the server's ("keep mine" on a conflict).
        let ifMatch = row.keep_mine === 1 ? null : etag

        if (isDeleted) {
          // DELETE - from the calendar Google has it in, which a move not yet
          // pushed has not changed.
          const holder = row.moved_from_calendar_id || calendarId
          const delRes = await fetchWithTimeout(
            `${GOOGLE_API_BASE}/calendars/${encodeURIComponent(holder)}/events/${encodeURIComponent(googleEventId)}`,
            {
              method: 'DELETE',
              headers: ifMatch
                ? { Authorization: `Bearer ${accessToken}`, 'If-Match': ifMatch }
                : { Authorization: `Bearer ${accessToken}` }
            }
          )

          if (delRes.ok || delRes.status === 404 || delRes.status === 410) {
            this.eventsRepo.forgetPushedDelete(row.id, row.updated_at)
            pushedCount++
          } else if (delRes.status === 412) {
            // Someone edited the event remotely after our last pull. Surface it
            // rather than deleting their change; the row stays out of the push
            // set until the user resolves.
            this.db.prepare('UPDATE events SET has_conflict = 1 WHERE id = ?').run(row.id)
            errorCount++
          } else {
            const detail = await describeHttpFailure(delRes)
            lastError = detail
            errorCount++
          }
        } else {
          // A calendar change is a move, not an update: the event lives in a
          // calendar, so writing it to the destination with an id that only
          // exists in the origin returns 404 and the row stays dirty for ever.
          // Google's move endpoint keeps the id, so the etag and any exception
          // rows pointing at it stay valid.
          if (row.moved_from_calendar_id && row.moved_from_calendar_id !== calendarId) {
            const moveRes = await fetchWithTimeout(
              `${GOOGLE_API_BASE}/calendars/${encodeURIComponent(row.moved_from_calendar_id)}` +
                `/events/${encodeURIComponent(googleEventId)}/move` +
                `?destination=${encodeURIComponent(calendarId)}`,
              { method: 'POST', headers: { Authorization: `Bearer ${accessToken}` } }
            )

            if (moveRes.ok) {
              // Moving changes the event, and its etag with it: the update below,
              // checked against the old one, failed as a conflict nobody caused.
              const moved = (await moveRes.json().catch(() => null)) as { etag?: string } | null
              etag = moved?.etag || etag
              if (row.keep_mine !== 1) ifMatch = etag
              this.db
                .prepare('UPDATE events SET moved_from_calendar_id = NULL, etag = ? WHERE id = ?')
                .run(etag, row.id)
            } else if (moveRes.status === 404 || moveRes.status === 410) {
              // Already gone from the origin - somebody moved or deleted it
              // there. Clearing the marker lets the normal push decide what to
              // do next rather than retrying a move that can never succeed.
              this.db
                .prepare('UPDATE events SET moved_from_calendar_id = NULL WHERE id = ?')
                .run(row.id)
            } else {
              const detail = await describeHttpFailure(moveRes)
              lastError = detail
              errorCount++
              continue
            }
          }

          // The guest list goes out only when it is the whole list: an event
          // never pushed has nothing on Google to lose, and a pulled one has its
          // list once attendees_synced is set. A row edited before its list
          // was ever read leaves it out, which a PATCH keeps as Google has it.
          let attendees = row.attendees_synced === 1 || !etag
            ? this.eventsRepo.getEventById(row.id)?.event.attendees ?? []
            : undefined

          // INSERT or UPDATE
          const toGoogle = (mode: 'insert' | 'patch') => mapDomainEventToGoogle({
            id: row.id,
            calendarId: row.calendar_id,
            uid: row.uid,
            title: row.title,
            notes: row.notes ?? undefined,
            location: row.location ?? undefined,
            dtStartUtc: row.dtstart_utc,
            dtEndUtc: row.dtend_utc,
            tzid: row.tzid,
            allDay: row.all_day === 1,
            rrule: row.rrule ?? undefined,
            exdate: row.exdate ?? undefined,
            rdate: row.rdate ?? undefined,
            color: row.color ?? undefined,
            meetingUrl: row.meeting_url ?? undefined,
            reminders: parseRemindersJson(row.reminders),
            attendees
          }, mode)

          // Existing event update. A PATCH, not a PUT: Google's update
          // replaces the whole resource, so a PUT of the fields the app
          // models reset every other one - visibility, free/busy,
          // attachments, other apps' extended properties - on each edit here.
          const patch = (): Promise<Response> =>
            fetchWithTimeout(
              `${GOOGLE_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(googleEventId)}`,
              {
                method: 'PATCH',
                headers: {
                  Authorization: `Bearer ${accessToken}`,
                  'Content-Type': 'application/json',
                  // Optimistic concurrency. Google honours the precondition
                  // only as a header - an etag in the request body is ignored,
                  // so without this the 412 branch below is unreachable.
                  ...(ifMatch ? { 'If-Match': ifMatch } : {})
                },
                body: JSON.stringify(toGoogle('patch'))
              }
            )

          let putRes: Response
          if (etag) {
            putRes = await patch()
          } else {
            // New event insertion, under an id of our own made before the
            // first try (base32hex, as Google wants), so a create whose answer
            // is lost is the same create when it goes again.
            googleEventId = this.eventsRepo.assignCreateId(row.id, () => randomUUID().replace(/-/g, ''))
            putRes = await fetchWithTimeout(
              `${GOOGLE_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${accessToken}`,
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify({ id: googleEventId, ...toGoogle('insert') })
              }
            )
            if (putRes.status === 409) {
              // Google has an event with that id: an earlier try of this
              // create got there and its answer did not come back. It is made;
              // what the row holds now goes over it, against its etag.
              const heldRes = await fetchWithTimeout(
                `${GOOGLE_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(googleEventId)}`,
                { headers: { Authorization: `Bearer ${accessToken}` } }
              )
              const held = heldRes.ok ? ((await heldRes.json().catch(() => null)) as { etag?: string } | null) : null
              if (held?.etag) {
                etag = held.etag
                if (row.keep_mine !== 1) ifMatch = etag
                putRes = await patch()
              }
            }
          }

          if (putRes.ok) {
            const resJson = await putRes.json()
            // The row keeps its own id. Rewriting it to whatever the provider
            // assigned is what used to break the renderer mid-edit, and it took
            // `event_exceptions.master_event_id` along with it.
            const unchanged = this.eventsRepo.markEventPushed(row.id, {
              providerEventId: resJson.id || googleEventId,
              etag: resJson.etag || etag,
              sentUpdatedAt: row.updated_at,
              calendarId
            })
            // The response is the event as Google now holds it, guests and all -
            // but a guest list edited while the request was out is newer than that.
            if (Array.isArray(resJson.attendees) || attendees) {
              attendees = googleAttendeesToDomain(resJson.attendees)
              if (unchanged && !row.rsvp_pending) this.eventsRepo.replaceAttendees(row.id, attendees)
              this.db.prepare('UPDATE events SET attendees_synced = 1 WHERE id = ?').run(row.id)
            }
            pushedCount++
          } else if (putRes.status === 412) {
            // Precondition failed (ETag conflict): preserve local dirty row, surface it
            // as a resolvable conflict instead of retrying (and failing) forever.
            this.db.prepare('UPDATE events SET has_conflict = 1 WHERE id = ?').run(row.id)
            errorCount++
          } else {
            const detail = await describeHttpFailure(putRes)
            lastError = detail
            errorCount++
          }
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
        errorCount++
      }
    }

    const excRes = await this.pushDirtyExceptions(calendarId, accessToken)
    return {
      pushedCount: pushedCount + excRes.pushedCount,
      errorCount: errorCount + excRes.errorCount,
      lastError: lastError ?? excRes.lastError
    }
  }

  /**
   * Push per-occurrence overrides and cancellations.
   *
   * Google models these as separate event resources reachable through the
   * master's /instances collection, so each one has to be resolved to its own
   * instance id and PATCHed there - a PUT of the master carries no occurrence
   * information at all. The resolved id is cached on the row so later edits
   * skip the lookup.
   */
  private async pushDirtyExceptions(
    calendarId: string,
    accessToken: string
  ): Promise<{ pushedCount: number; errorCount: number; lastError: string | null }> {
    const pending = this.eventsRepo.listDirtyExceptions(calendarId)
    let pushedCount = 0
    let errorCount = 0
    // Why the last one failed: without it the calendar showed an unknown push
    // error, retried on every poll.
    let lastError: string | null = null

    for (const { exception, master, providerInstanceId } of pending) {
      try {
        let instanceId = providerInstanceId
        if (!instanceId) {
          instanceId = await this.findInstanceId(
            calendarId,
            // The /instances collection is the provider's, so it wants the
            // provider's id for the series.
            master.providerEventId || master.id,
            exception.originalStartUtc,
            accessToken
          )
        }
        if (!instanceId) {
          // The series may not have propagated yet; leave it dirty and retry.
          lastError = `Google has no occurrence of "${master.title}" on ${exception.originalStartUtc.slice(0, 10)}`
          errorCount++
          continue
        }

        const body: Record<string, unknown> = exception.isCancelled
          ? { status: 'cancelled' }
          : {
              // An instance cancelled earlier (an undone delete) stays
              // cancelled unless told otherwise; a live one is unaffected.
              status: 'confirmed',
              summary: exception.title || master.title,
              description: exception.notes ?? master.notes ?? undefined,
              location: exception.location ?? master.location ?? undefined,
              ...buildInstanceTimes(exception, master)
            }

        const res = await fetchWithTimeout(
          `${GOOGLE_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(instanceId)}`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
          }
        )

        if (res.ok) {
          const json = await res.json().catch(() => ({}))
          this.eventsRepo.markExceptionSynced(exception.id, instanceId, json?.etag ?? null, exception.updatedAt)
          pushedCount++
        } else {
          if ((res.status === 404 || res.status === 410) && providerInstanceId) {
            // The instance id kept from an earlier push is gone (the series
            // changed on Google): look it up again next time.
            this.eventsRepo.forgetExceptionInstance(exception.id)
          }
          lastError = await describeHttpFailure(res)
          errorCount++
        }
      } catch (err) {
        lastError = describeError(err)
        errorCount++
      }
    }

    return { pushedCount, errorCount, lastError }
  }

  /**
   * Deliver replies to invitations. Google has no RSVP endpoint: a guest
   * answers by patching the guest list with their own entry changed. The list
   * is read fresh first, so a guest the organizer added since the last pull is
   * not taken off again.
   */
  async pushRsvps(
    calendarId: string,
    accessToken: string
  ): Promise<{ pushedCount: number; errorCount: number }> {
    let pushedCount = 0
    let errorCount = 0

    for (const { event, response } of this.eventsRepo.listPendingRsvps(calendarId)) {
      try {
        const url =
          `${GOOGLE_API_BASE}/calendars/${encodeURIComponent(calendarId)}` +
          `/events/${encodeURIComponent(event.providerEventId || event.id)}`
        const current = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${accessToken}` } })
        if (current.status === 404 || current.status === 410) {
          // The organizer cancelled it before the reply went; the next pull
          // takes it off the calendar. Retrying would fail on every poll.
          this.eventsRepo.markRsvpSent(event.id)
          continue
        }
        if (!current.ok) {
          errorCount++
          continue
        }
        const json = (await current.json()) as GoogleCalendarApiEvent
        const guests = googleAttendeesToDomain(json.attendees)
        if (!guests.some((a) => a.isSelf)) {
          // Invited through a group, or no longer invited: nothing to answer.
          this.eventsRepo.markRsvpSent(event.id)
          errorCount++
          continue
        }

        const patched = await fetchWithTimeout(url, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            attendees: domainAttendeesToGoogle(
              guests.map((a) => (a.isSelf ? { ...a, responseStatus: response } : a))
            )
          })
        })
        if (!patched.ok) {
          errorCount++
          if (!isRetryableStatus(patched.status)) {
            // Refused for good. Show the answer Google still has rather than
            // one the organizer will never see.
            this.eventsRepo.markRsvpSent(event.id)
            this.eventsRepo.replaceAttendees(event.id, guests)
          }
          continue
        }
        const updated = (await patched.json()) as GoogleCalendarApiEvent
        this.eventsRepo.markRsvpSent(event.id, updated.etag ?? null)
        this.eventsRepo.replaceAttendees(event.id, googleAttendeesToDomain(updated.attendees))
        pushedCount++
      } catch {
        errorCount++
      }
    }

    return { pushedCount, errorCount }
  }

  /** Resolve a master + original start time to Google's own id for that instance. */
  /**
   * The instance of a series that was at `originalStartUtc` before any move,
   * or null. Asked for by its original start; then, for a server that ignores
   * that, among the instances at that time now. Only an instance whose
   * originalStartTime is that date counts: the first one listed used to be
   * taken when none matched, and when the wanted occurrence had been moved
   * away and another moved into its slot, the override or cancellation went
   * onto that other date.
   */
  private async findInstanceId(
    calendarId: string,
    masterEventId: string,
    originalStartUtc: string,
    accessToken: string
  ): Promise<string | null> {
    const origin = new Date(originalStartUtc)
    const targetMs = origin.getTime()
    const instancesUrl =
      `${GOOGLE_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(masterEventId)}/instances`
    const matching = async (query: string): Promise<string | null> => {
      const res = await fetchWithTimeout(`${instancesUrl}?${query}&showDeleted=true&maxResults=10`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      })
      if (!res.ok) return null
      const data = await res.json()
      const items: GoogleCalendarApiEvent[] = data.items || []
      for (const item of items) {
        const raw = item.originalStartTime?.dateTime || item.originalStartTime?.date
        if (!raw) continue
        // Within a second: sub-second representation differences.
        if (Math.abs(new Date(raw).getTime() - targetMs) < 1000) return item.id
      }
      return null
    }

    // A one-second window either side of the time it is at now.
    const timeMin = new Date(targetMs - 1000).toISOString()
    const timeMax = new Date(targetMs + 1000).toISOString()
    return (
      (await matching(`originalStart=${encodeURIComponent(origin.toISOString())}`)) ??
      (await matching(`timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}`))
    )
  }

  /**
   * Sync all Google accounts
   */
  async syncAll(clientId?: string, clientSecret?: string): Promise<SyncResult> {
    const activeGoogleAccounts = new AccountsRepo(this.db).listActive('google')

    if (activeGoogleAccounts.length === 0) {
      return { success: true, pulledCount: 0, pushedCount: 0, errorCount: 0, message: 'No Google accounts connected' }
    }

    let totalPulled = 0
    let totalPushed = 0
    let totalErrors = 0
    const accountErrors: Record<string, string> = {}

    for (const acc of activeGoogleAccounts) {
      try {
        const token = await this.oauthManager.getValidAccessToken(acc.id, clientId || '', clientSecret)
        const calendarIds = await this.syncCalendarList(acc.id, token)

        for (const calId of calendarIds) {
          // Isolate each calendar. Some entries the calendar list returns are not
          // real event collections (Google's "Tasks" pseudo-calendar, for one) and
          // reject the events endpoint; without this, the first such calendar threw
          // and every remaining calendar on the account was silently skipped.
          try {
            const rsvpRes = await this.pushRsvps(calId, token)
            totalPushed += rsvpRes.pushedCount
            totalErrors += rsvpRes.errorCount

            const pushRes = await this.pushDirtyEvents(calId, token)
            totalPushed += pushRes.pushedCount
            totalErrors += pushRes.errorCount

            const pullRes = await this.pullCalendarEvents(calId, token)
            totalPulled += pullRes.pulledCount

            // A calendar that pulled cleanly but could not push is not "ok".
            // Recording success regardless is how an insert rejected on every
            // single poll stayed invisible for as long as it did.
            if (pushRes.errorCount > 0) {
              this.syncStateRepo.recordFailure(
                calId,
                `push failed for ${pushRes.errorCount} event(s): ${pushRes.lastError ?? 'unknown error'}`
              )
            } else {
              this.syncStateRepo.recordSuccess(calId, pullRes.pulledCount)
            }
          } catch (calErr) {
            this.syncStateRepo.recordFailure(calId, calErr)
            totalErrors++
          }
        }
      } catch (err) {
        // The sign-in or the calendar list failed, so nothing on the account synced.
        accountErrors[acc.id] = describeError(err)
        totalErrors++
      }
    }

    return {
      success: totalErrors === 0,
      pulledCount: totalPulled,
      pushedCount: totalPushed,
      errorCount: totalErrors,
      message: `Sync finished: pulled ${totalPulled}, pushed ${totalPushed}`,
      accountErrors
    }
  }
}
