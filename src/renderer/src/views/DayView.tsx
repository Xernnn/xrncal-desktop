import React, { useRef, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { allDayCoversDate } from '@shared/all-day'
import { sortOccurrencesWithinDay } from '@shared/occurrence-order'
import HourGutter from '../components/HourGutter'
import { DateTime } from 'luxon'
import type { ExpandedOccurrence } from '@shared/event-model'
import { segmentTimedOccurrence, type TimedSegment } from '@shared/timed-event-segments'
import { clockMinutesOfDay } from '@shared/clock-minutes'
import { TODAY_COLOR } from '@shared/mini-calendar-grid'
import LunarLabel from '../components/LunarLabel'
import EventPill from '../components/EventPill'
import TimedEventBlock from '../components/TimedEventBlock'
import ResizeTimeTooltip from '../components/ResizeTimeTooltip'
import { minutesFromPointer, prepareDropEvent, type CalendarDropTarget } from '../dnd/drop-target'
import { layoutTimedSegments } from '../dnd/layout-timed-events'
import { useEventResize } from '../dnd/use-event-resize'
import { useSlotDragSelect } from '../dnd/use-slot-drag-select'
import { useHoursScroll, type HoursScroll } from '../hooks/use-hours-scroll'
import { useWheelNavigation } from '../hooks/use-wheel-navigation'
import { samePageProps } from '../lib/same-page-props'
import { useDisplayPreferences, HOUR_HEIGHT_BY_SIZE } from '../context/DisplayPreferencesContext'
import type { EventEditorDraftPreview } from '../editor/draft-preview'
import { useToday } from '../hooks/use-now'
import NowLine from '../components/NowLine'
import { allDayStrip, allDayStripMaxHeight, type AllDayStripMetrics } from '../lib/all-day-strip'

interface DayViewProps {
  anchorDate: DateTime
  occurrences: ExpandedOccurrence[]
  showLunar: boolean
  draggedOccurrenceId?: string
  /** The occurrence the keyboard cursor is on, drawn with a ring. */
  selectedOccurrenceId?: string | null
  dropTarget?: CalendarDropTarget | null
  /** Live slot/color for a new event still being drafted in the open editor - painted
   *  as an outline on the grid so the dialog isn't the only place the event is visible. */
  previewSlot?: EventEditorDraftPreview | null
  onSelectOccurrence?: (occ: ExpandedOccurrence) => void
  onSelectSlot?: (start: DateTime, end: DateTime, meta?: { clientX?: number; allDay?: boolean }) => void
  /** Where the hours are scrolled to, shared by the pages. */
  hoursScroll?: HoursScroll
  /** A wheel over the header steps a day. */
  onPrevDay?: () => void
  onNextDay?: () => void
  onDragStart?: (e: React.DragEvent, occ: ExpandedOccurrence, segment?: TimedSegment) => void
  onDragEnd?: () => void
  onDragOverTarget?: (target: CalendarDropTarget) => void
  onDropOnDate?: (e: React.DragEvent, targetDate: DateTime, targetMinutes?: number) => void
  onResizeCommit?: (occ: ExpandedOccurrence, start: DateTime, end: DateTime) => void
  onResizeBusyEnd?: () => void
}

// The all-day pills keep the height they had when they wrapped freely; a
// fixed row is what lets the strip be sized in whole rows.
const DAY_ALL_DAY_PADDING = 6
const DAY_ALL_DAY_METRICS: AllDayStripMetrics = {
  rowHeight: 28,
  rowGap: 4,
  extra: 2 * DAY_ALL_DAY_PADDING
}

const DayPage: React.FC<DayViewProps> = ({
  anchorDate,
  occurrences,
  showLunar,
  draggedOccurrenceId,
  selectedOccurrenceId,
  dropTarget,
  previewSlot,
  onSelectOccurrence,
  onSelectSlot,
  hoursScroll,
  onPrevDay,
  onNextDay,
  onDragStart,
  onDragEnd,
  onDragOverTarget,
  onDropOnDate,
  onResizeCommit,
  onResizeBusyEnd
}) => {
  const scrollRef = useRef<HTMLDivElement>(null)
  const columnRef = useRef<HTMLDivElement>(null)
  const allDayScrollRef = useRef<HTMLDivElement>(null)
  const navigationAreaRef = useRef<HTMLDivElement>(null)
  const allDayAreaRef = useRef<HTMLDivElement>(null)

  // Up and down navigates on the date header and all-day row; the hour grid
  // keeps it for scrolling its 24 hours.
  const handleWheel = useWheelNavigation({
    onPrev: onPrevDay,
    onNext: onNextDay,
    verticalAreaRef: navigationAreaRef,
    secondVerticalAreaRef: allDayAreaRef,
    scrollerRef: allDayScrollRef
  })

  const { t, i18n } = useTranslation()
  const { hourBlockSize, dayStartHour, dragSnapMinutes } = useDisplayPreferences()
  const HOUR_HEIGHT = HOUR_HEIGHT_BY_SIZE[hourBlockSize]
  const gridColsClass = 'grid-cols-[68px_minmax(0,1fr)]'

  const today = useToday()
  const isToday = anchorDate.hasSame(today, 'day')
  const dayKey = anchorDate.toFormat('yyyy-MM-dd')

  const getGeometry = useCallback(() => {
    const rect = columnRef.current?.getBoundingClientRect()
    return {
      gridTop: rect?.top ?? 0,
      hourHeight: HOUR_HEIGHT
    }
  }, [HOUR_HEIGHT])

  const { preview, startResize, isResizing } = useEventResize({
    getGeometry,
    onCommit: (occ, start, end) => onResizeCommit?.(occ, start, end),
    onBusyEnd: onResizeBusyEnd,
    scrollerRef: scrollRef
  })

  const { preview: slotPreview, startDrag: startSlotDrag } = useSlotDragSelect({
    hourHeight: HOUR_HEIGHT,
    onComplete: (start, end, meta) => onSelectSlot?.(start, end, meta)
  })

  useHoursScroll(scrollRef, hoursScroll, dayStartHour * HOUR_HEIGHT)

  const displayOccurrences = preview
    ? occurrences.map((occ) => {
        if (occ.id !== preview.occId) return occ
        const startUtc = preview.start.toUTC().toISO()
        const endUtc = preview.end.toUTC().toISO()
        return startUtc && endUtc ? { ...occ, startUtc, endUtc } : occ
      })
    : occurrences
  // The query returns anything overlapping this local day as an instant, which
  // east of GMT reaches back into the previous UTC date - so the day's own date
  // has to be checked against the floating span, not the range.
  const allDayOccurrences = sortOccurrencesWithinDay(
    displayOccurrences.filter((o) => o.allDay && allDayCoversDate(o.startUtc, o.endUtc, dayKey))
  )
  const allDayArea = allDayStrip(allDayOccurrences.length, DAY_ALL_DAY_METRICS)
  const allDayMaxHeight = allDayStripMaxHeight(DAY_ALL_DAY_METRICS)
  const timedOccurrences = displayOccurrences.filter((o) => !o.allDay)
  const daySegments = timedOccurrences
    .flatMap((occ) => segmentTimedOccurrence(occ, { first: anchorDate, last: anchorDate }))
    .filter((segment) => segment.dateKey === dayKey)
  const timedLayouts = layoutTimedSegments(daySegments, HOUR_HEIGHT)
  const hours = Array.from({ length: 24 }, (_, i) => i)

  // Draft preview of a new event while its editor is open - outlined in the color
  // the form currently holds, updating live as it changes.
  const timedPreviewBox = (() => {
    if (!previewSlot || previewSlot.allDay) return null
    const dayStart = anchorDate.startOf('day')
    const dayEnd = anchorDate.endOf('day')
    if (previewSlot.end <= dayStart || previewSlot.start >= dayEnd) return null
    const clampedStart = previewSlot.start < dayStart ? dayStart : previewSlot.start
    const clampedEnd = previewSlot.end > dayEnd ? dayEnd : previewSlot.end
    const startMin = clockMinutesOfDay(clampedStart, dayStart)
    const endMin = clockMinutesOfDay(clampedEnd, dayStart)
    if (endMin <= startMin) return null
    return { topPos: (startMin / 60) * HOUR_HEIGHT, height: ((endMin - startMin) / 60) * HOUR_HEIGHT }
  })()

  const showAllDayPreview = Boolean(
    previewSlot?.allDay &&
      previewSlot.start.startOf('day') <= anchorDate.startOf('day') &&
      previewSlot.end.startOf('day') >= anchorDate.startOf('day')
  )

  return (
    <div onWheel={handleWheel} className="flex h-full w-full flex-col overflow-hidden bg-surface select-none relative">
      {/* Header */}
      <div
        ref={navigationAreaRef}
        className="flex shrink-0 items-center border-b border-hairline bg-app/40 px-6 py-3.5"
      >
        <div className="flex items-center gap-3.5 min-w-0">
          <span
            className={`flex h-10 w-10 items-center justify-center rounded-full text-xl font-bold shrink-0 ${
              isToday ? 'text-white' : 'bg-hover text-primary'
            }`}
            style={
              isToday
                ? { backgroundColor: TODAY_COLOR }
                : // A new all-day event being drafted highlights this date instead of a
                  // fake pill down in the all-day row - simpler, and it can't be mistaken
                  // for an already-saved event.
                  showAllDayPreview
                  ? { boxShadow: `inset 0 0 0 2px ${previewSlot!.color}` }
                  : undefined
            }
          >
            {anchorDate.day}
          </span>
          <div className="min-w-0">
            <h3 className="text-base font-bold capitalize text-primary truncate">
              {anchorDate.setLocale(i18n.language).toFormat('cccc, dd MMMM yyyy')}
            </h3>
            {showLunar && (
              <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted">
                {/* With its month every day ("7/9", not "7"): the one date shown
                    here has no first-of-month cell nearby to read the month from. */}
                <LunarLabel
                  day={anchorDate.day}
                  month={anchorDate.month}
                  year={anchorDate.year}
                  className="text-xs"
                  forceMonth
                />
              </div>
            )}
          </div>
        </div>
      </div>

      {/* All-day lane - same grid columns as the hour grid below, so the label
          lines up with the hour gutter and the events sit under the day column.
          It previously lived inside the header row, floating beside the date and
          aligned with nothing. */}
      <div
        ref={allDayAreaRef}
        className={`grid ${gridColsClass} shrink-0 items-start border-b border-hairline bg-app/40`}
      >
        <div className="py-2 pr-3 text-right text-[11px] font-medium text-muted select-none">
          {t('list.allDay')}
        </div>
        {/* One event to a row, every row in full up to ten, then it scrolls: a
            day carrying a dozen all-day entries must not push the hour grid off
            screen. It reserves the same scrollbar gutter as the hour grid, so
            its right edge lines up with the day column below. */}
        <div
          ref={allDayScrollRef}
          onDragOver={(e) => {
            prepareDropEvent(e)
            onDragOverTarget?.({ dateKey: dayKey })
          }}
          onDrop={(e) => onDropOnDate?.(e, anchorDate)}
          onClick={(e) => {
            const dayStart = anchorDate.startOf('day')
            onSelectSlot?.(dayStart, dayStart, { clientX: e.clientX, allDay: true })
          }}
          className={`gc-cell gc-allday-scroll min-h-[2.5rem] min-w-0 cursor-pointer overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable] ${
            dropTarget?.dateKey === dayKey && dropTarget.hour === undefined ? 'is-drop-target' : ''
          }`}
          style={{ maxHeight: `${allDayMaxHeight}px` }}
        >
          <div
            className="grid grid-cols-1 content-start"
            style={{
              gridAutoRows: `${DAY_ALL_DAY_METRICS.rowHeight}px`,
              rowGap: `${DAY_ALL_DAY_METRICS.rowGap}px`,
              padding: `${DAY_ALL_DAY_PADDING}px`,
              height: `${allDayArea.contentHeight}px`
            }}
          >
            {allDayOccurrences.map((occ) => (
              <EventPill
                key={occ.id}
                draggable
                className="h-full"
                isDragging={draggedOccurrenceId === occ.id}
                isSelected={selectedOccurrenceId === occ.id}
                occurrenceId={occ.id}
                title={occ.title}
                color={occ.color}
                onDragStart={(e) => onDragStart?.(e, occ)}
                onDragEnd={onDragEnd}
                onClick={(e) => {
                  e.stopPropagation()
                  onSelectOccurrence?.(occ)
                }}
              />
            ))}
          </div>
        </div>
      </div>

      {/* Hourly Scrollable Grid */}
      <div ref={scrollRef} className="relative min-h-0 flex-1 overflow-y-scroll [scrollbar-gutter:stable]">
        <div
          className={`relative grid ${gridColsClass} divide-x divide-hairline`}
          style={{ minHeight: `${24 * HOUR_HEIGHT}px` }}
        >
          <HourGutter hours={hours} hourHeight={HOUR_HEIGHT} referenceDay={anchorDate} dense />
          <div
            ref={columnRef}
            data-day={dayKey}
            data-hour-height={HOUR_HEIGHT}
            className={`relative min-w-0 cursor-pointer overflow-visible ${isToday ? 'bg-today/5' : ''}`}
            onDragOver={(e) => {
              prepareDropEvent(e)
              const rect = e.currentTarget.getBoundingClientRect()
              const minutes = minutesFromPointer(e.clientY, rect.top, HOUR_HEIGHT, dragSnapMinutes)
              onDragOverTarget?.({
                dateKey: dayKey,
                hour: Math.floor(minutes / 60),
                minutes
              })
            }}
            onDrop={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              const minutes = minutesFromPointer(e.clientY, rect.top, HOUR_HEIGHT, dragSnapMinutes)
              onDropOnDate?.(e, anchorDate, minutes)
            }}
            onMouseDown={(e) => {
              if (isResizing) return
              startSlotDrag(e, anchorDate, dayKey)
            }}
          >
            {hours.map((hour) => (
              <div key={hour} style={{ height: `${HOUR_HEIGHT}px` }} className="gc-hour-slot border-b border-hairline/60" />
            ))}

            {slotPreview && (
              <div
                className="pointer-events-none absolute right-1 left-1 z-20 rounded-md border-2 border-accent bg-accent/25"
                style={{ top: `${slotPreview.topPos}px`, height: `${slotPreview.height}px` }}
              />
            )}

            {timedPreviewBox && (
              <div
                className="pointer-events-none absolute right-1 left-1 z-20 rounded-[6px] border-2 border-dashed"
                style={{
                  top: `${timedPreviewBox.topPos}px`,
                  height: `${timedPreviewBox.height}px`,
                  borderColor: previewSlot!.color,
                  backgroundColor: `${previewSlot!.color}33`
                }}
              />
            )}

            {dropTarget?.dateKey === dayKey && dropTarget.minutes !== undefined && (
              <div
                className="pointer-events-none absolute right-0 left-0 z-30 h-0.5 bg-accent"
                style={{ top: `${(dropTarget.minutes / 60) * HOUR_HEIGHT}px` }}
              />
            )}

            {isToday && <NowLine hourHeight={HOUR_HEIGHT} dotClassName="-ml-1.5 h-3.5 w-3.5" />}

            {timedLayouts.map((layout) => (
              <TimedEventBlock
                key={`${layout.occ.id}_${layout.segment.dateKey}`}
                layout={layout}
                segment={layout.segment}
                minHeight={26}
                isDragging={draggedOccurrenceId === layout.occ.id}
                isResizing={preview?.occId === layout.occ.id}
                isSelected={selectedOccurrenceId === layout.occ.id}
                onSelect={(occ) => onSelectOccurrence?.(occ)}
                onDragStart={onDragStart}
                onDragEnd={onDragEnd}
                onResizeStart={startResize}
              />
            ))}
          </div>
        </div>
      </div>
      {preview && <ResizeTimeTooltip label={preview.label} x={preview.clientX} y={preview.clientY} />}
      {slotPreview && (
        <ResizeTimeTooltip label={slotPreview.label} x={slotPreview.clientX} y={slotPreview.clientY} />
      )}
    </div>
  )
}

export const DayView = React.memo(DayPage, samePageProps)

export default DayView
