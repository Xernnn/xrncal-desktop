/**
 * Calendar sets: named choices of which calendars are shown ("Work",
 * "Family", "All"), switched from the sidebar or with Alt+1 to Alt+9. With a
 * dozen calendars, showing and hiding them one by one was slow.
 *
 * Kept on this computer only, as the `calendarSets` setting (a setting holds
 * plain values, so the list is JSON). Showing a set is the same as ticking its
 * calendars by hand: each calendar's own shown/hidden flag changes, and
 * nothing is synced.
 */
export interface CalendarSet {
  name: string
  /** The calendars the set shows; every other one is hidden. */
  calendarIds: string[]
  /** Saved with every calendar shown: shows every calendar, including ones
   *  added since, which a list of ids would leave hidden. */
  all?: boolean
}

/** Alt+1 to Alt+9 reach the first nine. */
export const KEYED_CALENDAR_SETS = 9

interface CalendarLike {
  id: string
  isVisible: boolean
}

/** The sets in a stored setting. Anything that is not a set is left out, so a
 *  damaged value shows fewer sets rather than none. */
export function parseCalendarSets(raw: string | null | undefined): CalendarSet[] {
  if (!raw) return []
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(value)) return []
  const sets: CalendarSet[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const { name, calendarIds, all } = item as Record<string, unknown>
    if (typeof name !== 'string' || !name.trim() || !Array.isArray(calendarIds)) continue
    const ids = calendarIds.filter((id): id is string => typeof id === 'string')
    sets.push(all === true ? { name: name.trim(), calendarIds: ids, all: true } : { name: name.trim(), calendarIds: ids })
  }
  return sets
}

export function serializeCalendarSets(sets: CalendarSet[]): string {
  return sets.length === 0 ? '' : JSON.stringify(sets)
}

const sameName = (a: string, b: string): boolean => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase()

/**
 * The sets with the calendars shown now saved as `name`. A set of that name
 * (in any case) is replaced where it stands, so its Alt key stays; a new name
 * goes last. An empty name changes nothing.
 */
export function saveCalendarSet(sets: CalendarSet[], name: string, calendars: CalendarLike[]): CalendarSet[] {
  const trimmed = name.trim()
  if (!trimmed) return sets
  const shown = calendars.filter((c) => c.isVisible).map((c) => c.id)
  const set: CalendarSet =
    calendars.length > 0 && shown.length === calendars.length
      ? { name: trimmed, calendarIds: shown, all: true }
      : { name: trimmed, calendarIds: shown }
  const at = sets.findIndex((s) => sameName(s.name, trimmed))
  return at < 0 ? [...sets, set] : sets.map((s, i) => (i === at ? set : s))
}

export function removeCalendarSet(sets: CalendarSet[], index: number): CalendarSet[] {
  return sets.filter((_, i) => i !== index)
}

/** Whether `set` shows `calendar`. */
function shows(set: CalendarSet, calendarId: string): boolean {
  return Boolean(set.all) || set.calendarIds.includes(calendarId)
}

/**
 * What showing `set` changes: each calendar whose shown flag differs. A set
 * none of whose calendars still exist changes nothing - hiding everything
 * would leave an empty calendar with no clue why.
 */
export function calendarSetChanges(set: CalendarSet, calendars: CalendarLike[]): { id: string; isVisible: boolean }[] {
  if (!set.all && !calendars.some((c) => set.calendarIds.includes(c.id))) return []
  return calendars
    .filter((c) => c.isVisible !== shows(set, c.id))
    .map((c) => ({ id: c.id, isVisible: shows(set, c.id) }))
}

/** The first set that shows exactly the calendars shown now, or -1. Calendars
 *  a set names that are gone are not counted against it. */
export function activeCalendarSet(sets: CalendarSet[], calendars: CalendarLike[]): number {
  if (calendars.length === 0) return -1
  return sets.findIndex((set) => calendars.every((c) => c.isVisible === shows(set, c.id)))
}
