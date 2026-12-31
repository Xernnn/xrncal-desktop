import type { DateTime } from 'luxon'
import { isoWeekOfRow, startOfWeek } from './week-start'

/**
 * Which days Week view draws, picked in the view menu and kept as the
 * `weekSpan` setting: the whole week, Monday to Friday of it, or three or
 * four days from the date shown (Google Calendar's "4 days").
 */
export type WeekSpan = 'week' | 'workweek' | 'days4' | 'days3'

/** In the order the view menu lists them. */
export const WEEK_SPANS: readonly WeekSpan[] = ['week', 'workweek', 'days4', 'days3']

export function isWeekSpan(value: unknown): value is WeekSpan {
  return typeof value === 'string' && (WEEK_SPANS as readonly string[]).includes(value)
}

/** A stored value that was never offered draws the whole week. */
export function asWeekSpan(value: unknown): WeekSpan {
  return isWeekSpan(value) ? value : 'week'
}

/** How many columns the span has. */
export function weekSpanLength(span: WeekSpan): number {
  return span === 'week' ? 7 : span === 'workweek' ? 5 : span === 'days4' ? 4 : 3
}

/**
 * Midnight on each day the span shows around `anchor`.
 *
 * - week: the week `anchor` is in, from the first day of the week (Settings).
 * - workweek: Monday to Friday of that week, whatever day it starts on - a
 *   Sunday-first week's Monday is its second day, a Saturday-first one's its
 *   third.
 * - days3, days4: from `anchor` itself, so Today puts today first.
 */
export function weekSpanDays(anchor: DateTime, firstDayOfWeek: number, span: WeekSpan): DateTime[] {
  let first: DateTime
  if (span === 'week' || span === 'workweek') {
    first = startOfWeek(anchor, firstDayOfWeek)
    if (span === 'workweek') first = first.plus({ days: (8 - first.weekday) % 7 })
  } else {
    first = anchor.startOf('day')
  }
  return Array.from({ length: weekSpanLength(span) }, (_, i) => first.plus({ days: i }))
}

/** The week number over `days`: of the week they are, or for three or four days from any date, of the first. */
export function weekNumberOf(days: DateTime[], span: WeekSpan): number {
  return span === 'week' || span === 'workweek' ? isoWeekOfRow(days[0]) : days[0].weekNumber
}

/** The anchor one page on (1) or back (-1): a week, or as many days as are shown. */
export function stepWeekSpan(date: DateTime, span: WeekSpan, direction: 1 | -1): DateTime {
  if (span === 'week' || span === 'workweek') return date.plus({ weeks: direction })
  return date.plus({ days: direction * weekSpanLength(span) })
}
