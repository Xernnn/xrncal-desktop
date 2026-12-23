import { join } from 'node:path'
import { createSqliteDriver, type ISqliteDatabase } from './sqlite-driver'
import { ensureLocalAccount, ensureWritableCalendar, settleDefaultCalendar } from './repos/default-calendar'

let dbInstance: ISqliteDatabase | null = null

const MIGRATION_001_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS calendars (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  is_visible INTEGER NOT NULL DEFAULT 1,
  is_read_only INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0,
  sync_token TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
  uid TEXT NOT NULL,
  title TEXT NOT NULL,
  notes TEXT,
  location TEXT,
  dtstart_utc TEXT NOT NULL,
  dtend_utc TEXT NOT NULL,
  tzid TEXT NOT NULL DEFAULT 'UTC',
  all_day INTEGER NOT NULL DEFAULT 0,
  rrule TEXT,
  rdate TEXT,
  exdate TEXT,
  color TEXT,
  meeting_url TEXT,
  etag TEXT,
  dirty INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS event_exceptions (
  id TEXT PRIMARY KEY,
  master_event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  original_start_utc TEXT NOT NULL,
  is_cancelled INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  notes TEXT,
  location TEXT,
  dtstart_utc TEXT,
  dtend_utc TEXT,
  tzid TEXT,
  color TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_state (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  calendar_id TEXT REFERENCES calendars(id) ON DELETE CASCADE,
  last_synced_at TEXT,
  sync_token TEXT,
  sync_status TEXT NOT NULL DEFAULT 'idle',
  error_message TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_calendar_range ON events (calendar_id, is_deleted, dtstart_utc, dtend_utc);
CREATE INDEX IF NOT EXISTS idx_events_uid ON events (uid);
CREATE INDEX IF NOT EXISTS idx_event_exceptions_master ON event_exceptions (master_event_id, original_start_utc);
`

const MIGRATION_002_SQL = `
CREATE TABLE IF NOT EXISTS attendees (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  display_name TEXT,
  response_status TEXT NOT NULL DEFAULT 'needsAction',
  is_organizer INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attendees_event_id ON attendees(event_id);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  event_id UNINDEXED,
  title,
  notes,
  location,
  content=''
);

CREATE TRIGGER IF NOT EXISTS trg_events_fts_insert AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(event_id, title, notes, location)
  VALUES (new.id, new.title, COALESCE(new.notes, ''), COALESCE(new.location, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_events_fts_update AFTER UPDATE ON events BEGIN
  DELETE FROM events_fts WHERE event_id = old.id;
  INSERT INTO events_fts(event_id, title, notes, location)
  VALUES (new.id, new.title, COALESCE(new.notes, ''), COALESCE(new.location, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_events_fts_delete AFTER DELETE ON events BEGIN
  DELETE FROM events_fts WHERE event_id = old.id;
END;

-- Populate FTS table with existing events
INSERT OR IGNORE INTO events_fts(event_id, title, notes, location)
SELECT id, title, COALESCE(notes, ''), COALESCE(location, '') FROM events;
`

const MIGRATION_003_SQL = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  due_date TEXT,
  completed INTEGER NOT NULL DEFAULT 0,
  show_on_calendar INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_due_date ON tasks(due_date);
CREATE INDEX IF NOT EXISTS idx_tasks_completed ON tasks(completed);
`

const MIGRATION_004_SQL = `
ALTER TABLE events ADD COLUMN lunar_rule TEXT;
ALTER TABLE events ADD COLUMN lunar_source_event_id TEXT;

CREATE INDEX IF NOT EXISTS idx_events_lunar_source ON events (lunar_source_event_id);
`

const MIGRATION_005_SQL = `
DROP INDEX IF EXISTS idx_tasks_due_date;
DROP INDEX IF EXISTS idx_tasks_completed;
DROP TABLE IF EXISTS tasks;
`

const MIGRATION_006_SQL = `
ALTER TABLE events ADD COLUMN has_conflict INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_events_has_conflict ON events (has_conflict) WHERE has_conflict = 1;
`

/**
 * Occurrence exceptions (a single edited or cancelled instance of a recurring
 * series) had no push-tracking columns, so they were written locally and never
 * sent to any provider. `dirty` puts them in the push set the same way events
 * use it; `provider_instance_id` caches the provider's id for the instance so a
 * repeat push does not have to re-resolve it.
 */
export const MIGRATION_007_SQL = `
ALTER TABLE event_exceptions ADD COLUMN dirty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE event_exceptions ADD COLUMN etag TEXT;
ALTER TABLE event_exceptions ADD COLUMN provider_instance_id TEXT;

CREATE INDEX IF NOT EXISTS idx_event_exceptions_dirty ON event_exceptions (dirty) WHERE dirty = 1;
`

/**
 * `sync_state` as created in 001 cannot store a sync token: it has no
 * `updated_at` column, its NOT NULL `id`/`account_id` are never supplied by the
 * writer, and `calendar_id` carries no unique constraint for ON CONFLICT. The
 * token upsert therefore always threw - and because it runs inside the same
 * transaction as the pulled events, it rolled back the whole page. Any calendar
 * small enough to return nextSyncToken on its first page imported zero events.
 *
 * Rebuilt keyed on calendar_id, which is how every reader addresses it.
 */
const MIGRATION_008_SQL = `
CREATE TABLE sync_state_new (
  calendar_id TEXT PRIMARY KEY REFERENCES calendars(id) ON DELETE CASCADE,
  account_id TEXT,
  last_synced_at TEXT,
  sync_token TEXT,
  sync_status TEXT NOT NULL DEFAULT 'idle',
  error_message TEXT,
  updated_at TEXT
);

INSERT OR IGNORE INTO sync_state_new
  (calendar_id, account_id, last_synced_at, sync_token, sync_status, error_message)
SELECT calendar_id, account_id, last_synced_at, sync_token, sync_status, error_message
FROM sync_state
WHERE calendar_id IS NOT NULL;

DROP TABLE sync_state;
ALTER TABLE sync_state_new RENAME TO sync_state;
`

/**
 * `idx_event_exceptions_master` was created non-unique in 001, but both provider
 * pulls upsert onto those columns with ON CONFLICT(master_event_id,
 * original_start_utc). SQLite requires a UNIQUE index for that, so every page of
 * events containing a recurring-occurrence exception threw "ON CONFLICT clause
 * does not match any PRIMARY KEY or UNIQUE constraint", rolled back its
 * transaction, and aborted the whole calendar. Calendars therefore imported only
 * the whole pages preceding their first exception - or nothing at all.
 *
 * The pair is genuinely unique (one override per occurrence of a series), so any
 * duplicates are historical noise; keep the newest and enforce it from here on.
 */
const MIGRATION_009_SQL = `
DELETE FROM event_exceptions
WHERE rowid NOT IN (
  SELECT MAX(rowid) FROM event_exceptions GROUP BY master_event_id, original_start_utc
);

DROP INDEX IF EXISTS idx_event_exceptions_master;

CREATE UNIQUE INDEX idx_event_exceptions_master
  ON event_exceptions (master_event_id, original_start_utc);
`

/**
 * Repair all-day events imported before the exclusive/inclusive end conversion
 * existed. Providers send an exclusive end date (a single-day event on the 14th
 * ends on the 15th); the app stores an inclusive end (23:59:59.999 of the last
 * day), and the importers stored the provider value verbatim - so every imported
 * all-day event rendered one day too long.
 *
 * Only rows still in the exclusive shape are touched: all_day, an end at exactly
 * midnight, and an end strictly after the start. Locally created rows already
 * end at 23:59:59.999 and are left alone, as are any zero-length oddities.
 */
export const MIGRATION_010_SQL = `
UPDATE events
SET dtend_utc = strftime('%Y-%m-%dT23:59:59.999Z', datetime(dtend_utc, '-1 day'))
WHERE all_day = 1
  AND dtend_utc LIKE '%T00:00:00.000Z'
  AND dtend_utc > dtstart_utc;
`

/**
 * An occurrence override can differ from its series in whether it is all-day:
 * Google and Outlook both let you convert a single occurrence of an all-day
 * series into a timed one (and back). `event_exceptions` had no way to express
 * that, so expand-occurrences fell back to the master's flag and such
 * occurrences kept rendering in the all-day bar despite carrying real times.
 *
 * NULL means "inherit from the master", which is what every existing row does.
 */
const MIGRATION_011_SQL = `
ALTER TABLE event_exceptions ADD COLUMN all_day INTEGER;

-- Backfill overrides already imported from a provider. Calendars now hold sync
-- tokens, so an incremental pull will never revisit these rows and they would
-- otherwise keep inheriting the series' all-day flag forever. An override of an
-- all-day series whose stored times are not a whole-day span (midnight to
-- 23:59:59.999) is a timed occurrence.
UPDATE event_exceptions
SET all_day = 0
WHERE all_day IS NULL
  AND is_cancelled = 0
  AND dtstart_utc IS NOT NULL
  AND dtend_utc IS NOT NULL
  AND master_event_id IN (SELECT id FROM events WHERE all_day = 1)
  AND NOT (dtstart_utc LIKE '%T00:00:00.000Z' AND dtend_utc LIKE '%T23:59:59.999Z');
`

/**
 * Every provider's calendar-list sync rewrites name/colour/read-only for all of
 * its calendars on every poll - 20 seconds apart while the window is focused.
 * A colour the user picked was therefore reverted almost immediately, and
 * because the sync rewrites the whole list at once, every other customisation
 * went with it: changing one calendar appeared to change them all.
 *
 * This flag marks a colour as user-owned. The pull leaves those alone and keeps
 * refreshing everything else, so renames on the provider still come through.
 */
const MIGRATION_012_SQL = `
ALTER TABLE calendars ADD COLUMN color_is_custom INTEGER NOT NULL DEFAULT 0;
`

/**
 * Moving an event between calendars is not a field update at the provider: the
 * event lives *in* a calendar, so a push that PUTs to the new calendar with an
 * id that only exists in the old one gets a 404 and the row stays dirty for
 * ever. Google has a dedicated move endpoint that needs the origin, which is
 * exactly what the local UPDATE has just overwritten - so remember it.
 *
 * Set only on the first move of an already-synced event and cleared once the
 * provider has been told, so a second move before the next poll still names the
 * calendar the provider actually holds the event in.
 */
export const MIGRATION_013_SQL = `
ALTER TABLE events ADD COLUMN moved_from_calendar_id TEXT;
`

/**
 * Stop a provider's id from becoming the local primary key.
 *
 * An event created here gets `evt_...`; the first successful push replaced that
 * with the id the provider assigned, so the renderer - still holding the row it
 * loaded a moment earlier - failed with "Event not found" on the next move,
 * edit or delete. Every new event went through that window, and the window is
 * however long it takes the next poll to run.
 *
 * The provider's id now lives in its own column and `events.id` never changes.
 *
 * Deliberately no backfill. Rows that synced before this carry the provider id
 * as their primary key, and both code paths already fall back to it - a push
 * addresses `provider_event_id || id`, and a pull that finds no row for a
 * provider id uses that id as the local one, which is exactly what those rows
 * are keyed by. The column fills itself in as each event is next pulled or
 * pushed.
 *
 * The backfill was written and then removed: `UPDATE events SET
 * provider_event_id = id WHERE etag IS NOT NULL` took 73 seconds on a real
 * 7,800-event database, because trg_events_fts_update fires on any column
 * change and re-indexes the row in FTS5. That would have hung startup for over
 * a minute for no gain.
 *
 * CalDAV uses the column too, for the resource's href: other clients do not
 * have to name a resource after its UID (see caldav-sync-engine.ts).
 */
export const MIGRATION_014_SQL = `
ALTER TABLE events ADD COLUMN provider_event_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_events_provider_id
  ON events(calendar_id, provider_event_id)
  WHERE provider_event_id IS NOT NULL;
`

/**
 * Per-event reminders, and the per-calendar default Google publishes.
 *
 * Until now every timed event rang once, ten minutes before, all-day events
 * never rang, and reminders set on a provider were ignored on the way in and
 * dropped on the way out. Both columns are JSON lists of
 * `{ minutesBefore, method? }`; NULL means "use the default", `[]` "none".
 *
 * No backfill, for the same reason as 014: an UPDATE would re-index every row
 * through trg_events_fts_update. NULL is already the right value for them.
 */
const MIGRATION_015_SQL = `
ALTER TABLE events ADD COLUMN reminders TEXT;
ALTER TABLE calendars ADD COLUMN default_reminders TEXT;
`

/**
 * Replying to invitations.
 *
 * Attendees were never synced in either direction, so an invitation arrived
 * with no guest list and no way to answer it. `is_self` marks which attendee
 * is the account's own user; `rsvp_pending` holds a reply ('accepted',
 * 'tentative' or 'declined') until the provider has it. A reply is not an edit
 * of the event - a guest may not change anything else - so it travels on its
 * own path rather than through `dirty`.
 *
 * `attendees_synced` says the local guest list is the provider's. Rows synced
 * before this have an empty list that means "never fetched", not "no guests",
 * and pushing it would remove every guest from the meeting - Graph would even
 * send them cancellations. A push only carries attendees once this is set.
 * Clearing the sync positions makes the next poll re-read every calendar, so
 * the lists fill in straight away instead of as each event next changes.
 */
const MIGRATION_016_SQL = `
ALTER TABLE attendees ADD COLUMN is_self INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN rsvp_pending TEXT;
ALTER TABLE events ADD COLUMN attendees_synced INTEGER NOT NULL DEFAULT 0;
UPDATE sync_state SET sync_token = NULL;
`

/**
 * Calendars subscribed to by URL - a published .ics feed (school timetables,
 * fixtures, an Outlook calendar shared as a link). Such a calendar is local
 * and read-only; `subscription_url` is the feed it is refreshed from, and
 * `subscription_refreshed_at` when that last happened.
 */
const MIGRATION_017_SQL = `
ALTER TABLE calendars ADD COLUMN subscription_url TEXT;
ALTER TABLE calendars ADD COLUMN subscription_refreshed_at TEXT;
`

/**
 * Two things the first versions of reminders and guest lists got wrong.
 *
 * `reminder_log` remembers which reminders have rung. It was kept in memory,
 * and a reminder counts as due until its event starts, so every launch rang
 * again whatever was in that window - a week-before reminder on each start of
 * the app all week.
 *
 * `attendees.role` keeps what a guest is besides an address: 'optional', or
 * 'resource' for a meeting room. Pulls dropped rooms and never read the
 * optional flag, so the organizer's next edit pushed a list that took the room
 * off the meeting and made every optional guest required. Clearing the sync
 * positions again re-reads every calendar, so lists already stored get their
 * rooms back before anything is pushed.
 */
const MIGRATION_018_SQL = `
CREATE TABLE IF NOT EXISTS reminder_log (
  ring_key TEXT PRIMARY KEY,
  anchor_utc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reminder_log_anchor ON reminder_log(anchor_utc);
ALTER TABLE attendees ADD COLUMN role TEXT;
UPDATE sync_state SET sync_token = NULL;
`

/**
 * Full-text search that works, and that rewriting a row does not pay for.
 *
 * Migration 002's events_fts was contentless (`content=''`), and a contentless
 * table reads every column back as NULL - event_id included. The search join
 * on it never matched, so every search fell through to LIKE; and the update
 * trigger's `DELETE ... WHERE event_id = old.id` could never find the entry it
 * meant to replace, so it scanned the whole index on every UPDATE of any column
 * and then added another entry. A real 7,953-event database had 41,498 of them,
 * and rewriting a row cost ~3 ms: 25 s, with the app frozen, for a sync that
 * re-reads a calendar (as migration 018 makes every calendar do once).
 *
 * The new index reads its text from `events` by rowid (external content; VACUUM
 * and VACUUM INTO keep those), is touched only when a title, notes or location
 * actually changes, and folds diacritics, so "gio" finds "Giỗ".
 */
export const MIGRATION_019_SQL = `
DROP TRIGGER IF EXISTS trg_events_fts_insert;
DROP TRIGGER IF EXISTS trg_events_fts_update;
DROP TRIGGER IF EXISTS trg_events_fts_delete;
DROP TABLE IF EXISTS events_fts;

CREATE VIRTUAL TABLE events_fts USING fts5(
  title,
  notes,
  location,
  content='events',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER trg_events_fts_insert AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, title, notes, location)
  VALUES (new.rowid, new.title, new.notes, new.location);
END;

CREATE TRIGGER trg_events_fts_update AFTER UPDATE OF title, notes, location ON events
WHEN old.title IS NOT new.title OR old.notes IS NOT new.notes OR old.location IS NOT new.location
BEGIN
  INSERT INTO events_fts(events_fts, rowid, title, notes, location)
  VALUES ('delete', old.rowid, old.title, old.notes, old.location);
  INSERT INTO events_fts(rowid, title, notes, location)
  VALUES (new.rowid, new.title, new.notes, new.location);
END;

CREATE TRIGGER trg_events_fts_delete AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, title, notes, location)
  VALUES ('delete', old.rowid, old.title, old.notes, old.location);
END;

INSERT INTO events_fts(events_fts) VALUES ('rebuild');
`

/**
 * The server's copy of each CalDAV event, as it was last read or written.
 *
 * A push re-PUTs the whole resource from the fields xrncal models, so anything
 * else another client stored there (categories, attachments, private and
 * free/busy flags, alarms this app cannot express, X- properties) was erased by
 * any edit made here. mergeServerCopy() now carries it over from this copy. A
 * table of its own keeps the events rows - which every range query reads - as
 * small as they were. Clearing the CalDAV calendars' pull state makes the next
 * sync read every event once, so copies exist before anything is edited.
 */
const MIGRATION_020_SQL = `
CREATE TABLE IF NOT EXISTS event_sources (
  event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  ics TEXT NOT NULL
);
UPDATE sync_state SET sync_token = NULL
WHERE calendar_id IN (
  SELECT c.id FROM calendars c JOIN accounts a ON a.id = c.account_id WHERE a.type = 'caldav'
);
`

/**
 * Reminders on screen and snoozed, so a restart keeps them: they were only
 * memory, so restarting lost every snooze (the reminder never came back - it
 * had already rung) and every card not yet dismissed. A row with no
 * `snoozed_until` is a card showing.
 */
const MIGRATION_021_SQL = `
CREATE TABLE IF NOT EXISTS reminder_state (
  occurrence_id TEXT PRIMARY KEY,
  snoozed_until TEXT
);
`

/**
 * Moved occurrences pulled over CalDAV never got an all-day flag of their own:
 * the .ics reader left it out, so one week of an all-day series moved to 10:00
 * inherited the series' flag. It showed as an all-day event on the day it was
 * moved to, and a push wrote it back to the server as all-day, losing its time.
 * The reader sets the flag now; this fixes the rows already stored, the same
 * way migration 011 did for Google's.
 */
export const MIGRATION_022_SQL = `
UPDATE event_exceptions
SET all_day = 0
WHERE all_day IS NULL
  AND is_cancelled = 0
  AND dtstart_utc IS NOT NULL
  AND dtend_utc IS NOT NULL
  AND master_event_id IN (SELECT id FROM events WHERE all_day = 1)
  AND NOT (dtstart_utc LIKE '%T00:00:00.000Z' AND dtend_utc LIKE '%T23:59:59.999Z');
`

/**
 * "Keep mine" on a sync conflict, waiting to go out. Resolving one used to
 * clear the etag, and every engine reads a missing etag as "never pushed":
 * Google and Outlook created the event a second time (inviting its guests
 * again, with the original left on the server), and the guest list was sent
 * whole even when it had never been read here. The etag now stays, so the row
 * is still the provider's event, and this says its next push goes without
 * If-Match - overwriting, or deleting, whatever the provider has now.
 */
const MIGRATION_023_SQL = `
ALTER TABLE events ADD COLUMN keep_mine INTEGER NOT NULL DEFAULT 0;
`

/**
 * Moves to another account's calendar, made before they were refused (see
 * calendarMoveBlock). The account an event went to cannot reach its old copy:
 * each push addressed an id that calendar had never issued - Google's move
 * endpoint was handed a CalDAV URL - and failed on every sync, while the old
 * account's pull brought the original back. Each such row becomes a new event
 * in the calendar it was moved to, which is what a copy is; the original stays
 * where it was. An invitation from someone else goes without its guest list,
 * as an undone delete does (EventsRepo.restoreEvent): with it, the copy would
 * make this account the organizer and invite every guest again. A move whose
 * old calendar is gone altogether counts as one across accounts.
 */
export const MIGRATION_024_SQL = `
CREATE TEMP TABLE moved_across AS
SELECT e.id FROM events e
WHERE e.moved_from_calendar_id IS NOT NULL
  AND (SELECT account_id FROM calendars WHERE id = e.moved_from_calendar_id)
      IS NOT (SELECT account_id FROM calendars WHERE id = e.calendar_id);

UPDATE event_exceptions SET provider_instance_id = NULL, etag = NULL, dirty = 1
WHERE master_event_id IN (SELECT id FROM moved_across);

DELETE FROM attendees
WHERE event_id IN (SELECT id FROM moved_across)
  AND event_id IN (SELECT event_id FROM attendees WHERE is_self = 1 AND is_organizer = 0);

UPDATE events
SET provider_event_id = NULL, etag = NULL, moved_from_calendar_id = NULL, keep_mine = 0, has_conflict = 0, dirty = 1
WHERE id IN (SELECT id FROM moved_across);

DROP TABLE moved_across;
`

/**
 * A CalDAV resource can hold only RECURRENCE-ID components: an invitation to
 * one or a few dates of someone else's series, which a scheduling server
 * delivers without the series. The pull dropped those dates, having no series
 * to put them on. Each is now an event of its own, and `recurrence_id` is the
 * date it stands for (its RECURRENCE-ID): a push answers it inside the
 * server's copy of the resource instead of writing a plain event over it.
 * Several dates share one resource, so the unique index on the provider's id
 * now counts the date too.
 */
const MIGRATION_025_SQL = `
ALTER TABLE events ADD COLUMN recurrence_id TEXT;

DROP INDEX IF EXISTS idx_events_provider_id;
CREATE UNIQUE INDEX idx_events_provider_id
  ON events(calendar_id, provider_event_id, COALESCE(recurrence_id, ''))
  WHERE provider_event_id IS NOT NULL;
`

/**
 * Meeting links pushed to CalDAV before 2a60e6f, which escaped a URL as text:
 * "@10.7769,106.7009" went to the server as "@10.7769\,106.7009", no reader
 * unescapes a URI, so the pull stored that here, and each later push added a
 * layer ("\\\,"). The .ics reader now takes the escapes off
 * (unescapeTextEscapes); this does the same to the links stored before it, to
 * the same end: a backslash before a backslash, comma or semicolon goes, until
 * none is left - a backslash is never part of a URI. A writable CalDAV event so
 * repaired is pushed again, which corrects the server's copy for every other
 * client.
 */
export const MIGRATION_026_SQL = String.raw`
CREATE TEMP TABLE repaired_links AS
WITH RECURSIVE pass(id, url) AS (
  SELECT id, meeting_url FROM events WHERE meeting_url GLOB '*\[\,;]*'
  UNION ALL
  SELECT id, REPLACE(REPLACE(REPLACE(url, '\\', '\'), '\,', ','), '\;', ';')
  FROM pass WHERE url GLOB '*\[\,;]*'
)
SELECT id, url FROM pass WHERE NOT url GLOB '*\[\,;]*';

UPDATE events
SET meeting_url = (SELECT url FROM repaired_links r WHERE r.id = events.id)
WHERE id IN (SELECT id FROM repaired_links);

UPDATE events SET dirty = 1
WHERE id IN (SELECT id FROM repaired_links)
  AND is_deleted = 0
  AND has_conflict = 0
  AND calendar_id IN (
    SELECT c.id FROM calendars c JOIN accounts a ON a.id = c.account_id
    WHERE a.type = 'caldav' AND c.is_read_only = 0
  );

DROP TABLE repaired_links;
`

/**
 * Google series' excluded and added dates, which the pull now reads into
 * exdate and rdate. A series stored before has neither, and an incremental
 * pull brings only what changed on Google, so its next edit here would still
 * send the rule alone and take the exclusions off on Google. Clearing the
 * Google calendars' sync tokens makes the next sync list every event once.
 */
export const MIGRATION_027_SQL = `
UPDATE sync_state SET sync_token = NULL
WHERE calendar_id IN (
  SELECT c.id FROM calendars c JOIN accounts a ON a.id = c.account_id WHERE a.type = 'google'
);
`

/**
 * The id a new event's create goes out with, kept from before the first try
 * until the provider has the event: Google's event `id`, Outlook's
 * `transactionId`. A create that reached the provider but whose answer was lost
 * was made twice - the pull read the provider's copy in as a second event, and
 * the next push created it again. With this the pull knows the copy as this
 * row's, and a retry is the same create.
 */
const MIGRATION_028_SQL = `
ALTER TABLE events ADD COLUMN create_id TEXT;
CREATE INDEX idx_events_create_id ON events(calendar_id, create_id) WHERE create_id IS NOT NULL;
`

/**
 * Holiday subscriptions were found by name, so any calendar called
 * "International Holidays" or "Ngày lễ Việt Nam" - made here, renamed, or synced
 * from an account - had its events replaced by generated holidays at start-up.
 * Each now carries its type. The ones made before are what the subscription
 * made: a read-only calendar of this computer with no feed behind it, under
 * the name it was given. A calendar made in the app is never read-only, and a
 * synced one belongs to its account.
 */
export const MIGRATION_029_SQL = `
ALTER TABLE calendars ADD COLUMN holiday_type TEXT;

UPDATE calendars SET holiday_type = CASE name
    WHEN 'Ngày lễ Việt Nam' THEN 'vietnam'
    WHEN 'International Holidays' THEN 'international'
  END
WHERE name IN ('Ngày lễ Việt Nam', 'International Holidays')
  AND is_read_only = 1
  AND subscription_url IS NULL
  AND account_id IN (SELECT id FROM accounts WHERE type = 'local');
`

/**
 * The "Personal Calendar" a profile was given on its first start, where every
 * calendar in use comes from an account: it was seeded as the default, could
 * not be removed, and new events went to it - or, once it was hidden, past it -
 * though it never syncs. Removed only when it is plainly unused: still the
 * default, hidden, with no event in it, and an account calendar that can be
 * written to exists to take over as the default (settleDefaultCalendar, right
 * after the migrations). One that is shown, or holds an event, is the user's
 * and stays; so does any other calendar on this computer.
 */
export const MIGRATION_030_SQL = `
DELETE FROM calendars
WHERE id = 'calendar-local-default'
  AND is_default = 1
  AND is_visible = 0
  AND is_read_only = 0
  AND account_id IN (SELECT id FROM accounts WHERE type = 'local')
  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.calendar_id = calendars.id AND e.is_deleted = 0)
  AND EXISTS (
    SELECT 1 FROM calendars c JOIN accounts a ON a.id = c.account_id
    WHERE a.type <> 'local'
      AND c.is_read_only = 0
      AND c.subscription_url IS NULL
      AND c.holiday_type IS NULL
  );
`

/**
 * The Vietnamese holidays, written again. The lunar-to-solar search stopped
 * 400 days into the year, so the end of a twelfth month that falls after
 * about 5 February was never found: no Giao Thừa in 2024, 2027 or 2032, and
 * no Ông Táo or Giao Thừa in 2026 or 2029. A subscription is generated once
 * and kept, so the fixed search would only reach years added later. Emptying
 * the calendar makes the start-up refresh (refreshHolidayCalendars) write it
 * again, under the same calendar, shown or hidden as it was. Its events are
 * generated and read-only: nothing of the user's is in them.
 */
export const MIGRATION_031_SQL = `
DELETE FROM events
WHERE calendar_id IN (SELECT id FROM calendars WHERE holiday_type = 'vietnam');
`

/**
 * The default reminders become One Calendar's: 15 minutes before a timed
 * event, 12 hours before an all-day one. A setting is stored only once it has
 * been picked, so a profile without one follows the new defaults by itself;
 * one that still holds the old values (10 minutes, none) is moved to the new
 * ones, once. Any other choice stays. The defaults only fill in new events,
 * so no event changes with them.
 */
export const MIGRATION_032_SQL = `
UPDATE settings SET value = '15', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'defaultReminderMinutes' AND value = '10';
UPDATE settings SET value = '720', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'defaultAllDayReminderMinutes' AND value = 'null';
`

/**
 * A CalDAV calendar's colour is the server's now (Apple's calendar-color, which
 * One Calendar and the phone app read): one picked here is written there with
 * a PROPPATCH at the next sync, and one changed elsewhere arrives with the
 * calendar list. `calendar_color_push` holds a colour picked here that the
 * server does not have yet; the calendar list leaves it alone meanwhile.
 * `color_is_custom` keeps its old effect - sync leaves the colour alone - for
 * a colour that stays on this computer: a read-only calendar's, Google's or
 * Outlook's (not written back), or one a CalDAV server refused.
 *
 * Colours picked here before were all kept here only. On a CalDAV calendar
 * that can be written to, the one picked goes to the server at the next sync,
 * so every device shows what this one has been showing.
 */
export const MIGRATION_033_SQL = `
CREATE TABLE IF NOT EXISTS calendar_color_push (
  calendar_id TEXT PRIMARY KEY REFERENCES calendars(id) ON DELETE CASCADE,
  color TEXT NOT NULL
);

INSERT OR IGNORE INTO calendar_color_push (calendar_id, color)
SELECT id, color FROM calendars
WHERE color_is_custom = 1
  AND is_read_only = 0
  AND account_id IN (SELECT id FROM accounts WHERE type = 'caldav');

UPDATE calendars SET color_is_custom = 0
WHERE id IN (SELECT calendar_id FROM calendar_color_push);
`

/**
 * Times in a zone whose VTIMEZONE names it and gives no rules, which some
 * servers and clients send. ical.js reads such a zone as UTC, so 18:00
 * Shanghai was stored as 18:00Z; the .ics reader now goes by the zone's name.
 * CalDAV calendars and subscribed feeds are read again once, as after
 * migration 020, so the events already stored get their real times: with no
 * pull state a CalDAV calendar downloads every event, and a feed with no hash
 * of its last copy is stored again. Feeds are made due now rather than at
 * their next six-hourly refresh. Edits not yet sent stay as they are.
 */
export const MIGRATION_034_SQL = `
UPDATE sync_state SET sync_token = NULL
WHERE calendar_id IN (
  SELECT c.id FROM calendars c JOIN accounts a ON a.id = c.account_id WHERE a.type = 'caldav'
  UNION
  SELECT id FROM calendars WHERE subscription_url IS NOT NULL
);
UPDATE calendars SET subscription_refreshed_at = NULL WHERE subscription_url IS NOT NULL;
`

/**
 * Until 1.2.4 a series ended here - "delete this and following", or an end
 * date picked in the editor - was pushed to CalDAV with the changed dates it
 * keeps past its end, which the phone shows as events of their own. A push
 * leaves them out now, but a series not edited since still has them on the
 * server. Each CalDAV series that may - it ends with an UNTIL and has a
 * changed date on or after that UNTIL's day - is put down here once, and the
 * next sync takes those dates out of its resource on the server
 * (CalDavSyncEngine.cleanSeriesEnds), going by the server's own copy.
 */
export const MIGRATION_035_SQL = `
CREATE TABLE IF NOT EXISTS series_end_cleanup (
  event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE
);

INSERT OR IGNORE INTO series_end_cleanup (event_id)
SELECT DISTINCT e.id
FROM events e
JOIN calendars c ON c.id = e.calendar_id
JOIN accounts a ON a.id = c.account_id
JOIN event_exceptions x ON x.master_event_id = e.id
WHERE a.type = 'caldav'
  AND c.is_read_only = 0
  AND e.recurrence_id IS NULL
  AND e.is_deleted = 0
  AND e.lunar_rule IS NULL
  AND e.provider_event_id IS NOT NULL
  AND instr(upper(e.rrule), 'UNTIL=') > 0
  AND replace(substr(x.original_start_utc, 1, 10), '-', '') >= substr(e.rrule, instr(upper(e.rrule), 'UNTIL=') + 6, 8);
`

/**
 * An event's alarm (event-alarm.ts), which the phone has written since its
 * 1.10.0: JSON, 'none', or NULL while it is not known - and on an exception,
 * NULL is the series'. Nothing is filled in here, since an UPDATE re-indexes
 * every row it touches: a calendar whose stored server copies hold an alarm is
 * read again at the next sync, and no other needs to be.
 */
export const MIGRATION_036_SQL = `
ALTER TABLE events ADD COLUMN alarm TEXT;
ALTER TABLE event_exceptions ADD COLUMN alarm TEXT;

UPDATE sync_state SET sync_token = NULL
WHERE calendar_id IN (
  SELECT e.calendar_id FROM events e JOIN event_sources s ON s.event_id = e.id
  WHERE instr(upper(s.ics), 'X-XRNCAL-ALARM') > 0
);
`

/**
 * What a view reads, found directly. A week was looked for among every event
 * of its calendars, on each page turned and by the reminder check twice a
 * minute: single events are found by when they end now, and the series, few
 * beside them, by being series.
 */
export const MIGRATION_037_SQL = `
CREATE INDEX IF NOT EXISTS idx_events_single_range ON events (dtend_utc, dtstart_utc)
  WHERE rrule IS NULL AND lunar_rule IS NULL AND is_deleted = 0;
CREATE INDEX IF NOT EXISTS idx_events_series ON events (calendar_id)
  WHERE (rrule IS NOT NULL OR lunar_rule IS NOT NULL) AND is_deleted = 0;
`

/**
 * Reminders dismissed here or on the phone (dismissal-sync.ts), and for each
 * card on screen or snoozed the moment a dismissal has to be as late as to
 * settle it: when its reminder was due, or when it was snoozed (ms; NULL on
 * those from before, which any dismissal settles).
 */
export const MIGRATION_038_SQL = `
CREATE TABLE IF NOT EXISTS reminder_dismissals (
  uid TEXT NOT NULL,
  start TEXT NOT NULL,
  dismissed_at INTEGER NOT NULL,
  PRIMARY KEY (uid, start)
);
ALTER TABLE reminder_state ADD COLUMN due_at INTEGER;
`

/** Every migration in order: the one at index i is version i + 1. */
const MIGRATIONS: readonly string[] = [
  MIGRATION_001_SQL,
  MIGRATION_002_SQL,
  MIGRATION_003_SQL,
  MIGRATION_004_SQL,
  MIGRATION_005_SQL,
  MIGRATION_006_SQL,
  MIGRATION_007_SQL,
  MIGRATION_008_SQL,
  MIGRATION_009_SQL,
  MIGRATION_010_SQL,
  MIGRATION_011_SQL,
  MIGRATION_012_SQL,
  MIGRATION_013_SQL,
  MIGRATION_014_SQL,
  MIGRATION_015_SQL,
  MIGRATION_016_SQL,
  MIGRATION_017_SQL,
  MIGRATION_018_SQL,
  MIGRATION_019_SQL,
  MIGRATION_020_SQL,
  MIGRATION_021_SQL,
  MIGRATION_022_SQL,
  MIGRATION_023_SQL,
  MIGRATION_024_SQL,
  MIGRATION_025_SQL,
  MIGRATION_026_SQL,
  MIGRATION_027_SQL,
  MIGRATION_028_SQL,
  MIGRATION_029_SQL,
  MIGRATION_030_SQL,
  MIGRATION_031_SQL,
  MIGRATION_032_SQL,
  MIGRATION_033_SQL,
  MIGRATION_034_SQL,
  MIGRATION_035_SQL,
  MIGRATION_036_SQL,
  MIGRATION_037_SQL,
  MIGRATION_038_SQL
]

/** The newest migration this build knows: a restore refuses a backup made by
 *  a build with a newer schema. */
export const SCHEMA_VERSION = MIGRATIONS.length

/** A database a newer build has migrated: this one does not know its schema. */
export class NewerDatabaseError extends Error {
  constructor(
    readonly version: number,
    readonly knownVersion: number
  ) {
    super(`The database is at schema version ${version}; this build knows up to ${knownVersion}`)
    this.name = 'NewerDatabaseError'
  }
}

/**
 * Execute all schema migrations in order
 */
export function runMigrations(db: ISqliteDatabase): void {
  // Ensure schema_migrations table exists
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `)

  const row = db.prepare('SELECT MAX(version) as max_version FROM schema_migrations').get<{ max_version: number | null }>()
  const currentVersion = row?.max_version ?? 0
  // An older build opened after a newer one (a downgrade, a second copy left
  // installed) carried on as if the schema were its own: its queries and
  // writes ran on tables and meanings it does not know, and the newer build's
  // migrations, recorded as done, never ran again over what it wrote.
  if (currentVersion > SCHEMA_VERSION) throw new NewerDatabaseError(currentVersion, SCHEMA_VERSION)
  const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')

  // Each migration commits together with the row that records it. Run
  // statement by statement, a migration the app was closed (or crashed) in the
  // middle of stayed half applied with no version recorded - 007 adds three
  // columns - so the next start ran it again, failed on the first column that
  // was already there, and the app never opened again. SQLite rolls the
  // schema changes back with everything else.
  MIGRATIONS.forEach((sql, index) => {
    const version = index + 1
    if (version <= currentVersion) return
    db.transaction(() => {
      db.exec(sql)
      record.run(version, new Date().toISOString())
    })()
  })
}

/**
 * The local account, and a calendar on this computer when there is nowhere
 * else to write - on a fresh profile, the "Personal Calendar" it starts with
 * (see ensureWritableCalendar).
 */
export function seedDefaultData(db: ISqliteDatabase): void {
  const now = new Date().toISOString()
  ensureLocalAccount(db, now)
  ensureWritableCalendar(db, now)
}

/** The database file initDatabase() opens for a profile folder (or a file path given as is). */
export function databaseFilePath(dbDirOrPath: string): string {
  return dbDirOrPath === ':memory:' ? ':memory:' : dbDirOrPath.endsWith('.sqlite') || dbDirOrPath.endsWith('.db') ? dbDirOrPath : join(dbDirOrPath, 'xrncal.sqlite')
}

/**
 * Initialize SQLite database
 */
export function initDatabase(dbDirOrPath: string): ISqliteDatabase {
  if (dbInstance) {
    return dbInstance
  }

  const dbPath = databaseFilePath(dbDirOrPath)
  const db = createSqliteDriver(dbPath)

  try {
    runMigrations(db)
    seedDefaultData(db)
    settleDefaultCalendar(db)
  } catch (err) {
    // Not left open: the file stays as it was for whatever opens it next.
    db.close()
    throw err
  }

  dbInstance = db
  return db
}

export function getDatabase(): ISqliteDatabase {
  if (!dbInstance) {
    throw new Error('Database has not been initialized. Call initDatabase() first.')
  }
  return dbInstance
}

export function closeDatabase(): void {
  if (dbInstance) {
    dbInstance.close()
    dbInstance = null
  }
}
