import { useCallback, useEffect, useRef, useState } from 'react'
import { DateTime } from 'luxon'
import { snapMinutes } from './resize-math'
import { formatClockTimeStr, type TimeFormatPref } from '@shared/time-format'
import { useDisplayPreferences } from '../context/DisplayPreferencesContext'
import { atClockMinutes } from '@shared/clock-minutes'
import { newEventEnd } from '@shared/event-length'

interface SlotDragPreview {
  dayKey: string
  topPos: number
  height: number
  clientX: number
  clientY: number
  label: string
}

interface DragState {
  day: DateTime
  dayKey: string
  /** Where the button went down, and where the pointer is: minutes of the day, not snapped. */
  anchorMinutes: number
  currentMinutes: number
  clientX: number
  clientY: number
}

/** Below this much movement, a drag reads as a plain click - the new event gets the default length. */
const CLICK_THRESHOLD_MINUTES = 15

const DAY_MINUTES = 24 * 60

/**
 * The minutes a gesture covers, from where the button went down and where the
 * pointer is now. It starts in the row that was pressed - rounded to the nearest
 * step, a press low in a row began the event below the mouse - and its other
 * edge is the step nearest the pointer. Upwards, the pressed row stays in it.
 * A press that hardly moved is a click: `lo` and `hi` are the same.
 */
export function draggedMinutes(anchor: number, current: number, step: number): { lo: number; hi: number } {
  const row = Math.max(0, Math.min(DAY_MINUTES - step, Math.floor(anchor / step) * step))
  if (Math.abs(current - anchor) < CLICK_THRESHOLD_MINUTES) return { lo: row, hi: row }
  const edge = Math.max(0, Math.min(DAY_MINUTES, snapMinutes(current, step)))
  return edge > row ? { lo: row, hi: edge } : { lo: edge, hi: row + step }
}

/**
 * What a finished gesture on `day`'s hour grid selects, from the earlier and
 * later of the minutes it touched. A range that was dragged is kept as it was
 * dragged; a click, which has no range of its own, gets the length chosen in
 * Settings - past midnight onto the next day when it was that late.
 */
export function slotRange(
  day: DateTime,
  loMinutes: number,
  hiMinutes: number,
  defaultEventMinutes: number
): { start: DateTime; end: DateTime } {
  // By clock face: on a day the clocks change, startOf('day').plus({ minutes })
  // turns a drag across the 17:00 row into an event at 16:00 or 18:00.
  const start = atClockMinutes(day, loMinutes)
  const end =
    hiMinutes - loMinutes < CLICK_THRESHOLD_MINUTES
      ? newEventEnd(start, defaultEventMinutes)
      : atClockMinutes(day, hiMinutes)
  return { start, end }
}

function formatRangeLabel(startMin: number, endMin: number, timeFormat: TimeFormatPref): string {
  // An end at or past midnight is a time on the next day: "00:30", not "24:30"
  // (which the AM/PM clock then showed as 12:30 PM).
  const fmt = (m: number) =>
    formatClockTimeStr(
      `${String(Math.floor((m % DAY_MINUTES) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`,
      timeFormat
    )
  const durMin = endMin - startMin
  const hours = Math.floor(durMin / 60)
  const rest = durMin % 60
  const duration = hours > 0 && rest > 0 ? `${hours}h ${rest}m` : hours > 0 ? `${hours}h` : `${rest}m`
  return `${fmt(startMin)}–${fmt(endMin)} · ${duration}`
}

/**
 * Click-and-drag slot selection for the timed grid: mouse down + drag sets both the
 * start and the duration of a new event in one gesture (a plain click with no drag
 * gets the default length from Settings, see slotRange).
 */
export function useSlotDragSelect(options: {
  hourHeight: number
  onComplete: (start: DateTime, end: DateTime, meta: { clientX: number }) => void
}) {
  const { hourHeight, onComplete } = options
  const { timeFormat, dragSnapMinutes, defaultEventMinutes } = useDisplayPreferences()
  const [preview, setPreview] = useState<SlotDragPreview | null>(null)

  const buildPreview = useCallback(
    (drag: DragState): SlotDragPreview | null => {
      const { lo, hi } = draggedMinutes(drag.anchorMinutes, drag.currentMinutes, dragSnapMinutes)
      // Nothing is drawn for a click: a box of the default length would shrink
      // under the mouse as soon as it moved.
      if (hi === lo) return null
      return {
        dayKey: drag.dayKey,
        topPos: (lo / 60) * hourHeight,
        height: ((hi - lo) / 60) * hourHeight,
        clientX: drag.clientX,
        clientY: drag.clientY,
        label: formatRangeLabel(lo, hi, timeFormat)
      }
    },
    [hourHeight, timeFormat, dragSnapMinutes]
  )

  // The listeners of the drag in progress, taken down together when it ends
  // (or if the grid goes away mid-drag).
  const listeners = useRef<AbortController | null>(null)
  useEffect(() => () => listeners.current?.abort(), [])

  const startDrag = useCallback(
    (e: React.MouseEvent, day: DateTime, dayKey: string) => {
      if (e.button !== 0) return
      // Don't hijack drags/clicks that started on an existing event card.
      if ((e.target as HTMLElement).closest('.gc-event')) return

      // Read at every move: the hours can be scrolled with the button held.
      const column = e.currentTarget
      const minutesAt = (clientY: number): number =>
        ((clientY - column.getBoundingClientRect().top) / hourHeight) * 60
      const minutes = minutesAt(e.clientY)
      const drag: DragState = {
        day,
        dayKey,
        anchorMinutes: minutes,
        currentMinutes: minutes,
        clientX: e.clientX,
        clientY: e.clientY
      }

      listeners.current?.abort()
      const controller = new AbortController()
      listeners.current = controller

      const follow = (): void => {
        drag.currentMinutes = minutesAt(drag.clientY)
        const next = buildPreview(drag)
        // The same times are the same box: the page is drawn once per step.
        setPreview((shown) => (shown && next && shown.label === next.label ? shown : next))
      }

      const onMove = (ev: MouseEvent): void => {
        drag.clientX = ev.clientX
        drag.clientY = ev.clientY
        follow()
      }

      const onUp = (ev: MouseEvent): void => {
        // The release can be further on than the last move.
        onMove(ev)
        controller.abort()
        setPreview(null)

        const { lo, hi } = draggedMinutes(drag.anchorMinutes, drag.currentMinutes, dragSnapMinutes)
        const { start, end } = slotRange(drag.day, lo, hi, defaultEventMinutes)
        onComplete(start, end, { clientX: drag.clientX })
      }

      window.addEventListener('mousemove', onMove, { signal: controller.signal })
      window.addEventListener('mouseup', onUp, { signal: controller.signal })
      // Scrolled under a still pointer. Scrolls don't bubble, so it is caught on the way down.
      window.addEventListener('scroll', follow, { signal: controller.signal, capture: true, passive: true })
    },
    [hourHeight, dragSnapMinutes, defaultEventMinutes, buildPreview, onComplete]
  )

  return { preview, startDrag }
}
