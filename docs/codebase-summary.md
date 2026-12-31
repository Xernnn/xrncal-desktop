# xrncal — Codebase Summary

**Last updated:** 2026-12-28  
**Version:** 1.11.0  
**Build status:** about 1,700 tests in 190 files passing, 0 TypeScript errors, 0 lint errors, clean production build. CI (`.github/workflows/ci.yml`) runs lint + typecheck + tests + build on every push and PR; a `v*` tag runs `.github/workflows/release.yml`.

---

## Directory Map

```
xrncal/
├── src/
│   ├── main/                    # Electron main process
│   │   ├── index.ts             # App lifecycle, window creation, single-instance lock
│   │   ├── ipc.ts               # Central IPC handler registration
│   │   ├── ipc/                 # IPC handler modules
│   │   │   ├── auth-sync-ipc.ts # OAuth connect/disconnect + sync trigger handlers
│   │   │   ├── calendar-ipc.ts  # Calendar + event (incl. reply, restore) + ICS IPC handlers
│   │   │   ├── holiday-ipc.ts   # Holiday subscription IPC handlers
│   │   │   ├── print-ipc.ts     # Print the page / save it as an A4 landscape PDF, show the saved file
│   │   │   ├── reminders-ipc.ts # Active reminders: list, dismiss, snooze (registered from index.ts)
│   │   │   ├── settings-ipc.ts  # Settings get/set IPC handlers
│   │   │   ├── templates-ipc.ts # Save or delete an event template, then sync
│   │   │   └── subscriptions-ipc.ts # Calendars subscribed to by .ics / webcal link
│   │   ├── db/                  # Database layer
│   │   │   ├── database.ts      # initDatabase, runMigrations (inline 001-038), seedDefaultData
│   │   │   ├── sqlite-driver.ts # ISqliteDatabase abstraction (node:sqlite / better-sqlite3)
│   │   │   ├── backup.ts        # VACUUM INTO snapshot for Settings → Back up database
│   │   │   ├── migrations/      # Reference copies of inline migrations 001-029 (030-038 are inline only)
│   │   │   └── repos/           # accounts, calendars, events, settings, sync-state, detach-account
│   │   ├── holidays/            # Generated holiday calendars, extended at startup
│   │   ├── subscriptions/       # ics-subscription.ts: fetch, store and refresh feeds
│   │   ├── sync/                # Provider sync engines
│   │   │   ├── sync-worker.ts   # SyncWorker: poll loop, adaptive interval (20s focus / 10m otherwise)
│   │   │   ├── google-sync-engine.ts    # Google Calendar API v3 two-way sync
│   │   │   ├── google-event-mapper.ts   # Google event JSON ↔ canonical CalendarEvent
│   │   │   ├── microsoft-sync-engine.ts # Microsoft Graph two-way sync
│   │   │   ├── microsoft-event-mapper.ts # Graph event ↔ canonical CalendarEvent
│   │   │   ├── graph-recurrence-map.ts  # Graph recurrence patterns ↔ RFC 5545 RRULE
│   │   │   ├── caldav-sync-engine.ts    # CalDAV tsdav two-way sync
│   │   │   ├── caldav-account-id.ts     # Which account a CalDAV sign-in belongs to (one per user per server)
│   │   │   ├── caldav-adapter.ts        # CalDAV calendar discovery + adapter
│   │   │   └── caldav-discover.ts       # RFC 6764 DNS/well-known server discovery
│   │   ├── ics/                 # ICS import/export
│   │   │   ├── parse-ics.ts     # ical.js parser → canonical events
│   │   │   ├── write-ics.ts     # Canonical events → RFC 5545 ICS file, timed ones in their own zone
│   │   │   └── vtimezone.ts     # VTIMEZONE blocks worked out from the zone database (Luxon)
│   │   ├── oauth/               # OAuth flows
│   │   ├── notifications/
│   │   │   └── reminder-scheduler.ts # Rings reminders; keeps the active list snooze/join act on
│   │   ├── mini-window.ts       # Frameless companion mini window
│   │   ├── tray.ts              # System tray icon and context menu
│   │   ├── tray-host.ts         # Whether the desktop shows tray icons (GNOME Shell without AppIndicator does not)
│   │   ├── auto-backup.ts       # Weekly snapshot into <userData>/backups, newest four kept
│   │   ├── log.ts               # <userData>/logs/xrncal.log: rotated, 0600, secrets redacted
│   │   ├── app-icon.ts          # The app icon's path (unpacked from asar) for the tray and window
│   │   ├── first-run.ts         # Welcome / existing-profile settling; the one-time "still running" notice
│   │   ├── launch-at-login.ts   # Start at sign-in: Windows login item, Linux autostart entry
│   │   ├── unpacked-copies.ts   # Remove the unpacked copies of earlier AppImage builds
│   │   ├── show-when-ready.ts   # Show a new window at its first frame, or a second after its page is in
│   │   ├── setting-effects.ts   # Settings the main process acts on (theme source, launch at login)
│   │   ├── window-background.ts # A new window's canvas colour, in the theme about to be drawn
│   │   ├── opened-ics-files.ts  # .ics files the OS opened xrncal with, held for the renderer
│   │   ├── app-links.ts         # xrncal: links opened outside the app: read as hostile, held for the renderer
│   │   ├── shared-dismissals.ts # Dismissed reminders brought together with the phone's: in a sync, and by themselves
│   │   ├── shared-templates.ts  # The one place the templates change: the editor's and the sync's
│   │   ├── restore-database.ts  # Restore from a backup: check, set the current data aside, swap, restart
│   │   ├── updater.ts           # electron-updater against GitHub releases (packaged builds only)
│   │   └── secure-store.ts      # safeStorage wrapper for OAuth tokens, CalDAV credentials and OAuth clients typed into the app
│   ├── preload/
│   │   ├── index.ts             # contextBridge: exposes window.xrncal API (XrncalAPI typed)
│   │   └── index.d.ts           # TypeScript declarations for preload
│   ├── renderer/
│   │   └── src/
│   │       ├── App.tsx          # Root component: view routing, modal state, wiring of the hooks below
│   │       ├── main.tsx         # Entry: dual-mode router (App vs MiniApp via #mini hash)
│   │       ├── views/           # Calendar view components
│   │       │   ├── DayView.tsx
│   │       │   ├── WeekView.tsx
│   │       │   ├── MonthView.tsx
│   │       │   ├── YearView.tsx
│   │       │   └── ListView.tsx
│   │       ├── components/      # UI components
│   │       │   ├── shell/       # AppHeader.tsx, AppSidebar.tsx (mini calendar + SidebarCalendarSets.tsx + SidebarCalendars.tsx), ViewSwitcher.tsx
│   │       │   ├── accounts/    # AccountsDialog.tsx (page stack), AccountViews.tsx, AddAccountViews.tsx, CalendarToggle.tsx, ProviderMark.tsx
│   │       │   ├── ui/          # Primitives: TextInput, TextArea, NumberInput, CustomSelect, DatePicker, TimePicker, ToggleSwitch, Checkbox, FormRow, ContextMenu, toast, index.ts
│   │       │   ├── MiniCalendar.tsx
│   │       │   ├── EventPill.tsx
│   │       │   ├── TimedEventBlock.tsx
│   │       │   ├── HourGutter.tsx       # Merged primary + secondary clock gutter
│   │       │   ├── DayPeekPopover.tsx   # Month-view day peek
│   │       │   ├── NowLine.tsx          # The current-time line; re-renders itself once a minute
│   │       │   ├── WelcomeDialog.tsx    # First-run: language, basics, connect calendars
│   │       │   ├── ImportIcsDialog.tsx  # Import picked, dropped or OS-opened .ics files into a calendar
│   │       │   ├── SettingsPanel.tsx    # Right-side settings drawer (root list + one level)
│   │       │   ├── AppearanceSettings.tsx
│   │       │   ├── LunarLabel.tsx
│   │       │   ├── WeekNumber.tsx
│   │       │   ├── ResizeTimeTooltip.tsx
│   │       │   ├── SyncConflictsModal.tsx
│   │       │   ├── ReminderStack.tsx    # Rung reminders: join, open, snooze (by the Settings length), dismiss
│   │       │   ├── JumpToDateDialog.tsx # Go to a date: Ctrl+G or a click on the period's name
│   │       │   ├── HolidayCalendarToggle.tsx   # Used by the accounts dialog's holidays page
│   │       │   ├── KeyboardShortcutsModal.tsx
│   │       │   ├── SearchPaletteModal.tsx
│   │       │   └── ErrorBoundary.tsx
│   │       ├── editor/          # EventEditorDialog, RecurringScopeDialog, TitleSuggestInput, LocationSuggestInput, EmojiPicker, ReminderListField, AlarmField, NotesLinks
│   │       ├── print/           # PrintDialog (Ctrl+P: week or month, preview, print / save as PDF), PrintSheet (the page)
│   │       ├── dnd/             # Drag and drop: use-event-dnd.ts, drop-target.ts, DropActionPopover.tsx
│   │       ├── mini/            # MiniApp.tsx (companion window renderer)
│   │       ├── context/         # SettingsContext (the settings, read once, written per key), DisplayPreferencesContext
│   │       ├── hooks/           # App's parts (use-calendar-data, use-event-commands, use-undo-stack, use-key-commands,
│   │       │                    #   use-calendar-context-menu, use-query-range, use-zone-following, use-ics-intake,
│   │       │                    #   use-auto-hide-header, use-last-pointer) + use-theme, use-now, use-wheel-navigation, ...
│   │       ├── lib/             # account-display, roving-index, swipe-gesture (a page following the fingers), wheel-navigation, reminder-labels, new-event, clock, time-zones
│   │       ├── i18n/            # i18next setup, vi/en translation strings
│   │       └── styles/          # index.css: design tokens, Tailwind layers
│   └── shared/                  # Shared contracts (used by both main and renderer)
│       ├── event-model.ts       # CalendarAccount, Calendar, CalendarEvent, ExpandedOccurrence, etc.
│       ├── reminders.ts         # Reminder lists: defaults, due times, wording, per-provider merge
│       ├── keyboard-nav.ts      # Keyboard cursor, nudge and resize maths
│       ├── keyboard-commands.ts # Which command a key press is (commandForKey), and stepAnchor for paging
│       ├── natural-entry.ts     # Dates, times and repeats typed into a new event's title (vi + en), and applying them
│       ├── jump-date.ts         # The day typed into "go to a date" (Ctrl+G): natural-entry's days plus a month, a year, Tết
│       ├── text-links.ts        # The addresses in an event's notes that may be opened (the phone's TextLinks.kt, same samples)
│       ├── map-url.ts           # An event's place as a map in the browser
│       ├── save-undo.ts         # A save in the editor, and how to take it back
│       ├── snooze.ts            # The snooze lengths (the phone's), "until it starts", and the setting's fallback
│       ├── week-span.ts         # The days Week view draws: the week, Monday to Friday, or 4 or 3 days; paging by them
│       ├── calendar-sets.ts     # Named sets of shown calendars (Alt+1..9): saving, the changes one makes, the one shown now
│       ├── template-sync.ts     # The templates as the phone shares them: one text on the CalDAV calendar home, merged by when each was saved or deleted
│       ├── dismissal-sync.ts    # Dismissed reminders as the phone shares them: one text beside the templates, merged by when each was dismissed
│       ├── event-templates.ts   # Events saved as templates: reading, finding by typed words, the times one starts at
│       ├── monthly-weekday.ts   # "Monthly on the fourth / last Friday": the choices for a start, BYDAY written and read
│       ├── oauth-client.ts      # An OAuth client typed into the app: checks on it, what the renderer may know, Microsoft's redirect
│       ├── print-layout.ts      # A printed week or month: its days, bars, hour window, lines per cell, file name
│       ├── all-day.ts           # Floating-date vs instant: inclusive/exclusive ends, day keys
│       ├── occurrence-order.ts  # Within-day ordering (all-day first, then by time)
│       ├── title-suggestions.ts # Ranking for the event-title autocomplete
│       ├── title-emoji.ts       # An emoji leading a title: finding, setting, removing it; the picker's set; the ones picked most
│       ├── location-suggestions.ts # Ranking for the Location field's autocomplete (places used before)
│       ├── text-fold.ts         # Accent- and case-insensitive text for matching ("ca phe" finds "Cà phê")
│       ├── event-length.ts      # How long a new event is when it was started without a range (defaultEventMinutes)
│       ├── expand-occurrences.ts # RRULE + exception expansion
│       ├── bounded-rrule.ts     # Limits on what expanding one rule may cost
│       ├── lunar-vietnam.ts     # Vietnamese lunar calendar conversion
│       ├── timed-event-segments.ts # Splits multi-day timed occurrences per day
│       ├── holiday-calendars.ts # Built-in holiday subscription definitions
│       ├── time-format.ts       # 12h/24h formatting helpers
│       ├── settings-contract.ts # Settings keys and value types
│       ├── theme-mode.ts        # ThemeMode enum
│       ├── mini-calendar-grid.ts # Grid computation utilities
│       ├── visible-range.ts     # Visible date range helpers, week title
│       ├── week-start.ts        # First day of the week (Mon/Sun/Sat): week starts, header order, ISO row numbers
│       ├── locale-defaults.ts   # A new profile's language, clock and week start from the computer's locale
│       ├── zone-history.ts      # Where the user was, from when: the zone of an event saved without one; moves added as the computer's zone changes
│       └── ipc-contract.ts      # IPC_CHANNELS constants and XrncalAPI interface
├── tests/                       # Vitest unit tests (about 1,700 tests / 190 files); e2e/ drives the built app
│   ├── integration/             # CalDAV sync against a real Radicale (`npm run test:caldav`, not in `npm run test`)
│   └── stubs/electron.ts        # `electron` module stub for main-process tests
└── docs/
    ├── urd.md                   # User Requirements Document
    ├── design-guidelines.md     # Visual language and design tokens
    ├── project-overview-pdr.md  # Product overview + decision record (this plane)
    ├── codebase-summary.md      # This file
    ├── system-architecture.md
    └── code-standards.md
```

