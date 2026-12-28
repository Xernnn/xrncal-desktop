import type { ISqliteDatabase } from '../sqlite-driver'

interface CalendarSyncState {
  calendarId: string
  syncToken: string | null
  syncStatus: string
  errorMessage: string | null
  lastSyncedAt: string | null
  updatedAt: string | null
}

/**
 * Per-calendar sync bookkeeping.
 *
 * `sync_state` has carried `sync_status`, `error_message` and `last_synced_at`
 * since migration 001, but nothing ever wrote them: a calendar that failed to
 * pull did so through a `console.error` that goes nowhere once the app is
 * launched from a desktop entry, so "sync silently does nothing" was
 * undiagnosable from outside. Recording the outcome here makes the last failure
 * for each calendar readable from the database and surfaceable in the UI.
 */
export class SyncStateRepo {
  constructor(private db: ISqliteDatabase) {}

  /**
   * Local changes the next poll will try to send: dirty events and occurrence
   * exceptions in a calendar of an active provider account, minus anything
   * parked as a conflict (engines skip those until resolveConflict()).
   *
   * Local calendars set `dirty` on every edit too - they go through the same
   * repo writes - but no engine ever pushes them. Counting every dirty row
   * made a local-only user's status read "37 offline changes pending push",
   * a number that could never drain.
   */
  countPendingPushes(): number {
    const row = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM events e
              JOIN calendars c ON c.id = e.calendar_id
              JOIN accounts a ON a.id = c.account_id
             WHERE (e.dirty = 1 OR e.rsvp_pending IS NOT NULL) AND e.has_conflict = 0
               AND a.type != 'local' AND a.is_active = 1)
         + (SELECT COUNT(*) FROM event_exceptions x
              JOIN events e ON e.id = x.master_event_id
              JOIN calendars c ON c.id = e.calendar_id
              JOIN accounts a ON a.id = c.account_id
             WHERE x.dirty = 1 AND e.has_conflict = 0
               AND a.type != 'local' AND a.is_active = 1) AS cnt`
      )
      .get<{ cnt: number }>()
    return row?.cnt ?? 0
  }

  getSyncToken(calendarId: string): string | null {
    const row = this.db
      .prepare('SELECT sync_token FROM sync_state WHERE calendar_id = ?')
      .get<{ sync_token: string | null }>(calendarId)
    return row?.sync_token ?? null
  }

  clearSyncToken(calendarId: string): void {
    this.db
      .prepare('UPDATE sync_state SET sync_token = NULL WHERE calendar_id = ?')
      .run(calendarId)
  }

  saveSyncToken(calendarId: string, token: string): void {
    this.db
      .prepare(
        `INSERT INTO sync_state (calendar_id, sync_token, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(calendar_id) DO UPDATE SET
           sync_token = excluded.sync_token,
           updated_at = excluded.updated_at`
      )
      .run(calendarId, token, new Date().toISOString())
  }

  /**
   * Record a completed pull. `pulled` is included in the status for triage.
   *
   * One like the last is written down once an hour at most: a poll with
   * nothing new, every 20 s with the window in use, waited for the disk once
   * for every calendar.
   */
  recordSuccess(calendarId: string, pulled: number): void {
    const now = new Date().toISOString()
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString()
    this.db
      .prepare(
        `INSERT INTO sync_state (calendar_id, sync_status, error_message, last_synced_at, updated_at)
         VALUES (?, ?, NULL, ?, ?)
         ON CONFLICT(calendar_id) DO UPDATE SET
           sync_status = excluded.sync_status,
           error_message = NULL,
           last_synced_at = excluded.last_synced_at,
           updated_at = excluded.updated_at
         WHERE sync_status IS NOT excluded.sync_status OR error_message IS NOT NULL
           OR last_synced_at IS NULL OR last_synced_at NOT BETWEEN ? AND excluded.last_synced_at`
      )
      .run(calendarId, `ok:${pulled}`, now, now, hourAgo)
  }

  /**
   * Record a failed pull. The message is truncated: provider error bodies can be
   * whole HTML pages, and this column is read back into the UI.
   */
  recordFailure(calendarId: string, err: unknown): void {
    const now = new Date().toISOString()
    const raw = err instanceof Error ? err.message : String(err)
    const message = raw.length > 500 ? `${raw.slice(0, 500)}…` : raw
    this.db
      .prepare(
        `INSERT INTO sync_state (calendar_id, sync_status, error_message, updated_at)
         VALUES (?, 'error', ?, ?)
         ON CONFLICT(calendar_id) DO UPDATE SET
           sync_status = 'error',
           error_message = excluded.error_message,
           updated_at = excluded.updated_at`
      )
      .run(calendarId, message, now)
  }

  list(): CalendarSyncState[] {
    return this.db
      .prepare(
        `SELECT calendar_id, sync_token, sync_status, error_message, last_synced_at, updated_at
         FROM sync_state`
      )
      .all<{
        calendar_id: string
        sync_token: string | null
        sync_status: string
        error_message: string | null
        last_synced_at: string | null
        updated_at: string | null
      }>()
      .map((r) => ({
        calendarId: r.calendar_id,
        syncToken: r.sync_token,
        syncStatus: r.sync_status,
        errorMessage: r.error_message,
        lastSyncedAt: r.last_synced_at,
        updatedAt: r.updated_at
      }))
  }
}
