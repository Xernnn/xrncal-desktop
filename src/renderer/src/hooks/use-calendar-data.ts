import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Calendar, CalendarAccount, ExpandedOccurrence, SyncConflict } from '@shared/event-model'
import { withCalendarColors } from '@shared/event-colors'
import { showFriendlyError, toast } from '../components/ui'

export interface CalendarData {
  calendars: Calendar[]
  accounts: CalendarAccount[]
  /** What the visible calendars have in the range, each with its colour resolved. */
  occurrences: ExpandedOccurrence[]
  /** What was read for a page beside the one shown; none while it has not been. */
  occurrencesIn: (range: TimeRange) => ExpandedOccurrence[]
  conflicts: SyncConflict[]
  /** Read everything again. Later calls win over earlier ones still in flight. */
  reload: () => Promise<void>
  toggleCalendarVisibility: (cal: Calendar) => Promise<void>
  /** Several visibility changes at once ("show only this"), then one reload. */
  setCalendarsVisibility: (changes: { id: string; isVisible: boolean }[]) => Promise<void>
  changeCalendarColor: (cal: Calendar, color: string) => Promise<void>
  resolveConflict: (eventId: string, resolution: 'keepMine' | 'keepTheirs') => Promise<void>
}

/** What one read found; a part that could not be read is left out, and what
 *  is on screen for it stays. */
export interface CalendarDataRead {
  calendars?: Calendar[]
  accounts?: CalendarAccount[]
  occurrences?: ExpandedOccurrence[]
  conflicts?: SyncConflict[]
  /** The calendars or their events could not be read. */
  failed?: boolean
}

/** The occurrences the visible ones of `calendars` have in a span, each with its colour resolved. */
export async function readVisibleOccurrences(
  calendars: Calendar[],
  startUtc: string,
  endUtc: string
): Promise<ExpandedOccurrence[]> {
  const api = window.xrncal?.events
  const visible = calendars.filter((c) => c.isVisible).map((c) => c.id)
  if (!api || visible.length === 0) return []
  return withCalendarColors(await api.queryRange(visible, startUtc, endUtc), calendars)
}

export async function readCalendarData(startUtc: string, endUtc: string): Promise<CalendarDataRead> {
  const api = window.xrncal
  const found: CalendarDataRead = {}
  if (!api?.calendars || !api.events) return found

  try {
    const [cals, accs] = await Promise.all([
      api.calendars.list(),
      api.auth?.listAccounts() ?? Promise.resolve([] as CalendarAccount[])
    ])
    found.calendars = cals
    found.accounts = accs
    found.occurrences = await readVisibleOccurrences(cals, startUtc, endUtc)
  } catch {
    // Keep the events already on screen - if they are this range's (see reload).
    found.failed = true
  }

  if (api.events.listConflicts) {
    try {
      found.conflicts = await api.events.listConflicts()
    } catch {
      // Keep the last known conflicts; the next refresh tries again.
    }
  }
  return found
}

/**
 * The occurrences to show after a read: those read, else - the read failed -
 * the ones on screen while they are of the range asked for, or none. Paging
 * after a failed read used to leave last week's events drawn on this week.
 */
export function occurrencesAfterRead(
  found: CalendarDataRead,
  shown: { occurrences: ExpandedOccurrence[]; rangeKey: string },
  rangeKey: string
): ExpandedOccurrence[] {
  if (found.occurrences) return found.occurrences
  return shown.rangeKey === rangeKey ? shown.occurrences : []
}

export interface TimeRange {
  startUtc: string
  endUtc: string
}

export const rangeKeyOf = (range: TimeRange): string => `${range.startUtc}/${range.endUtc}`

/** `next`, or `shown` itself when it says the same: a page turned or a sync
 *  that changed nothing then re-renders nothing. */
export function keepIfSame<T>(shown: T, next: T): T {
  return JSON.stringify(shown) === JSON.stringify(next) ? shown : next
}

