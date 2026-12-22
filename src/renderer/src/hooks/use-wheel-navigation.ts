import React, { useCallback, useLayoutEffect } from 'react'
import { WHEEL_DELTA_THRESHOLD, wheelNavigation, type ScrollerMetrics } from '../lib/wheel-navigation'

interface WheelNavigationOptions {
  onPrev?: () => void
  onNext?: () => void
  /** Vertical navigation is limited to this band when the handler is on the whole view. */
  verticalAreaRef?: React.RefObject<HTMLElement | null>
  /** Another vertical navigation band, such as Day's all-day lane. */
  secondVerticalAreaRef?: React.RefObject<HTMLElement | null>
  /**
   * A scroll container inside the region this is attached to, when there is
   * one. The wheel only defers to it while the pointer is actually inside it -
   * wheeling over the day names next to it navigates at once.
   */
  scrollerRef?: React.RefObject<HTMLElement | null>
}

/**
 * The gesture clock, one for the window. While the page a step brought slides
 * in, the spin goes on over no page at all (the one leaving is inert), and a
 * page timing it alone took what came after the slide for a new gesture and
 * turned again: one spin over Month went on for months.
 */
let lastWheelAt = -Infinity
/** The one before the event being handled. */
let previousWheelAt = -Infinity
if (typeof window !== 'undefined') {
  window.addEventListener(
    'wheel',
    (e) => {
      if (e.ctrlKey || Math.max(Math.abs(e.deltaX), Math.abs(e.deltaY)) < WHEEL_DELTA_THRESHOLD) return
      previousWheelAt = lastWheelAt
      lastWheelAt = Date.now()
    },
    { capture: true, passive: true }
  )
}
/** When the wheel last turned a page, and how long that page may take to be drawn. */
let lastStepAt = -Infinity
const DRAWN_WITHIN_MS = 1000

/**
 * Wheel and two-finger scroll, up and down, to navigate: Month and Year from
 * their root, Day and Week from their header. A sideways swipe is taken by `SwipePager`
 * before it gets here. A pinch arrives as Ctrl+wheel in Chromium and is left to
 * the page's native zoom.
 *
 * Returns a handler for `onWheel`; the step maths lives in
 * `lib/wheel-navigation.ts` and is unit-tested without a DOM.
 */
export function useWheelNavigation({
  onPrev,
  onNext,
  verticalAreaRef,
  secondVerticalAreaRef,
  scrollerRef
}: WheelNavigationOptions): (e: React.WheelEvent) => void {
  // Drawing the page a step brought can take longer than the gap that ends a
  // gesture, with the rest of the spin waiting: it is still the same one.
  useLayoutEffect(() => {
    if (Date.now() - lastStepAt < DRAWN_WITHIN_MS) lastWheelAt = Date.now()
  }, [])

  return useCallback(
    (e: React.WheelEvent) => {
      // Chromium reports a touchpad pinch as Ctrl+wheel. Let its native page
      // zoom handle that gesture instead of treating it as date navigation.
      if (e.ctrlKey) return

      const target = e.target as Node | null

      // React bubbles events through the component tree, so a wheel inside a
      // portalled overlay this view rendered (the day peek popover, the drop
      // action menu) arrives here too. Those scroll themselves; DOM
      // containment is what tells them apart from the canvas.
      if (target && !e.currentTarget.contains(target)) return

      // Day keeps ordinary vertical scrolling in its hour grid.
      const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY)
      const verticalArea = verticalAreaRef?.current ?? null
      const secondVerticalArea = secondVerticalAreaRef?.current ?? null
      const inVerticalArea = Boolean(
        target && (verticalArea?.contains(target) || secondVerticalArea?.contains(target))
      )
      if (!horizontal && (verticalArea || secondVerticalArea) && target && !inVerticalArea) return

      const el = scrollerRef?.current ?? null
      const inside = el !== null && target !== null && el.contains(target)
      const scroller: ScrollerMetrics | null =
        inside && el
          ? { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
          : null

      const outcome = wheelNavigation({
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        now: Date.now(),
        lastWheelAt: previousWheelAt,
        scroller
      })

      if (outcome.step !== 0) lastStepAt = Date.now()
      if (outcome.step === 1) onNext?.()
      else if (outcome.step === -1) onPrev?.()
    },
    [onPrev, onNext, verticalAreaRef, secondVerticalAreaRef, scrollerRef]
  )
}