---

## Module Responsibilities

### `src/main` (Electron Main Process)

| File/Dir | Responsibility |
|----------|----------------|
| `index.ts` | App lifecycle, single-instance lock, window creation, focus/blur → adaptive sync |
| `ipc.ts` | Registers all IPC handler groups on startup |
| `ipc/` | Handler modules: auth+sync, calendar+event+ICS, settings, holidays, subscriptions, reminders |
| `db/database.ts` | `initDatabase()`, `runMigrations()`, `seedDefaultData()` |
| `db/sqlite-driver.ts` | `ISqliteDatabase` abstraction over `node:sqlite` / `better-sqlite3` |
| `db/repos/` | Repository pattern: AccountsRepo, CalendarsRepo, EventsRepo, SettingsRepo, SyncStateRepo, detachAccount |
| `sync/sync-worker.ts` | Poll loop; 20s interval while a window has focus, 10m otherwise; also refreshes due subscriptions |
| `sync/*-sync-engine.ts` | Google, Microsoft Graph, CalDAV two-way sync: events, reminders, guest lists, replies |
| `subscriptions/ics-subscription.ts` | Read-only calendars fed from an .ics / webcal link, refreshed every 6 h |
| `holidays/holiday-subscription.ts` | Generated holiday calendars; `refreshHolidayCalendars()` extends them at startup |
| `updater.ts` | Downloads new releases in the background and installs them on quit; follows `checkForUpdates` (off by default) |
| `ics/` | ICS file import (ical.js) and export (RFC 5545 writer) |
| `secure-store.ts` | `safeStorage` wrapper; fail-closed on Linux if keyring unavailable |
| `keyring.ts` | Waits for a locked Linux keyring to be opened, off the main thread, before anything reads a secret |
| `mini-window.ts` | Frameless 380×520 companion window; always-on-top toggle |
| `tray.ts` | System tray icon (the app icon), context menu via `setContextMenu` (Linux panels cannot pop one up), single-click toggle |
| `first-run.ts`, `launch-at-login.ts`, `setting-effects.ts` | First run and existing profiles; start at sign-in; settings main acts on |
| `opened-ics-files.ts`, `app-links.ts`, `restore-database.ts` | .ics files and `xrncal:` links opened with xrncal; restore from backup |
| `notifications/reminder-scheduler.ts` | Rings each occurrence's own reminders (or the Google calendar default it follows; the default reminders only fill in new events); keeps rung reminders for snooze / join until dismissed |

