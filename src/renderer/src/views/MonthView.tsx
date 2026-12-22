import React, { useState, useRef, useLayoutEffect } from 'react'
import { compareOccurrencesWithinDay } from '@shared/occurrence-order'
import { occurrenceDateKeys } from '@shared/all-day'
import { useTranslation } from 'react-i18next'
import { DateTime } from 'luxon'
import { Layers } from 'lucide-react'
import type { ExpandedOccurrence } from '@shared/event-model'
import { formatClockTime } from '@shared/time-format'
import { useWheelNavigation } from '../hooks/use-wheel-navigation'
import { samePageProps } from '../lib/same-page-props'
import { useDisplayPreferences } from '../context/DisplayPreferencesContext'
import LunarLabel from '../components/LunarLabel'
import WeekNumber from '../components/WeekNumber'
import EventPill from '../components/EventPill'
import DayPeekPopover, { type DayPeekData } from '../components/DayPeekPopover'
import { prepareDropEvent, type CalendarDropTarget } from '../dnd/drop-target'
import { weekdayShortLabels } from '../i18n/weekday-labels'
import { useToday } from '../hooks/use-now'
import { isoWeekOfRow, startOfWeek, weekdayOrder } from '@shared/week-start'

interface MonthViewProps {
  anchorDate: DateTime
  occurrences: ExpandedOccurrence[]
  showLunar: boolean
  showWeekNumbers: boolean
  draggedOccurrenceId?: string
  /** The occurrence the keyboard cursor is on, drawn with a ring. */
  selectedOccurrenceId?: string | null
  dropTarget?: CalendarDropTarget | null
  onSelectDate?: (date: DateTime) => void
  onSelectOccurrence?: (occ: ExpandedOccurrence) => void
  /** Wheel / trackpad past the threshold steps a month, as in the other views. */
  onPrevMonth?: () => void
  onNextMonth?: () => void
  onDragStart?: (e: React.DragEvent, occ: ExpandedOccurrence) => void
  onDragEnd?: () => void
  onDragOverTarget?: (target: CalendarDropTarget) => void
  onDropOnDate?: (e: React.DragEvent, targetDate: DateTime) => void
}

/**
 * Today's cell is the only one tinted. The 1st of the month, mùng 1 and rằm
 * used to tint theirs too, in four hues at 10%, which on the dark theme came out
 * as four near-identical muddy cells. Now each day is marked by its own shape -
 * today a filled circle, the 1st its month's name, mùng 1 and rằm a moon chip
 * (LunarLabel) - and the same marks appear in every view.
 */
const TODAY_CELL_BACKGROUND = 'color-mix(in srgb, var(--color-today-mark) 10%, var(--color-bg-surface))'

interface MonthDayCellProps {
  day: DateTime
  anchorDate: DateTime
  dayOccurrences: ExpandedOccurrence[]
  showLunar: boolean
  maxVisible: number
  isDropTarget: boolean
  draggedOccurrenceId?: string
  selectedOccurrenceId?: string | null
  onSelectDate?: (date: DateTime) => void
  onSelectOccurrence?: (occ: ExpandedOccurrence) => void
  onDragStart?: (e: React.DragEvent, occ: ExpandedOccurrence) => void
  onDragEnd?: () => void
  onDragOverTarget?: (target: CalendarDropTarget) => void
  onDropOnDate?: (e: React.DragEvent, targetDate: DateTime) => void
  onPeekDay: (data: DayPeekData) => void
}

