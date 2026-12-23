import type { Dismissal } from '@shared/dismissal-sync'
import type { ISqliteDatabase } from '../sqlite-driver'

/**
 * Which reminders have rung, so that a restart does not ring them again. Each
 * entry keeps the instant its occurrence counts back from, and goes once that
 * is far enough in the past that the reminder can never come due again.
 */
export class ReminderLogRepo {
  constructor(private db: ISqliteDatabase) {}

  /** Ring key -> anchor (ms since epoch). */
  load(): Map<string, number> {
    const rows = this.db
      .prepare('SELECT ring_key, anchor_utc FROM reminder_log')
      .all<{ ring_key: string; anchor_utc: string }>()
    const out = new Map<string, number>()
    for (const row of rows) {
      const anchorMs = Date.parse(row.anchor_utc)
      if (Number.isFinite(anchorMs)) out.set(row.ring_key, anchorMs)
    }
    return out
  }

  add(entries: { key: string; anchorMs: number }[]): void {
    if (entries.length === 0) return
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO reminder_log (ring_key, anchor_utc) VALUES (?, ?)'
    )
    this.db.transaction(() => {
      for (const e of entries) insert.run(e.key, new Date(e.anchorMs).toISOString())
    })()
  }

  /** Forget every entry whose anchor is before `beforeMs`. */
  pruneBefore(beforeMs: number): void {
    this.db.prepare('DELETE FROM reminder_log WHERE anchor_utc < ?').run(new Date(beforeMs).toISOString())
  }
}

/**
 * Reminders on screen and snoozed, by occurrence id. A restart used to lose
 * both: a snoozed reminder never came back (it had already rung), and cards not
 * yet dismissed were gone.
 */
export class ReminderStateRepo {
  constructor(private db: ISqliteDatabase) {}

  /** `due` is by occurrence id: when each one's reminder was due, or it was snoozed (MIGRATION_038_SQL). */
  load(): { showing: string[]; snoozed: Map<string, number>; due: Map<string, number> } {
    const rows = this.db
      .prepare('SELECT occurrence_id, snoozed_until, due_at FROM reminder_state')
      .all<{ occurrence_id: string; snoozed_until: string | null; due_at: number | null }>()
    const showing: string[] = []
    const snoozed = new Map<string, number>()
    const due = new Map<string, number>()
    for (const row of rows) {
      if (row.due_at !== null) due.set(row.occurrence_id, row.due_at)
      if (row.snoozed_until === null) {
        showing.push(row.occurrence_id)
        continue
      }
      const untilMs = Date.parse(row.snoozed_until)
      if (Number.isFinite(untilMs)) snoozed.set(row.occurrence_id, untilMs)
    }
    return { showing, snoozed, due }
  }

  /** On screen, or snoozed until `untilMs`. */
  save(occurrenceId: string, untilMs: number | null, dueMs: number): void {
    this.db
      .prepare(
        `INSERT INTO reminder_state (occurrence_id, snoozed_until, due_at) VALUES (?, ?, ?)
         ON CONFLICT(occurrence_id) DO UPDATE SET snoozed_until = excluded.snoozed_until, due_at = excluded.due_at`
      )
      .run(occurrenceId, untilMs === null ? null : new Date(untilMs).toISOString(), dueMs)
  }

  remove(occurrenceId: string): void {
    this.db.prepare('DELETE FROM reminder_state WHERE occurrence_id = ?').run(occurrenceId)
  }
}

/** The reminders dismissed here and on the phone (dismissal-sync.ts). */
export class DismissalsRepo {
  constructor(private db: ISqliteDatabase) {}

  load(): Dismissal[] {
    return this.db.prepare('SELECT uid, start, dismissed_at AS at FROM reminder_dismissals').all<Dismissal>()
  }

  replace(list: readonly Dismissal[]): void {
    const insert = this.db.prepare('INSERT INTO reminder_dismissals (uid, start, dismissed_at) VALUES (?, ?, ?)')
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM reminder_dismissals').run()
      for (const d of list) insert.run(d.uid, d.start, d.at)
    })()
  }
}