### `src/preload`

`index.ts` exposes `window.xrncal` via `contextBridge`. Sandbox + contextIsolation enabled. Renderer has no direct Node.js access.

**`window.xrncal` API namespaces:**

| Namespace | Methods |
|-----------|---------|
| `app` | `getVersion`, `getLocale`, `setLocale`, `getPlatform`, `pickBackgroundImage`, `backupDatabase`, `restoreDatabase`, `showLogFile`, `quit` |
| `settings` | `getAll`, `get`, `set` |
| `auth` | `connectGoogle`, `disconnectGoogle`, `connectMicrosoft`, `disconnectMicrosoft`, `connectCalDav`, `disconnectCalDav`, `listAccounts`, `detachAccount`, `providerStatus`, `oauthClient`, `saveOAuthClient`, `clearOAuthClient` |
| `sync` | `triggerNow`, `getStatus`, `onChanged` |
| `reminders` | `listActive`, `dismiss`, `snooze`, `onChanged` |
| `calendars` | `list`, `create`, `update`, `delete` |
| `events` | `queryRange`, `getById`, `create`, `update`, `delete`, `move`, `copy`, `updateScope`, `deleteScope`, `upsertException`, `materializeLunar`, `detachLunar`, `search`, `suggestTitles`, `suggestLocations`, `shareIcs`, `listConflicts`, `resolveConflict`, `respond`, `restore` |
| `ics` | `importIcs`, `exportIcs` (save dialog), `takeOpenedFiles`, `onFileOpened` |
| `links` | `take`, `onOpened` |
| `mini` | `openMain`, `openEvent`, `toggle`, `getUpcoming`, `setAlwaysOnTop` |
| `holidays` | `subscribe`, `unsubscribe` |
| `subscriptions` | `add`, `refresh` |

