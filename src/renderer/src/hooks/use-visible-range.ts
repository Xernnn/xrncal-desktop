import { useMemo } from 'react'
import { DateTime } from 'luxon'
import { getVisibleRange, type CalendarViewType, type VisibleRange } from '@shared/visible-range'
import type { WeekSpan } from '@shared/week-span'

export type { CalendarViewType, VisibleRange }
export { getVisibleRange }

export function useVisibleRange(
  anchorDate: DateTime,
  view: CalendarViewType,
  locale: string = 'vi',
  firstDayOfWeek: number = 1,
  weekSpan: WeekSpan = 'week'
): VisibleRange {
  return useMemo(
    () => getVisibleRange(anchorDate, view, locale, firstDayOfWeek, weekSpan),
    [anchorDate, view, locale, firstDayOfWeek, weekSpan]
  )
}