const MonthDayCell: React.FC<MonthDayCellProps> = ({
  day,
  anchorDate,
  dayOccurrences,
  showLunar,
  maxVisible,
  isDropTarget,
  draggedOccurrenceId,
  selectedOccurrenceId,
  onSelectDate,
  onSelectOccurrence,
  onDragStart,
  onDragEnd,
  onDragOverTarget,
  onDropOnDate,
  onPeekDay
}) => {
  const { t, i18n } = useTranslation()
  const { timeFormat } = useDisplayPreferences()
  const dayKey = day.toFormat('yyyy-MM-dd')
  const isCurrentMonth = day.month === anchorDate.month
  const today = useToday()
  const isToday = day.hasSame(today, 'day')
  const isMonthStart = day.day === 1
  const totalItems = dayOccurrences.length
  const fitsAll = totalItems <= maxVisible
  const visibleCount = fitsAll ? totalItems : Math.max(0, maxVisible - 1)
  const overflow = totalItems - visibleCount

  // Keeping the keyboard cursor on screen: an event it has landed on that would
  // otherwise sit inside this cell's "+N more" overflow takes the last visible
  // row instead. The overflow count is unchanged - one hidden event has simply
  // swapped places with another.
  const visibleOccurrences = React.useMemo(() => {
    const shown = dayOccurrences.slice(0, visibleCount)
    if (!selectedOccurrenceId || visibleCount === 0) return shown
    if (shown.some((o) => o.id === selectedOccurrenceId)) return shown
    const selected = dayOccurrences.find((o) => o.id === selectedOccurrenceId)
    return selected ? [...shown.slice(0, visibleCount - 1), selected] : shown
  }, [dayOccurrences, visibleCount, selectedOccurrenceId])

  return (
    <div
      data-day={dayKey}
      data-all-day-slot
      onClick={() => onSelectDate?.(day)}
      onDragOver={(e) => {
        prepareDropEvent(e)
        onDragOverTarget?.({ dateKey: dayKey })
      }}
      onDrop={(e) => onDropOnDate?.(e, day)}
      className={`gc-cell relative flex min-h-0 min-w-0 cursor-pointer flex-col p-1 overflow-hidden ${
        isCurrentMonth ? 'bg-surface' : 'bg-app'
      } ${isDropTarget ? 'is-drop-target' : ''}`}
      style={isToday ? { background: TODAY_CELL_BACKGROUND } : undefined}
    >
      {/* Day number & lunar */}
      <div className="mb-0.5 flex items-center justify-between px-0.5 min-w-0">
        <span
          className={`flex h-7 min-w-7 items-center justify-center rounded-full text-sm whitespace-nowrap shrink-0 ${
            isMonthStart ? 'px-1.5' : ''
          } ${
            isToday
              ? 'bg-today font-semibold text-white'
              : isCurrentMonth
                ? 'text-primary font-medium'
                : 'text-muted'
          }`}
        >
          {isMonthStart ? day.setLocale(i18n.language).toFormat('d LLL') : day.day}
        </span>
        <div className="flex items-center gap-1">
          {totalItems >= 2 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onPeekDay({
                  day,
                  occurrences: dayOccurrences,
                  anchorRect: e.currentTarget.closest('.gc-cell')!.getBoundingClientRect()
                })
              }}
              className="flex cursor-pointer items-center gap-0.5 rounded-[3px] border border-hairline bg-hover px-1 py-0.5 font-mono text-[9px] font-medium text-muted transition-colors hover:text-primary"
              title={t('month.moreCount', { count: totalItems })}
            >
              <Layers className="w-2.5 h-2.5" />
              {totalItems}
            </button>
          )}
          {showLunar && <LunarLabel day={day.day} month={day.month} year={day.year} />}
        </div>
      </div>

      {/* Events preview - shows as many as fit, "+N" only for whatever's left over */}
      <div className="min-h-0 flex-1 space-y-0.5 overflow-hidden">
        {visibleOccurrences.map((occ) => {
          const occTime = DateTime.fromISO(occ.startUtc, { zone: 'utc' }).setZone('local')
          return (
            <EventPill
              key={occ.id}
              dense
              draggable
              isDragging={draggedOccurrenceId === occ.id}
              isSelected={selectedOccurrenceId === occ.id}
              occurrenceId={occ.id}
              title={occ.title}
              color={occ.color}
              time={occ.allDay ? undefined : formatClockTime(occTime, timeFormat)}
              onDragStart={(e) => onDragStart?.(e, occ)}
              onDragEnd={onDragEnd}
              onClick={(e) => {
                e.stopPropagation()
                onSelectOccurrence?.(occ)
              }}
            />
          )
        })}

        {overflow > 0 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onPeekDay({
                day,
                occurrences: dayOccurrences,
                anchorRect: e.currentTarget
                  .closest('.gc-cell')!
                  .getBoundingClientRect()
              })
            }}
            className="w-full cursor-pointer truncate rounded-[3px] px-1 py-0.5 text-left text-[10px] font-medium text-muted transition-colors hover:bg-hover hover:text-primary"
          >
            {t('month.moreCount', { count: overflow })}
          </button>
        )}
      </div>
    </div>
  )
}

/** Pixel budget per cell used to derive maxVisible: day-number row + cell padding + per-pill row. */
const HEADER_ROW_PX = 28
const CELL_PADDING_PX = 8
const PILL_ROW_PX = 20