### `src/renderer` (React App)

Entry: `main.tsx` detects `#mini` URL hash to route to `MiniApp` (companion widget) vs `App` (main calendar).

**`App.tsx`** owns view routing and which dialog is open, and wires together hooks that each own
one concern:

- `SettingsProvider` (`context/SettingsContext.tsx`) reads the settings once at startup and writes
  one key at a time (`setSetting`), optimistically, reverting with a toast if the write fails.
  Settings, Appearance and the theme read it with `useSettings()`; the views still read
  `DisplayPreferences`, which App derives from it (`displayPreferencesOf`).
- `useCalendarData` - calendars, accounts, occurrences and conflicts for the query range, re-read on
  `sync.onChanged` (never mid-drag) and when the range moves; a later read always wins over an
  earlier one still in flight. `useQueryRange` gives that range (List view grows it as it scrolls).
- `useEventCommands` - save, delete, move, duplicate and drop, with the recurring-scope prompt;
  `useUndoStack` holds the inverse of each.
- `useKeyCommands` + `src/shared/keyboard-commands.ts` - the global keyboard. `commandForKey()` is
  a pure function from a key press and the app's state to a command (tested without a DOM);
  App's `runKeyCommand` carries it out.
- `useCalendarContextMenu`, `useIcsIntake` (opened, picked and dropped `.ics` files),
  `useAppLinks` (`xrncal:` links, followed once nothing is open over the calendar),
  `useZoneFollowing` (adds a time-zone move to Where you were), `useAutoHideHeader`,
  `useLastPointer` (which side the editor opens on).

