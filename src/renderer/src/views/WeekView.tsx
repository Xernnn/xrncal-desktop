import React, { useRef, useMemo, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import HourGutter from '../components/HourGutter'
import { DateTime } from 'luxon'
import type { ExpandedOccurrence } from '@shared/event-model'
import { weekSpanDays, weekSpanLength, type WeekSpan } from '@shared/week-span'
import { segmentTimedOccurrence, type TimedSegment } from '@shared/timed-event-segments'
import { clockMinutesOfDay } from '@shared/clock-minutes'
import LunarLabel from '../components/LunarLabel'
import WeekNumber from '../components/WeekNumber'
import EventPill from '../components/EventPill'
import TimedEventBlock from '../components/TimedEventBlock'
import ResizeTimeTooltip from '../components/ResizeTimeTooltip'
import { minutesFromPointer, prepareDropEvent, type CalendarDropTarget } from '../dnd/drop-target'
import { layoutTimedSegments } from '../dnd/layout-timed-events'
import { layoutAllDayEvents } from '../dnd/layout-allday-events'
import { useEventResize } from '../dnd/use-event-resize'
import { useSlotDragSelect } from '../dnd/use-slot-drag-select'
import { useWheelNavigation } from '../hooks/use-wheel-navigation'
import { useHoursScroll, type HoursScroll } from '../hooks/use-hours-scroll'
import { samePageProps } from '../lib/same-page-props'
import { useDisplayPreferences, HOUR_HEIGHT_BY_SIZE } from '../context/DisplayPreferencesContext'
import type { EventEditorDraftPreview } from '../editor/draft-preview'
import { useToday } from '../hooks/use-now'
import NowLine from '../components/NowLine'
import { weekdayShortLabel } from '../i18n/weekday-labels'
import { allDayStrip, allDayStripMaxHeight, type AllDayStripMetrics } from '../lib/all-day-strip'

interface WeekViewProps {
  anchorDate: DateTime
  occurrences: ExpandedOccurrence[]
  showLunar: boolean
  showWeekNumbers?: boolean
  /** Which days are drawn: the week, Monday to Friday, or 4 or 3 days from the anchor. */
  weekSpan?: WeekSpan
  draggedOccurrenceId?: string
  /** The occurrence the keyboard cursor is on, drawn with a ring. */
  selectedOccurrenceId?: string | null
  dropTarget?: CalendarDropTarget | null
  /** Live slot/color for a new event still being drafted in the open editor - painted
   *  as an outline on the grid so the dialog isn't the only place the event is visible. */
  previewSlot?: EventEditorDraftPreview | null
  onSelectOccurrence?: (occ: ExpandedOccurrence) => void
  onDeleteOccurrence?: (occ: ExpandedOccurrence) => void
  onSelectSlot?: (start: DateTime, end: DateTime, meta?: { clientX?: number; allDay?: boolean }) => void
  onGoToday?: () => void
  /** A wheel over the day names or the all-day strip steps a week. */
  onPrevWeek?: () => void
  onNextWeek?: () => void
  /** Where the hours are scrolled to, shared by the pages. */
  hoursScroll?: HoursScroll
  onDragStart?: (e: React.DragEvent, occ: ExpandedOccurrence, segment?: TimedSegment) => void
  onDragEnd?: () => void
  onDragOverTarget?: (target: CalendarDropTarget) => void
  onDropOnDate?: (e: React.DragEvent, targetDate: DateTime, minutes?: number) => void
  /** Drop onto the all-day lane - makes the occurrence all-day. */
  onDropOnAllDayLane?: (e: React.DragEvent, targetDate: DateTime) => void
  onResizeCommit?: (occ: ExpandedOccurrence, start: DateTime, end: DateTime) => void
  onResizeBusyEnd?: () => void
}

// Whole class names, one per span, so Tailwind finds each in the source.
const WEEK_GRID_COLS: Record<number, string> = {
  7: 'grid-cols-[76px_repeat(7,minmax(0,1fr))]',
  5: 'grid-cols-[76px_repeat(5,minmax(0,1fr))]',
  4: 'grid-cols-[76px_repeat(4,minmax(0,1fr))]',
  3: 'grid-cols-[76px_repeat(3,minmax(0,1fr))]'
}

const ALL_DAY_LANE_HEIGHT = 24
// Headroom to click and add another all-day event.
const ADD_LANE_HEIGHT = 16
// Vertical gap between stacked lanes (two overlapping multi-day bars) - without
// this, lanes sit flush top-to-bottom with no seam between them at all, unlike the
// horizontal gap between same-lane bars.
const LANE_ROW_GAP = 4
// Each lane carries the gap below it, to the next lane or to the add-lane, so
// the strip is n lanes of (bar + gap) plus the add-lane, and just the add-lane
// when the week has no all-day events.
const ALL_DAY_LANE_METRICS: AllDayStripMetrics = {
  rowHeight: ALL_DAY_LANE_HEIGHT + LANE_ROW_GAP,
  rowGap: 0,
  extra: ADD_LANE_HEIGHT
}

function withResizePreview(
  occurrences: ExpandedOccurrence[],
  preview: { occId: string; start: DateTime; end: DateTime } | null
): ExpandedOccurrence[] {
  if (!preview) return occurrences
  const startUtc = preview.start.toUTC().toISO()
  const endUtc = preview.end.toUTC().toISO()
  if (!startUtc || !endUtc) return occurrences
  return occurrences.map((occ) => (occ.id === preview.occId ? { ...occ, startUtc, endUtc } : occ))
}

const WeekPage: React.FC<WeekViewProps> = ({
  anchorDate,
  occurrences,
  showLunar,
  showWeekNumbers = false,
  weekSpan = 'week',
  draggedOccurrenceId,
  selectedOccurrenceId,
  dropTarget,
  previewSlot,
  onSelectOccurrence,
  onDeleteOccurrence,
  onSelectSlot,
  onGoToday,
  onPrevWeek,
  onNextWeek,
  hoursScroll,
  onDragStart,
  onDragEnd,
  onDragOverTarget,
  onDropOnDate,
  onDropOnAllDayLane,
  onResizeCommit,
  onResizeBusyEnd
}) => {
  const { t } = useTranslation()
  const scrollRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const allDayScrollRef = useRef<HTMLDivElement>(null)

  const { hourBlockSize, dayStartHour, dragSnapMinutes, firstDayOfWeek } = useDisplayPreferences()
  const HOUR_HEIGHT = HOUR_HEIGHT_BY_SIZE[hourBlockSize]
  const gridColsClass = WEEK_GRID_COLS[weekSpanLength(weekSpan)]
  const dayColOffset = 2

  const today = useToday()
  const weekStartKey = weekSpanDays(anchorDate, firstDayOfWeek, weekSpan)[0].toISODate()
  const weekDays = useMemo(() => {
    const start = DateTime.fromFormat(weekStartKey ?? '', 'yyyy-MM-dd').startOf('day')
    return Array.from({ length: weekSpanLength(weekSpan) }, (_, i) => start.plus({ days: i }))
  }, [weekStartKey, weekSpan])

  const getGeometry = useCallback(
    () => ({
      gridTop: gridRef.current?.getBoundingClientRect().top ?? 0,
      hourHeight: HOUR_HEIGHT
    }),
    [HOUR_HEIGHT]
  )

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

  // Over the header band only: the hours below keep the wheel for scrolling,
  // and so does the all-day strip while it has lanes to show.
  const handleWheel = useWheelNavigation({ onPrev: onPrevWeek, onNext: onNextWeek, scrollerRef: allDayScrollRef })

  useHoursScroll(scrollRef, hoursScroll, dayStartHour * HOUR_HEIGHT)

  // Memoized so the all-day layout below is only redone when the events (or a
  // resize in progress) change - a new array every render defeated its memo.
  const displayOccurrences = useMemo(() => withResizePreview(occurrences, preview), [occurrences, preview])
  const allDayOccurrences = useMemo(() => displayOccurrences.filter((o) => o.allDay), [displayOccurrences])
  const hours = Array.from({ length: 24 }, (_, i) => i)
  // Each day's blocks, laid out again only when its events change - not on
  // every hover of a drag or keystroke of a draft.
  const timedLayoutsByDay = useMemo(() => {
    const shownDays = { first: weekDays[0], last: weekDays[weekDays.length - 1] }
    const byDay = new Map<string, TimedSegment[]>()
    for (const occ of displayOccurrences) {
      if (occ.allDay) continue
      for (const segment of segmentTimedOccurrence(occ, shownDays)) {
        const list = byDay.get(segment.dateKey)
        if (list) list.push(segment)
        else byDay.set(segment.dateKey, [segment])
      }
    }
    return new Map([...byDay].map(([day, segments]) => [day, layoutTimedSegments(segments, HOUR_HEIGHT)]))
  }, [displayOccurrences, weekDays, HOUR_HEIGHT])

  const allDayLayouts = useMemo(
    () => layoutAllDayEvents(allDayOccurrences, weekDays),
    [allDayOccurrences, weekDays]
  )
  const allDayLaneCount =
    allDayLayouts.length === 0 ? 0 : Math.max(...allDayLayouts.map((l) => l.lane + 1))
  // Every lane in full up to ten, then the strip scrolls: a busy week shows all
  // of its all-day events instead of three lanes and a scroll.
  const allDayArea = allDayStrip(allDayLaneCount, ALL_DAY_LANE_METRICS)
  const allDayMaxHeight = allDayStripMaxHeight(ALL_DAY_LANE_METRICS)

  // A new all-day event being drafted highlights its date(s) in the header row above
  // instead of a fake bar in the lanes below - simpler, and it can't be mistaken for
  // an already-saved event.
  const isDraftAllDayOn = (day: DateTime): boolean =>
    Boolean(
      previewSlot?.allDay &&
        day.startOf('day') >= previewSlot.start.startOf('day') &&
        day.startOf('day') <= previewSlot.end.startOf('day')
    )

  // Draft preview of a new TIMED event, clamped to a single day column - a span past
  // midnight just gets cut off at that day's edge rather than segmented like a real
  // multi-day event (this is a still-being-typed draft, not a saved occurrence yet).
  const timedPreviewForDay = (day: DateTime) => {
    if (!previewSlot || previewSlot.allDay) return null
    const dayStart = day.startOf('day')
    const dayEnd = day.endOf('day')
    if (previewSlot.end <= dayStart || previewSlot.start >= dayEnd) return null
    const clampedStart = previewSlot.start < dayStart ? dayStart : previewSlot.start
    const clampedEnd = previewSlot.end > dayEnd ? dayEnd : previewSlot.end
    const startMin = clockMinutesOfDay(clampedStart, dayStart)
    const endMin = clockMinutesOfDay(clampedEnd, dayStart)
    if (endMin <= startMin) return null
    return { topPos: (startMin / 60) * HOUR_HEIGHT, height: ((endMin - startMin) / 60) * HOUR_HEIGHT }
  }
  return (
    <div className="relative flex h-full w-full min-w-0 flex-col overflow-hidden bg-surface select-none">
      {/* The header band: day names, then the all-day strip. Each reserves the
          same scrollbar gutter as the hour grid below, so all three line up
          column for column - and the strip, which scrolls once it holds more
          lanes than it shows, draws its scrollbar in that gutter instead of
          taking it out of the last day. */}
      <div onWheel={handleWheel} className="shrink-0 border-b border-hairline">
        <div className="gc-week-header overflow-x-hidden border-b border-hairline [scrollbar-gutter:stable]">
          <div className={`gc-week-grid grid ${gridColsClass} divide-x divide-hairline`}>
            <div className="flex items-center justify-center bg-app">
              {showWeekNumbers && (
                <button
                  type="button"
                  onClick={() => onGoToday?.()}
                  title={t('nav.today')}
                  className="cursor-pointer rounded-md p-1 transition-colors hover:bg-hover"
                >
                  <WeekNumber
                    weekNumber={weekDays[0]?.weekNumber ?? anchorDate.weekNumber}
                    month={weekDays[0]?.month ?? anchorDate.month}
                    year={weekDays[0]?.year ?? anchorDate.year}
                  />
                </button>
              )}
            </div>

            {weekDays.map((day) => {
              const isToday = day.hasSame(today, 'day')
              const monthChanged = day.day === 1
              const isDraftAllDay = isDraftAllDayOn(day)
              return (
                <div
                  key={day.toISO()}
                  className="flex min-w-0 flex-col items-center overflow-hidden rounded-lg px-1 py-1.5 text-center transition-colors"
                  style={isDraftAllDay ? { backgroundColor: `${previewSlot!.color}1f` } : undefined}
                >
                  <span
                    className={`mb-0.5 truncate text-[11px] font-medium uppercase tracking-wide ${
                      isToday ? 'text-today' : day.weekday >= 6 ? 'text-today/80' : 'text-muted'
                    }`}
                  >
                    {weekdayShortLabel(t, day.weekday)}
                  </span>
                  <span
                    className={`truncate rounded-full text-lg font-bold tracking-wide ${
                      isToday
                        ? 'bg-today px-2 py-0.5 text-white'
                        : isDraftAllDay
                          ? 'px-2 py-0.5 text-primary'
                          : 'text-primary'
                    }`}
                    style={isDraftAllDay && !isToday ? { boxShadow: `inset 0 0 0 2px ${previewSlot!.color}` } : undefined}
                  >
                    {monthChanged ? day.toFormat('dd/MM') : day.toFormat('dd')}
                  </span>
                  {showLunar && (
                    // As high with mùng 1's chip as without: the hours of two weeks side by side line up.
                    <span className="mt-1 flex h-[15px] items-center">
                      <LunarLabel
                        day={day.day}
                        month={day.month}
                        year={day.year}
                        forceMonth={day.hasSame(weekDays[0], 'day')}
                        className="leading-none"
                      />
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        </div>

        {/* Every lane in full up to ten, then it scrolls: a week with a dozen
            overlapping trips must not push the hour grid off the screen. No
            border of its own (the line above it is the day names'), or the cap
            would come out a pixel short of ten lanes. */}
        <div
          ref={allDayScrollRef}
          className="gc-allday-scroll overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable]"
          style={{ maxHeight: `${allDayMaxHeight}px` }}
        >
          <div className="relative" style={{ height: `${allDayArea.contentHeight}px` }}>
            {/* Background: per-day click/drag targets - always full height, so there's
                room below the busiest lane to click and add another all-day event. */}
            <div className={`gc-week-grid absolute inset-0 grid ${gridColsClass} divide-x divide-hairline bg-app`}>
              <div />
              {weekDays.map((day) => {
                const dayStr = day.toFormat('yyyy-MM-dd')
                const isDropTarget = dropTarget?.dateKey === dayStr && dropTarget.hour === undefined
                return (
                  <div
                    key={dayStr}
                    data-day={dayStr}
                    data-all-day-slot
                    onDragOver={(e) => {
                      prepareDropEvent(e)
                      onDragOverTarget?.({ dateKey: dayStr })
                    }}
                    onDrop={(e) => onDropOnAllDayLane?.(e, day)}
                    onClick={(e) => {
                      const dayStart = day.startOf('day')
                      onSelectSlot?.(dayStart, dayStart, { clientX: e.clientX, allDay: true })
                    }}
                    className={`gc-cell cursor-pointer min-w-0 ${isDropTarget ? 'is-drop-target' : ''}`}
                  />
                )
              })}
            </div>

            {/* Overlay: one continuous bar per all-day event, spanning every day it
                covers (clamped to this week) instead of a separate pill per day. */}
            <div
              className={`gc-week-grid pointer-events-none absolute inset-0 grid ${gridColsClass} content-start`}
              style={{
                // The reserved "click to add another" lane is its own explicit row
                // (ADD_LANE_HEIGHT), separate from the repeat() sizing real lanes.
                gridTemplateRows:
                  allDayLaneCount > 0
                    ? `repeat(${allDayLaneCount}, ${ALL_DAY_LANE_HEIGHT}px) ${ADD_LANE_HEIGHT}px`
                    : `${ADD_LANE_HEIGHT}px`,
                rowGap: `${LANE_ROW_GAP}px`,
                paddingTop: 2
              }}
            >
              {allDayLayouts.map((l) => (
                <div
                  key={l.occ.id}
                  // Gap on one side only (not both) - two adjacent bars then get a single
                  // ~4px seam between them instead of each contributing its own padding
                  // and doubling it, so the visible block reads bigger for the same gap.
                  className="pointer-events-auto min-w-0 h-full pr-1"
                  style={{
                    gridColumn: `${l.startCol + dayColOffset} / span ${l.span}`,
                    gridRow: l.lane + 1
                  }}
                >
                  <EventPill
                    dense
                    draggable
                    // Fill the full lane row instead of shrinking to its own text
                    // height - otherwise the bar reads much thinner than the lane
                    // height reserved for it, on top of whatever the side gaps are.
                    className="h-full"
                    isDragging={draggedOccurrenceId === l.occ.id}
                    isSelected={selectedOccurrenceId === l.occ.id}
                    occurrenceId={l.occ.id}
                    title={l.occ.title}
                    color={l.occ.color}
                    onDragStart={(e) => onDragStart?.(e, l.occ)}
                    onDragEnd={onDragEnd}
                    onClick={(e) => {
                      e.stopPropagation()
                      onSelectOccurrence?.(l.occ)
                    }}
                    onAuxClick={(e) => {
                      e.stopPropagation()
                      onDeleteOccurrence?.(l.occ)
                    }}
                  />
                </div>
              ))}
            </div>
          </div>
        </div>
        </div>

        <div
          ref={scrollRef}
          className="gc-week-scroll relative min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-scroll [scrollbar-gutter:stable]"
        >
          <div
            ref={gridRef}
            className={`gc-week-grid relative grid min-w-0 ${gridColsClass} divide-x divide-hairline`}
            style={{ minHeight: `${24 * HOUR_HEIGHT}px` }}
          >
            <HourGutter hours={hours} hourHeight={HOUR_HEIGHT} referenceDay={weekDays[0]} />

            {weekDays.map((day) => {
              const isToday = day.hasSame(today, 'day')
              const dayKey = day.toFormat('yyyy-MM-dd')
              const timedLayouts = timedLayoutsByDay.get(dayKey) ?? []

              return (
                <div
                  key={dayKey}
                  data-day={dayKey}
                  data-hour-height={HOUR_HEIGHT}
                  className={`relative min-w-0 cursor-pointer overflow-visible ${
                    isToday ? 'bg-today/5' : ''
                  }`}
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
                    onDropOnDate?.(e, day, minutes)
                  }}
                  onMouseDown={(e) => {
                    if (isResizing) return
                    startSlotDrag(e, day, dayKey)
                  }}
                >
                  {hours.map((hour) => (
                    <div
                      key={hour}
                      style={{ height: `${HOUR_HEIGHT}px` }}
                      className="gc-hour-slot border-b border-hairline/60"
                    />
                  ))}

                  {slotPreview && slotPreview.dayKey === dayKey && (
                    <div
                      className="pointer-events-none absolute right-1 left-1 z-20 rounded-md border-2 border-accent bg-accent/25"
                      style={{ top: `${slotPreview.topPos}px`, height: `${slotPreview.height}px` }}
                    />
                  )}

                  {/* Draft preview of a new event while its editor is open - outlined in
                      the color the form currently holds, updating live as it changes. */}
                  {(() => {
                    const box = timedPreviewForDay(day)
                    if (!box) return null
                    return (
                      <div
                        className="pointer-events-none absolute right-1 left-1 z-20 rounded-[6px] border-2 border-dashed"
                        style={{
                          top: `${box.topPos}px`,
                          height: `${box.height}px`,
                          borderColor: previewSlot!.color,
                          backgroundColor: `${previewSlot!.color}33`
                        }}
                      />
                    )
                  })()}

                  {dropTarget?.dateKey === dayKey && dropTarget.minutes !== undefined && (
                    <div
                      className="pointer-events-none absolute right-0 left-0 z-30 h-0.5 bg-accent"
                      style={{ top: `${(dropTarget.minutes / 60) * HOUR_HEIGHT}px` }}
                    />
                  )}

                  {isToday && <NowLine hourHeight={HOUR_HEIGHT} dotClassName="h-2.5 w-2.5" />}

                  {timedLayouts.map((layout) => (
                    <TimedEventBlock
                      key={`${layout.occ.id}_${layout.segment.dateKey}`}
                      layout={layout}
                      segment={layout.segment}
                      minHeight={24}
                      isDragging={draggedOccurrenceId === layout.occ.id}
                      isResizing={preview?.occId === layout.occ.id}
                      isSelected={selectedOccurrenceId === layout.occ.id}
                      onSelect={(occ) => onSelectOccurrence?.(occ)}
                      onDelete={(occ) => onDeleteOccurrence?.(occ)}
                      onDragStart={onDragStart}
                      onDragEnd={onDragEnd}
                      onResizeStart={startResize}
                    />
                  ))}
                </div>
              )
            })}
          </div>
        </div>
      {preview && <ResizeTimeTooltip label={preview.label} x={preview.clientX} y={preview.clientY} />}
      {slotPreview && (
        <ResizeTimeTooltip label={slotPreview.label} x={slotPreview.clientX} y={slotPreview.clientY} />
      )}
    </div>
  )
}

/** Memoised: a page beside the one shown, or an unchanged one, is not drawn again. */
export const WeekView = React.memo(WeekPage, samePageProps)

export default WeekView
