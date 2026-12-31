<p align="center">
  <img src="docs/assets/mark.svg" width="72" height="72" alt="xrncal">
</p>

<h1 align="center">xrncal</h1>

<p align="center">
  <strong>A local-first desktop calendar for Windows and Linux.</strong><br>
  Google, Microsoft 365 and CalDAV in one window — with <em>Vietnamese lunar dates</em> and <em>lunar-year anniversaries</em>.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-1.11.0-5865F2?style=flat-square" alt="Version 1.11.0">
  <img src="https://img.shields.io/badge/Windows-10%2F11-1A73E8?style=flat-square" alt="Windows">
  <img src="https://img.shields.io/badge/Linux-AppImage-34C77B?style=flat-square" alt="Linux">
  <img src="https://img.shields.io/badge/Electron-44-47848F?style=flat-square" alt="Electron">
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square" alt="React">
  <img src="https://img.shields.io/badge/TypeScript-6-3178C6?style=flat-square" alt="TypeScript">
  <img src="https://img.shields.io/badge/license-MIT-6C757D?style=flat-square" alt="MIT">
</p>

<p align="center">
  <img src="docs/assets/screenshots/month-dark.png" alt="xrncal month view in the dark theme: lunar day numbers in every cell, ISO week numbers, a Vietnamese holiday, and in the sidebar three calendar sets and calendars from this computer, a Google account and a Nextcloud server" width="880">
</p>

<p align="center">
  <strong>English</strong> · <a href="README.vi.md">Tiếng Việt</a>
</p>

<p align="center">
  <a href="#why-not-just-use-your-existing-calendar">Why this?</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#install">Install</a> ·
  <a href="#features">Features</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#development">Development</a>
</p>

---

## Why not just use your existing calendar

Most calendar apps are **a client for one service**, or **a web tab in a wrapper**. xrncal works the other way round: your data lives in SQLite on your machine, and providers are just somewhere to push it to and pull it from.

### 1. The lunar calendar is a first-class citizen, not a plugin

This is the reason the app exists.

- Lunar day labels appear in **every view** — month cells, week and day headers, list groups, the year grid. Mùng 1 and rằm are marked, each with its own colour and shape, and Tết is named.
- **Giỗ / anniversaries that repeat by the lunar year** are a real event type. You declare *"the 12th day of the 8th lunar month"* and the app resolves the Gregorian date for **each year**, handling leap months and short 29-day months.
- Google Calendar, Outlook and Apple Calendar have no lunar recurrence rule at all. There, the only option is to look each year up and create it by hand — miss one and the whole series drifts.
- Those anniversaries are **materialised** into an ordinary event in a synced calendar, so your phone and your colleagues still see them even though they don't run xrncal.
- A new anniversary **reminds you the day before** - enough notice to buy the offerings - and the reminder syncs to your phone with it.

### 2. Offline is the default, not a degraded mode

SQLite is the **source of truth for the UI**. With no network you can still browse, create, edit and delete; changes are marked `dirty = 1` and pushed when you are back online. There is no "cannot connect" screen.

### 3. Three providers, one window, no favourites

Google Calendar, Microsoft 365 / Outlook.com and CalDAV (iCloud, Nextcloud, Synology, Fastmail, Radicale, any other server) sync **side by side**, each engine with its own `.catch` — one broken provider cannot block or cancel the other two.

### 4. Conflicts are surfaced, not silently overwritten

Every update and delete carries an `If-Match` precondition. A `412` means the server-side copy has moved on: that row is flagged as conflicted, **taken out of the push queue**, and shown to you to resolve — instead of retrying and re-failing forever, or quietly overwriting somebody else's change. A `412` on a CalDAV copy that already says what is being sent (the answer to an earlier push was lost) is taken as sent, not as a conflict.

### 5. Tokens live in the OS secret store, and fail closed

OAuth tokens and CalDAV passwords are encrypted with Electron `safeStorage`. On a Linux box with no keyring available, the app **refuses to persist them** and says so plainly — there is no plaintext fallback. No telemetry, no xrncal account, no server in the middle.

### 6. Hand-built views with real direct manipulation