What they do:
- The app is fully drivable without a mouse: a selection cursor over the on-screen occurrences
  (`↑`/`↓`, `Enter`, `Del`, `Shift`/`Alt`+arrows to move or resize), period navigation (`T`,
  `←`/`K`, `→`/`J`, `Ctrl+G` to go to a typed date), views (`1`–`5`, `D`/`W`/`M`/`Y`/`L`) and actions (`N`/`C`, `Ctrl+K`//,
  `Ctrl+B`, `Ctrl+P`, `R`, `,`, `?`/`F1`, `Esc`). Cursor maths lives in `src/shared/keyboard-nav.ts`; the
  ring is `.gc-event.is-key-selected`. After a reload the cursor is found again by occurrence id
  (`refindSelection`), during render rather than in an effect.
- An undo stack: every move, resize, copy, delete and save in the editor pushes its inverse, and
  `Ctrl+Z` runs the latest. A save is undone from the event as it was before it and right after
  (`savedWithUndo`, `events.undoSave`): only what it changed goes back. A delete is undone from a snapshot taken before it (`events.restore`), because a synced
  deletion is pushed within seconds and the row is gone after that.
- The event editor is mounted only while open, and anew for each opening (`key`): its form is
  worked out once from what it was opened on (`initialForm()`), so a sync that replaces the
  calendar list mid-edit leaves what was typed alone.
