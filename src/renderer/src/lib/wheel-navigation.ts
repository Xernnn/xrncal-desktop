/**
 * Turning a wheel or two-finger scroll gesture into a step through the
 * calendar. The dominant axis decides direction; positive movement advances.
 *
 * Month and Year navigate from anywhere on the page. Day accepts horizontal
 * movement anywhere and vertical movement only from the header band. Week
 * navigates horizontally only, leaving vertical movement to the time and
 * all-day scrollers. So "did this gesture mean navigate?" has enough rules in
 * it to be worth answering away from React. Pure on purpose: the hook owns the
 * DOM and the timestamps, this owns the decision.
 */

/** Below this a wheel event is a trackpad settling, not a scroll. */
export const WHEEL_DELTA_THRESHOLD = 8

/**
 * A step is taken on the *first* event of a gesture rather than on a throttle:
 * one trackpad flick emits events for a second or more, and throttling stepped
 * several periods per flick. Anything arriving within this gap of the last
 * wheel event is that flick's inertia and is ignored.
 */
export const WHEEL_GESTURE_GAP_MS = 220

/** The bit of a scroll container this decision needs. */
export interface ScrollerMetrics {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

interface WheelNavigationInput {
  /** Horizontal touchpad movement; omitted by older callers. */
  deltaX?: number
  deltaY: number
  /** Only horizontal movement navigates; vertical movement is left to a scroller. */
  horizontalOnly?: boolean
  /** Accumulated horizontal/vertical deltas for a Week gesture in progress. */
  pendingDeltaX?: number
  pendingDeltaY?: number
  /** Prevent another navigation step until the active gesture settles. */
  gestureLocked?: boolean
  /** `Date.now()` at the event. */
  now: number
  /** When the last wheel event of any kind arrived. */
  lastWheelAt: number
  /**
   * The scroller the pointer is inside, or null when it is over something that
   * does not scroll. The all-day strip has to win while it still has lanes to
   * reveal, or the ones past the cap would be unreachable; the day names
   * beside it scroll nothing and navigate straight away.
   */
  scroller?: ScrollerMetrics | null
}

interface WheelNavigationOutcome {
  /** -1 back, +1 forward, 0 for "this gesture was not a step". */
  step: -1 | 0 | 1
  /** The gesture clock to carry into the next event. */
  lastWheelAt: number
  pendingDeltaX: number
  pendingDeltaY: number
  gestureLocked: boolean
}

/** Whether the scroller can still absorb a scroll in this direction. */
function canScrollFurther(m: ScrollerMetrics, deltaY: number): boolean {
  const slack = m.scrollHeight - m.clientHeight
  // Sub-pixel slack is a rounding artefact, not a scrollable region.
  if (slack <= 1) return false
  return deltaY > 0 ? m.scrollTop < slack - 1 : m.scrollTop > 0
}

export function wheelNavigation({
  deltaX = 0,
  deltaY,
  horizontalOnly = false,
  pendingDeltaX = 0,
  pendingDeltaY = 0,
  gestureLocked = false,
  now,
  lastWheelAt,
  scroller = null
}: WheelNavigationInput): WheelNavigationOutcome {
  if (horizontalOnly) {
    // Trackpads often send several small horizontal wheel packets, and a
    // horizontal swipe can carry vertical noise. Decide from the accumulated
    // gesture instead of requiring one packet to win the axis comparison.
    const gestureEnded = now - lastWheelAt >= WHEEL_GESTURE_GAP_MS
    const currentX = gestureEnded ? 0 : pendingDeltaX
    const currentY = gestureEnded ? 0 : pendingDeltaY
    const locked = gestureEnded ? false : gestureLocked
    if (locked) {
      return { step: 0, lastWheelAt: now, pendingDeltaX: 0, pendingDeltaY: 0, gestureLocked: true }
    }

    const accumulatedX = currentX + deltaX
    const accumulatedY = currentY + deltaY
    const isHorizontal = Math.abs(accumulatedX) >= WHEEL_DELTA_THRESHOLD && Math.abs(accumulatedX) > Math.abs(accumulatedY)
    return {
      step: isHorizontal ? (accumulatedX > 0 ? 1 : -1) : 0,
      lastWheelAt: now,
      pendingDeltaX: isHorizontal ? 0 : accumulatedX,
      pendingDeltaY: isHorizontal ? 0 : accumulatedY,
      gestureLocked: isHorizontal
    }
  }

  const horizontal = Math.abs(deltaX) > Math.abs(deltaY)
  const delta = horizontal ? deltaX : deltaY

  // Left out of the gesture clock entirely: a stray sub-threshold event should
  // neither arm a step nor keep one suppressed.
  if (Math.abs(delta) < WHEEL_DELTA_THRESHOLD) {
    return { step: 0, lastWheelAt, pendingDeltaX: 0, pendingDeltaY: 0, gestureLocked: false }
  }

  // Every event above the threshold counts as part of the gesture, including
  // the ones the scroller consumes. Reaching the end of the all-day strip and
  // stepping the week on the same flick is the alternative, and it overshoots.
  if (!horizontal && scroller && canScrollFurther(scroller, deltaY)) {
    return { step: 0, lastWheelAt: now, pendingDeltaX: 0, pendingDeltaY: 0, gestureLocked: false }
  }
  if (now - lastWheelAt < WHEEL_GESTURE_GAP_MS) {
    return { step: 0, lastWheelAt: now, pendingDeltaX: 0, pendingDeltaY: 0, gestureLocked: false }
  }

  return { step: delta > 0 ? 1 : -1, lastWheelAt: now, pendingDeltaX: 0, pendingDeltaY: 0, gestureLocked: false }
}