/** How long after a page is read its neighbours are: past the slide that brought it in. */
const READ_AHEAD_MS = 350

const NO_OCCURRENCES: ExpandedOccurrence[] = []
type Pages = ReadonlyMap<string, ExpandedOccurrence[]>
const NO_NEIGHBOURS: readonly TimeRange[] = []

/**
 * The calendars, accounts and occurrences on screen, kept current: read when
 * the range moves and whenever a sync changes rows. `enabled` holds the first
 * read back until the settings are in, which decide the range.
 *
 * `neighbours` are the pages beside this one, read ahead so that a page turned
 * has its events on it from the first frame; `occurrencesIn` gives them. A page
 * read ahead is still read again once it is the one shown.
 */
export function useCalendarData(
  range: TimeRange,
  enabled: boolean,
  neighbours: readonly TimeRange[] = NO_NEIGHBOURS
): CalendarData {
  const { t } = useTranslation()
  const [calendars, setCalendars] = useState<Calendar[]>([])
  const [accounts, setAccounts] = useState<CalendarAccount[]>([])
  const [pages, setPages] = useState<Pages>(() => new Map())
  const [conflicts, setConflicts] = useState<SyncConflict[]>([])
  // Paging quickly starts reads that can finish out of order; only the latest
  // may write, or last week's events could land on this week.
  const latestRead = useRef(0)
  const rangeKey = rangeKeyOf(range)

  // Until a page never seen before is read, what was on screen stays: a view
  // changed for one inside the same dates does not blink.
  const here = pages.get(rangeKey)
  const [shown, setShown] = useState<{ occurrences: ExpandedOccurrence[]; rangeKey: string }>({ occurrences: [], rangeKey: '' })
  if (here && (shown.occurrences !== here || shown.rangeKey !== rangeKey)) setShown({ occurrences: here, rangeKey })
  const occurrences = here ?? shown.occurrences
  const shownRef = useRef(shown)
  const neighboursRef = useRef(neighbours)
  useEffect(() => {
    shownRef.current = shown
    neighboursRef.current = neighbours
  })
  const aheadTimer = useRef<number | undefined>(undefined)

  const reload = useCallback((): Promise<void> => {
    const read = ++latestRead.current
    window.clearTimeout(aheadTimer.current)

    const readAhead = async (cals: Calendar[]): Promise<void> => {
      for (const beside of neighboursRef.current) {
        const found = await readVisibleOccurrences(cals, beside.startUtc, beside.endUtc).catch(() => null)
        if (read !== latestRead.current) return
        if (!found) continue
        const key = rangeKeyOf(beside)
        setPages((prev) => {
          const kept = keepIfSame(prev.get(key), found)
          return kept === prev.get(key) ? prev : new Map(prev).set(key, found)
        })
      }
    }

    return readCalendarData(range.startUtc, range.endUtc).then((found) => {
      if (read !== latestRead.current) return
      const { calendars: cals, accounts: accs, conflicts: unresolved } = found
      if (cals) setCalendars((prev) => keepIfSame(prev, cals))
      if (accs) setAccounts((prev) => keepIfSame(prev, accs))
      const next = occurrencesAfterRead(found, shownRef.current, rangeKey)
      setPages((prev) => {
        // Only this page, the one left and those beside it: the rest is history.
        const wanted = [shownRef.current.rangeKey, ...neighboursRef.current.map(rangeKeyOf)]
        const kept = new Map([...prev].filter(([key]) => wanted.includes(key)))
        return kept.set(rangeKey, keepIfSame(prev.get(rangeKey) ?? next, next))
      })
      if (unresolved) setConflicts((prev) => keepIfSame(prev, unresolved))
      // An empty grid used to look like a week with no events. One toast,
      // replaced rather than stacked while the failure lasts.
      if (found.failed) toast.error(t('toast.readFailed'), { id: 'calendar-read-failed' })
      else if (cals) aheadTimer.current = window.setTimeout(() => void readAhead(cals), READ_AHEAD_MS)
    })
  }, [range.startUtc, range.endUtc, rangeKey, t])

  useEffect(() => {
    if (enabled) void reload()
    return () => window.clearTimeout(aheadTimer.current)
  }, [enabled, reload])

  const occurrencesIn = useCallback(
    (wanted: TimeRange): ExpandedOccurrence[] => pages.get(rangeKeyOf(wanted)) ?? NO_OCCURRENCES,
    [pages]
  )

  // A background sync can rewrite the rows under the view - including the id of
  // an event that has just been pushed for the first time, which the provider
  // assigns. Reloading on that signal is what keeps a drag or resize from acting
  // on an occurrence that no longer exists.
  //
  // Never mid-gesture, though. The poll runs every 20s while the window is
  // focused, so reloading the moment the signal arrives yanks the view out from
  // under a drag that is still in the user's hand - the blocks re-render, the
  // occurrence being dragged is replaced, and the drop lands somewhere nobody
  // asked for. Both gesture hooks mark `is-dnd-active` on <body> for exactly as
  // long as a drag or resize is live, so the reload waits for it to clear.
  useEffect(() => {
    if (!window.xrncal?.sync?.onChanged) return

    let pending = false
    const isGestureActive = (): boolean => document.body.classList.contains('is-dnd-active')

    const drain = (): void => {
      if (!pending || isGestureActive()) return
      pending = false
      void reload()
    }

    // Attribute changes on <body> are the signal that a gesture ended; watching
    // them beats polling for a class that is usually not there.
    const observer = new MutationObserver(drain)
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] })

    const unsubscribe = window.xrncal.sync.onChanged(() => {
      pending = true
      drain()
    })

    return () => {
      observer.disconnect()
      unsubscribe()
    }
  }, [reload])

  const replaceCalendars = (updated: Calendar[]): void => {
    const byId = new Map(updated.map((c) => [c.id, c]))
    setCalendars((prev) => prev.map((c) => byId.get(c.id) ?? c))
  }

  // A refused change used to be an unhandled rejection with nothing on screen.
  const updateCalendars = async (update: () => Promise<Calendar[]>): Promise<void> => {
    try {
      replaceCalendars(await update())
    } catch (err) {
      showFriendlyError(err, t('toast.calendarUpdateFailed'))
      return
    }
    await reload()
  }

  const toggleCalendarVisibility = async (cal: Calendar): Promise<void> => {
    const api = window.xrncal?.calendars
    if (!api) return
    await updateCalendars(async () => [await api.update(cal.id, { isVisible: !cal.isVisible })])
  }

  const setCalendarsVisibility = async (changes: { id: string; isVisible: boolean }[]): Promise<void> => {
    const api = window.xrncal?.calendars
    if (!api || changes.length === 0) return
    await updateCalendars(() => Promise.all(changes.map((c) => api.update(c.id, { isVisible: c.isVisible }))))
  }

  const changeCalendarColor = async (cal: Calendar, color: string): Promise<void> => {
    const api = window.xrncal?.calendars
    if (!api) return
    await updateCalendars(async () => [await api.update(cal.id, { color })])
  }

  const resolveConflict = async (eventId: string, resolution: 'keepMine' | 'keepTheirs'): Promise<void> => {
    if (!window.xrncal?.events?.resolveConflict) return
    try {
      await window.xrncal.events.resolveConflict(eventId, resolution)
      setConflicts((prev) => prev.filter((c) => c.eventId !== eventId))
    } catch (err) {
      showFriendlyError(err, t('toast.conflictResolveFailed'))
    }
  }

  return {
    calendars,
    accounts,
    occurrences,
    occurrencesIn,
    conflicts,
    reload,
    toggleCalendarVisibility,
    setCalendarsVisibility,
    changeCalendarColor,
    resolveConflict
  }
}