- A new event's title is read for when it is (`parseEntry()` in `src/shared/natural-entry.ts`):
  "Họp 3h chiều thứ 6", "Lunch tomorrow at 12:30", "Giỗ ông 12/8 âm lịch" fill the date, time
  and repeat fields as they are typed, and the words are left out of the title saved. A line under
  the title says what it read, with × to keep the title as typed. The form before the title changed
  it is kept and put back if the words are deleted; once a date or time is changed by hand, typing
  no longer overrides it. Only clear dates and times are taken: a bare number is never a time, a
  period word stays in the title unless it is next to a time or a day ("Ăn tối 7h"), and "Mai" with a
  capital is a name.
- `Ctrl+P` (or the menu) prints the week or month on screen, or saves it as a PDF: one A4
  landscape page, on paper colours whatever the theme. `PrintDialog` draws the page twice, scaled
  down as a preview and full size in `.gc-print-host` at the end of `<body>`, which is all
  `@media print` shows; main prints the sender's page (`print-ipc.ts`, `printToPDF` with the CSS
  page size). A week sheet puts all-day events and timed ones of a day or more in bars across the
  top (four lanes, then "+N more") and shows 08:00-18:00 widened to every event; a month sheet
  takes only the weeks the month touches and fits as many lines a cell as the row height allows.
  The page's millimetre sizes in `index.css` and `monthCellLines()` depend on each other.
- The event editor is keyboard-complete too: `Ctrl+Enter` saves, `Ctrl+⌫` deletes, `Enter` in the
  title saves outright, and `CustomSelect` / `DatePicker` / `TimePicker` each drive their portalled
  popover with a roving index (`src/renderer/src/lib/roving-index.ts`, `.gc-option-active`) because
  a portal at the end of `<body>` can never be tabbed into. Keyboard focus is `.gc-focus-ring`.
- A click on an empty slot or an event opens the editor, a side panel on the side away from it
  (`initialClientX`; App remembers where the last pointer went down and on which event; without
  one it opens on the right); a
  right-click opens the `ContextMenu`
  (Edit, Duplicate, Delete on an event; a new event or the day itself on a day). The right-click
  handler finds the event or day through the `data-occurrence-id` and `data-day` attributes the
  views put on their elements.
- The first-run `WelcomeDialog` (shown while `welcomeDone` is false), the `ImportIcsDialog`
  (files from Settings, a drop on the window, or the OS via `ics.takeOpenedFiles`), and `Ctrl+Q`.