const MonthPage: React.FC<MonthViewProps> = ({
  anchorDate,
  occurrences,
  showLunar,
  showWeekNumbers,
  draggedOccurrenceId,
  selectedOccurrenceId,
  dropTarget,
  onSelectDate,
  onSelectOccurrence,
  onPrevMonth,
  onNextMonth,
  onDragStart,
  onDragEnd,
  onDragOverTarget,
  onDropOnDate
}) => {
  const { t } = useTranslation()
  const [peek, setPeek] = useState<DayPeekData | null>(null)
  const weeksGridRef = useRef<HTMLDivElement>(null)
  const [maxVisible, setMaxVisible] = useState(2)

  // The whole month fits the page, so nothing here scrolls and a flick
  // anywhere steps a month. The peek popover is portalled and scrolls its own
  // list; the hook leaves it alone.
  const handleWheel = useWheelNavigation({ onPrev: onPrevMonth, onNext: onNextMonth })

  // Dragging an event out of the peek should dismiss it.
  const [dragSeen, setDragSeen] = useState(draggedOccurrenceId)
  if (dragSeen !== draggedOccurrenceId) {
    setDragSeen(draggedOccurrenceId)
    if (draggedOccurrenceId) setPeek(null)
  }

  // Fit as many events as the row's actual height allows instead of a hardcoded
  // cap - before the first paint, or a month sliding in would grow events on the way.
  useLayoutEffect(() => {
    const el = weeksGridRef.current
    if (!el) return

    const recompute = () => {
      const rowHeight = el.clientHeight / 6
      const available = rowHeight - HEADER_ROW_PX - CELL_PADDING_PX
      setMaxVisible(Math.max(1, Math.floor(available / PILL_ROW_PX)))
    }

    recompute()
    const ro = new ResizeObserver(recompute)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const { firstDayOfWeek: weekStart } = useDisplayPreferences()
  const gridStart = startOfWeek(anchorDate.startOf('month'), weekStart)
  // The days on screen, for an event that runs on far beyond them.
  const shownFirst = startOfWeek(anchorDate.startOf('month'), weekStart).toFormat('yyyy-MM-dd')
  const shownLast = startOfWeek(anchorDate.startOf('month'), weekStart).plus({ days: 41 }).toFormat('yyyy-MM-dd')

  const days: DateTime[] = []
  for (let i = 0; i < 42; i++) {
    days.push(gridStart.plus({ days: i }))
  }

  const occurrencesByDay = React.useMemo(() => {
    const map = new Map<string, ExpandedOccurrence[]>()
    const addTo = (dayKey: string, occ: ExpandedOccurrence) => {
      const list = map.get(dayKey) || []
      list.push(occ)
      map.set(dayKey, list)
    }
    for (const occ of occurrences) {
      // A multi-day event belongs to every day it covers, not just its first.
      for (const key of occurrenceDateKeys(occ.allDay, occ.startUtc, occ.endUtc, { first: shownFirst, last: shownLast })) {
        addTo(key, occ)
      }
    }
    // The incoming list is globally ordered by startUtc, which mixes floating
    // all-day dates with real instants; each day needs its own ordering.
    for (const [key, list] of map) map.set(key, list.sort(compareOccurrencesWithinDay))
    return map
  }, [occurrences, shownFirst, shownLast])

  const headers = weekdayShortLabels(t, weekStart)
  const weekendColumns = weekdayOrder(weekStart).map((d) => d >= 6)
  const gridColumnsClass = showWeekNumbers
    ? 'grid-cols-[28px_repeat(7,minmax(0,1fr))]'
    : 'grid-cols-[repeat(7,minmax(0,1fr))]'

  return (
    <div
      onWheel={handleWheel}
      className="flex h-full w-full flex-col overflow-hidden bg-surface select-none relative"
    >
      {/* Header Row */}
      <div
        className={`grid border-b border-hairline py-2 text-center text-xs font-semibold text-muted ${gridColumnsClass}`}
      >
        {showWeekNumbers && <div />}
        {headers.map((h, idx) => (
          <div key={h} className={`min-w-0 truncate ${weekendColumns[idx] ? 'text-today' : ''}`}>
            {h}
          </div>
        ))}
      </div>

      {/* 6 Weeks Grid */}
      <div ref={weeksGridRef} className="grid min-h-0 flex-1 grid-rows-6 divide-y divide-hairline">
        {Array.from({ length: 6 }).map((_, weekIdx) => {
          const weekDays = days.slice(weekIdx * 7, weekIdx * 7 + 7)

          return (
            <div
              key={weekIdx}
              className={`grid min-h-0 divide-x divide-hairline ${gridColumnsClass}`}
            >
              {showWeekNumbers && (
                <div className="flex items-center justify-center bg-app min-w-0">
                  <WeekNumber weekNumber={isoWeekOfRow(weekDays[0])} />
                </div>
              )}

              {weekDays.map((day) => {
                const dayKey = day.toFormat('yyyy-MM-dd')
                const dayOccurrences = occurrencesByDay.get(dayKey) || []
                const isDropTarget = dropTarget?.dateKey === dayKey && dropTarget.hour === undefined

                return (
                  <MonthDayCell
                    key={dayKey}
                    day={day}
                    anchorDate={anchorDate}
                    dayOccurrences={dayOccurrences}
                    showLunar={showLunar}
                    maxVisible={maxVisible}
                    isDropTarget={isDropTarget}
                    draggedOccurrenceId={draggedOccurrenceId}
                    selectedOccurrenceId={selectedOccurrenceId}
                    onSelectDate={onSelectDate}
                    onSelectOccurrence={onSelectOccurrence}
                    onDragStart={(e, occ) => {
                setPeek(null)
                onDragStart?.(e, occ)
              }}
                    onDragEnd={onDragEnd}
                    onDragOverTarget={onDragOverTarget}
                    onDropOnDate={onDropOnDate}
              onPeekDay={setPeek}
                  />
                )
              })}
            </div>
          )
        })}
      </div>

      <DayPeekPopover
        data={peek}
        onClose={() => setPeek(null)}
        onSelectOccurrence={onSelectOccurrence}
        onAddEvent={onSelectDate}
        onOpenDay={onSelectDate}
        draggedOccurrenceId={draggedOccurrenceId}
      />
    </div>
  )
}

export const MonthView = React.memo(MonthPage, samePageProps)

export default MonthView