All five views are React components written for this app, with no third-party calendar library: drag and drop, edge resize, drag-select a time range, and a snap step (15 / 30 / 60 minutes) you set in Settings. Dropping onto another calendar asks *move or copy* — and only asks when the drop is genuinely ambiguous.

|  | A typical calendar app | xrncal |
| --- | --- | --- |
| Lunar dates | Absent, or a secondary label | In every view, plus lunar-year recurrence |
| Your data | On the provider's servers | SQLite on your machine |
| Offline | Mostly read-only | Full read, write, edit, delete |
| Multiple accounts | One app or tab per service | Google + Graph + CalDAV together |
| Sync conflicts | Usually a silent last-write-wins | `If-Match` → 412 flagged → you decide |
| Read-only calendars | Blocked in the UI | Blocked in the repo layer, unbypassable |

### Modelled on One Calendar

The way xrncal looks and behaves follows One Calendar (Code Spark), which has no Linux app and no Vietnamese lunar calendar. [`docs/urd.md`](docs/urd.md) holds the scope.

- **The same:** a click on an empty slot opens the full editor, not a title-only popover; a drop asks *Move*, *Copy* or *Cancel*; the sidebar lists each account with its calendars underneath; *Add account* walks from the account type to its calendars.
- **On the phone:** [xrncal-android](https://github.com/Xernnn/xrncal-android), a separate app on the same CalDAV account.
- **Its own:** lunar dates and lunar-year anniversaries, a Linux build, dates typed into the title in Vietnamese or English, a conflict screen, and a database file you can back up and restore yourself. Nothing is behind a paid tier.
- **Left out on purpose:** macOS, live tiles and lock-screen entries, desktop widgets, a map in the app, Facebook events, a task list, and Exchange on-premises (Microsoft accounts go through Graph only).

---

## Screenshots

<table>
<tr>
<td width="50%" valign="top">
<img src="docs/assets/screenshots/week-light.png" alt="Week view in the light theme with a second time zone beside the hours">
<p align="center"><sub><strong>Week</strong> — light theme, a second time zone beside the hours, the current-time line</sub></p>
</td>
<td width="50%" valign="top">
<img src="docs/assets/screenshots/year.png" alt="Year view with twelve months on one page">
<p align="center"><sub><strong>Year</strong> — twelve months on one page, each day tinted by its events, lunar dates under the numbers</sub></p>
</td>
</tr>
<tr>
<td width="50%" valign="top">
<img src="docs/assets/screenshots/event-editor.png" alt="Event editor docked beside the week">
<p align="center"><sub><strong>Editor</strong> — docked beside the grid: calendar, colour, time zone, reminders, place, meeting link, guests</sub></p>
</td>
<td width="50%" valign="top">
<img src="docs/assets/screenshots/lunar-entry.png" alt="A new event whose title names a lunar date, made into a yearly lunar anniversary">
<p align="center"><sub><strong>Typed dates</strong> — "Giỗ bà ngoại 3/2 âm lịch" becomes a lunar-year anniversary with next dates and a reminder the day before</sub></p>
</td>
</tr>
<tr>
<td width="50%" valign="top">
<img src="docs/assets/screenshots/list.png" alt="List view with the interface in Vietnamese">
<p align="center"><sub><strong>List</strong> — the interface in Vietnamese; each day with its lunar date and event count</sub></p>
</td>
<td width="50%" valign="top">
<img src="docs/assets/screenshots/search.png" alt="Search palette over the month view">
<p align="center"><sub><strong>Search</strong> — opens with <code>/</code> or <code>Ctrl+K</code>; accents optional, so "gio" finds "Giỗ"</sub></p>
</td>
</tr>
<tr>
<td width="50%" valign="top">
<img src="docs/assets/screenshots/add-account.png" alt="Add account dialog listing Google, Microsoft, iCloud, CalDAV, a link, public holidays and this computer">
<p align="center"><sub><strong>Add account</strong> — in a build from source, Google and Microsoft first ask for your own sign-in details</sub></p>
</td>
<td width="50%" valign="top" align="center">
<img src="docs/assets/screenshots/mini.png" alt="The mini window listing today's and tomorrow's events" width="300">
<p align="center"><sub><strong>Mini window</strong> — from the tray, can stay on top</sub></p>
</td>
</tr>
</table>

<sub>Made-up accounts and events, captured from the 1.11.0 code.</sub>

---

## Install

No release has been published yet: version 1.11.0 is in `package.json`, and the release workflow is ready. Until a release is out, [build it yourself](#build-it-yourself).

A release will be at **[Releases](https://github.com/Xernnn/xrncal-desktop/releases/latest)**, with:

- **Windows 10/11:** `xrncal Setup <version>.exe`. Until the installer is code-signed, SmartScreen asks first: *More info → Run anyway*.
- **Linux:** `xrncal-<version>.AppImage`. Make it executable (`chmod +x`, or *Properties → Allow executing*) and open it.

The first launch walks you through three steps: language, a few basics (lunar dates, holidays, starting with the computer), and the calendars to bring in. Installed copies can update themselves from new releases once *Settings → General → Check for updates* is turned on; it is off until then.

### Build it yourself

You need **Node.js 23.4+** (24 recommended - the tests use its built-in `node:sqlite`) and Git.

```bash
git clone https://github.com/Xernnn/xrncal-desktop.git
cd xrncal-desktop
npm install
```

#### Linux — install it as a real app in your menu

```bash
npm run app:install
```

This builds the AppImage, puts it at `~/Applications/xrncal.AppImage`, writes a launcher to `~/.local/share/applications/xrncal.desktop` and refreshes the menu. Look for "xrncal" in your app list. Re-run the same command to update: it overwrites the same paths, and it writes by `rename`, so it **cannot corrupt a running app** (an open window keeps the build it started on until you quit and reopen it).

The launcher runs the app from an unpacked copy in `~/.cache/xrncal` rather than from the AppImage's own mount, which can vanish under a running app. The unpacked copies of older builds that nothing is using go at a reinstall, and a minute after the new build starts.

On a Wayland desktop xrncal runs as a native Wayland window, so other programs cannot read its windows or what you type into them, as any X11 program can under XWayland. Wayland lets no window keep itself on top or choose where it opens, so the tray's mini window, titled `xrncal Mini`, needs a rule from the compositor. On Hyprland (Lua config):

```lua
hl.window_rule({
  match = { class = "^xrncal$", title = "^xrncal Mini$" },
  float = true,
  pin = true,
  move = { "(monitor_w-window_w-24)", "(monitor_h*0.04)" },
})
```

`XRNCAL_X11=1 npm run app:install` runs it under XWayland (`--ozone-platform=x11`) instead, where the mini window places itself and stays on top with no rule.

If you would rather hold the AppImage yourself:

```bash
npm run pack:linux     # -> dist/*.AppImage
chmod +x dist/xrncal-*.AppImage
./dist/xrncal-*.AppImage
```

#### Windows

```bash
npm run pack:win       # -> dist/  (NSIS installer, x64)
```

Run the `.exe` in `dist/` to install. There is no macOS build.

#### Run it straight from source

```bash
npm run dev            # electron-vite, renderer hot reload
```

### Connecting accounts

CalDAV (Nextcloud, Synology, Fastmail, …) and iCloud need only an address and your credentials (an app-specific password for iCloud). A plain `http://` server is accepted only on this computer, a private network, a tailnet or a local name; one on the open internet is refused, so the password is never sent in clear.

**Google and Microsoft** sign in from the browser, using an OAuth client: sign-in details that identify the app to them. A build that carries one signs in with no setup. In a copy without one, **Add account → Google or Microsoft** walks you through making your own, step by step, and takes the details right there: nothing to edit, no restart. They are stored encrypted by your system's keyring, the same as your account tokens, and the secret is never shown again.

Developers can set the same thing outside the app: copy [`.env.example`](.env.example) to `.env` and fill in:

```ini
GOOGLE_OAUTH_CLIENT_ID=
GOOGLE_OAUTH_CLIENT_SECRET=
MICROSOFT_CLIENT_ID=
MICROSOFT_CLIENT_SECRET=
```

For a packaged build of your own, put the same lines in `xrncal.env` inside the data directory (below). Everything else - local calendars, CalDAV, iCloud, subscriptions - works without them. Registering OAuth clients, and the secrets the release workflow builds with: [`docs/deployment-guide.md`](docs/deployment-guide.md).

### Where your data lives

| OS | Path |
| --- | --- |
| Linux | `~/.config/xrncal/xrncal.sqlite` |
| Windows | `%APPDATA%\xrncal\xrncal.sqlite` |

xrncal also copies it once a week into a `backups` folder next to it, keeping the last four (**Settings → General → Back up automatically**). Back it up yourself at any time from **Settings → Back up database**, which writes a plain `.sqlite` file any SQLite tool can open, and bring one back with **Settings → Restore from backup**, which opens in the automatic backups (what is there now is saved there first). Backups are readable by your user only. A database that a newer xrncal has used is not opened by an older one, and a database that will not open is explained before the app quits.

If something goes wrong, **Settings → Show log file** opens the folder with `xrncal.log`: startup, sync failures and recoveries, backups and update errors. It never holds event text or passwords.

> Upgrading from the old **Gone Calendar** build: the first launch of xrncal copies your data across automatically. The old profile is left exactly where it was.

---

## Features

<table>
<tr>
<td width="50%" valign="top">

**Calendar**
- Five views: Day, Week, Month, Year, List — each shows one period per page; Year fits all twelve months on screen, tints each day with its events' colours and moves a year at a time
- Week can also be a work week (Monday to Friday) or 4 or 3 days from the date shown, picked in the view menu and kept
- Click an empty slot or an event for the full editor, or Create in the header; right-click an event to edit, duplicate or delete it, or a day to start an event there
- A sideways two-finger swipe pulls Day, Week or Month along under your fingers, the next one beside it, and the arrows, keys and Today slide the same way
- Drag and drop, edge resize, drag-select a range
- Snap step of 15 / 30 / 60 minutes, and a separate step for the editor's time lists
- A new event is as long as you set it to be (15 minutes to 2 hours) when you click a slot, right-click or press Create; a dragged range keeps its own length
- An emoji in front of a title from a button in the editor ("🍴 Lunch"), with the ones you pick most kept at the top
- Type the when into the title: "Lunch tomorrow at 12:30", "Họp 3h chiều thứ 6", "Standup every monday 9:15" fill the date, time and repeat, and the title is saved without them; × keeps the title as typed
- Event templates: save an event (title, length, time, calendar, colour, place, reminders) with the bookmark in the editor, then start one from the arrow beside Create or by typing its name in a new event's title (the length is counted on the clock, so a 22:00, 8-hour template ends at 06:00 on the night the clocks change, as on the phone). With a CalDAV account they are shared: the phone app has the same list, saved and deleted on either
- Monthly repeats on a weekday: "Monthly on the fourth Friday", and "on the last Friday" when the start is in the month's last week
- Recurring edits: this one / this and future / all; one date of a series, or the rest of it, can move to another calendar
- An event's place opens on a map in the browser, from the button beside it
- Web, mail and phone addresses in an event's notes open from rows under the field, each showing where it really goes
- Deleting shows an Undo button instead of asking first, and `Ctrl+Z` undoes a move, resize, copy, delete or a save in the editor
- Go to any date: `Ctrl+G` or a click on the month's name, then "15/3/2024", "march 2023", "next friday" or "tết 2024"
- Print the week or month, or save it as a PDF: one A4 page, with the lunar dates
- Multi-day and all-day events (Day and Week show up to ten rows of them in full, then scroll), ISO week numbers; weeks start on Monday, Sunday or Saturday
- A second timezone beside the hours, for cross-border schedules
- Calendar sets: name the calendars shown now (Work, Family, All) in the sidebar, then switch with a click or `Alt+1`…`Alt+9`; hidden calendars still ring their reminders

</td>
<td width="50%" valign="top">

**Vietnam & languages**
- Lunar dates in every view; mùng 1, rằm and Tết marked
- Anniversaries recurring by lunar year, leap months handled, with a reminder the day before - or just type "Giỗ ông 12/8 âm lịch"
- Vietnamese and international holiday calendars, one click, extended by themselves as the years pass
- Interface in Vietnamese and English - a new install follows your computer's language, clock and first day of the week

</td>
</tr>
<tr>
<td width="50%" valign="top">

**Sync**
- Google Calendar (OAuth loopback + PKCE)
- Microsoft 365 / Outlook.com (Graph), including occurrences moved, edited or cancelled in Outlook
- CalDAV: iCloud, Nextcloud, Synology, Fastmail, generic; one account per user per server
- Single-occurrence edits push correctly too
- Reminders and guest lists sync both ways, and so do CalDAV calendars' colours
- Reply Yes / Maybe / No to invitations
- Subscribe to any `.ics` / `webcal://` link, refreshed every six hours and on Sync now
- Adaptive polling: every 20 s while a window has focus, every 10 min otherwise
- A resolution screen for 412 conflicts
- CalDAV edits keep what other apps stored on the event
- A new event whose create answer is lost is made once, not twice
- Each account says why its last sync failed (sign-in refused, server not found, keyring locked, …)
- A CalDAV calendar deleted on the server goes here too, unless it holds changes not yet sent

</td>
<td width="50%" valign="top">

**Workspace**
- Keeps running in the tray when the window is closed, and can start when you sign in, so reminders always ring (Ctrl+Q quits)
- Always-on-top mini window from the tray; a click on an event in it opens that event
- Reminders per event (all-day ones too), from every calendar whether shown or hidden, with a Join button and a one-click snooze by the length set in Settings (5 min to an hour, 10 as on the phone); the arrow beside it has the other lengths, and "until the event starts"; snoozes and the cards on screen survive a restart. With a CalDAV account, a reminder dismissed here is gone from the phone app too, and the other way round; the event's later reminders still ring
- An alarm on an event in a CalDAV calendar, which rings until it is stopped, on the phone (through xrncal for Android), a watch or both; one date of a series can have its own
- Light / dark / system theme, an accent colour, and a wallpaper (four ship with the app, or your own picture) with blur and darkness
- Search that ignores accents ("hop" finds "họp"), title suggestions from your own history
- The Location field offers the places you have used before as you type, accents optional ("ca phe" finds "Cà phê")
- Each event can keep its own time zone and colour, kept when it syncs over CalDAV or is exported; events saved without one (as Google's export writes them) open in the zone you were in on their date
- `.ics` import (Settings, drag a file onto the window, or *Open with xrncal*) and export per calendar; database backup and restore
- `xrncal://event/<uid>?at=<its start>` and `xrncal://day/2026-12-16` links, for a launcher or another app's search to open
- Detach a provider and keep every event it brought
- Dialogs keep the keyboard inside them and announce themselves to screen readers

</td>
</tr>
</table>

### Keyboard shortcuts

The whole app is reachable without a mouse. `↑` `↓` walk a cursor through the
events on screen; everything else acts on whichever one it is sitting on.

| Key | Action |
| --- | --- |
| `T` | Jump to today |
| `Ctrl+G` | Go to a date (also a click on the period's name) |
| `←` `K` · `→` `J` | Previous · next period (also `PgUp` / `PgDn`) |
| `1` `2` `3` `4` `5` | Day · Week · Month · Year · List (also `D` `W` `M` `Y` `L`) |
| `Alt+1` … `Alt+9` | Show a calendar set |
| `↑` `↓` | Previous · next event |
| `Enter` | Open the selected event (or create one) |
| `Del` `⌫` | Delete the selected event |
| `Shift+↑` `Shift+↓` | Move it earlier · later by one snap step |
| `Shift+←` `Shift+→` | Move it a day back · forward |
| `Alt+↑` `Alt+↓` | Shorten · lengthen its end |
| `Ctrl+Z` | Undo the last move, resize, copy, save or delete |
| `N` or `C` | New event |
| `Ctrl+K` or `/` | Search |
| `Ctrl+B` | Show or hide the sidebar |
| `Ctrl+P` | Print or save as PDF |
| `R` | Sync now |
| `,` | Settings |
| `?` or `F1` | Shortcut reference |
| `Esc` | Close the dialog, or clear the selection |
| `Ctrl+Q` | Quit (closing the window keeps xrncal in the tray) |

In the event editor, `Tab` walks the fields and every picker opens onto the
keyboard: `↑` `↓` move through a list, `Enter` takes the highlighted entry, and
a date grid also takes `←` `→` for days, `PgUp` `PgDn` for months (with `Shift`,
years) and `T` for today.

| Key | Action |
| --- | --- |
| `Enter` | Save, straight from the title field |
| `Ctrl+Enter` | Save / create from anywhere in the form |
| `Ctrl+⌫` `Ctrl+Del` | Delete the event being edited (in a text field they delete a word, as anywhere else) |
| `Esc` | Close the picker you are in, else the editor |

---

## Architecture

```mermaid
flowchart LR
  subgraph renderer [Renderer · sandboxed]
    UI[5 views · Editor · DnD]
  end
  subgraph preload [Preload]
    Bridge["window.xrncal"]
  end
  subgraph main [Main process]
    DB[(SQLite · WAL)]
    Sync[Google · Graph · CalDAV]
    OS[Tray · Mini · Notifications]
  end
  UI -->|"contextBridge"| Bridge
  Bridge -->|"ipcMain"| main
  Sync --- DB
  OS --- DB
```

| Layer | Directory | Responsibility |
| --- | --- | --- |
| Renderer | `src/renderer` | React 19, five views, editor, i18n, theming, the mini window (`#mini`) |
| Preload | `src/preload` | Typed `window.xrncal`, sandbox on |
| Main | `src/main` | SQLite and its 38 migrations, OAuth, sync, tray, notifications, backups, updates |
| Shared | `src/shared` | `CalendarEvent`, `XrncalAPI`, lunar calendar, holidays, recurrence, title parsing |

The renderer **never** imports `src/main`; IPC is the only bridge, and every channel is declared in one place, `src/shared/ipc-contract.ts`. Requests are answered only when they come from the app's own page. Read-only calendars (holiday subscriptions, `.ics` feeds) are rejected in the repo layer rather than the UI, so no code path can write to them. Packaged builds turn off Electron's run-as-Node, `NODE_OPTIONS` and inspector switches, and refuse to start with a debugging port.

---

## Development

```bash
npm run dev            # run the app with renderer hot reload
npm run typecheck      # tsc for main + renderer (run before committing)
npm run lint           # ESLint 10 flat config, no warnings allowed
npm run test           # Vitest — runs in Node, no Electron binary needed
npm run test:e2e       # build, then Playwright drives the real app (needs a display)
npm run test:caldav    # CalDAV sync against a real Radicale (pip install radicale)
npm run build          # production bundle -> out/
```

Run a single test file: `npx vitest run tests/expand-occurrences.test.ts`, or one test with `-t "<name>"`. `test:caldav` starts its own Radicale on a spare port; point `XRNCAL_RADICALE` at the `radicale` executable if it is not on your `PATH` (a virtualenv's, say). CI runs lint + typecheck + test + build on every push and pull request, drives the built app with Playwright under `xvfb-run`, and syncs with a real Radicale server.

Releases: bump `version` in `package.json`, commit, then push a `v<version>` tag. `.github/workflows/release.yml` builds the Windows installer and the Linux AppImage into a draft GitHub release; nothing reaches users until that draft is published.

`site/` is the project's homepage and privacy policy, which Google's OAuth consent screen asks for. `.github/workflows/pages.yml` publishes it to [GitHub Pages](https://xernnn.github.io/xrncal-desktop/) when it changes on `main`.

| Document | Contents |
| --- | --- |
| [Architecture](docs/system-architecture.md) | Processes, IPC, data flow |
| [Codebase](docs/codebase-summary.md) | Directory map and schema |
| [Standards](docs/code-standards.md) | Naming, conventions, security rules |
| [Design](docs/design-guidelines.md) | Colour tokens, chrome, motion |
| [Deploy](docs/deployment-guide.md) | Building, packaging, OAuth registration |
| [URD](docs/urd.md) · [PDR](docs/project-overview-pdr.md) · [Roadmap](docs/project-roadmap.md) | Scope and product decisions |

---

## Licence

[MIT](LICENSE) © Xernnn.

Uses `ical.js` (MPL-2.0) and `rrule` (BSD-3-Clause); everything else is MIT or ISC. No viral copyleft dependencies. The app and the website use [MiSans](https://hyperos.mi.com/font) by Xiaomi, free for commercial use and embedded under its terms; the font ships with them, so none is fetched from anywhere.

---

<p align="center">
  <sub>Electron · React · TypeScript · Tailwind · SQLite · Windows &amp; Linux</sub>
</p>