- Theme background layer and the `SettingsPanel` drawer
- `ReminderStack`, the in-app half of reminders (Linux notifications cannot carry buttons)

**Views:** All five calendar layouts are custom React components with no third-party calendar shell.

**DnD:** `use-event-dnd.ts` + `drop-target.ts` implement pointer-based drag.
Drops snap to the `dragSnapMinutes` setting (15 / 30 / 60), which is passed in
rather than read from context - `useEventDnD` is called from App's own body,
above the provider App renders. `resolveDropRange` makes the one decision a drop
has to make: the all-day lane makes an occurrence all-day, the hourly grid makes
it timed at the cursor for an hour, a plain day cell keeps its time and changes
the date, and anything else shifts by the drag delta with its span intact. The
start is always snapped onto the grid afterwards, because the delta is measured
from the dragged slice and would otherwise carry the event's own odd minutes
through. A timed occurrence that stays timed is the only ambiguous drop, so it is the only
one that stops to ask: `DropActionPopover` offers Move / Copy (and, for a series,
Copy this one / Copy whole series). Crossing the lanes is a conversion the gesture
already performed, and an all-day event landing on another day is an unambiguous
move, so both go straight through. Alt-drag copies outright. Every copy except
"whole series" is bare - title, calendar and length only.

Edge resize (`use-event-resize.ts`) is **vertical only** - north and south change
the time on the same snap grid. East/west used to stretch an event across whole
days; it was easy to catch while aiming to drag a block, turned one-hour events
into 25-hour ones, and was removed. Multi-day timed occurrences are still split
for display in `timed-event-segments.ts`.

### `src/shared`

TypeScript contracts shared between main and renderer via `@shared/*` path alias. Contains no runtime DOM or Node.js dependencies.

Key types: `CalendarEvent`, `ExpandedOccurrence`, `Calendar`, `CalendarAccount`, `EventReminder`, `Attendee`, `ActiveReminder`, `XrncalAPI`, `IPC_CHANNELS`.

---

## Database Schema (38 migrations)

Applied by `runMigrations()` from the inline constants in `src/main/db/database.ts`, each in one
transaction with the row recording it; the files in `src/main/db/migrations/` are reference copies.

| # | What it added or fixed |
|---|---|
| 001 | `accounts`, `calendars`, `events`, `event_exceptions`, `sync_state`, `settings` |
| 002 | `attendees` rows and the `events_fts` FTS5 index (kept by triggers) |
| 003 / 005 | Local `tasks`, later dropped |
| 004 | `lunar_rule` and `lunar_source_event_id` for lunar anniversaries |
| 006 | `has_conflict` for 412s awaiting the user |
| 007 | Push tracking on `event_exceptions` (`dirty`, `etag`, `provider_instance_id`) |
| 008 | `sync_state` rebuilt keyed on `calendar_id` |
| 009 | UNIQUE index on `(master_event_id, original_start_utc)` |
| 010 / 011 | All-day end repair; per-occurrence `all_day` |
| 012 | `color_is_custom`: a picked colour survives sync |
| 013 | `moved_from_calendar_id` for provider-side moves |
| 014 | `provider_event_id`: the local `id` never changes |
| 015 | `events.reminders`, `calendars.default_reminders` (JSON; NULL = none of its own: a Google calendar's default, else none) |
| 016 | `attendees.is_self`, `events.rsvp_pending`, `events.attendees_synced` |
| 017 | `calendars.subscription_url`, `subscription_refreshed_at` |
| 018 | `reminder_log` (reminders that rang survive a restart), `attendees.role` (optional guests, rooms) |
| 019 | `events_fts` rebuilt as an external-content index by rowid: 002's contentless one never matched and scanned itself on every update |
| 020 | `event_sources`: the CalDAV server's copy of each event, so an edit here keeps what other clients stored (`merge-ics.ts`) |
| 021 | `reminder_state`: reminder cards on screen and snoozes survive a restart |
| 022 | Moved occurrences of all-day series pulled before their own `all_day` was read: set to timed |
| 023 | `keep_mine`: a conflict resolved as "keep mine" overwrites the provider's event, without If-Match |
| 024 | Moves to another account's calendar, made before they were refused, become new events there |
| 025 | `recurrence_id`: a CalDAV invitation to single dates of someone else's series, kept as events |
| 026 | Meeting links that came back from CalDAV escaped as text (`\,` `\;`) unescaped, and pushed again |
| 027 | Google calendars listed in full once more, so stored series get their EXDATE and RDATE lines |
| 028 | `create_id`: the id a new event's create went out with, so a lost answer makes no second event |
| 029 | `calendars.holiday_type`: a holiday subscription is found by its type, not by its name |
| 030 | The seeded local calendar dropped where it is hidden and empty and an account calendar can be the default |
| 031 | The Vietnamese holidays emptied, so the start-up refresh writes them again with the lost dates |
| 032 | Profiles still on the old default reminders moved to 15 minutes, and 12 hours before an all-day event |
| 033 | `calendar_color_push`: a CalDAV calendar's colour picked here, waiting to be written to the server |
| 034 | CalDAV calendars and feeds read again once, for times in a zone that came without rules |
| 035 | `series_end_cleanup`: series whose changed dates past their end come off the CalDAV server at the next sync |
| 036 | `events.alarm`, `event_exceptions.alarm`: the alarm the phone rings (JSON, `none`, or NULL while not read; on an exception, NULL is the series') |
| 037 | Indexes for reading a range: single events by their end, series by being series |
| 038 | `reminder_dismissals`: reminders dismissed here or on the phone; `reminder_state.due_at` |

## Test Coverage

Tests live in `tests/`, one file per module or behaviour - `ls tests` is the index. The ones
added with reminders, invitation replies, subscriptions and undo:

```
tests/
├── reminders.test.ts              # Reminder lists: defaults, due times, wording, provider merge
├── reminder-sync.test.ts          # Reminders through the Google, Graph and iCalendar mappings
├── reminder-scheduler.test.ts     # What rings when; snooze, dismiss, all-day, notification click
├── shared-dismissals.test.ts      # Dismissed on the phone, gone here; a slow or absent server delays nothing
├── invite-replies.test.ts         # Guest lists from each provider, replies, and no blind pushes
├── graph-pull.test.ts             # Microsoft: etag skip, prune on full listing, incremental filter
├── ics-subscription.test.ts       # Feeds: webcal, stable ids, unchanged-feed skip, due refresh
├── holiday-refresh.test.ts        # Holiday calendars extended as the years pass
├── undo-restore.test.ts           # Bringing a deleted event back, before and after its push
└── undo-save.test.ts              # Taking back a save: one event, one date, the rest of a series, all of it
```

**Total: about 1,700 unit tests across 190 files, all passing**, plus 41 Playwright tests in `e2e/` that
drive the built app and 43 in `tests/integration/` that sync with a real Radicale server
(`docs/deployment-guide.md`, "Running Tests").

Main-process tests run in plain Node; the `electron` module is aliased to
`tests/stubs/electron.ts` in `vitest.config.ts` so they do not need the Electron
binary. Renderer-touching tests (`drop-target`, `resize-math`, `ui-components` and the others
listed in `tsconfig.web.json`'s `include`) are typechecked there; all others under
`tsconfig.node.json`.

---

## Key Dependencies

| Package | Role |
|---------|------|
| `electron` 44 | Cross-platform desktop shell |
| `electron-vite` | Build + dev server |
| `react` 19 | Renderer UI |
| `tailwindcss` 4 | Styling |
| `luxon` | Date/time + timezone handling |
| `rrule` | RFC 5545 recurrence expansion |
| `ical.js` | ICS import/export |
| `i18next` / `react-i18next` | vi/en internationalization |
| `lucide-react` | Icon set |
| `electron-updater` | In-app updates from GitHub releases |
| `electron-builder` | Windows NSIS / Linux AppImage packaging and release upload |
| `vitest` | Unit test runner |
